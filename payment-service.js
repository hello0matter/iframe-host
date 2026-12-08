const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { normalizePaymentIntent } = require('./payment-adapters');

const ENV_NAME = /^[A-Z][A-Z0-9_]{0,79}$/;
const DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
// ADB endpoint advertised by a phone: host:port (IPv4/hostname, or [IPv6]:port).
const ADB_SERIAL = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:]+\]):(\d{1,5})$/;
const EXECUTIONS = new Set(['qr_display', 'qr_open_device', 'browser_assist', 'api_call', 'notification_settle']);

function normalizedAdbSerial(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 255) return '';
  const match = ADB_SERIAL.exec(text);
  if (!match) return '';
  const port = Number(match[1]);
  return port >= 1 && port <= 65535 ? text : '';
}

class PaymentError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.name = 'PaymentError';
    this.code = code;
    this.status = status;
  }
}

const { normalizeCheckout } = require('./site-checkout');
const ORIGIN_AMOUNT_MODES = new Set(['settled', 'requested', 'fixed']);
const DEFAULT_RECHARGE_BODY = Object.freeze({
  amount: '{{amount}}',
});

function configuredUrl(value, label, allowLoopback = true) {
  let url;
  try { url = new URL(String(value || '').trim()); }
  catch { throw new Error('payment: invalid ' + label); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(allowLoopback && url.protocol === 'http:' && loopback)) {
    throw new Error('payment: ' + label + ' must use https');
  }
  if (url.username || url.password) throw new Error('payment: ' + label + ' must not contain credentials');
  return url.href;
}

function configuredPath(value, label) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '';
  if (text.length > 200 || !/^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(text) ||
    text.split('.').some(part => ['__proto__', 'prototype', 'constructor'].includes(part))) {
    throw new Error('payment: invalid ' + label);
  }
  return text;
}

function configuredRegex(value, label) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '';
  if (text.length > 240) throw new Error('payment: ' + label + ' is too long');
  try { new RegExp(text); } catch (e) { throw new Error('payment: invalid ' + label + ' - ' + e.message); }
  return text;
}

