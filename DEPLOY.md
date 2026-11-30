# 部署与服务器运维速查

> 根目录一页速查。功能说明见 `docs/`，完整运维手册见 `docs/IFRAME_HOST_OPERATIONS.md`。
> 最近核对：2026-11-30。

## 1. 生产拓扑（38.55.194.201）

| 组件 | 位置 | 说明 |
| --- | --- | --- |
| Nginx | 80 / 443 | 公网入口、TLS、路由 |
| Node 多站点代理 | `127.0.0.1:3030` | `/opt/iframe-host/server.js`，systemd `iframe-host` |
| VMQ Java API | `127.0.0.1:50126` | `vmq-runtime/api/vmq.war`，systemd `vmq` |
| VMQ 管理后台 | `https://hacket.top/vmq/` | 静态文件 `vmq-runtime/web/` |
| 管理后台 | `https://hacket.top/internal-content-admin/` | 反代到 Node `/admin/` |
| PostgreSQL | Docker `vmq-postgres` | 数据卷 `vmq-postgres-data` |
| 数据库/缓存 | MariaDB `127.0.0.1:3306`、Redis `127.0.0.1:6379` | 其他历史服务在用 |

域名：`hacket.top`、`www.hacket.top`、`666.hacket.top`、`*.hacket.top`。
证书：`/etc/letsencrypt/live/hacket.top-0002/`（含泛域名，certbot 自动续期）。

## 2. 日常部署

所有命令在仓库根目录执行。

### 2.1 只改 Node / 管理后台（最常用）

```powershell
npm run check
node test-multisite-integration.js
python ops\deploy\deploy-callbacks.py
```

脚本会上传 `server.js`、`public/`、`ops/` 等文件，重启 `iframe-host`，并做分阶段校验。
如果上游不可达要更新兜底缓存，先执行 `npm run refresh-fallback-cache`，脚本会自动带上 `.cache/fallback-cache.json`。

### 2.2 VMQ API（WAR）

```bash
cd vmq-suite/apps/vmq-api
mvn -DskipTests package
```

把产物放到服务器 `/opt/iframe-host/vmq-runtime/api/vmq.war`，然后：

```bash
systemctl restart vmq
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:50126/admin/getAppConfig
```

### 2.3 VMQ 管理后台（静态）

```bash
cd vmq-suite/apps/vmq-web
NEXT_OUTPUT=export pnpm build
```

导出结果同步到 `/opt/iframe-host/vmq-runtime/web/`，不需要重启 Java；刷新浏览器即可。

### 2.4 手机端 APK

```bash
cd vmq-suite/apps/vmq-android
./gradlew assembleHttpTest    # 明文 HTTP 测试版，包名后缀 .httptest
./gradlew assembleRelease
```

APK 属于构建产物，不入库。

## 3. 服务器目录

```text
/opt/iframe-host/
├── server.js               Node 主程序
├── public/                 管理后台静态文件
├── node_modules/
├── docs/                   说明文档
├── ops/                    运维脚本
└── vmq-runtime/            VMQ 运行数据（不是源码，不能删）
    ├── web/                VMQ 管理后台静态文件（nginx root）
    ├── api/                vmq.war、static、pay.html、CSV、备份
    └── backups/            迁移时的配置备份
```

系统配置仍在 `/etc`，不要搬进项目目录：

- `/etc/nginx/sites-available/iframe-host.conf`
- `/etc/nginx/sites-available/iframe-host-hosts.conf`
- `/etc/systemd/system/iframe-host.service`
- `/etc/systemd/system/vmq.service` + `vmq.service.d/50-runtime-path.conf`
- `/etc/letsencrypt/`
- `/etc/iframe-host/secrets/`、`/etc/vmq/vmq.env`

## 4. 绝对不能做的操作

1. **不要** 对 `/opt/iframe-host` 执行 `rsync --delete`、`git clean -fdx` 或整目录替换：
   会删掉 `vmq-runtime/`（VMQ 后台、WAR、二维码、设置、备份）。
2. **不要** 删除 Docker 卷 `vmq-postgres-data`、`ai-gateway_pg_data`，除非确认数据库不要了。
3. **不要** 删除 `/etc/nginx`、`/etc/letsencrypt`、`/etc/vmq`、`/etc/iframe-host`。
4. **不要** 在服务器上使用工作站代理 `127.0.0.1:7891`；服务器直连外网。
5. 不要提交 `ops/.env`、`config.json`、`config.production.json`、任何密钥或 token。
6. 生产环境不要停 `iframe-host`、`nginx`、`ssh`、`vmq`、`mariadb`、`redis-server`、`docker`，除非明确要维护。

## 5. 磁盘现状（2026-11-30 清理后）

根分区 9.7G，已用 7.2G，可用 2.1G（78%）。清理前只剩 137M，已恢复到安全水位。

### 已清理（2026-11-30）

