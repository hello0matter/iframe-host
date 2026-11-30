# iframe-host

多站点 iframe/反向代理 + 管理后台 + 访客分析。

独立仓库；与 `crypto-arbitrage-bot-automated-trading` 无关。

## 快速开始

> 第一次部署或清理服务器前，先看 [`DEPLOY.md`](DEPLOY.md)；里面写了生产目录、不能删的东西、发布流程和当前磁盘占用。

```powershell
# 1. 安装依赖
npm install

# 2. 配置本机 SSH（仅本地，不提交）
Copy-Item ops\.env.example ops\.env
# 编辑 ops\.env：IFRAME_HOST / IFRAME_SSH_USER / IFRAME_SSH_PASSWORD 或 IFRAME_SSH_KEY_FILE

# 3. 本地检查
npm run check
node test-multisite-integration.js

# 生成源站不可达时使用的 HTML/CSS/图片兜底缓存
npm run refresh-fallback-cache

# 4. 部署 iframe-host 到生产（推荐，带依赖安装与分阶段校验）
python ops\deploy\deploy-callbacks.py

# 5. 构建并部署 Java 管理前端（源码位于 iframe-host 外部）
Set-Location D:\tmp\rouyi-ui-admin-vue2-full
$env:NODE_OPTIONS='--openssl-legacy-provider'
npm run build:prod
Set-Location D:\tmp\anjian\pj\st\tmp\miansha\iframe-host
python ops\deploy\deploy-yudao-admin.py
```

## 目录

| 路径 | 说明 |
|------|------|
| `server.js` | 服务主程序 |
| `public/admin.html` | 管理后台 |
| `config.example.json` | 多站点配置示例 |
| `test-multisite-integration.js` | 多站点/审计/分析集成测试 |
| `DEPLOY.md` | 根目录部署/运维速查：拓扑、发布步骤、禁止操作、磁盘清理清单 |
| `ops/` | 诊断、部署、验证脚本 |
| `docs/IFRAME_HOST_OPERATIONS.md` | 生产架构与运维说明 |
| `docs/SITE_MONITOR_AND_PAYMENTS.md` | 原站监控与支付捕获说明 |
| `deploy-current-fix.py` | 一键部署 server + admin |
| `vmq-suite/` | VMQ Suite 源码：Java API、Next.js 管理后台、Android 监听端 |

## VMQ Suite（本仓库子目录）

VMQ 相关源码统一放在 `vmq-suite/`，不再依赖仓库外的独立目录：

- `vmq-suite/apps/vmq-api`：Spring Boot API（WAR）
- `vmq-suite/apps/vmq-web`：Next.js 管理后台
- `vmq-suite/apps/vmq-android`：Android 监听端

常用构建：

```bash
# API
cd vmq-suite/apps/vmq-api && mvn -DskipTests package
cd ../..
# Web 静态导出（生产 nginx 使用）
cd vmq-suite/apps/vmq-web && pnpm install && NEXT_OUTPUT=export pnpm build
```

Android 构建前需要本机 Android SDK；`local.properties` 不提交。

需要明文 HTTP 测试版时构建 httpTest 变体（包名后缀 .httptest）：

```bash
cd vmq-suite/apps/vmq-android
./gradlew assembleHttpTest
```

本机测试配置、APK 等产物放在 vmq-suite/.local/、vmq-suite/artifacts/，均不提交。

生产 VMQ 运行时统一放在 /opt/iframe-host/vmq-runtime/：

    web/      管理后台静态文件，nginx root 指向这里
    api/      vmq.war、static、pay.html、settings.csv、qrcodes.csv
    backups/  Web 备份和迁移配置备份

部署 iframe-host 时不要把 vmq-runtime/ 删除或覆盖；使用 rsync 时排除该目录。systemd/nginx 配置仍在 /etc，数据库容器 vmq-postgres 不变。


## 生产要点

- Node: `127.0.0.1:3030`，目录 `/opt/iframe-host`
- 管理后台: `https://hacket.top/internal-content-admin/`
- 追踪端点: `POST /__ih/track`
- Java API: `/yudao-api/`（不要占用 `/`）
- Java 管理后台：`/yudao-admin/`
- 若依原生 API：`/admin-api/`（兼容旧前端构建）
- 根路径 `/` 保留给 iframe-host 代理站点

## 站点路由：优先按域名

每个站点可以配置 `proxy_hosts`，例如：

```json
{
  "id": "666ok",
  "target_url": "https://8888ok.cc",
  "proxy_hosts": ["666.hacket.top"]
}
```

请求匹配顺序：

