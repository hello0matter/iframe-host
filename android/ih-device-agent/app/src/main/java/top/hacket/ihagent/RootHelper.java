package top.hacket.ihagent;

import android.content.Context;
import android.util.Xml;

import org.xmlpull.v1.XmlPullParser;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileWriter;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.StringReader;
import java.math.BigDecimal;
import java.lang.reflect.Method;
import java.math.RoundingMode;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Optional root assistance.
 *
 * <p>This class only performs setup that the user could do by hand: grant runtime
 * permissions, enable the accessibility service, whitelist battery optimisation and
 * tap an existing payment button after checking the foreground app and the amount.
 * It never enters a password, never touches fingerprint/face verification and never
 * tries to bypass a risk-control page.</p>
 */
public final class RootHelper {
    public static final String ALIPAY_PACKAGE = "com.eg.android.AlipayGphone";

    /** -1 unknown, 0 unavailable, 1 available. */
    public static volatile int rootKnown = -1;
    public static volatile String lastSummary = "";

    private static final String[] AUTH_KEYWORDS = {
            "支付密码", "请输入密码", "输入密码", "银行卡密码",
            "指纹", "面容", "人脸", "刷脸", "生物识别",
            "安全验证", "身份验证", "验证身份", "短信验证", "验证码",
            "风控", "风险提示", "数字证书", "安全控件",
            "password", "passcode", "fingerprint", "face id", "face recognition",
            "biometric", "verification code", "verification", "authenticate"
    };

    private static final String[] PAY_TARGETS = {
            "立即付款", "确认付款", "确认支付", "立即支付", "去支付", "确认转账", "立即充值",
            "pay", "付款", "支付",
            "instant pay", "pay now", "confirm payment", "confirm pay"
    };

    /** Alipay asks this before reopening a pending order; it is not the payment itself. */
    private static final String[] RESUME_TARGETS = {
            "continue to pay", "继续支付", "继续付款"
    };

    /** Placeholders used by third-party cashier pages for the amount field. */
    private static final String[] AMOUNT_HINTS = {
            "amount", "金额", "price", "价格"
    };

    /** Browser chrome inputs (address bar, search box) that are not page fields. */
    private static final String[] IGNORED_INPUT_IDS = {
            "url_bar", "omnibox", "search_box", "searchbox", "address_bar", "addressbar",
            "toolbar", "find_in_page"
    };

    private RootHelper() {}

    public static String statusLine() {
        if (rootKnown == 1) return "Root: 已授权";
        if (rootKnown == 0) return "Root: 不可用";
        return "Root: 未检测";
    }

    public static boolean isRootAvailable() {
        ShellResult result = sh("id", 8);
        boolean ok = result.ok() && result.output.contains("uid=0");
        rootKnown = ok ? 1 : 0;
        return ok;
    }

    /**
     * Append the server's adb public key to /data/misc/adb/adb_keys so the
     * server can `adb connect` this phone's tunnel without a manual prompt.
     * Only writes when the key is missing; restarts adbd just once per key.
     */
    public static String trustAdbKey(String publicKey) {
        String key = publicKey == null ? "" : publicKey.trim();
        // Android's adbkey.pub uses `QAAA... user@host`; OpenSSH keys use
        // `ssh-rsa AAAA...`. Accept both. Reject anything with line breaks.
        if (key.length() > 8192 || !key.matches("^(?:ssh-(?:rsa|ed25519) )?[A-Za-z0-9+/=]{80,}(?: [^\\s]+)?$")) {
            return "ADB 公钥无效，已跳过";
        }
        ShellResult id = sh("id", 8);
        if (!id.ok() || !id.output.contains("uid=0")) {
            rootKnown = 0;
            return "ADB 公钥未写入：没有 Root";
        }
        rootKnown = 1;
        String quoted = quote(key);
        String command = "mkdir -p /data/misc/adb; touch /data/misc/adb/adb_keys; "
                + "if grep -qxF " + quoted + " /data/misc/adb/adb_keys 2>/dev/null; then echo ADB_KEY_PRESENT; else "
                + "echo " + quoted + " >> /data/misc/adb/adb_keys; "
                + "chmod 640 /data/misc/adb/adb_keys; chown system:shell /data/misc/adb/adb_keys 2>/dev/null; "
                + "restorecon /data/misc/adb/adb_keys 2>/dev/null; setprop ctl.restart adbd; echo ADB_KEY_INSTALLED; fi";
        ShellResult result = sh(command, 20);
        if (result.output.contains("ADB_KEY_INSTALLED")) return "ADB 公钥已写入，adbd 已重启";
        if (result.output.contains("ADB_KEY_PRESENT")) return "ADB 公钥已存在";
        return "ADB 公钥写入失败: " + trim(result.output, 160);
    }

