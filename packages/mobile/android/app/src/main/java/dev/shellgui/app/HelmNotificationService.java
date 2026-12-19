package dev.shellgui.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkRequest;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

public class HelmNotificationService extends Service {

    private static final String TAG = "HelmNotifService";

    public static final String FOREGROUND_CHANNEL_ID = "helm-background-service";
    public static final String ALERT_CHANNEL_ID = "helm-agent-updates";
    public static final int FOREGROUND_ID = 900001;

    private static final long INITIAL_BACKOFF_MS = 1_000L;
    private static final long MAX_BACKOFF_MS = 15_000L;
    private static final int HTTP_TIMEOUT_MS = 10_000;
    private static final int MAX_SEEN_IDS = 2000;

    private static volatile boolean running = false;

    private final Object stateLock = new Object();
    private final Object sleepLock = new Object();
    private final AtomicBoolean stopped = new AtomicBoolean(false);
    private final AtomicInteger generation = new AtomicInteger(0);

    private volatile MinimalWebSocketClient activeClient = null;
    private Thread workerThread = null;
    private String activeHost = null;
    private int activePort = -1;
    private String activeToken = null;

    private ConnectivityManager connectivityManager = null;
    private ConnectivityManager.NetworkCallback networkCallback = null;
    private boolean networkCallbackRegistered = false;

    public static boolean isRunning() {
        return running;
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannels();
        registerNetworkCallback();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        createChannels();

        try {
            Notification fg = buildForegroundNotification();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(FOREGROUND_ID, fg, ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING);
            } else {
                startForeground(FOREGROUND_ID, fg);
            }
        } catch (SecurityException | IllegalStateException e) {
            Log.w(TAG, "Unable to enter foreground: " + e.getMessage());
            running = false;
            stopSelf();
            return START_NOT_STICKY;
        }

        SharedPreferences prefs = getSharedPreferences(HelmNotificationPlugin.PREFS_NAME, MODE_PRIVATE);
        String host = prefs.getString(HelmNotificationPlugin.KEY_HOST, "");
        int port = prefs.getInt(HelmNotificationPlugin.KEY_PORT, 0);
        String token = prefs.getString(HelmNotificationPlugin.KEY_TOKEN, "");

        if (host == null || host.trim().isEmpty()
                || port < 1 || port > 65535
                || token == null || token.trim().isEmpty()
                || !MinimalWebSocketClient.isAllowedHost(host)) {
            running = false;
            stopSelf();
            return START_NOT_STICKY;
        }

        String trimmedHost = host.trim();
        String trimmedToken = token.trim();
        stopped.set(false);
        running = true;

        synchronized (stateLock) {
            boolean sameConfig = trimmedHost.equals(activeHost)
                    && port == activePort
                    && trimmedToken.equals(activeToken);
            if (sameConfig && workerThread != null && workerThread.isAlive()) {
                return START_STICKY;
            }

            activeHost = trimmedHost;
            activePort = port;
            activeToken = trimmedToken;

            int gen = generation.incrementAndGet();
            MinimalWebSocketClient prevClient = activeClient;
            activeClient = null;
            if (prevClient != null) {
                prevClient.close();
            }
            if (workerThread != null) {
                workerThread.interrupt();
            }
            wakeSleep();

            Thread next = new Thread(
                    () -> runConnectionLoop(gen, trimmedHost, port, trimmedToken),
                    "helm-notif-ws-" + gen
            );
            next.setDaemon(true);
            workerThread = next;
            next.start();
        }

        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        stopped.set(true);
        running = false;
        generation.incrementAndGet();

        unregisterNetworkCallback();

        synchronized (stateLock) {
            MinimalWebSocketClient client = activeClient;
            activeClient = null;
            if (client != null) {
                client.close();
            }
            if (workerThread != null) {
                workerThread.interrupt();
                workerThread = null;
            }
        }
        wakeSleep();