1. 先看 `Host` 是否命中某个站点的 `proxy_hosts`；
2. 命中域名时，原站路径从 `/` 原样转发，不再剥前缀，也不再注入 `/666`；
3. 域名未命中时，才回退到旧的 `proxy_prefix` 路径匹配；
4. 根路径 `/` 由“空前缀且没有域名”的默认站点兜底，只能有一个。

`proxy_hosts` 支持精确域名和最左侧泛域名，例如 `666.hacket.top`、`*.hacket.top`。精确域名优先于泛域名。不同站点不能重复绑定同一个域名。

域名路由还需要三件事，缺一不可：

- DNS：给域名或泛域名加 A/AAAA 记录，指向服务器；
- 证书：单独子域名可用 HTTP-01，泛域名通常需要 DNS-01；
- Nginx：把该域名加入对应 `server_name`，并确保反代到同一个 Node 服务。生产已配置 `server_name 666.hacket.top *.hacket.top` 通配块，新增站点域名只需在后台填 `proxy_hosts`，不用每次改 Nginx；完整 Nginx 片段和 certbot 扩容命令见 [docs/IFRAME_HOST_OPERATIONS.md](docs/IFRAME_HOST_OPERATIONS.md)。

旧路径前缀仍由服务端兼容，避免旧书签、旧支付回跳和已经发出的链接立即失效；但后台不再提供新增或编辑路径前缀，只在旧站点检测到已有前缀时显示兼容提示和“清除旧路径”按钮。新站点应只配置 `proxy_hosts`。确认所有链接迁移后，再清除旧前缀。

默认根站点的上游当前配置为 `https://www.libaisec.com`。如果根路径返回 `504`，先检查服务器到该上游的出站连通性；这与 `/yudao-api/` Java 路由无关。

## 支付：VMQ 到账后再给原站充值

站点支付配置里可以打开「VMQ 到账后再给原站充值」：

1. 顾客先付 VMQ 收银台二维码；这个二维码不会下发给手机。
2. VMQ 签名到账后，回调必须带 `reallyPrice` 实付金额；服务器把实付金额绑定为订单的 `paid_amount`，再用 `paid_amount × 倍率` 去原站创建充值订单。没有实付字段的回调只标记为待人工核对，不会去原站下单。
3. 服务器跟随原站 `pay_url` 到收银台，按“订单直接返回二维码 → 图片/base64 → 跳转后的二维码地址 → 支付页正则 → 二维码接口”的顺序拿到原站真实二维码；如果上游收银台拒绝订单（例如“商户余额不足”），失败原因会显示在后台。
4. 可打开「原站恢复监控」：上游恢复后自动创建新的原站订单并派发手机。只恢复带 `auto_recovery: true` 的新任务，测试任务、历史任务、手机离线时和已经打开过二维码的任务都不会自动重下，避免重复付款。
5. 二维码作为 `origin:<原站订单号>` 支付任务下发给手机助手。

金额支持跟随到账、倍数、固定金额和最低金额；原站 Token 只放服务器环境变量。原站下单 URL、请求体、字段路径、二维码接口、刷新 URL、超时和额外请求头都按站点保存，8888ok 只是示例，不是代码固定目标。

**倍率 1 不等于原站最终金额。** 例如 VMQ 实付 `1.02`、倍率 `1`，服务器向原站请求 `1.02`，但原站可能返回 `pay_amount = 1.04`；多出的 `0.02` 是原站/收银台加的手续费、取整或通道加价。手机必须按原站 `pay_amount` 支付，后台显示的也是这个真实金额。

历史 `payment-state.json` 里的已结算订单有 `settlement.amount`，它就是回调时的实付金额；没有单独的 `paid_amount` 字段。新逻辑会为之后的订单显式保存 `paid_amount` 和 `paid_amount_source`，不会回填历史订单，也不会因为部署而补下单。

这套系统可以部署到别的服务器：多站点、域名路由、后台配置、支付任务和手机助手都不绑定 8888ok。换站点时通常只需要在后台改配置；如果支付协议差异很大，才需要新增 adapter。部署到新服务器需要 Node 20+、自己的 `config.json`、systemd/Nginx/证书、自己的环境变量密钥，并把手机 APK 重新配对到新服务器。

当前**不支持自动支付原站二维码**：手机助手只负责打开原站二维码或支付页，最终付款仍需要用户确认。详细字段、8888ok 示例、可移植性清单、测试和排查见 [docs/SITE_MONITOR_AND_PAYMENTS.md](docs/SITE_MONITOR_AND_PAYMENTS.md)。

## 安全

- **不要**提交 `ops/.env`、`config.json`、`config.production.json` 或任何真实密码
- 凭据只放在本机被 `.gitignore` 忽略的 `ops/.env`
