const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { PaymentError } = require('./payment-service');

// Public half of the adb key used by the server-side renderer. The phone
// appends it to /data/misc/adb/adb_keys (root), so `adb connect ip:port` is
// authorised automatically even after the FRP endpoint moves.
function adbPublicKey() {
  const candidates = [
    process.env.IH_ADB_PUBKEY_FILE,
    '/etc/iframe-host/adbkey.pub',
    '/root/.android/adbkey.pub',
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const line = fs.readFileSync(file, 'utf8').split(/\r?\n/)
        .map(value => value.trim())
        // Accept both OpenSSH (`ssh-rsa AAAA...`) and the Android adb format
        // (`QAAA... user@host`) produced by `adb keygen`.
        .find(value => /^(?:ssh-(?:rsa|ed25519)\s+)?[A-Za-z0-9+/=]{80,}(?:\s+[^\s]+)?$/.test(value));
      if (line && line.length <= 8192) return line;
    } catch { /* try the next location */ }
  }
  return '';
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

function getPath(value, key) {
  if (!key) return undefined;
  let current = value;
  for (const part of String(key).split('.')) {
    if (!current || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, part)) return undefined;
    current = current[part];
  }
  return current;
}

function captureMatches(site, method, requestUrl) {
  if (String(method || '').toUpperCase() !== 'POST') return false;
  let pathname = '';
  try { pathname = new URL(requestUrl, site.targetBase).pathname; } catch { return false; }
  const candidates = [pathname];
  if (site.proxyPrefix && (pathname === site.proxyPrefix || pathname.startsWith(site.proxyPrefix + '/'))) {
    candidates.push(pathname.slice(site.proxyPrefix.length) || '/');
  }
  const config = site.payment;
  return candidates.some(candidate => {
    if (config.capture_match_mode === 'literal') return candidate.includes(config.capture_url_pattern);
    try { return new RegExp(config.capture_url_pattern).test(candidate); } catch { return false; }
  });
}

function injectPaymentCapture(html, site) {
  if (!site.payment?.enabled || !site.payment?.capture_enabled || site.payment?.checkout?.mode === 'vmq') return html;
  const fields = JSON.stringify(site.payment.field_map || {});
  const tag = '<script defer src="/__ih/payment/capture.js" data-ih-payment-site="' + encodeURIComponent(site.id) +
    '" data-ih-payment-pattern="' + encodeURIComponent(site.payment.capture_url_pattern) +
    '" data-ih-payment-mode="' + encodeURIComponent(site.payment.capture_match_mode) +
    '" data-ih-payment-fields="' + encodeURIComponent(fields) + '"></script>';
  return /<\/body>/i.test(html) ? html.replace(/<\/body>/i, tag + '</body>') : html + tag;
}

