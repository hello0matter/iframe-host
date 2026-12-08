const express = require('express');
const path = require('node:path');
const { createHmac, randomBytes } = require('node:crypto');
const { CallbackError } = require('./callback-service');
const { checkoutSecret, readCheckoutTicket } = require('./site-checkout');

function checkoutHtml(lang, title, detail) {
  const esc = value => String(value).replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  return '<!doctype html><html lang="' + lang + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + esc(title) + '</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f6f8;color:#20242c;font:16px/1.65 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}main{box-sizing:border-box;max-width:460px;width:calc(100% - 32px);padding:28px;background:#fff;border:1px solid #e1e4e8;border-radius:14px;box-shadow:0 8px 28px #0000000d}h1{margin:0 0 12px;font-size:21px}p{margin:0;color:#5b6472}</style></head><body><main><h1>' + esc(title) + '</h1><p>' + detail + '</p></main></body></html>';
}

function checkoutErrorPage(req, res, error) {
  if (!(error instanceof CallbackError) || error.message !== 'VMQ_CHECKOUT_TICKET_INVALID') return false;
  const chinese = (req.query?.lang || String(req.headers['accept-language'] || '').split(',')[0]).toLowerCase().startsWith('zh');
  const title = chinese ? '付款链接已过期' : 'This payment link has expired';
  const detail = chinese
    ? '付款链接只在发起充值后的 30 分钟内有效。请回到原网站，关闭旧付款窗口并重新点击充值；不要继续扫描旧二维码。'
    : 'Payment links are valid for 30 minutes after checkout starts. Return to the original site, close the old payment window and start the recharge again. Do not scan the old QR code.';
  res.status(error.status);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'");
  res.type('html').send(checkoutHtml(chinese ? 'zh-CN' : 'en', title, detail));
  return true;
}

function checkoutOrigin(value, allowLoopback = false) {
  try {
    const url = new URL(value);
    const localHttp = allowLoopback && url.protocol === 'http:' &&
      ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if ((url.protocol === 'https:' || localHttp) && url.href === url.origin + '/') return url.origin;
  } catch {}
  throw new CallbackError('VMQ_CHECKOUT_NOT_CONFIGURED', 503);
}

const VMQ_CHECKOUT_CACHE = new Map();
const VMQ_CHECKOUT_CACHE_TTL_MS = 4 * 60 * 1000;
function getCachedVmqCheckout(siteId, payId) {
  const key = siteId + ':' + payId;
  const entry = VMQ_CHECKOUT_CACHE.get(key);
  if (!entry) return null;
  if (entry.expires <= Date.now()) { VMQ_CHECKOUT_CACHE.delete(key); return null; }
  return entry.data;
}
function rememberVmqCheckout(siteId, payId, price, data) {
  const now = Date.now();
  if (VMQ_CHECKOUT_CACHE.size > 500) {
    for (const [key, entry] of VMQ_CHECKOUT_CACHE) if (entry.expires <= now) VMQ_CHECKOUT_CACHE.delete(key);
  }
  VMQ_CHECKOUT_CACHE.set(siteId + ':' + payId, { data, price, expires: now + VMQ_CHECKOUT_CACHE_TTL_MS });
}

