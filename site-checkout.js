const { createHmac, timingSafeEqual } = require('node:crypto');
const { resolveJsonTargets, getJsonPath } = require('./json-path');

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

function amountFor(raw, config) {
  // The origin page charges its own pay_amount (which can include a gateway
  // cent adjustment). VMQ must create the same amount or the transfer cannot
  // be matched to this origin order.
  const payable = ['data.pay_amount', 'pay_amount', 'data.reallyPrice', 'reallyPrice']
    .map(path => getJsonPath(raw, path))
    .find(value => value != null && String(value).trim() !== '');
  if (payable != null) {
    const text = String(payable).trim();
    if (/^\d{1,12}(?:\.\d{1,4})?$/.test(text)) return text;
  }
  if (config.amount) {
    const value = getJsonPath(raw, config.amount);
    if (value == null || String(value).trim() === '') return '';
    return String(value);
  }
  return raw && raw.amount != null ? String(raw.amount) : '';
}

function channelFor(raw, config) {
  const channel = config.channel ? getJsonPath(raw, config.channel) : undefined;
  return /wh?x|wechat|weixin/i.test(String(channel ?? '')) ? '1' : '2';
}

function checkoutPrice(price) {
  const value = String(price ?? '');
  if (!/^\d{1,12}(?:\.\d{1,4})?$/.test(value)) return '';
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length <= 2) return value;
  const rounded = (whole + (fraction[2] >= '5' ? 1n : 0n).toString()).replace(/^0+(?=\d)/, '');
  return rounded + (fraction.slice(0, 2) ? '.' + fraction.slice(0, 2) : '');
}

function alignPrice(price, raw) {
  const origin = raw == null ? '' : String(raw);
  const rounded = checkoutPrice(price);
  if (!rounded || !(Number(rounded) > 0)) return rounded;
  if (!MONEY.test(origin) || Number(origin).toFixed(2) === rounded) return rounded;
  const cents = Number(rounded.replace('.', ''));
  for (let delta = 1; delta <= 99; delta++) {
    for (const value of [cents + delta, cents - delta]) {
      const candidate = (value / 100).toFixed(2);
      if (value > 0 && MONEY.test(candidate) && candidate !== origin) return candidate;
    }
  }
  return rounded;
}

function aliasOrderIds(raw) {
  return ['data.order_id', 'data.orderId', 'data.id', 'order_id', 'orderId', 'id']
    .map(path => String(resolveJsonTargets(raw, path)[0]?.value ?? ''))
    .filter(alias => ORDER.test(alias));
}

function issueDestination(siteId, payId, raw, config, secret) {
  const price = amountFor(raw, config);
  const type = channelFor(raw, config);
  if (!ORDER.test(payId) || !MONEY.test(price) || Number(price) <= 0) throw new Error('Invalid cashier order data');
  const ticket = issueCheckoutTicket(siteId, { pay_id: payId, price: Number(price).toFixed(2), type }, secret);
  const expires = Date.now() + TTL;
  CHECKOUT_TICKETS.set(siteId + ':' + payId, { ticket, expires });
  for (const alias of aliasOrderIds(raw)) {
    if (alias !== payId) CHECKOUT_TICKETS.set(siteId + ':' + alias, { ticket, expires });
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
    // The upstream checkout expects qr_code to contain a payment payload;
    // pay_url remains the VMQ cashier page used for navigation.
    const qrValue = typeof options.qrContent === 'string' && options.qrContent.trim()
      ? options.qrContent.trim() : destination;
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
  const fallbackOrder = ['data.out_trade_no', 'data.order_id', 'data.orderId', 'data.id', 'out_trade_no', 'order_id', 'orderId', 'id']
    .map(path => resolveJsonTargets(output, path)[0]?.value)
    .find(value => /^[A-Za-z0-9_.:-]{1,128}$/.test(String(value ?? '')));
  const candidates = [...new Set([responseOrder, fallbackOrder, orderId, ...aliasOrderIds(output)]
    .map(value => String(value ?? '').match(/^[A-Za-z0-9_.:-]{1,128}$/)?.[0] || '')
    .filter(Boolean))];
  const payId = candidates[0] || '';
  if (!payId) throw new Error('Cashier QR endpoint order id is missing');
  // The origin endpoint returns payment text, not an image. Reuse the remembered
  // VMQ order for the same origin order; otherwise create a signed fallback
  // ticket with this endpoint's real amount and channel instead of placeholders.
  let order = null;
  let ticket = '';
  for (const candidate of candidates) {
    const remembered = CHECKOUT_TICKETS.get(siteId + ':' + candidate);
    if (!remembered || remembered.expires <= Date.now()) continue;
    ticket = remembered.ticket;
    order = readCheckoutTicket(remembered.ticket, siteId, secret);
    if (order) break;
  }
  if (!order) {
    const amount = amountFor(output, config) || fallbackAmount(output);
    const fallbackPrice = alignPrice(Number(amount) > 0 ? amount : 0.01, amount);
    const type = channelFor(output, config);
    order = { pay_id: payId, price: fallbackPrice, type };
    ticket = issueCheckoutTicket(siteId, order, secret);
    const expires = Date.now() + TTL;
    for (const candidate of candidates) CHECKOUT_TICKETS.set(siteId + ':' + candidate, { ticket, expires });
  }
  const qrContentFor = typeof options.qrContentFor === 'function' ? options.qrContentFor : () => '';
  const qrContent = candidates
    .map(candidate => String(qrContentFor(candidate) || (order.pay_id ? qrContentFor(order.pay_id) : '') || ''))
    .find(Boolean) || '';
  const destination = qrContent || publicOrigin + '/__ih/vmq/checkout/' + encodeURIComponent(siteId) + '?ticket=' + ticket;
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