function normalizeOriginRecharge(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const amountMode = ORIGIN_AMOUNT_MODES.has(source.amount_mode) ? source.amount_mode : 'settled';
  const tokenEnv = typeof source.token_env === 'string' && source.token_env.trim()
    ? source.token_env.trim() : 'IH_ORIGIN_TOKEN';
  if (!ENV_NAME.test(tokenEnv)) throw new Error('payment: invalid origin token environment variable');
  const refreshTokenEnv = typeof source.refresh_token_env === 'string' ? source.refresh_token_env.trim() : '';
  if (refreshTokenEnv && !ENV_NAME.test(refreshTokenEnv)) throw new Error('payment: invalid origin refresh token environment variable');
  // Which payment method the original site should create the order with.
  // Empty means "auto": the configured body value, then the methods the origin
  // is known to accept (simplehub_alipay, alipay, balance).
  const paymentType = typeof source.payment_type === 'string' ? source.payment_type.trim().slice(0, 60) : '';
  if (paymentType && !/^[A-Za-z0-9_.:-]{1,60}$/.test(paymentType)) throw new Error('payment: invalid origin payment type');
  const fixedText = typeof source.fixed_amount === 'string' ? source.fixed_amount.trim() : String(source.fixed_amount ?? '').trim();
  if (fixedText && !/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/.test(fixedText)) throw new Error('payment: invalid origin fixed amount');
  const fixedAmount = fixedText ? Number(fixedText).toFixed(2) : '';
  if (amountMode === 'fixed' && !fixedAmount) throw new Error('payment: origin fixed amount is required');
  const multiplier = Number(source.amount_multiplier ?? 1);
  if (!Number.isFinite(multiplier) || multiplier < 0.01 || multiplier > 100) throw new Error('payment: invalid origin amount multiplier');
  const minText = typeof source.min_amount === 'string' ? source.min_amount.trim() : String(source.min_amount ?? '').trim();
  if (minText && !/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/.test(minText)) throw new Error('payment: invalid origin minimum amount');
  const bodyTemplate = source.body_template && typeof source.body_template === 'object' && !Array.isArray(source.body_template)
    ? source.body_template : JSON.parse(JSON.stringify(DEFAULT_RECHARGE_BODY));
  if (Buffer.byteLength(JSON.stringify(bodyTemplate)) > 16384) throw new Error('payment: origin body template is too large');
  const headers = {};
  if (source.headers && typeof source.headers === 'object' && !Array.isArray(source.headers)) {
    for (const [name, value] of Object.entries(source.headers).slice(0, 20)) {
      if (!/^[A-Za-z0-9-]{1,80}$/.test(name) || typeof value !== 'string' || value.length > 500 || /[\r\n]/.test(value)) {
        throw new Error('payment: invalid origin header');
      }
      headers[name] = value;
    }
  }
  const timeout = Number(source.timeout_ms ?? 20000);
  if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 30000) throw new Error('payment: invalid origin timeout');
  const enabled = source.enabled === true;
  const urlText = typeof source.url === 'string' ? source.url.trim() : '';
  if (enabled && !urlText) throw new Error('payment: origin order URL is required when recharge is enabled');
  const refreshText = typeof source.refresh_url === 'string' ? source.refresh_url.trim() : '';
  const qrApiText = typeof source.qr_api_url === 'string' ? source.qr_api_url.trim() : '';
  const recoveryInterval = Number(source.recovery_interval_ms ?? 60000);
  const recoveryMaxInterval = Number(source.recovery_max_interval_ms ?? 300000);
  const recoveryMaxAttempts = Number(source.recovery_max_attempts ?? 20);
  const recoveryMaxAge = Number(source.recovery_max_age_ms ?? 86400000);
  const recoveryDeviceOnline = Number(source.recovery_device_online_ms ?? 120000);
  const autoScreenshotUrlText = typeof source.auto_screenshot_url === 'string' ? source.auto_screenshot_url.trim() : '';
  // How hard to try to obtain a screenshot that actually contains a decodable
  // QR. The official Alipay cashier renders its QR asynchronously, so an early
  // capture is often a blank/loading page even with the right follow-up tap.
  const autoScreenshotAttempts = Number(source.auto_screenshot_attempts ?? 4);
  const autoScreenshotInterval = Number(source.auto_screenshot_interval_ms ?? 4000);
  if (!Number.isInteger(autoScreenshotAttempts) || autoScreenshotAttempts < 1 || autoScreenshotAttempts > 10) throw new Error('payment: invalid auto screenshot attempts');
  if (!Number.isInteger(autoScreenshotInterval) || autoScreenshotInterval < 1000 || autoScreenshotInterval > 30000) throw new Error('payment: invalid auto screenshot interval');
  const fastfailDelay = Number(source.fastfail_delay_ms ?? 5000);
  if (!Number.isInteger(fastfailDelay) || fastfailDelay < 1000 || fastfailDelay > 120000) throw new Error('payment: invalid fast-fail delay');
  if (autoScreenshotUrlText && !/^https?:\/\//i.test(autoScreenshotUrlText)) throw new Error('payment: invalid auto screenshot URL');
  if (!Number.isInteger(recoveryInterval) || recoveryInterval < 15000 || recoveryInterval > 3600000) throw new Error('payment: invalid recovery interval');
  if (!Number.isInteger(recoveryMaxInterval) || recoveryMaxInterval < recoveryInterval || recoveryMaxInterval > 3600000) throw new Error('payment: invalid recovery maximum interval');
  if (!Number.isInteger(recoveryMaxAttempts) || recoveryMaxAttempts < 1 || recoveryMaxAttempts > 200) throw new Error('payment: invalid recovery attempts');
  if (!Number.isInteger(recoveryMaxAge) || recoveryMaxAge < 60000 || recoveryMaxAge > 604800000) throw new Error('payment: invalid recovery age');
  if (!Number.isInteger(recoveryDeviceOnline) || recoveryDeviceOnline < 30000 || recoveryDeviceOnline > 900000) throw new Error('payment: invalid recovery device timeout');
  return {
    enabled,
    url: urlText ? configuredUrl(urlText, 'origin order URL') : '',
    token_env: tokenEnv,
    refresh_token_env: refreshTokenEnv,
    refresh_url: refreshText ? configuredUrl(refreshText, 'origin refresh URL') : '',
    amount_mode: amountMode,
    fixed_amount: fixedAmount,
    payment_type: paymentType,
    amount_multiplier: multiplier,
    min_amount: minText ? Number(minText).toFixed(2) : '',
    body_template: bodyTemplate,
    headers,
    timeout_ms: timeout,
    order_ref_path: configuredPath(source.order_ref_path || 'out_trade_no', 'origin order reference path'),
    order_id_path: configuredPath(source.order_id_path || 'order_id', 'origin order ID path'),
    pay_url_path: configuredPath(source.pay_url_path || 'pay_url', 'origin pay URL path'),
    qr_content_path: configuredPath(source.qr_content_path || 'qr_code', 'origin QR content path'),
    qr_image_path: configuredPath(source.qr_image_path || 'qr_image_url', 'origin QR image path'),
    qr_scheme_path: configuredPath(source.qr_scheme_path || 'scheme', 'origin QR scheme path'),
    pay_amount_path: configuredPath(source.pay_amount_path || 'pay_amount', 'origin paid amount path'),
    expires_at_path: configuredPath(source.expires_at_path || 'expires_at', 'origin expiry path'),
    pay_page_qr_regex: configuredRegex(source.pay_page_qr_regex || '', 'origin pay page QR regex'),
    qr_api_url: qrApiText ? configuredUrl(qrApiText, 'QR API URL') : '',
    qr_api_order_id_regex: configuredRegex(source.qr_api_order_id_regex || '/([^/?#]+)(?:[?#]|$)', 'QR API order ID regex'),
    qr_api_body_template: source.qr_api_body_template && typeof source.qr_api_body_template === 'object' && !Array.isArray(source.qr_api_body_template)
      ? source.qr_api_body_template : { order_id: '{{xpay_order_id}}' },
    qr_api_qrcode_path: configuredPath(source.qr_api_qrcode_path || 'data.qrcode', 'QR API QR content path'),
    qr_api_scheme_path: configuredPath(source.qr_api_scheme_path || 'data.scheme', 'QR API scheme path'),
    qr_api_qrcode_data_path: configuredPath(source.qr_api_qrcode_data_path || 'data.qrcode_data', 'QR API image path'),
    recovery_enabled: source.recovery_enabled !== false,
    recovery_interval_ms: recoveryInterval,
    recovery_max_interval_ms: recoveryMaxInterval,
    recovery_max_attempts: recoveryMaxAttempts,
    recovery_max_age_ms: recoveryMaxAge,
    recovery_device_online_ms: recoveryDeviceOnline,
    recovery_require_device_online: source.recovery_require_device_online !== false,
    auto_screenshot: source.auto_screenshot === true,
    auto_screenshot_url: autoScreenshotUrlText,
    auto_screenshot_token_env: /^[A-Z][A-Z0-9_]{0,79}$/.test(String(source.auto_screenshot_token_env || '')) ? source.auto_screenshot_token_env : 'IH_AUTO_SCREENSHOT_TOKEN',
    auto_screenshot_token: typeof source.auto_screenshot_token === 'string' ? source.auto_screenshot_token.trim() : '',
    auto_screenshot_selector: typeof source.auto_screenshot_selector === 'string' ? source.auto_screenshot_selector.trim().slice(0, 200) : '',
    auto_screenshot_tap_x: clampFraction(source.auto_screenshot_tap_x),
    auto_screenshot_tap_y: clampFraction(source.auto_screenshot_tap_y),
    auto_screenshot_attempts: autoScreenshotAttempts,
    auto_screenshot_interval_ms: autoScreenshotInterval,
    // When on, a screenshot is only accepted if the server can decode a QR
    // from it (and an official Alipay URL embedded in it matches the order).
    // Off keeps the previous "dispatch whatever was captured" behaviour.
    auto_screenshot_require_qr: source.auto_screenshot_require_qr === true,
    // A phone task failure caused by our own dispatch (cashier did not show a
    // scannable QR) is retried against the SAME live origin order after this
    // delay, instead of waiting ~1 minute for the order to expire and paying
    // the merchant fee again for a new one.
    fastfail_delay_ms: fastfailDelay,
    // Auto password entry for Android pay pages that require a payment
    // password (business/enterprise Alipay accounts cannot use password-free
    // quick pay). The password is entered on the phone by the device agent;
    // coordinates are fractions of the screen so they adapt to any phone.
    auto_pay_password: typeof source.auto_pay_password === 'string' ? source.auto_pay_password.trim().slice(0, 200) : '',
    auto_pay_password_env: /^[A-Z][A-Z0-9_]{0,79}$/.test(String(source.auto_pay_password_env || '')) ? String(source.auto_pay_password_env) : 'IH_PAY_PASSWORD',
    // Password box rectangle (top-left and bottom-right corners as fractions)
    auto_pay_box_x1: clampFraction(source.auto_pay_box_x1),
    auto_pay_box_y1: clampFraction(source.auto_pay_box_y1),
    auto_pay_box_x2: clampFraction(source.auto_pay_box_x2),
    auto_pay_box_y2: clampFraction(source.auto_pay_box_y2),
    auto_pay_ok_x: clampFraction(source.auto_pay_ok_x),
    auto_pay_ok_y: clampFraction(source.auto_pay_ok_y),
    auto_pay_ok_text: typeof source.auto_pay_ok_text === 'string' && source.auto_pay_ok_text.trim() ? source.auto_pay_ok_text.trim().slice(0, 40) : 'OK',
  };
}

