package com.vone.vmq;

import android.content.Context;
import android.text.TextUtils;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import java.util.List;
import java.util.concurrent.TimeUnit;

public class PaymentPushWorker extends Worker {
    private static final String TAG = "PaymentPushWorker";
    private static final String UNIQUE_WORK_NAME = "payment_push_drain";
    private static final int BATCH_SIZE = 20;

    public PaymentPushWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    public static void enqueue(Context context) {
        Constraints constraints = new Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build();
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(PaymentPushWorker.class)
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                .build();
        WorkManager.getInstance(context.getApplicationContext())
                .enqueueUniqueWork(UNIQUE_WORK_NAME, ExistingWorkPolicy.REPLACE, request);
    }

    @NonNull
    @Override
    public Result doWork() {
        Context context = getApplicationContext();
        String host = SecurePrefs.getHost(context);
        String key = SecurePrefs.getKey(context);
        if (TextUtils.isEmpty(host) || TextUtils.isEmpty(key)) {
            LogStore.w(context, TAG, "Payment push queue is waiting for host/key config");
            return Result.retry();
        }

        int expired = PaymentPushQueue.pruneExpired(context, 23L * 60L * 60L * 1000L);
        if (expired > 0) {
            LogStore.i(context, TAG, "Dropped " + expired + " payment push(es) older than the server window");
        }
        List<PaymentPushQueue.Item> items = PaymentPushQueue.pending(context, BATCH_SIZE);
        if (items.isEmpty()) {
            return Result.success();
        }

        boolean shouldRetry = false;
        for (PaymentPushQueue.Item item : items) {
            try {
                String body = PaymentPushSender.sendBlocking(host, key, item);
                PaymentPushQueue.markSuccess(context, item.id);
                LogStore.i(context, TAG, "Queued payment push succeeded, id=" + item.id
                        + ", " + Redactor.redact(body));
            } catch (Exception e) {
                shouldRetry = true;
                String message = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                PaymentPushQueue.markFailure(context, item.id, message);
                Log.w(TAG, "Queued payment push failed, id=" + item.id + ", " + message, e);
                LogStore.w(context, TAG, "Queued payment push failed, id=" + item.id + ", " + message);
            }
        }

        boolean hasMorePending = !PaymentPushQueue.pending(context, 1).isEmpty();
        return (shouldRetry || hasMorePending) ? Result.retry() : Result.success();
    }

}
