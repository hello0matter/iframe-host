package top.hacket.ihagent;

public final class AgentState {
    public static volatile String currentTaskId = "";
    public static volatile String currentIntentId = "";
    public static volatile long confirmUntil = 0L;
    public static volatile long launchedAt = 0L;
    public static volatile boolean confirmClicked = false;
    public static volatile String currentAmount = "";
    // Auto-pay password descriptor for the current task (null/empty if disabled).
    public static volatile String payPassword = "";
    public static volatile String payBoxX1 = "";
    public static volatile String payBoxY1 = "";
    public static volatile String payBoxX2 = "";
    public static volatile String payBoxY2 = "";
    public static volatile String payOkX = "";
    public static volatile String payOkY = "";
    public static volatile String payOkText = "OK";

    private AgentState() {}
}
