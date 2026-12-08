const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { PaymentError } = require('./payment-service');

const JOB_LIMIT = 300;

class OriginRechargeError extends Error {
  constructor(code, message = code, status = 400) {
    super(message);
    this.name = 'OriginRechargeError';
    this.code = code;
    this.status = status;
  }
}

function clone(value) { return JSON.parse(JSON.stringify(value)); }
function nowIso(now) { return new Date(now()).toISOString(); }
function getPath(value, key) {
  if (!key) return undefined;
  let current = value;
  for (const part of String(key).split('.')) {
    if (!current || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, part)) return undefined;
    current = current[part];
  }
  return current;
}
function pick(payload, root, key) {
  return getPath(root, key) ?? getPath(payload, key);
}
function renderValue(value, vars) {
  if (typeof value === 'string') {
    const exact = value.match(/^\{\{([A-Za-z0-9_]+)\}\}$/);
    if (exact && Object.prototype.hasOwnProperty.call(vars, exact[1])) return vars[exact[1]];
    return value.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (whole, name) =>
      Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : whole);
  }
  if (Array.isArray(value)) return value.map(item => renderValue(item, vars));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = renderValue(item, vars);
    return out;
  }
  return value;
}
function validPayId(value) { return /^[A-Za-z0-9_.:@/-]{1,160}$/.test(String(value || '')); }
// The origin sometimes returns a site-relative cashier path such as
// "/pay/WR.../embed". Resolve it against the order endpoint before the URL is
// validated, stored or opened by the phone.
function absoluteHttpUrl(value, base) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (/^https?:\/\//i.test(text)) return text;
  if (/^\/\//.test(text)) return 'https:' + text;
  try { return new URL(text, base).href; } catch { return text; }
}
// Payment methods change at the origin (alipay was removed, simplehub_alipay
// remains). Try the configured one first, then the methods the origin has been
// known to accept. Only an explicit "method not configured" reply advances to
// the next candidate, so a real rejection is never retried blindly.
function paymentTypeCandidates(config, job) {
  const list = [];
  const add = value => {
    const text = String(value || '').trim();
    if (!text || text.includes('{{') || list.includes(text)) return;
    list.push(text);
  };
  add(config && config.payment_type);
  add(job && job.payment_type);
  const template = config && config.body_template;
  if (template && typeof template === 'object' && !Array.isArray(template)) add(template.payment_type);
  add(job && job.channel);
  add('simplehub_alipay');
  add('alipay');
  add('balance');
  return list;
}
function isUnsupportedPaymentType(response) {
  if (!response || response.ok) return false;
  if (![400, 404, 422, 503].includes(Number(response.status))) return false;
  const json = response.json;
  const message = String(json && typeof json === 'object' ? (json.message || json.msg || json.detail || '') : '').toLowerCase();
  return /method_not_configured|unsupported payment|payment method|invalid payment[ _]?type|payment[ _]?type[^a-z]{0,4}(?:invalid|unsupported)/.test(message);
}
function sanitizeError(error) {
  const text = String(error && error.message ? error.message : error || 'origin recharge failed');
  return text.replace(/(?:Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]').slice(0, 800);
}
function payPageRejection(page) {
  const text = String(page && page.text || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const known = text.match(/(?:商户余额不足|商户不存在|订单不存在|订单已失效|订单失效|未找到订单|请联系商户|支付通道|通道维护|系统维护)[^。！!\n]{0,160}/);
  return known ? known[0].slice(0, 240) : '';
}
function parseTimestamp(value) {
  if (value === undefined || value === null || value === '') return 0;
  if (typeof value === 'number' && Number.isFinite(value)) return value < 100000000000 ? Math.round(value * 1000) : Math.round(value);
  const text = String(value).trim();
  if (/^\d{10,13}$/.test(text)) {
    const number = Number(text);
    return number < 100000000000 ? number * 1000 : number;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : 0;
}
function isExpired(value, at) {
  const timestamp = parseTimestamp(value);
  return timestamp > 0 && timestamp <= at;
}
function isTestJob(job) {
  return job.auto_recovery === false || /^TEST-ORIGIN-/i.test(String(job.pay_id || ''));
}
function looksLikeQr(value) {
  const text = String(value || '').trim();
  return /^(?:alipays?|weixin|https?:\/\/qr\.alipay\.com\/|https?:\/\/.*(?:qrcode|qr\.))/i.test(text);
}
function isOfficialAlipayCheckout(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return false;
    return (url.hostname === 'openapi.alipay.com' && url.pathname === '/gateway.do') ||
      (url.hostname === 'excashier.alipay.com' && url.pathname === '/standard/auth.htm');
  } catch { return false; }
}
function looksLikeImage(value) {
  const text = String(value || '').trim();
  return /^data:image\//i.test(text)
    || /^https?:\/\/[^\s]+\.(?:png|jpe?g|gif|webp|bmp|svg)(?:[?#][^\s]*)?$/i.test(text)
    || /^\/[^\s]+\.(?:png|jpe?g|gif|webp|bmp|svg)(?:[?#][^\s]*)?$/i.test(text);
}
function normalizeQr(value, baseUrl) {
  let text = String(value || '').trim();
  if (!text) return { content: '', image: '' };
  if (/^data:image\//i.test(text)) return { content: '', image: text };
  if (text.length >= 120 && /^[A-Za-z0-9+/=\r\n]+$/.test(text)) {
    return { content: '', image: 'data:image/png;base64,' + text.replace(/\s+/g, '') };
  }
  if (text.startsWith('/') && !text.startsWith('//') && baseUrl) {
    try { text = new URL(text, baseUrl).href; } catch {}
  }
  if (looksLikeImage(text)) return { content: '', image: text };
  return { content: text, image: '' };
}

// ---- Screenshot QR validation -------------------------------------------
// The Alipay cashier paints its QR asynchronously; an early capture is often a
// loading screen with no QR at all. The phone cannot tell the difference and
// reports a hard failure. Decoding the captured PNG on the server lets us keep
// re-capturing until the QR is really visible before anything is dispatched.
let qrTools = null;
let qrToolsTried = false;
let qrToolsError = '';
function loadQrTools() {
  if (qrToolsTried) return qrTools;
  qrToolsTried = true;
  try {
    const { PNG } = require('pngjs');
    const jsQR = require('jsqr');
    qrTools = { PNG, jsQR };
  } catch (error) {
    qrToolsError = error && error.message ? String(error.message) : 'QR decoder unavailable';
    qrTools = null;
  }
  return qrTools;
}
function qrDecoderAvailable() { loadQrTools(); return Boolean(qrTools); }
function qrDecoderError() { return qrToolsError; }
function decodeDataUriImage(value) {
  const text = String(value || '').trim();
  const match = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(text);
  if (!match) return null;
  const tools = loadQrTools();
  if (!tools) return null;
  let image;
  try { image = tools.PNG.sync.read(Buffer.from(match[1].replace(/\s+/g, ''), 'base64')); } catch { return null; }
  if (!image || !image.data || !image.width || !image.height) return null;
  return { image, tools };
}
// Reduce the capture to a fraction of its size so decoding stays fast on a
// small VPS. Returns the text of the first QR found, or ''.
function decodeQrFromScreenshot(value, maxSide = 1600) {
  const parsed = decodeDataUriImage(value);
  if (!parsed) return '';
  const { image, tools } = parsed;
  // Try a downscaled frame first (fast), then the native resolution for small
  // QR codes. jsQR is pure JS, so the second pass is only paid when needed.
  for (const limit of [maxSide, 0]) {
    const step = limit > 0 ? Math.max(1, Math.ceil(Math.max(image.width, image.height) / limit)) : 1;
    const width = Math.floor(image.width / step);
    const height = Math.floor(image.height / step);
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      const sourceRow = y * step * image.width;
      for (let x = 0; x < width; x += 1) {
        const from = (sourceRow + x * step) * 4;
        const to = (y * width + x) * 4;
        data[to] = image.data[from];
        data[to + 1] = image.data[from + 1];
        data[to + 2] = image.data[from + 2];
        data[to + 3] = 255;
      }
    }
    let result = null;
    try { result = tools.jsQR(data, width, height, { inversionAttempts: 'attemptBoth' }); } catch { result = null; }
    if (result && result.data) return String(result.data).trim().slice(0, 4096);
    if (step === 1) break;
  }
  return '';
}
// Does the decoded QR belong to the expected Alipay order? Official checkout
// pages embed the gateway URL in the QR; require the out_trade_no to match so
// an unrelated QR (e.g. the account's own collection code) is never accepted.
function decodedQrMatchesOrder(decoded, payUrl) {
  if (!decoded) return false;
  if (!isOfficialAlipayCheckout(payUrl)) return true;
  let orderNo = '';
  try {
    const url = new URL(payUrl);
    orderNo = url.searchParams.get('out_trade_no') || '';
    // Official Alipay checkout puts the merchant order number inside the
    // URL-encoded biz_content blob, not as a top-level query parameter.
    if (!orderNo) {
      const biz = url.searchParams.get('biz_content');
      if (biz) {
        const parsed = JSON.parse(biz);
        if (parsed && parsed.out_trade_no) orderNo = String(parsed.out_trade_no);
      }
    }
  } catch { orderNo = ''; }
  if (!orderNo) return looksLikeQr(decoded);
  let decodedText = decoded;
  try { decodedText = decodeURIComponent(decoded); } catch {}
  if (decodedText.includes(orderNo)) return true;
  const biz = /biz_content=([^&]+)/.exec(decodedText);
  if (biz) {
    try {
      const json = JSON.parse(decodeURIComponent(biz[1]));
      if (json && json.out_trade_no === orderNo) return true;
    } catch {}
  }
  // Official cashier QR codes are sometimes shortened to qr.alipay.com and
  // carry no out_trade_no. They are still the QR painted by the cashier page,
  // so accept them, but reject any decoded QR that names a different order.
  if (/(?:^https?:\/\/qr\.alipay\.com\/|^alipays:\/\/)/i.test(decodedText)
      && !/out_trade_no/i.test(decodedText)) return true;
  return false;
}

function createOriginRechargeService(options = {}) {
  const stateFile = path.resolve(options.stateFile || path.join(process.cwd(), 'origin-recharge-state.json'));
  const getSites = options.getSites || (() => []);
  const paymentService = options.paymentService;
  const env = options.env || process.env;
  const sleep = typeof options.sleep === 'function' ? options.sleep : (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const now = options.now || Date.now;
  const logger = options.logger || (() => {});
  let state = null;
  const processing = new Set();
  const recovering = new Set();
  let timer = null;

  function emptyState() { return { version: 1, jobs: [], tokens: {} }; }
  function load() {
    if (state) return state;
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      state = parsed && typeof parsed === 'object' ? parsed : emptyState();
    } catch { state = emptyState(); }
    if (!Array.isArray(state.jobs)) state.jobs = [];
    if (!state.tokens || typeof state.tokens !== 'object' || Array.isArray(state.tokens)) state.tokens = {};
    return state;
  }
  function write() {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    const tmp = stateFile + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, stateFile);
  }
  function siteById(siteId) { return getSites().find(site => site.id === siteId) || null; }
  function configFor(site) { return site && site.payment ? site.payment.recharge : null; }
  function event(job, type, data = {}) {
    job.events = Array.isArray(job.events) ? job.events : [];
    job.events.push({ at: nowIso(now), type, ...data });
    job.events = job.events.slice(-50);
    job.updated_at = nowIso(now);
  }
  function prune() {
    state.jobs = state.jobs.sort((a, b) => String(b.updated_at || b.created_at).localeCompare(String(a.updated_at || a.created_at))).slice(0, JOB_LIMIT);
  }
  function findJob(id) {
    load();
    const job = state.jobs.find(row => row.id === id);
    if (!job) throw new OriginRechargeError('ORIGIN_RECHARGE_NOT_FOUND', 'Origin recharge job not found', 404);
    return job;
  }
  function list(siteId, limit = 50) {
    load();
    return state.jobs
      .filter(job => !siteId || job.site_id === siteId)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .slice(0, Math.max(1, Math.min(Number(limit) || 50, 200)))
      .map(job => {
        const copy = clone(job);
        if (copy.qr_content) copy.qr_content = String(copy.qr_content).slice(0, 120);
        if (copy.qr_image_data) copy.qr_image_data = 'data:image/png;base64,...';
        if (copy.task_id && paymentService && typeof paymentService.getTask === 'function') {
          const task = paymentService.getTask(copy.task_id);
          if (task) {
            copy.task_status = task.status;
            copy.task_message = String(task.message || '').slice(0, 300);
          }
        }
        return copy;
      });
  }
  function tokenFor(siteId) {
    load();
    const site = siteById(siteId);
    const config = configFor(site);
    const cached = state.tokens[siteId] && state.tokens[siteId].access_token;
    return cached || (config && env[config.token_env]) || '';
  }
  function refreshConfigured(siteId) {
    const site = siteById(siteId);
    const config = configFor(site);
    return Boolean((state.tokens[siteId] && state.tokens[siteId].refresh_token) || (config && config.refresh_token_env && env[config.refresh_token_env]));
  }
  async function request(url, options, timeout) {
    const maxBytes = Number(options && options.maxBytes) || 1024 * 1024;
    const fetchOptions = { ...options };
    delete fetchOptions.maxBytes;
    const response = await fetchImpl(url, {
      ...fetchOptions,
      redirect: 'follow',
      signal: AbortSignal.timeout(timeout),
    });
    const text = await response.text();
    if (text.length > maxBytes) throw new OriginRechargeError('ORIGIN_RESPONSE_TOO_LARGE');
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return {
      status: response.status,
      ok: response.ok,
      url: response.url,
      text,
      json,
      contentType: response.headers && response.headers.get ? response.headers.get('content-type') || '' : '',
    };
  }
  async function refreshAccessToken(site, config) {
    if (!config.refresh_url) throw new OriginRechargeError('ORIGIN_REFRESH_URL_MISSING', 'Origin refresh URL is not configured', 409);
    const current = state.tokens[site.id] || {};
    const refreshToken = current.refresh_token || (config.refresh_token_env ? env[config.refresh_token_env] : '');
    if (!refreshToken) throw new OriginRechargeError('ORIGIN_REFRESH_TOKEN_MISSING', 'Origin refresh token is not configured', 409);
    const response = await request(config.refresh_url, {
      method: 'POST',
      headers: { ...(config.headers || {}), 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ refresh_token: refreshToken }),
    }, config.timeout_ms);
    if (!response.ok || !response.json) throw new OriginRechargeError('ORIGIN_AUTH_REFRESH_FAILED', 'Origin token refresh failed HTTP ' + response.status, 502);
    const root = response.json.data && typeof response.json.data === 'object' ? response.json.data : response.json;
    const access = String(root.access_token || '').trim();
    if (!access) throw new OriginRechargeError('ORIGIN_AUTH_REFRESH_FAILED', 'Origin token refresh returned no access token', 502);
    const expiresIn = Number(root.expires_in);
    state.tokens[site.id] = {
      access_token: access,
      refresh_token: String(root.refresh_token || refreshToken),
      expires_at: Number.isFinite(expiresIn) && expiresIn > 0 ? now() + expiresIn * 1000 : 0,
      updated_at: nowIso(now),
    };
    write();
    return access;
  }
  function browserHeaders(extra) {
    return {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      ...extra,
    };
  }
  function adbRendererUrl(config) {
    // When the phone advertises an adb tunnel, screenshots are produced by the
    // local sidecar (adb connect -> am start -> screencap -> adb pull). A
    // loopback URL in the site config is honoured; anything else (an old
    // external browser renderer) is ignored in favour of the local sidecar.
    const configured = String(config.auto_screenshot_url || '').trim();
    if (/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(configured)) return configured;
    return String(env.IH_ADB_RENDERER_URL || 'http://127.0.0.1:18090/shot').trim();
  }
  async function requestAutoScreenshot(config, vars, overrideUrl, adbSerial) {
    const url = String(overrideUrl || config.auto_screenshot_url || '').trim();
    if (!/^https?:\/\//i.test(url)) throw new OriginRechargeError('ORIGIN_SCREENSHOT_URL_INVALID', 'Auto screenshot URL is invalid', 409);
    const headers = browserHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' });
    const token = config.auto_screenshot_token || (config.auto_screenshot_token_env ? env[config.auto_screenshot_token_env] : '');
    if (token) headers.Authorization = 'Bearer ' + token;
    const body = {
      url: vars.payUrl,
      selector: config.auto_screenshot_selector || '',
      pay_url: vars.payUrl,
      origin_order_ref: vars.originRef || '',
      amount: vars.amount || '',
      format: 'png',
    };
    // Optional follow-up tap (fractions of the screen) for multi-step pay pages.
    const tapX = Number(config.auto_screenshot_tap_x);
    const tapY = Number(config.auto_screenshot_tap_y);
    if (Number.isFinite(tapX) && Number.isFinite(tapY) && tapX > 0 && tapX < 1 && tapY > 0 && tapY < 1) {
      body.tap = { x: tapX, y: tapY, wait_ms: 3000 };
    }
    // Only sent to our local adb sidecar. The phone's tunnel endpoint may move
    // whenever its FRP client switches servers, so it is reported by the phone
    // on every registration/heartbeat instead of living in server config.
    if (adbSerial) body.serial = adbSerial;
    const SCREENSHOT_MAX_BYTES = 16 * 1024 * 1024;
    const response = await request(url, { method: 'POST', headers, body: JSON.stringify(body), maxBytes: SCREENSHOT_MAX_BYTES }, Math.max(config.timeout_ms || 20000, 30000));
    if (!response.ok) throw new OriginRechargeError('ORIGIN_SCREENSHOT_HTTP_' + response.status, 'Auto screenshot renderer HTTP ' + response.status, 502);
    let image = '';
    if (response.json && typeof response.json === 'object') {
      image = String(response.json.image || response.json.data_url || (response.json.data && (response.json.data.image || response.json.data.data_url)) || '').trim();
    }
    if (!image) image = String(response.text || '').trim();
    if (!/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i.test(image) || image.length > SCREENSHOT_MAX_BYTES) {
      throw new OriginRechargeError('ORIGIN_SCREENSHOT_INVALID', 'Auto screenshot renderer did not return a valid inline image', 502);
    }
    return image;
  }
  function authHeaders(token, config) {
    return browserHeaders({
      ...((config && config.headers) || {}),
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Accept-Language': 'zh-CN',
      Authorization: 'Bearer ' + token,
    });
  }
  function resolveAmount(job, config) {
    // The customer's actual paid amount is the base. `amount` is only a
    // compatibility fallback for old jobs created before paid_amount existed.
    let amount = Number(job.paid_amount || job.amount);
    if (config.amount_mode === 'fixed') amount = Number(config.fixed_amount);
    else {
      if (config.amount_mode === 'requested') {
        amount = Number(job.requested_amount);
        if (!Number.isFinite(amount) || amount <= 0) {
          throw new OriginRechargeError('VMQ_REQUESTED_AMOUNT_MISSING', 'VMQ original order amount is missing; cannot calculate the origin recharge without it', 422);
        }
      }
      amount = amount * config.amount_multiplier;
    }
    if (config.min_amount && amount < Number(config.min_amount)) {
      throw new OriginRechargeError('ORIGIN_AMOUNT_TOO_SMALL', 'Origin recharge amount ' + amount.toFixed(2) + ' is below the configured minimum ' + config.min_amount);
    }
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) {
      throw new OriginRechargeError('ORIGIN_AMOUNT_INVALID', 'Origin recharge amount is invalid');
    }
    return amount.toFixed(2);
  }
  function responseRoot(json) {
    return json && json.data && typeof json.data === 'object' && !Array.isArray(json.data) ? json.data : json;
  }
  function responseCode(json) {
    return json && typeof json === 'object' && Object.prototype.hasOwnProperty.call(json, 'code') ? Number(json.code) : null;
  }
  function responseOk(json) {
    const code = responseCode(json);
    return code === null || code === 0 || code === 200;
  }
  function responseMessage(json, fallback) {
    if (!json || typeof json !== 'object') return fallback;
    return String(json.message || json.msg || json.detail || fallback).slice(0, 500);
  }
  async function run(job) {
    load();
    const site = siteById(job.site_id);
    if (!site) throw new OriginRechargeError('ORIGIN_SITE_NOT_FOUND', 'Site not found', 404);
    const config = configFor(site);
    if (!config || !config.enabled) throw new OriginRechargeError('ORIGIN_RECHARGE_DISABLED', 'Original-site recharge is disabled', 409);
    if (!paymentService) throw new OriginRechargeError('ORIGIN_PAYMENT_SERVICE_MISSING', 'Payment service is unavailable', 503);
    job.status = 'running';
    job.attempts = Number(job.attempts || 0) + 1;
    job.error = '';
    event(job, 'started', { attempt: job.attempts });
    write();

    const amount = resolveAmount(job, config);
    job.request_amount = amount;
    const vars = {
      amount: Number(amount),
      amount_text: amount,
      pay_id: job.pay_id,
      site_id: job.site_id,
      currency: 'CNY',
      channel: job.channel || 'alipay',
      now: nowIso(now),
    };

    // Reuse an origin order created by an earlier attempt. The original site has
    // no idempotency key we can rely on, so a retry after QR parsing or phone
    // dispatch failed must never create a second real order.
    let originRef = String(job.origin_order_ref || '').trim();
    let originOrderId = String(job.origin_order_id || '').trim();
    let payUrl = String(job.pay_url || '').trim();
    let qrContent = String(job.qr_content || '').trim();
    let qrImageUrl = String(job.qr_image_data || '').trim();
    let xpayOrderId = String(job.xpay_order_id || '').trim();
    let expiresAt = String(job.expires_at || '').trim();
    let intentAmount = String(job.pay_amount || '').trim();

    if (!originRef) {
      // The auto-screenshot path needs the phone to open + screenshot the order
      // within its ~1 minute lifetime. If the phone agent is offline, hold the
      // job instead of creating an order that would expire unused (this was the
      // cause of "screenshot taken from the site page but nothing paid").
      const usesDevice = config.auto_screenshot === true
        && site.payment && site.payment.default_execution === "qr_open_device";
      if (usesDevice && !deviceOnlineNow(site, config)) {
        throw new OriginRechargeError("ORIGIN_DEVICE_OFFLINE", "Phone agent is offline; holding before creating an expiring origin order", 503);
      }
      let token = tokenFor(site.id);
      if (!token) throw new OriginRechargeError('ORIGIN_TOKEN_MISSING', 'Origin access token is not configured', 409);
      const candidates = paymentTypeCandidates(config, job);
      let response = null;
      let lastMethodError = '';
      let refreshed = false;
      for (let attempt = 0; attempt < candidates.length; attempt += 1) {
        const paymentType = candidates[attempt];
        const body = renderValue(config.body_template, { ...vars, payment_type: paymentType });
        if (body && typeof body === 'object' && !Array.isArray(body)
          && Object.prototype.hasOwnProperty.call(body, 'payment_type')) {
          body.payment_type = paymentType;
        }
        const payload = JSON.stringify(body);
        response = await request(config.url, { method: 'POST', headers: authHeaders(token, config), body: payload }, config.timeout_ms);
        if (response.status === 401 && !refreshed) {
          refreshed = true;
          token = await refreshAccessToken(site, config);
          response = await request(config.url, { method: 'POST', headers: authHeaders(token, config), body: payload }, config.timeout_ms);
        }
        if (response.ok && response.json && responseOk(response.json)) {
          job.payment_type = paymentType;
          break;
        }
        if (isUnsupportedPaymentType(response) && attempt + 1 < candidates.length) {
          lastMethodError = responseMessage(response.json, 'Origin payment method not configured');
          event(job, 'origin_payment_type_fallback', {
            from: paymentType,
            to: candidates[attempt + 1],
            message: lastMethodError,
          });
          write();
          continue;
        }
        if (!response.ok || !response.json) {
          throw new OriginRechargeError('ORIGIN_ORDER_HTTP_' + response.status, responseMessage(response.json, 'Origin order HTTP ' + response.status), 502);
        }
        throw new OriginRechargeError('ORIGIN_ORDER_REJECTED', responseMessage(response.json, 'Origin order rejected'), 502);
      }
      if (!response || !response.ok || !response.json || !responseOk(response.json)) {
        const status = response ? response.status : 0;
        throw new OriginRechargeError('ORIGIN_ORDER_HTTP_' + status, lastMethodError || 'No supported origin payment method', 502);
      }
      const root = responseRoot(response.json);
      originRef = String(pick(response.json, root, config.order_ref_path) || '').trim();
      if (!originRef) throw new OriginRechargeError('ORIGIN_ORDER_REF_MISSING', 'Origin order response has no order reference', 502);
      originOrderId = String(pick(response.json, root, config.order_id_path) || '').trim();
      payUrl = absoluteHttpUrl(pick(response.json, root, config.pay_url_path), config.url);
      if (payUrl && !/^https?:\/\//i.test(payUrl)) throw new OriginRechargeError('ORIGIN_PAY_URL_INVALID', 'Origin pay URL is not HTTP(S)', 502);
      qrContent = String(pick(response.json, root, config.qr_content_path) || pick(response.json, root, config.qr_scheme_path) || '').trim();
      qrImageUrl = String(pick(response.json, root, config.qr_image_path) || '').trim();
      if (isOfficialAlipayCheckout(qrContent)) qrContent = '';
      if (isOfficialAlipayCheckout(qrImageUrl)) qrImageUrl = '';
      const orderQr = normalizeQr(qrContent, payUrl);
      if (orderQr.content) qrContent = orderQr.content;
      if (orderQr.image) {
        qrImageUrl = qrImageUrl || orderQr.image;
        qrContent = '';
      }
      const orderImage = normalizeQr(qrImageUrl, payUrl);
      if (orderImage.image) qrImageUrl = orderImage.image;
      else if (!qrContent && orderImage.content) qrContent = orderImage.content;
      expiresAt = String(pick(response.json, root, config.expires_at_path) || '').trim();
      const paidAmount = pick(response.json, root, config.pay_amount_path);
      intentAmount = Number.isFinite(Number(paidAmount)) && Number(paidAmount) > 0 ? Number(paidAmount).toFixed(2) : amount;
      job.origin_order_ref = originRef;
      job.origin_order_id = originOrderId;
      job.pay_url = payUrl;
      job.qr_content = qrContent;
      job.qr_image_data = qrImageUrl;
      job.expires_at = expiresAt;
      job.pay_amount = intentAmount;
      event(job, 'origin_order_created', { origin_order_ref: originRef, amount });
      write();
    }

    // Fast retry after a phone-side failure: the origin order is still live and
    // unpaid, so re-run the screenshot + dispatch against the SAME order rather
    // than spending merchant balance on a new one. Set by the recovery loop.
    let repush = false;
    if (job.repush === true && payUrl && originRef) {
      repush = true;
      delete job.repush;
      job.intent_id = job.intent_id || '';
    }
    if (isOfficialAlipayCheckout(payUrl)) {
      if (isOfficialAlipayCheckout(qrContent)) qrContent = '';
      if (isOfficialAlipayCheckout(qrImageUrl)) qrImageUrl = '';
      if (!qrContent && !qrImageUrl || repush) {
        const targetDeviceId = site.payment && site.payment.device_id;
        const deviceAdbSerial = paymentService && typeof paymentService.deviceAdbSerial === 'function'
          ? paymentService.deviceAdbSerial(targetDeviceId)
          : '';
        const deviceRenderer = paymentService && typeof paymentService.deviceRendererUrl === 'function'
          ? paymentService.deviceRendererUrl(targetDeviceId)
          : '';
        if ((config.auto_screenshot || repush) && (deviceAdbSerial || config.auto_screenshot_url || deviceRenderer)) {
          try {
            const rendererUrl = deviceAdbSerial
              ? adbRendererUrl(config)
              : (deviceRenderer || config.auto_screenshot_url);
            // Capture, then (optionally) verify a QR is really visible before
            // dispatching. Repeat a few times because the cashier renders its
            // QR asynchronously; this avoids the phone "failed" round trip.
            // A site can only demand a verified QR when the decoder is present;
            // otherwise every capture would look empty and the job would fail
            // forever. Surface a clear warning and use the old dispatch path.
            const requireQr = config.auto_screenshot_require_qr === true && qrDecoderAvailable();
            if (config.auto_screenshot_require_qr === true && !requireQr) {
              event(job, 'auto_screenshot_qr_decoder_missing', { message: qrDecoderError() });
            }
            const maxAttempts = requireQr ? Math.max(1, Number(config.auto_screenshot_attempts) || 4) : 1;
            const intervalMs = Math.max(1000, Number(config.auto_screenshot_interval_ms) || 4000);
            let shot = '';
            let qrDecoded = '';
            for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
              shot = await requestAutoScreenshot(
                config,
                { payUrl, originRef, amount: intentAmount },
                rendererUrl,
                deviceAdbSerial
              );
              if (!shot || !requireQr) break;
              qrDecoded = decodeQrFromScreenshot(shot);
              if (decodedQrMatchesOrder(qrDecoded, payUrl)) break;
              event(job, 'auto_screenshot_no_qr', { attempt, attempts: maxAttempts, decoded: Boolean(qrDecoded) });
              write();
              if (attempt < maxAttempts) await sleep(intervalMs);
              else qrDecoded = '';
            }
            // The phone agent scans the screenshot itself. Server side QR decoding is
            // an optional safety check, not a prerequisite for dispatch: some Android
            // screenshots are valid but too compressed or dark for jsqr. If decoding
            // produced a QR for another order, keep rejecting it; only an empty decode
            // may fall back to phone side scanning.
            const qrWasDecoded = Boolean(qrDecoded);
            const qrBelongsToOrder = !requireQr || !qrWasDecoded || decodedQrMatchesOrder(qrDecoded, payUrl);
            if (shot && qrBelongsToOrder) {
              const intentOrderRef = ('origin:' + String(originRef || '')).slice(0, 160);
              const created = paymentService.createIntent(site.id, {
                adapter: 'generic',
                order_ref: intentOrderRef,
                amount: intentAmount || amount,
                currency: 'CNY',
                channel: job.channel || 'alipay',
                qr_image_url: shot,
                // Keep the cashier URL as a fallback: if the phone cannot decode
                // the screenshot it can still open the page and read the QR.
                pay_url: payUrl,
                // With a verified QR the phone can launch straight into the
                // cashier from the decoded content, skipping its own decode.
                qr_content: requireQr ? qrDecoded : '',
                expires_at: expiresAt,
                metadata: { vmq_pay_id: job.pay_id, origin_order_ref: originRef, origin_order_id: originOrderId, requested_amount: amount, recharge_job_id: job.id, qr_source: 'auto_screenshot', qr_verified: requireQr ? true : undefined },
              }, { source: 'origin_recharge' });
              let intent = created.intent;
              if (site.payment.auto_dispatch && !intent.task_id && ['normalized', 'awaiting_user_approval', 'needs_review'].includes(intent.status)) {
                const configuredExecution = site.payment.default_execution;
                const execution = ['qr_open_device', 'qr_display', 'browser_assist', 'notification_settle'].includes(configuredExecution) ? configuredExecution : 'qr_open_device';
                intent = paymentService.dispatchIntent(intent.id, { execution, device_id: site.payment.device_id || undefined });
              }
              job.status = intent.task_id ? 'completed' : 'awaiting_dispatch';
              job.intent_id = intent.id;
              job.task_id = intent.task_id || '';
              job.origin_order_ref = originRef;
              job.origin_order_id = originOrderId;
              job.pay_amount = intentAmount;
              job.pay_url = payUrl;
              job.qr_content = '';
              job.qr_image_url = 'data:image/png;base64,...';
              job.recovery_status = 'manual';
              job.next_recovery_at = 0;
              event(job, 'auto_screenshot_dispatched', { intent_id: intent.id, task_id: job.task_id, amount: intentAmount, auto: true, qr_verified: requireQr ? qrWasDecoded : false, qr_decode_fallback: requireQr && !qrWasDecoded });
              prune();
              write();
              return clone(job);
            }
            if (shot && requireQr) {
              throw new OriginRechargeError('ORIGIN_SCREENSHOT_NO_QR', 'No scannable QR in the phone screenshot after ' + maxAttempts + ' attempts', 502);
            }
          } catch (error) {
            event(job, 'auto_screenshot_failed', { message: sanitizeError(error) });
            // A verified-QR site must not silently park the job: surface it as
            // a retryable failure so the recovery loop can try again soon.
            if (error && error.code === 'ORIGIN_SCREENSHOT_NO_QR') throw error;
          }
        }
        job.status = 'awaiting_qr_image';
        job.qr_content = '';
        job.qr_image_data = '';
        job.error_code = '';
        job.next_recovery_at = 0;
        job.recovery_status = 'manual';
        event(job, 'awaiting_qr_image', { origin_order_ref: originRef, amount: intentAmount });
        write();
        return clone(job);
      }
    }
    if (!qrContent && !qrImageUrl) {
      if (!payUrl) throw new OriginRechargeError('ORIGIN_QR_MISSING', 'Origin order has no QR code and no pay URL', 502);
      const page = await request(payUrl, { method: 'GET', headers: browserHeaders({ Accept: 'text/html,application/xhtml+xml' }) }, config.timeout_ms);
      if (!page.ok) throw new OriginRechargeError('ORIGIN_PAY_PAGE_HTTP_' + page.status, 'Origin pay page HTTP ' + page.status, 502);
      const rejection = payPageRejection(page);
      if (rejection) throw new OriginRechargeError('ORIGIN_PAY_PAGE_REJECTED', 'Origin pay page rejected the order: ' + rejection, 502);
      if (!qrContent && !qrImageUrl) {
        const pageContentType = String(page.contentType || '').toLowerCase();
        const pageText = String(page.text || '').trim();
        if (pageContentType.startsWith('image/') || looksLikeImage(page.url)) qrImageUrl = page.url;
        else if (looksLikeQr(page.url)) qrContent = page.url;
        else if (pageText.length > 0 && pageText.length <= 4096 && looksLikeQr(pageText)) qrContent = pageText;
      }
      if (config.pay_page_qr_regex) {
        let pageMatch = null;
        try { pageMatch = String(page.text || '').match(new RegExp(config.pay_page_qr_regex)); } catch {}
        const pageQr = String(pageMatch && (pageMatch[1] || pageMatch[0]) || '').trim();
        if (pageQr) {
          const pageQrValue = normalizeQr(pageQr, page.url);
          if (pageQrValue.image) qrImageUrl = pageQrValue.image;
          else if (pageQrValue.content) qrContent = pageQrValue.content;
        }
      }
      if (qrContent || qrImageUrl) {
        job.qr_content = qrContent;
        job.qr_image_data = qrImageUrl;
        write();
      }
      let match = null;
      try { match = page.url.match(new RegExp(config.qr_api_order_id_regex)); } catch {}
      if (!match) {
        try { match = String(page.text || '').match(new RegExp(config.qr_api_order_id_regex)); } catch {}
      }
      xpayOrderId = String(match && match[1] ? match[1] : '').trim();
      if (!qrContent && !qrImageUrl) {
        // Some cashiers redirect straight to the QR URL or to a QR image.
        if (looksLikeQr(payUrl)) qrContent = payUrl;
        else if (looksLikeImage(payUrl)) qrImageUrl = payUrl;
        else if (!config.qr_api_url) throw new OriginRechargeError('ORIGIN_QR_API_URL_MISSING', 'QR API URL is not configured', 409);
        else {
          if (!xpayOrderId) throw new OriginRechargeError('ORIGIN_PAY_ORDER_ID_MISSING', 'Cannot find the cashier order ID from the pay page URL', 502);
          const qrBody = renderValue(config.qr_api_body_template, { ...vars, xpay_order_id: xpayOrderId, cashier_order_id: xpayOrderId, origin_order_ref: originRef });
          const qrResponse = await request(config.qr_api_url, {
            method: 'POST',
            headers: browserHeaders({ 'Content-Type': 'application/json', Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' }),
            body: JSON.stringify(qrBody),
          }, config.timeout_ms);
          if (!qrResponse.ok || !qrResponse.json || !responseOk(qrResponse.json)) {
            throw new OriginRechargeError('ORIGIN_QR_API_FAILED', responseMessage(qrResponse.json, 'QR API HTTP ' + qrResponse.status), 502);
          }
          const qrRoot = responseRoot(qrResponse.json);
          qrContent = String(pick(qrResponse.json, qrRoot, config.qr_api_qrcode_path) || pick(qrResponse.json, qrRoot, config.qr_api_scheme_path) || '').trim();
          qrImageUrl = String(pick(qrResponse.json, qrRoot, config.qr_api_qrcode_data_path) || '').trim();
          const apiQr = normalizeQr(qrContent, payUrl);
          if (apiQr.content) qrContent = apiQr.content;
          if (apiQr.image) {
            qrImageUrl = qrImageUrl || apiQr.image;
            qrContent = '';
          }
          const apiImage = normalizeQr(qrImageUrl, payUrl);
          if (apiImage.image) qrImageUrl = apiImage.image;
          else if (!qrContent && apiImage.content) qrContent = apiImage.content;
        }
      }
      job.xpay_order_id = xpayOrderId;
      job.qr_content = qrContent;
      job.qr_image_data = qrImageUrl;
      write();
    }
    if (!qrContent && !qrImageUrl) throw new OriginRechargeError('ORIGIN_QR_MISSING', 'Origin order response has no QR code or pay URL', 502);
    if (!intentAmount) intentAmount = amount;

    const intentOrderRef = ('origin:' + originRef).slice(0, 160);
    let intent = null;
    if (job.intent_id) {
      try { intent = paymentService.getIntent(job.intent_id); } catch { intent = null; }
    }
    if (!intent) {
      const created = paymentService.createIntent(site.id, {
        adapter: site.payment.adapter || 'generic',
        order_ref: intentOrderRef,
        amount: intentAmount,
        currency: 'CNY',
        channel: job.channel || 'alipay',
        qr_content: qrContent,
        qr_image_url: qrImageUrl,
        pay_url: payUrl,
        expires_at: expiresAt,
        metadata: {
          vmq_pay_id: job.pay_id,
          origin_order_ref: originRef,
          origin_order_id: originOrderId,
          xpay_order_id: xpayOrderId,
          requested_amount: amount,
          recharge_job_id: job.id,
        },
      }, { source: 'origin_recharge' });
      intent = created.intent;
      job.intent_id = intent.id;
      write();
    }
    if (site.payment.auto_dispatch && !intent.task_id && ['normalized', 'awaiting_user_approval', 'needs_review'].includes(intent.status)) {
      const configuredExecution = site.payment.default_execution;
      const execution = ['qr_open_device', 'qr_display', 'browser_assist', 'notification_settle'].includes(configuredExecution)
        ? configuredExecution
        : 'qr_open_device';
      intent = paymentService.dispatchIntent(intent.id, {
        execution,
        device_id: site.payment.device_id || undefined,
      });
    }
    job.status = intent.task_id ? 'completed' : 'awaiting_dispatch';
    job.intent_id = intent.id;
    job.task_id = intent.task_id || '';
    job.origin_order_ref = originRef;
    job.origin_order_id = originOrderId;
    job.xpay_order_id = xpayOrderId;
    job.pay_amount = intentAmount;
    job.pay_url = payUrl;
    job.qr_content = qrContent;
    job.qr_image_data = qrImageUrl;
    job.qr_image_url = qrImageUrl ? 'data:image/png;base64,...' : '';
    event(job, 'completed', { intent_id: intent.id, task_id: job.task_id, origin_order_ref: originRef, amount: intentAmount });
    prune();
    write();
    return clone(job);
  }
  function originStatusUrl(config, job) {
    if (!config || !job || !job.origin_order_id) return "";
    const template = String(config.status_url || "").trim();
    if (template) {
      return template
        .replace(/\{\{order_id\}\}/g, encodeURIComponent(job.origin_order_id))
        .replace(/\{\{order_ref\}\}/g, encodeURIComponent(job.origin_order_ref || ""));
    }
    return String(config.url || "").replace(/\/+$/, "") + "/" + encodeURIComponent(job.origin_order_id);
  }

  /**
   * Ask the original site for the real state of one recharge order. The origin
   * never notifies us, so without this check a paid order stays "expired" in our
   * own state file.
   */
  async function verifyOrigin(jobId) {
    load();
    const job = findJob(jobId);
    if (!job) throw new OriginRechargeError("ORIGIN_RECHARGE_NOT_FOUND", "Origin recharge job not found", 404);
    if (!job.origin_order_id) throw new OriginRechargeError("ORIGIN_ORDER_MISSING", "This job has no origin order id yet", 409);
    const site = siteById(job.site_id);
    const config = configFor(site);
    if (!config || !config.enabled) throw new OriginRechargeError("ORIGIN_RECHARGE_DISABLED", "Original-site recharge is disabled", 409);
    const url = originStatusUrl(config, job);
    let token = tokenFor(site.id);
    if (!token) throw new OriginRechargeError("ORIGIN_TOKEN_MISSING", "Origin access token is not configured", 409);
    let response = await request(url, { method: "GET", headers: authHeaders(token, config) }, config.timeout_ms);
    if (response.status === 401) {
      token = await refreshAccessToken(site, config);
      response = await request(url, { method: "GET", headers: authHeaders(token, config) }, config.timeout_ms);
    }
    if (!response.ok || !response.json) {
      throw new OriginRechargeError("ORIGIN_STATUS_FAILED", "Origin order status failed HTTP " + response.status, 502);
    }
    const root = responseRoot(response.json);
    const status = String(root.status || "").toUpperCase().slice(0, 40);
    const previous = job.origin_status || "";
    job.origin_status = status;
    job.origin_status_at = nowIso(now);
    if (root.paid_at) job.origin_paid_at = String(root.paid_at).slice(0, 40);
    if (root.completed_at) job.origin_completed_at = String(root.completed_at).slice(0, 40);
    const originAmount = Number(root.amount);
    if (Number.isFinite(originAmount) && originAmount > 0) job.origin_paid_amount = originAmount.toFixed(2);
    if (status === "COMPLETED" && previous !== "COMPLETED") {
      event(job, "origin_completed", {
        origin_order_id: job.origin_order_id,
        paid_at: job.origin_paid_at || "",
        amount: job.origin_paid_amount || "",
      });
    }
    write();
    if (status === "COMPLETED" && job.intent_id) {
      try {
        paymentService.reconcileIntent(job.intent_id, {
          order_ref: job.origin_order_ref || "",
          amount: job.origin_paid_amount || job.pay_amount || job.paid_amount || job.amount,
          source: "origin_verify",
          evidence: "origin order " + job.origin_order_id + " " + status,
        });
      } catch (error) {
        event(job, "origin_reconcile_failed", { message: sanitizeError(error) });
        write();
      }
    }
    return clone(job);
  }

  /** Poll a few recent orders so a paid recharge never stays mislabelled. */
  async function syncStatuses(limit = 3) {
    load();
    const cutoff = now() - 6 * 60 * 60 * 1000;
    const targets = state.jobs
      .filter(job => job.origin_order_id)
      .filter(job => !["COMPLETED", "EXPIRED", "CLOSED", "REFUNDED"].includes(job.origin_status || ""))
      .filter(job => parseTimestamp(job.created_at) >= cutoff)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .slice(0, Math.max(1, Math.min(Number(limit) || 3, 10)));
    let checked = 0;
    for (const job of targets) {
      try { await verifyOrigin(job.id); checked += 1; } catch (error) { /* origin offline is not fatal */ }
    }
    return checked;
  }

  function enqueue(input = {}) {
    load();
    const siteId = String(input.site_id || input.siteId || '').trim();
    const payId = String(input.pay_id || input.payId || '').trim();
    const requestedAmount = Number(input.requested_amount ?? input.requestedAmount);
    const paidAmount = Number(input.paid_amount ?? input.paidAmount ?? input.amount);
    const amount = Number(input.amount ?? paidAmount);
    const site = siteById(siteId);
    if (!site) throw new OriginRechargeError('ORIGIN_SITE_NOT_FOUND', 'Site not found', 404);
    const config = configFor(site);
    if (!config || !config.enabled) return null;
    if (!validPayId(payId)) throw new OriginRechargeError('ORIGIN_PAY_ID_INVALID', 'Invalid payment reference');
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(paidAmount) || paidAmount <= 0) {
      throw new OriginRechargeError('ORIGIN_AMOUNT_INVALID', 'Invalid payment amount');
    }
    const existing = state.jobs.find(job => job.site_id === siteId && job.pay_id === payId);
    if (existing) return { job: clone(existing), duplicate: true };
    const job = {
      id: crypto.randomUUID(),
      site_id: siteId,
      pay_id: payId,
      vmq_intent_id: String(input.vmq_intent_id || input.vmqIntentId || '').slice(0, 64),
      amount: Number(amount).toFixed(2),
      paid_amount: Number(paidAmount).toFixed(2),
      requested_amount: Number.isFinite(requestedAmount) && requestedAmount > 0 ? requestedAmount.toFixed(2) : '',
      amount_source: String(input.amount_source || (input.paid_amount !== undefined || input.paidAmount !== undefined ? 'vmq_paid' : 'manual')).slice(0, 40),
      channel: String(input.channel || 'alipay').slice(0, 40),
      auto_recovery: input.auto_recovery !== false,
      status: 'queued',
      attempts: 0,
      created_at: nowIso(now),
      updated_at: nowIso(now),
      events: [],
    };
    event(job, 'queued', { amount: job.amount, paid_amount: job.paid_amount, requested_amount: job.requested_amount, pay_id: payId });
    state.jobs.unshift(job);
    prune();
    write();
    return { job: clone(job), duplicate: false };
  }
  function jobIntent(job) {
    if (!job.intent_id || !paymentService) return null;
    try { return paymentService.getIntent(job.intent_id); } catch { return null; }
  }
  function jobTask(job) {
    if (!job.task_id || !paymentService || typeof paymentService.getTask !== 'function') return null;
    try { return paymentService.getTask(job.task_id); } catch { return null; }
  }
  function scheduleRecovery(job, config, status) {
    const attempts = Number(job.recovery_attempts || 0);
    const factor = Math.min(2 ** Math.min(attempts, 5), 8);
    const delay = Math.min(config.recovery_max_interval_ms, config.recovery_interval_ms * factor);
    job.recovery_status = status;
    job.last_recovery_at = nowIso(now);
    job.next_recovery_at = now() + delay;
    event(job, 'recovery_scheduled', { status, delay_ms: delay, next_recovery_at: job.next_recovery_at });
  }
  // Is the target phone agent online right now? Used before creating a
  // time-limited origin order so we never create an order that will expire
  // unused while the phone is unreachable (the order lives ~1 minute and the
  // phone must screenshot it immediately).
  function deviceOnlineNow(site, config) {
    if (!paymentService || typeof paymentService.devices !== "function") return true;
    const devices = paymentService.devices();
    // No device registered at all: nothing to be "offline". Do not block, so
    // manual / not-yet-paired setups keep working (the screenshot step will
    // simply fall through to awaiting a manual QR as before).
    if (!devices.length) return true;
    const wanted = (site.payment && site.payment.device_id) || "";
    const windowMs = (config && config.recovery_device_online_ms) || 120000;
    const at = now();
    const candidates = wanted ? devices.filter(d => d.id === wanted) : devices;
    if (!candidates.length) return true;
    return candidates.some(device => {
      const seen = parseTimestamp(device.last_seen_at);
      return seen > 0 && at - seen <= windowMs;
    });
  }
  function deviceIsOnline(site, job, config) {
    if (!config.recovery_require_device_online) return true;
    if (!paymentService || typeof paymentService.devices !== 'function') return true;
    if (site.payment && site.payment.default_execution && site.payment.default_execution !== 'qr_open_device') return true;
    const devices = paymentService.devices();
    if (!devices.length) return false;
    let wanted = site.payment && site.payment.device_id || '';
    const task = jobTask(job);
    if (!wanted && task) wanted = task.device_id || '';
    const at = now();
    return devices.some(device => {
      if (wanted && device.id !== wanted) return false;
      const seen = parseTimestamp(device.last_seen_at);
      return seen > 0 && at - seen <= config.recovery_device_online_ms;
    });
  }
  // Minimum settle time after a phone task failure before re-opening the
  // cashier page. Gives the agent a moment in case the failure was a race.
  function configFastFailDelayMs(config) {
    return Number(config && config.fastfail_delay_ms) > 0 ? Number(config.fastfail_delay_ms) : 5000;
  }
  function isRecoveryEligible(job, at, config) {
    if (!['failed', 'completed', 'awaiting_dispatch'].includes(job.status)) return false;
    if (job.auto_recovery !== true) return false;
    if (['exhausted', 'expired'].includes(job.recovery_status)) return false;
    const intent = jobIntent(job);
    if (intent && ['settled', 'fulfilled', 'cancelled'].includes(intent.status)) return false;
    const task = jobTask(job);
    // A locked phone cannot pay; creating more origin orders would only burn
    // merchant balance. Pause until a human unlocks it and retries.
    if (task && task.status === 'failed' && /^PHONE_LOCKED:/.test(String(task.message || ''))) return false;
    if (job.status === 'failed') return true;
    // Once the QR has been shown to the phone, a second origin order could be
    // paid twice. Only the origin's own terminal state proves that the old
    // order can no longer be paid; then a bounded fresh-order retry is safe.
    if (task && ['opened', 'user_confirmed', 'notification_seen'].includes(task.status)) {
      const originTerminal = ['EXPIRED', 'CLOSED', 'CANCELLED', 'CANCELED']
        .includes(String(job.origin_status || '').toUpperCase());
      if (!originTerminal) return false;
      if (Number(job.expired_redrives || 0) >= EXPIRED_REDRIVE_MAX) return false;
    }
    // Fast-fail retry: the phone reported the task failed (e.g. the cashier
    // page never produced a scannable QR). Nothing was paid, so we may retry
    // the same origin order right away instead of waiting for it to expire.
    if (task && task.status === 'failed' && job.origin_status !== 'EXPIRED' && job.origin_status !== 'CLOSED') {
      const failedAt = parseTimestamp(task.failed_at);
      if (failedAt > 0 && at - failedAt >= configFastFailDelayMs(config)) return true;
    }
    const expiry = parseTimestamp((intent && intent.expires_at) || (task && task.payload && task.payload.expires_at) || job.expires_at);
    return expiry > 0 && expiry <= at;
  }
  function shouldResetForFresh(job, at) {
    if (isOfficialAlipayCheckout(job.pay_url) && !job.intent_id && !job.task_id) return false;
    // If the phone only failed to open/scan the QR but the origin order is
    // still live and unpaid, reuse it instead of spending the merchant balance
    // on a brand-new order. This also applies when the job itself is still
    // marked "completed" (it was dispatched, then the phone failed).
    if (canReuseOriginOrder(job, at)) return false;
    if (job.status === 'failed') {
      if (job.intent_id || job.task_id) return true;
      if (job.expires_at && isExpired(job.expires_at, at)) return true;
      if (['ORIGIN_PAY_PAGE_REJECTED', 'ORIGIN_ORDER_REJECTED'].includes(job.error_code)) return true;
      return false;
    }
    return true;
  }
  // Fast fail is bounded: after a few attempts, let the normal expiry/timeout
  // path take over so we do not hammer the cashier page forever.
  const FASTFAIL_MAX_ATTEMPTS = 5;
  // If the phone opened the payment page but the origin order expired unpaid,
  // the old QR can never be paid. Recreate it a few times, then stop and leave
  // the job for a human instead of creating an endless stream of orders.
  const EXPIRED_REDRIVE_MAX = 3;
  function shouldFastFailRetry(job, at) {
    // Count re-pushes of the same origin order separately from the normal
    // recovery budget: sharing one counter would exhaust a healthy fast-retry
    // sequence after only a few attempts.
    if (Number(job.fastfail_attempts || 0) >= FASTFAIL_MAX_ATTEMPTS) return false;
    return canReuseOriginOrder(job, at);
  }
  // The phone reported a failure, but the origin order is still within its
  // validity window and is not known to be paid. Re-pushing the phone task
  // against the same order is both faster and cheaper than creating a new one.
  function canReuseOriginOrder(job, at) {
    if (!job.origin_order_id || !job.pay_url) return false;
    if (['COMPLETED', 'PAID', 'EXPIRED', 'CLOSED', 'CANCELLED', 'CANCELED'].includes(String(job.origin_status || '').toUpperCase())) return false;
    const expiry = parseTimestamp(job.expires_at);
    if (!(expiry > at)) return false;
    const task = jobTask(job);
    if (!task || task.status !== 'failed') return false;
    const intent = jobIntent(job);
    if (intent && ['settled', 'fulfilled'].includes(intent.status)) return false;
    return true;
  }
  function resetForFresh(job) {
    if (job.intent_id && paymentService && typeof paymentService.cancelIntent === 'function') {
      try { paymentService.cancelIntent(job.intent_id); } catch {}
    }
    for (const key of ['origin_order_ref', 'origin_order_id', 'pay_url', 'qr_content', 'qr_image_data', 'qr_image_url', 'xpay_order_id', 'expires_at', 'pay_amount', 'intent_id', 'task_id']) delete job[key];
    job.status = 'queued';
    job.error = '';
    job.error_code = '';
    event(job, 'recovery_fresh_order');
  }
  async function recoverDue(limit = 2, options = {}) {
    load();
    const at = now();
    let count = 0;
    const candidates = state.jobs.slice().sort((a, b) => Number(a.next_recovery_at || 0) - Number(b.next_recovery_at || 0));
    for (const job of candidates) {
      if (count >= limit) break;
      if (processing.has(job.id) || recovering.has(job.id) || isTestJob(job)) continue;
      if (job.auto_recovery !== true) continue;
      if (options.siteId && job.site_id !== options.siteId) continue;
      const site = siteById(job.site_id);
      const config = configFor(site);
      if (!site || !config || !config.enabled || !config.recovery_enabled) continue;
      if (['exhausted', 'expired'].includes(job.recovery_status)) continue;
      const started = parseTimestamp(job.recovery_started_at || job.created_at);
      if (started && at - started > config.recovery_max_age_ms) {
        job.recovery_status = 'expired';
        job.next_recovery_at = 0;
        event(job, 'recovery_expired', { age_ms: at - started });
        write();
        continue;
      }
      if (Number(job.recovery_attempts || 0) >= config.recovery_max_attempts) {
        job.recovery_status = 'exhausted';
        job.next_recovery_at = 0;
        event(job, 'recovery_exhausted', { attempts: Number(job.recovery_attempts || 0) });
        write();
        continue;
      }
      // A failed phone task on a still-live order may retry immediately,
      // without waiting for the normal backoff window.
      const fastFail = shouldFastFailRetry(job, at);
      if (!fastFail && Number(job.next_recovery_at || 0) > at) continue;
      if (!isRecoveryEligible(job, at, config)) continue;
      if (!deviceIsOnline(site, job, config)) {
        job.recovery_status = 'waiting_device';
        job.next_recovery_at = at + config.recovery_interval_ms;
        event(job, 'recovery_waiting_device', { next_recovery_at: job.next_recovery_at });
        write();
        continue;
      }
      recovering.add(job.id);
      try {
        job.recovery_attempts = Number(job.recovery_attempts || 0) + 1;
        job.recovery_started_at = job.recovery_started_at || nowIso(now);
        job.last_recovery_at = nowIso(now);
        job.next_recovery_at = 0;
        job.recovery_status = 'running';
        event(job, 'recovery_started', { attempt: job.recovery_attempts, fast_fail: fastFail });
        const staleTask = jobTask(job);
        const staleOpened = staleTask
          && ['opened', 'user_confirmed', 'notification_seen'].includes(staleTask.status)
          && ['EXPIRED', 'CLOSED', 'CANCELLED', 'CANCELED'].includes(String(job.origin_status || '').toUpperCase());
        if (shouldResetForFresh(job, at)) {
          if (staleOpened) {
            job.expired_redrives = Number(job.expired_redrives || 0) + 1;
            event(job, 'expired_order_redrive', { attempt: job.expired_redrives, origin_status: job.origin_status });
          }
          resetForFresh(job);
        }
        else {
          // Never re-open a cashier that has already been paid: the origin site
          // does not notify us, so ask before re-dispatching the same order.
          if (job.origin_order_id) {
            try {
              const verified = await verifyOrigin(job.id);
              if (verified && ['COMPLETED', 'PAID'].includes(String(verified.origin_status || '').toUpperCase())) {
                job.recovery_status = 'succeeded';
                job.next_recovery_at = 0;
                event(job, 'recovery_skipped_paid', { origin_status: verified.origin_status });
                write();
                count += 1;
                continue;
              }
            } catch {}
          }
          // Reusing a live origin order after a phone-side failure: retire the
          // failed/cancelled intent so createIntent() mints a fresh one and
          // re-dispatches a brand-new phone task against the SAME order.
          if (job.intent_id && paymentService && typeof paymentService.cancelIntent === 'function') {
            try { paymentService.cancelIntent(job.intent_id); } catch {}
          }
          delete job.intent_id;
          delete job.task_id;
          // Force run() to re-screenshot and re-dispatch the phone task even
          // though the origin order reference already exists.
          job.repush = true;
          job.fastfail_attempts = Number(job.fastfail_attempts || 0) + 1;
          job.status = 'queued';
          job.error = '';
          job.error_code = '';
          event(job, 'recovery_retry', { reuse_order: true, origin_order_id: job.origin_order_id || '', fastfail_attempt: job.fastfail_attempts });
        }
        write();
        const result = await processJob(job.id);
        if (result && ['completed', 'awaiting_dispatch'].includes(result.status)) {
          job.recovery_status = 'succeeded';
          job.next_recovery_at = 0;
          event(job, 'recovery_succeeded', { status: result.status, task_id: result.task_id || '' });
        } else if (job.status !== 'awaiting_qr_image' && job.recovery_status !== 'retry_scheduled') {
          scheduleRecovery(job, config, 'retry_scheduled');
        }
        write();
        count += 1;
      } catch (error) {
        job.error = sanitizeError(error);
        scheduleRecovery(job, config, 'retry_scheduled');
        event(job, 'recovery_failed', { message: job.error });
        write();
      } finally {
        recovering.delete(job.id);
      }
    }
    return count;
  }
  async function processJob(jobId) {
    load();
    if (processing.has(jobId)) return null;
    const job = findJob(jobId);
    if (['completed', 'awaiting_dispatch', 'awaiting_qr_image'].includes(job.status)) return clone(job);
    processing.add(jobId);
    try {
      return await run(job);
    } catch (error) {
      job.error_code = error.code || 'ORIGIN_RECHARGE_FAILED';
      job.error = sanitizeError(error);
      const site = siteById(job.site_id);
      const config = configFor(site);
      if (job.error_code === 'ORIGIN_DEVICE_OFFLINE') {
        // Not a real failure: the phone agent was unreachable so we held off
        // creating the expiring origin order. Retry once the device is back.
        job.status = 'failed';
        job.recovery_status = 'waiting_device';
        event(job, 'device_offline_hold', { message: job.error });
        if (config && config.recovery_enabled && job.auto_recovery === true) scheduleRecovery(job, config, 'waiting_device');
      } else {
        job.status = 'failed';
        event(job, 'failed', { code: job.error_code, message: job.error });
        if (config && config.recovery_enabled && job.auto_recovery === true) scheduleRecovery(job, config, 'retry_scheduled');
      }
      prune();
      write();
      if (job.error_code !== 'ORIGIN_DEVICE_OFFLINE') logger('origin recharge failed: ' + job.error);
      return clone(job);
    } finally {
      processing.delete(jobId);
    }
  }
  async function processPending(limit = 3) {
    load();
    let count = 0;
    for (const job of state.jobs.slice()) {
      if (count >= limit) break;
      if (job.status === 'running') {
        job.status = 'queued';
        event(job, 'requeued', { reason: 'process restart' });
      }
      if (job.status !== 'queued') continue;
      count += 1;
      await processJob(job.id);
    }
    if (count) write();
    return count;
  }
  function retry(jobId, options = {}) {
    load();
    const job = findJob(jobId);
    if (options.fresh === true && isOfficialAlipayCheckout(job.pay_url)) {
      throw new OriginRechargeError('ORIGIN_RECHARGE_FRESH_NOT_SAFE', 'A new order is not allowed while an official Alipay checkout exists', 409);
    }
    job.recovery_status = 'manual';
    job.next_recovery_at = 0;
    if (options.fresh === true) {
      if (job.status !== 'failed') throw new OriginRechargeError('ORIGIN_RECHARGE_NOT_RETRYABLE', 'Only failed jobs can request a new origin order', 409);
      if (job.intent_id || job.task_id || job.qr_content || job.qr_image_data) {
        throw new OriginRechargeError('ORIGIN_RECHARGE_FRESH_NOT_SAFE', 'A new origin order is not allowed after a QR or phone task exists', 409);
      }
      delete job.origin_order_ref;
      delete job.origin_order_id;
      delete job.pay_url;
      delete job.qr_content;
      delete job.qr_image_data;
      delete job.qr_image_url;
      delete job.xpay_order_id;
      delete job.expires_at;
      delete job.pay_amount;
      delete job.intent_id;
      delete job.task_id;
      job.status = 'queued';
      job.error = '';
      event(job, 'fresh_order_requested');
      write();
      return clone(job);
    }
    if (!['failed', 'awaiting_dispatch'].includes(job.status)) throw new OriginRechargeError('ORIGIN_RECHARGE_NOT_RETRYABLE', 'Only failed or awaiting-dispatch jobs can be retried', 409);
    job.status = 'queued';
    job.error = '';
    event(job, 'retry_requested');
    write();
    return clone(job);
  }
  function attachQrImage(jobId, value) {
    load();
    const job = findJob(jobId);
    if (job.status !== 'awaiting_qr_image') throw new OriginRechargeError('ORIGIN_QR_NOT_AWAITING', 'This order is not awaiting a QR image', 409);
    if (!isOfficialAlipayCheckout(job.pay_url)) throw new OriginRechargeError('ORIGIN_QR_NOT_OFFICIAL', 'Only official Alipay checkout orders accept a local QR', 409);
    if (parseTimestamp(job.expires_at) > 0 && parseTimestamp(job.expires_at) <= now()) {
      throw new OriginRechargeError('ORIGIN_QR_ORDER_EXPIRED', 'The origin order has expired', 409);
    }
    const image = String(value || '').trim();
    if (!/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i.test(image) || image.length > 16 * 1024 * 1024) {
      throw new OriginRechargeError('ORIGIN_QR_IMAGE_INVALID', 'QR image must be an inline PNG/JPEG/WebP under 16 MB', 400);
    }
    const site = siteById(job.site_id);
    if (!site || !paymentService) throw new OriginRechargeError('ORIGIN_PAYMENT_SERVICE_MISSING', 'Payment service is unavailable', 503);
    const expiresAt = job.expires_at;
    const intentOrderRef = ('origin:' + String(job.origin_order_ref || '')).slice(0, 160);
    const created = paymentService.createIntent(site.id, {
      adapter: 'generic',
      order_ref: intentOrderRef,
      amount: job.pay_amount || job.amount,
      currency: 'CNY',
      channel: job.channel || 'alipay',
      qr_image_url: image,
      pay_url: job.pay_url,
      expires_at: expiresAt,
      metadata: {
        vmq_pay_id: job.pay_id,
        origin_order_ref: job.origin_order_ref,
        origin_order_id: job.origin_order_id,
        requested_amount: job.request_amount,
        recharge_job_id: job.id,
        qr_source: 'screenshot_image',
      },
    }, { source: 'origin_recharge' });
    let intent = created.intent;
    if (site.payment.auto_dispatch && !intent.task_id && ['normalized', 'awaiting_user_approval', 'needs_review'].includes(intent.status)) {
      const configuredExecution = site.payment.default_execution;
      const execution = ['qr_open_device', 'qr_display', 'browser_assist', 'notification_settle'].includes(configuredExecution)
        ? configuredExecution
        : 'qr_open_device';
      intent = paymentService.dispatchIntent(intent.id, {
        execution,
        device_id: site.payment.device_id || undefined,
      });
    }
    job.status = intent.task_id ? 'completed' : 'awaiting_dispatch';
    job.intent_id = intent.id;
    job.task_id = intent.task_id || '';
    job.qr_content = '';
    job.qr_image_url = 'data:image/png;base64,...';
    job.recovery_status = 'manual';
    job.next_recovery_at = 0;
    event(job, 'qr_image_dispatched', { intent_id: intent.id, task_id: job.task_id, amount: job.pay_amount, qr_source: 'screenshot_image' });
    prune();
    write();
    return clone(job);
  }
  async function resumeToPhone(jobId) {
    // Manual escape hatch for a paid job stranded at awaiting_qr_image (for
    // example because auto-screenshot was off when the order was created).
    // It re-drives the job through the normal pipeline: an expired/never-used
    // origin order is replaced with a fresh one, an order that is still
    // payable and has no phone task is reused. A job that already reached a
    // phone task is refused so the same origin order is never paid twice.
    load();
    const job = findJob(jobId);
    if (job.status !== 'awaiting_qr_image') throw new OriginRechargeError('ORIGIN_RESUME_NOT_AWAITING', 'Only orders awaiting a QR screenshot can be resumed', 409);
    if (job.intent_id || job.task_id) throw new OriginRechargeError('ORIGIN_RESUME_TASK_EXISTS', 'This order already has a phone task; retry it instead', 409);
    const site = siteById(job.site_id);
    const config = configFor(site);
    if (!site || !config || !config.enabled) throw new OriginRechargeError('ORIGIN_RECHARGE_DISABLED', 'Original-site recharge is disabled', 409);
    const expiry = parseTimestamp(job.expires_at);
    const expired = expiry > 0 && expiry <= now();
    const terminal = ['EXPIRED', 'CLOSED', 'CANCELLED', 'CANCELED', 'COMPLETED', 'PAID'].includes(String(job.origin_status || '').toUpperCase());
    if (!String(job.pay_url || '').trim() || expired || terminal) {
      for (const key of ['origin_order_ref', 'origin_order_id', 'pay_url', 'qr_content', 'qr_image_data', 'qr_image_url', 'xpay_order_id', 'expires_at', 'pay_amount']) delete job[key];
    }
    job.status = 'queued';
    job.error = '';
    job.error_code = '';
    job.recovery_status = 'manual';
    job.next_recovery_at = 0;
    event(job, 'resume_to_phone_requested');
    write();
    return await processJob(job.id);
  }
  async function redrive(jobId) {
    // Safe "redo" for an order whose QR was dispatched but which the phone never
    // paid (the pay page expired before the phone could act: e.g. the phone was
    // offline during its ~1 minute window and only received the task later).
    // We confirm with the origin that the order is NOT paid first; only then do
    // we create a fresh order. A paid order is never re-created (that would
    // double-charge the origin merchant balance).
    load();
    const job = findJob(jobId);
    if (!job) throw new OriginRechargeError('ORIGIN_RECHARGE_NOT_FOUND', 'Origin recharge job not found', 404);
    const site = siteById(job.site_id);
    const config = configFor(site);
    if (!site || !config || !config.enabled) throw new OriginRechargeError('ORIGIN_RECHARGE_DISABLED', 'Original-site recharge is disabled', 409);
    if (!job.origin_order_id) throw new OriginRechargeError('ORIGIN_ORDER_MISSING', 'This job has no origin order id yet', 409);
    const intent = jobIntent(job);
    if (intent && ['settled', 'fulfilled'].includes(intent.status)) {
      throw new OriginRechargeError('ORIGIN_REDRIVE_ALREADY_SETTLED', 'This order is already settled; refusing to re-drive', 409);
    }
    // Confirm the real state at the origin before doing anything destructive.
    try {
      await verifyOrigin(jobId);
    } catch (error) {
      throw new OriginRechargeError('ORIGIN_REDRIVE_VERIFY_FAILED', 'Cannot verify origin order before re-driving; refusing to risk a double payment', 502);
    }
    const st = String(job.origin_status || '').toUpperCase();
    if (['COMPLETED', 'PAID'].includes(st)) {
      throw new OriginRechargeError('ORIGIN_REDRIVE_ALREADY_PAID', 'Origin order is already paid; refusing to re-drive', 409);
    }
    const expired = ['EXPIRED', 'CLOSED', 'CANCELLED', 'CANCELED'].includes(st)
      || (parseTimestamp(job.expires_at) > 0 && parseTimestamp(job.expires_at) <= now());
    const task = jobTask(job);
    const taskUnpaid = task && !['user_confirmed', 'notification_seen'].includes(task.status);
    if (!expired && !taskUnpaid) {
      throw new OriginRechargeError('ORIGIN_REDRIVE_NOT_SAFE', 'Order is neither expired nor confirmed unpaid; refusing to re-drive', 409);
    }
    if (job.intent_id && paymentService && typeof paymentService.cancelIntent === 'function') {
      try { paymentService.cancelIntent(job.intent_id); } catch {}
    }
    for (const key of ['origin_order_ref', 'origin_order_id', 'pay_url', 'qr_content', 'qr_image_data', 'qr_image_url', 'xpay_order_id', 'expires_at', 'pay_amount', 'intent_id', 'task_id', 'origin_status']) delete job[key];
    job.recovery_attempts = 0;
    job.recovery_started_at = '';
    job.recovery_status = 'manual';
    job.next_recovery_at = 0;
    job.status = 'queued';
    job.error = '';
    job.error_code = '';
    event(job, 'redrive_requested', { previous_origin_status: st });
    write();
    return await processJob(job.id);
  }
  function status(siteId) {
    load();
    const site = siteById(siteId);
    const config = configFor(site);
    const jobs = state.jobs.filter(job => job.site_id === siteId && !isTestJob(job));
    return {
      enabled: Boolean(config && config.enabled),
      token_configured: Boolean(tokenFor(siteId)),
      refresh_configured: refreshConfigured(siteId),
      recovery: config ? {
        enabled: Boolean(config.recovery_enabled),
        interval_ms: config.recovery_interval_ms,
        max_interval_ms: config.recovery_max_interval_ms,
        max_attempts: config.recovery_max_attempts,
        max_age_ms: config.recovery_max_age_ms,
        device_online_ms: config.recovery_device_online_ms,
        require_device_online: config.recovery_require_device_online,
        waiting_device: jobs.filter(job => job.recovery_status === 'waiting_device').length,
        scheduled: jobs.filter(job => job.recovery_status === 'retry_scheduled').length,
        running: jobs.filter(job => job.recovery_status === 'running').length,
        succeeded: jobs.filter(job => job.recovery_status === 'succeeded').length,
        exhausted: jobs.filter(job => job.recovery_status === 'exhausted' || job.recovery_status === 'expired').length,
      } : null,
      recent: list(siteId, 5),
    };
  }
  function start() {
    if (timer) return;
    const tick = () => processPending(2)
      .then(() => recoverDue(2))
      .then(() => syncStatuses(3))
      .catch(error => logger('origin recharge recovery: ' + sanitizeError(error)));
    timer = setInterval(tick, 15000);
    timer.unref?.();
  }
  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  return { enqueue, process: processJob, processPending, retry, redrive, attachQrImage, resumeToPhone, recoverDue, list, status, tokenForSite: tokenFor, verifyOrigin, syncStatuses, start, stop };
}

module.exports = { OriginRechargeError, createOriginRechargeService };
