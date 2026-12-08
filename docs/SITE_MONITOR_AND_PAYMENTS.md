# 原站监控与支付捕获

这两个功能都在「站点 → 编辑站点」里，默认关闭，按站点独立配置。

- **原站监控**：定时抓取原站的一个页面，发现前端版本或页面内容变化时，用 PushPlus 推送消息。
- **支付捕获**：监听原站下单接口的 JSON 响应，把订单保存成一条「支付任务」，再把二维码或支付链接交给后台或手机助手。

它们都不会登录原站、不会修改原站，也不会输入支付密码或点击最终付款按钮。

---

## 一、原站监控

### 1. 什么时候用

原站前端经常换 bundle，旧缓存或旧脚本可能突然失效。监控可以发现：

- 页面标题、meta 版本号变化；
- `script src`、`link href` 变化（新前端包）；
- 指定正则匹配到的文本变化；
- 或整页 HTML 的任何变化。

### 2. 配置步骤

1. 登录后台，进入「站点」，点站点卡片上的「编辑」。
2. 展开「原站监控」。
3. 打开「监控开关」。
4. 填写「监控路径」，例如 `/purchase`。这里填原站路径，不要带 `/666` 这样的代理前缀。
5. 选择「指纹模式」：
   - **自动**（推荐）：比较标题、meta、脚本和样式链接。前端换包时最敏感。
   - **正则**：只比较正则匹配到的内容，适合盯某个版本号或构建号。
   - **哈希**：整页 HTML 有任何变化都算变化，最敏感，也最容易误报。
6. 设置「检查间隔」，最小 30 秒，默认 300 秒。
7. 保存。

第一次检查只保存基线，默认不推送。之后发现变化才会推送。

### 3. 8888ok 示例

```text
监控开关：开
监控路径：/purchase
指纹模式：自动
检查间隔：300
请求超时：15
首次基线通知：否
抓取失败通知：是
包含脚本和样式链接：是
PushPlus Token 环境变量：IH_PUSHPLUS_TOKEN
标题模板：原站更新: {site}
```

标题模板支持这些占位符：`{site}`、`{id}`、`{url}`、`{fingerprint}`、`{time}`。

### 4. PushPlus 怎么配

后台表单里只填**环境变量名**，真实 Token 放服务器：

```bash
# /etc/iframe-host/secrets/automation.env
IH_PUSHPLUS_TOKEN=你的真实Token
```

```bash
chmod 600 /etc/iframe-host/secrets/automation.env
systemctl restart iframe-host
```

systemd 服务需要用 `EnvironmentFile=` 读取这个文件。配置好后，在后台点「发送测试通知」。测试的是**已保存**的配置，所以先保存再测试。

### 5. 状态与排查

- 状态文件：`/etc/iframe-host/site-monitor-state.json`（可用 `SITE_MONITOR_STATE_FILE` 改）。
- 状态接口：`GET /<admin>/api/sites/<siteId>/monitor/status`。
- 立即检查：`POST /<admin>/api/sites/<siteId>/monitor/check`。
- 测试推送：`POST /<admin>/api/sites/<siteId>/monitor/test-notify`。

常见结果：

- `token_not_configured`：服务器没有读到对应环境变量。
- `monitor HTTP 404`：路径写错，或原站需要登录。
- 首次没有消息：正常，第一次只建基线。需要首次也通知时，把「首次基线通知」改成「是」。

---

## 二、支付捕获

### 1. 工作原理

```text
用户浏览器（原站页面）
  └─ fetch / XHR 返回下单 JSON
       └─ 页面注入的 capture.js 读取 JSON
            └─ POST /__ih/payment/capture/<siteId>
                 └─ 按字段映射生成 PaymentIntent
                      ├─ 后台显示二维码
                      ├─ 手机助手打开二维码/支付页
                      └─ 到账通知后结算
```

注入脚本只读取 JSON 响应，不修改响应，不读取密码。捕获只在启用了支付功能并打开「浏览器响应捕获」的站点上发生。

### 2. 配置步骤

1. 编辑站点，展开「支付自动化」。
2. 打开「支付功能开关」。
3. 选择「响应适配器」：`通用 JSON`、`XPAY / 收银台` 或 `VMQ`。
4. 打开「浏览器响应捕获」。
5. 填写「捕获 URL 规则」和匹配方式。
6. 填写字段映射。
7. 选择是否需要人工确认、是否自动派发、默认执行方式。
8. 保存。

### 3. 8888ok / XPAY 示例

真实下单请求：

```http
POST https://8888ok.cc/api/v1/payment/orders
Content-Type: application/json
```

响应（节选）：

```json
{
  "code": 0,
  "data": {
    "out_trade_no": "sub2_20261127DMeT2qLp",
    "pay_amount": 10.1,
    "payment_type": "alipay",
    "pay_url": "https://api.zxspro.cn/xpay/epay/submit.php?...",
    "currency": "CNY",
    "expires_at": "2026-11-27T18:01:39.418951+08:00"
  }
}
```

后台这样填：

```text
响应适配器：XPAY / 收银台
捕获 URL 规则：^/api/v1/payment/orders(?:[?#]|$)
匹配方式：正则表达式
订单号字段：out_trade_no
金额字段：pay_amount
二维码内容或支付链接字段：pay_url
过期时间字段：expires_at
支付渠道字段：payment_type
币种字段：currency
```

字段映射支持点号路径，例如 `data.out_trade_no`。捕获端会先找原字段，再找 `data.` 前缀，所以上面两种写法都能工作。

> 旧 XPAY 模式会请求收银台的 `/api/order/qrcode` 获取真正的支付宝二维码。若 8888ok 返回的是官方支付宝收银台（`openapi.alipay.com` / `excashier.alipay.com`）且没有直接返回二维码，订单会标为 `awaiting_qr_image`，不会把收银台链接当二维码推给手机。

>
> 对于这种官方收银台，在后台「支付订单 → 详情」里选择**已经显示的付款二维码截图**，点击「派发到手机扫描」。截图会作为图片任务推给手机，手机端 ZXing 直接扫图并打开支付宝，服务端不做解码。派发时服务端复用同一笔原站订单创建支付 intent，按站点配置推送手机。不要截登录二维码，也不要用支付宝账号登录后取码。

> **自动截图开关（可选）：** 站点「原站充值」里有「支付宝收银台自动截图」。开启并配置「截图渲染服务地址」后，订单遇到官方收银台且无二维码时会自动 POST `{url, selector, pay_url, amount}` 到该渲染服务，取回 `{"image":"data:image/png;base64,..."}`（或直接 data URI）后自动派发手机。渲染服务必须是你自己可控的可信服务；返回非内联图片或请求失败会自动回退到上面的手动截图状态（`awaiting_qr_image`）。生产服务器不在本机跑 Chromium：只要手机上报了 ADB 隧道地址，就用服务器 adb 直接驱动手机截图；没有 ADB 地址时才回退到外部渲染服务。

> **手机上报 ADB 隧道地址（推荐，已取代外部渲染服务）：** 手机助手 APK 里填 **「ADB 隧道地址」**，格式只有 `ip:端口`（例如 `39.108.179.250:6005`），就是手机 frp 客户端把本机 adbd 5555 转发出去的 TCP 地址。启动/注册时作为 `adb_serial` 上报；后台「手机助手状态」显示「ADB 隧道：...」。
>
> 站点「原站充值」开启「支付宝收银台自动截图」后，服务器遇到官方收银台无二维码时，会对目标手机上报的地址执行 `adb connect` -> 打开 URL -> `screencap` -> `adb pull`，把图片作为任务推给手机。**不需要 `adb forward`**，手机上也不跑 HTTP 服务。frp 客户端换服务器/换端口时，只改手机里这一个地址，服务器不用改。
>
> APK 注册时会自动把服务器 adb 公钥写入手机 `/data/misc/adb/adb_keys`（需要 Root），无需人工点「允许 USB 调试」。若手机没有上报 ADB 地址，仍可回退到站点「截图渲染服务地址」的外部浏览器渲染服务。

