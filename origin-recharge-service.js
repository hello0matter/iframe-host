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

function createOriginRechargeService(options = {}) {
  const stateFile = path.resolve(options.stateFile || path.join(process.cwd(), 'origin-recharge-state.json'));
  const getSites = options.getSites || (() => []);
  const paymentService = options.paymentService;
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const now = options.now || Date.now;
  const logger = options.logger || (() => {});
  let state = null;
  const processing = new Set();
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
    const response = await fetchImpl(url, {
      ...options,
      redirect: 'follow',
      signal: AbortSignal.timeout(timeout),
    });
    const text = await response.text();
    if (text.length > 1024 * 1024) throw new OriginRechargeError('ORIGIN_RESPONSE_TOO_LARGE');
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
    let amount = Number(job.amount);
    if (config.amount_mode === 'fixed') amount = Number(config.fixed_amount);
    else amount = amount * config.amount_multiplier;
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
      const body = renderValue(config.body_template, vars);
      let token = tokenFor(site.id);
      if (!token) throw new OriginRechargeError('ORIGIN_TOKEN_MISSING', 'Origin access token is not configured', 409);
      let response = await request(config.url, { method: 'POST', headers: authHeaders(token, config), body: JSON.stringify(body) }, config.timeout_ms);
      if (response.status === 401) {
        token = await refreshAccessToken(site, config);
        response = await request(config.url, { method: 'POST', headers: authHeaders(token, config), body: JSON.stringify(body) }, config.timeout_ms);
      }
      if (!response.ok || !response.json) {
        throw new OriginRechargeError('ORIGIN_ORDER_HTTP_' + response.status, responseMessage(response.json, 'Origin order HTTP ' + response.status), 502);
      }
      if (!responseOk(response.json)) {
        throw new OriginRechargeError('ORIGIN_ORDER_REJECTED', responseMessage(response.json, 'Origin order rejected'), 502);
      }
      const root = responseRoot(response.json);
      originRef = String(pick(response.json, root, config.order_ref_path) || '').trim();
      if (!originRef) throw new OriginRechargeError('ORIGIN_ORDER_REF_MISSING', 'Origin order response has no order reference', 502);
      originOrderId = String(pick(response.json, root, config.order_id_path) || '').trim();
      payUrl = String(pick(response.json, root, config.pay_url_path) || '').trim();
      if (payUrl && !/^https?:\/\//i.test(payUrl)) throw new OriginRechargeError('ORIGIN_PAY_URL_INVALID', 'Origin pay URL is not HTTP(S)', 502);
      qrContent = String(pick(response.json, root, config.qr_content_path) || '').trim();
      expiresAt = String(pick(response.json, root, config.expires_at_path) || '').trim();
      const paidAmount = pick(response.json, root, config.pay_amount_path);
      intentAmount = Number.isFinite(Number(paidAmount)) && Number(paidAmount) > 0 ? Number(paidAmount).toFixed(2) : amount;
      job.origin_order_ref = originRef;
      job.origin_order_id = originOrderId;
      job.pay_url = payUrl;
      job.qr_content = qrContent;
      job.expires_at = expiresAt;
      job.pay_amount = intentAmount;
      event(job, 'origin_order_created', { origin_order_ref: originRef, amount });
      write();
    }

    if (!qrContent && !qrImageUrl) {
      if (!payUrl) throw new OriginRechargeError('ORIGIN_QR_MISSING', 'Origin order has no QR code and no pay URL', 502);
      const page = await request(payUrl, { method: 'GET', headers: browserHeaders({ Accept: 'text/html,application/xhtml+xml' }) }, config.timeout_ms);
      if (!page.ok) throw new OriginRechargeError('ORIGIN_PAY_PAGE_HTTP_' + page.status, 'Origin pay page HTTP ' + page.status, 502);
      const rejection = payPageRejection(page);
      if (rejection) throw new OriginRechargeError('ORIGIN_PAY_PAGE_REJECTED', 'Origin pay page rejected the order: ' + rejection, 502);
      let match = null;
      try { match = page.url.match(new RegExp(config.qr_api_order_id_regex)); } catch {}
      if (!match) {
        try { match = String(page.text || '').match(new RegExp(config.qr_api_order_id_regex)); } catch {}
      }
      xpayOrderId = String(match && match[1] ? match[1] : '').trim();
      if (!xpayOrderId) throw new OriginRechargeError('ORIGIN_PAY_ORDER_ID_MISSING', 'Cannot find the cashier order ID from the pay page URL', 502);
      if (!config.qr_api_url) throw new OriginRechargeError('ORIGIN_QR_API_URL_MISSING', 'QR API URL is not configured', 409);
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
        adapter: 'xp_pay',
        order_ref: intentOrderRef,
        amount: intentAmount,
        currency: 'CNY',
        channel: 'alipay',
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
      intent = paymentService.dispatchIntent(intent.id, {
        execution: 'qr_open_device',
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
  function enqueue(input = {}) {
    load();
    const siteId = String(input.site_id || input.siteId || '').trim();
    const payId = String(input.pay_id || input.payId || '').trim();
    const amount = Number(input.amount);
    const site = siteById(siteId);
    if (!site) throw new OriginRechargeError('ORIGIN_SITE_NOT_FOUND', 'Site not found', 404);
    const config = configFor(site);
    if (!config || !config.enabled) return null;
    if (!validPayId(payId)) throw new OriginRechargeError('ORIGIN_PAY_ID_INVALID', 'Invalid payment reference');
    if (!Number.isFinite(amount) || amount <= 0) throw new OriginRechargeError('ORIGIN_AMOUNT_INVALID', 'Invalid payment amount');
    const existing = state.jobs.find(job => job.site_id === siteId && job.pay_id === payId);
    if (existing) return { job: clone(existing), duplicate: true };
    const job = {
      id: crypto.randomUUID(),
      site_id: siteId,
      pay_id: payId,
      vmq_intent_id: String(input.vmq_intent_id || input.vmqIntentId || '').slice(0, 64),
      amount: Number(amount).toFixed(2),
      channel: String(input.channel || 'alipay').slice(0, 40),
      status: 'queued',
      attempts: 0,
      created_at: nowIso(now),
      updated_at: nowIso(now),
      events: [],
    };
    event(job, 'queued', { amount: job.amount, pay_id: payId });
    state.jobs.unshift(job);
    prune();
    write();
    return { job: clone(job), duplicate: false };
  }
  async function processJob(jobId) {
    load();
    if (processing.has(jobId)) return null;
    const job = findJob(jobId);
    if (['completed', 'awaiting_dispatch'].includes(job.status)) return clone(job);
    processing.add(jobId);
    try {
      return await run(job);
    } catch (error) {
      job.status = 'failed';
      job.error = sanitizeError(error);
      event(job, 'failed', { code: error.code || 'ORIGIN_RECHARGE_FAILED', message: job.error });
      prune();
      write();
      logger('origin recharge failed: ' + job.error);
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
  function status(siteId) {
    load();
    const site = siteById(siteId);
    const config = configFor(site);
    return {
      enabled: Boolean(config && config.enabled),
      token_configured: Boolean(tokenFor(siteId)),
      refresh_configured: refreshConfigured(siteId),
      recent: list(siteId, 5),
    };
  }
  function start() {
    if (timer) return;
    timer = setInterval(() => { processPending(2).catch(error => logger('origin recharge queue: ' + sanitizeError(error))); }, 60000);
    timer.unref?.();
  }
  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  return { enqueue, process: processJob, processPending, retry, list, status, tokenForSite: tokenFor, start, stop };
}

module.exports = { OriginRechargeError, createOriginRechargeService };
