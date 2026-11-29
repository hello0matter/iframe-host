package top.hacket.ihagent;

import android.util.Log;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.List;
import java.util.Locale;

public final class AgentLog {
    private static final int MAX_LINES = 300;
    private static final List<String> LINES = Collections.synchronizedList(new ArrayList<String>());
    private static final SimpleDateFormat TIME = new SimpleDateFormat("HH:mm:ss", Locale.US);

    private AgentLog() {}

    public static void add(String message) {
        String line = TIME.format(new Date()) + "  " + message;
        LINES.add(line);
        while (LINES.size() > MAX_LINES) LINES.remove(0);
        Log.i("IHAgent", message);
    }

    public static String dump() {
        synchronized (LINES) {
            StringBuilder builder = new StringBuilder();
            for (String line : LINES) builder.append(line).append('\n');
            return builder.toString();
        }
    }

    public static void clear() {
        LINES.clear();
    }
}
