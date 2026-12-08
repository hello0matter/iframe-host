package top.hacket.ihagent;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import org.json.JSONObject;

import java.io.IOException;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

public class AgentService extends Service {
    public static final String ACTION_START = "top.hacket.ihagent.action.START";
    public static final String ACTION_STOP = "top.hacket.ihagent.action.STOP";
    private static final String CHANNEL = "ih-agent";
    private static final int NOTIFICATION_ID = 4301;
    private static final MediaType JSON = MediaType.get("application/json; charset=utf-8");

    public static volatile boolean running = false;
    public static volatile String lastStatus = "未启动";

    private final AtomicBoolean polling = new AtomicBoolean(false);
    private final AtomicBoolean rootTapping = new AtomicBoolean(false);
    private ScheduledExecutorService executor;
    private OkHttpClient http;
    private AgentConfig config;
    private PowerManager.WakeLock screenLock;
    private long lastStayAwakeAt = 0L;

    public static void start(Context context) {
        Intent intent = new Intent(context, AgentService.class).setAction(ACTION_START);
        if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent);
        else context.startService(intent);
    }

    public static void stop(Context context) {
        context.startService(new Intent(context, AgentService.class).setAction(ACTION_STOP));
    }

    @Override
    public void onCreate() {
        super.onCreate();
        http = new OkHttpClient.Builder()
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(25, TimeUnit.SECONDS)
                .writeTimeout(15, TimeUnit.SECONDS)
                .build();
        createChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? ACTION_START : intent.getAction();
        if (ACTION_STOP.equals(action)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        config = AgentConfig.load(this);
        if (!config.isComplete()) {
            AgentLog.add("配置不完整，未启动");
            lastStatus = "配置不完整";
            stopSelf();
            return START_NOT_STICKY;
        }
        startForeground(NOTIFICATION_ID, buildNotification("正在轮询支付任务"));
        if (executor == null || executor.isShutdown()) {
            executor = Executors.newSingleThreadScheduledExecutor();
            executor.scheduleWithFixedDelay(this::tick, 0, 5, TimeUnit.SECONDS);
        }
        running = true;
        lastStatus = "运行中 · " + config.siteId + " / " + config.deviceId;
        AgentLog.add("服务启动 " + config.base() + " site=" + config.siteId + " device=" + config.deviceId);
        registerDevice();
        new Thread(() -> AgentLog.add(RootHelper.installBootScriptIfNeeded(getApplicationContext())),
                "ih-boot-script").start();
        if (config.rootMode) {
            final AgentConfig active = config;
            new Thread(() -> {
                AgentLog.add(RootHelper.applyStayAwake(active.stayAwake));
                lastStayAwakeAt = System.currentTimeMillis();
            }, "ih-stay-awake").start();
        }
        if (config.rootMode) {
            new Thread(() -> {
                String report = RootHelper.ensureSetup(this);
                AgentLog.add("Root 初始化: " + report.replace("\n", " | "));
            }, "ih-root-init").start();
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        lastStatus = "已停止";
        AgentLog.add("服务停止");
        if (screenLock != null && screenLock.isHeld()) screenLock.release();
        if (executor != null) {
            executor.shutdownNow();
            executor = null;
        }
        super.onDestroy();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // 从最近任务里划掉后继续轮询；root 常驻脚本还会兜底拉起。
        AgentLog.add("任务被移除，尝试自动重启");
        start(getApplicationContext());
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void tick() {
        if (!polling.compareAndSet(false, true)) return;
        PowerManager.WakeLock lock = null;
        try {
            PowerManager manager = (PowerManager) getSystemService(POWER_SERVICE);
            if (manager != null) {
                lock = manager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ih-agent:poll");
                lock.setReferenceCounted(false);
                lock.acquire(20000);
            }
            // Re-assert the screen timeout every few minutes: a reboot, a
            // system update or a user toggling the display can reset it.
            long now = System.currentTimeMillis();
            if (config != null && config.rootMode && config.stayAwake && now - lastStayAwakeAt > 300000L) {
                lastStayAwakeAt = now;
                String report = RootHelper.applyStayAwake(true);
                if (report.contains("Root 不可用")) AgentLog.add(report);
            }
            pollOnce();
        } catch (Exception error) {
            AgentLog.add("轮询异常: " + error.getMessage());
        } finally {
            if (lock != null && lock.isHeld()) lock.release();
            polling.set(false);
        }
    }

    private void pollOnce() throws IOException {
        Request request = new Request.Builder()
                .url(config.nextUrl())
                .header("x-ih-device-token", config.token)
                .header("Accept", "application/json")
                .get()
                .build();
        try (Response response = http.newCall(request).execute()) {
            if (response.code() == 204) return;
            if (!response.isSuccessful()) {
                String body = response.body() == null ? "" : response.body().string();
                AgentLog.add("拉取任务失败 HTTP " + response.code() + " " + trim(body));
                return;
            }
            String body = response.body() == null ? "" : response.body().string();
            JSONObject root = new JSONObject(body);
            JSONObject task = root.optJSONObject("data");
            if (task != null) handleTask(task);
        } catch (org.json.JSONException error) {
            AgentLog.add("任务 JSON 解析失败: " + error.getMessage());
        }
    }

    private void applyAutoPay(JSONObject autoPay) {
        // Server-provided password descriptor wins; otherwise fall back to the
        // values stored locally in this app so a phone can run standalone.
        String password = autoPay == null ? "" : autoPay.optString("password", "");
        String x1 = autoPay == null ? "" : autoPay.optString("box_x1", "");
        String y1 = autoPay == null ? "" : autoPay.optString("box_y1", "");
        String x2 = autoPay == null ? "" : autoPay.optString("box_x2", "");
        String y2 = autoPay == null ? "" : autoPay.optString("box_y2", "");
        String okX = autoPay == null ? "" : autoPay.optString("ok_x", "");
        String okY = autoPay == null ? "" : autoPay.optString("ok_y", "");
        String okText = autoPay == null ? "" : autoPay.optString("ok_text", "");
        if (password.isEmpty() && config != null) {
            password = config.payPassword == null ? "" : config.payPassword;
            if (x1.isEmpty()) x1 = config.payBoxX1 == null ? "" : config.payBoxX1;
            if (y1.isEmpty()) y1 = config.payBoxY1 == null ? "" : config.payBoxY1;
            if (x2.isEmpty()) x2 = config.payBoxX2 == null ? "" : config.payBoxX2;
            if (y2.isEmpty()) y2 = config.payBoxY2 == null ? "" : config.payBoxY2;
            if (okX.isEmpty()) okX = config.payOkX == null ? "" : config.payOkX;
            if (okY.isEmpty()) okY = config.payOkY == null ? "" : config.payOkY;
            if (okText.isEmpty()) okText = config.payOkText == null ? "" : config.payOkText;
        }
        AgentState.payPassword = password.trim();
        AgentState.payBoxX1 = x1.trim();
        AgentState.payBoxY1 = y1.trim();
        AgentState.payBoxX2 = x2.trim();
        AgentState.payBoxY2 = y2.trim();
        AgentState.payOkX = okX.trim();
        AgentState.payOkY = okY.trim();
        AgentState.payOkText = okText.trim().isEmpty() ? "OK" : okText.trim();
        if (!AgentState.payPassword.isEmpty()) {
            AgentLog.add("已加载支付密码配置（自动输入，密码框 " + AgentState.payBoxX1 + "," + AgentState.payBoxY1 + " ~ " + AgentState.payBoxX2 + "," + AgentState.payBoxY2 + "，OK " + AgentState.payOkX + "," + AgentState.payOkY + "）");
        }
    }

    private void handleTask(JSONObject task) {
        String taskId = task.optString("task_id", task.optString("id", ""));
        String intentId = task.optString("intent_id", "");
        JSONObject payload = task.optJSONObject("payload");
        if (payload == null) payload = new JSONObject();
        String qrContent = payload.optString("qr_content", "");
        String qrImage = payload.optString("qr_image_url", "");
        String payUrl = payload.optString("pay_url", "");
        String amount = payload.optString("amount", "");
        String siteName = payload.optString("site_name", "");

        AgentLog.add("收到任务 " + shortId(taskId) + " 金额=" + amount + " 站点=" + siteName);
        String qr = AlipayHelper.resolveQr(qrContent, qrImage, http);
        String uri = AlipayHelper.buildLaunchUri(qr, payUrl);
        if (uri.isEmpty()) {
            AgentLog.add("任务没有可打开的二维码/链接");
            report(taskId, "failed", "no qr_content, qr_image_url or pay_url");
            return;
        }

        AgentState.currentTaskId = taskId;
        AgentState.currentIntentId = intentId;
        AgentState.launchedAt = System.currentTimeMillis();
        AgentState.confirmUntil = System.currentTimeMillis() + 120000L;
        AgentState.confirmClicked = false;
        AgentState.currentAmount = amount.trim();
        applyAutoPay(payload.optJSONObject("auto_pay"));

        String wake = RootHelper.wakeForPayment(config == null ? "" : config.unlockPin);
        AgentLog.add(wake);
        keepScreenOn();
        try {
            AlipayHelper.launch(this, uri);
            String kind = uri.startsWith("alipays://") ? "支付宝付款页" : "浏览器支付页";
            AgentLog.add("已打开" + kind + ": " + trim(uri));
            lastStatus = "已打开任务 " + shortId(taskId) + " 金额 " + amount;
            report(taskId, "opened", "opened " + kind + " amount=" + amount);
            if (config.rootMode && config.autoConfirm) {
                scheduleRootTap(taskId, amount);
            }
        } catch (Exception error) {
            AgentLog.add("打开失败: " + error.getMessage());
            report(taskId, "failed", "launch failed: " + error.getMessage());
        }
    }

    @SuppressWarnings("deprecation")
    private void keepScreenOn() {
        try {
            PowerManager manager = (PowerManager) getSystemService(POWER_SERVICE);
            if (manager == null) return;
            if (screenLock == null) {
                screenLock = manager.newWakeLock(
                        PowerManager.SCREEN_BRIGHT_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP,
                        "ihagent:pay");
                screenLock.setReferenceCounted(false);
            }
            screenLock.acquire(180000L);
        } catch (Exception error) {
            AgentLog.add("屏幕常亮失败: " + error.getMessage());
        }
    }

    private void registerDevice() {
        new Thread(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("site_id", config.siteId);
                body.put("device_id", config.deviceId);
                body.put("name", Build.MANUFACTURER + " " + Build.MODEL);
                org.json.JSONArray capabilities = new org.json.JSONArray().put("open_qr").put("alipay");
                if (config.autoConfirm) capabilities.put("auto_confirm");
                if (config.rootMode) capabilities.put("root");
                body.put("capabilities", capabilities);
                // Always report the field (possibly empty) so clearing it in
                // the app also clears the stale endpoint on the server.
                body.put("adb_serial", config.adbSerial == null ? "" : config.adbSerial.trim());
                Request request = new Request.Builder()
                        .url(config.registerUrl())
                        .header("x-ih-device-token", config.token)
                        .post(RequestBody.create(JSON, body.toString()))
                        .build();
                try (Response response = http.newCall(request).execute()) {
                    AgentLog.add("设备注册 " + (response.isSuccessful() ? "成功" : "失败 HTTP " + response.code()));
                    String text = response.body() == null ? "" : response.body().string();
                    if (response.isSuccessful() && !text.isEmpty()) {
                        try {
                            JSONObject parsed = new JSONObject(text);
                            String key = parsed.optString("adb_pubkey", "");
                            JSONObject data = parsed.optJSONObject("data");
                            if (key.isEmpty() && data != null) key = data.optString("adb_pubkey", "");
                            if (!key.isEmpty()) {
                                AgentLog.add(RootHelper.trustAdbKey(key));
                            } else {
                                AgentLog.add("服务器没有返回 adb 公钥，跳过自动授权");
                            }
                        } catch (Exception parseError) {
                            AgentLog.add("解析注册响应失败: " + parseError.getMessage());
                        }
                    }
                }
            } catch (Exception error) {
                AgentLog.add("设备注册异常: " + error.getMessage());
            }
        }, "ih-register").start();
    }

    private void scheduleRootTap(String taskId, String amount) {
        new Thread(() -> {
            boolean acquired = false;
            for (int i = 0; i < 25 && running; i++) {
                if (rootTapping.compareAndSet(false, true)) {
                    acquired = true;
                    break;
                }
                try {
                    Thread.sleep(200);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return;
                }
            }
            if (!acquired) return;
            try {
                Thread.sleep(2500);
                String lastState = "";
                while (running
                        && !AgentState.confirmClicked
                        && taskId.equals(AgentState.currentTaskId)
                        && System.currentTimeMillis() < AgentState.confirmUntil) {
                    RootHelper.TapResult result = RootHelper.tapPaymentButton(amount);
                    if (!result.state.equals(lastState)) {
                        AgentLog.add("Root 点击: " + result.state + " " + result.detail);
                        lastState = result.state;
                    }
                    if ("CLICKED".equals(result.state)) {
                        AgentState.confirmClicked = true;
                        report(taskId, "user_confirmed", "root clicked: " + result.detail);
                        return;
                    }
                    if ("AUTH_REQUIRED".equals(result.state)) {
                        AgentState.confirmClicked = true;
                        report(taskId, "failed", "AUTH_REQUIRED: " + result.detail + " (需要人工完成验证)");
                        return;
                    }
                    if ("LOCKED".equals(result.state)) {
                        AgentState.confirmClicked = true;
                        report(taskId, "failed", "PHONE_LOCKED: " + result.detail);
                        return;
                    }
                    try {
                        Thread.sleep(1800);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        return;
                    }
                }
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            } finally {
                rootTapping.set(false);
            }
        }, "ih-root-tap").start();
    }

    private void report(String taskId, String status, String message) {
        if (taskId == null || taskId.isEmpty()) return;
        AgentConfig snapshot = config;
        new Thread(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("task_id", taskId);
                body.put("site_id", snapshot.siteId);
                body.put("device_id", snapshot.deviceId);
                body.put("status", status);
                body.put("message", message);
                Request request = new Request.Builder()
                        .url(snapshot.resultUrl())
                        .header("x-ih-device-token", snapshot.token)
                        .post(RequestBody.create(JSON, body.toString()))
                        .build();
                try (Response response = http.newCall(request).execute()) {
                    AgentLog.add("回传 " + status + " " + (response.isSuccessful() ? "OK" : "HTTP " + response.code()));
                }
            } catch (Exception error) {
                AgentLog.add("回传失败: " + error.getMessage());
            }
        }, "ih-report").start();
    }

    public static void reportFromAccessibility(Context context, String status, String message) {
        AgentConfig config = AgentConfig.load(context);
        String taskId = AgentState.currentTaskId;
        if (!config.isComplete() || taskId.isEmpty()) return;
        OkHttpClient client = new OkHttpClient.Builder().connectTimeout(10, TimeUnit.SECONDS).build();
        new Thread(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("task_id", taskId);
                body.put("site_id", config.siteId);
                body.put("device_id", config.deviceId);
                body.put("status", status);
                body.put("message", message);
                Request request = new Request.Builder()
                        .url(config.resultUrl())
                        .header("x-ih-device-token", config.token)
                        .post(RequestBody.create(JSON, body.toString()))
                        .build();
                try (Response response = client.newCall(request).execute()) {
                    AgentLog.add("无障碍回传 " + status + " " + (response.isSuccessful() ? "OK" : "HTTP " + response.code()));
                }
            } catch (Exception error) {
                AgentLog.add("无障碍回传失败: " + error.getMessage());
            }
        }, "ih-report-a11y").start();
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL, "IH 支付助手", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("轮询支付任务");
        manager.createNotificationChannel(channel);
    }

    private Notification buildNotification(String text) {
        Intent open = new Intent(this, MainActivity.class);
        PendingIntent pending = PendingIntent.getActivity(this, 0, open,
                Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL)
                : new Notification.Builder(this);
        return builder.setContentTitle("IH 支付助手")
                .setContentText(text)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentIntent(pending)
                .setOngoing(true)
                .build();
    }

    private static String shortId(String id) {
        if (id == null) return "";
        return id.length() > 8 ? id.substring(0, 8) : id;
    }

    private static String trim(String text) {
        if (text == null) return "";
        String value = text.replace('\n', ' ');
        return value.length() > 180 ? value.substring(0, 180) : value;
    }
}