function normalizePaymentConfig(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const adapter = ['generic', 'xp_pay', 'vmq'].includes(source.adapter) ? source.adapter : 'generic';
  const captureMode = source.capture_match_mode === 'literal' ? 'literal' : 'regex';
  const capturePattern = typeof source.capture_url_pattern === 'string' && source.capture_url_pattern.trim()
    ? source.capture_url_pattern.trim()
    : '^/api/v1/payment/orders(?:[?#]|$)';
  if (capturePattern.length > 500) throw new Error('payment: capture pattern is too long');
  if (captureMode === 'regex') {
    try { new RegExp(capturePattern); } catch (e) { throw new Error('payment: invalid capture regex - ' + e.message); }
  }
  const execution = EXECUTIONS.has(source.default_execution) ? source.default_execution : 'qr_display';
  const deviceTokenEnv = typeof source.device_token_env === 'string' && source.device_token_env.trim()
    ? source.device_token_env.trim() : 'IH_DEVICE_AGENT_TOKEN';
  if (!ENV_NAME.test(deviceTokenEnv)) throw new Error('payment: invalid device token environment variable');
  const deviceId = typeof source.device_id === 'string' ? source.device_id.trim() : '';
  if (deviceId && !DEVICE_ID.test(deviceId)) throw new Error('payment: invalid device id');
  const defaults = adapter === 'xp_pay'
    ? { order_ref: 'out_trade_no', amount: 'pay_amount', qr_content: 'qr_code', expires_at: 'expires_at', channel: 'payment_type', currency: 'currency' }
    : adapter === 'vmq'
      ? { order_ref: 'orderId', amount: 'reallyPrice', qr_content: 'payUrl', expires_at: 'expiresAt', channel: 'type', currency: 'currency' }
      : { order_ref: 'order_ref', amount: 'amount', qr_content: 'qr_content', expires_at: 'expires_at', channel: 'channel', currency: 'currency' };
  const fieldMap = { ...defaults };
  if (source.field_map && typeof source.field_map === 'object' && !Array.isArray(source.field_map)) {
    for (const key of Object.keys(defaults)) {
      const value = source.field_map[key];
      if (typeof value === 'string' && value.trim()) fieldMap[key] = value.trim().slice(0, 200);
    }
  }
  return {
    enabled: source.enabled === true,
    adapter,
    checkout: normalizeCheckout(source.checkout),
    capture_enabled: source.capture_enabled === true,
    capture_url_pattern: capturePattern,
    capture_match_mode: captureMode,
    field_map: fieldMap,
    require_user_approval: source.require_user_approval !== false,
    auto_dispatch: source.auto_dispatch === true,
    default_execution: execution,
    device_id: deviceId,
    device_token_env: deviceTokenEnv,
    recharge: normalizeOriginRecharge(source.recharge),
  };
}

