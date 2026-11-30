const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizePaymentConfig, createPaymentService } = require('./payment-service');
const { createOriginRechargeService } = require('./origin-recharge-service');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-origin-recharge-test-'));
const calls = [];
let orderAmount = 2.02;
let orderSeq = 0;
let qrFailures = 0;
let payPageError = false;

function response(body, url = 'https://example.test/', status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    text: async () => typeof body === 'string' ? body : JSON.stringify(body),
  };
}

const fetchImpl = async (url, options = {}) => {
  calls.push({ url, method: options.method || 'GET', body: options.body || '' });
  if (url === 'https://8888ok.cc/api/v1/payment/orders') {
    return response({
      code: 0,
      data: {
        order_id: 14945,
        out_trade_no: 'sub2_TEST_' + (++orderSeq),
        pay_amount: orderAmount,
        pay_url: 'https://api.zxspro.cn/xpay/epay/submit.php?x=1',
        expires_at: '2026-12-01T00:00:00Z',
        payment_type: 'alipay',
        currency: 'CNY',
      },
    });
  }
  if (url.startsWith('https://api.zxspro.cn/xpay/')) {
    if (payPageError) return response('商户余额不足,请联系商户进行充值', 'https://api.zxspro.cn/xpay/epay/submit.php');
    return response('<html>cashier</html>', 'https://api.zxspro.cn/pay/XP-14945');
  }
  if (url.startsWith('https://api.zxspro.cn/api/order/qrcode')) {
    if (qrFailures > 0) {
      qrFailures -= 1;
      return response({ code: 500, message: 'temporary QR failure' }, url, 500);
    }
    return response({ code: 200, data: { type: 'qrcode', qrcode: 'https://qr.alipay.com/origin-test', scheme: 'alipays://platformapi/startapp?qrcode=origin-test' } });
  }
  return response({ code: 404, message: 'unexpected' }, url, 404);
};

const site = {
  id: 's1',
  name: '8888ok',
  enabled: true,
  targetBase: 'https://8888ok.cc',
  targetOrigin: 'https://8888ok.cc',
  proxyPrefix: '',
  proxyHosts: ['666.hacket.top'],
  payment: normalizePaymentConfig({
    enabled: true,
    adapter: 'xp_pay',
    require_user_approval: false,
    auto_dispatch: true,
    default_execution: 'qr_open_device',
    device_id: 'phone-1',
    recharge: {
      enabled: true,
      url: 'https://8888ok.cc/api/v1/payment/orders',
      token_env: 'IH_ORIGIN_8888_TOKEN',
      refresh_token_env: 'IH_ORIGIN_8888_REFRESH_TOKEN',
      qr_api_url: 'https://api.zxspro.cn/api/order/qrcode',
      qr_api_order_id_regex: '/pay/([^/?#]+)',
      amount_mode: 'settled',
      amount_multiplier: 1,
      body_template: {
        amount: '{{amount}}',
        payment_type: 'alipay',
        order_type: 'balance',
        is_mobile: false,
        payment_source: 'hosted_redirect',
        return_url: 'https://8888ok.cc/payment/result',
      },
    },
  }),
};

