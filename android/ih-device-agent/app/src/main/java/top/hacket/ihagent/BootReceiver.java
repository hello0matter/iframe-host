package top.hacket.ihagent;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Restart the payment agent after a reboot or an app update. */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action)
                && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)
                && !Intent.ACTION_LOCKED_BOOT_COMPLETED.equals(action)) {
            return;
        }
        AgentLog.add("开机/更新后自动启动");
        AgentService.start(context);
    }
}