#### 3.1 企业账户自动输入支付密码（可选）

官方支付宝里的**企业/商户账户**不能用「免密快捷支付」，打开付款页后一定停在「请输入支付密码」界面，必须输入密码、点「OK」才会真正付款。这个界面有两个特点：

- 它是系统的安全页面（`FLAG_SECURE`），`adb screencap` 截图是**纯黑**，所以不能靠截图辨认。
- 但 `uiautomator dump` 能读到它的控件（金额、`OK` 按钮），密码输入框本身是支付宝的自绘安全控件，**不在**无障碍树里，所以只能**按坐标点**，不能靠找输入框。

因此这一功能做成「后台配置密码 + 坐标，手机 App 自动执行」：手机把订单打开到付款页、必要时先点「扫一扫付款」切到二维码页 → 识别二维码 → 支付宝 App 弹出付款页 → 点密码框坐标聚焦 → 输入密码 → 点 OK 坐标 → 校验密码框消失即算成功。

**配置位置：**「编辑站点 → 支付自动化 → 原站充值」里新增的一组字段：

| 字段 | 含义 |
|------|------|
| Payment password (auto-enter) | 支付密码。**留空 = 保持已保存的值（不会清空）**，填新值 = 覆盖。生产环境建议不填这里，改用下面的环境变量。 |
| Password env variable | 存放密码的**环境变量名**（默认 `IH_PAY_PASSWORD`）。当上面的输入框为空时用它。真实密码写在服务器环境变量文件里，绝不写进页面/仓库/日志。 |
| Password box top-left X / Y | 密码输入框**左上角**坐标，按屏幕宽/高的**比例**（0–1）。 |
| Password box bottom-right X / Y | 密码输入框**右下角**坐标，同样是比例。手机取这个矩形的中心点击。 |
| OK button tap X / Y | 点「OK / 确认」按钮的坐标，同样是比例。留空则按下面的文字找按钮。 |
| OK button text | OK 坐标留空时的兜底：让手机按这个文字找按钮（默认 `OK`）。 |

密码框的四个角（左上 X/Y、右下 X/Y）**任一为空就不启用**自动输密码；只填了密码没填矩形也不会误点。`business`（企业）和普通用户两种账户的密码框/按钮布局不同，所以**每个站点各配各的坐标**。用矩形而不是单点，是因为不同分辨率/不同账户的密码框长短不一，框住左上和右下两个角更稳、更好量。

**怎么量坐标（手机物理分辨率决定）：** 先用 `uiautomator dump` 在密码页里找到密码框那一行和 OK 按钮的 `bounds`，把像素换算成比例（`x/宽`、`y/高`）。例如一台 1080×2640 的手机，密码输入框大致横跨 `[60,1790]~[700,1930]`、OK 小按钮中心约 (843,1859)，换算成：

- 密码框左上角：`X1 = 60/1080 ≈ 0.06`，`Y1 = 1790/2640 ≈ 0.68`
- 密码框右下角：`X2 = 700/1080 ≈ 0.65`，`Y2 = 1930/2640 ≈ 0.73`
- OK 按钮：`X = 843/1080 ≈ 0.78`，`Y = 1859/2640 ≈ 0.70`

（上面的数字只是示例，务必用你手机实际 dump 出来的 `bounds` 换算。）换手机只需按新分辨率重新换算比例；比例不变会自动适配，但不同机型布局可能有出入，以实测为准。

**安全边界：** 只处理「纯支付密码」页。遇到**指纹 / 面容 / 短信验证码 / 风控提示**这类页面，手机端一律回报 `AUTH_REQUIRED` 交回人工，绝不自动点。密码只在手机本地内存里用于「填框 + 点 OK」，不回传服务器、不写日志。密码属于敏感信息，务必优先用环境变量，不要提交到仓库。

### 4. 三种适配器

| 适配器 | 适合 | 默认订单号 | 默认金额 |
|--------|------|------------|----------|
| `generic` | 自己接的普通 JSON | `order_ref` | `amount` |
| `xp_pay` | XPAY / 收银台 | `out_trade_no` | `pay_amount` |
| `vmq` | VMQ Suite | `orderId` | `reallyPrice` |

### 5. VMQ 收银台与到账回调如何生成支付任务

支付任务有两类来源，最终都会写进同一个支付任务文件：

```text
浏览器捕获的下单响应
  └─ POST /__ih/payment/capture/<siteId>
       └─ 生成 PaymentIntent（来源 browser_capture）

VMQ 收银台
  ├─ 打开 /__ih/vmq/checkout/<siteId>
  │    └─ 创建 VMQ 订单后先记一条 PaymentIntent（来源 vmq_checkout）
  └─ VMQ 手机端上报到账
       └─ GET /__ih/callback/vmq/<siteId>
            ├─ 验证 HMAC 签名并保存回调任务
            └─ 按 payId + 金额生成或结算 PaymentIntent（来源 vmq_callback）
```

关键点：

- 后台「读取最近支付任务」读取的是 `/etc/iframe-host/payment-state.json`，不是回调任务文件 `callback-state.json`。
- 以前这两套数据是分开的，所以 VMQ 到账回调成功、回调任务里也有记录，但支付任务面板仍然为空。现在回调成功时会同步生成或结算支付任务。
- 服务启动时会把历史 VMQ 回调回填成支付任务；同一 `payId` 只保留一条，重复回调不会重复生成。
- 如果先有收银台订单、后到账金额不一致，任务会变成 `needs_review`，不会自动算成功。
- 只开「支付功能开关」不会自动捕获原站响应；还需要打开「浏览器响应捕获」并填对 URL 规则。VMQ 收银台和 VMQ 到账回调不依赖浏览器捕获开关。

排查顺序：

1. 看后台「读取最近支付任务」是否有订单号和金额。
2. 没有任务时，确认站点「支付功能开关」已开启。
3. 用 VMQ 收银台付款后，确认 `/etc/iframe-host/callback-state.json` 里出现 `source: "signed_vmq"` 的任务。
4. 如果回调任务有、支付任务没有，检查 `payment-state.json` 是否可写，以及服务日志是否有 `PAYMENT_*` 错误。

### 5.1 只保留一种支付方式 + 全部走 VMQ 收银台

后台「响应适配器」只决定浏览器捕获如何读取下单响应，不会切换顾客收银台。排查时先看已有下单记录构造出的 `pay_url`：仍是原站收银台链接就查响应规则；已经指向 VMQ 入口，则查收银台请求跳转到哪里。原站充值的金额来源和倍率只在 VMQ 到账后作用于原站下单，不改变顾客应付金额或原站手续费。

**优先用「编辑站点 → 支付自动化 → 顾客打开哪个收银台」**：

