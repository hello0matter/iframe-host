package com.vone.vmq;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Manual/root trigger: rescan the notification shade for payment notifications. */
public class ReplayReceiver extends BroadcastReceiver {
    public static final String ACTION_REPLAY = "com.vone.vmq.action.REPLAY";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !ACTION_REPLAY.equals(intent.getAction())) return;
        NeNotificationService2.replayActiveNotifications(context, "broadcast");
    }
}
