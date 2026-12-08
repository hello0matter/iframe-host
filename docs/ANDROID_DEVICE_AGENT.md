# 手机支付助手（IH Device Agent）

这个 Android 应用负责一件事：**从 hacket.top 后台领取支付任务，在手机上打开支付宝付款页，并把结果回传**。

默认只打开付款页，最后的确认动作由用户完成。可选的“自动确认”默认关闭，打开后会在任务金额出现在页面上时自动填入金额并点支付按钮；遇到指纹、人脸或风控验证时立即停止。自动确认只在任务打开后的 120 秒内生效。可选的「自动输入支付密码」默认关闭，只在站点后台配置了密码和坐标、且当前是**纯密码页**时才会自动填密码并点 OK（见第 8.2 节）；它不保存密码到手机，密码随任务下发、用完即弃。

## 1. 为什么不直接用 AndroidAutoHelper

memeyu259-gif/AndroidAutoHelper 的能力是：

- 一键清理后台
- 自动点权限弹窗
- 打开微信付款码
- 打开支付宝扫一扫

它没有：

- 服务器任务轮询
- 二维码图片下载与解码
- 金额读取
- 付款页确认
- 到账/结果回传

所以它只能当“打开支付宝”的参考实现，不能作为支付任务执行端。

目前更合适的基础是 vmq-suite/apps/vmq-android（通知监听、保活、上报都已有），以及本仓库新增的 android/ih-device-agent（任务轮询 + 打开付款页 + 回传）。

## 2. 工作流程

### 2.1 正常链路：VMQ 到账后再扫原站二维码

    顾客在 VMQ 收银台付款（VMQ 自己的二维码，只给顾客）
      -> VMQ 发签名到账回调
      -> iframe-host 核对签名/订单号/金额
      -> 用可控金额去原站创建充值订单
      -> 跟随 pay_url 到原站收银台
      -> 调二维码接口拿原站真实二维码
      -> 生成 origin:<原站订单号> 的 payment intent
      -> 按站点 auto_dispatch 生成 qr_open_device task
      -> 手机助手每 5 秒请求 /__ih/payment/device/next
      -> 拿到原站 qr_content / qr_image_url / pay_url
      -> 打开支付宝付款页
      -> 回传 status=opened
      -> 用户确认付款
      -> 原站账户余额增加

**VMQ 收银台自己的二维码永远不会下发给手机。** 手机收到的二维码必须是原站订单解析出来的。

### 2.2 其他链路：浏览器捕获原站下单

    原站页面创建充值订单
      -> capture.js 读取下单 JSON
      -> iframe-host 生成 payment intent
      -> 后台选择 qr_open_device 或自动派发
      -> 手机助手领取任务并打开二维码

## 3. 安装

APK 构建产物：

    android/ih-device-agent/app/build/outputs/apk/debug/app-debug.apk

自己重新构建（PowerShell）：

    $env:JAVA_HOME='C:\Program Files\Java\jdk-17.0.5'
    $env:ANDROID_HOME='C:\Users\Administrator\AppData\Local\Android\Sdk'
    cd android/ih-device-agent
    .\gradlew.bat assembleDebug

安装到手机后需要授予：

- 通知权限（前台服务提示）
- 电池优化白名单（保活）
- 无障碍服务（只有勾选“自动确认”时才需要）

有 Root 的手机可以直接用 adb 安装，并在应用里点 **Root 一键授权**：

    adb install -r app/build/outputs/apk/debug/app-debug.apk

## 4. 配对

1. 后台进入某个站点，展开 **Payment automation**。
2. 打开支付开关，把 **Default execution** 设为 **Open QR on a phone agent**。
3. 填写 **Phone agent device ID**，例如 phone-1。
4. 保存站点。
5. 点 **Generate pairing string**，复制生成的 ihagent://pair?... 配对串。
6. 在手机助手里粘贴配对串，点 **解析并填充**，再点 **启动**。

配对串里包含设备令牌，等同于设备密码，不要发到公开群聊或提交到仓库。

### 4.1 ADB 隧道地址（可选，推荐）

站点开启「支付宝收银台自动截图」后，服务器不再需要无头浏览器：它用 adb 直接驱动手机截图。