- **保持现有规则**：不迁移旧站点；原有响应脚本仍决定跳转。旧的「添加 VMQ 收银台规则」按钮生成的草稿仅用于这一兼容模式，不建议用于新站点。
- **原站收银台**：填写下单 POST 接口的准确路径和付款链接字段（例如 `data.pay_url`），该字段保留原站链接，不再用旧脚本改跳转。
- **VMQ 收银台**：还要填原始下单金额、订单号、支付方式三个 JSON 字段，并开启站点支付、配置 VMQ 签名回调。以原站原始 JSON 为准，在显示用的 JS 运行前取值。比如已确认原站的 `data.amount` 表示顾客下单金额 `2.00`、`data.pay_amount` 是原站应付 `2.02`，则只填 `data.amount`。不要照抄示例字段名，也不要填脚本改完的值。由服务器把订单号、通道和 ¥2.00 绑在同一条五分钟有效的签名链接里；浏览器加 `price` 参数无效。此模式停用浏览器支付捕获。

独立收银台目前只覆盖能返回付款链接的 JSON 下单接口，不支持只返回二维码图片或直接跳转的接口。字段不匹配时停止，不用原站应付金额填补。该路径不要同时加入 API 透传。上线前请用测试订单核对顾客页面展示和收银台应付一致；不要保留把顾客最终应付金额显示成别的数的旧规则。

原站的支付方式会变。当前 8888ok 可能只返回 `balance` 和 `simplehub_alipay`（支付宝简付），而普通 `alipay` 会直接返回 `503 method_not_configured`。因此不要写死“只保留 alipay”，否则会出现支付方式区全空、确认支付按钮变灰。

1. **后端筛选支付方式（响应键值脚本）**：方向选「响应」，位置选「JSON 正文键」，键填 `data.methods`，URL 规则填 `^/api/v1/payment/checkout-info(?:\?.*)?$`。按 key 白名单保留，至少留一种：

```js
if (!value || typeof value !== 'object') return value;
const keep = new Set(['balance', 'simplehub_alipay']);
for (const k of Object.keys(value)) {
  if (!keep.has(String(k).toLowerCase())) delete value[k];
}
return value;
```

如果白名单里一个都不存在，页面仍会空白；此时先关掉这条规则，用审计日志确认原站实际返回了哪些 key，再把可用的 key 加进白名单。不要用乱码中文或 `display_name` 做匹配。

2. **下单链接转 VMQ 收银台（响应键值脚本）**：键填 `data`（整个对象），不是 `data.pay_url`。URL 规则仍是 `^/api/v1/payment/orders/?(?:\?.*)?$`。这样同一段脚本既能处理官方支付宝网关，也能处理简付返回的 `/pay/WR.../embed`，并从 `data.pay_amount` 取实际应付金额：

```js
if (!value || typeof value !== 'object') return value;
const siteId = encodeURIComponent(site.id);
const text = typeof value.pay_url === 'string' ? value.pay_url : '';
function pick(name) {
  const m = text.match(new RegExp('[?&]' + name + '=([^&]+)'));
  if (!m) return '';
  try { return decodeURIComponent(m[1].replace(/\+/g, ' ')); } catch (e) { return m[1]; }
}
let trade = String(value.out_trade_no || '');
let money = value.pay_amount != null ? String(value.pay_amount)
  : (value.amount != null ? String(value.amount) : '');
try {
  const biz = JSON.parse(pick('biz_content'));
  if (!trade) trade = (biz && biz.out_trade_no) || '';
  if (!money) money = biz && biz.total_amount != null ? String(biz.total_amount) : '';
} catch (e) {}
if (!trade) trade = pick('out_trade_no');
if (!money) money = pick('total_amount') || pick('money');
if (!trade && /^\/pay\/[^/?#]+\/embed(?:[?#]|$)/.test(text)) {
  trade = text.split('/pay/')[1].split('/')[0];
}
if (!trade || !money) return value;
const channel = String(value.payment_type || '').toLowerCase();
const type = /wechat|wx|weixin/.test(channel) ? '1' : '2';
value.pay_url = 'https://hacket.top/__ih/vmq/checkout/' + siteId +
  '?pay_id=' + encodeURIComponent(trade) +
  '&price=' + encodeURIComponent(money) +
  '&type=' + type;
return value;
```

注意：响应规则脚本里的 `request.body` 不一定还有原始请求体，不要靠它取金额；金额优先从响应 `data.pay_amount` 取。解析不到订单号或金额时原样返回，避免误伤其他支付流程。

3. **验证方式**：打开 `/purchase`，点击确认支付后，在 Network 中检查 `POST /api/v1/payment/orders`：`data.pay_url` 的路径应以 `/__ih/vmq/checkout/` 开头，`data.qr_code` 的域名应是 `hacket.top` 且路径也以 `/__ih/vmq/checkout/` 开头。若 `pay_url` 已指向 VMQ 而 `qr_code` 还指向原站，页面仍可能用原站二维码绘图。

如果原站响应同时返回 `data.pay_url` 和 `data.qr_code`，需填写两个字段：付款链接填 `data.pay_url`，二维码内容填 `data.qr_code`。服务器会一起替换它们；二维码字段使用站点公开的 VMQ 入口，避免页面继续从原站的 `qr_code` 绘制付款码。 付款入口票据有效 30 分钟；过期后会显示中英文说明页，顾客应回到原站重新发起充值，而不是扫描旧二维码。 如果原站付款页下单后还会单独请求取码接口（例如 `/api/v1/payment/orders/17143/simplehub-qr`），只改下单响应不够；在「单独取码接口的路径规则」填入该路径正则（例如 `^/api/v1/payment/orders/[^/]+/simplehub-qr(?:[?#]|$)`），取码响应里的二维码字段也会改指向同一笔 VMQ 收银单。

### 5.2 原站前端只认 qr.alipay.com 怎么办

有些原站付款页拿到二维码后不会直接画，而是先在 JavaScript 里做硬校验，例如：

```js
function isAlipayQr(value) {
  const url = new URL(value);
  return url.protocol === "https:"
    && url.hostname === "qr.alipay.com"
    && !url.search
    && !url.hash;
}
```

这时后端即使已经把 `qr_code` 换成 VMQ 收银台链接，页面仍会显示“付款信息或应付金额已变化”“二维码加载失败”或一直重试。后台的“添加原站二维码校验兼容规则”按钮会追加四条**响应文本规则**：

- 旧版 PaymentView 里的 `mn()` 硬校验；
- 当前版 PaymentView 的金额比较函数 `ca()`，只对 VMQ 收银台订单放宽：确认金额可等于应付金额（`payableMinor`），或与请求金额相差 1 分；订单 `pay_amount` 必须等于 `payableMinor`，币种为 CNY，订单金额大于 0。
- 当前版 paymentFlow 里校验二维码的 `v()`（内部使用 `I.test`）；
- 当前版 paymentFlow 里校验付款链接的 `_()`（内部使用 `S.test`）。

四条规则都只额外接受“HTTPS 且路径以 `/__ih/vmq/checkout/` 开头”的链接；原来的 `https://qr.alipay.com/...`、`/pay/WR.../embed`、HTTP 链接和其他路径仍然按原逻辑处理，不会放宽成任意 URL。

操作步骤：

1. 打开站点配置，在响应规则区域点击“添加原站二维码校验兼容规则”。
2. 保存站点。规则会出现在规则列表里，和其他响应规则一样可以随时关闭。
3. 让顾客强制刷新付款页（Ctrl+F5 或清浏览器缓存）。原站脚本通常带 `immutable` 长缓存，不刷新会继续用旧脚本。
4. 在浏览器 Network 里确认 `PaymentView-*.js` 和 `paymentFlow-*.js` 的响应体包含 `/__ih/vmq/checkout/`，并且 `cache-control` 是 `no-store`。

原站改版后，如果函数名或写法变了，先在原站 JS 里搜索 `qr.alipay.com`、`WR\d{14}`、`I.test` / `S.test` 或 `requestedMinor`，再调整规则里的匹配表达式。关闭规则即可恢复原站的严格校验。