        super.onDestroy();
    }

    private void runConnectionLoop(int gen, String host, int port, String token) {
        final Set<String> seenIds = new LinkedHashSet<>();
        final AtomicBoolean initializedSnapshot = new AtomicBoolean(false);
        final long[] backoffMs = new long[]{INITIAL_BACKOFF_MS};

        while (!stopped.get() && generation.get() == gen) {
            if (!MinimalWebSocketClient.isAllowedHost(host)) {
                Log.w(TAG, "Stopping connection loop for disallowed host");
                break;
            }

            String ticket = null;
            try {
                ticket = fetchNotificationTicket(host, port, token);
            } catch (IOException | JSONException e) {
                Log.d(TAG, "Ticket request failed: " + e.getClass().getSimpleName());
            }

            if (stopped.get() || generation.get() != gen) {
                break;
            }

            if (ticket != null && !ticket.isEmpty()) {
                try {
                    String encodedTicket = URLEncoder.encode(ticket, "UTF-8");
                    String path = "/api/notifications/stream?ticket=" + encodedTicket;

                    MinimalWebSocketClient client = new MinimalWebSocketClient(
                            host,
                            port,
                            path,
                            new MinimalWebSocketClient.Listener() {
                                @Override
                                public void onOpen() {
                                    backoffMs[0] = INITIAL_BACKOFF_MS;
                                }

                                @Override
                                public void onMessage(String text) {
                                    handleStreamMessage(text, seenIds, initializedSnapshot);
                                }

                                @Override
                                public void onClose(int code, String reason) {
                                    // Reconnect handled by outer loop
                                }

                                @Override
                                public void onError(Throwable error) {
                                    Log.d(TAG, "WebSocket error: " + error.getClass().getSimpleName());
                                }
                            }
                    );

                    synchronized (stateLock) {
                        if (stopped.get() || generation.get() != gen) {
                            break;
                        }
                        activeClient = client;
                    }

                    client.connectAndRun();

                    synchronized (stateLock) {
                        if (activeClient == client) {
                            activeClient = null;
                        }
                    }
                } catch (IOException e) {
                    Log.d(TAG, "WebSocket setup failed: " + e.getClass().getSimpleName());
                }
            }

            if (stopped.get() || generation.get() != gen) {
                break;
            }

            long delay = backoffMs[0];
            backoffMs[0] = Math.min(delay * 2L, MAX_BACKOFF_MS);
            sleepInterruptibly(delay, gen);
        }
    }

    private String fetchNotificationTicket(String host, int port, String token)
            throws IOException, JSONException {
        String urlStr = "http://" + MinimalWebSocketClient.formatHostForUrl(host)
                + ":" + port + "/api/auth/ticket";
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        try {
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(HTTP_TIMEOUT_MS);
            conn.setReadTimeout(HTTP_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(false);
            conn.setDoOutput(true);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Content-Type", "application/json");

            byte[] body = "{\"purpose\":\"notifications\"}".getBytes("UTF-8");
            conn.setFixedLengthStreamingMode(body.length);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(body);
            }

            int status = conn.getResponseCode();
            if (status < 200 || status >= 300) {
                throw new IOException("HTTP " + status);
            }

            String response = readStream(conn.getInputStream());
            JSONObject json = new JSONObject(response);
            String ticket = json.optString("ticket", "");
            if (ticket.isEmpty()) {
                throw new IOException("Missing ticket in response");
            }
            return ticket;
        } finally {
            conn.disconnect();
        }
    }

    private static String readStream(InputStream in) throws IOException {
        if (in == null) return "";
        try (InputStream stream = in; ByteArrayOutputStream out = new ByteArrayOutputStream(256)) {
            byte[] buf = new byte[1024];
            int n;
            while ((n = stream.read(buf)) != -1) {
                out.write(buf, 0, n);
            }
            return out.toString("UTF-8");
        }
    }

    private void handleStreamMessage(String raw, Set<String> seenIds, AtomicBoolean initializedSnapshot) {
        if (raw == null || raw.isEmpty()) return;
        JSONObject msg;
        try {
            msg = new JSONObject(raw);
        } catch (JSONException e) {
            return;
        }

        String type = msg.optString("type", "");
        if ("snapshot".equals(type)) {
            JSONArray items = msg.optJSONArray("notifications");
            if (items == null) return;
            boolean isFirst = !initializedSnapshot.getAndSet(true);

            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            for (int i = 0; i < items.length(); i++) {
                JSONObject item = items.optJSONObject(i);
                if (item == null) continue;
                String id = item.optString("id", "");
                if (id.isEmpty()) continue;
                boolean read = item.optBoolean("read", false);

                if (isFirst) {
                    recordSeenId(seenIds, id);
                    if (read && nm != null) {
                        nm.cancel(MinimalWebSocketClient.notificationIntId(id));
                    }
                } else {
                    if (read) {
                        recordSeenId(seenIds, id);
                        if (nm != null) {
                            nm.cancel(MinimalWebSocketClient.notificationIntId(id));
                        }
                    } else if (recordSeenId(seenIds, id)) {
                        postAgentNotification(item);
                    }
                }
            }
        } else if ("created".equals(type)) {
            JSONObject notif = msg.optJSONObject("notification");
            if (notif == null) return;
            String id = notif.optString("id", "");
            if (id.isEmpty()) return;
            recordSeenId(seenIds, id);
            if (!notif.optBoolean("read", false)) {
                postAgentNotification(notif);
            }
        } else if ("read".equals(type)) {
            JSONArray ids = msg.optJSONArray("ids");
            if (ids == null) return;
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            for (int i = 0; i < ids.length(); i++) {
                String id = ids.optString(i, "");
                if (!id.isEmpty()) {
                    nm.cancel(MinimalWebSocketClient.notificationIntId(id));
                }
            }
        }
    }

    private static boolean recordSeenId(Set<String> seenIds, String id) {
        synchronized (seenIds) {
            if (seenIds.contains(id)) {
                return false;
            }
            if (seenIds.size() >= MAX_SEEN_IDS) {
                Iterator<String> it = seenIds.iterator();
                if (it.hasNext()) {
                    it.next();
                    it.remove();
                }
            }
            seenIds.add(id);
            return true;
        }
    }

    private void postAgentNotification(JSONObject item) {
        String id = item.optString("id", "");
        String sessionId = item.optString("sessionId", "");
        String conversationId = optNullableString(item, "conversationId");
        String agent = item.optString("agent", "");
        String projectName = item.optString("projectName", "Helm");
        String cwd = item.optString("cwd", "");
        String preview = item.optString("preview", "");
        String kind = item.optString("kind", "");

        if (id.isEmpty()) return;
        if (HelmNotificationPlugin.shouldSuppress(sessionId, conversationId)) {
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                return;
            }
        }

        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        int notifId = MinimalWebSocketClient.notificationIntId(id);

        String suffix = "error".equals(kind)
                ? " (Error)"
                : ("question".equals(kind) ? " (Question)" : "");
        String agentLabel = agent.isEmpty() ? "AGENT" : agent.toUpperCase(Locale.US);
        String title = agentLabel + " · " + projectName + suffix;

        String body;
        if (preview != null && !preview.isEmpty()) {
            body = preview;
        } else if ("error".equals(kind)) {
            body = "Agent encountered an error.";
        } else if ("question".equals(kind)) {
            body = "Agent is waiting for your choice.";
        } else {
            body = "Response ready.";
        }

        Intent tapIntent = new Intent(this, MainActivity.class);
        tapIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        tapIntent.putExtra(HelmNotificationPlugin.EXTRA_TAP, true);
        tapIntent.putExtra(HelmNotificationPlugin.EXTRA_NOTIFICATION_ID, id);
        tapIntent.putExtra(HelmNotificationPlugin.EXTRA_SESSION_ID, sessionId);
        if (conversationId != null) {
            tapIntent.putExtra(HelmNotificationPlugin.EXTRA_CONVERSATION_ID, conversationId);
        }
        tapIntent.putExtra(HelmNotificationPlugin.EXTRA_AGENT, agent);
        tapIntent.putExtra(HelmNotificationPlugin.EXTRA_CWD, cwd);
        tapIntent.putExtra(HelmNotificationPlugin.EXTRA_PROJECT_NAME, projectName);

        PendingIntent pendingIntent = PendingIntent.getActivity(
                this,
                notifId,
                tapIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Notification notification = new NotificationCompat.Builder(this, ALERT_CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_helm)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setAutoCancel(true)
                .setContentIntent(pendingIntent)
                .build();

        nm.notify(notifId, notification);
    }

    private Notification buildForegroundNotification() {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pendingIntent = PendingIntent.getActivity(
                this,
                FOREGROUND_ID,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        return new NotificationCompat.Builder(this, FOREGROUND_CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_helm)
                .setContentTitle("Helm")
                .setContentText("Listening for agent updates")
                .setOngoing(true)
                .setSilent(true)
                .setPriority(NotificationCompat.PRIORITY_MIN)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setContentIntent(pendingIntent)
                .build();
    }

    private void createChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        NotificationChannel fgChannel = new NotificationChannel(
                FOREGROUND_CHANNEL_ID,
                "Background Connection",
                NotificationManager.IMPORTANCE_MIN
        );
        fgChannel.setSound(null, null);
        fgChannel.enableVibration(false);
        fgChannel.setShowBadge(false);
        nm.createNotificationChannel(fgChannel);

        NotificationChannel alertChannel = new NotificationChannel(
                ALERT_CHANNEL_ID,
                "Agent Responses",
                NotificationManager.IMPORTANCE_HIGH
        );
        alertChannel.enableVibration(true);
        alertChannel.setLockscreenVisibility(NotificationCompat.VISIBILITY_PUBLIC);
        nm.createNotificationChannel(alertChannel);
    }

    private void registerNetworkCallback() {
        if (networkCallbackRegistered) return;
        ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
        if (cm == null) return;
        this.connectivityManager = cm;
        ConnectivityManager.NetworkCallback cb = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(@NonNull Network network) {
                wakeSleep();
            }
        };
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                cm.registerDefaultNetworkCallback(cb);
            } else {
                cm.registerNetworkCallback(new NetworkRequest.Builder().build(), cb);
            }
            this.networkCallback = cb;
            this.networkCallbackRegistered = true;
        } catch (RuntimeException e) {
            Log.d(TAG, "Unable to register network callback: " + e.getMessage());
        }
    }

    private void unregisterNetworkCallback() {
        if (!networkCallbackRegistered || connectivityManager == null || networkCallback == null) {
            return;
        }
        try {
            connectivityManager.unregisterNetworkCallback(networkCallback);
        } catch (IllegalArgumentException ignored) {
            // Already unregistered
        }
        networkCallbackRegistered = false;
        networkCallback = null;
    }

    private void sleepInterruptibly(long delayMs, int gen) {
        synchronized (sleepLock) {
            if (stopped.get() || generation.get() != gen) return;
            try {
                sleepLock.wait(delayMs);
            } catch (InterruptedException e) {
                // Woken for shutdown or restart
            }
        }
    }

    private void wakeSleep() {
        synchronized (sleepLock) {
            sleepLock.notifyAll();
        }
    }

    private static String optNullableString(JSONObject obj, String key) {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return null;
        String val = obj.optString(key, "");
        return (val.isEmpty() || "null".equals(val)) ? null : val;
    }
}