- 手机 APK 里填 **「ADB 隧道地址」**，格式只有 `ip:端口`，例如 `39.108.179.250:6005`。这是手机 frp 客户端把本机 adbd 5555 转发出去的 TCP 地址。
- 地址保存在手机本地，启动/注册时作为 `adb_serial` 上报；后台「手机助手状态」显示「ADB 隧道：...」。
- 服务器收到自动截图任务时会对这个地址执行 `adb connect`，打开 URL、`screencap`、`adb pull`，再把图片推给手机任务。**不需要 `adb forward`**，手机上也**不跑 HTTP 服务**。
- frp 客户端换服务器/换端口时，只改手机里这一个地址，服务器无需改配置。
- APK 启动注册时会自动把服务器 adb 公钥写入手机 `/data/misc/adb/adb_keys`（需要 Root），所以不用人工点「允许 USB 调试」。
- 配对串可选参数：`adb=39.108.179.250%3A6005`。

如果站点仍使用旧的外部浏览器渲染服务，可以继续填站点「截图渲染服务地址」；但只要手机上报了 ADB 隧道地址，服务器会优先走本地 adb 截图。

留空则完全使用站点级配置，行为与之前一致。

如果没有配置服务器令牌，生成配对串会提示 PAYMENT_DEVICE_TOKEN_NOT_CONFIGURED。在服务器上创建：

    install -d -m 700 /etc/iframe-host/secrets
    umask 077
    openssl rand -hex 32

把输出拼成一行 IH_DEVICE_AGENT_TOKEN=随机串，写入：

    /etc/iframe-host/secrets/device-agent.env

再让 systemd 加载：

    # /etc/systemd/system/iframe-host.service.d/45-device-agent.conf
    [Service]
    EnvironmentFile=/etc/iframe-host/secrets/device-agent.env

    systemctl daemon-reload
    systemctl restart iframe-host

## 5. 测试

### 5.1 测试手机能不能收任务

后台支付自动化区域有 **Test dispatch**：

1. 在 **Test QR content or pay URL** 里填一个支付宝二维码链接，例如 https://qr.alipay.com/...。
2. 点 **Send test to phone**。
3. 手机会收到一个 0.01 的测试任务并打开支付宝。
4. 后台的 **Load recent intents** 可以看到任务状态。

### 5.2 用自测收款页验证“填金额 + 点支付”

服务器自带一个不会真扣钱的自测收款页：

    https://hacket.top/__ih/payment/device/selftest

在后台 **Test QR content or pay URL** 里填这个地址，点 **Send test to phone**：

1. 手机打开自测页，金额框是空的，Pay 按钮是灰的。
2. 助手自动填入 `0.01`，Pay 变蓝。
3. 助手自动点 Pay，页面显示绿色的 `PAID 0.01`。
4. 后台 **Load recent intents** 里这条任务会出现 `device_task_result`，内容是 opened 和 user_confirmed。

这个页面只用来验证手机端的“填金额 + 点按钮”链路，不连接任何支付渠道。

### 5.3 测试原站充值二维码

展开 **VMQ 到账后再给原站充值**，测试金额填 `1.00`，点 **Test original-site recharge**：

1. 服务器在原站创建一笔真实但未支付的订单。
2. 服务器解析出原站收银台二维码。
3. 手机收到任务并打开原站二维码。
4. 点 **Load recent recharge jobs** 看原站订单号、收银台订单号、二维码和失败原因。

这一步不会自动扣钱；只有手机真的扫码付款，原站余额才会增加。

失败后重试会复用已经创建的原站订单，不会重复下单。

## 6. 任务字段

服务端下发的 task payload：

| 字段 | 含义 |
|---|---|
| qr_content | 二维码里的原始内容，通常是原站二维码 https://qr.alipay.com/... |
| qr_image_url | 二维码图片地址；没有 qr_content 时应用会下载并解码。也支持 `data:image/png;base64,...` |
| pay_url | 支付页链接；没有二维码时直接打开 |
| amount | 订单金额。打开收银台后会自动填入金额框，并作为“能不能点支付”的校验值 |
| order_ref | 原站订单号 |
| expires_at | 过期时间 |

打开优先级：qr_content > qr_image_url 解码结果 > pay_url。

## 7. 自动确认的边界

自动确认做两件事：**填金额**、**点支付按钮**。

填金额：

- 只认页面上真正的金额输入框；浏览器地址栏、搜索框这类输入框会被排除
- 有输入框时，先清空再输入任务金额，然后只认输入框里的值做校验
- 没有输入框（例如支付宝自己的付款页）时，改为在整页文字里找任务金额
- 页面金额和任务金额对不上时，不会点支付

点支付：