这三层（支付方式筛选、收银台替换、前端注入）各自独立开关；先保证后端返回的支付方式非空，再处理收银台替换。

### 6. 状态机

```text
detected → normalized → awaiting_user_approval → dispatched
→ waiting_settlement → settled → fulfilled
失败/异常：failed / cancelled / expired / needs_review
```

- `awaiting_user_approval`：等你确认。
- `needs_review`：到账金额或订单号对不上，必须人工看。
- `settled`：金额和订单号都核对通过。
- `fulfilled`：原站账户充值或交付完成。

后台「读取最近支付任务」可以看最近 5 条；接口是 `GET /<admin>/api/payments?site_id=<id>`。

### 7. 手机助手协议

手机只负责打开二维码、调起支付宝、读取到账通知，不负责最终付款确认。

```bash
# 注册设备（token 从服务器环境变量读取，不要写死）
curl -X POST https://hacket.top/__ih/payment/device/register \
  -H "x-ih-device-token: $IH_DEVICE_AGENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"site_id":"666ok","device_id":"phone-1","name":"Android"}'

# 领取任务（没有任务返回 204）
curl "https://hacket.top/__ih/payment/device/next?site_id=666ok&device_id=phone-1" \
  -H "x-ih-device-token: $IH_DEVICE_AGENT_TOKEN"

# 回报结果
curl -X POST https://hacket.top/__ih/payment/device/result \
  -H "x-ih-device-token: $IH_DEVICE_AGENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"site_id":"666ok","device_id":"phone-1","task_id":"...","status":"notification_seen","settlement":{"order_ref":"...","amount":"10.10"}}'
```

设备 Token 按站点读取 `device_token_env`，默认 `IH_DEVICE_AGENT_TOKEN`。所有站点共用一个值时，也可以用这个默认变量。

### 8. 安全边界

- 不读取、不保存支付密码。
- 不自动点击「确认付款」。
- 到账必须同时匹配订单号和金额；不匹配进入 `needs_review`。
- 同一个站点、同一个订单号只保留一条活跃任务，避免重复充值。
- Token、SecretKey 只放服务器环境变量，不进源码、文档、日志或提交记录。

---


## 三、VMQ 到账后自动给原站充值

这一节解决的是“手机上扫到的二维码必须是原站的，不能是 VMQ 自己的”这个问题。

### 1. 两阶段流程

```text
顾客打开 VMQ 收银台
  └─ 付第一笔钱给我们的 VMQ 账户
       └─ VMQ 发签名到账回调
            └─ 服务器核对签名、订单号、金额
                 └─ 用可控金额去原站创建充值订单
                      └─ 跟随原站 pay_url 到收银台
                           └─ 调收银台二维码接口拿真实二维码
                                └─ 生成 origin:<原站订单号> 支付任务
                                     └─ 下发给手机助手
                                          └─ 手机扫的是原站二维码
```

关键点：

- **VMQ 收银台二维码只给顾客付款，永远不下发手机。**
- 只有 VMQ 签名回调成功、带实付字段 `reallyPrice`、且金额匹配后，才创建原站订单。
- 实付金额会绑定到支付订单的 `paid_amount`，原站下单基数是 `paid_amount × 金额倍数`；没有实付字段的回调只进入 `needs_review`，不会去原站下单。
- 原站订单用 VMQ 的 `pay_id` 做幂等键，同一笔到账重复回调不会重复下单。
- 原站订单一旦创建成功就立即写入状态文件；后续二维码解析或派发失败，重试只复用这笔订单，不会重新下单。
- 历史 VMQ 到账不会在部署后自动补下单，避免突然批量花钱。

### 2. 后台怎么开

进入「站点 → 编辑站点 → 支付自动化 → VMQ 到账后再给原站充值」。

8888ok 只是示例，不是代码固定目标。每个站点都可以填自己的下单 URL、Token 变量名、请求体、字段路径和二维码接口；这些值都保存在站点配置里。

| 字段 | 含义 | 8888ok 示例（仅示例） |
|---|---|---|
| 开启原站充值 | 总开关 | 开 |
| 原站下单接口 URL | 创建充值订单的 API | `https://8888ok.cc/api/v1/payment/orders` |
| 原站访问 Token 环境变量 | 只填变量名，真实 Token 放服务器 | `IH_ORIGIN_8888_TOKEN` |
| 刷新 Token 环境变量 | 可选，401 时自动续期 | `IH_ORIGIN_8888_REFRESH_TOKEN` |
| 原站支付方式 | 原站下单接口用的 `payment_type`；留空自动尝试 | `simplehub_alipay` |
| 金额来源 | 跟随到账 / 固定金额 | 跟随 VMQ 到账金额 |
| 固定金额 | 只有固定金额模式才用 | 留空 |
| 金额倍数 | 到账金额乘以这个数 | `1` |
| 最低充值金额 | 低于这个数拒绝下单 | `1.00` |
| 下单请求体模板 | JSON，支持 `{{amount}}`、`{{pay_id}}`、`{{site_id}}` | 见下方 |
| 订单号字段路径 | 原站返回里的业务订单号 | `out_trade_no` |
| 订单 ID 字段路径 | 原站内部订单 ID | `order_id` |
| 支付页 URL 字段路径 | 收银台跳转地址 | `pay_url` |
| 二维码内容字段路径 | 原站直接返回二维码时用 | `qr_code` |
| 原站订单二维码图片路径 | 原站直接返回图片 URL 或 data URI 时用 | `qr_image_url` |
| 原站订单二维码 scheme 路径 | 原站直接返回 `alipays://` 时用 | `scheme` |
| 支付页二维码正则 | 从收银台 HTML 里提取二维码内容或图片 | 留空 |
| 实付金额字段路径 | 收银台加手续费后的金额 | `pay_amount` |
| 过期时间字段路径 | 订单过期时间 | `expires_at` |
| 二维码接口 URL | 原站只给收银台页面时，用它换二维码 | `https://api.zxspro.cn/api/order/qrcode` |
| 二维码接口订单 ID 正则 | 从收银台 URL 里取订单号 | `/pay/([^/?#]+)` |
| 刷新 URL | 可选，401 时用它刷新 Token | `https://8888ok.cc/api/v1/auth/refresh` |
| 请求超时（毫秒） | 1000–30000 | `20000` |
| 额外请求头（JSON） | 可选，按站点附加请求头 | `{}` |
| 二维码接口请求体模板 | 支持 `{{xpay_order_id}}` / `{{cashier_order_id}}` | `{ "order_id": "{{xpay_order_id}}" }` |
| 二维码内容路径 | 二维码接口返回里的二维码字段 | `data.qrcode` |
| 二维码 scheme 路径 | 二维码接口返回里的 scheme 字段 | `data.scheme` |
| 二维码图片路径 | 二维码接口返回里的图片字段 | `data.qrcode_data` |
| 原站恢复监控 | 上游恢复后自动新建原站订单 | 开 |
| 恢复检查间隔 | 起步间隔，失败后指数退避到最长 5 分钟 | `60000` |
| 最大恢复次数 | 1–200 次 | `20` |
| 恢复时间窗口 | 从第一次恢复尝试开始计时，超时停止 | `24` 小时 |
| 要求手机助手在线 | 手机离线时不创建很快过期的二维码 | 是 |
| 手机在线判定窗口 | 心跳在这个窗口内才算在线 | `120000` |

8888ok 的下单请求体：

```json
{
  "amount": "{{amount}}",
  "payment_type": "{{payment_type}}",
  "order_type": "balance",
  "is_mobile": false,
  "payment_source": "hosted_redirect",
  "return_url": "https://8888ok.cc/payment/result"
}
```