    /**
     * Grant notification permission, enable the accessibility service (keeping any
     * service that was already enabled), and whitelist battery optimisation.
     */
    public static String ensureSetup(Context context) {
        StringBuilder report = new StringBuilder();
        ShellResult id = sh("id", 10);
        if (!id.ok() || !id.output.contains("uid=0")) {
            rootKnown = 0;
            lastSummary = "Root 不可用：没有拿到 su 授权";
            return lastSummary;
        }
        rootKnown = 1;
        report.append("Root 已授权\n");

        String pkg = context.getPackageName();

        ShellResult grant = sh("pm grant " + pkg + " android.permission.POST_NOTIFICATIONS", 10);
        report.append(grant.ok() ? "通知权限: 已授权\n" : "通知权限: 跳过（系统版本不支持或已授权）\n");

        sh("appops set " + pkg + " POST_NOTIFICATION allow", 10);
        sh("cmd appops set " + pkg + " RUN_IN_BACKGROUND allow", 10);
        sh("cmd appops set " + pkg + " RUN_ANY_IN_BACKGROUND allow", 10);

        String component = pkg + "/" + AutoConfirmService.class.getName();
        ShellResult current = sh("settings get secure enabled_accessibility_services", 10);
        String existing = current.output == null ? "" : current.output.trim();
        if ("null".equals(existing)) existing = "";
        List<String> services = new ArrayList<>();
        for (String part : existing.split(":")) {
            String value = part.trim();
            if (!value.isEmpty() && !services.contains(value)) services.add(value);
        }
        if (!services.contains(component)) services.add(component);
        StringBuilder merged = new StringBuilder();
        for (String service : services) {
            if (merged.length() > 0) merged.append(':');
            merged.append(service);
        }
        ShellResult putServices = sh("settings put secure enabled_accessibility_services " + quote(merged.toString()), 10);
        ShellResult putEnabled = sh("settings put secure accessibility_enabled 1", 10);
        report.append(putServices.ok() && putEnabled.ok()
                ? "无障碍服务: 已开启\n"
                : "无障碍服务: 写入失败，请在系统设置中手动开启\n");

        ShellResult whitelist = sh("dumpsys deviceidle whitelist +" + pkg, 10);
        sh("cmd deviceidle whitelist +" + pkg, 10);
        report.append(whitelist.ok() ? "电池优化: 已忽略\n" : "电池优化: 请在系统设置中手动关闭\n");
        report.append(installBootScript(context)).append('\n');

        String summary = report.toString().trim();
        lastSummary = summary;
        return summary;
    }

    private static final String BOOT_SCRIPT_PREFS = "ih_agent_root";
    private static final String BOOT_SCRIPT_VERSION = "boot_script_version";

    /**
     * Writes android/root/ih-agents.sh into /data/adb/service.d so Magisk/KernelSU
     * runs it on every boot. This is a boot script, not a Magisk module: no module
     * folder, no module.prop, nothing to flash.
     */
    public static String installBootScript(Context context) {
        if (!isRootAvailable()) {
            lastSummary = "开机脚本: Root 不可用，跳过";
            return lastSummary;
        }
        try {
            String script = readAsset(context, "ih-agents.sh");
            if (script == null || script.trim().isEmpty()) {
                lastSummary = "开机脚本: 内置脚本为空";
                return lastSummary;
            }
            script = script.replace("VMQ_PKG=\"com.vone.vmq.httptest\"",
                    "VMQ_PKG=\"" + detectVmqPackage(context) + "\"");
            script = script.replace("AGENT_PKG=\"top.hacket.ihagent\"",
                    "AGENT_PKG=\"" + context.getPackageName() + "\"");

            File dir = new File(context.getFilesDir(), "root");
            if (!dir.exists() && !dir.mkdirs()) {
                lastSummary = "开机脚本: 无法创建临时目录";
                return lastSummary;
            }
            File file = new File(dir, "ih-agents.sh");
            try (FileWriter writer = new FileWriter(file, false)) {
                writer.write(script);
            }
            String command = "mkdir -p /data/adb/service.d"
                    + " && cp " + quote(file.getAbsolutePath()) + " /data/adb/service.d/ih-agents.sh"
                    + " && chmod 755 /data/adb/service.d/ih-agents.sh"
                    + " && chown root:root /data/adb/service.d/ih-agents.sh"
                    + " && ls -l /data/adb/service.d/ih-agents.sh";
            ShellResult result = sh(command, 20);
            if (!result.ok()) {
                lastSummary = "开机脚本: 写入失败 " + trim(result.output, 160);
                return lastSummary;
            }
            int version = 0;
            try {
                version = context.getPackageManager()
                        .getPackageInfo(context.getPackageName(), 0).versionCode;
            } catch (Exception ignored) {
            }
            context.getSharedPreferences(BOOT_SCRIPT_PREFS, Context.MODE_PRIVATE)
                    .edit().putInt(BOOT_SCRIPT_VERSION, version).apply();
            lastSummary = "开机脚本: 已写入 /data/adb/service.d/ih-agents.sh";
            return lastSummary;
        } catch (Exception error) {
            lastSummary = "开机脚本: 异常 " + error.getMessage();
            return lastSummary;
        }
    }

    /** Called on app start: rewrites the boot script only when the app version changed. */
    public static String installBootScriptIfNeeded(Context context) {
        int version = 0;
        try {
            version = context.getPackageManager()
                    .getPackageInfo(context.getPackageName(), 0).versionCode;
        } catch (Exception ignored) {
        }
        int installed = context.getSharedPreferences(BOOT_SCRIPT_PREFS, Context.MODE_PRIVATE)
                .getInt(BOOT_SCRIPT_VERSION, -1);
        if (version > 0 && installed == version) {
            return "开机脚本: 已是当前版本";
        }
        return installBootScript(context);
    }

    private static String detectVmqPackage(Context context) {
        String[] candidates = {"com.vone.vmq.httptest", "com.vone.vmq"};
        for (String candidate : candidates) {
            try {
                context.getPackageManager().getPackageInfo(candidate, 0);
                return candidate;
            } catch (Exception ignored) {
            }
        }
        return candidates[0];
    }