function mountPaymentRoutes(app, { service, adminBase, ensureAuth, getSites, originRecharge }) {
  const rate = new Map();
  function allowed(key, limit) {
    const timestamp = Date.now();
    const row = rate.get(key);
    if (!row || timestamp - row.start > 60000) {
      rate.set(key, { start: timestamp, count: 1 });
      return true;
    }
    row.count += 1;
    return row.count <= limit;
  }
  function deviceAuth(req, res, next) {
    const supplied = req.get('x-ih-device-token') || String(req.get('authorization') || '').replace(/^Bearer /i, '');
    const task = req.body?.task_id ? service.getTask(String(req.body.task_id)) : null;
    const siteId = String(req.query.site_id || req.body?.site_id || task?.site_id || '').trim();
    const expected = siteId ? service.tokenForSite(siteId) : (process.env.IH_DEVICE_AGENT_TOKEN || '');
    if (!expected) return res.status(503).json({ error: 'PAYMENT_DEVICE_TOKEN_NOT_CONFIGURED' });
    if (!safeEqual(supplied, expected)) return res.status(401).json({ error: 'PAYMENT_DEVICE_UNAUTHORIZED' });
    next();
  }
  app.get('/__ih/payment/capture.js', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(path.join(__dirname, 'public', 'payment-capture.js'));
  });
  app.post('/__ih/payment/capture/:siteId', express.json({ limit: '32kb', strict: true }), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!allowed('payment-capture-global', 120) || !allowed('payment-capture:' + req.params.siteId, 60)) return res.status(429).json({ error: 'PAYMENT_CAPTURE_RATE_LIMIT' });
    let origin;
    try { origin = new URL(req.get('origin')); } catch { return res.status(403).json({ error: 'PAYMENT_CAPTURE_ORIGIN_REQUIRED' }); }
    if (origin.host !== req.get('host') || (req.get('sec-fetch-site') && req.get('sec-fetch-site') !== 'same-origin')) return res.status(403).json({ error: 'PAYMENT_CAPTURE_ORIGIN_INVALID' });
    const site = getSites().find(candidate => candidate.id === req.params.siteId && candidate.enabled);
    if (!site || !site.payment?.enabled || !site.payment?.capture_enabled || site.payment?.checkout?.mode === 'vmq') return res.status(404).json({ error: 'PAYMENT_CAPTURE_DISABLED' });
    if (!captureMatches(site, req.body?.method, req.body?.url)) return res.status(422).json({ error: 'PAYMENT_CAPTURE_IGNORED' });
    const response = req.body?.response;
    if (!response || typeof response !== 'object' || Array.isArray(response)) return res.status(422).json({ error: 'PAYMENT_CAPTURE_INVALID' });
    const map = site.payment.field_map;
    const pick = key => getPath(response, key) ?? getPath(response, 'data.' + key);
    try {
      const rawOrder = response.data && typeof response.data === 'object' && !Array.isArray(response.data)
        ? response.data
        : response;
      const result = service.createIntent(site.id, {
        adapter: site.payment.adapter,
        order: rawOrder,
        order_ref: pick(map.order_ref),
        amount: pick(map.amount),
        qr_content: pick(map.qr_content),
        expires_at: pick(map.expires_at),
        channel: pick(map.channel),
        currency: pick(map.currency),
      }, { source: 'browser_capture' });
      res.status(201).json({ ok: true, data: { intent_id: result.intent.id, status: result.intent.status, duplicate: result.duplicate } });
    } catch (error) {
      if (error instanceof PaymentError) return res.status(422).json({ error: error.code });
      res.status(422).json({ error: 'PAYMENT_CAPTURE_IGNORED' });
    }
  });
  app.post('/__ih/payment/device/register', express.json({ limit: '16kb' }), deviceAuth, (req, res) => {
    try {
      const device = service.registerDevice(req.body);
      const publicKey = adbPublicKey();
      res.status(201).json({ ok: true, data: device, adb_pubkey: publicKey });
    }
    catch (error) { res.status(error instanceof PaymentError ? error.status : 400).json({ error: error.code || error.message }); }
  });
  app.get('/__ih/payment/device/adb-key', deviceAuth, (req, res) => {
    res.setHeader('cache-control', 'no-store');
    const publicKey = adbPublicKey();
    if (!publicKey) return res.status(503).json({ ok: false, error: 'ADB_PUBKEY_UNAVAILABLE' });
    res.json({ ok: true, data: { public_key: publicKey, adb_pubkey: publicKey } });
  });
  app.get('/__ih/payment/device/selftest', (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.sendFile(path.join(__dirname, 'public', 'device-selftest.html'));
  });
  app.get('/__ih/payment/device/next', deviceAuth, (req, res) => {
    try {
      const task = service.nextTask(String(req.query.device_id || ''));
      if (!task) return res.status(204).end();
      res.json({ ok: true, data: task });
    } catch (error) { res.status(error instanceof PaymentError ? error.status : 400).json({ error: error.code || error.message }); }
  });
  app.post('/__ih/payment/device/result', express.json({ limit: '32kb' }), deviceAuth, (req, res) => {
    try { res.json({ ok: true, data: service.deviceResult(req.body) }); }
    catch (error) { res.status(error instanceof PaymentError ? error.status : 400).json({ error: error.code || error.message }); }
  });

  const router = express.Router();
  router.use(ensureAuth, express.json({ limit: '128kb' }));
  router.get('/', (req, res) => res.json({ ok: true, summary: service.summary(), intents: service.listIntents(req.query.site_id, req.query.limit), devices: service.devices() }));
  router.post('/intents', (req, res) => {
    try { res.status(201).json({ ok: true, data: service.createIntent(req.body?.site_id, req.body, { source: 'admin' }) }); }
    catch (error) { res.status(error instanceof PaymentError ? error.status : 400).json({ ok: false, message: error.code || error.message }); }
  });
  router.get('/intents/:id', (req, res) => {
    try { res.json({ ok: true, data: service.getIntent(req.params.id) }); }
    catch (error) { res.status(error instanceof PaymentError ? error.status : 404).json({ ok: false, message: error.code || error.message }); }
  });
  router.post('/intents/:id/dispatch', (req, res) => {
    try { res.json({ ok: true, data: service.dispatchIntent(req.params.id, req.body) }); }
    catch (error) { res.status(error instanceof PaymentError ? error.status : 400).json({ ok: false, message: error.code || error.message }); }
  });
  router.post('/intents/:id/settle', (req, res) => {
    try { res.json({ ok: true, data: service.settleIntent(req.params.id, req.body) }); }
    catch (error) { res.status(error instanceof PaymentError ? error.status : 400).json({ ok: false, message: error.code || error.message }); }
  });
  router.post('/intents/:id/fulfill', (req, res) => {
    try { res.json({ ok: true, data: service.fulfillIntent(req.params.id, req.body) }); }
    catch (error) { res.status(error instanceof PaymentError ? error.status : 400).json({ ok: false, message: error.code || error.message }); }
  });
  router.post('/intents/:id/cancel', (req, res) => {
    try { res.json({ ok: true, data: service.cancelIntent(req.params.id) }); }
    catch (error) { res.status(error instanceof PaymentError ? error.status : 400).json({ ok: false, message: error.code || error.message }); }
  });
  router.get('/devices', (req, res) => res.json({ ok: true, data: service.devices() }));
  router.get('/device/pairing', (req, res) => {
    const siteId = String(req.query.site_id || '').trim();
    const site = getSites().find(candidate => candidate.id === siteId);
    if (!site) return res.status(404).json({ ok: false, message: 'PAYMENT_SITE_NOT_FOUND' });
    const token = service.tokenForSite(siteId);
    if (!token) return res.status(409).json({ ok: false, message: 'PAYMENT_DEVICE_TOKEN_NOT_CONFIGURED' });
    const deviceId = String(req.query.device_id || site.payment?.device_id || 'phone-1').trim();
    const proto = String(req.get('x-forwarded-proto') || '').split(',')[0].trim() || req.protocol;
    const host = String(req.get('x-forwarded-host') || '').split(',')[0].trim() || req.get('host');
    const base = proto + '://' + host;
    const pairing = 'ihagent://pair?base=' + encodeURIComponent(base) +
      '&site=' + encodeURIComponent(siteId) +
      '&device=' + encodeURIComponent(deviceId) +
      '&token=' + encodeURIComponent(token);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, data: { pairing, base_url: base, site_id: siteId, device_id: deviceId, token_env: site.payment?.device_token_env || 'IH_DEVICE_AGENT_TOKEN' } });
  });
  router.post('/device/test', (req, res) => {
    try {
      const siteId = String(req.body?.site_id || '').trim();
      const qr = String(req.body?.qr_content || '').trim();
      if (!qr) return res.status(400).json({ ok: false, message: 'PAYMENT_TEST_QR_REQUIRED' });
      const created = service.createIntent(siteId, {
        adapter: 'generic',
        order_ref: 'TEST-' + Date.now(),
        amount: '0.01',
        currency: 'CNY',
        qr_content: qr,
        channel: 'test',
      }, { source: 'admin_test' });
      const dispatchable = ['normalized', 'awaiting_user_approval', 'needs_review'];
      const dispatched = dispatchable.includes(created.intent.status)
        ? service.dispatchIntent(created.intent.id, {
            execution: 'qr_open_device',
            device_id: String(req.body?.device_id || '').trim() || undefined,
          })
        : service.getIntent(created.intent.id);
      res.json({ ok: true, data: dispatched });
    } catch (error) {
      res.status(error instanceof PaymentError ? error.status : 400).json({ ok: false, message: error.code || error.message });
    }
  });
  router.get('/recharge', async (req, res) => {
    if (!originRecharge) return res.status(503).json({ ok: false, message: 'ORIGIN_RECHARGE_UNAVAILABLE' });
    if (req.query.refresh === '1' && typeof originRecharge.syncStatuses === 'function') {
      try { await originRecharge.syncStatuses(5); } catch (error) { /* listing must still work offline */ }
    }
    res.json({ ok: true, data: originRecharge.list(String(req.query.site_id || '').trim(), req.query.limit) });
  });

  router.post('/recharge/:id/verify', async (req, res) => {
    if (!originRecharge || typeof originRecharge.verifyOrigin !== 'function') {
      return res.status(503).json({ ok: false, message: 'ORIGIN_RECHARGE_UNAVAILABLE' });
    }
    try {
      const job = await originRecharge.verifyOrigin(req.params.id);
      res.json({ ok: true, data: job });
    } catch (error) {
      res.status(error instanceof PaymentError ? error.status : (error.status || 400))
        .json({ ok: false, message: error.code || error.message });
    }
  });
  router.get('/recharge/status', (req, res) => {
    if (!originRecharge) return res.status(503).json({ ok: false, message: 'ORIGIN_RECHARGE_UNAVAILABLE' });
    try {
      const siteId = String(req.query.site_id || '').trim();
      if (!getSites().some(site => site.id === siteId)) return res.status(404).json({ ok: false, message: 'PAYMENT_SITE_NOT_FOUND' });
      res.json({ ok: true, data: originRecharge.status(siteId) });
    } catch (error) {
      console.error('origin recharge status failed:', error && error.stack ? error.stack : error);
      res.status(500).json({ ok: false, message: error.code || error.message || 'ORIGIN_RECHARGE_STATUS_FAILED' });
    }
  });
  router.post('/recharge/recover', async (req, res) => {
    if (!originRecharge) return res.status(503).json({ ok: false, message: 'ORIGIN_RECHARGE_UNAVAILABLE' });
    try {
      const siteId = String(req.body?.site_id || '').trim();
      const count = await originRecharge.recoverDue(Math.max(1, Math.min(Number(req.body?.limit) || 5, 20)), { siteId });
      res.json({ ok: true, data: { recovered: count } });
    } catch (error) {
      res.status(error instanceof PaymentError ? error.status : 400).json({ ok: false, message: error.code || error.message });
    }
  });
  router.post('/recharge/test', async (req, res) => {
    if (!originRecharge) return res.status(503).json({ ok: false, message: 'ORIGIN_RECHARGE_UNAVAILABLE' });
    try {
      const siteId = String(req.body?.site_id || '').trim();
      const amount = String(req.body?.amount ?? '1.00').trim();
      const queued = originRecharge.enqueue({
        site_id: siteId,
        pay_id: 'TEST-ORIGIN-' + Date.now(),
        amount,
        channel: 'alipay',
        auto_recovery: false,
      });
      if (!queued) return res.status(409).json({ ok: false, message: 'ORIGIN_RECHARGE_DISABLED' });
      const job = await originRecharge.process(queued.job.id);
      res.json({ ok: true, data: job });
    } catch (error) {
      res.status(error instanceof PaymentError ? error.status : 400).json({ ok: false, message: error.code || error.message });
    }
  });
  router.post('/recharge/:id/retry', async (req, res) => {
    if (!originRecharge) return res.status(503).json({ ok: false, message: 'ORIGIN_RECHARGE_UNAVAILABLE' });
    try {
      const job = originRecharge.retry(req.params.id, { fresh: req.body?.fresh === true });
      const processed = await originRecharge.process(job.id);
      res.json({ ok: true, data: processed });
    } catch (error) {
      res.status(error instanceof PaymentError ? error.status : 400).json({ ok: false, message: error.code || error.message });
    }
  });
  router.post('/recharge/:id/resume', async (req, res) => {
    if (!originRecharge || typeof originRecharge.resumeToPhone !== 'function') {
      return res.status(503).json({ ok: false, message: 'ORIGIN_RECHARGE_UNAVAILABLE' });
    }
    try {
      const job = await originRecharge.resumeToPhone(req.params.id);
      res.json({ ok: true, data: job });
    } catch (error) {
      res.status(error instanceof PaymentError ? error.status : 400).json({ ok: false, message: error.code || error.message });
    }
  });
  router.post('/recharge/:id/redrive', async (req, res) => {
    if (!originRecharge || typeof originRecharge.redrive !== 'function') {
      return res.status(503).json({ ok: false, message: 'ORIGIN_RECHARGE_UNAVAILABLE' });
    }
    try {
      const job = await originRecharge.redrive(req.params.id);
      res.json({ ok: true, data: job });
    } catch (error) {
      res.status(error instanceof PaymentError ? error.status : 400).json({ ok: false, message: error.code || error.message });
    }
  });
  router.post('/recharge/:id/qr', async (req, res) => {
    if (!originRecharge || typeof originRecharge.attachQrImage !== 'function') {
      return res.status(503).json({ ok: false, message: 'ORIGIN_RECHARGE_UNAVAILABLE' });
    }
    try {
      const job = originRecharge.attachQrImage(req.params.id, req.body?.qr_image);
      res.json({ ok: true, data: job });
    } catch (error) {
      res.status(error instanceof PaymentError ? error.status : (error.status || 400))
        .json({ ok: false, message: error.code || error.message });
    }
  });
  app.use(adminBase + '/api/payments', router);
  app.use((error, req, res, next) => {
    if (!req.path.startsWith('/__ih/payment/') && !req.path.startsWith(adminBase + '/api/payments')) return next(error);
    const status = error instanceof PaymentError ? error.status : error.type === 'entity.too.large' ? 413 : error instanceof SyntaxError ? 400 : 500;
    res.status(status).json({ ok: false, error: error instanceof PaymentError ? error.code : status === 413 ? 'PAYMENT_DATA_TOO_LARGE' : 'PAYMENT_REQUEST_FAILED' });
  });
}

module.exports = { mountPaymentRoutes, injectPaymentCapture, captureMatches };