`{{payment_type}}` 会被「原站支付方式」的值替换；如果请求体里仍然写死 `"payment_type": "alipay"`，程序也会用选中的方式覆盖这个键，所以旧配置不用手工改请求体。

**原站支付方式会变。** 例如 8888ok 现在只支持 `balance`（余额）和 `simplehub_alipay`（支付宝简付），旧的 `alipay` 会直接返回 `503 method_not_configured`。后台「原站支付方式」建议填 `simplehub_alipay`；留空则表示自动，按「请求体里写的方式 → VMQ 到账渠道 → simplehub_alipay → alipay → balance」依次尝试。只有原站明确回复 `method_not_configured` 才会换下一个方式，真实拒绝（余额不足、订单参数错误等）不会盲目重试。成功使用的方式会记录在任务事件里，恢复重试时优先复用。

**相对支付地址。** 简付下单会返回 `pay_url: "/pay/WR.../embed"` 这种站内相对路径。程序会按原站下单接口的域名补成 `https://8888ok.cc/pay/WR.../embed` 再保存/打开手机，不再报 `Origin pay URL is not HTTP(S)`。同一响应里的 `qr_code` 是真正的 `https://qr.alipay.com/...`，优先直接推给手机。

二维码接口请求体默认是：

```json
{ "order_id": "{{xpay_order_id}}" }
```

这里的 `{{xpay_order_id}}` 是从 `pay_url` 跳转后的 `/pay/<收银台订单号>` 里提取的，不是原站响应里的 `order_id`。`{{cashier_order_id}}` 是同一个值的别名，方便不同站点命名。

### 3. 金额怎么控

- **按 VMQ 到账金额算（默认）**：以签名回调中的 `reallyPrice` 为基数，包含分单尾差。
- **按 VMQ 下单金额算**：以签名回调中的 `price` 为基数，不计分单尾差；缺少该金额就停止，不改用到账金额。它是传给 VMQ 的金额；如果旧规则传入的是原站的 `pay_amount`，它不一定等于顾客最初填写的金额。
- **金额倍数**：所选金额基数 × 倍率，结果保留到分，不截掉小数。例如 VMQ 下单 `2.00`、到账 `2.02`、倍率 `0.8`：按下单金额算向原站下单 `1.60`；按到账金额算是 `1.62`。响应键值脚本中的 `×1.2` 不是这里的倍率，也不是原站费率，不需要反算。
- **固定金额**：不管 VMQ 到账多少，永远用这个金额。
- **最低充值金额**：计算后的金额低于它就直接失败，不会去原站下单。8888ok 最低下单金额是 `1.00`，填 `0.01` 会被原站拒绝。

注意：原站收银台可能自己加手续费、取整或按通道加价。倍率 `1` 只表示**请求金额等于所选基数**，不代表原站最终收款金额。以「按 VMQ 到账金额算」为例：

```text
VMQ 实付：        1.02
倍率：            1
向原站请求：      1.02
原站返回 pay_amount：1.04
手机应支付：      1.04
```

多出来的 `0.02` 是原站/收银台自己加的，不是倍率算错。即使把倍率改成 `1` 或固定金额 `1.02`，原站仍可能返回 `1.04`。系统始终以原站返回的 `pay_amount` 为准，手机也必须按 `pay_amount` 付款；否则支付宝会提示金额不一致，原站也可能不认账。

### 3.1 实付金额如何绑定

VMQ 回调里有两个容易混淆的字段：

| 字段 | 含义 | 能不能作为原站下单金额 |
|---|---|---|
| `price` | 提交给 VMQ 的下单金额 | 是「按 VMQ 下单金额算」的基数 |
| `reallyPrice` | 顾客实际支付的金额 | 是「按 VMQ 到账金额算」的基数，也是核验到账所必需的字段 |

服务器现在会：

1. 从签名回调里读取 `reallyPrice`；
2. 在支付订单上写入 `paid_amount`、`paid_amount_source`，并保留 `requested_amount` 作为审计；
3. 结算后把 `paid_amount` 传给原站充值任务；
4. 原站下单时按后台所选基数乘倍率，或者用固定金额；
5. 如果回调没有 `reallyPrice`，订单标记为 `needs_review`，原站充值不会创建。

历史 `payment-state.json` 没有单独的 `paid_amount` 字段，但已结算订单的 `settlement.amount` 就是当时的回调实付金额。新逻辑不会回填或重放历史订单；历史任务仍按原来的 `amount` 兼容处理。后台的支付任务和原站充值任务会显示 `paid` / `requested`，方便核对实付与请求金额。

「支付订单」列表、详情和 CSV 单独列出 VMQ 下单、VMQ 实收、原站下单和原站应付。历史数据缺列时不猜金额；原站应付是收银台报价，是否到账另看原站回查状态。

### 4. 安全测试

后台有「测试原站充值」按钮：

1. 测试金额填 `1.00`。
2. 点按钮。
3. 服务器会在原站创建一笔**真实但未支付**的订单。
4. 服务器解析出原站真实二维码并下发给手机。
5. 手机支付宝会打开原站二维码，而不是 VMQ 二维码。

这一步不会自动扣钱；只有手机真的扫码付款，原站账户才会增加余额。

点「读取最近原站充值任务」可以看：

- 原站订单号 `origin_order_ref`
- 原站内部订单 ID `origin_order_id`
- 收银台订单号 `xpay_order_id`
- 二维码内容、实付金额、任务 ID
- 失败原因和每次尝试的事件

失败后点重试：如果原站订单已经创建，会复用原订单，只重新解析二维码或重新派发，不会重复下单。

### 4.1 上游恢复监控

原站上游支付通道有时会临时返回“商户余额不足”或“通道维护”。这时不要反复手动重试，也不要支付旧二维码。打开「原站恢复监控」后，服务器会按间隔检查失败任务，等上游恢复后自动创建**新的原站订单**并派发手机。

安全规则：

- **只自动恢复新任务。** 部署前已经存在的历史任务没有 `auto_recovery: true` 标记，不会被自动重新下单。
- **测试任务永远不自动重试。** `TEST-ORIGIN-...` 和 `auto_recovery: false` 的任务只允许人工处理。
- **手机离线时先等待。** 默认要求手机助手在 120 秒内有心跳；否则状态显示 `waiting_device`，不会创建很快就会过期的二维码。
- **已经打开过二维码的任务默认不自动重下。** 手机任务状态为 `opened`、`user_confirmed` 或 `notification_seen` 时，监控会先跳过，避免同一笔钱付两次。只有回查原站确认旧订单已经 `EXPIRED` / `CLOSED` / `CANCELLED`（旧二维码已经绝对不可能再付款）时，才允许自动新建一笔并重新推送；同一个任务最多自动重下 3 次，之后留给人工处理，避免无限刷单。
- **有次数和时间上限。** 默认最多 20 次、最长 24 小时；失败后指数退避，最长 5 分钟检查一次。
- **手机报失败时先复用同一张单。** 如果原站订单还没过期、也还没付款，只是手机打不开/扫不出二维码，系统会在「手机失败后快速重推」配置的等待时间（默认 5 秒）后用**同一张原站订单**重新截图、重新派发手机，不会新建订单浪费商户余额。最多连续快速重推 5 次，之后回到正常退避。
- **重推前先回查原站。** 复用同一张单之前会先问原站订单状态；原站已经 `COMPLETED` / `PAID` 时只记录 `recovery_skipped_paid` 并结束，**绝不会**再派一次任务。

