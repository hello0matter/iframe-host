package com.vone.vmq;

import android.content.Context;
import android.content.SharedPreferences;
import android.text.TextUtils;

import java.util.Map;

/**
 * Persistent notification identity store.
 *
 * <p>Android only delivers new notifications while the listener is connected. When the
 * phone was off, or the app process was killed, a payment notification can still sit in
 * the shade. On reconnect we replay {@code getActiveNotifications()}; this store makes
 * that replay idempotent across process restarts so the same payment is never reported
 * twice, while a notification that was never reported is still delivered.</p>
 */
public final class NotificationDedup {
    private static final String PREFS = "notification_dedup";
    private static final long RETENTION_MS = 48L * 60L * 60L * 1000L;
    private static final long SAME_AMOUNT_WINDOW_MS = 30L * 60L * 1000L;
    private static final int MAX_ENTRIES = 600;

    private NotificationDedup() {}

    /** True when this exact notification (or a same-amount update) was already reported. */
    public static synchronized boolean isDuplicate(Context context, String notificationKey, long postTime) {
        if (TextUtils.isEmpty(notificationKey)) return false;
        String raw = prefs(context).getString(notificationKey, "");
        if (TextUtils.isEmpty(raw)) return false;
        Entry entry = Entry.parse(raw);
        if (entry == null) return false;
        return entry.postTime == postTime;
    }

    /** True when the same notification was updated a moment later with the same amount. */
    public static synchronized boolean isSameAmountUpdate(Context context, String notificationKey,
                                                         long postTime, String amount) {
        if (TextUtils.isEmpty(notificationKey) || TextUtils.isEmpty(amount)) return false;
        Entry entry = Entry.parse(prefs(context).getString(notificationKey, ""));
        if (entry == null || entry.postTime == postTime) return false;
        long now = System.currentTimeMillis();
        return now - entry.seenAt < SAME_AMOUNT_WINDOW_MS && amount.equals(entry.amount);
    }

    public static synchronized void mark(Context context, String notificationKey, long postTime, String amount) {
        if (TextUtils.isEmpty(notificationKey)) return;
        SharedPreferences prefs = prefs(context);
        long now = System.currentTimeMillis();
        SharedPreferences.Editor editor = prefs.edit();
        editor.putString(notificationKey, now + "|" + postTime + "|" + (amount == null ? "" : amount));
        prune(prefs, editor, now);
        editor.apply();
    }

    private static void prune(SharedPreferences prefs, SharedPreferences.Editor editor, long now) {
        Map<String, ?> all = prefs.getAll();
        if (all.size() <= MAX_ENTRIES) {
            for (Map.Entry<String, ?> entry : all.entrySet()) {
                Entry parsed = Entry.parse(String.valueOf(entry.getValue()));
                if (parsed != null && now - parsed.seenAt > RETENTION_MS) editor.remove(entry.getKey());
            }
            return;
        }
        String oldestKey = null;
        long oldest = Long.MAX_VALUE;
        for (Map.Entry<String, ?> entry : all.entrySet()) {
            Entry parsed = Entry.parse(String.valueOf(entry.getValue()));
            long seenAt = parsed == null ? 0 : parsed.seenAt;
            if (seenAt < oldest) {
                oldest = seenAt;
                oldestKey = entry.getKey();
            }
        }
        if (oldestKey != null) editor.remove(oldestKey);
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static final class Entry {
        final long seenAt;
        final long postTime;
        final String amount;

        Entry(long seenAt, long postTime, String amount) {
            this.seenAt = seenAt;
            this.postTime = postTime;
            this.amount = amount;
        }

        static Entry parse(String raw) {
            if (TextUtils.isEmpty(raw)) return null;
            String[] parts = raw.split("\\|", -1);
            if (parts.length < 3) return null;
            try {
                return new Entry(Long.parseLong(parts[0]), Long.parseLong(parts[1]), parts[2]);
            } catch (NumberFormatException e) {
                return null;
            }
        }
    }
}
