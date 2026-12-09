const { createHmac, timingSafeEqual } = require('node:crypto');
const { resolveJsonTargets } = require('./json-path');

const CHANNELS = new Map([
  ['1', '1'], ['wechat', '1'], ['weixin', '1'], ['wxpay', '1'], ['simplehub_wxpay', '1'],
  ['2', '2'], ['alipay', '2'], ['simplehub_alipay', '2'],
]);
const MONEY = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/;
const ORDER = /^[A-Za-z0-9_.:-]{1,128}$/;
const TTL = 30 * 60 * 1000;
const CHECKOUT_TICKETS = new Map();

function normalizeCheckout(raw) {
  const source = raw || {};
  const mode = source.mode ?? 'legacy';
  if (!['legacy', 'origin', 'vmq'].includes(mode)) throw new Error('Invalid cashier mode');
  const fields = { mode };
  if (mode === 'legacy') return fields;
  fields.path = String(source.path || '').trim();
  if (!/^\/(?!\/)[^?#\\\s]{1,239}$/.test(fields.path)) throw new Error('Cashier requires an exact upstream POST path');
  const field = name => {
    const value = String(source[name] || '').trim();
    if (!value) return '';
    if (value.length > 200 || !/^[\w-]+(?:\.[\w-]+)*$/.test(value) || value.split('.').some(key => ['__proto__', 'constructor', 'prototype'].includes(key))) {
      throw new Error('Invalid cashier JSON field: ' + name);
    }
    return value;
  };
  fields.link = field('link');
  if (!fields.link) throw new Error('Invalid cashier JSON field: link');
  if (mode === 'vmq') {
    for (const name of ['amount', 'order', 'channel']) {
      fields[name] = field(name);
      if (!fields[name]) throw new Error('Invalid cashier JSON field: ' + name);
    }
    if (source.qr !== undefined && source.qr !== '') fields.qr = field('qr');
    const qrUrlSource = source.qrUrl ?? source.qr_url;
    if (qrUrlSource !== undefined && qrUrlSource !== '') {
      const value = String(qrUrlSource).trim();
      if (value.length > 240) throw new Error('Invalid cashier QR endpoint path');
      try { new RegExp(value); } catch { throw new Error('Invalid cashier QR endpoint regex'); }
      fields.qrUrl = value;
    }
    if (new Set([fields.amount, fields.order, fields.channel, fields.link, ...(fields.qr ? [fields.qr] : [])]).size !== (fields.qr ? 5 : 4)) throw new Error('Cashier JSON fields must be distinct');
  }
  return fields;
}

function sign(payload, secret) {
  return createHmac('sha256', secret).update('iframe-host:site-checkout:v1:').update(payload).digest('base64url');
}

function checkoutSecret(binding, env = process.env) {
  const secret = binding?.vmq_key_env && env[binding.vmq_key_env];
  return binding?.vmq_enabled && typeof secret === 'string' && Buffer.byteLength(secret) >= 32 ? secret : '';
}

function issueCheckoutTicket(siteId, order, secret, now = Date.now()) {
  if (!secret) throw new Error('VMQ callback key not ready');
  const payload = Buffer.from(JSON.stringify({ siteId, ...order, expires: now + TTL })).toString('base64url');
  return payload + '.' + sign(payload, secret);
}

function readCheckoutTicket(ticket, siteId, secret, now = Date.now()) {
  if (!secret || typeof ticket !== 'string' || !/^[\w-]{1,600}\.[\w-]{43}$/.test(ticket)) return null;
  const [payload, signature] = ticket.split('.');
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(payload, secret)))) return null;
  try {
    const order = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (order.siteId !== siteId || !Number.isSafeInteger(order.expires) || order.expires <= now) return null;
    return { pay_id: order.pay_id, price: order.price, type: order.type };
  } catch { return null; }
}

function issueDestination(siteId, payId, raw, config, secret) {
  const amount = config.amount ? resolveJsonTargets(raw, config.amount)[0]?.value : undefined;
  const price = amount == null ? '' : String(amount);
  const type = /wh?x|wechat|weixin/i.test(String(config.channel || '')) ? '1' : '2';
  if (!ORDER.test(payId) || !MONEY.test(price) || Number(price) <= 0) throw new Error('Invalid cashier order data');
  const ticket = issueCheckoutTicket(siteId, { pay_id: payId, price: Number(price).toFixed(2), type }, secret);
  const expires = Date.now() + TTL;
  CHECKOUT_TICKETS.set(siteId + ':' + payId, { ticket, expires });
  for (const path of ['data.order_id', 'data.orderId', 'data.id', 'order_id', 'orderId', 'id']) {
    const alias = String(resolveJsonTargets(raw, path)[0]?.value ?? '');
    if (ORDER.test(alias) && alias !== payId) CHECKOUT_TICKETS.set(siteId + ':' + alias, { ticket, expires });
  }
  return '/__ih/vmq/checkout/' + encodeURIComponent(siteId) + '?ticket=' + ticket;
}

