package dev.tillr.app;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.lang.ref.WeakReference;
import org.json.JSONObject;

@CapacitorPlugin(name = "TillrNotifications")
public class TillrNotificationPlugin extends Plugin {

    public static final String PREFS_NAME = "tillr_notifications";
    public static final String KEY_HOST = "host";
    public static final String KEY_PORT = "port";
    public static final String KEY_TOKEN = "token";
    public static final String KEY_SCHEME = "scheme";
    public static final String KEY_ALLOW_INSECURE = "allow_insecure";
    public static final String KEY_SEEN_IDS = "seen_ids";
    public static final String KEY_LAST_CREATED_AT = "last_created_at";
    public static final String KEY_HAS_WATERMARK = "has_watermark";

    public static final String EXTRA_TAP = "tillr_notif_tap";
    public static final String EXTRA_NOTIFICATION_ID = "notificationId";
    public static final String EXTRA_SESSION_ID = "sessionId";
    public static final String EXTRA_CONVERSATION_ID = "conversationId";
    public static final String EXTRA_AGENT = "agent";
    public static final String EXTRA_CWD = "cwd";
    public static final String EXTRA_PROJECT_NAME = "projectName";
    public static final String EXTRA_KIND = "kind";
    public static final String EXTRA_SCHEDULE_ID = "scheduleId";

    private static volatile boolean inForeground = false;
    private static volatile String activeSessionId = null;
    private static volatile String activeConversationId = null;

    private static final Object TAP_LOCK = new Object();
    private static JSObject pendingTap = null;
    private static volatile WeakReference<TillrNotificationPlugin> activeInstance = new WeakReference<>(null);

    @Override
    public void load() {
        super.load();
        activeInstance = new WeakReference<>(this);
    }

    /**
     * Capacitor keeps every URL with the app's host inside the WebView, ignoring scheme and port,
     * so a tapped link such as http://localhost:3000 would replace the app. Open those externally.
     * Everything else returns null and keeps Capacitor's default handling.
     */
    @Override
    public Boolean shouldOverrideLoad(Uri url) {
        String localUrl = bridge == null ? null : bridge.getLocalUrl();
        if (url == null || localUrl == null) {
            return null;
        }
        Uri app = Uri.parse(localUrl);
        String host = url.getHost();
        if (webPort(url) == -1 || host == null || !host.equalsIgnoreCase(app.getHost())) {
            return null;
        }
        if (url.getScheme().equalsIgnoreCase(app.getScheme()) && webPort(url) == webPort(app)) {
            return null;
        }
        try {
            getContext().startActivity(new Intent(Intent.ACTION_VIEW, url));
        } catch (ActivityNotFoundException e) {
            // No browser available: still keep the app where it is.
        }
        return true;
    }

    /** Port of an http(s) URL with the scheme default applied, or -1 for other schemes. */
    private static int webPort(Uri url) {
        String scheme = url.getScheme();
        int fallback;
        if ("http".equalsIgnoreCase(scheme)) {
            fallback = 80;
        } else if ("https".equalsIgnoreCase(scheme)) {
            fallback = 443;
        } else {
            return -1;
        }
        return url.getPort() == -1 ? fallback : url.getPort();
    }

    @Override
    protected void handleOnDestroy() {
        TillrNotificationPlugin current = activeInstance.get();
        if (current == this) {
            activeInstance = new WeakReference<>(null);
        }
        super.handleOnDestroy();
    }

    public static void setActivityForeground(boolean foreground) {
        inForeground = foreground;
    }

    static void setStateForTest(boolean foreground, String sessionId, String conversationId) {
        inForeground = foreground;
        activeSessionId = normalizeNullable(sessionId);
        activeConversationId = normalizeNullable(conversationId);
    }

    public static boolean shouldSuppress(String sessionId, String conversationId) {
        if (!inForeground) return false;
        String curSess = activeSessionId;
        String curConv = activeConversationId;
        boolean matchSession = curSess != null && !curSess.isEmpty() && curSess.equals(sessionId);
        boolean matchConv = curConv != null && !curConv.isEmpty()
                && conversationId != null && !conversationId.isEmpty()
                && curConv.equals(conversationId);
        return matchSession || matchConv;
    }

    static boolean isScheduleKind(String kind) {
        return "schedule_started".equals(kind)
                || "schedule_completed".equals(kind)
                || "schedule_failed".equals(kind);
    }