// Optional follow-up tap coordinates expressed as fractions of the screen
// (0..1). Used to drive multi-step pay pages (e.g. Alipay's "扫一扫付款") before
// the screenshot. Returns '' when unset or out of range.
function clampFraction(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n >= 1) return '';
  return Math.round(n * 10000) / 10000;
}

// Build the auto-pay password descriptor dispatched to the phone. Returns null
// unless a password and both tap coordinates (password field and OK button) are
// configured, so an incomplete configuration simply disables the feature.
function buildAutoPay(recharge) {
  if (!recharge || typeof recharge !== 'object') return null;
  let password = typeof recharge.auto_pay_password === 'string' ? recharge.auto_pay_password : '';
  if (!password && recharge.auto_pay_password_env) {
    const fromEnv = process.env[recharge.auto_pay_password_env];
    if (typeof fromEnv === 'string') password = fromEnv.trim();
  }
  password = String(password || '').trim();
  if (!password) return null;
  // The password box is located by its rectangle (top-left corner x1,y1 and
  // bottom-right corner x2,y2); the agent taps the rectangle centre. The OK
  // button is a single point; when its coordinates are blank the agent looks
  // for a button by text instead.
  const x1 = clampFraction(recharge.auto_pay_box_x1);
  const y1 = clampFraction(recharge.auto_pay_box_y1);
  const x2 = clampFraction(recharge.auto_pay_box_x2);
  const y2 = clampFraction(recharge.auto_pay_box_y2);
  if (x1 === '' || y1 === '' || x2 === '' || y2 === '') return null;
  return {
    password,
    box_x1: x1,
    box_y1: y1,
    box_x2: x2,
    box_y2: y2,
    ok_x: clampFraction(recharge.auto_pay_ok_x),
    ok_y: clampFraction(recharge.auto_pay_ok_y),
    ok_text: (recharge.auto_pay_ok_text || 'OK').slice(0, 40),
  };
}

function clone(value) { return JSON.parse(JSON.stringify(value)); }
function nowIso(now) { return new Date(now()).toISOString(); }
function amountMatches(a, b) { return Number(a).toFixed(2) === Number(b).toFixed(2); }
function paidAmountField(source) {
  for (const key of ['reallyPrice', 'really_price', 'paid_amount', 'paidAmount', 'actualPrice', 'actual_price']) {
    if (Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined && source[key] !== null && String(source[key]).trim() !== '') return key;
  }
  return '';
}