后台「最近原站充值任务」会显示 `recovery_status`、已尝试次数和下次检查时间。旁边的「立即检查恢复」只立即跑一轮检查，仍然遵守开关、次数、时间窗口和手机在线规则。

### 4.2 二维码从哪里来

服务器按下面的顺序找二维码，适配不同站点：

1. 原站订单响应里直接有二维码内容（`qr_code` / `scheme`）。
2. 原站订单响应里直接有图片 URL、相对图片路径、`data:image/...` 或裸 base64。
3. 跟随 `pay_url` 后，页面最终跳转地址本身就是 `qr.alipay.com` 之类的二维码地址。
4. 收银台 HTML 用「支付页二维码正则」提取。
5. 配置了二维码接口时，从接口返回的 `data.qrcode`、`data.scheme` 或 `data.qrcode_data` 提取。

相对图片路径会按 `pay_url` 补成绝对地址；裸 base64 会自动补 `data:image/png;base64,`。如果订单响应里没有收银台订单号，但 `pay_url` 本身就是二维码地址，也会直接使用，不再报错。

#### 4.2.1 自动截图时校验「图片里真的有二维码」

支付宝官方收银台的二维码是**异步画出来的**：页面先出现，二维码通常要再过一两秒才渲染。如果手机在这之前截图，图片里只有加载页，手机端 ZXing 解不出码，就会回报：

```
no qr_content, qr_image_url or pay_url
```

以前这会直接算一次失败，然后等原站订单过期、重新下单，既慢又浪费商户余额。现在站点「原站充值」多了四个选项：

| 选项 | 默认 | 作用 |
| --- | --- | --- |
| 校验截图里真的有二维码 | 关（建议开） | 服务器用 `pngjs` + `jsqr` 解码每张截图，只有真的解出二维码才派发给手机 |
| 截图尝试次数 | `4` | 最多截几次（1–10）；只有开启校验时才会重截 |
| 两次截图间隔（毫秒） | `4000` | 两次截图之间等待多久（1000–30000），要能放进原站订单约 1 分钟的有效期 |
| 手机失败后快速重推（毫秒） | `5000` | 手机报失败、但原站订单还活着且未付款时，等这么久用同一张单重新派发 |

开启校验后的行为：

1. 服务器截图 → 解码图片。解不出码就记录 `auto_screenshot_no_qr` 事件，等一会儿再截，直到解出码或用完次数。
2. 解出的二维码必须属于这笔原站订单：官方支付宝收银台的二维码里带 `out_trade_no`，服务器会拿它和 `pay_url` 里的 `biz_content` 对比；对不上（例如截到了收款账号自己的码）一律拒收。
3. 校验通过后，解码出的文本会放进手机任务（手机可以直接拉起支付宝），同时保留收银台 `pay_url` 作为兜底。
4. 所有尝试都没解出二维码：任务标记为可恢复的 `ORIGIN_SCREENSHOT_NO_QR` 失败，**不会**把一张空图派给手机，也不会静默停在「待付款码截图」。

如果服务器上 `pngjs` / `jsqr` 没装好，开启校验会记录 `auto_screenshot_qr_decoder_missing` 并退回旧行为（截到什么派什么），不会让所有订单永久失败。部署时 `npm ci` 会按 `package-lock.json` 安装这两个依赖。

> 手机端仍然保留自己的解码能力：任务里同时带 `qr_image_url`（截图）、解码出的 `qr_content` 和 `pay_url`，任意一个可用就能拉起支付宝。

### 4.3 原站订单状态回查（原站不会主动通知我们）

VMQ 到账后，我们是**主动去原站下单**的。原站支付成功后只会回调它自己的 `notify_url`（例如 `api.8888ok.cc`），**不会通知我们的服务器**。所以只看本地状态会出现误判：手机已经付成功，本地任务却因为没收到通知而显示 `expired`。

现在服务器会回查原站订单：

- 每次「原站恢复监控」定时任务会顺带回查最近几笔有原站订单号的任务；
- 后台「订单」页点「刷新」时也会回查（`GET /api/payments/recharge?refresh=1`）；
- 也可以对单笔手动回查：`POST /api/payments/recharge/<任务ID>/verify`。

回查结果会写进任务里：

| 字段 | 含义 |
| --- | --- |
| `origin_status` | 原站订单状态：`COMPLETED` / `EXPIRED` / `PENDING` 等 |
| `origin_paid_at` | 原站记录的支付时间 |
| `origin_paid_amount` | 原站订单的实际金额 |

原站返回 `COMPLETED` 时，本地支付任务会被同步改成 `settled`（来源记为 `origin_verify`，证据里保留原站订单号和状态），不会再错误地停在 `expired`。

注意：`EXPIRED` 说明这笔原站订单确实没付成功，需要人工判断是否重试；已经给手机派发过二维码的任务不会被自动重新下单，避免同一笔钱付两次。

### 4.3.1 订单页两个按钮：回查、恢复推送到手机

**回查（Check origin status）**：我们这边不知道原站订单有没有真的付款成功，原站也不会主动通知我们。回查就是**拿原站订单号，去原站重新问一次「这笔订单现在是什么状态、实付多少」**，然后把结果写回我们的记录（`origin_status`、`origin_paid_amount`）。它只读、不改钱，用来对账，不会触发付款。

**恢复推送到手机（Resume to phone）**：用于一种卡住的情况——VMQ 已经收款、原站订单也建好了，但订单停在「待付款码截图」，手机上没动静。常见原因是下单那一刻「自动截图」开关是关的，官方支付宝只返回一个支付链接、没有现成二维码，于是任务就卡在这里等人工上传截图。点这个按钮会重新把订单走一遍自动流程：

- 原站订单**已过期**（支付宝链接有时效，约 1 分钟）或已终态：重新下一张原站订单，再截图推手机，**不会**用过期单重复付款。
- 原站订单**还有效、且从未派发过手机任务**：直接复用这张单，截图推手机，**不会**新建第二张单。
- 订单**已经派发过手机任务**（手机上已经在扫码/确认）：拒绝，避免同一张单被付两次。

一个真实例子：用户付了 2.02，原站按倍率 0.8 下单 1.62、实际应付 1.64，订单 06:39:13 建好却在「待付款码截图」停住，0 秒后原站订单就过期了（`EXPIRED`）。这时点「恢复推送到手机」，系统会看到过期单、重建一张新单、自动截图并推到手机。

要让这个流程**自动**发生、不用每次手点，必须在「编辑站点 → 支付 → 原站充值」把**自动截图**打开（`auto_screenshot`）。手机通过 adb 通道连到服务器时，服务器侧的截图服务会自动用 adb 打开支付页并截屏，无需人工上传。

**手机离线保护（重要）：** 原站订单通常只有约 **1 分钟**有效期，而手机必须先在线把任务取走、打开付款页、截图、再被 App 拉起支付宝。如果下单那一刻手机助手**离线**（网络断了、frp 隧道掉了），订单会在手机拿到它之前就过期，表现为「截图上能看到站点付款页，但支付宝没被拉起 / 提示二维码已过期」。为此：

- 服务端在创建原站订单**之前**先检查目标手机是否在线（最近有心跳）。离线时**暂不建单**，任务标记为“等待手机”，等手机恢复在线后自动继续，避免白建一张会过期的单。
- 如果某张单在手机离线期间已经过期、且原站确认**未付款**，订单页会出现 **「重做(Redrive)」** 按钮：它会先向原站核实「确实没付款」，再作废旧单、重新下一张新单并推给手机；**已付款的单绝不会重做**（防止重复扣商户余额）。

### 4.4 我们自己的订单页在哪

后台登录后顶部导航的「订单 / Orders」就是统一订单页，一笔充值一行：