function rewriteCheckout(rawText, render, config, siteId, secret, options = {}) {
  const raw = JSON.parse(rawText);
  const field = name => resolveJsonTargets(raw, config[name])[0]?.value;
  const link = field('link');
  if (typeof link !== 'string' || !/^(?:https?:\/\/[^\s]+|\/(?!\/)[^\\\s]*)$/i.test(link)) throw new Error('Invalid origin cashier link');
  let destination = link;
  if (config.mode === 'vmq') destination = issueDestination(siteId, String(field('order') ?? ''), raw, config, secret);
  const output = JSON.parse(render(rawText));
  const target = resolveJsonTargets(output, config.link)[0];
  if (!target || !target.parent) throw new Error('Cashier link field removed by a response rule');
  target.parent[target.key] = destination;
  if (config.mode === 'vmq' && config.qr) {
    // pay_url is a navigation target. qr_code is loaded as an image by some
    // origin pages, so it must use VMQ's image endpoint when one is available.
    // Putting the signed cashier URL into both fields makes those pages try to
    // load a 302 HTML response as an image and show “QR code failed”.
    const qrValue = typeof options.qrImageUrl === 'string' && options.qrImageUrl.trim()
      ? options.qrImageUrl.trim() : destination;
    const qrPath = config.qr.split('.');
    const qrTarget = resolveJsonTargets(output, config.qr)[0];
    if (!qrTarget) {
      const parent = resolveJsonTargets(output, qrPath.slice(0, -1).join('.'))[0]?.value;
      if (!parent || typeof parent !== 'object') throw new Error('Cashier QR field is missing');
      parent[qrPath.at(-1)] = qrValue;
    } else if (!qrTarget.parent) throw new Error('Cashier QR field is missing');
    else qrTarget.parent[qrTarget.key] = qrValue;
  }
  return JSON.stringify(output);
}

function checkoutParams(rawText, config) {
  const raw = JSON.parse(rawText);
  const payId = String(resolveJsonTargets(raw, config.order)[0]?.value ?? '');
  const amount = config.amount ? resolveJsonTargets(raw, config.amount)[0]?.value : undefined;
  const price = amount == null ? '' : String(amount);
  const type = /wh?x|wechat|weixin/i.test(String(config.channel || '')) ? '1' : '2';
  return { payId, price, type };
}

module.exports = { normalizeCheckout, checkoutSecret, readCheckoutTicket, rewriteCheckout, rewriteCheckoutQr, checkoutParams };

function rewriteCheckoutQr(rawText, config, siteId, url, secret, orderId = '', options = {}) {
  if (!secret || config.mode !== 'vmq' || !config.qr || !config.qrUrl) return rawText;
  if (!new RegExp(config.qrUrl).test(url)) return rawText;
  const output = JSON.parse(rawText);
  const publicOrigin = String(process.env.IH_VMQ_CHECKOUT_ORIGIN || '').replace(/\/$/, '');
  if (!/^https:\/\/[^/?#@\s]+$/i.test(publicOrigin)) throw new Error('VMQ checkout origin is not configured');
  const responseOrder = config.order ? resolveJsonTargets(output, config.order)[0]?.value : undefined;
  const fallbackOrder = ['data.out_trade_no', 'data.order_id', 'data.orderId', 'out_trade_no', 'order_id', 'orderId']
    .map(path => resolveJsonTargets(output, path)[0]?.value)
    .find(value => /^[A-Za-z0-9_.:-]{1,128}$/.test(String(value ?? '')));
  const candidates = [orderId, responseOrder, fallbackOrder]
    .map(value => String(value ?? '').match(/^[A-Za-z0-9_.:-]{1,128}$/)?.[0] || '')
    .filter(Boolean);
  const payId = candidates[0] || '';
  if (!payId) throw new Error('Cashier QR endpoint order id is missing');
  // The endpoint may contain the origin's native QR. Use the image generated
  // for the matching VMQ order when the checkout request was seen; otherwise
  // retain the signed cashier URL as a safe fallback.
  const remembered = candidates
    .map(candidate => CHECKOUT_TICKETS.get(siteId + ':' + candidate))
    .find(entry => entry && entry.expires > Date.now());
  const ticket = remembered
    ? remembered.ticket
    : issueCheckoutTicket(siteId, { pay_id: payId, price: '1.00', type: '2', qr_only: true }, secret);
  const canonicalOrder = remembered ? readCheckoutTicket(remembered.ticket, siteId, secret) : null;
  const cachedImage = typeof options.qrImageUrlFor === 'function'
    ? String(options.qrImageUrlFor(payId) || (canonicalOrder?.pay_id ? options.qrImageUrlFor(canonicalOrder.pay_id) : '') || '')
    : '';
  const destination = cachedImage || publicOrigin + '/__ih/vmq/checkout/' + encodeURIComponent(siteId) + '?ticket=' + ticket;
  const qrPath = config.qr.split('.');
  const targets = resolveJsonTargets(output, config.qr);
  if (targets.length) {
    for (const target of targets) target.parent[target.key] = destination;
  } else {
    const parent = resolveJsonTargets(output, qrPath.slice(0, -1).join('.'))[0]?.value;
    if (!parent || typeof parent !== 'object') throw new Error('Cashier QR endpoint field is missing');
    parent[qrPath.at(-1)] = destination;
  }
  return JSON.stringify(output);
}
