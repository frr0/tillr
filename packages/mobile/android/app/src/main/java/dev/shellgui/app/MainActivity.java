package dev.shellgui.app;

import android.content.Intent;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(HelmNotificationPlugin.class);
        super.onCreate(savedInstanceState);
        if (savedInstanceState == null) {
            HelmNotificationPlugin.handleTapIntent(getIntent());
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        HelmNotificationPlugin.handleTapIntent(intent);
    }

    @Override
    public void onResume() {
        super.onResume();
        HelmNotificationPlugin.setActivityForeground(true);
    }

    @Override
    public void onPause() {
        HelmNotificationPlugin.setActivityForeground(false);
        super.onPause();
    }
}
