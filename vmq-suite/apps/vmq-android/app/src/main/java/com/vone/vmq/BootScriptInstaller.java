package com.vone.vmq;

import android.content.Context;
import android.content.SharedPreferences;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileWriter;
import java.io.InputStream;
import java.io.InputStreamReader;

/**
 * Installs the shared boot keeper script into /data/adb/service.d.
 *
 * <p>This is not a Magisk module. /data/adb/service.d is a plain directory of
 * shell scripts that Magisk / KernelSU / APatch run on every boot. The script
 * keeps both the VMQ listener and the IH payment agent alive and replays
 * notifications that arrived while the apps were down.</p>
 */
public final class BootScriptInstaller {
    private static final String PREFS = "boot_script";
    private static final String KEY_VERSION = "version";
    private static final String ASSET = "ih-agents.sh";
    private static final String TARGET = "/data/adb/service.d/ih-agents.sh";
    private static final String AGENT_PACKAGE = "top.hacket.ihagent";

    private BootScriptInstaller() {}

    /** Called on app open: writes the script only when it is missing or outdated. */
    public static synchronized String installIfNeeded(Context context) {
        int version = versionCode(context);
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        int installed = prefs.getInt(KEY_VERSION, -1);
        if (installed == version && exists()) {
            return "开机脚本: 已存在";
        }
        return install(context, version, prefs);
    }

    private static boolean exists() {
        ShellResult result = sh("test -f " + TARGET + " && echo PRESENT || echo MISSING", 10);
        return result.output.contains("PRESENT");
    }

    private static String install(Context context, int version, SharedPreferences prefs) {
        String script = readAsset(context);
        if (script == null || script.trim().isEmpty()) {
            return "开机脚本: 内置脚本为空";
        }
        script = script.replace("VMQ_PKG=\"com.vone.vmq.httptest\"",
                "VMQ_PKG=\"" + context.getPackageName() + "\"");
        String agent = isInstalled(context, AGENT_PACKAGE) ? AGENT_PACKAGE : "";
        script = script.replace("AGENT_PKG=\"top.hacket.ihagent\"",
                "AGENT_PKG=\"" + agent + "\"");

        try {
            File dir = new File(context.getFilesDir(), "root");
            if (!dir.exists() && !dir.mkdirs()) return "开机脚本: 无法创建临时目录";
            File file = new File(dir, ASSET);
            try (FileWriter writer = new FileWriter(file, false)) {
                writer.write(script);
            }
            String command = "mkdir -p /data/adb/service.d"
                    + " && cp " + quote(file.getAbsolutePath()) + " " + TARGET
                    + " && chmod 755 " + TARGET
                    + " && chown root:root " + TARGET
                    + " && echo WRITTEN";
            ShellResult result = sh(command, 20);
            if (!result.output.contains("WRITTEN")) {
                String detail = result.output.replace('\n', ' ').trim();
                return "开机脚本: 写入失败 " + (detail.length() > 120 ? detail.substring(0, 120) : detail);
            }
            prefs.edit().putInt(KEY_VERSION, version).apply();
            return "开机脚本: 已写入 " + TARGET;
        } catch (Exception error) {
            return "开机脚本: 异常 " + error.getMessage();
        }
    }

    private static String readAsset(Context context) {
        try (InputStream input = context.getAssets().open(ASSET);
             BufferedReader reader = new BufferedReader(new InputStreamReader(input))) {
            StringBuilder text = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null) text.append(line).append('\n');
            return text.toString();
        } catch (Exception error) {
            return null;
        }
    }

    private static boolean isInstalled(Context context, String pkg) {
        try {
            context.getPackageManager().getPackageInfo(pkg, 0);
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    private static int versionCode(Context context) {
        try {
            return context.getPackageManager()
                    .getPackageInfo(context.getPackageName(), 0).versionCode;
        } catch (Exception ignored) {
            return 0;
        }
    }

    private static String quote(String value) {
        return "'" + value.replace("'", "'\\''") + "'";
    }

    private static ShellResult sh(String command, int timeoutSeconds) {
        Process process = null;
        try {
            process = new ProcessBuilder("su", "-c", command).redirectErrorStream(true).start();
            final Process running = process;
            final StringBuilder buffer = new StringBuilder();
            Thread reader = new Thread(() -> {
                try (BufferedReader br = new BufferedReader(new InputStreamReader(running.getInputStream()))) {
                    String line;
                    while ((line = br.readLine()) != null) {
                        synchronized (buffer) {
                            if (buffer.length() < 200000) buffer.append(line).append('\n');
                        }
                    }
                } catch (Exception ignored) {
                }
            }, "vmq-su-reader");
            reader.setDaemon(true);
            reader.start();

            int exit = Integer.MIN_VALUE;
            long deadline = System.currentTimeMillis() + timeoutSeconds * 1000L;
            while (System.currentTimeMillis() < deadline) {
                try {
                    exit = process.exitValue();
                    break;
                } catch (IllegalThreadStateException ignored) {
                    try {
                        Thread.sleep(100);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        break;
                    }
                }
            }
            if (exit == Integer.MIN_VALUE) {
                process.destroy();
                exit = -1;
            }
            try {
                reader.join(800);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            String output;
            synchronized (buffer) {
                output = buffer.toString();
            }
            return new ShellResult(exit, output);
        } catch (Exception error) {
            return new ShellResult(-1, "shell error: " + error.getMessage());
        } finally {
            if (process != null) process.destroy();
        }
    }

    private static final class ShellResult {
        final int exitCode;
        final String output;

        ShellResult(int exitCode, String output) {
            this.exitCode = exitCode;
            this.output = output == null ? "" : output;
        }
    }
}