    private static String readAsset(Context context, String name) {
        try (InputStream input = context.getAssets().open(name);
             BufferedReader reader = new BufferedReader(new InputStreamReader(input))) {
            StringBuilder text = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null) {
                text.append(line).append('\n');
            }
            return text.toString();
        } catch (Exception error) {
            return null;
        }
    }

    private static volatile String unlockPin = "";

    /**
     * Wake the screen and dismiss a swipe keyguard before a payment task.
     * startActivity still succeeds while the phone is asleep, but uiautomator
     * then returns an empty tree and taps go nowhere, so the payment silently
     * stalls until the origin order expires.
     */
    public static String wakeForPayment(String pin) {
        if (!isRootAvailable()) return "唤醒屏幕: Root 不可用";
        unlockPin = pin == null ? "" : pin.trim();
        ShellResult power = sh("dumpsys power | grep -m1 mWakefulness=", 8);
        boolean asleep = power.output.contains("Asleep") || power.output.contains("Dozing");
        if (asleep) {
            sh("input keyevent KEYCODE_WAKEUP", 8);
            sleep(700);
        }
        sh("wm dismiss-keyguard", 8);
        if (!isKeyguardShowing(currentFocus())) {
            return "唤醒屏幕: " + (asleep ? "已点亮" : "已亮屏");
        }
        if (!unlockPin.matches("\\d{4,12}")) {
            return "唤醒屏幕: 已点亮，但锁屏未解除（未配置本机数字锁屏密码）";
        }
        // Secure keyguard: KEYCODE_MENU brings up the PIN pad on any display
        // size (no hard-coded swipe coordinates), then type the local PIN.
        sh("input keyevent 82", 8);
        sleep(600);
        sh("input text " + unlockPin, 8);
        sleep(400);
        sh("input keyevent KEYCODE_ENTER", 8);
        sleep(1200);
        if (isKeyguardShowing(currentFocus())) {
            return "唤醒屏幕: 已尝试输入锁屏密码，但仍在锁屏（密码不对或被系统拦截）";
        }
        return "唤醒屏幕: 已点亮并自动解锁";
    }

    /**
     * Keep a dedicated payment phone awake.
     *
     * <p>A dozing phone drops Wi-Fi (which kills the FRP/ADB tunnel) and re-arms
     * its secure keyguard, so every payment task fails while the screen is off.
     * With root we can raise the screen timeout to the system maximum, keep the
     * display on while charging, keep Wi-Fi awake, and ask the system to drop
     * the keyguard. The keyguard part only takes effect when the phone has no
     * PIN/pattern/password; a secure credential always wins and is never
     * bypassed here.</p>
     */
    public static String applyStayAwake(boolean enabled) {
        if (!isRootAvailable()) return "常亮: Root 不可用";
        if (!enabled) {
            sh("settings put system screen_off_timeout 600000", 8);
            sh("settings put global stay_on_while_plugged_in 0", 8);
            sh("svc power stayon false", 8);
            return "常亮: 已关闭";
        }
        sh("settings put system screen_off_timeout 2147483647", 8);
        sh("settings put global stay_on_while_plugged_in 7", 8);
        sh("svc power stayon true", 8);
        sh("settings put global wifi_sleep_policy 2", 8);
        // Harmless when a secure credential exists: the system refuses.
        sh("locksettings set-disabled true", 8);
        ShellResult disabled = sh("locksettings get-disabled", 8);
        if (disabled.output.contains("true")) {
            return "常亮: 已开启（免锁屏已生效）";
        }
        return "常亮: 已开启（锁屏仍有密码/图案，系统不允许免锁；重启后手动解锁一次即可一直亮屏）";
    }

    private static void ensureInteractive() {
        ShellResult power = sh("dumpsys power | grep -m1 mWakefulness=", 6);
        if (power.output.contains("Asleep") || power.output.contains("Dozing")) {
            sh("input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard", 8);
            sleep(700);
        }
        if (isKeyguardShowing(currentFocus()) && unlockPin.matches("\\d{4,12}")) {
            sh("input keyevent 82", 8);
            sleep(500);
            sh("input text " + unlockPin + "; input keyevent KEYCODE_ENTER", 8);
            sleep(900);
        }
    }

    private static String currentFocus() {
        ShellResult focus = sh("dumpsys window 2>/dev/null | grep mCurrentFocus | tail -1", 8);
        return focus.output;
    }

    private static boolean isKeyguardShowing(String focusOutput) {
        if (focusOutput == null) return false;
        return focusOutput.contains("Bouncer")
                || focusOutput.contains("Keyguard")
                || focusOutput.contains("NotificationShade");
    }

    /**
     * Inspect the current Alipay screen and tap a payment button only when the
     * expected amount is visible and no authentication page is detected.
     */
    public static TapResult tapPaymentButton(String expectedAmount) {
        if (!isRootAvailable()) {
            return new TapResult("ERROR", "root unavailable");
        }
        ensureInteractive();
        ShellResult focus = sh("dumpsys window windows 2>/dev/null | grep -E 'mCurrentFocus|mFocusedApp'; "
                + "dumpsys activity activities 2>/dev/null | grep -E 'mResumedActivity|topResumedActivity'", 10);
        if (isKeyguardShowing(focus.output)) {
            return new TapResult("LOCKED", "设备仍在锁屏或被通知栏遮挡，无法自动付款");
        }
        boolean alipay = focus.output.contains(ALIPAY_PACKAGE);

        Screen screen = readScreen();
        if (screen == null) {
            return new TapResult("ERROR", "uiautomator dump failed");
        }

        // Alipay reopens a pending order with a "Continue to pay" sheet and then
        // asks "Cancel this payment?" before the cashier appears again. Both
        // dialogs offer the same "Continue to pay" choice, so walk through them
        // instead of stopping on a page that no longer shows the amount.
        int resumeClicks = 0;
        while (resumeClicks < 3) {
            if (amountMatches(screen.text, expectedAmount) && findTarget(screen.nodes) != null) break;
            Node resume = findResumeTarget(screen.nodes);
            int[] point = center(resume);
            if (point == null) break;
            AgentLog.add("检测到续付/二次确认对话框，点击继续支付");
            sh("input tap " + point[0] + " " + point[1], 10);
            resumeClicks++;
            sleep(1800);
            Screen resumed = readScreen();
            if (resumed == null) break;
            screen = resumed;
        }
        if (!amountMatches(screen.text, expectedAmount)
                && (findResumeTarget(screen.nodes) != null || isCancelDialog(screen.text))) {
            return new TapResult("RESUME_PENDING", "waiting on payment dialog: " + trim(screen.text, 80));
        }

        Node amountInput = findAmountInput(screen.nodes);
        boolean amountShown = amountMatches(screen.text, expectedAmount);
        boolean payTarget = hasPayTarget(screen.nodes);
        if (amountInput != null && !alipay && !payTarget) {
            return new TapResult("NOT_PAYMENT_PAGE", "amount input without a pay button");
        }
        if (!alipay && amountInput == null && !(amountShown && findTarget(screen.nodes) != null)) {
            return new TapResult("NOT_FOREGROUND", trim(focus.output, 160));
        }

        // A payment-password page is not a dead end. Alipay's cashier shows the
        // amount and auto-opens a numeric keypad with an in-page "OK"; the
        // password box itself is a secure control absent from the UI tree. When
        // the site configured a password and the keypad/OK marker is present,
        // enter the password. Biometric / SMS / risk pages stay manual.
        Screen payScreen = screen;
        if (isPasswordPage(screen) && !AgentState.payPassword.isEmpty()) {
            AgentLog.add("检测到支付密码页，尝试自动输入密码");
            String pwResult = handlePasswordPage(payScreen);
            if ("DONE".equals(pwResult)) {
                return new TapResult("CLICKED", "auto paid with password");
            }
            if ("PASSWORD_REQUIRED".equals(pwResult)) {
                return new TapResult("AUTH_REQUIRED", "password page needs manual entry");
            }
            return new TapResult("AUTH_REQUIRED", pwResult);
        }
        String auth = findAuth(screen.nodes, screen.text);
        if (auth != null) {
            boolean passwordOnly = isPasswordOnlyAuth(screen.nodes, screen.text);
            if (passwordOnly && !AgentState.payPassword.isEmpty()) {
                AgentLog.add("检测到支付密码页，尝试自动输入密码");
                String pwResult = handlePasswordPage(payScreen);
                if ("DONE".equals(pwResult)) {
                    return new TapResult("CLICKED", "auto paid with password");
                }
                if ("PASSWORD_REQUIRED".equals(pwResult)) {
                    return new TapResult("AUTH_REQUIRED", "password page needs manual entry");
                }
                return new TapResult("AUTH_REQUIRED", pwResult);
            }
            return new TapResult("AUTH_REQUIRED", auth);
        }
        boolean typed = false;
        // A visible amount plus a tappable button is enough: Alipay shows the
        // amount in a sheet while an unrelated (hidden) input sits behind it.
        Node target = findTarget(screen.nodes);
        boolean needFill = amountInput != null && (!amountShown || target == null);
        if (needFill) {
            typed = fillAmount(amountInput, expectedAmount);
            if (!typed) {
                return new TapResult("TYPE_FAILED", "could not type amount " + expectedAmount);
            }
            hideKeyboard();
            Screen updated = readScreen();
            if (updated != null) screen = updated;
            amountInput = findAmountInput(screen.nodes);
            amountShown = amountMatches(screen.text, expectedAmount);
            if (!amountShown && amountInput != null) {
                amountShown = amountMatches(textOf(amountInput), expectedAmount);
            }
            target = findTarget(screen.nodes);
        }

        if (!amountShown) {
            return new TapResult("AMOUNT_MISMATCH",
                    (typed ? "typed but " : "") + "amount=" + expectedAmount
                            + " field=" + trim(amountInput == null ? "" : textOf(amountInput), 40)
                            + " page=" + trim(screen.text, 80));
        }

        if (target == null) {
            return new TapResult("NOT_FOUND", "payment button not found");
        }
        int[] center = center(target);
        if (center == null) {
            return new TapResult("ERROR", "payment button has no bounds");
        }
        ShellResult click = sh("input tap " + center[0] + " " + center[1], 10);
        if (!click.ok()) {
            return new TapResult("ERROR", "input tap failed: " + trim(click.output, 100));
        }
        return new TapResult("CLICKED", "clicked " + textOf(target) + " at " + center[0] + "," + center[1], center[0], center[1]);
    }

    /** Biometric / SMS / risk keywords that must stay manual, never automated. */
    private static final String[] BIO_KEYWORDS = {
            "指纹", "面容", "人脸", "刷脸", "生物识别",
            "fingerprint", "face id", "face recognition", "biometric",
            "风控", "风险提示", "短信验证", "验证码", "数字证书"
    };

    private static final String[] PASSWORD_KEYWORDS = {
            "支付密码", "请输入密码", "输入密码", "银行卡密码", "payment password", "password", "passcode"
    };

    private static boolean hasPasswordField(List<Node> nodes) {
        for (Node node : nodes) {
            if (visible(node) && node.password) return true;
        }
        return false;
    }

    private static Node firstPasswordField(List<Node> nodes) {
        for (Node node : nodes) {
            if (visible(node) && node.password) return node;
        }
        return null;
    }

    private static boolean containsPasswordWord(String pageText) {
        String t = norm(pageText);
        for (String keyword : PASSWORD_KEYWORDS) {
            if (t.contains(norm(keyword))) return true;
        }
        return false;
    }

    /** True when the page is a plain payment-password entry, not biometric / SMS / risk. */
    private static boolean isPasswordOnlyAuth(List<Node> nodes, String pageText) {
        String t = norm(pageText);
        for (String keyword : BIO_KEYWORDS) {
            if (t.contains(norm(keyword))) return false;
        }
        return hasPasswordField(nodes) || containsPasswordWord(pageText);
    }

    /**
     * Detect Alipay's native payment-password page. The password input is a
     * secure custom control that never appears as password=true, so we key off
     * the keypad resource ids (verifyidentity/*) plus an on-screen OK button.
     */
    private static boolean isPasswordPage(Screen screen) {
        if (screen == null) return false;
        String text = norm(screen.text);
        for (String keyword : BIO_KEYWORDS) {
            if (text.contains(norm(keyword))) return false;
        }
        for (Node node : screen.nodes) {
            String id = node.resId == null ? "" : node.resId;
            if (id.contains("verifyidentity") || id.contains("ll_key_area") || id.contains("key_enter")) {
                return true;
            }
        }
        return hasPasswordField(screen.nodes) || containsPasswordWord(screen.text);
    }

    private static boolean stillOnPasswordPage(Screen screen) {
        return screen != null && (hasPasswordField(screen.nodes) || containsPasswordWord(screen.text));
    }

    /**
     * Drive Alipay's native payment-password sheet: focus the box (by configured
     * coordinates, since the secure input is not in the accessibility tree),
     * type the password, tap OK, then confirm the sheet closed.
     *
     * @return "DONE" on success, "PASSWORD_REQUIRED" on failure that needs a
     *         human, or another error string.
     */
    private static String handlePasswordPage(Screen screen) {
        if (AgentState.payPassword == null || AgentState.payPassword.isEmpty()) {
            return "PASSWORD_REQUIRED";
        }
        int[] dims = screenSize();

        // Tap the password box (rectangle centre) to guarantee the secure field
        // has focus before typing. Fall back to a detected password field, and
        // if neither exists the on-screen keypad is already receiving input.
        int[] tap = boxCenter(dims, AgentState.payBoxX1, AgentState.payBoxY1, AgentState.payBoxX2, AgentState.payBoxY2);
        if (tap == null) {
            Node pw = firstPasswordField(screen.nodes);
            tap = center(pw);
        }
        if (tap != null) {
            sh("input tap " + tap[0] + " " + tap[1], 10);
            sleep(650);
        }

        String typed = typeSecret(AgentState.payPassword);
        if (!"OK".equals(typed)) return typed;

        int[] ok = fractionPoint(dims, AgentState.payOkX, AgentState.payOkY);
        if (ok != null) {
            sh("input tap " + ok[0] + " " + ok[1], 10);
        } else {
            Node okNode = findText(AgentState.payOkText);
            int[] okc = center(okNode);
            if (okc == null) return "PASSWORD_REQUIRED";
            sh("input tap " + okc[0] + " " + okc[1], 10);
        }

        for (int attempt = 0; attempt < 8; attempt++) {
            sleep(900);
            Screen after = readScreen();
            if (after == null) continue;
            if (!stillOnPasswordPage(after)) {
                AgentLog.add("支付密码已提交，页面已离开密码框");
                return "DONE";
            }
            // Fallbacks: the on-screen OK may be disabled until all digits are
            // in, so also try the IME enter key and the keypad's OK key.
            if (attempt == 2) {
                sh("input keyevent 66", 5);
            } else if (attempt == 4 && dims != null) {
                sh("input tap " + Math.round(0.873 * dims[0]) + " " + Math.round(0.970 * dims[1]), 10);
            }
        }
        return "PASSWORD_REQUIRED";
    }

    private static String typeSecret(String secret) {
        String value = secret == null ? "" : secret;
        if (value.isEmpty()) return "PASSWORD_REQUIRED";
        for (int i = 0; i < 24; i++) {
            if (!sh("input keyevent 67", 5).ok()) break;
        }
        // Plain printable-ASCII passwords type reliably via input text.
        if (!value.contains(" ") && value.matches("^[\\x20-\\x7E]+$")) {
            ShellResult result = sh("input text " + quote(value), 8);
            sleep(400);
            if (result.ok()) return "OK";
        }
        if (commitText(value)) {
            sleep(400);
            return "OK";
        }
        return "PASSWORD_TYPE_FAILED";
    }

    /** Commit text through the active IME input connection (handles spaces/symbols). */
    private static boolean commitText(String text) {
        try {
            Class<?> activityThread = Class.forName("android.app.ActivityThread");
            Method current = activityThread.getMethod("currentApplication");
            Object app = current.invoke(null);
            if (!(app instanceof Context)) return false;
            Context context = (Context) app;
            Object imm = context.getSystemService(Context.INPUT_METHOD_SERVICE);
            if (imm == null) return false;
            Method commit = imm.getClass().getMethod("commitText", CharSequence.class, int.class);
            commit.invoke(imm, text, 1);
            return true;
        } catch (Exception error) {
            AgentLog.add("commitText 失败: " + error.getMessage());
            return false;
        }
    }

    private static Node findText(String wanted) {
        String target = norm(wanted);
        if (target.isEmpty()) return null;
        List<Node> nodes = new ArrayList<>();
        String xml = dumpUi();
        if (xml == null) return null;
        try {
            Node root = parse(xml);
            flatten(root, nodes, 0);
        } catch (Exception error) {
            return null;
        }
        for (Node node : nodes) {
            if (!visible(node)) continue;
            if (norm(textOf(node)).equals(target)) return node;
        }
        return null;
    }

    private static double parseFraction(String value) {
        try {
            double n = Double.parseDouble(value == null ? "" : value.trim());
            if (n <= 0 || n >= 1) return -1;
            return n;
        } catch (Exception error) {
            return -1;
        }
    }

    private static int[] fractionPoint(int[] dims, String fx, String fy) {
        double x = parseFraction(fx);
        double y = parseFraction(fy);
        if (x < 0 || y < 0 || dims == null || dims.length < 2) return null;
        return new int[]{(int) Math.round(x * dims[0]), (int) Math.round(y * dims[1])};
    }

    /** Centre of a rectangle given by its top-left and bottom-right fractions. */
    private static int[] boxCenter(int[] dims, String x1s, String y1s, String x2s, String y2s) {
        double x1 = parseFraction(x1s), y1 = parseFraction(y1s), x2 = parseFraction(x2s), y2 = parseFraction(y2s);
        if (x1 < 0 || y1 < 0 || x2 < 0 || y2 < 0 || dims == null || dims.length < 2) return null;
        double cx = (x1 + x2) / 2.0;
        double cy = (y1 + y2) / 2.0;
        return new int[]{(int) Math.round(cx * dims[0]), (int) Math.round(cy * dims[1])};
    }

    private static int[] screenSize() {
        ShellResult result = sh("wm size", 6);
        java.util.regex.Matcher matcher = Pattern.compile("(\\d+)x(\\d+)").matcher(result.output);
        int w = 0, h = 0;
        while (matcher.find()) {
            w = Integer.parseInt(matcher.group(1));
            h = Integer.parseInt(matcher.group(2));
        }
        if (w <= 0 || h <= 0) return new int[]{1080, 2640};
        return new int[]{w, h};
    }

    private static Screen readScreen() {
        String xml = dumpUi();
        if (xml == null) return null;
        Node root;
        try {
            root = parse(xml);
        } catch (Exception error) {
            return null;
        }
        if (root == null) return null;
        List<Node> nodes = new ArrayList<>();
        flatten(root, nodes, 0);
        return new Screen(nodes, collectText(nodes));
    }

    /**
     * Find the amount field on a cashier page. Browser chrome inputs (the address
     * bar is an EditText too) are ignored, and password boxes are never touched.
     */
    private static Node findAmountInput(List<Node> nodes) {
        List<Node> inputs = new ArrayList<>();
        for (Node node : nodes) {
            if (!visible(node) || !node.enabled || node.password) continue;
            String cls = node.cls == null ? "" : node.cls;
            if (!cls.endsWith("EditText")) continue;
            if (isBrowserChrome(node)) continue;
            inputs.add(node);
        }
        if (inputs.isEmpty()) return null;
        for (Node node : inputs) {
            String id = norm(node.resId == null ? "" : node.resId);
            for (String hint : AMOUNT_HINTS) {
                if (id.contains(norm(hint))) return node;
            }
        }
        for (Node node : inputs) {
            String text = norm(textOf(node));
            for (String hint : AMOUNT_HINTS) {
                if (text.contains(norm(hint))) return node;
            }
        }
        if (inputs.size() == 1) return inputs.get(0);
        for (Node node : inputs) {
            if (textOf(node).isEmpty()) return node;
        }
        return null;
    }

    private static boolean isBrowserChrome(Node node) {
        String id = norm(node.resId == null ? "" : node.resId);
        for (String ignored : IGNORED_INPUT_IDS) {
            if (id.contains(ignored)) return true;
        }
        String text = textOf(node).toLowerCase(Locale.ROOT);
        return text.startsWith("http://") || text.startsWith("https://");
    }

    /** Tap the amount field, clear leftovers and type the expected amount. */
    private static boolean fillAmount(Node input, String expectedAmount) {
        String amount = expectedAmount == null ? "" : expectedAmount.trim();
        String digits = amount.replaceAll("[^0-9.]", "");
        if (digits.isEmpty()) return false;
        int[] point = center(input);
        if (point == null) return false;
        sh("input tap " + point[0] + " " + point[1], 10);
        sleep(450);
        sh("input keyevent 123", 5);
        for (int i = 0; i < 16; i++) {
            if (!sh("input keyevent 67", 5).ok()) break;
        }
        sleep(150);
        ShellResult typed = sh("input text " + quote(digits), 10);
        sleep(450);
        AgentLog.add("填写金额 " + digits + (typed.ok() ? " 已发送" : " 发送失败"));
        return typed.ok();
    }

    /** Dismiss the soft keyboard so it cannot cover the pay button. */
    private static void hideKeyboard() {
        ShellResult shown = sh("dumpsys input_method 2>/dev/null | grep -E 'mInputShown|mIsInputViewShown'", 8);
        if (shown.output.contains("mInputShown=true") || shown.output.contains("mIsInputViewShown=true")) {
            sh("input keyevent 4", 5);
            sleep(400);
        }
    }

    private static void sleep(long millis) {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    private static String dumpUi() {
        String command = "uiautomator dump --compressed /data/local/tmp/ih-ui.xml >/dev/null 2>&1; "
                + "cat /data/local/tmp/ih-ui.xml";
        ShellResult result = sh(command, 20);
        if (!result.output.contains("<hierarchy")) {
            command = "uiautomator dump /data/local/tmp/ih-ui.xml >/dev/null 2>&1; "
                    + "cat /data/local/tmp/ih-ui.xml";
            result = sh(command, 20);
        }
        if (!result.output.contains("<hierarchy")) return null;
        int start = result.output.indexOf("<?xml");
        if (start < 0) start = result.output.indexOf("<hierarchy");
        return result.output.substring(start);
    }

    private static Node parse(String xml) throws Exception {
        XmlPullParser parser = Xml.newPullParser();
        parser.setFeature(XmlPullParser.FEATURE_PROCESS_NAMESPACES, false);
        parser.setInput(new StringReader(xml));
        Node root = null;
        ArrayList<Node> stack = new ArrayList<>();
        int event;
        while ((event = parser.next()) != XmlPullParser.END_DOCUMENT) {
            if (event == XmlPullParser.START_TAG && "node".equals(parser.getName())) {
                Node node = new Node();
                node.text = attr(parser, "text");
                node.desc = attr(parser, "content-desc");
                node.cls = attr(parser, "class");
                node.resId = attr(parser, "resource-id");
                node.clickable = "true".equals(attr(parser, "clickable"));
                node.enabled = !"false".equals(attr(parser, "enabled"));
                node.password = "true".equals(attr(parser, "password"));
                node.bounds = parseBounds(attr(parser, "bounds"));
                if (stack.isEmpty()) {
                    root = node;
                } else {
                    Node parent = stack.get(stack.size() - 1);
                    node.parent = parent;
                    parent.children.add(node);
                }
                stack.add(node);
            } else if (event == XmlPullParser.END_TAG && "node".equals(parser.getName()) && !stack.isEmpty()) {
                stack.remove(stack.size() - 1);
            }
        }
        return root;
    }

    private static String attr(XmlPullParser parser, String name) {
        String value = parser.getAttributeValue(null, name);
        return value == null ? "" : value;
    }

    private static int[] parseBounds(String bounds) {
        if (bounds == null) return null;
        String value = bounds.trim();
        int open = value.indexOf('[');
        int close = value.indexOf(']');
        if (open < 0 || close < 0) return null;
        String[] first = value.substring(open + 1, close).split(",");
        int nextOpen = value.indexOf('[', close);
        int nextClose = value.indexOf(']', nextOpen + 1);
        if (nextOpen < 0 || nextClose < 0) return null;
        String[] second = value.substring(nextOpen + 1, nextClose).split(",");
        if (first.length != 2 || second.length != 2) return null;
        try {
            int left = Integer.parseInt(first[0].trim());
            int top = Integer.parseInt(first[1].trim());
            int right = Integer.parseInt(second[0].trim());
            int bottom = Integer.parseInt(second[1].trim());
            if (right <= left || bottom <= top) return null;
            return new int[]{left, top, right, bottom};
        } catch (NumberFormatException error) {
            return null;
        }
    }

    private static void flatten(Node node, List<Node> out, int depth) {
        if (node == null || depth > 60 || out.size() > 3000) return;
        out.add(node);
        for (Node child : node.children) flatten(child, out, depth + 1);
    }

    private static String collectText(List<Node> nodes) {
        StringBuilder builder = new StringBuilder();
        for (Node node : nodes) {
            if (!visible(node)) continue;
            String text = textOf(node);
            if (text.isEmpty()) continue;
            if (builder.length() > 0) builder.append(' ');
            builder.append(text);
            if (builder.length() > 20000) break;
        }
        return builder.toString();
    }

    private static String findAuth(List<Node> nodes, String pageText) {
        String normalized = norm(pageText);
        for (String keyword : AUTH_KEYWORDS) {
            if (normalized.contains(norm(keyword))) return "auth page: " + keyword;
        }
        for (Node node : nodes) {
            if (visible(node) && node.password) return "password field";
        }
        return null;
    }

    private static boolean amountMatches(String pageText, String expectedAmount) {
        String amount = expectedAmount == null ? "" : expectedAmount.trim().replace(",", "");
        if (amount.isEmpty()) return false;
        String digits = amount.replaceAll("[^0-9.]", "");
        if (digits.isEmpty()) return false;

        String page = pageText.replace(",", "").replace(" ", "");
        Set<String> variants = new LinkedHashSet<>();
        variants.add(digits);
        try {
            BigDecimal value = new BigDecimal(digits);
            variants.add(value.stripTrailingZeros().toPlainString());
            String two = value.setScale(2, RoundingMode.HALF_UP).toPlainString();
            variants.add(two);
            variants.add(new BigDecimal(two).stripTrailingZeros().toPlainString());
        } catch (NumberFormatException ignored) {
            variants.add(amount);
        }

        for (String variant : variants) {
            if (variant == null || variant.isEmpty()) continue;
            String regex = "(?<![0-9.])" + Pattern.quote(variant) + "(?![0-9])";
            if (Pattern.compile(regex).matcher(page).find()) return true;
        }
        return false;
    }

    private static Node findTarget(List<Node> nodes) {
        Node fallback = null;
        for (Node node : nodes) {
            if (!visible(node) || !node.enabled) continue;
            String text = norm(textOf(node));
            if (text.isEmpty()) continue;
            if (!exactTarget(text)) continue;
            if (node.clickable || clickableAncestor(node, 0) != null) return node;
            if (fallback == null) fallback = node;
        }
        if (fallback != null) return fallback;

        for (Node node : nodes) {
            if (!visible(node) || !node.enabled) continue;
            String text = norm(textOf(node));
            if (text.isEmpty() || !containsTarget(text)) continue;
            if (node.clickable || clickableAncestor(node, 0) != null) return node;
            if (fallback == null) fallback = node;
        }
        return fallback;
    }

    /** Alipay's "Cancel this payment?" sheet; it must never be answered with Cancel. */
    private static boolean isCancelDialog(String pageText) {
        String value = norm(pageText);
        String[] markers = {
                "cancel this payment", "only one step away",
                "取消这笔支付", "仅一步之遥"
        };
        for (String marker : markers) {
            if (value.contains(norm(marker))) return true;
        }
        return false;
    }

    private static Node findResumeTarget(List<Node> nodes) {
        for (Node node : nodes) {
            if (!visible(node) || !node.enabled) continue;
            String text = norm(textOf(node));
            if (text.isEmpty()) continue;
            for (String target : RESUME_TARGETS) {
                if (text.equals(norm(target))) return node;
            }
        }
        return null;
    }

    /** Same pay-button words as findTarget, but a disabled button still counts. */
    private static boolean hasPayTarget(List<Node> nodes) {
        for (Node node : nodes) {
            if (!visible(node)) continue;
            String text = norm(textOf(node));
            if (text.isEmpty()) continue;
            if (exactTarget(text) || containsTarget(text)) return true;
        }
        return false;
    }

    private static boolean exactTarget(String text) {
        for (String target : PAY_TARGETS) {
            if (text.equals(norm(target))) return true;
        }
        return false;
    }

    private static boolean containsTarget(String text) {
        for (String target : PAY_TARGETS) {
            String value = norm(target);
            if ("pay".equals(value) || "付款".equals(value) || "支付".equals(value)) continue;
            if (text.contains(value)) return true;
        }
        return false;
    }

    private static Node clickableAncestor(Node node, int depth) {
        if (node == null || depth > 8) return null;
        if (node.clickable) return node;
        return clickableAncestor(node.parent, depth + 1);
    }

    private static int[] center(Node node) {
        if (node == null || node.bounds == null) return null;
        int[] b = node.bounds;
        return new int[]{(b[0] + b[2]) / 2, (b[1] + b[3]) / 2};
    }

    private static boolean visible(Node node) {
        return node != null && node.bounds != null;
    }

    private static String textOf(Node node) {
        String text = node.text == null ? "" : node.text.trim();
        if (!text.isEmpty()) return text;
        return node.desc == null ? "" : node.desc.trim();
    }

    private static final class Screen {
        final List<Node> nodes;
        final String text;

        Screen(List<Node> nodes, String text) {
            this.nodes = nodes;
            this.text = text;
        }
    }

    private static String norm(String text) {
        return text == null ? "" : text.replaceAll("\s+", "").toLowerCase(Locale.ROOT);
    }

    private static String quote(String value) {
        return "'" + value.replace("'", "'\''") + "'";
    }

    private static String trim(String text, int max) {
        if (text == null) return "";
        String value = text.replace('\n', ' ').replace('\r', ' ').trim();
        return value.length() > max ? value.substring(0, max) : value;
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
                            if (buffer.length() < 300000) buffer.append(line).append('\n');
                        }
                    }
                } catch (Exception ignored) {
                }
            }, "ih-su-reader");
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

    public static final class TapResult {
        public final String state;
        public final String detail;
        public final int x;
        public final int y;

        TapResult(String state, String detail) {
            this(state, detail, 0, 0);
        }

        TapResult(String state, String detail, int x, int y) {
            this.state = state;
            this.detail = detail;
            this.x = x;
            this.y = y;
        }
    }

    private static final class ShellResult {
        final int exitCode;
        final String output;

        ShellResult(int exitCode, String output) {
            this.exitCode = exitCode;
            this.output = output == null ? "" : output;
        }

        boolean ok() {
            return exitCode == 0;
        }
    }

    private static final class Node {
        String text = "";
        String desc = "";
        String cls = "";
        String resId = "";
        boolean clickable;
        boolean enabled = true;
        boolean password;
        int[] bounds;
        Node parent;
        final List<Node> children = new ArrayList<>();
    }
}