- 下单时间、金额来源（VMQ 实付 / 手工）
- VMQ 实收金额、原站金额
- 原站订单号、**原站状态**（回查得到的真实状态）
- 本地任务状态、渠道（支付宝 / 微信）

> VMQ 的 `type` 约定是 **1 = 微信、2 = 支付宝**，后台和原站下单都按这个映射。早期版本写反过，历史订单的渠道已在部署时按回调里的原始 `type` 修正。

页面上的操作都走后台 API，先按站点筛选，再在当前结果上生效：

- **搜索**：订单号、原站订单号、金额、渠道、错误信息都能匹配。
- **筛选**：本地状态（queued / completed / failed / awaiting_dispatch）、原站状态（COMPLETED / PENDING / EXPIRED）、条数（50 / 100 / 200）。
- **汇总**：实时显示当前筛选下的笔数、实收合计、完成 / 失败 / 其他数量。
- **提示列**：直接显示原站返回的错误，例如「商户余额不足，请联系商户进行充值」；鼠标悬停看全文。出现余额不足时顶部还会弹出汇总警告，勾选「只看有错误」可以快速筛出问题订单。
- **回查**：单笔「回查」，或顶部「回查原站状态」批量回查；批量一次最多 10 笔，只回查还没完成的订单。
- **重试**：失败 / 待派发的订单可以单笔重试，或「批量重试失败」一次最多 10 笔。已有原站订单会复用，只有从未生成二维码或手机任务时才允许新建，避免重复付款。
- **详情**：查看这笔充值的完整事件时间线，以及原始 JSON 记录，可一键复制。
- **复制**：单行「复制」把订单号、原站订单号、金额、状态拼成一行，方便发给客服或排查。
- **导出 CSV**：导出当前筛选结果。
- **自动刷新（30 秒）**：默认关闭；勾选后只刷新列表，不会触发原站回查，避免浪费资源。

VMQ 自己的 `/vmq/orders` 只是收款流水，看不到我们给原站充值的结果；两边的对应关系用 `pay_id` / `origin_order_ref` 对照。

### 5. 服务器 Token 怎么配

后台只保存变量名。真实 Token 写到服务器：

```bash
install -d -m 700 /etc/iframe-host/secrets
umask 077
cat > /etc/iframe-host/secrets/origin-8888.env <<'EOF'
IH_ORIGIN_8888_TOKEN=你的原站访问Token
IH_ORIGIN_8888_REFRESH_TOKEN=你的原站刷新Token
EOF
chown root:root /etc/iframe-host/secrets/origin-8888.env
chmod 600 /etc/iframe-host/secrets/origin-8888.env
```

让 systemd 加载：

```ini
# /etc/systemd/system/iframe-host.service.d/50-origin-recharge.conf
[Service]
EnvironmentFile=-/etc/iframe-host/secrets/origin-8888.env
```

```bash
systemctl daemon-reload
systemctl restart iframe-host
```

不要把 Token 写进源码、文档、后台页面、日志或 Git 提交。

### 6. 状态文件与接口

- 状态文件：`/etc/iframe-host/origin-recharge-state.json`（可用 `ORIGIN_RECHARGE_STATE_FILE` 改）。
- 文件权限：`600`；里面会缓存原站 access/refresh token，不能公开。
- 后台接口：
  - `GET /<admin>/api/payments/recharge?site_id=<id>`
  - `GET /<admin>/api/payments/recharge/status?site_id=<id>`
  - `POST /<admin>/api/payments/recharge/test`
  - `POST /<admin>/api/payments/recharge/:id/retry`
  - `POST /<admin>/api/payments/recharge/recover`（可带 `site_id`、`limit`）

### 7. 常见问题

**Q：为什么手机扫到的还是 VMQ 二维码？**
确认站点支付配置里「开启原站充值」已打开，且 VMQ 回调确实带了签名并匹配金额。旧的 `vmq_checkout` 任务状态是 `awaiting_payment`，不会派发；只有到账回调把它改成 `settled` 后才会触发原站下单。

**Q：任务显示完成，但原站没余额？**
“完成”只代表原站二维码已经创建并交给手机。必须等手机真的付了这笔二维码，原站才会入账。去原站核对余额。

**Q：提示 amount out of range？**
原站有最低金额。8888ok 最低 `1.00`，把「最低充值金额」设成 `1.00` 或更高。

**Q：401 / Token 过期？**
配置 `refresh_token_env`，服务器会在 401 时自动刷新并写回状态文件。刷新也失败时，重新从原站登录获取 Token 并更新环境变量文件。

**Q：二维码接口失败，重试会不会重复下单？**
不会。原站订单创建成功后已经落盘，重试复用原订单，只重新解析二维码或重新派发。

**Q：后台提示“Origin pay page rejected the order: 商户余额不足”？**
这不是 VMQ 到账失败，也不是手机助手没连上，而是原站使用的上游收银台拒绝了原站充值订单。先让原站或上游支付通道恢复；恢复后在站点后台「最近原站充值任务」里找到失败任务。

- 「重试这个任务」：复用已经创建的原站订单，不会重复下单。适合订单还没过期、只是临时解析失败的情况。
- 「用新原站订单重试」：旧订单已经过期时使用。只有从未生成二维码、也从未派发手机任务时才会允许；如果已经有二维码或手机任务，系统会拒绝，避免重复下单。
- 「立即检查恢复」：手动跑一轮恢复监控。它不会绕过“只恢复新任务”“已打开二维码不重下”“手机离线等待”等限制。

---

## 四、可移植性与部署到别的服务器

### 1. 框架层是通用的

- 多站点、域名路由、后台配置、支付任务、原站充值、手机助手都不绑定 8888ok。
- 每个站点有自己的 `target_url`、`proxy_hosts`、支付适配器、字段映射、原站下单 URL、Token 环境变量、请求体和二维码接口。
- 后台选项都是活的：开关、金额模式、字段路径、二维码接口、超时、额外请求头、二维码接口请求体都可以按站点修改。

### 2. 支付协议层不是万能适配

- 8888ok 的 `/api/v1/payment/orders`、XPAY 收银台、`/api/order/qrcode` 只是当前配置示例。
- 换站点要填对应 URL、字段路径、请求体和二维码接口；协议差异大时需要新增 adapter 或调整字段映射，不是所有站点零代码兼容。
- 如果原站返回的二维码字段、收银台 URL 规则不同，优先用后台的字段路径和正则改，不要改源码。

### 3. 换服务器清单

- Node 20+，执行 `npm ci`。
- 自己的 `config.json`（可从 `config.example.json` 复制），不要直接复用别人的生产配置。
- 自己的 systemd、Nginx、证书和域名解析。
- 自己的环境变量密钥：原站 Token、VMQ 通信密钥、设备 token、PushPlus token。
- 手机 APK 重新配对到新服务器（服务器地址、设备 token、HTTP/HTTPS 要一致）。
- 可选迁移状态文件：`payment-state.json`、`callback-state.json`、`origin-recharge-state.json`。

### 4. 当前边界

- 当前不支持自动支付原站二维码。手机助手只负责打开原站二维码/支付页，最终付款仍需要用户确认。
- 原站充值依赖原站自己的下单 API；没有 API 的站点需要额外的浏览器/手机自动化，当前代码没有做。
- 不同站点的支付协议差异较大时，需要新增 adapter；后台配置能覆盖字段映射和请求格式，但不能凭空适配不存在的接口。

## 五、生产部署清单

1. 上传新增文件：