- 只在任务打开后 120 秒内尝试
- 匹配“立即付款 / 确认付款 / 确认支付 / 立即支付 / 去支付 / 确认转账 / 立即充值 / Pay / Instant Pay / Pay now / Confirm payment”
- 支付宝英文界面会先弹 “Continue to pay”（继续支付），这一步会自动点掉，再回到付款页
- 点完 “Continue to pay” 后，支付宝可能再弹一个 **“Cancel this payment? / Only one step away from completing the payment.”** 的二次确认框。这不是付款失败，也不是点错了，而是支付宝在问“你确定不取消这笔吗？”
- 助手会点这个框里的 **“Continue to pay”**（继续付款），绝不会点 **Cancel**；最多连续穿过 3 轮对话框，回到带金额的付款页后再点 “Instant Pay / 立即付款”
- 如果 3 轮后仍停在对话框，助手会停下来等下一次轮询（状态 `RESUME_PENDING`），不会瞎点
- 无障碍点击 “Pay / 付款 / 支付” 这类提交订单的按钮后，助手不会马上收工，而是继续盯着页面，专门等上面那个取消确认框出现
- 同一个按钮 3 秒内不重复点
- 默认关闭，需要在手机上勾选“自动点击”

它不会做的事：

- 不输入短信验证码（中英文界面都会识别，识别到就停）
- 不点指纹、面容、人脸
- 不绕过风控、安全验证页面
- 遇到纯密码页时，只有在站点后台配置了「自动输入支付密码」才会自动填密码并点 OK；否则立刻停止并回传 `failed: AUTH_REQUIRED`。遇到指纹/人脸/短信/风控页一律回传 `AUTH_REQUIRED` 交回人工。

所以“自动支付”默认指的是自动填金额并点确认按钮；如果显式配置了支付密码，企业账户的纯密码页也能自动完成付款（见 8.2）。

## 8. Root 模式（可选，默认关闭）

Root 模式是给“手机已经 Root、用户明确想省掉手动授权和点击”的场景准备的。它默认关闭，只有同时满足下面两个条件才会自动填金额、点付款按钮：

1. 勾选 **Root 模式**
2. 勾选 **自动点击“立即付款/确认支付”**

只勾 Root 模式不会自动付款。

两条通道的分工：

- **Root 模式**：用 `uiautomator dump` 读页面结构，再用 `input text` 填金额、`input tap` 点按钮。适合浏览器里的第三方收银台。
- **非 Root 模式**：用无障碍服务的 `ACTION_SET_TEXT` 填金额、`ACTION_CLICK` 点按钮。能力弱一些，但不需要 Root。

两条通道不会同时填金额，避免把 `0.01` 写成 `0.010.01`。

### 8.2 支付密码自动输入（可选，默认关闭）

企业/商户支付宝账户不支持免密快捷支付，打开付款页后一定停在“请输入支付密码”界面。这个界面是 `FLAG_SECURE` 安全页，`adb screencap` 截图全黑，密码输入框也不在无障碍树里（支付宝自绘安全控件），所以只能**按坐标点输入框 + 输入密码 + 点 OK**。

启用条件（缺一不可）：

1. 站点后台「原站充值」里填了支付密码（输入框填值，或配了环境变量 `IH_PAY_PASSWORD`），**并且**填全了密码框矩形（左上 X/Y、右下 X/Y 四个角）和 OK 坐标。
2. 当前页面是**纯密码页**（含“支付密码/password”或存在 password 输入框），不含指纹/人脸/短信/风控关键词。

满足时手机端流程：点密码框矩形中心 → 清除残留 → 输入密码 → 点 OK 坐标 → 轮询确认密码框消失即算成功（回传 `user_confirmed`）。密码框四个角任一为空则完全不启用，不会误点。

坐标是屏幕宽/高的比例（0–1），随分辨率自动缩放；密码框用一个矩形（左上角 + 右下角）框住，点它的中心。`business`（企业）和普通账户布局不同，每个站点各配各的。密码只在本机内存中用于填框+点 OK，不回传服务器、不写日志；优先用环境变量而非页面输入。

安全边界：纯密码页之外（指纹/面容/短信验证码/风控），一律 `AUTH_REQUIRED` 交回人工，绝不自动点击。

### 8.1 一键授权做了什么

点 **Root 一键授权** 后，应用通过 `su` 执行：

- 授予通知权限
- 把本应用加入电池优化白名单
- 把本应用的无障碍服务追加到系统已启用列表（不会覆盖其他无障碍服务）
- 打开系统无障碍总开关

这些操作等同于用户手动进系统设置逐项打开，只是省掉了点击。

### 8.2 自动点击的判定顺序

Root 点击循环在任务打开后运行，最长 120 秒，每 1.8 秒检查一次：

