const { createHmac, timingSafeEqual } = require('node:crypto');
const { resolveJsonTargets } = require('./json-path');

const CHANNELS = new Map([
  ['1', '1'], ['wechat', '1'], ['weixin', '1'], ['wxpay', '1'], ['simplehub_wxpay', '1'],
  ['2', '2'], ['alipay', '2'], ['simplehub_alipay', '2'],
]);
const MONEY = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/;
const ORDER = /^[A-Za-z0-9_.:-]{1,128}$/;
const TTL = 30 * 60 * 1000;

function normalizeCheckout(raw) {
  const source = raw || {};
  const mode = source.mode ?? 'legacy';
  if (!['legacy', 'origin', 'vmq'].includes(mode)) throw new Error('Invalid cashier mode');
  const fields = { mode };
  if (mode === 'legacy') return fields;
  fields.path = String(source.path || '').trim();
  if (!/^\/(?!\/)[^?#\\\s]{1,239}$/.test(fields.path)) throw new Error('Cashier requires an exact upstream POST path');
  for (const name of mode === 'vmq' ? ['link', 'amount', 'order', 'channel'] : ['link']) {
    const value = String(source[name] || '').trim();
    if (value.length > 200 || !/^[\w-]+(?:\.[\w-]+)*$/.test(value) || value.split('.').some(key => ['__proto__', 'constructor', 'prototype'].includes(key))) {
      throw new Error('Invalid cashier JSON field: ' + name);
    }
    fields[name] = value;
  }
  if (mode === 'vmq' && source.qr) {
    const value = String(source.qr).trim();
    if (value.length > 200 || !/^[\w-]+(?:\.[\w-]+)*$/.test(value) || value.split('.').some(key => ['__proto__', 'constructor', 'prototype'].includes(key))) {
      throw new Error('Invalid cashier QR JSON field');
    }
    fields.qr = value;
  }
  if (mode === 'vmq' && new Set([fields.amount, fields.order, fields.channel, fields.link, ...(fields.qr ? [fields.qr] : [])]).size !== (fields.qr ? 5 : 4)) throw new Error('Cashier JSON fields must be distinct');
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

function rewriteCheckout(rawText, render, config, siteId, secret) {
  const raw = JSON.parse(rawText);
  const field = name => resolveJsonTargets(raw, config[name])[0]?.value;
  const link = field('link');
  if (typeof link !== 'string' || !/^(?:https?:\/\/[^\s]+|\/(?!\/)[^\\\s]*)$/i.test(link)) throw new Error('Invalid origin cashier link');
  let destination = link;
  if (config.mode === 'vmq') {
    const order = field('order');
    const amount = field('amount');
    const price = typeof amount === 'string' || typeof amount === 'number' ? String(amount) : '';
    const type = CHANNELS.get(String(field('channel') ?? '').toLowerCase());
    if (typeof order !== 'string' || !ORDER.test(order) || !MONEY.test(price) || Number(price) <= 0 || !type) throw new Error('Invalid cashier order data');
    const ticket = issueCheckoutTicket(siteId, { pay_id: order, price: Number(price).toFixed(2), type }, secret);
    destination = '/__ih/vmq/checkout/' + encodeURIComponent(siteId) + '?ticket=' + ticket;
  }
  const output = JSON.parse(render(rawText));
  const target = resolveJsonTargets(output, config.link)[0];
  if (!target || !target.parent) throw new Error('Cashier link field removed by a response rule');
  target.parent[target.key] = destination;
  if (config.mode === 'vmq' && config.qr) {
    const qrTarget = resolveJsonTargets(output, config.qr)[0];
    if (!qrTarget || !qrTarget.parent || typeof qrTarget.value !== 'string') throw new Error('Cashier QR field is missing or is not a string');
    const publicOrigin = String(process.env.IH_VMQ_CHECKOUT_ORIGIN || '').replace(/\/$/, '');
    if (!/^https:\/\/[^/?#@\s]+$/i.test(publicOrigin)) throw new Error('VMQ checkout origin is not configured');
    qrTarget.parent[qrTarget.key] = publicOrigin + destination;
  }
  return JSON.stringify(output);
}

module.exports = { normalizeCheckout, checkoutSecret, readCheckoutTicket, rewriteCheckout };
