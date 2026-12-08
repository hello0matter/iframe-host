package top.hacket.ihagent;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;

public final class AgentConfig {
    private static final String PREFS = "ih_agent";

    public String baseUrl = "";
    public String siteId = "";
    public String deviceId = "";
    public String token = "";
    // Public ip:port of this phone's adb tunnel (for example an FRP TCP
    // forward to local adbd 5555). The server uses it to run adb connect,
    // screencap and adb pull. No HTTP service runs on the phone.
    public String adbSerial = "";
    public boolean autoConfirm = false;
    public boolean rootMode = false;
    // Optional local-only device unlock PIN. It is never sent to the server and
    // never leaves this phone; the agent uses it only to dismiss a numeric
    // keyguard when a payment task arrives.
    public String unlockPin = "";
    // Keep a dedicated payment phone awake. Dozing drops Wi-Fi (the ADB tunnel
    // dies) and re-arms the secure keyguard, so the agent extends the screen
    // timeout and asks the system to drop the keyguard when it has no
    // credential. Applied with root on start and refreshed every few minutes.
    public boolean stayAwake = true;
    // Optional local fallback for the payment password. Normally the server
    // sends auto_pay in each task payload; these are used only when the server
    // omits it, so the agent can still work when configured on the phone.
    public String payPassword = "";
    public String payBoxX1 = "";
    public String payBoxY1 = "";
    public String payBoxX2 = "";
    public String payBoxY2 = "";
    public String payOkX = "";
    public String payOkY = "";
    public String payOkText = "OK";

    public static AgentConfig load(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        AgentConfig config = new AgentConfig();
        config.baseUrl = prefs.getString("base_url", "");
        config.siteId = prefs.getString("site_id", "");
        config.deviceId = prefs.getString("device_id", "phone-1");
        config.token = prefs.getString("token", "");
        config.adbSerial = prefs.getString("adb_serial", "").trim();
        if (config.adbSerial.isEmpty()) {
            // One-time migration from the old "renderer URL" field. Only a
            // bare host:port is accepted; old HTTP renderer URLs are ignored.
            String legacy = prefs.getString("renderer_url", "").trim();
            if (legacy.matches("^[A-Za-z0-9][A-Za-z0-9.-]*:\\d{1,5}$")) config.adbSerial = legacy;
        }
        config.autoConfirm = prefs.getBoolean("auto_confirm", false);
        config.rootMode = prefs.getBoolean("root_mode", false);
        config.unlockPin = prefs.getString("unlock_pin", "");
        config.stayAwake = prefs.getBoolean("stay_awake", true);
        config.payPassword = prefs.getString("pay_password", "");
        config.payBoxX1 = prefs.getString("pay_box_x1", "");
        config.payBoxY1 = prefs.getString("pay_box_y1", "");
        config.payBoxX2 = prefs.getString("pay_box_x2", "");
        config.payBoxY2 = prefs.getString("pay_box_y2", "");
        config.payOkX = prefs.getString("pay_ok_x", "");
        config.payOkY = prefs.getString("pay_ok_y", "");
        config.payOkText = prefs.getString("pay_ok_text", "OK");
        return config;
    }

    public void save(Context context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putString("base_url", baseUrl)
                .putString("site_id", siteId)
                .putString("device_id", deviceId)
                .putString("token", token)
                .putString("adb_serial", adbSerial)
                .remove("renderer_url")
                .putBoolean("auto_confirm", autoConfirm)
                .putBoolean("root_mode", rootMode)
                .putString("unlock_pin", unlockPin)
                .putBoolean("stay_awake", stayAwake)
                .putString("pay_password", payPassword)
                .putString("pay_box_x1", payBoxX1)
                .putString("pay_box_y1", payBoxY1)
                .putString("pay_box_x2", payBoxX2)
                .putString("pay_box_y2", payBoxY2)
                .putString("pay_ok_x", payOkX)
                .putString("pay_ok_y", payOkY)
                .putString("pay_ok_text", payOkText)
                .apply();
    }

    public boolean isComplete() {
        return !baseUrl.trim().isEmpty() && !siteId.trim().isEmpty()
                && !deviceId.trim().isEmpty() && !token.trim().isEmpty();
    }

    public String base() {
        String value = baseUrl.trim();
        while (value.endsWith("/")) value = value.substring(0, value.length() - 1);
        return value;
    }

    public String nextUrl() {
        return base() + "/__ih/payment/device/next?site_id=" + enc(siteId) + "&device_id=" + enc(deviceId);
    }

    public String resultUrl() {
        return base() + "/__ih/payment/device/result";
    }

    public String registerUrl() {
        return base() + "/__ih/payment/device/register";
    }

    private static String enc(String value) {
        return URLEncoder.encode(value == null ? "" : value, StandardCharsets.UTF_8);
    }

    public static AgentConfig parsePairing(String text) {
        if (text == null) return null;
        String raw = text.trim();
        if (!raw.toLowerCase().startsWith("ihagent://")) return null;
        try {
            Uri uri = Uri.parse(raw);
            AgentConfig config = new AgentConfig();
            config.baseUrl = safe(uri.getQueryParameter("base"));
            config.siteId = safe(uri.getQueryParameter("site"));
            config.deviceId = safe(uri.getQueryParameter("device"));
            config.token = safe(uri.getQueryParameter("token"));
            config.adbSerial = safe(uri.getQueryParameter("adb"));
            if (config.adbSerial.isEmpty()) config.adbSerial = safe(uri.getQueryParameter("serial"));
            config.autoConfirm = "1".equals(uri.getQueryParameter("auto"));
            config.rootMode = "1".equals(uri.getQueryParameter("root"));
            if (config.baseUrl.isEmpty() || config.siteId.isEmpty() || config.token.isEmpty()) return null;
            if (config.deviceId.isEmpty()) config.deviceId = "phone-1";
            return config;
        } catch (RuntimeException error) {
            return null;
        }
    }

    private static String safe(String value) {
        return value == null ? "" : value.trim();
    }
}