| 项目 | 释放 | 说明 |
| --- | --- | --- |
| `/usr/local/collaborator` | 约 803M | Burp Collaborator 整个目录，当时无进程 |
| `/root/iframe-host-backups` | 328M | 11/18 前后的旧后台备份 |
| 旧 WAR | 约 108M | `vmq.war.pre-windowfix`、`vmq.war.rollback-20261130` |
| apt 缓存 | 约 257M | `apt-get clean` + 清空 `/var/lib/apt/lists` |
| journal | 127M | 压到 50M |
| Docker 容器日志 | 约 210M | postgres、new-api、sub2api、redis、cli-proxy-api |
| `cpaproxy-monitor` | - | 停用并删除 systemd unit |
| `/root/cpaproxy` | 162M | paykit、cliproxy 监控数据；sub2api 已迁到 `/opt/sub2api` |
| paykit 服务 + nginx `/pay/` | - | unit 删除，`/pay/` 路由移除（nginx 配置有备份） |

### 当前主要占用

| 位置 | 大小 | 说明 | 建议 |
| --- | --- | --- | --- |
| `/swapfile` | 2.0G | 1G 内存机器的交换文件 | 不要动 |
| `/var/lib/containerd` | 1.4G | Docker 镜像层，5 个镜像都在用 | 不要动 |
| `/var/lib/docker` | 1.5G | 含挂载视图，部分与 containerd 重复计数 | 不要动 |
| `/var/lib/mysql` | 275M | MariaDB 数据（yudao 相关，服务已停） | 确认不用后可清 |
| `/opt/sub2api` | 约 20M | sub2api 数据 + compose（原 `/root/cpaproxy/sub2api`） | 不要动 |
| `/opt/yudao` | 159M | 若依 jar，服务已停 | 确认后可删 |
| `/var/log` | 90M | journal + nginx + letsencrypt | 定期 vacuum |
| `/opt/ai-gateway` | 88M | new-api / cli-proxy-api 正在运行 | 不要动 |
| `/opt/iframe-host` | 86M | 生产程序 + `vmq-runtime` | 不要动 |
| `/opt/jinrong` | 82M | 金融面板，服务已停但开机自启 | 确认后可删 |
| `/opt/yudao-admin-vue` | 55M | 管理前端构建产物 | 和 yudao 一起决定 |
| `/opt/card_server` | 26M | 卡密服务，服务已停 | 确认后可删 |

### 后续维护

- Docker 日志轮转已配置（2026-11-30）：`/etc/docker/daemon.json` 为 `max-size 10m / max-file 3`。
  ai-gateway 的 new-api、cli-proxy-api、postgres、redis 已重建生效；sub2api 用自己的 `20m x 3`；
  vmq-postgres 未重建，保持默认（日志很小）。以后新建的容器会自动继承 10m x 3。
- 每次发布 WAR 前先看 `df -h /`，低于 500M 就先清理。
- `journalctl --vacuum-size=50M` 可以随时执行，只删旧日志。

## 6. 常用排查

```bash
# 服务状态
systemctl status iframe-host vmq nginx --no-pager

# Node 是否在听
ss -ltnp | grep 3030

# 本机绕过 DNS 验证站点
curl -H 'Host: 666.hacket.top' http://127.0.0.1:3030/login

# 公网验证
curl -I https://666.hacket.top/login

# Nginx 配置
nginx -t

# VMQ API 鉴权检查（未登录应为 401）
curl -s -o /dev/null -w '%{http_code}\n' https://hacket.top/vmq-api/admin/getAppConfig

# 最近日志
journalctl -u iframe-host -n 100 --no-pager
journalctl -u vmq -n 100 --no-pager
tail -n 100 /var/log/nginx/error.log
```

### 证书队列卡住 / start-limit-hit

后台「一键签发证书」走队列，不直接执行 certbot：

- 请求：`/var/lib/iframe-host/cert-requests/*.req`
- 回执：同目录 `*.res`（Node 轮询后删除）
- 触发：`iframe-host-cert.path`（只监视 `*.req`，不会被回执文件重复触发）
- 日志：`/var/log/iframe-host-cert.log`

如果 `systemctl status iframe-host-cert` 显示 `start-limit-hit`：

```bash
systemctl reset-failed iframe-host-cert.service
systemctl restart iframe-host-cert.path
```

worker 会自动清理 1 天前的 `*.res`，并删除格式不合法的 `*.req`，正常情况不需要手工清目录。

## 7. 回滚

- Node：部署脚本会在服务器保留上一版 `server.js` 备份；恢复后 `systemctl restart iframe-host`。
- VMQ：`vmq-runtime/api/` 下保留 `vmq.war.pre-windowfix`、`vmq.war.rollback-*`；复制回 `vmq.war` 后 `systemctl restart vmq`。
- Nginx / systemd：迁移备份在 `/opt/iframe-host/vmq-runtime/backups/`，改动前先 `cp` 一份带时间戳的副本。
- 数据库：不要用回滚脚本覆盖线上库；先 `pg_dump` / `mysqldump` 再操作。

## 8. 发布检查清单

1. `npm run check` 通过。
2. 相关测试通过（至少 `node test-multisite-integration.js`）。
3. 确认本次没有把 `vmq-runtime/`、`.env`、密钥、APK 加进提交。
4. 部署后验证：后台能登录、`/vmq/` 200、`/vmq-api/...` 401、目标站点域名能打开。
5. 看一遍 `journalctl -u iframe-host -n 50` 和 `nginx -t`。
6. 磁盘剩余低于 500M 时先清理，再发布。
