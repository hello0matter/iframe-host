package top.hacket.ihagent;

import android.accessibilityservice.AccessibilityService;
import android.os.Build;
import android.os.Bundle;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

public class AutoConfirmService extends AccessibilityService {
    private static final String[] TARGETS = {
            "立即付款", "确认付款", "确认支付", "立即支付", "去支付", "确认转账", "立即充值",
            "pay", "instant pay", "pay now", "confirm payment", "confirm pay"
    };

    /**
     * Labels that finish the payment. A bare "Pay"/"付款"/"支付" only submits the
     * order and Alipay may follow with a "Cancel this payment?" sheet, so it must
     * not stop the watcher.
     */
    private static final String[] FINAL_TARGETS = {
            "立即付款", "确认付款", "确认支付", "立即支付", "去支付", "确认转账", "立即充值",
            "instant pay", "pay now", "confirm payment", "confirm pay"
    };

    private static final String[] RESUME_TARGETS = {
            "continue to pay", "继续支付", "继续付款"
    };

    private long lastClickAt = 0L;
    private String lastClickText = "";

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        if (event == null) return;
        AgentConfig config = AgentConfig.load(this);
        if (!config.autoConfirm) return;
        if (System.currentTimeMillis() > AgentState.confirmUntil) return;
        if (AgentState.confirmClicked) return;
        CharSequence packageName = event.getPackageName();
        if (packageName != null && getPackageName().contentEquals(packageName)) return;

        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) return;
        try {
            // Root mode has its own filler; running both would type the amount twice.
            if (!config.rootMode && !AgentState.currentAmount.isEmpty() && !AgentState.confirmClicked) {
                fillAmountIfEmpty(root);
            }
            boolean amountVisible = !AgentState.currentAmount.isEmpty()
                    && hasAmount(root, 0, amountVariants(AgentState.currentAmount));
            if (!amountVisible && clickResume(root)) return;
            scan(root, 0, new int[]{0}, amountVisible);
        } finally {
            root.recycle();
        }
    }

    private void scan(AccessibilityNodeInfo node, int depth, int[] visited, boolean amountVisible) {
        if (node == null || depth > 30 || visited[0] > 600 || AgentState.confirmClicked) return;
        visited[0]++;
        String text = textOf(node);
        if (text != null && matches(text) && amountVisible) {
            AccessibilityNodeInfo clickable = findClickable(node, 0);
            if (clickable != null) {
                long now = System.currentTimeMillis();
                boolean duplicate = text.equals(lastClickText) && now - lastClickAt < 3000;
                if (!duplicate) {
                    boolean clicked = clickable.performAction(AccessibilityNodeInfo.ACTION_CLICK);
                    lastClickAt = now;
                    lastClickText = text;
                    AgentLog.add("无障碍点击[" + text + "] " + (clicked ? "成功" : "失败"));
                    if (clicked) {
                        AgentService.reportFromAccessibility(this, "user_confirmed", "accessibility clicked: " + text);
                        // Keep watching after a generic "Pay": Alipay may still show
                        // its "Cancel this payment?" sheet before the final button.
                        if (isFinalTarget(text)) AgentState.confirmClicked = true;
                    }
                }
                if (clickable != node) clickable.recycle();
                return;
            }
        }
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child == null) continue;
            scan(child, depth + 1, visited, amountVisible);
            child.recycle();
            if (AgentState.confirmClicked) return;
        }
    }

    private String textOf(AccessibilityNodeInfo node) {
        CharSequence text = node.getText();
        if (text == null || text.length() == 0) text = node.getContentDescription();
        return text == null ? "" : text.toString().trim();
    }

    /** Alipay's "Continue to pay" dialog only reopens the pending order. */
    private boolean clickResume(AccessibilityNodeInfo node) {
        if (node == null) return false;
        String text = textOf(node);
        if (!text.isEmpty()) {
            String value = text.replace(" ", "").toLowerCase(Locale.ROOT);
            for (String target : RESUME_TARGETS) {
                if (value.equals(target.replace(" ", ""))) {
                    AccessibilityNodeInfo clickable = findClickable(node, 0);
                    boolean clicked = clickable != null
                            && clickable.performAction(AccessibilityNodeInfo.ACTION_CLICK);
                    if (clickable != null) clickable.recycle();
                    AgentLog.add("无障碍点击续付 " + (clicked ? "成功" : "失败"));
                    return clicked;
                }
            }
        }
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child == null) continue;
            boolean clicked = clickResume(child);
            child.recycle();
            if (clicked) return true;
        }
        return false;
    }

    private boolean isFinalTarget(String text) {
        String value = text.replace(" ", "").toLowerCase(Locale.ROOT);
        for (String target : FINAL_TARGETS) {
            if (value.equals(target.replace(" ", ""))) return true;
        }
        return false;
    }

    private boolean matches(String text) {
        String value = text.replace(" ", "").toLowerCase(Locale.ROOT);
        for (String target : TARGETS) {
            if ("pay".equals(target)) {
                if (value.equals("pay")) return true;
                continue;
            }
            if (value.equals(target) || value.contains(target)) return true;
        }
        return false;
    }

    /**
     * Third-party cashier pages usually render an empty amount input and keep the
     * pay button disabled until it is filled. Fill it through accessibility so a
     * phone without root can still finish the task. Password fields are skipped
     * and the page must contain a payment button before anything is typed.
     */
    private void fillAmountIfEmpty(AccessibilityNodeInfo root) {
        List<AccessibilityNodeInfo> inputs = new ArrayList<>();
        boolean hasPayTarget = collectInputs(root, 0, inputs, new boolean[]{false});
        try {
            if (!hasPayTarget || inputs.isEmpty()) return;
            AccessibilityNodeInfo chosen = null;
            for (AccessibilityNodeInfo input : inputs) {
                String hint = hintOf(input);
                if (hint.contains("amount") || hint.contains("金额") || hint.contains("price")) {
                    chosen = input;
                    break;
                }
            }
            if (chosen == null && inputs.size() == 1) chosen = inputs.get(0);
            if (chosen == null) return;
            CharSequence current = chosen.getText();
            if (current != null && current.toString().trim().length() > 0) return;
            Bundle args = new Bundle();
            args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,
                    AgentState.currentAmount);
            boolean filled = chosen.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args);
            AgentLog.add("无障碍填金额 " + AgentState.currentAmount + (filled ? " 成功" : " 失败"));
        } finally {
            for (AccessibilityNodeInfo input : inputs) input.recycle();
        }
    }

    /** Collect visible editable, non-password nodes; reports whether a pay button exists. */
    private boolean collectInputs(AccessibilityNodeInfo node, int depth,
                                  List<AccessibilityNodeInfo> out, boolean[] hasPayTarget) {
        if (node == null || depth > 30) return hasPayTarget[0];
        String text = textOf(node);
        if (!hasPayTarget[0] && !text.isEmpty() && matches(text)) hasPayTarget[0] = true;
        if (node.isEditable() && !node.isPassword() && !isBrowserChrome(node)) {
            out.add(AccessibilityNodeInfo.obtain(node));
        }
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child == null) continue;
            collectInputs(child, depth + 1, out, hasPayTarget);
            child.recycle();
        }
        return hasPayTarget[0];
    }

    private boolean isBrowserChrome(AccessibilityNodeInfo node) {
        String id = node.getViewIdResourceName();
        id = id == null ? "" : id.toLowerCase(Locale.ROOT);
        for (String ignored : new String[]{"url_bar", "omnibox", "search_box", "searchbox", "address_bar", "addressbar", "toolbar"}) {
            if (id.contains(ignored)) return true;
        }
        String text = textOf(node).toLowerCase(Locale.ROOT);
        return text.startsWith("http://") || text.startsWith("https://");
    }

    private String hintOf(AccessibilityNodeInfo node) {
        if (Build.VERSION.SDK_INT < 26) return "";
        CharSequence hint = node.getHintText();
        return hint == null ? "" : hint.toString().toLowerCase(Locale.ROOT);
    }

    private boolean hasAmount(AccessibilityNodeInfo node, int depth, String[] variants) {
        if (node == null || depth > 30) return false;
        String text = textOf(node);
        if (!text.isEmpty()) {
            String flat = text.replace(",", "").replace(" ", "");
            for (String variant : variants) {
                if (!variant.isEmpty() && flat.contains(variant)) return true;
            }
        }
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child == null) continue;
            boolean found = hasAmount(child, depth + 1, variants);
            child.recycle();
            if (found) return true;
        }
        return false;
    }

    /** Same amount spellings accepted by the root tapper: 1.01, 1.010, 1.01. */
    private String[] amountVariants(String amount) {
        String digits = amount == null ? "" : amount.trim().replace(",", "").replaceAll("[^0-9.]", "");
        if (digits.isEmpty()) return new String[0];
        java.util.LinkedHashSet<String> set = new java.util.LinkedHashSet<>();
        set.add(digits);
        try {
            java.math.BigDecimal value = new java.math.BigDecimal(digits);
            set.add(value.stripTrailingZeros().toPlainString());
            String two = value.setScale(2, java.math.RoundingMode.HALF_UP).toPlainString();
            set.add(two);
            set.add(new java.math.BigDecimal(two).stripTrailingZeros().toPlainString());
        } catch (NumberFormatException ignored) {
            // keep the raw digits
        }
        return set.toArray(new String[0]);
    }

    private AccessibilityNodeInfo findClickable(AccessibilityNodeInfo node, int depth) {
        if (node == null || depth > 6) return null;
        if (node.isClickable()) return node;
        AccessibilityNodeInfo parent = node.getParent();
        if (parent == null) return null;
        AccessibilityNodeInfo result = findClickable(parent, depth + 1);
        parent.recycle();
        return result;
    }

    @Override
    public void onInterrupt() {
        AgentLog.add("无障碍服务被中断");
    }
}
