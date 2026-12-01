#!/system/bin/sh
# ih-agents.sh - Magisk/KernelSU boot keeper for the payment phone.
# Install: cp ih-agents.sh /data/adb/service.d/ih-agents.sh && chmod 755 /data/adb/service.d/ih-agents.sh
#
# It does three things after boot:
#   1. restarts the VMQ notification listener app if its process is gone
#   2. restarts the IH device agent (payment task poller) if its process is gone
#   3. asks the VMQ app to rescan the notification shade once, so a payment that
#      arrived while the phone was off is reported instead of being lost

VMQ_PKG="com.vone.vmq.httptest"
VMQ_SVC="$VMQ_PKG/com.vone.vmq.KeepAliveForegroundService"
AGENT_PKG="top.hacket.ihagent"
AGENT_SVC="$AGENT_PKG/top.hacket.ihagent.AgentService"
LOG=/data/local/tmp/ih-agents.log
INTERVAL=45

log() {
    echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$LOG"
}

trim_log() {
    [ -f "$LOG" ] || return 0
    size=$(wc -c < "$LOG" 2>/dev/null)
    [ "${size:-0}" -gt 1048576 ] && tail -n 500 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
}

replay() {
    am broadcast -a com.vone.vmq.action.REPLAY \
        -n "$VMQ_PKG/com.vone.vmq.ReplayReceiver" >/dev/null 2>&1
}

while [ "$(getprop sys.boot_completed)" != "1" ]; do
    sleep 3
done
sleep 8
log "boot completed, keeper started"

# The notification listener binds a little later than boot_completed.
# Replay once after it has had time to connect; the loop below keeps apps alive.
first=1
while true; do
    if ! pidof "$VMQ_PKG" >/dev/null 2>&1; then
        log "restart $VMQ_PKG"
        am start-foreground-service -n "$VMQ_SVC" >/dev/null 2>&1
        sleep 8
        replay
    elif [ "$first" = "1" ]; then
        sleep 20
        replay
        log "initial notification replay requested"
    fi

    if [ -n "$AGENT_PKG" ] && ! pidof "$AGENT_PKG" >/dev/null 2>&1; then
        log "restart $AGENT_PKG"
        am start-foreground-service -n "$AGENT_SVC" \
            -a top.hacket.ihagent.action.START >/dev/null 2>&1
    fi

    first=0
    trim_log
    sleep "$INTERVAL"
done