async function createVmqCheckout(body, service, options = {}) {
  const { site_id, pay_id, price, type } = body || {};
  if (typeof site_id !== 'string' || typeof pay_id !== 'string' ||
    !/^[A-Za-z0-9_.:-]{1,128}$/.test(pay_id) || typeof price !== 'string' ||
    !/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/.test(price) || Number(price) <= 0 ||
    !['1', '2'].includes(type)) throw new CallbackError('VMQ_CHECKOUT_INVALID');
  const publicOrigin = checkoutOrigin(process.env.IH_VMQ_CHECKOUT_ORIGIN, true);
  const apiOrigin = checkoutOrigin(process.env.IH_VMQ_API_ORIGIN || publicOrigin, true);
  const callbackOrigin = checkoutOrigin(process.env.IH_VMQ_CALLBACK_ORIGIN);
  const binding = service.bindingStatus(site_id);
  if (!binding.vmq_enabled || !binding.vmq_key_configured || !binding.storage_healthy ||
    (options.requireTemplate !== false &&
      (!binding.enabled || !binding.published_version || !binding.template_enabled))) {
    throw new CallbackError('VMQ_CHECKOUT_CALLBACK_UNREADY', 409);
  }

  const normalizedPrice = Number(price).toFixed(2);
  const cached = getCachedVmqCheckout(site_id, pay_id);
  if (cached && cached.price === normalizedPrice) return cached;
  const params = {
    nonce: randomBytes(16).toString('hex'), param: '', payId: pay_id, price,
    signType: 'HMAC_SHA256', timestamp: String(Date.now()), type,
  };
  const canonical = Object.keys(params).sort().map(key => key + '=' + params[key]).join('&');
  const sign = createHmac('sha256', process.env[binding.vmq_key_env]).update(canonical).digest('hex');
  let result;
  try {
    const response = await fetch(apiOrigin + '/createOrder', {
      method: 'POST',
      body: new URLSearchParams({ ...params, sign, notifyUrl: callbackOrigin + binding.vmq_receive_path }),
      signal: AbortSignal.timeout(Math.max(500, Number(options.timeoutMs) || 8000)),
      redirect: 'error',
    });
    if (!response.ok) throw new Error();
    result = await response.json();
  } catch {
    throw new CallbackError('VMQ_CHECKOUT_STATUS_UNKNOWN', 502);
  }
  if (result?.code === -1) throw new CallbackError('VMQ_CHECKOUT_REJECTED', 409);
  const order = result?.data;
  if (result?.code !== 1 || order?.payId !== pay_id || typeof order.orderId !== 'string' ||
    !order.orderId || typeof order.accessToken !== 'string' || !order.accessToken ||
    typeof order.payUrl !== 'string' || !order.payUrl || Number(order.reallyPrice) <= 0 ||
    !Number.isFinite(Number(order.reallyPrice))) throw new CallbackError('VMQ_CHECKOUT_STATUS_UNKNOWN', 502);

  if (options.paymentService) {
    try {
      // The VMQ checkout QR belongs to our own collection account. Never send it
      // to the phone agent: it is the customer's first payment, not the origin
      // site's recharge QR. Keep a pending intent only so the signed settlement
      // callback can verify the amount.
      options.paymentService.createIntent(site_id, {
        adapter: 'vmq',
        order_ref: pay_id,
        amount: Number(order.reallyPrice).toFixed(2),
        channel: type === '1' ? 'wxpay' : 'alipay',
        currency: 'CNY',
        metadata: { pay_id: pay_id, order_id: order.orderId, checkout_only: true },
      }, { source: 'vmq_checkout', defer: true });
    } catch {}
  }
  const checkout = new URL('/vmq/pay', publicOrigin);
  checkout.search = new URLSearchParams({ orderId: order.orderId, accessToken: order.accessToken });
  const image = new URL('/enQrcode', publicOrigin);
  image.searchParams.set('url', order.payUrl);
  const data = {
    payId: pay_id, orderId: order.orderId, amountDue: Number(order.reallyPrice).toFixed(2),
    checkoutUrl: checkout.href, qrCodeContent: order.payUrl, qrImageUrl: image.href,
  };
  rememberVmqCheckout(site_id, pay_id, normalizedPrice, data);
  return data;
}