1. 当前前台必须是支付宝 `com.eg.android.AlipayGphone`
2. 用 `uiautomator dump` 读取当前界面
3. 如果出现支付密码、指纹、人脸、刷脸、短信验证码、安全验证、风控等关键词，立即停止并回传 `failed`
4. 页面必须出现任务金额（例如 `1.01`），金额对不上不点
5. 找到“立即付款 / 确认付款 / 确认支付 / 立即支付 / 去支付 / 确认转账 / 立即充值”按钮后点击
6. 点击成功回传 `user_confirmed`

无障碍自动确认和 Root 点击共用同一个“本次任务已处理”标记，谁先成功谁生效，不会重复点。

### 8.3 明确不会做的事

Root 模式不会：

- 输入支付密码
- 模拟指纹、人脸、刷脸
- 绕过支付宝风控或安全验证
- 伪造支付成功
- 修改订单金额

遇到需要验证的页面时，应用会停止自动操作并回传失败原因，剩下的步骤必须由真人完成。这是刻意保留的边界，不是缺陷。

### 8.4 适用建议

- 只在自有设备、已授权环境使用。
- 首次使用先跑后台的 **Test dispatch**，确认金额和按钮识别正常。
- 如果页面按钮文字不在上面的列表里，先不要开自动确认，把界面截图和按钮文字补进代码再测。
- Root 授权弹窗（Magisk/KernelSU）需要用户第一次手动点允许；之后应用可以自动完成后续设置。

### 8.5 屏幕常亮、熄屏与锁屏（0.3.9 起）

**为什么必须管这件事**：手机一熄屏，Android 会进入 Doze，Wi-Fi 被挂起、FRP/ADB 隧道断开，服务器就看不到手机；同时安全锁屏会重新出现。后台看到任务已经 `opened`，但手机其实是黑屏/锁屏，`uiautomator dump` 是空树，Root 也点不到支付宝，最后原站订单过期。这看起来像“手机没收到任务”，实际是屏幕和网络都睡了。

从 0.3.9 开始，App 默认勾选「保持屏幕常亮（Root）」：

1. 把系统熄屏时间拉到最大（`screen_off_timeout=2147483647`）；
2. 插电时保持屏幕常亮（`stay_on_while_plugged_in=7`、`svc power stayon true`）；
3. Wi-Fi 休眠策略改为“始终不休眠”；
4. 尝试 `locksettings set-disabled true`。**只有手机本来就没有 PIN/图案/密码时才会生效**，有安全锁屏时系统会拒绝，App 会在日志里写明；
5. 打开付款页前再点亮一次屏幕，并持有 3 分钟 `SCREEN_BRIGHT_WAKE_LOCK`；
6. 如果仍然在锁屏（`Bouncer`）或被通知栏挡住，会立即回传 `PHONE_LOCKED`，后台订单页显示「手机锁屏 — 请解锁或在 App 里填锁屏密码」，不会假装成功。

**专用机推荐设置（最省事）**：

- 系统设置 → 锁屏 → 屏幕锁定方式选「无」（或「滑动」）；
- App 里勾选「保持屏幕常亮（Root）」→ 点「立即应用常亮 / 免锁屏」；
- 手机插着充电器、展开放在信号好的地方（折叠屏合上会切到外屏，付款页在外屏上不可用）。

如果不想去掉锁屏，也可以把锁屏改成 4–12 位纯数字 PIN，并填到 App 的「锁屏数字密码」里；图案锁无法用 `input text` 输入，App 会明确报锁屏，需要人工解锁后再点后台的重试。

**重启之后**：常亮设置会在服务启动时自动重新应用；但如果设了 PIN/图案，第一次仍需人工解锁一次。没设锁屏的专用机则开机后自动可用。

**ADB 隧道掉线**：手机熄屏/切 Wi-Fi 时，`adb connect` 留下的 `offline` 记录会一直失败。截图服务现在会先 `adb disconnect` 再 `adb connect`，最多等 8 秒；仍然连不上会返回明确的 `ADB_TUNNEL_OFFLINE`，而不是一张黑图。

注意：这些操作只调整屏幕和锁屏的显示状态，不会猜测、记录或绕过任何密码。

## 9. 安全建议

- 令牌只放在服务器环境变量和手机本地，不写进仓库。
- 配对串用完可以关闭；换设备或换服务器时重新生成。配对串包含服务器地址和设备 token，不能跨服务器混用。
- 不要把 payment-state.json、callback-state.json、origin-recharge-state.json 提交到仓库。
- 原站访问 Token 只放服务器环境变量；`origin-recharge-state.json` 会缓存刷新后的 Token，权限必须是 600。
- 生产环境使用 HTTPS；测试地址才允许 HTTP。

