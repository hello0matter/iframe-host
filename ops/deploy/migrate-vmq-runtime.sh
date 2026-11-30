#!/usr/bin/env bash
set -euo pipefail

BASE=/opt/iframe-host/vmq-runtime
OLD_WEB=/opt/vmq-web
OLD_API=/root/vmq-checkout-stage
OLD_BACKUPS=/root/vmq-web-backups
TS=$(date +%Y%m%d-%H%M%S)
CFG_BACKUP="$BASE/backups/migration-$TS"
NGINX_CONF=/etc/nginx/sites-available/iframe-host.conf
DROPIN=/etc/systemd/system/vmq.service.d/50-runtime-path.conf

log() { printf '\n=== %s ===\n' "$*"; }
fail() { echo "ERROR: $*" >&2; return 1; }

rollback() {
  local rc=$?
  echo "迁移失败，开始回滚 (rc=$rc)" >&2
  systemctl stop vmq.service 2>/dev/null || true
  if [ -f "$CFG_BACKUP/iframe-host.conf" ]; then
    cp -a "$CFG_BACKUP/iframe-host.conf" "$NGINX_CONF"
  fi
  rm -f "$DROPIN"
  if [ -L "$OLD_WEB/vmq" ]; then
    rm -f "$OLD_WEB/vmq"
  fi
  if [ -d "$BASE/web/vmq" ] && [ ! -e "$OLD_WEB/vmq" ]; then
    mkdir -p "$OLD_WEB"
    mv "$BASE/web/vmq" "$OLD_WEB/vmq"
  fi
  if [ -d "$BASE/api" ] && [ ! -e "$OLD_API" ]; then
    mv "$BASE/api" "$OLD_API"
  fi
  if [ -d "$BASE/backups/web-backups" ] && [ ! -e "$OLD_BACKUPS" ]; then
    mv "$BASE/backups/web-backups" "$OLD_BACKUPS"
  fi
  systemctl daemon-reload 2>/dev/null || true
  systemctl start vmq.service 2>/dev/null || true
  nginx -t 2>/dev/null && systemctl reload nginx 2>/dev/null || true
  echo "回滚完成，请检查 systemctl status vmq.service 和 nginx -t" >&2
  exit "$rc"
}
trap rollback ERR

log "preflight"
[ -d "$OLD_WEB/vmq" ] || fail "缺少 $OLD_WEB/vmq"
[ -f "$OLD_API/vmq.war" ] || fail "缺少 $OLD_API/vmq.war"
[ ! -e "$BASE" ] || fail "$BASE 已存在，拒绝重复迁移"
[ -d /opt/iframe-host ] || fail "缺少 /opt/iframe-host"
[ -f "$NGINX_CONF" ] || fail "缺少 $NGINX_CONF"

log "create layout + config backup"
mkdir -p "$BASE/web" "$BASE/backups" "$CFG_BACKUP"
chmod 755 "$BASE" "$BASE/web" "$BASE/backups"
chmod 700 "$CFG_BACKUP"
cp -a /etc/systemd/system/vmq.service "$CFG_BACKUP/vmq.service"
cp -a "$NGINX_CONF" "$CFG_BACKUP/iframe-host.conf"
if [ -f /etc/systemd/system/iframe-host.service.d/40-vmq.conf ]; then
  cp -a /etc/systemd/system/iframe-host.service.d/40-vmq.conf "$CFG_BACKUP/40-vmq.conf"
fi

log "nginx config update + syntax check"
sed -i 's#/opt/vmq-web#/opt/iframe-host/vmq-runtime/web#g' "$NGINX_CONF"
nginx -t

log "stop vmq"
systemctl stop vmq.service

log "move web + bridge old root"
mv "$OLD_WEB/vmq" "$BASE/web/vmq"
ln -s "$BASE/web/vmq" "$OLD_WEB/vmq"

log "move api"
mv "$OLD_API" "$BASE/api"

log "move backups"
mv "$OLD_BACKUPS" "$BASE/backups/web-backups"

log "permissions"
chmod o+x /opt/iframe-host
chmod -R u+rwX,go+rX,go-w "$BASE/web"
chmod 700 "$BASE/api" "$BASE/backups" "$BASE/backups/web-backups"

log "systemd override"
mkdir -p /etc/systemd/system/vmq.service.d
cat > "$DROPIN" <<'EOF'
[Service]
WorkingDirectory=/opt/iframe-host/vmq-runtime/api
ExecStart=
ExecStart=/usr/bin/java -jar /opt/iframe-host/vmq-runtime/api/vmq.war
EOF
systemctl daemon-reload

log "start vmq"
systemctl start vmq.service
for _ in $(seq 1 30); do
  if curl -sS -o /dev/null --max-time 2 http://127.0.0.1:50126/ 2>/dev/null; then
    break
  fi
  sleep 1
done
systemctl is-active --quiet vmq.service || fail "vmq.service 未运行"
systemctl show vmq.service -p WorkingDirectory -p ExecStart

log "reload nginx + settle"
systemctl reload nginx
sleep 3

log "verify"
ok=0
for _ in $(seq 1 5); do
  code=$(curl -ksS --resolve hacket.top:443:127.0.0.1 -o /dev/null -w '%{http_code}' --max-time 15 https://hacket.top/vmq/monitor)
  echo "vmq_monitor=$code"
  if [ "$code" = "200" ]; then ok=1; break; fi
  sleep 2
done
[ "$ok" = "1" ] || fail "监控页未返回 200"
code=$(curl -ksS --resolve hacket.top:443:127.0.0.1 -o /dev/null -w '%{http_code}' --max-time 15 https://hacket.top/vmq-api/admin/getAppConfig)
echo "vmq_appconfig=$code"
[ "$code" = "401" ] || fail "未登录接口应返回 401，实际 $code"
sudo -u www-data test -r "$BASE/web/vmq/index.html" || fail "www-data 无法读取新 web 目录"
echo "nginx_web_readable=yes"

trap - ERR
log "cleanup old web path"
rm -f "$OLD_WEB/vmq"
rmdir "$OLD_WEB" 2>/dev/null || true

log "summary"
find "$BASE" -maxdepth 2 -printf '%m %u:%g %p\n' | head -50
df -h /opt
echo "migration_ok"