function mountCallbackRoutes(app, { service, adminBase, ensureAuth, getSites, paymentService, originRecharge }) {
  app.get('/__ih/callback/admin.js', (req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.sendFile(path.join(__dirname,'public','callback-admin.js'));
  });
  app.get('/__ih/callback/browser-frame', (req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline' blob:; worker-src blob:; connect-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'");
    res.sendFile(path.join(__dirname,'public','callback-browser.html'));
  });
  const rate = new Map();
  function rateAllowed(bucket,limit) {
    const minute=Math.floor(Date.now()/60000);
    for(const [k,v] of rate) if(v.minute!==minute) rate.delete(k);
    const entry=rate.get(bucket)||{minute,count:0};
    entry.count++;rate.set(bucket,entry);return entry.count<=limit;
  }
  app.get('/__ih/callback/vmq/:siteId', (req,res,next) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    if (!rateAllowed('vmq-global',120) || !rateAllowed('vmq-site:'+req.params.siteId,30)) return res.status(429).set('Retry-After','60').type('text/plain').send('rate limited');
    try {
      const query = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?') + 1) : '';
      const result = service.receiveVmq(req.params.siteId,query);
      let rechargeJob = null;
      if (paymentService) {
        try {
          const params = new URLSearchParams(query);
          const recorded = paymentService.recordVmqPayment(req.params.siteId, {
            payId: params.get('payId'),
            reallyPrice: params.get('reallyPrice'),
            price: params.get('price'),
            type: params.get('type'),
            eventId: params.get('eventId'),
          }, { source: 'vmq_callback', job_id: result.job_id });
          const paidAmount = recorded && recorded.intent
            ? (recorded.intent.paid_amount || (recorded.intent.settlement && recorded.intent.settlement.amount) || '')
            : '';
          if (originRecharge && recorded && !recorded.duplicate && !recorded.mismatch &&
              recorded.intent.status === 'settled' && paidAmount) {
            const queued = originRecharge.enqueue({
              site_id: req.params.siteId,
              pay_id: recorded.intent.order_ref,
              amount: paidAmount,
              paid_amount: paidAmount,
              requested_amount: recorded.intent.requested_amount || '',
              channel: recorded.intent.channel,
              vmq_intent_id: recorded.intent.id,
            });
            rechargeJob = queued && queued.job ? queued.job : null;
          }
        } catch {}
      }
      res.setHeader('X-IH-Job-Id',result.job_id);
      res.status(200).type('text/plain').send(result.ack_body);
      if (rechargeJob) setImmediate(() => { originRecharge.process(rechargeJob.id).catch(() => {}); });
    } catch(e) { next(e); }
  });
  app.post('/__ih/callback/:siteId', (req,res,next) => {
    if(!rateAllowed('global',120)||!rateAllowed('site:'+req.params.siteId,30))return res.status(429).set('Retry-After','60').json({error:'CALLBACK_RATE_LIMIT'});
    if ((req.headers['content-encoding'] || 'identity') !== 'identity' || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return res.status(415).json({ error: 'CALLBACK_JSON_REQUIRED' });
    next();
  }, express.raw({ type: 'application/json', limit: '64kb', inflate: false }), (req,res,next) => {
    try {
      const result = service.receive(req.params.siteId,req.body,req.headers);
      res.setHeader('Cache-Control','no-store');
      res.setHeader('X-Content-Type-Options','nosniff');
      res.setHeader('X-IH-Job-Id',result.job_id);
      res.status(200).type('text/plain').send(result.ack_body);
    } catch(e) { next(e); }
  });
  const asyncRoute = fn => (req,res,next) => { Promise.resolve().then(() => fn(req,res)).catch(next); };
  app.get('/__ih/vmq/checkout/:siteId', asyncRoute(async (req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    if (!rateAllowed('vmq-checkout-global',30) || !rateAllowed('vmq-checkout-ip:'+req.ip,20)) {
      return res.status(429).set('Retry-After','60').type('text/plain').send('rate limited');
    }
    const site = getSites().find(s => s.id === req.params.siteId && s.enabled);
    if (!site) throw new CallbackError('VMQ_CHECKOUT_SITE_NOT_FOUND',404);
    const mode = site.payment?.checkout?.mode || 'legacy';
    if (mode === 'origin' || (mode === 'vmq' && !site.payment.enabled)) throw new CallbackError('VMQ_CHECKOUT_DISABLED', 404);
    const order = mode === 'vmq'
      ? readCheckoutTicket(req.query.ticket, site.id, checkoutSecret(service.bindingStatus(site.id)))
      : { pay_id: req.query.pay_id, price: req.query.price, type: req.query.type };
    if (!order) throw new CallbackError('VMQ_CHECKOUT_TICKET_INVALID', 400);
    const data = await createVmqCheckout({
      site_id: site.id,
      ...order,
    }, service, { requireTemplate:false, paymentService });
    res.redirect(302, data.checkoutUrl);
  }));
  const router = express.Router();
  router.use(ensureAuth, express.json({ limit: '96kb' }));
  const route = fn => (req,res,next) => { Promise.resolve().then(() => fn(req,res)).catch(next); };
  router.get('/', route((req,res) => res.json({ ok: true, data: service.list() })));
  router.post('/vmq/checkout', route(async (req,res) => {
    if (!rateAllowed('vmq-checkout-admin', 20)) {
      throw new CallbackError('CALLBACK_RATE_LIMIT', 429);
    }
    const site = getSites().find(site => site.id === req.body?.site_id && site.enabled);
    if (!site) throw new CallbackError('VMQ_CHECKOUT_CALLBACK_UNREADY', 409);
    res.status(201).json({ ok: true, data: await createVmqCheckout(req.body, service, { paymentService }) });
  }));
  router.post('/templates', route((req,res) => res.status(201).json({ ok: true, data: service.save(null,req.body) })));
  router.put('/templates/:id', route((req,res) => res.json({ ok: true, data: service.save(req.params.id,req.body) })));
  router.post('/templates/:id/publish', route((req,res) => res.json({ ok: true, data: service.publish(req.params.id) })));
  router.post('/templates/:id/toggle', route((req,res) => res.json({ ok: true, data: service.toggle(req.params.id,req.body.enabled) })));
  router.delete('/templates/:id', route((req,res) => res.json({ ok: true, data: service.remove(req.params.id,getSites().map(s => s.externalCallback?.template_id)) })));
  router.post('/templates/:id/test', route((req,res) => res.status(201).json({ ok: true, data: service.test(req.params.id,req.body.site_id,req.body.input) })));
  router.get('/status/:siteId', route((req,res) => res.json({ok:true,data:service.bindingStatus(req.params.siteId)})));
  router.get('/jobs/:id', route((req,res) => res.json({ ok: true, data: service.job(req.params.id) })));
  router.post('/jobs/:id/run', route(async(req,res) => res.json({ ok: true, data: await service.run(req.params.id) })));
  router.post('/jobs/:id/browser', route((req,res) => res.json({ ok: true, data: service.browserStep(req.params.id) })));
  router.post('/jobs/:id/browser-result', route((req,res) => res.json({ ok: true, data: service.browserResult(req.params.id,req.body) })));
  router.post('/jobs/:id/review', route((req,res) => res.json({ ok: true, data: service.review(req.params.id) })));
  app.use(adminBase + '/api/callbacks',router);
  app.use((error,req,res,next) => {
    if (!req.path.startsWith('/__ih/callback/') && !req.path.startsWith('/__ih/vmq/') && !req.path.startsWith(adminBase + '/api/callbacks')) return next(error);
    if (checkoutErrorPage(req, res, error)) return;
    const status = error instanceof CallbackError ? error.status : error.type === 'entity.too.large' ? 413 : error instanceof SyntaxError ? 400 : 500;
    res.status(status).json({ error: error instanceof CallbackError ? error.message : status === 413 ? 'CALLBACK_DATA_TOO_LARGE' : 'CALLBACK_REQUEST_FAILED', message: error instanceof CallbackError ? error.message : 'CALLBACK_REQUEST_FAILED' });
  });
}
module.exports = { mountCallbackRoutes, createVmqCheckout, getCachedVmqCheckout };
