# 手机支付助手（IH Device Agent）

这个 Android 应用负责一件事：**从 hacket.top 后台领取支付任务，在手机上打开支付宝付款页，并把结果回传**。

它不保存支付宝密码，不读取支付密码，也不替用户输入密码。默认只打开付款页，最后的确认动作由用户完成。可选的“自动确认”使用 Android 无障碍服务，默认关闭，且只在任务打开后的 120 秒内生效。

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

## 4. 配对

1. 后台进入某个站点，展开 **Payment automation**。
2. 打开支付开关，把 **Default execution** 设为 **Open QR on a phone agent**。
3. 填写 **Phone agent device ID**，例如 phone-1。
4. 保存站点。
5. 点 **Generate pairing string**，复制生成的 ihagent://pair?... 配对串。
6. 在手机助手里粘贴配对串，点 **解析并填充**，再点 **启动**。

配对串里包含设备令牌，等同于设备密码，不要发到公开群聊或提交到仓库。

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

### 5.2 测试原站充值二维码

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
| amount | 订单金额，仅用于展示和日志 |
| order_ref | 原站订单号 |
| expires_at | 过期时间 |

打开优先级：qr_content > qr_image_url 解码结果 > pay_url。

## 7. 自动确认的边界

自动确认不是“保证付款成功”。它做的是：

- 只在支付宝包名 com.eg.android.AlipayGphone 内查找
- 只匹配“立即付款 / 确认付款 / 确认支付 / 立即支付 / 去支付 / 确认转账 / 立即充值”
- 只在任务打开后 120 秒内尝试
- 同一个按钮 3 秒内不重复点
- 默认关闭

支付宝可能弹出风控、余额不足、需要指纹/人脸、需要密码等页面，这些不会被绕过。应用也不会尝试绕过。

当前生产流程没有开启自动支付原站二维码：手机收到原站二维码任务后，只负责打开二维码/支付页，最终付款仍需要用户确认。自动确认即使开启，也只会在支付宝内点击付款按钮，不会输入金额、密码、指纹或人脸，也不会绕过风控。

## 8. 安全建议

- 令牌只放在服务器环境变量和手机本地，不写进仓库。
- 配对串用完可以关闭；换设备或换服务器时重新生成。配对串包含服务器地址和设备 token，不能跨服务器混用。
- 不要把 payment-state.json、callback-state.json、origin-recharge-state.json 提交到仓库。
- 原站访问 Token 只放服务器环境变量；`origin-recharge-state.json` 会缓存刷新后的 Token，权限必须是 600。
- 生产环境使用 HTTPS；测试地址才允许 HTTP。
