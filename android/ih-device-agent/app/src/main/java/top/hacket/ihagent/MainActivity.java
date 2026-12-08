package top.hacket.ihagent;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.text.TextUtils;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.TextView;
import android.widget.Toast;

public class MainActivity extends Activity {
    private EditText baseUrl;
    private EditText siteId;
    private EditText deviceId;
    private EditText deviceToken;
    private EditText adbSerial;
    private EditText pairingInput;
    private CheckBox autoConfirm;
    private CheckBox rootMode;
    private CheckBox stayAwake;
    private EditText unlockPin;
    private Button rootSetup;
    private Button toggleService;
    private TextView status;
    private TextView logView;
    private final Handler handler = new Handler(Looper.getMainLooper());

    private final Runnable refresh = new Runnable() {
        @Override
        public void run() {
            status.setText(AgentService.lastStatus
                    + "\n无障碍自动确认: " + (isAccessibilityEnabled() ? "已开启" : "未开启")
                    + "\n" + RootHelper.statusLine()
                    + "\n常亮: " + (stayAwake != null && stayAwake.isChecked() ? "已开启" : "已关闭")
                    + "\n设备: " + Build.MANUFACTURER + " " + Build.MODEL);
            logView.setText(AgentLog.dump());
            toggleService.setText(AgentService.running ? "停止" : "启动");
            handler.postDelayed(this, 1000);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        baseUrl = findViewById(R.id.baseUrl);
        siteId = findViewById(R.id.siteId);
        deviceId = findViewById(R.id.deviceId);
        deviceToken = findViewById(R.id.deviceToken);
        adbSerial = findViewById(R.id.adbSerial);
        pairingInput = findViewById(R.id.pairingInput);
        autoConfirm = findViewById(R.id.autoConfirm);
        rootMode = findViewById(R.id.rootMode);
        stayAwake = findViewById(R.id.stayAwake);
        unlockPin = findViewById(R.id.unlockPin);
        rootSetup = findViewById(R.id.rootSetup);
        toggleService = findViewById(R.id.toggleService);
        status = findViewById(R.id.status);
        logView = findViewById(R.id.logView);

        AgentConfig config = AgentConfig.load(this);
        baseUrl.setText(config.baseUrl);
        siteId.setText(config.siteId);
        deviceId.setText(config.deviceId);
        deviceToken.setText(config.token);
        adbSerial.setText(config.adbSerial);
        autoConfirm.setChecked(config.autoConfirm);
        rootMode.setChecked(config.rootMode);
        stayAwake.setChecked(config.stayAwake);
        unlockPin.setText(config.unlockPin);

        findViewById(R.id.applyPairing).setOnClickListener(view -> applyPairing());
        findViewById(R.id.writeBootScript).setOnClickListener(view -> {
            toast("正在写入开机常驻脚本…");
            new Thread(() -> {
                String report = RootHelper.installBootScript(MainActivity.this);
                AgentLog.add(report);
                runOnUiThread(() -> toast(report));
            }, "ih-boot-script").start();
        });
        toggleService.setOnClickListener(view -> toggle());
        rootSetup.setOnClickListener(view -> runRootSetup());
        findViewById(R.id.testWake).setOnClickListener(view -> testWake());
        findViewById(R.id.applyStayAwake).setOnClickListener(view -> applyStayAwake());
        findViewById(R.id.openAccessibility).setOnClickListener(view ->
                startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)));
        findViewById(R.id.ignoreBattery).setOnClickListener(view -> requestIgnoreBattery());
        findViewById(R.id.clearLog).setOnClickListener(view -> {
            AgentLog.clear();
            logView.setText("");
        });

        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 10);
        }
        if (config.rootMode && RootHelper.rootKnown < 0) {
            new Thread(() -> RootHelper.isRootAvailable(), "ih-root-check").start();
        }
        // 每次打开 App 都检查一次；只有版本变化时才真正调用 su 重写脚本。
        new Thread(() -> {
            String report = RootHelper.installBootScriptIfNeeded(getApplicationContext());
            AgentLog.add(report);
        }, "ih-boot-script-auto").start();
    }

    private void applyPairing() {
        AgentConfig config = AgentConfig.parsePairing(pairingInput.getText().toString());
        if (config == null) {
            toast("配对串无效");
            return;
        }
        baseUrl.setText(config.baseUrl);
        siteId.setText(config.siteId);
        deviceId.setText(config.deviceId);
        deviceToken.setText(config.token);
        adbSerial.setText(config.adbSerial);
        autoConfirm.setChecked(config.autoConfirm);
        rootMode.setChecked(config.rootMode);
        toast("已填充，点启动");
    }

    private void toggle() {
        if (AgentService.running) {
            AgentService.stop(this);
            toast("正在停止");
            return;
        }
        AgentConfig config = collect();
        if (!config.isComplete()) {
            toast("请先填写服务器、站点、设备 ID 和令牌");
            return;
        }
        config.save(this);
        AgentService.start(this);
        toast("已启动");
    }

    private AgentConfig collect() {
        AgentConfig config = new AgentConfig();
        config.baseUrl = baseUrl.getText().toString().trim();
        config.siteId = siteId.getText().toString().trim();
        config.deviceId = deviceId.getText().toString().trim();
        config.token = deviceToken.getText().toString().trim();
        config.adbSerial = adbSerial.getText().toString().trim();
        config.autoConfirm = autoConfirm.isChecked();
        config.rootMode = rootMode.isChecked();
        config.stayAwake = stayAwake.isChecked();
        config.unlockPin = unlockPin.getText().toString().trim();
        config.save(this);
        return config;
    }

    private void runRootSetup() {
        rootSetup.setEnabled(false);
        toast("正在申请 Root 授权…");
        new Thread(() -> {
            String report = RootHelper.ensureSetup(this);
            boolean available = RootHelper.rootKnown == 1;
            handler.post(() -> {
                rootSetup.setEnabled(true);
                if (available) {
                    rootMode.setChecked(true);
                    collect();
                }
                toast(available ? "Root 授权完成" : "Root 不可用，请先在 Root 管理器里允许本应用");
                logView.setText(AgentLog.dump());
            });
            AgentLog.add("Root 一键授权: " + report.replace("\n", " | "));
        }, "ih-root-setup").start();
    }

    private void applyStayAwake() {
        AgentConfig config = collect();
        toast("正在应用常亮设置…");
        new Thread(() -> {
            String report = RootHelper.applyStayAwake(config.stayAwake);
            AgentLog.add("常亮设置: " + report);
            handler.post(() -> toast(report));
        }, "ih-stay-awake").start();
    }

    private void testWake() {
        AgentConfig config = collect();
        toast("正在测试唤醒/解锁…");
        new Thread(() -> {
            String report = RootHelper.wakeForPayment(config.unlockPin);
            AgentLog.add("测试唤醒: " + report);
            handler.post(() -> toast(report));
        }, "ih-test-wake").start();
    }

    private void requestIgnoreBattery() {
        if (Build.VERSION.SDK_INT < 23) return;
        PowerManager manager = (PowerManager) getSystemService(POWER_SERVICE);
        if (manager != null && manager.isIgnoringBatteryOptimizations(getPackageName())) {
            toast("已经忽略电池优化");
            return;
        }
        Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:" + getPackageName()));
        try {
            startActivity(intent);
        } catch (Exception error) {
            startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
        }
    }

    private boolean isAccessibilityEnabled() {
        String enabled = Settings.Secure.getString(getContentResolver(),
                Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        if (TextUtils.isEmpty(enabled)) return false;
        return enabled.contains(getPackageName() + "/" + AutoConfirmService.class.getName());
    }

    private void toast(String message) {
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show();
    }

    @Override
    protected void onResume() {
        super.onResume();
        handler.post(refresh);
    }

    @Override
    protected void onPause() {
        super.onPause();
        handler.removeCallbacks(refresh);
    }
}
