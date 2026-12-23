package dev.tillr.app;

import android.content.Intent;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(TillrNotificationPlugin.class);
        super.onCreate(savedInstanceState);
        if (savedInstanceState == null) {
            TillrNotificationPlugin.handleTapIntent(getIntent());
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        TillrNotificationPlugin.handleTapIntent(intent);
    }

    @Override
    public void onResume() {
        super.onResume();
        TillrNotificationPlugin.setActivityForeground(true);
    }

    @Override
    public void onPause() {
        TillrNotificationPlugin.setActivityForeground(false);
        super.onPause();
    }
}