```text
site-monitor.js
payment-service.js
payment-routes.js
payment-adapters/generic.js
payment-adapters/xp-pay.js
payment-adapters/vmq.js
payment-adapters/index.js
origin-recharge-service.js
public/payment-capture.js
docs/SITE_MONITOR_AND_PAYMENTS.md
```

2. 创建目录：

```bash
mkdir -p /opt/iframe-host/payment-adapters /opt/iframe-host/public /opt/iframe-host/docs
```

3. 配置环境变量（不要打印明文）：

```text
IH_PUSHPLUS_TOKEN=...
IH_DEVICE_AGENT_TOKEN=...
IH_ORIGIN_8888_TOKEN=...
IH_ORIGIN_8888_REFRESH_TOKEN=...
```

4. 确认状态文件目录可写：

```text
/etc/iframe-host/site-monitor-state.json
/etc/iframe-host/payment-state.json
/etc/iframe-host/origin-recharge-state.json
```

5. 重启并验证：

```bash
systemctl restart iframe-host
systemctl is-active iframe-host
curl -s http://127.0.0.1:3030/__ih/payment/capture.js | head
```

6. 在后台保存站点后，确认 `/666/purchase` 的 HTML 里出现：

```html
<script defer src="/__ih/payment/capture.js" ...></script>
```

---

## 六、常见问题

**Q：监控一直不发消息？**
先看状态里的 `last.ok` 和 `last.error`；再看 `token_configured` 是否为 `true`。首次只建基线，不推送。

**Q：支付捕获没有生成任务？**
确认站点「支付功能开关」和「浏览器响应捕获」都已打开，且捕获 URL 规则匹配的是不带代理前缀的路径。

**Q：金额对不上怎么办？**
系统会把任务标成 `needs_review`，不会自动完成。核对原站订单金额和实际到账金额后人工处理。

**Q：手机助手能自动付款吗？**
不能。它只能打开二维码、调起支付应用、读取到账通知和回报结果。最终付款确认必须由用户完成。

## 七、请求 / 响应键值规则（联动式编辑）

> 后台路径：站点配置 →「Request / response value scripts（请求 / 响应键值脚本）」。

这套规则用来在上游请求转发前、或上游响应返回后，修改一个“值”。典型用途：改支付弹窗 URL、改金额/费率、给请求注入 token、删掉某个支付方式、改写响应头等。

### 1. 逻辑顺序

1. 先选**取值方向**：
   - **请求（Request）**：请求发到原站之前执行。脚本里 `response` 为 `null`。
   - **响应（Response）**：原站返回后、发给浏览器之前执行。
2. 再选**取值位置**，选项随方向变化：
   - 两种方向都有：`JSON 正文键`、`响应头 / 请求头`、`表单字段`、`文本捕获（正则）`。
   - 只有请求方向有：`URL 查询参数`。
3. 选中位置后，下方**只显示这个位置需要的字段**（另一套字段不出现）。每个字段下面都有当场说明，例如：
   - JSON 路径：`data.balance`、`data.pay_url`、`data.items[*].pay_amount`（`[*]` 或 `[]` 表示对数组每个元素执行）。
   - 请求头：`authorization`、`x-token`；返回 `null` 删除该头。
   - 查询参数：`lang`；返回 `null` 删除，`undefined` 保持不变。
   - 文本捕获：写捕获正则，如 `[?&]token=([^&]+)`，有捕获组 1 时只替换组 1。

### 2. 场景模板（下拉框）

卡片里有个「场景模板」下拉，选中会自动填充下面字段，作为一个**通用起点**（不是写死某个站点）：

| 模板 | 作用 |
| --- | --- |
| 通用 JSON 字段 | 响应 JSON 某字段改写 |
| JSON 数组白名单 / 清理 | 对 JSON 数组做过滤 |
| 请求头注入 | 给上游请求加 / 改请求头 |
| URL 查询参数改写 | 改请求 URL 参数 |
| 文本正则替换 | 对响应体文本做正则替换 |
| 表单字段改写 | 改 x-www-form-urlencoded 表单字段 |

模板只是把「方向 + 位置 + 示例键 + 示例脚本」填好，你仍要按自己站点改 URL 规则、键名和代码。这样不同站点（不一定叫“简付/简付金额”）都能用同一套 UI。

### 3. JavaScript 约定

- 可用变量：`value`（当前值）、`key`、`request`（method/url/path/query/headers/cookies/body）、`response`（响应方向时有）、`site`、`console`。
- `return` 替换值；`return undefined` 保持不变；`return null`：删除头 / 表单 / 查询参数，JSON 写 `null`，文本清空。
- 请求方向只改请求，`response` 恒为 `null`；只读上下文而不 return 不会产生效果。
- 脚本运行在隔离沙箱里，默认超时 50–5000ms，无网络、无原站 DOM。

### 4. 保存与生效

- 规则卡片改动后必须点顶部「保存站点」才写入配置。
- 站点级「Value scripts master switch」关闭时，所有规则保留但不执行。

## 八、AI 辅助分析（可选）

> 后台路径：全局设置 →「AI assistant（AI 辅助）」；站点配置 → 键值规则区「AI analyze this site」。

AI 是**可选、手动**的支付适配助手。换站点或支付方式时，它可以判断变化发生在支付方式列表、下单接口、收银台跳转还是二维码响应。例如，原来返回 `pay_url`，换网关后只返回二维码图片字段，AI 应指出新字段并给映射建议，而不是继续套用旧规则。样本不够时先说明还要抓哪一步。AI 不算金额、不下单、不付款，也不参与到账验签。

### 1. 全局配置

> 需要 Node 18+（生产 Node 20+）。`ai-service.js` 使用内置 `fetch` 与 `AbortController`，不新增任何 npm 依赖。


在「全局设置 → AI 辅助」里填：

- 启用 AI 分析：`开启 / 关闭`（关闭时不发任何请求）。
- API 地址：默认 `https://api.1314mc.net/v1`（任何 OpenAI 兼容地址都可以）。
- 模型：默认 `gpt-5.5`。
- 协议：`Chat Completions`（默认）或 `Responses`。程序会按协议补 `/chat/completions` 或 `/responses`。
- 超时、最大输出 token。
- API Key：可页面填写，也可用环境变量（推荐）。
- Key 环境变量名：默认 `IH_AI_API_KEY`，环境变量优先于页面保存的 Key。

安全约定：

- 页面保存的 Key 只存服务器，**接口永远不会把已保存的 Key 明文回传浏览器**（只回 `has_api_key` / 来源）。
- 页面留空 = 保留旧 Key；要清除需勾选「下次保存时清除 API Key」。
- 配置文件会被 `chmod 600`；生产环境更推荐把 Key 放环境变量，不落盘。

### 2. 分析流程

1. 站点先保存；打开 Audit probe，保存后访问站点、走一遍出问题的支付流程。
2. 进站点配置，点「AI analyze this site」。
3. 服务端取最近若干条审计记录，先脱敏再发给已配置的 AI 服务；现有规则只附匹配条件和字段，不发送脚本源码。建议使用测试样本，避免把敏感交易数据记入审计。
4. AI 返回：结论、观察、风险提示、建议规则（最多 6 条）。
5. 「套用到编辑器」只添加默认关闭的规则草稿，**不保存、不启用**。
6. 在测试样本核对字段和跳转后，再手动启用并保存站点。

### 3. 为什么这样设计

- 支付形态每个站点都不同（简付、官方支付宝、二维码、别的网关…），规则模板做成通用的，不写死字段名。
- AI 只“给方案”，人保留最终决定权；避免模型幻觉直接改线上规则。
- 没有审计样本时 AI 会明确提示“先补审计样本”，不会凭空编接口。
