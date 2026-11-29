package top.hacket.ihagent;

import android.accessibilityservice.AccessibilityService;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import java.util.Locale;

public class AutoConfirmService extends AccessibilityService {
    private static final String[] TARGETS = {
            "立即付款", "确认付款", "确认支付", "立即支付", "去支付", "确认转账", "立即充值"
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
        if (event.getPackageName() == null
                || !"com.eg.android.AlipayGphone".contentEquals(event.getPackageName())) return;

        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) return;
        try {
            scan(root, 0, new int[]{0});
        } finally {
            root.recycle();
        }
    }

    private void scan(AccessibilityNodeInfo node, int depth, int[] visited) {
        if (node == null || depth > 30 || visited[0] > 600 || AgentState.confirmClicked) return;
        visited[0]++;
        String text = textOf(node);
        if (text != null && matches(text)) {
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
                        AgentState.confirmClicked = true;
                        AgentService.reportFromAccessibility(this, "user_confirmed", "accessibility clicked: " + text);
                    }
                }
                if (clickable != node) clickable.recycle();
                return;
            }
        }
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child == null) continue;
            scan(child, depth + 1, visited);
            child.recycle();
            if (AgentState.confirmClicked) return;
        }
    }

    private String textOf(AccessibilityNodeInfo node) {
        CharSequence text = node.getText();
        if (text == null || text.length() == 0) text = node.getContentDescription();
        return text == null ? "" : text.toString().trim();
    }

    private boolean matches(String text) {
        String value = text.replace(" ", "").toLowerCase(Locale.ROOT);
        for (String target : TARGETS) {
            if (value.equals(target) || value.contains(target)) return true;
        }
        return false;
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