    public static void handleTapIntent(Intent intent) {
        if (intent == null || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) {
            return;
        }
        if (!intent.getBooleanExtra(EXTRA_TAP, false)) {
            return;
        }
        String notificationId = intent.getStringExtra(EXTRA_NOTIFICATION_ID);
        String sessionId = intent.getStringExtra(EXTRA_SESSION_ID);
        String conversationId = intent.getStringExtra(EXTRA_CONVERSATION_ID);
        String agent = intent.getStringExtra(EXTRA_AGENT);
        String cwd = intent.getStringExtra(EXTRA_CWD);
        String projectName = intent.getStringExtra(EXTRA_PROJECT_NAME);
        String kind = intent.getStringExtra(EXTRA_KIND);
        String scheduleId = intent.getStringExtra(EXTRA_SCHEDULE_ID);

        // Clear flag so configuration changes do not re-trigger the tap
        intent.removeExtra(EXTRA_TAP);

        boolean isSchedule = isScheduleKind(kind) || (scheduleId != null && !scheduleId.isEmpty());
        boolean validAgent = "agy".equals(agent) || "claude".equals(agent);
        boolean validCwd = cwd != null && !cwd.trim().isEmpty();
        if (!isSchedule && (!validAgent || !validCwd)) {
            return;
        }

        JSObject payload = new JSObject();
        payload.put(EXTRA_NOTIFICATION_ID, notificationId != null ? notificationId : JSONObject.NULL);
        payload.put(EXTRA_SESSION_ID, (sessionId != null && !sessionId.isEmpty()) ? sessionId : JSONObject.NULL);
        payload.put(EXTRA_CONVERSATION_ID, (conversationId != null && !conversationId.isEmpty()) ? conversationId : JSONObject.NULL);
        payload.put(EXTRA_AGENT, (agent != null && !agent.isEmpty()) ? agent : JSONObject.NULL);
        payload.put(EXTRA_CWD, cwd != null ? cwd : "");
        payload.put(EXTRA_PROJECT_NAME, projectName != null ? projectName : JSONObject.NULL);
        payload.put(EXTRA_KIND, (kind != null && !kind.isEmpty()) ? kind : JSONObject.NULL);
        payload.put(EXTRA_SCHEDULE_ID, (scheduleId != null && !scheduleId.isEmpty()) ? scheduleId : JSONObject.NULL);

        TillrNotificationPlugin instance = activeInstance.get();
        if (instance != null && instance.hasListeners("notificationTapped")) {
            synchronized (TAP_LOCK) {
                pendingTap = null;
            }
            instance.notifyListeners("notificationTapped", payload, false);
        } else {
            synchronized (TAP_LOCK) {
                pendingTap = payload;
            }
        }
    }

    @PluginMethod
    public void startService(PluginCall call) {
        String host = call.getString("host", "").trim();
        Integer portObj = call.getInt("port", 0);
        int port = portObj != null ? portObj : 0;
        String token = call.getString("token", "");
        Object schemeObj = call.getData().has("scheme") ? call.getData().opt("scheme") : "http";
        boolean allowInsecure = Boolean.TRUE.equals(call.getBoolean("allowInsecure", false));

        if (!"http".equals(schemeObj) && !"https".equals(schemeObj)) {
            call.reject("Invalid scheme");
            return;
        }
        String scheme = (String) schemeObj;
        if (!MinimalWebSocketClient.isAllowedHost(host, scheme, allowInsecure)) {
            call.reject("Invalid host: plain HTTP is limited to Tailscale, localhost "
                    + "and private IP addresses you agreed to");
            return;
        }
        if (port < 1 || port > 65535) {
            call.reject("Invalid port");
            return;
        }
        if (token == null || token.trim().isEmpty()) {
            call.reject("Missing auth token");
            return;
        }

        Context context = getContext();
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit()
                .putString(KEY_HOST, host)
                .putInt(KEY_PORT, port)
                .putString(KEY_TOKEN, token.trim())
                .putString(KEY_SCHEME, scheme)
                .putBoolean(KEY_ALLOW_INSECURE, allowInsecure)
                .apply();

        boolean running = false;
        boolean started = false;
        Intent serviceIntent = new Intent(context, TillrNotificationService.class);
        TillrNotificationService.pendingStarts.incrementAndGet();
        try {
            ContextCompat.startForegroundService(context, serviceIntent);
            started = true;
            running = true;
        } catch (SecurityException | IllegalStateException e) {
            running = TillrNotificationService.isRunning();
        } finally {
            if (!started) {
                TillrNotificationService.pendingStarts.decrementAndGet();
            }
        }

        JSObject ret = new JSObject();
        ret.put("running", running);
        call.resolve(ret);
    }

    @PluginMethod
    public void stopService(PluginCall call) {
        Context context = getContext();
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit().clear().apply();
        // Stopping a service before it called startForeground() crashes the app. A pending start
        // finds the cleared preferences and stops itself.
        if (TillrNotificationService.pendingStarts.get() == 0) {
            context.stopService(new Intent(context, TillrNotificationService.class));
        }
        call.resolve(new JSObject());
    }

    @PluginMethod
    public void setAppState(PluginCall call) {
        if (call.hasOption("inForeground")) {
            inForeground = Boolean.TRUE.equals(call.getBoolean("inForeground", inForeground));
        }
        if (call.getData().has("activeSessionId")) {
            activeSessionId = normalizeNullable(call.getData().optString("activeSessionId", null));
        }
        if (call.getData().has("activeConversationId")) {
            activeConversationId = normalizeNullable(call.getData().optString("activeConversationId", null));
        }
        call.resolve(new JSObject());
    }

    @PluginMethod
    public void consumePendingTap(PluginCall call) {
        JSObject tap;
        synchronized (TAP_LOCK) {
            tap = pendingTap;
            pendingTap = null;
        }
        JSObject ret = new JSObject();
        ret.put("target", tap != null ? tap : JSONObject.NULL);
        call.resolve(ret);
    }

    @PluginMethod
    public void isServiceRunning(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("running", TillrNotificationService.isRunning());
        call.resolve(ret);
    }

    private static String normalizeNullable(String value) {
        if (value == null || value.isEmpty() || "null".equals(value)) {
            return null;
        }
        return value;
    }
}