function createPaymentService(options = {}) {
  const stateFile = path.resolve(options.stateFile || path.join(process.cwd(), 'payment-state.json'));
  const getSites = options.getSites || (() => []);
  const env = options.env || process.env;
  const now = options.now || Date.now;
  let state = null;

  function emptyState() { return { version: 1, intents: [], tasks: [], devices: [] }; }
  function load() {
    if (state) return state;
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      state = parsed && typeof parsed === 'object' ? parsed : emptyState();
    } catch { state = emptyState(); }
    for (const key of ['intents', 'tasks', 'devices']) if (!Array.isArray(state[key])) state[key] = [];
    return state;
  }
  function write() {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    const tmp = stateFile + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, stateFile);
  }
  function siteById(siteId) { return getSites().find(site => site.id === siteId) || null; }
  function sitePayment(site) { return site.payment || normalizePaymentConfig(null); }
  function event(intent, type, data = {}) {
    intent.events = Array.isArray(intent.events) ? intent.events : [];
    intent.events.push({ at: nowIso(now), type, ...data });
    intent.events = intent.events.slice(-50);
    intent.updated_at = nowIso(now);
  }
  function prune() {
    load();
    state.intents = state.intents.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at))).slice(0, 500);
    state.tasks = state.tasks.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 500);
    state.devices = state.devices.sort((a, b) => String(b.last_seen_at || '').localeCompare(String(a.last_seen_at || ''))).slice(0, 100);
  }
  function expire(intent) {
    if (intent.expires_at && intent.expires_at <= now() && !['settled', 'fulfilled', 'cancelled', 'expired'].includes(intent.status)) {
      intent.status = 'expired';
      event(intent, 'expired');
    }
    return intent;
  }
  function findIntent(id) {
    load();
    const intent = state.intents.find(row => row.id === id);
    if (!intent) throw new PaymentError('PAYMENT_INTENT_NOT_FOUND', 404);
    return expire(intent);
  }
  function listIntents(siteId, limit = 100) {
    load();
    return state.intents
      .filter(intent => !siteId || intent.site_id === siteId)
      .map(expire)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .slice(0, Math.max(1, Math.min(Number(limit) || 100, 500)));
  }
  function makeTask(intent, site, execution, deviceId) {
    const task = {
      id: crypto.randomUUID(),
      intent_id: intent.id,
      site_id: intent.site_id,
      device_id: deviceId || '',
      action: 'open_payment_qr',
      status: 'queued',
      attempts: 0,
      created_at: nowIso(now),
      leased_at: null,
      completed_at: null,
      payload: {
        provider: intent.provider,
        kind: intent.kind,
        channel: intent.channel,
        qr_content: intent.qr_content,
        qr_image_url: intent.qr_image_url,
        pay_url: intent.pay_url,
        amount: intent.amount,
        currency: intent.currency,
        order_ref: intent.order_ref,
        expires_at: intent.expires_at,
        execution,
        site_name: site.name,
        // Resolved by the caller (dispatchIntent) so the phone can auto-enter a
        // payment password when the pay page needs one. Empty means disabled.
        auto_pay: {},
      },
    };
    state.tasks.unshift(task);
    return task;
  }
  function dispatchIntent(intent, options = {}) {
    const site = siteById(intent.site_id);
    if (!site) throw new PaymentError('PAYMENT_SITE_NOT_FOUND', 404);
    const config = sitePayment(site);
    const execution = EXECUTIONS.has(options.execution) ? options.execution : intent.execution || config.default_execution;
    if (!EXECUTIONS.has(execution)) throw new PaymentError('PAYMENT_EXECUTION_INVALID');
    if (!['normalized', 'awaiting_user_approval', 'needs_review'].includes(intent.status)) throw new PaymentError('PAYMENT_INTENT_NOT_DISPATCHABLE', 409);
    intent.execution = execution;
    if (execution === 'qr_open_device') {
      const deviceId = String(options.device_id || config.device_id || '').trim();
      if (deviceId && !DEVICE_ID.test(deviceId)) throw new PaymentError('PAYMENT_DEVICE_INVALID');
      const task = makeTask(intent, site, execution, deviceId);
      const autoPay = buildAutoPay(config.recharge);
      if (autoPay && task.payload) task.payload.auto_pay = autoPay;
      intent.task_id = task.id;
      intent.status = 'dispatched';
      event(intent, 'dispatched', { execution, task_id: task.id, device_id: deviceId });
    } else if (execution === 'qr_display' || execution === 'browser_assist' || execution === 'notification_settle') {
      intent.status = 'waiting_settlement';
      event(intent, 'dispatched', { execution });
    } else {
      throw new PaymentError('PAYMENT_EXECUTION_UNAVAILABLE', 409);
    }
    intent.updated_at = nowIso(now);
    write();
    return clone(intent);
  }
  function createIntent(siteId, input, options = {}) {
    load();
    const site = siteById(siteId);
    if (!site) throw new PaymentError('PAYMENT_SITE_NOT_FOUND', 404);
    const config = sitePayment(site);
    if (!config.enabled) throw new PaymentError('PAYMENT_DISABLED', 409);
    const normalized = normalizePaymentIntent(input, site);
    const existing = state.intents.find(intent => intent.site_id === siteId && intent.order_ref === normalized.order_ref && !['failed', 'cancelled', 'expired'].includes(intent.status));
    if (existing) return { intent: clone(expire(existing)), duplicate: true };
    const deferDispatch = options.defer === true || options.source === 'vmq_checkout';
    const intent = {
      id: crypto.randomUUID(),
      site_id: siteId,
      status: config.require_user_approval ? 'awaiting_user_approval' : deferDispatch ? 'awaiting_payment' : 'normalized',
      execution: config.default_execution,
      requires_user_approval: config.require_user_approval,
      source: options.source || 'admin',
      ...normalized,
      events: [],
      created_at: nowIso(now),
      updated_at: nowIso(now),
      settled_at: null,
      fulfilled_at: null,
    };
    event(intent, 'detected', { source: intent.source });
    event(intent, 'normalized', { adapter: normalized.adapter });
    state.intents.unshift(intent);
    if (!deferDispatch && !config.require_user_approval && config.auto_dispatch) {
      try { dispatchIntent(intent, {}); } catch {}
    }
    prune();
    write();
    return { intent: clone(intent), duplicate: false };
  }
  function settleIntent(id, payload = {}) {
    load();
    const intent = findIntent(id);
    const orderRef = String(payload.order_ref || '').trim();
    const amount = payload.amount === undefined ? null : Number(payload.amount);
    if (!orderRef || !amountMatches(amount, intent.amount)) {
      intent.status = 'needs_review';
      event(intent, 'settlement_mismatch', { order_ref: orderRef, amount: payload.amount ?? null });
      write();
      throw new PaymentError('PAYMENT_SETTLEMENT_MISMATCH', 409);
    }
    if (orderRef !== intent.order_ref) {
      intent.status = 'needs_review';
      event(intent, 'settlement_order_mismatch', { order_ref: orderRef });
      write();
      throw new PaymentError('PAYMENT_SETTLEMENT_ORDER_MISMATCH', 409);
    }
    if (!['dispatched', 'waiting_settlement', 'needs_review'].includes(intent.status)) throw new PaymentError('PAYMENT_INTENT_NOT_SETTLEABLE', 409);
    intent.status = 'settled';
    intent.settled_at = nowIso(now);
    intent.settlement = { order_ref: orderRef, amount: Number(amount).toFixed(2), source: String(payload.source || 'manual').slice(0, 80), evidence: String(payload.evidence || '').slice(0, 2000) };
    event(intent, 'settled', { order_ref: orderRef, amount: Number(amount).toFixed(2) });
    write();
    return clone(intent);
  }
  /**
   * Record a settlement discovered outside the normal notification path, for
   * example when the original site reports its recharge order as COMPLETED.
   * The origin amount is authoritative for that flow, so the local amount is
   * recorded as evidence instead of being compared with the requested amount.
   */
  function reconcileIntent(id, payload = {}) {
    load();
    const intent = findIntent(id);
    if (["fulfilled", "cancelled"].includes(intent.status)) return clone(intent);
    const orderRef = String(payload.order_ref || intent.order_ref || "").trim();
    const amount = Number(payload.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new PaymentError("PAYMENT_SETTLEMENT_AMOUNT_REQUIRED", 409);
    }
    intent.status = "settled";
    intent.settled_at = intent.settled_at || nowIso(now);
    intent.paid_amount = amount.toFixed(2);
    intent.settlement = {
      order_ref: orderRef,
      amount: amount.toFixed(2),
      source: String(payload.source || "origin_verify").slice(0, 80),
      evidence: String(payload.evidence || "").slice(0, 2000),
    };
    event(intent, "settled", { order_ref: orderRef, amount: amount.toFixed(2), source: intent.settlement.source });
    write();
    return clone(intent);
  }

  function fulfillIntent(id, payload = {}) {
    load();
    const intent = findIntent(id);
    if (intent.status !== 'settled') throw new PaymentError('PAYMENT_INTENT_NOT_SETTLED', 409);
    intent.status = 'fulfilled';
    intent.fulfilled_at = nowIso(now);
    intent.fulfillment = { result: String(payload.result || 'ok').slice(0, 2000), reference: String(payload.reference || '').slice(0, 200) };
    event(intent, 'fulfilled', { reference: intent.fulfillment.reference });
    write();
    return clone(intent);
  }
  function cancelIntent(id) {
    load();
    const intent = findIntent(id);
    if (['settled', 'fulfilled', 'cancelled'].includes(intent.status)) throw new PaymentError('PAYMENT_INTENT_NOT_CANCELLABLE', 409);
    intent.status = 'cancelled';
    event(intent, 'cancelled');
    state.tasks.filter(task => task.intent_id === intent.id && task.status === 'queued').forEach(task => { task.status = 'cancelled'; task.completed_at = nowIso(now); });
    write();
    return clone(intent);
  }
  function registerDevice(input = {}) {
    load();
    const deviceId = String(input.device_id || '').trim();
    if (!DEVICE_ID.test(deviceId)) throw new PaymentError('PAYMENT_DEVICE_INVALID');
    let device = state.devices.find(row => row.id === deviceId);
    if (!device) {
      device = { id: deviceId, name: String(input.name || deviceId).slice(0, 120), capabilities: [], created_at: nowIso(now) };
      state.devices.unshift(device);
    }
    device.name = String(input.name || device.name || deviceId).slice(0, 120);
    device.capabilities = Array.isArray(input.capabilities) ? input.capabilities.filter(value => typeof value === 'string').slice(0, 20) : device.capabilities;
    if (Object.prototype.hasOwnProperty.call(input, 'renderer_url')) {
      const rendererUrl = typeof input.renderer_url === 'string' ? input.renderer_url.trim() : '';
      // A device may advertise its own screenshot renderer URL (for example an
      // FRP-reverse-proxied renderer it owns). Only accept strict HTTP(S) and
      // cap the length; an invalid value clears the field instead of breaking
      // registration.
      device.renderer_url = rendererUrl && rendererUrl.length <= 500 && /^https?:\/\//i.test(rendererUrl) ? rendererUrl : '';
    }
    if (Object.prototype.hasOwnProperty.call(input, 'adb_serial')) {
      // The phone only reports the public ip:port of its adb tunnel (for
      // example an FRP TCP forward to local adbd 5555). The server connects,
      // screenshots and pulls the image itself; no HTTP service runs on the
      // phone and no adb forward is required. An invalid value clears it.
      device.adb_serial = normalizedAdbSerial(input.adb_serial);
    }
    device.last_seen_at = nowIso(now);
    prune();
    write();
    return clone(device);
  }
  // Renderer URL advertised by a device. When a device id is given, return that
  // device's URL if it has one, otherwise ''. When no device id is given, fall
  // back to the most recently seen device that advertises a renderer URL.
  function deviceRendererUrl(deviceId) {
    load();
    const wanted = String(deviceId || '').trim();
    if (wanted) {
      const device = state.devices.find(row => row.id === wanted);
      return device && device.renderer_url ? device.renderer_url : '';
    }
    const withUrl = state.devices
      .filter(row => row.renderer_url)
      .sort((a, b) => String(b.last_seen_at || '').localeCompare(String(a.last_seen_at || '')));
    return withUrl.length ? withUrl[0].renderer_url : '';
  }
  // adb tunnel endpoint advertised by a device. Same fallback rule as the
  // legacy renderer URL: prefer the explicitly targeted device, then the most
  // recently seen device that reported an endpoint.
  function deviceAdbSerial(deviceId) {
    load();
    const wanted = String(deviceId || '').trim();
    if (wanted) {
      const device = state.devices.find(row => row.id === wanted);
      return device && device.adb_serial ? device.adb_serial : '';
    }
    const withSerial = state.devices
      .filter(row => row.adb_serial)
      .sort((a, b) => String(b.last_seen_at || '').localeCompare(String(a.last_seen_at || '')));
    return withSerial.length ? withSerial[0].adb_serial : '';
  }
  function nextTask(deviceId) {
    load();
    if (!DEVICE_ID.test(deviceId)) throw new PaymentError('PAYMENT_DEVICE_INVALID');
    const device = state.devices.find(row => row.id === deviceId);
    if (device) device.last_seen_at = nowIso(now);
    const task = state.tasks.find(row => row.status === 'queued' && (!row.device_id || row.device_id === deviceId));
    if (!task) return null;
    task.status = 'delivered';
    task.attempts += 1;
    task.leased_at = nowIso(now);
    const intent = state.intents.find(row => row.id === task.intent_id);
    if (intent) {
      intent.status = 'dispatched';
      event(intent, 'device_task_delivered', { task_id: task.id, device_id: deviceId });
    }
    write();
    return clone(task);
  }
  function deviceResult(input = {}) {
    load();
    const task = state.tasks.find(row => row.id === String(input.task_id || ''));
    if (!task) throw new PaymentError('PAYMENT_TASK_NOT_FOUND', 404);
    if (task.device_id && task.device_id !== input.device_id) throw new PaymentError('PAYMENT_TASK_DEVICE_MISMATCH', 403);
    const status = ['opened', 'user_confirmed', 'notification_seen', 'failed'].includes(input.status) ? input.status : 'failed';
    task.status = status;
    task.completed_at = nowIso(now);
    task.message = String(input.message || '').slice(0, 2000);
    // When the phone reports a hard failure (e.g. the cashier page never
    // rendered a scannable QR), record the exact moment so the origin-recharge
    // recovery loop can retry promptly instead of waiting for the whole origin
    // order to expire.
    if (status === 'failed') task.failed_at = nowIso(now);
    const intent = state.intents.find(row => row.id === task.intent_id);
    if (intent) {
      event(intent, 'device_task_result', { task_id: task.id, status, message: task.message });
      if (status === 'failed') intent.status = 'failed';
      else if (status === 'notification_seen') intent.status = 'waiting_settlement';
    }
    if (status === 'notification_seen' && input.settlement) {
      try { settleIntent(task.intent_id, { ...input.settlement, source: 'device_agent' }); } catch {}
    }
    write();
    return clone(task);
  }
  function recordVmqPayment(siteId, payload, options = {}) {
    load();
    const site = siteById(siteId);
    if (!site) throw new PaymentError('PAYMENT_SITE_NOT_FOUND', 404);
    const config = sitePayment(site);
    if (!config.enabled) throw new PaymentError('PAYMENT_DISABLED', 409);
    const source = payload && typeof payload === 'object' ? payload : {};
    const payId = String(source.payId || source.pay_id || source.order_ref || '').trim();
    const paidField = paidAmountField(source);
    const requestedRaw = source.price ?? source.requested_amount ?? source.requestedAmount;
    // The requested price is only for audit. A settlement must carry the amount
    // the customer actually paid; never silently fall back to the requested price.
    const amount = paidField ? source[paidField] : requestedRaw;
    const paidAt = Number(source.timestamp);
    const paidAtIso = Number.isFinite(paidAt) && paidAt > 0 ? new Date(paidAt).toISOString() : null;
    const normalized = normalizePaymentIntent({
      adapter: 'vmq',
      order_ref: payId,
      amount,
      channel: source.type === '1' || source.type === 1 ? 'wxpay' : 'alipay',
      currency: 'CNY',
      metadata: {
        pay_id: payId,
        event_id: String(source.eventId || source.event_id || '').slice(0, 128),
        callback_job_id: String(options.job_id || '').slice(0, 64),
      },
    }, site);
    let intent = state.intents.find(row => row.site_id === siteId && row.order_ref === normalized.order_ref && !['failed', 'cancelled', 'expired'].includes(row.status));
    let created = false;
    if (!intent) {
      intent = {
        id: crypto.randomUUID(),
        site_id: siteId,
        status: 'normalized',
        execution: config.default_execution,
        requires_user_approval: false,
        ...normalized,
        source: String(options.source || 'vmq_callback').slice(0, 80),
        events: [],
        created_at: paidAtIso || nowIso(now),
        updated_at: paidAtIso || nowIso(now),
        settled_at: null,
        fulfilled_at: null,
      };
      event(intent, 'detected', { source: intent.source, callback_job_id: options.job_id || '' });
      event(intent, 'normalized', { adapter: normalized.adapter });
      state.intents.unshift(intent);
      created = true;
    }
    if (intent.status === 'settled' || intent.status === 'fulfilled') {
      if (!intent.paid_amount && paidField) {
        intent.paid_amount = normalized.amount;
        intent.paid_amount_source = paidField;
        if (requestedRaw !== undefined && requestedRaw !== null && String(requestedRaw).trim()) {
          const requested = Number(requestedRaw);
          if (Number.isFinite(requested) && requested > 0) intent.requested_amount = requested.toFixed(2);
        }
        write();
      }
      return { intent: clone(intent), duplicate: true, created: false, mismatch: false };
    }
    if (!paidField) {
      intent.status = 'needs_review';
      intent.paid_amount = '';
      intent.paid_amount_source = '';
      if (requestedRaw !== undefined && requestedRaw !== null && String(requestedRaw).trim()) {
        const requested = Number(requestedRaw);
        if (Number.isFinite(requested) && requested > 0) intent.requested_amount = requested.toFixed(2);
      }
      event(intent, 'paid_amount_missing', {
        order_ref: normalized.order_ref,
        requested_amount: intent.requested_amount || '',
        callback_job_id: options.job_id || '',
      });
      write();
      return { intent: clone(intent), duplicate: false, created, mismatch: true, missing_paid_amount: true };
    }
    intent.paid_amount = normalized.amount;
    intent.paid_amount_source = paidField;
    if (requestedRaw !== undefined && requestedRaw !== null && String(requestedRaw).trim()) {
      const requested = Number(requestedRaw);
      if (Number.isFinite(requested) && requested > 0) intent.requested_amount = requested.toFixed(2);
    }
    if (!amountMatches(normalized.amount, intent.amount)) {
      intent.status = 'needs_review';
      event(intent, 'settlement_mismatch', {
        order_ref: normalized.order_ref,
        amount: normalized.amount,
        paid_amount: normalized.amount,
        expected_amount: intent.amount,
      });
      write();
      return { intent: clone(intent), duplicate: false, created, mismatch: true };
    }
    intent.status = 'settled';
    intent.settled_at = paidAtIso || nowIso(now);
    intent.settlement = {
      order_ref: normalized.order_ref,
      amount: normalized.amount,
      paid_amount: normalized.amount,
      paid_amount_source: paidField,
      requested_amount: intent.requested_amount || '',
      source: String(options.source || 'vmq_callback').slice(0, 80),
      evidence: 'vmq:' + String(source.eventId || source.event_id || '').slice(0, 128),
    };
    event(intent, 'settled', {
      order_ref: normalized.order_ref,
      amount: normalized.amount,
      paid_amount: normalized.amount,
      callback_job_id: options.job_id || '',
    });
    prune();
    write();
    return { intent: clone(intent), duplicate: false, created, mismatch: false };
  }
  function tokenForSite(siteId) {
    const site = siteById(siteId);
    const config = site ? sitePayment(site) : normalizePaymentConfig(null);
    return env[config.device_token_env] || env.IH_DEVICE_AGENT_TOKEN || '';
  }
  function summary() {
    load();
    const counts = {};
    for (const intent of state.intents) counts[intent.status] = (counts[intent.status] || 0) + 1;
    return { intents: state.intents.length, tasks: state.tasks.filter(task => task.status === 'queued').length, devices: state.devices.length, counts, storage_healthy: true };
  }
  return {
    createIntent,
    listIntents,
    getIntent: id => clone(findIntent(id)),
    getTask: id => { load(); const task = state.tasks.find(row => row.id === id); return task ? clone(task) : null; },
    dispatchIntent: (id, options) => { load(); return dispatchIntent(findIntent(id), options); },
    settleIntent,
    reconcileIntent,
    recordVmqPayment,
    fulfillIntent,
    cancelIntent,
    registerDevice,
    deviceRendererUrl,
    deviceAdbSerial,
    nextTask,
    deviceResult,
    tokenForSite,
    devices: () => { load(); return clone(state.devices); },
    summary,
  };
}

module.exports = { PaymentError, normalizePaymentConfig, normalizeOriginRecharge, createPaymentService };
