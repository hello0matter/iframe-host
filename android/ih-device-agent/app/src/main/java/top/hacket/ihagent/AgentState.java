package top.hacket.ihagent;

public final class AgentState {
    public static volatile String currentTaskId = "";
    public static volatile String currentIntentId = "";
    public static volatile long confirmUntil = 0L;
    public static volatile long launchedAt = 0L;
    public static volatile boolean confirmClicked = false;
    public static volatile String currentAmount = "";

    private AgentState() {}
}
