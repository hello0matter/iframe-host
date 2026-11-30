package com.vone.vmq;

import android.text.TextUtils;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.util.concurrent.TimeUnit;

import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;

/** Shared delivery path for immediate notification pushes and WorkManager retries. */
public final class PaymentPushSender {
    private static final OkHttpClient CLIENT = new OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build();

    private PaymentPushSender() {
    }

    public interface Listener {
        void onSuccess(String responseBody);

        void onFailure(String error);
    }

    public static void sendNow(String host, String key, PaymentPushQueue.Item item, Listener listener) {
        Request request = buildRequest(host, key, item);
        CLIENT.newCall(request).enqueue(new Callback() {
            @Override
            public void onFailure(Call call, IOException e) {
                listener.onFailure(errorMessage(e));
            }

            @Override
            public void onResponse(Call call, Response response) {
                try (Response closed = response) {
                    String body = readBody(closed);
                    listener.onSuccess(body);
                } catch (IOException e) {
                    listener.onFailure(errorMessage(e));
                }
            }
        });
    }

    public static String sendBlocking(String host, String key, PaymentPushQueue.Item item) throws IOException {
        Request request = buildRequest(host, key, item);
        try (Response response = CLIENT.newCall(request).execute()) {
            return readBody(response);
        }
    }

    private static Request buildRequest(String host, String key, PaymentPushQueue.Item item) {
        // The queue timestamp is stable across retries, so the server can deduplicate
        // the same payment event even if an immediate request and a worker overlap.
        String timestamp = String.valueOf(item.createdAt);
        String url = ProtocolUtil.appPushUrl(host, item.type, item.price, timestamp, key);
        return new Request.Builder().url(url).get().build();
    }

    private static String readBody(Response response) throws IOException {
        String body = response.body() != null ? response.body().string() : "";
        if (!response.isSuccessful()) {
            throw new IOException("HTTP " + response.code());
        }
        try {
            JSONObject json = new JSONObject(body);
            if (json.optInt("code", -1) != 1) {
                String message = json.optString("msg", "").trim();
                throw new IOException("业务失败: " + (TextUtils.isEmpty(message) ? "unknown" : message));
            }
        } catch (JSONException e) {
            throw new IOException("无效业务响应", e);
        }
        return body;
    }

    private static String errorMessage(IOException error) {
        if (error == null) {
            return "网络错误";
        }
        return TextUtils.isEmpty(error.getMessage()) ? error.getClass().getSimpleName() : error.getMessage();
    }
}