async function main() {
  const portableDefaults = normalizePaymentConfig({}).recharge;
  assert.equal(portableDefaults.enabled, false);
  assert.equal(portableDefaults.url, '');
  assert.equal(portableDefaults.token_env, 'IH_ORIGIN_TOKEN');
  assert.equal(portableDefaults.refresh_url, '');
  assert.equal(portableDefaults.qr_api_url, '');
  assert.equal(portableDefaults.qr_api_order_id_regex, '/([^/?#]+)(?:[?#]|$)');
  assert.throws(() => normalizePaymentConfig({ recharge: { enabled: true } }), /URL is required/);
  assert.equal(site.payment.recharge.enabled, true);
  assert.equal(site.payment.recharge.amount_mode, 'settled');
  assert.equal(site.payment.recharge.qr_api_order_id_regex, '/pay/([^/?#]+)');
  assert.throws(() => normalizePaymentConfig({ recharge: { enabled: true, amount_mode: 'fixed' } }), /fixed amount/);
  assert.throws(() => normalizePaymentConfig({ recharge: { enabled: true, amount_multiplier: 0 } }), /multiplier/);

  const paymentService = createPaymentService({
    stateFile: path.join(tmp, 'payment-state.json'),
    getSites: () => [site],
    env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' },
  });
  const origin = createOriginRechargeService({
    stateFile: path.join(tmp, 'origin-state.json'),
    getSites: () => [site],
    paymentService,
    env: {
      IH_DEVICE_AGENT_TOKEN: 'devtoken',
      IH_ORIGIN_8888_TOKEN: 'origin-token',
      IH_ORIGIN_8888_REFRESH_TOKEN: 'origin-refresh',
    },
    fetchImpl,
  });

  const queued = origin.enqueue({ site_id: 's1', pay_id: 'sub2_TEST_1', amount: '2.02', channel: 'alipay' });
  assert.equal(queued.duplicate, false);
  assert.equal(queued.job.status, 'queued');
  const duplicate = origin.enqueue({ site_id: 's1', pay_id: 'sub2_TEST_1', amount: '2.02' });
  assert.equal(duplicate.duplicate, true);

  const completed = await origin.process(queued.job.id);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.origin_order_ref, 'sub2_TEST_1');
  assert.equal(completed.xpay_order_id, 'XP-14945');
  assert.equal(completed.qr_content, 'https://qr.alipay.com/origin-test');
  assert.ok(completed.task_id);
  assert.equal(calls.filter(call => call.url === 'https://8888ok.cc/api/v1/payment/orders').length, 1);
  const orderCall = calls.find(call => call.url === 'https://8888ok.cc/api/v1/payment/orders');
  assert.equal(JSON.parse(orderCall.body).amount, 2.02);
  assert.match(orderCall.body, /"payment_type":"alipay"/);
  assert.equal(orderCall.method, 'POST');
  assert.ok(calls.some(call => call.url.includes('/api/order/qrcode')));
  const intent = paymentService.listIntents('s1').find(row => row.order_ref === 'origin:sub2_TEST_1');
  assert.ok(intent);
  assert.equal(intent.amount, '2.02');
  assert.equal(intent.status, 'dispatched');
  assert.equal(intent.qr_content, 'https://qr.alipay.com/origin-test');
  const task = paymentService.getTask(intent.task_id);
  assert.equal(task.device_id, 'phone-1');
  assert.equal(task.payload.qr_content, 'https://qr.alipay.com/origin-test');

  const fixedSite = { ...site, payment: normalizePaymentConfig({
    ...site.payment,
    recharge: { ...site.payment.recharge, amount_mode: 'fixed', fixed_amount: '1.00' },
  }) };
  const fixedService = createPaymentService({ stateFile: path.join(tmp, 'fixed-payment.json'), getSites: () => [fixedSite], env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' } });
  const fixedOrigin = createOriginRechargeService({ stateFile: path.join(tmp, 'fixed-origin.json'), getSites: () => [fixedSite], paymentService: fixedService, env: { IH_DEVICE_AGENT_TOKEN: 'devtoken', IH_ORIGIN_8888_TOKEN: 'origin-token' }, fetchImpl });
  const fixedQueued = fixedOrigin.enqueue({ site_id: 's1', pay_id: 'sub2_TEST_2', amount: '9.99' });
  const fixedCompleted = await fixedOrigin.process(fixedQueued.job.id);
  assert.equal(fixedCompleted.request_amount, '1.00');

  // A retry after the QR lookup failed must reuse the origin order instead of
  // creating a second real order at the original site.
  const beforeRetryOrders = calls.filter(call => call.url === 'https://8888ok.cc/api/v1/payment/orders').length;
  qrFailures = 1;
  const retryQueued = origin.enqueue({ site_id: 's1', pay_id: 'sub2_TEST_RETRY', amount: '3.03' });
  const retryFailed = await origin.process(retryQueued.job.id);
  assert.equal(retryFailed.status, 'failed');
  assert.match(retryFailed.error, /QR|temporary/);
  assert.ok(retryFailed.origin_order_ref);
  origin.retry(retryQueued.job.id);
  const retryCompleted = await origin.process(retryQueued.job.id);
  assert.equal(retryCompleted.status, 'completed');
  const afterRetryOrders = calls.filter(call => call.url === 'https://8888ok.cc/api/v1/payment/orders').length;
  assert.equal(afterRetryOrders, beforeRetryOrders + 1);
  assert.ok(retryCompleted.qr_content.startsWith('https://qr.alipay.com/'));

  payPageError = true;
  const rejectedQueued = origin.enqueue({ site_id: 's1', pay_id: 'sub2_TEST_REJECTED', amount: '4.04' });
  const rejected = await origin.process(rejectedQueued.job.id);
  assert.equal(rejected.status, 'failed');
  assert.match(rejected.error, /商户余额不足|Origin pay page rejected/);
  payPageError = false;
  const beforeFresh = calls.filter(call => call.url === 'https://8888ok.cc/api/v1/payment/orders').length;
  origin.retry(rejectedQueued.job.id, { fresh: true });
  const freshCompleted = await origin.process(rejectedQueued.job.id);
  assert.equal(freshCompleted.status, 'completed');
  assert.notEqual(freshCompleted.origin_order_ref, rejected.origin_order_ref);
  assert.equal(calls.filter(call => call.url === 'https://8888ok.cc/api/v1/payment/orders').length, beforeFresh + 1);

  const noTokenSite = { ...site, payment: normalizePaymentConfig({ ...site.payment, recharge: { ...site.payment.recharge, token_env: 'MISSING_TOKEN' } }) };
  const noTokenPayment = createPaymentService({ stateFile: path.join(tmp, 'no-token-payment.json'), getSites: () => [noTokenSite], env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' } });
  const noTokenOrigin = createOriginRechargeService({ stateFile: path.join(tmp, 'no-token-origin.json'), getSites: () => [noTokenSite], paymentService: noTokenPayment, env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' }, fetchImpl });
  const noTokenQueued = noTokenOrigin.enqueue({ site_id: 's1', pay_id: 'sub2_TEST_3', amount: '1.00' });
  const failed = await noTokenOrigin.process(noTokenQueued.job.id);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /token/i);

  // Regression guard: the service must read process.env when no explicit env is
  // passed. A local function named `process` used to shadow the Node global.
  process.env.IH_ORIGIN_8888_TOKEN = 'from-process-env';
  const defaultEnvService = createOriginRechargeService({
    stateFile: path.join(tmp, 'default-env-origin.json'),
    getSites: () => [site],
    paymentService,
  });
  assert.equal(defaultEnvService.status('s1').token_configured, true);
  delete process.env.IH_ORIGIN_8888_TOKEN;

  console.log('PASS: origin recharge amount control, idempotency, order creation, cashier QR lookup and phone dispatch.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