## 10. Root 常驻与离线补报

手机上实际跑着两个 App，职责不同：

| App | 包名 | 作用 |
|---|---|---|
| V免签监控端 | `com.vone.vmq.httptest` | 监听微信/支付宝收款通知，上报到 VMQ |
| IH 支付助手 | `top.hacket.ihagent` | 领取支付任务，打开原站付款页并回填金额 |

两个 App 都必须“一直活着”，否则会漏单。这里有两层保险：系统自己的前台服务/开机广播，以及 Root 常驻脚本。

### 10.1 Root 常驻脚本（App 自动写入，不用刷模块）

这里用的是 `/data/adb/service.d/` 开机脚本，**不是 Magisk 模块**：没有模块目录、没有 module.prop、也不需要打包刷入。Magisk / KernelSU / APatch 都会在开机时执行这个目录里的 `.sh`。

正常用法：**打开任意一个 App 就会自动检查并写入**，不需要点按钮。

- 打开 V免签监控端：检查 `/data/adb/service.d/ih-agents.sh`，没有就写入；
- 打开 IH 支付助手：同样检查，没有就写入；
- 脚本已存在且版本没变时只打印「已存在」，不会反复调用 su。

脚本写到：

    /data/adb/service.d/ih-agents.sh

首次会弹一次 Root 授权（两个 App 各一次），允许即可。IH 支付助手界面另外保留了 **「写入开机常驻脚本（Root，无需 Magisk 模块）」** 按钮，用来手动重写。

脚本源文件在 `android/root/ih-agents.sh`，App 构建时会把它打进 APK 的 assets，运行时再复制到手机。写入成功时 App 日志会显示：

    开机脚本: 已写入 /data/adb/service.d/ih-agents.sh

之后再打开会显示：

    开机脚本: 已存在

手工兜底（一般不需要）：

    adb push android/root/ih-agents.sh /data/local/tmp/ih-agents.sh
    adb shell su -c "cp /data/local/tmp/ih-agents.sh /data/adb/service.d/ih-agents.sh"
    adb shell su -c "chmod 755 /data/adb/service.d/ih-agents.sh"

脚本会自动识别手机上装的是 `com.vone.vmq.httptest` 还是 `com.vone.vmq`，不需要手改包名。

之后每次开机，脚本会自动执行，做三件事：

1. 检查 V免签监控端进程，不在就重新拉起；
2. 检查 IH 支付助手进程，不在就重新拉起；
3. 开机后触发一次通知栏补扫，把离线期间留下的收款通知补报上去。

脚本日志在 `/data/local/tmp/ih-agents.log`，看到下面这行说明守护已经生效：

    restart top.hacket.ihagent

它只负责“把 App 拉起来”，不修改支付金额、不代替用户付款。

### 10.2 离线补报是怎么做的

Android 的通知监听有两个特点：

- App 进程被杀、或通知监听掉线时，`onNotificationPosted` 不会触发；
- 但通知本身可能还留在通知栏里，可以通过 `getActiveNotifications()` 读到。

所以新版 App 在**通知监听重新连接**时（开机、进程重启、掉线重连），会主动扫描一次通知栏：

1. 只处理微信/支付宝的通知；
2. 只补 23 小时内的通知（VMQ 服务端只接受 24 小时内的补报）；
3. 用“通知 key + 发布时间”做持久化去重，重启后也不会重复上报；
4. 补报时使用通知原始时间作为事件时间，服务端仍然能匹配到对应订单。

手动补扫：V免签监控端主界面点 **补扫通知** 按钮；也可以用命令触发：

    adb shell am broadcast -a com.vone.vmq.action.REPLAY       -n com.vone.vmq.httptest/com.vone.vmq.ReplayReceiver

补扫结果会写进 App 的运行日志，格式类似：

    通知补偿扫描(manual): 活动通知 5 条，候选 0 条，超时跳过 0 条

候选为 0 表示通知栏里没有微信/支付宝的收款通知，不是补扫失败。

### 10.3 一个必须知道的边界

如果手机**全程关机**，而且支付宝在开机后也没有把那条收款通知重新推到通知栏，那么手机上根本不存在这条消息。任何 App（包括 Root 常驻）都读不到它，补扫也无能为力。

这种情况只能：

- 打开支付宝 → 账单，人工核对这笔到账；
- 在 VMQ 后台补单，或按后台提示处理；
- 或者以后接入“账单页面自动读取”的兜底方案（属于另一个功能，当前版本没有做）。

Root 常驻解决的是“App 被杀/没起来/通知还在但没人处理”，不能凭空恢复一条从未到达手机的通知。
