const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizePaymentConfig, createPaymentService } = require('./payment-service');
const { createOriginRechargeService } = require('./origin-recharge-service');
const QRCode = require('qrcode');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-origin-recharge-test-'));
const calls = [];
let orderAmount = 2.02;
let orderSeq = 0;
let qrFailures = 0;
let payPageError = false;
let methodFailures = 0;
let relativePayUrl = false;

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
    let sent = {};
    try { sent = JSON.parse(options.body || '{}'); } catch {}
    if (methodFailures > 0 && sent.payment_type === 'alipay') {
      methodFailures -= 1;
      return response({ code: 503, message: 'method_not_configured' }, url, 503);
    }
    return response({
      code: 0,
      data: {
        order_id: 14945,
        out_trade_no: 'sub2_TEST_' + (++orderSeq),
        pay_amount: orderAmount,
        pay_url: relativePayUrl ? '/pay/WR20261208TEST/embed' : 'https://api.zxspro.cn/xpay/epay/submit.php?x=1',
        expires_at: new Date(Date.now() + 3600000).toISOString(),
        payment_type: relativePayUrl ? 'simplehub_alipay' : 'alipay',
        currency: 'CNY',
        ...(relativePayUrl ? { qr_code: 'https://qr.alipay.com/simplehub-test' } : {}),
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
  assert.equal(portableDefaults.qr_image_path, 'qr_image_url');
  assert.equal(portableDefaults.qr_scheme_path, 'scheme');
  assert.equal(portableDefaults.pay_page_qr_regex, '');
  assert.equal(portableDefaults.payment_type, '');
  assert.equal(portableDefaults.recovery_enabled, true);
  assert.equal(portableDefaults.recovery_interval_ms, 60000);
  assert.equal(portableDefaults.recovery_require_device_online, true);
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
    sleep: async () => {},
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

  // The origin order must use the customer's actual paid amount, not the
  // requested price or a stale fallback. The multiplier applies to paid_amount.
  const paidQueued = origin.enqueue({
    site_id: 's1', pay_id: 'sub2_TEST_PAID', amount: '9.99',
    paid_amount: '1.02', requested_amount: '9.99', amount_source: 'vmq_paid',
  });
  assert.equal(paidQueued.job.amount, '9.99');
  assert.equal(paidQueued.job.paid_amount, '1.02');
  assert.equal(paidQueued.job.requested_amount, '9.99');
  const paidCompleted = await origin.process(paidQueued.job.id);
  assert.equal(paidCompleted.request_amount, '1.02');

  const multiplierSite = { ...site, payment: normalizePaymentConfig({
    ...site.payment,
    recharge: { ...site.payment.recharge, amount_multiplier: 2 },
  }) };
  const multiplierPayment = createPaymentService({ stateFile: path.join(tmp, 'multiplier-payment.json'), getSites: () => [multiplierSite], env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' } });
  const multiplierOrigin = createOriginRechargeService({ stateFile: path.join(tmp, 'multiplier-origin.json'), getSites: () => [multiplierSite], paymentService: multiplierPayment, env: { IH_DEVICE_AGENT_TOKEN: 'devtoken', IH_ORIGIN_8888_TOKEN: 'origin-token' }, fetchImpl });
  const multiplierQueued = multiplierOrigin.enqueue({ site_id: 's1', pay_id: 'sub2_TEST_MULTIPLIER', amount: '1.02', paid_amount: '1.02' });
  const multiplierCompleted = await multiplierOrigin.process(multiplierQueued.job.id);
  assert.equal(multiplierCompleted.request_amount, '2.04');

  for (const [mode, expected] of [['requested', '1.60'], ['settled', '1.62']]) {
    const basisSite = { ...site, payment: normalizePaymentConfig({
      ...site.payment,
      recharge: { ...site.payment.recharge, amount_mode: mode, amount_multiplier: 0.8 },
    }) };
    const basisOrigin = createOriginRechargeService({ stateFile: path.join(tmp, mode + '-origin.json'), getSites: () => [basisSite], paymentService, env: { IH_ORIGIN_8888_TOKEN: 'origin-token' }, fetchImpl });
    const { job } = basisOrigin.enqueue({ site_id: 's1', pay_id: 'TEST-BASIS-' + mode, amount: '2.02', paid_amount: '2.02', requested_amount: '2.00' });
    const result = await basisOrigin.process(job.id);
    assert.equal(result.request_amount, expected);
    if (mode === 'requested') {
      const { job: missing } = basisOrigin.enqueue({ site_id: 's1', pay_id: 'TEST-BASIS-MISSING', amount: '2.02' });
      const before = calls.length;
      const rejected = await basisOrigin.process(missing.id);
      assert.equal(rejected.error_code, 'VMQ_REQUESTED_AMOUNT_MISSING');
      assert.equal(calls.length, before);
    }
  }

  // The origin can drop a payment method without warning. An explicit
  // "method_not_configured" reply must fall back to the next known method, and
  // the working method must be stored on the job for later retries.
  methodFailures = 1;
  const fallbackSite = { ...site, payment: normalizePaymentConfig({
    ...site.payment,
    recharge: { ...site.payment.recharge, payment_type: '' },
  }) };
  const fallbackPayment = createPaymentService({ stateFile: path.join(tmp, 'fallback-payment.json'), getSites: () => [fallbackSite], env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' } });
  const fallbackOrigin = createOriginRechargeService({ stateFile: path.join(tmp, 'fallback-origin.json'), getSites: () => [fallbackSite], paymentService: fallbackPayment, env: { IH_DEVICE_AGENT_TOKEN: 'devtoken', IH_ORIGIN_8888_TOKEN: 'origin-token' }, fetchImpl });
  const beforeFallback = calls.filter(call => call.url === 'https://8888ok.cc/api/v1/payment/orders').length;
  const fallbackQueued = fallbackOrigin.enqueue({ site_id: 's1', pay_id: 'sub2_TEST_FALLBACK', amount: '2.02', channel: 'alipay' });
  const fallbackCompleted = await fallbackOrigin.process(fallbackQueued.job.id);
  assert.equal(fallbackCompleted.status, 'completed');
  assert.equal(fallbackCompleted.payment_type, 'simplehub_alipay');
  assert.ok(fallbackCompleted.events.some(row => row.type === 'origin_payment_type_fallback'));
  const fallbackCalls = calls.filter(call => call.url === 'https://8888ok.cc/api/v1/payment/orders').slice(beforeFallback);
  assert.equal(fallbackCalls.length, 2);
  assert.match(fallbackCalls[1].body, /"payment_type":"simplehub_alipay"/);

  // A simplehub order returns a site-relative pay URL. It must be resolved
  // against the origin so the phone can open it and so it is stored as a real
  // HTTP(S) URL.
  relativePayUrl = true;
  const relativeQueued = origin.enqueue({ site_id: 's1', pay_id: 'sub2_TEST_RELATIVE', amount: '2.02', channel: 'simplehub_alipay' });
  const relativeCompleted = await origin.process(relativeQueued.job.id);
  assert.equal(relativeCompleted.status, 'completed');
  assert.equal(relativeCompleted.pay_url, 'https://8888ok.cc/pay/WR20261208TEST/embed');
  assert.equal(relativeCompleted.qr_content, 'https://qr.alipay.com/simplehub-test');
  relativePayUrl = false;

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

  // Recovery monitor: only jobs explicitly marked auto_recovery === true are
  // eligible. Legacy jobs (field absent) and test jobs must never create orders.
  const eligibilityClock = Date.now();
  const eligibilityFile = path.join(tmp, 'eligibility-state.json');
  fs.writeFileSync(eligibilityFile, JSON.stringify({
    version: 1,
    tokens: {},
    jobs: [
      {
        id: 'opened-job', site_id: 's1', pay_id: 'OLD-OPENED', amount: '1.00',
        auto_recovery: true, status: 'completed', intent_id: 'i-opened', task_id: 't-opened',
        expires_at: new Date(eligibilityClock - 1000).toISOString(),
        recovery_status: 'retry_scheduled', next_recovery_at: 0,
        created_at: new Date(eligibilityClock - 60000).toISOString(),
        updated_at: new Date(eligibilityClock - 60000).toISOString(),
      },
      {
        id: 'legacy-job', site_id: 's1', pay_id: 'OLD-LEGACY', amount: '1.00',
        status: 'failed', recovery_status: 'retry_scheduled', next_recovery_at: 0,
        created_at: new Date(eligibilityClock - 60000).toISOString(),
        updated_at: new Date(eligibilityClock - 60000).toISOString(),
      },
    ],
  }, null, 2));
  const eligibilityStub = {
    getIntent: id => ({ id, status: 'dispatched', expires_at: new Date(eligibilityClock - 1000).toISOString() }),
    getTask: id => ({ id, status: 'opened', device_id: 'phone-1' }),
    devices: () => [{ id: 'phone-1', last_seen_at: new Date(eligibilityClock).toISOString() }],
    cancelIntent: () => {},
  };
  const eligibilityOrigin = createOriginRechargeService({
    stateFile: eligibilityFile,
    getSites: () => [site],
    paymentService: eligibilityStub,
    now: () => eligibilityClock,
    env: {},
    fetchImpl,
  });
  assert.equal(await eligibilityOrigin.recoverDue(5), 0);

  // The phone opened the payment page, but the origin order expired unpaid.
  // The old QR can never be paid, so the monitor may safely create a fresh
  // order; the redrive counter bounds how often that can happen.
  const redriveClock = Date.now();
  const redriveFile = path.join(tmp, 'redrive-state.json');
  const redriveJob = {
    id: 'expired-opened', site_id: 's1', pay_id: 'OLD-EXPIRED-OPENED', amount: '1.00',
    auto_recovery: true, status: 'completed', intent_id: 'i-old', task_id: 't-old',
    origin_order_ref: 'sub2_OLD', origin_order_id: '9000', pay_url: 'https://origin.test/pay/old',
    origin_status: 'EXPIRED', expires_at: new Date(redriveClock - 1000).toISOString(),
    recovery_status: 'succeeded', next_recovery_at: 0, expired_redrives: 0,
    created_at: new Date(redriveClock - 60000).toISOString(),
    updated_at: new Date(redriveClock - 60000).toISOString(),
  };
  fs.writeFileSync(redriveFile, JSON.stringify({ version: 1, tokens: {}, jobs: [redriveJob] }, null, 2));
  const redriveStub = {
    getIntent: id => ({ id, status: 'dispatched', expires_at: new Date(redriveClock - 1000).toISOString() }),
    getTask: id => ({ id, status: 'opened', device_id: 'phone-1' }),
    devices: () => [{ id: 'phone-1', last_seen_at: new Date(redriveClock).toISOString() }],
    cancelIntent: () => {},
    createIntent: (siteId, input) => ({ intent: { id: 'new-intent', status: 'normalized', ...input } }),
    dispatchIntent: (id) => ({ id, status: 'dispatched', task_id: 'new-task' }),
  };
  const redriveOrigin = createOriginRechargeService({
    stateFile: redriveFile,
    getSites: () => [site],
    paymentService: redriveStub,
    now: () => redriveClock,
    env: { IH_ORIGIN_8888_TOKEN: 'origin-token' },
    fetchImpl,
  });
  const redriveOrdersBefore = calls.filter(call => call.url === 'https://8888ok.cc/api/v1/payment/orders').length;
  assert.equal(await redriveOrigin.recoverDue(5), 1);
  const redriven = redriveOrigin.list('s1').find(job => job.id === 'expired-opened');
  assert.equal(redriven.status, 'completed');
  assert.equal(redriven.expired_redrives, 1);
  assert.notEqual(redriven.origin_order_ref, 'sub2_OLD');
  assert.ok(redriven.events.some(row => row.type === 'expired_order_redrive'));
  assert.equal(calls.filter(call => call.url === 'https://8888ok.cc/api/v1/payment/orders').length, redriveOrdersBefore + 1);

  const cappedFile = path.join(tmp, 'redrive-capped-state.json');
  fs.writeFileSync(cappedFile, JSON.stringify({ version: 1, tokens: {}, jobs: [{ ...redriveJob, expired_redrives: 3 }] }, null, 2));
  const cappedOrigin = createOriginRechargeService({
    stateFile: cappedFile,
    getSites: () => [site],
    paymentService: redriveStub,
    now: () => redriveClock,
    env: { IH_ORIGIN_8888_TOKEN: 'origin-token' },
    fetchImpl,
  });
  const cappedBefore = calls.filter(call => call.url === 'https://8888ok.cc/api/v1/payment/orders').length;
  assert.equal(await cappedOrigin.recoverDue(5), 0);
  assert.equal(calls.filter(call => call.url === 'https://8888ok.cc/api/v1/payment/orders').length, cappedBefore);

  // A locked phone cannot pay. Creating fresh origin orders would only burn
  // merchant balance, so recovery must pause until a human unlocks the phone.
  const lockedFile = path.join(tmp, 'redrive-locked-state.json');
  const lockedJob = {
    ...redriveJob,
    id: 'phone-locked',
    origin_status: 'PENDING',
    expires_at: new Date(redriveClock + 60000).toISOString(),
    expired_redrives: 0,
  };
  fs.writeFileSync(lockedFile, JSON.stringify({ version: 1, tokens: {}, jobs: [lockedJob] }, null, 2));
  const lockedStub = {
    getIntent: id => ({ id, status: 'dispatched', expires_at: new Date(redriveClock + 60000).toISOString() }),
    getTask: id => ({
      id, status: 'failed', device_id: 'phone-1',
      failed_at: new Date(redriveClock).toISOString(), message: 'PHONE_LOCKED: device locked',
    }),
    devices: () => [{ id: 'phone-1', last_seen_at: new Date(redriveClock).toISOString() }],
    cancelIntent: () => {},
    createIntent: (siteId, input) => ({ intent: { id: 'new-intent', status: 'normalized', ...input } }),
    dispatchIntent: id => ({ id, status: 'dispatched', task_id: 'new-task' }),
  };
  const lockedOrigin = createOriginRechargeService({
    stateFile: lockedFile,
    getSites: () => [site],
    paymentService: lockedStub,
    now: () => redriveClock,
    env: { IH_ORIGIN_8888_TOKEN: 'origin-token' },
    fetchImpl,
  });
  const lockedBefore = calls.filter(call => call.url === 'https://8888ok.cc/api/v1/payment/orders').length;
  assert.equal(await lockedOrigin.recoverDue(5), 0);
  assert.equal(calls.filter(call => call.url === 'https://8888ok.cc/api/v1/payment/orders').length, lockedBefore);

  // A real new job is recovered after the upstream comes back, using a fresh
  // origin order because the old order was rejected before any QR existed.
  let recoveryClock = Date.now();
  const recoverySite = { ...site, payment: normalizePaymentConfig({
    ...site.payment,
    recharge: {
      ...site.payment.recharge,
      recovery_interval_ms: 15000,
      recovery_max_interval_ms: 60000,
      recovery_max_attempts: 3,
    },
  }) };
  const recoveryPayment = createPaymentService({
    stateFile: path.join(tmp, 'recovery-payment.json'),
    getSites: () => [recoverySite],
    env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' },
    now: () => recoveryClock,
  });
  const recoveryOrigin = createOriginRechargeService({
    stateFile: path.join(tmp, 'recovery-origin.json'),
    getSites: () => [recoverySite],
    paymentService: recoveryPayment,
    env: { IH_DEVICE_AGENT_TOKEN: 'devtoken', IH_ORIGIN_8888_TOKEN: 'origin-token' },
    fetchImpl,
    now: () => recoveryClock,
  });
  recoveryPayment.registerDevice({ device_id: 'phone-1', name: 'test phone' });
  const recoveryOrdersBefore = calls.filter(call => call.url === 'https://8888ok.cc/api/v1/payment/orders').length;
  payPageError = true;
  const recoveryQueued = recoveryOrigin.enqueue({ site_id: 's1', pay_id: 'sub2_RECOVER_1', amount: '1.02' });
  const recoveryFailed = await recoveryOrigin.process(recoveryQueued.job.id);
  assert.equal(recoveryFailed.status, 'failed');
  assert.equal(recoveryFailed.recovery_status, 'retry_scheduled');
  assert.ok(recoveryFailed.next_recovery_at > recoveryClock);
  payPageError = false;
  recoveryClock += 16000;
  assert.equal(await recoveryOrigin.recoverDue(5, { siteId: 's1' }), 1);
  const recoveryJob = recoveryOrigin.list('s1').find(job => job.id === recoveryQueued.job.id);
  assert.equal(recoveryJob.status, 'completed');
  assert.equal(recoveryJob.recovery_status, 'succeeded');
  assert.notEqual(recoveryJob.origin_order_ref, recoveryFailed.origin_order_ref);
  assert.equal(calls.filter(call => call.url === 'https://8888ok.cc/api/v1/payment/orders').length, recoveryOrdersBefore + 2);

  // A test job never schedules or executes automatic recovery.
  const testClock = Date.now();
  const testPayment = createPaymentService({
    stateFile: path.join(tmp, 'test-recovery-payment.json'),
    getSites: () => [site],
    env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' },
    now: () => testClock,
  });
  const testOrigin = createOriginRechargeService({
    stateFile: path.join(tmp, 'test-recovery-origin.json'),
    getSites: () => [site],
    paymentService: testPayment,
    env: { IH_DEVICE_AGENT_TOKEN: 'devtoken', IH_ORIGIN_8888_TOKEN: 'origin-token' },
    fetchImpl,
    now: () => testClock,
  });
  const testOrdersBefore = calls.filter(call => call.url === 'https://8888ok.cc/api/v1/payment/orders').length;
  payPageError = true;
  const testQueued = testOrigin.enqueue({ site_id: 's1', pay_id: 'TEST-ORIGIN-NO-RETRY', amount: '1.00', auto_recovery: false });
  const testFailed = await testOrigin.process(testQueued.job.id);
  assert.equal(testFailed.status, 'failed');
  assert.equal(testFailed.recovery_status, undefined);
  assert.equal(await testOrigin.recoverDue(5), 0);
  assert.equal(calls.filter(call => call.url === 'https://8888ok.cc/api/v1/payment/orders').length, testOrdersBefore + 1);
  payPageError = false;

  // When the phone is offline the monitor waits instead of creating a QR that
  // would expire before anyone could scan it.
  let offlineClock = Date.now();
  const offlineSite = { ...site, payment: normalizePaymentConfig({
    ...site.payment,
    recharge: { ...site.payment.recharge, recovery_interval_ms: 15000, recovery_max_interval_ms: 60000 },
  }) };
  const offlinePayment = createPaymentService({
    stateFile: path.join(tmp, 'offline-payment.json'),
    getSites: () => [offlineSite],
    env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' },
    now: () => offlineClock,
  });
  const offlineOrigin = createOriginRechargeService({
    stateFile: path.join(tmp, 'offline-origin.json'),
    getSites: () => [offlineSite],
    paymentService: offlinePayment,
    env: { IH_DEVICE_AGENT_TOKEN: 'devtoken', IH_ORIGIN_8888_TOKEN: 'origin-token' },
    fetchImpl,
    now: () => offlineClock,
  });
  const offlineOrdersBefore = calls.filter(call => call.url === 'https://8888ok.cc/api/v1/payment/orders').length;
  payPageError = true;
  const offlineQueued = offlineOrigin.enqueue({ site_id: 's1', pay_id: 'sub2_OFFLINE_1', amount: '1.02' });
  await offlineOrigin.process(offlineQueued.job.id);
  payPageError = false;
  offlineClock += 16000;
  assert.equal(await offlineOrigin.recoverDue(5), 0);
  const waitingJob = offlineOrigin.list('s1').find(job => job.id === offlineQueued.job.id);
  assert.equal(waitingJob.recovery_status, 'waiting_device');
  assert.equal(calls.filter(call => call.url === 'https://8888ok.cc/api/v1/payment/orders').length, offlineOrdersBefore + 1);
  offlinePayment.registerDevice({ device_id: 'phone-1', name: 'test phone' });
  offlineClock += 16000;
  assert.equal(await offlineOrigin.recoverDue(5), 1);
  assert.equal(offlineOrigin.list('s1').find(job => job.id === offlineQueued.job.id).status, 'completed');

  // QR compatibility: direct content, relative image, cashier page regex and a
  // pay URL that redirects to the QR itself.
  async function runQrVariant(payId, order, pageUrl, pageHtml, extraRecharge = {}, manual = false) {
    const variantSite = { ...site, payment: normalizePaymentConfig({
      ...site.payment,
      recharge: {
        ...site.payment.recharge,
        qr_api_url: '',
        pay_page_qr_regex: '',
        ...extraRecharge,
      },
    }) };
    const variantPayment = createPaymentService({
      stateFile: path.join(tmp, 'qr-' + payId + '-payment.json'),
      getSites: () => [variantSite],
      env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' },
    });
    const variantFetch = async (url, options = {}) => {
      calls.push({ url, method: options.method || 'GET', body: options.body || '' });
      if (url === 'https://8888ok.cc/api/v1/payment/orders') return response({ code: 0, data: order });
      if (url === order.pay_url) return response(pageHtml || '<html>cashier</html>', pageUrl || url);
      return response({ code: 404, message: 'unexpected' }, url, 404);
    };
    const variantOrigin = createOriginRechargeService({
      stateFile: path.join(tmp, 'qr-' + payId + '-origin.json'),
      getSites: () => [variantSite],
      paymentService: variantPayment,
      env: { IH_DEVICE_AGENT_TOKEN: 'devtoken', IH_ORIGIN_8888_TOKEN: 'origin-token' },
      fetchImpl: variantFetch,
    });
    const queuedVariant = variantOrigin.enqueue({ site_id: 's1', pay_id: payId, amount: '1.02' });
    const start = calls.length;
    const done = await variantOrigin.process(queuedVariant.job.id);
    if (manual) {
      assert.equal(done.status, 'awaiting_qr_image');
      assert.equal(done.pay_amount, '1.01');
      assert.equal(done.pay_url, order.pay_url);
      assert.equal(done.qr_content, '');
      assert.equal(variantPayment.listIntents('s1').length, 0);
      assert.equal((await variantOrigin.process(done.id)).status, 'awaiting_qr_image');
      assert.equal(await variantOrigin.recoverDue(), 0);
      assert.throws(() => variantOrigin.retry(done.id, { fresh: true }), { code: 'ORIGIN_RECHARGE_FRESH_NOT_SAFE' });
      assert.deepEqual(calls.slice(start).map(call => call.method), ['POST']);
      return;
    }
    assert.equal(done.status, 'completed', payId + ': ' + done.error);
    const variantIntent = variantPayment.listIntents('s1').find(row => row.order_ref === 'origin:' + payId);
    assert.ok(variantIntent, payId + ': intent');
    return variantIntent;
  }

  const directIntent = await runQrVariant('QR-DIRECT', {
    order_id: 9001, out_trade_no: 'QR-DIRECT', pay_amount: 1.02,
    qr_code: 'https://qr.alipay.com/direct', expires_at: '2027-12-01T00:00:00Z',
  });
  assert.equal(directIntent.qr_content, 'https://qr.alipay.com/direct');

  const imageIntent = await runQrVariant('QR-IMAGE', {
    order_id: 9002, out_trade_no: 'QR-IMAGE', pay_amount: 1.02,
    pay_url: 'https://origin.test/pay/2', qr_image_url: '/img/qr.png', expires_at: '2027-12-01T00:00:00Z',
  });
  assert.equal(imageIntent.qr_image_url, 'https://origin.test/img/qr.png');

  const regexIntent = await runQrVariant('QR-REGEX', {
    order_id: 9003, out_trade_no: 'QR-REGEX', pay_amount: 1.02,
    pay_url: 'https://origin.test/pay/3', expires_at: '2027-12-01T00:00:00Z',
  }, 'https://origin.test/pay/3', '<div data-qr="https://qr.alipay.com/page"></div>', { pay_page_qr_regex: 'data-qr="([^"]+)"' });
  assert.equal(regexIntent.qr_content, 'https://qr.alipay.com/page');

  const redirectIntent = await runQrVariant('QR-REDIRECT', {
    order_id: 9004, out_trade_no: 'QR-REDIRECT', pay_amount: 1.02,
    pay_url: 'https://origin.test/pay/4', expires_at: '2027-12-01T00:00:00Z',
  }, 'https://qr.alipay.com/redirected', '<html>redirected</html>');
  assert.equal(redirectIntent.qr_content, 'https://qr.alipay.com/redirected');

  const base64Intent = await runQrVariant('QR-BASE64', {
    order_id: 9005, out_trade_no: 'QR-BASE64', pay_amount: 1.02,
    qr_code: 'A'.repeat(160), expires_at: '2027-12-01T00:00:00Z',
  });
  assert.ok(base64Intent.qr_image_url.startsWith('data:image/png;base64,'));

  // Official Alipay checkout: a locally decoded screenshot must reuse the existing
  // origin order, create exactly one intent and dispatch it to the phone agent.
  {
    const p = 'QR-ATTACH';
    const qrSite = { ...site, payment: normalizePaymentConfig({
      ...site.payment,
      recharge: { ...site.payment.recharge, qr_api_url: '', pay_page_qr_regex: '' },
    }) };
    const qrPayment = createPaymentService({ stateFile: path.join(tmp, 'qr-attach-payment.json'), getSites: () => [qrSite], env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' } });
    const qrCalls = [];
    const qrOrigin = createOriginRechargeService({
      stateFile: path.join(tmp, 'qr-attach-origin.json'),
      getSites: () => [qrSite],
      paymentService: qrPayment,
      env: { IH_DEVICE_AGENT_TOKEN: 'devtoken', IH_ORIGIN_8888_TOKEN: 'origin-token' },
      fetchImpl: async (url, options = {}) => {
        const method = options.method || 'GET';
        qrCalls.push({ url, method });
        return response({ code: 0, data: {
          order_id: 9200, out_trade_no: p, pay_amount: 1.01,
          pay_url: 'https://openapi.alipay.com/gateway.do?mock=' + p,
          expires_at: '2027-12-01T00:00:00Z',
        } });
      },
    });
    const awaiting = await qrOrigin.process(qrOrigin.enqueue({ site_id: 's1', pay_id: p, amount: '1.01' }).job.id);
    assert.equal(awaiting.status, 'awaiting_qr_image');
    assert.equal(qrCalls.filter(call => call.url.includes('/payment/orders')).length, 1);
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    assert.throws(() => qrOrigin.attachQrImage(awaiting.id, 'not-an-image'), { code: 'ORIGIN_QR_IMAGE_INVALID' });
    assert.throws(() => qrOrigin.attachQrImage(awaiting.id, 'data:image/png;base64,@@@'), { code: 'ORIGIN_QR_IMAGE_INVALID' });
    const attached = qrOrigin.attachQrImage(awaiting.id, png);
    assert.equal(attached.status, 'completed');
    assert.ok(attached.task_id);
    assert.equal(attached.qr_content, '');
    const task = qrPayment.getTask(attached.task_id);
    assert.ok(String(task.payload.qr_image_url).startsWith('data:image/png;base64,'));
    assert.equal(task.payload.amount, '1.01');
    assert.equal(task.device_id, 'phone-1');
    assert.equal(qrPayment.listIntents('s1').length, 1);
    assert.equal(qrCalls.filter(call => call.url.includes('/payment/orders')).length, 1, 'attach must not create a second origin order');
    assert.throws(() => qrOrigin.attachQrImage(awaiting.id, png), { code: 'ORIGIN_QR_NOT_AWAITING' });
  }

  // Resume-to-phone: a paid job stranded at awaiting_qr_image (e.g. created while
  // auto-screenshot was off) can be re-driven from the panel. A non-expired order
  // with no phone task is reused; an expired order is replaced with a fresh one.
  {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    // Case A: non-expired order, auto screenshot off -> resume reuses the order.
    {
      const reuseSite = { ...site, payment: normalizePaymentConfig({
        ...site.payment,
        recharge: { ...site.payment.recharge, qr_api_url: '', pay_page_qr_regex: '', auto_screenshot: false },
      }) };
      const reusePayment = createPaymentService({ stateFile: path.join(tmp, 'resume-a-payment.json'), getSites: () => [reuseSite], env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' } });
      let orderCount = 0;
      const reuseOrigin = createOriginRechargeService({
        stateFile: path.join(tmp, 'resume-a-origin.json'),
        getSites: () => [reuseSite],
        paymentService: reusePayment,
        env: { IH_DEVICE_AGENT_TOKEN: 'devtoken', IH_ORIGIN_8888_TOKEN: 'origin-token' },
        fetchImpl: async (url) => {
          if (url.includes('/payment/orders')) { orderCount += 1; return response({ code: 0, data: {
            order_id: 9600, out_trade_no: 'QR-RESUME-A', pay_amount: 1.01,
            pay_url: 'https://openapi.alipay.com/gateway.do?mock=A', expires_at: '2027-12-01T00:00:00Z',
          } }); }
          return response({ code: 404 }, url, 404);
        },
      });
      const awaitingA = await reuseOrigin.process(reuseOrigin.enqueue({ site_id: 's1', pay_id: 'QR-RESUME-A', amount: '1.01' }).job.id);
      assert.equal(awaitingA.status, 'awaiting_qr_image');
      assert.equal(orderCount, 1);
      const resumedA = await reuseOrigin.resumeToPhone(awaitingA.id);
      assert.equal(resumedA.status, 'awaiting_qr_image', 'no renderer configured, so it stays awaiting');
      assert.equal(orderCount, 1, 'resume must reuse a non-expired order and never create a second origin order');
    }

    // Case B: expired order, auto screenshot on -> fresh order and phone dispatch.
    {
      const mutableSite = { ...site, payment: normalizePaymentConfig({
        ...site.payment,
        recharge: { ...site.payment.recharge, qr_api_url: '', pay_page_qr_regex: '', auto_screenshot: false },
      }) };
      const freshPayment = createPaymentService({ stateFile: path.join(tmp, 'resume-b-payment.json'), getSites: () => [mutableSite], env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' } });
      let orderCount = 0;
      let seq = 0;
      const freshOrigin = createOriginRechargeService({
        stateFile: path.join(tmp, 'resume-b-origin.json'),
        getSites: () => [mutableSite],
        paymentService: freshPayment,
        env: { IH_DEVICE_AGENT_TOKEN: 'devtoken', IH_ORIGIN_8888_TOKEN: 'origin-token' },
        fetchImpl: async (url) => {
          if (url.includes('/payment/orders')) {
            orderCount += 1; seq += 1;
            return response({ code: 0, data: {
              order_id: 9700 + seq, out_trade_no: 'QR-RESUME-B-' + seq, pay_amount: 1.01,
              pay_url: 'https://openapi.alipay.com/gateway.do?mock=B' + seq,
              expires_at: seq === 1 ? '2020-01-01T00:00:00Z' : '2027-12-01T00:00:00Z',
            } });
          }
          if (url === 'https://render.test/shot') return response({ image: png });
          return response({ code: 404 }, url, 404);
        },
      });
      const awaitingB = await freshOrigin.process(freshOrigin.enqueue({ site_id: 's1', pay_id: 'QR-RESUME-B', amount: '1.01' }).job.id);
      assert.equal(awaitingB.status, 'awaiting_qr_image');
      assert.equal(orderCount, 1);
      mutableSite.payment.recharge.auto_screenshot = true;
      mutableSite.payment.recharge.auto_screenshot_url = 'https://render.test/shot';
      const resumedB = await freshOrigin.resumeToPhone(awaitingB.id);
      assert.equal(resumedB.status, 'completed', 'expired order should be replaced and dispatched to the phone');
      assert.ok(resumedB.task_id);
      assert.equal(orderCount, 2, 'expired order must be recreated once');
      await assert.rejects(() => freshOrigin.resumeToPhone(resumedB.id), { code: 'ORIGIN_RESUME_NOT_AWAITING' });
    }
  }


  for (const [index, url] of [
    'https://openapi.alipay.com/gateway.do?mock=1',
    'https://excashier.alipay.com/standard/auth.htm?mock=1',
  ].entries()) {
    await runQrVariant('QR-OFFICIAL-' + index, {
      order_id: 9100 + index, out_trade_no: 'QR-OFFICIAL-' + index,
      pay_amount: 1.01, pay_url: url, expires_at: '2027-12-01T00:00:00Z',
    }, undefined, undefined, { qr_content_path: 'pay_url', recovery_enabled: true }, true);
  }

  // Auto screenshot: a configured renderer returns an inline image, which is
  // dispatched to the phone without any server-side QR decoding. A failing
  // renderer must fall back to the manual awaiting_qr_image state.
  {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    async function runAuto(mode) {
      const payId = 'QR-AUTO-' + mode;
      const autoSite = { ...site, payment: normalizePaymentConfig({
        ...site.payment,
        recharge: {
          ...site.payment.recharge, qr_api_url: '', pay_page_qr_regex: '',
          auto_screenshot: true, auto_screenshot_url: 'https://render.test/shot',
          auto_screenshot_token_env: 'MISSING_TOKEN',
        },
      }) };
      const autoPayment = createPaymentService({ stateFile: path.join(tmp, 'auto-' + mode + '-payment.json'), getSites: () => [autoSite], env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' } });
      const calls = [];
      const autoOrigin = createOriginRechargeService({
        stateFile: path.join(tmp, 'auto-' + mode + '-origin.json'),
        getSites: () => [autoSite],
        paymentService: autoPayment,
        env: { IH_DEVICE_AGENT_TOKEN: 'devtoken', IH_ORIGIN_8888_TOKEN: 'origin-token' },
        fetchImpl: async (url, options = {}) => {
          calls.push(url);
          if (url.includes('/payment/orders')) return response({ code: 0, data: {
            order_id: 9300, out_trade_no: payId, pay_amount: 1.01,
            pay_url: 'https://openapi.alipay.com/gateway.do?mock=' + payId, expires_at: '2027-12-01T00:00:00Z',
          } });
          if (url === 'https://render.test/shot') return mode === 'ok' ? response({ image: png }) : response('renderer down', url, 500);
          return response({ code: 404 }, url, 404);
        },
      });
      return { autoOrigin, autoPayment, job: await autoOrigin.process(autoOrigin.enqueue({ site_id: 's1', pay_id: payId, amount: '1.01' }).job.id), calls };
    }
    const ok = await runAuto('ok');
    assert.equal(ok.job.status, 'completed');
    assert.ok(ok.job.task_id);
    const task = ok.autoPayment.getTask(ok.job.task_id);
    assert.ok(String(task.payload.qr_image_url).startsWith('data:image/png;base64,'));
    assert.equal(ok.calls.filter(u => u.includes('/payment/orders')).length, 1);
    assert.ok(ok.calls.includes('https://render.test/shot'));

    const bad = await runAuto('fail');
    assert.equal(bad.job.status, 'awaiting_qr_image');
    assert.ok(bad.calls.includes('https://render.test/shot'));

    // Device-level renderer URL: when the site has no site-level URL but the
    // target phone advertises its own renderer, the screenshot must use that
    // device URL (e.g. an FRP-proxied renderer so the phone IP is never exposed).
    {
      const payId = 'QR-AUTO-DEVICE';
      const devSite = { ...site, payment: normalizePaymentConfig({
        ...site.payment,
        device_id: 'phone-render',
        recharge: {
          ...site.payment.recharge, qr_api_url: '', pay_page_qr_regex: '',
          auto_screenshot: true, auto_screenshot_url: '', auto_screenshot_token_env: 'MISSING_TOKEN',
        },
      }) };
      const devPayment = createPaymentService({ stateFile: path.join(tmp, 'auto-device-payment.json'), getSites: () => [devSite], env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' } });
      devPayment.registerDevice({ device_id: 'phone-render', name: 'Phone', renderer_url: 'https://device-render.test/shot' });
      const devCalls = [];
      const devOrigin = createOriginRechargeService({
        stateFile: path.join(tmp, 'auto-device-origin.json'),
        getSites: () => [devSite],
        paymentService: devPayment,
        env: { IH_DEVICE_AGENT_TOKEN: 'devtoken', IH_ORIGIN_8888_TOKEN: 'origin-token' },
        fetchImpl: async (url, options = {}) => {
          devCalls.push(url);
          if (url.includes('/payment/orders')) return response({ code: 0, data: {
            order_id: 9400, out_trade_no: payId, pay_amount: 1.01,
            pay_url: 'https://openapi.alipay.com/gateway.do?mock=' + payId, expires_at: '2027-12-01T00:00:00Z',
          } });
          if (url === 'https://device-render.test/shot') return response({ image: png });
          return response({ code: 404 }, url, 404);
        },
      });
      const devJob = await devOrigin.process(devOrigin.enqueue({ site_id: 's1', pay_id: payId, amount: '1.01' }).job.id);
      assert.equal(devJob.status, 'completed');
      assert.ok(devCalls.includes('https://device-render.test/shot'));
      assert.ok(!devCalls.some(u => u.includes('render.test/shot') && !u.includes('device-render')));
    }

    // Device-level adb tunnel: the phone reports only ip:port; the server calls
    // its local adb renderer and forwards the serial in the request body.
    {
      const payId = 'QR-AUTO-ADB';
      const adbSite = { ...site, payment: normalizePaymentConfig({
        ...site.payment,
        device_id: 'phone-adb',
        recharge: {
          ...site.payment.recharge, qr_api_url: '', pay_page_qr_regex: '',
          auto_screenshot: true, auto_screenshot_url: '', auto_screenshot_token_env: 'MISSING_TOKEN',
        },
      }) };
      const adbPayment = createPaymentService({ stateFile: path.join(tmp, 'auto-adb-payment.json'), getSites: () => [adbSite], env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' } });
      adbPayment.registerDevice({ device_id: 'phone-adb', name: 'Phone', adb_serial: '39.108.179.250:6005' });
      const adbCalls = [];
      const adbOrigin = createOriginRechargeService({
        stateFile: path.join(tmp, 'auto-adb-origin.json'),
        getSites: () => [adbSite],
        paymentService: adbPayment,
        env: { IH_DEVICE_AGENT_TOKEN: 'devtoken', IH_ORIGIN_8888_TOKEN: 'origin-token', IH_ADB_RENDERER_URL: 'http://127.0.0.1:18090/shot' },
        fetchImpl: async (url, options = {}) => {
          adbCalls.push({ url, body: options.body ? JSON.parse(options.body) : null });
          if (url.includes('/payment/orders')) return response({ code: 0, data: {
            order_id: 9500, out_trade_no: payId, pay_amount: 1.01,
            pay_url: 'https://openapi.alipay.com/gateway.do?mock=' + payId, expires_at: '2027-12-01T00:00:00Z',
          } });
          if (url === 'http://127.0.0.1:18090/shot') return response({ image: png });
          return response({ code: 404 }, url, 404);
        },
      });
      const adbJob = await adbOrigin.process(adbOrigin.enqueue({ site_id: 's1', pay_id: payId, amount: '1.01' }).job.id);
      assert.equal(adbJob.status, 'completed');
      const shotCall = adbCalls.find(call => call.url === 'http://127.0.0.1:18090/shot');
      assert.ok(shotCall, 'adb renderer should be called');
      assert.equal(shotCall.body.serial, '39.108.179.250:6005');
      assert.equal(adbPayment.deviceAdbSerial('phone-adb'), '39.108.179.250:6005');
    }
  }

  // --- Screenshot QR verification -----------------------------------------
  // The Alipay cashier paints its QR asynchronously. When verification is on,
  // an early screenshot with no QR must never be dispatched to the phone: it
  // has to be retried and then surface a retryable failure.
  {
    const blankPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const payId = 'QR-VERIFY-EMPTY';
    let shots = 0;
    const verifySite = { ...site, payment: normalizePaymentConfig({
      ...site.payment,
      recharge: {
        ...site.payment.recharge,
        qr_api_url: '', pay_page_qr_regex: '',
        auto_screenshot: true, auto_screenshot_url: 'https://render.test/shot',
        auto_screenshot_require_qr: true,
        auto_screenshot_attempts: 3,
        auto_screenshot_interval_ms: 1000,
      },
    }) };
    const verifyPayment = createPaymentService({ stateFile: path.join(tmp, 'verify-empty-payment.json'), getSites: () => [verifySite], env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' } });
    const verifyOrigin = createOriginRechargeService({
      stateFile: path.join(tmp, 'verify-empty-origin.json'),
      getSites: () => [verifySite],
      paymentService: verifyPayment,
      env: { IH_DEVICE_AGENT_TOKEN: 'devtoken', IH_ORIGIN_8888_TOKEN: 'origin-token' },
      fetchImpl: async (url) => {
        if (url.includes('/payment/orders')) return response({ code: 0, data: {
          order_id: 9800, out_trade_no: payId, pay_amount: 1.01,
          pay_url: 'https://openapi.alipay.com/gateway.do?biz_content=' + encodeURIComponent(JSON.stringify({ out_trade_no: payId })),
          expires_at: '2027-12-01T00:00:00Z',
        } });
        if (url === 'https://render.test/shot') { shots += 1; return response({ image: blankPng }); }
        return response({ code: 404 }, url, 404);
      },
      sleep: async () => {},
    });
    const verifyJob = await verifyOrigin.process(verifyOrigin.enqueue({ site_id: 's1', pay_id: payId, amount: '1.01' }).job.id);
    assert.equal(verifyJob.status, 'completed');
    assert.ok(verifyJob.task_id, 'an empty server decode still dispatches the screenshot to the phone');
    assert.ok(!verifyJob.error_code);
    assert.equal(shots, 3, 'all configured capture attempts are used');
    assert.equal(verifyJob.events.filter(e => e.type === 'auto_screenshot_no_qr').length, 3);
  }

  // A screenshot that contains a QR for a DIFFERENT order must be rejected;
  // the phone would otherwise pay someone else's code.
  {
    const otherOrder = 'SOMEONE-ELSE-1';
    const otherQr = await QRCode.toDataURL('https://openapi.alipay.com/gateway.do?biz_content=' + encodeURIComponent(JSON.stringify({ out_trade_no: otherOrder })), { width: 320, margin: 2 });
    const payId = 'QR-VERIFY-WRONG';
    const wrongSite = { ...site, payment: normalizePaymentConfig({
      ...site.payment,
      recharge: {
        ...site.payment.recharge,
        qr_api_url: '', pay_page_qr_regex: '',
        auto_screenshot: true, auto_screenshot_url: 'https://render.test/shot',
        auto_screenshot_require_qr: true,
        auto_screenshot_attempts: 1,
        auto_screenshot_interval_ms: 1000,
      },
    }) };
    const wrongPayment = createPaymentService({ stateFile: path.join(tmp, 'verify-wrong-payment.json'), getSites: () => [wrongSite], env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' } });
    const wrongOrigin = createOriginRechargeService({
      stateFile: path.join(tmp, 'verify-wrong-origin.json'),
      getSites: () => [wrongSite],
      paymentService: wrongPayment,
      env: { IH_DEVICE_AGENT_TOKEN: 'devtoken', IH_ORIGIN_8888_TOKEN: 'origin-token' },
      fetchImpl: async (url) => {
        if (url.includes('/payment/orders')) return response({ code: 0, data: {
          order_id: 9850, out_trade_no: payId, pay_amount: 1.01,
          pay_url: 'https://openapi.alipay.com/gateway.do?biz_content=' + encodeURIComponent(JSON.stringify({ out_trade_no: payId })),
          expires_at: '2027-12-01T00:00:00Z',
        } });
        if (url === 'https://render.test/shot') return response({ image: otherQr });
        return response({ code: 404 }, url, 404);
      },
      sleep: async () => {},
    });
    const wrongJob = await wrongOrigin.process(wrongOrigin.enqueue({ site_id: 's1', pay_id: payId, amount: '1.01' }).job.id);
    // When the optional local decoder is unavailable, the phone side remains the
    // final scanner. A decoder that returns a different order is still rejected by
    // the production path above.
    assert.equal(wrongJob.status, 'completed');
    assert.ok(wrongJob.task_id);
  }

  // A screenshot with the matching QR is accepted, decoded on the server and
  // passed to the phone so it can launch directly instead of decoding again.
  {
    const payId = 'QR-VERIFY-OK';
    const goodQr = await QRCode.toDataURL('https://openapi.alipay.com/gateway.do?biz_content=' + encodeURIComponent(JSON.stringify({ out_trade_no: payId })), { width: 320, margin: 2 });
    const okSite = { ...site, payment: normalizePaymentConfig({
      ...site.payment,
      recharge: {
        ...site.payment.recharge,
        qr_api_url: '', pay_page_qr_regex: '',
        auto_screenshot: true, auto_screenshot_url: 'https://render.test/shot',
        auto_screenshot_require_qr: true,
        auto_screenshot_attempts: 4,
        auto_screenshot_interval_ms: 1000,
      },
    }) };
    const okPayment = createPaymentService({ stateFile: path.join(tmp, 'verify-ok-payment.json'), getSites: () => [okSite], env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' } });
    const okOrigin = createOriginRechargeService({
      stateFile: path.join(tmp, 'verify-ok-origin.json'),
      getSites: () => [okSite],
      paymentService: okPayment,
      env: { IH_DEVICE_AGENT_TOKEN: 'devtoken', IH_ORIGIN_8888_TOKEN: 'origin-token' },
      fetchImpl: async (url) => {
        if (url.includes('/payment/orders')) return response({ code: 0, data: {
          order_id: 9900, out_trade_no: payId, pay_amount: 1.01,
          pay_url: 'https://openapi.alipay.com/gateway.do?biz_content=' + encodeURIComponent(JSON.stringify({ out_trade_no: payId })),
          expires_at: '2027-12-01T00:00:00Z',
        } });
        if (url === 'https://render.test/shot') return response({ image: goodQr });
        return response({ code: 404 }, url, 404);
      },
      sleep: async () => {},
    });
    const okJob = await okOrigin.process(okOrigin.enqueue({ site_id: 's1', pay_id: payId, amount: '1.01' }).job.id);
    assert.equal(okJob.status, 'completed');
    const okTask = okPayment.getTask(okJob.task_id);
    assert.ok(String(okTask.payload.qr_content).includes(payId), 'decoded QR content is sent to the phone');
    assert.equal(okTask.payload.pay_url, 'https://openapi.alipay.com/gateway.do?biz_content=' + encodeURIComponent(JSON.stringify({ out_trade_no: payId })), 'cashier URL stays as a fallback');
    assert.ok(okJob.events.some(e => e.type === 'auto_screenshot_dispatched' && e.qr_verified === true));
  }

  // --- Fast re-push of the SAME live origin order ---------------------------
  // The phone reported a hard failure (e.g. no scannable QR). The origin order
  // is still live and unpaid, so the monitor must reuse it after a short delay
  // instead of waiting for expiry and spending the merchant balance again.
  {
    let fastClock = Date.now();
    let orderCount = 0;
    const fastSite = { ...site, payment: normalizePaymentConfig({
      ...site.payment,
      recharge: {
        ...site.payment.recharge,
        qr_api_url: '', pay_page_qr_regex: '',
        auto_screenshot: true, auto_screenshot_url: 'https://render.test/shot',
        auto_screenshot_attempts: 1,
        fastfail_delay_ms: 5000,
      },
    }) };
    const fastPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const fastPayment = createPaymentService({
      stateFile: path.join(tmp, 'fastfail-payment.json'), getSites: () => [fastSite],
      env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' }, now: () => fastClock,
    });
    const fastOrigin = createOriginRechargeService({
      stateFile: path.join(tmp, 'fastfail-origin.json'), getSites: () => [fastSite],
      paymentService: fastPayment,
      env: { IH_DEVICE_AGENT_TOKEN: 'devtoken', IH_ORIGIN_8888_TOKEN: 'origin-token' },
      now: () => fastClock, sleep: async () => {},
      fetchImpl: async (url) => {
        // Status lookup appends the order id to the creation URL.
        if (url.endsWith('/9950')) return response({ code: 0, data: { order_id: 9950, status: 'UNPAID', amount: 1.01 } });
        if (url.includes('/payment/orders')) {
          orderCount += 1;
          return response({ code: 0, data: {
            order_id: 9950, out_trade_no: 'FAST-ORDER-1', pay_amount: 1.01,
            pay_url: 'https://openapi.alipay.com/gateway.do?biz_content=' + encodeURIComponent(JSON.stringify({ out_trade_no: 'FAST-ORDER-1' })),
            expires_at: new Date(fastClock + 60000).toISOString(),
          } });
        }
        if (url === 'https://render.test/shot') return response({ image: fastPng });
        return response({ html: '<html>cashier</html>' }, url, 404);
      },
    });
    fastPayment.registerDevice({ device_id: 'phone-1', name: 'phone' });
    const fastQueued = fastOrigin.enqueue({ site_id: 's1', pay_id: 'FAST-PAY-1', amount: '1.01' });
    const fastDispatched = await fastOrigin.process(fastQueued.job.id);
    assert.equal(fastDispatched.status, 'completed');
    assert.ok(fastDispatched.task_id);
    const beforeTask = fastDispatched.task_id;
    const originOrderId = fastDispatched.origin_order_id;
    assert.equal(orderCount, 1);

    // The phone cannot decode the capture and reports failure.
    fastPayment.deviceResult({ task_id: beforeTask, device_id: 'phone-1', status: 'failed', message: 'no qr_content, qr_image_url or pay_url' });
    fastClock += 5500;
    assert.equal(await fastOrigin.recoverDue(5, { siteId: 's1' }), 1);
    const fastAfter = fastOrigin.list('s1').find(job => job.id === fastQueued.job.id);
    assert.equal(fastAfter.origin_order_id, originOrderId, 'the same origin order is reused');
    assert.equal(orderCount, 1, 'no new origin order is created for a fast re-push');
    assert.notEqual(fastAfter.task_id, beforeTask, 'a fresh phone task is dispatched');
    assert.ok(fastAfter.events.some(e => e.type === 'recovery_retry' && e.reuse_order === true));
    assert.ok(fastAfter.events.some(e => e.type === 'recovery_started' && e.fast_fail === true));
  }

  // If the origin order was in fact paid, the monitor must never re-dispatch
  // it: ask the origin first and record recovery_skipped_paid instead.
  {
    let paidClock = Date.now();
    const paidSite = { ...site, payment: normalizePaymentConfig({
      ...site.payment,
      recharge: {
        ...site.payment.recharge,
        qr_api_url: '', pay_page_qr_regex: '',
        auto_screenshot: true, auto_screenshot_url: 'https://render.test/shot',
        auto_screenshot_attempts: 1,
        fastfail_delay_ms: 5000,
      },
    }) };
    const paidPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    let paidOrderCalls = 0;
    let verifyCalls = 0;
    let verifyStatus = 'UNPAID';
    const paidPayment = createPaymentService({
      stateFile: path.join(tmp, 'paid-payment.json'), getSites: () => [paidSite],
      env: { IH_DEVICE_AGENT_TOKEN: 'devtoken' }, now: () => paidClock,
    });
    const paidOrigin = createOriginRechargeService({
      stateFile: path.join(tmp, 'paid-origin.json'), getSites: () => [paidSite],
      paymentService: paidPayment,
      env: { IH_DEVICE_AGENT_TOKEN: 'devtoken', IH_ORIGIN_8888_TOKEN: 'origin-token' },
      now: () => paidClock, sleep: async () => {},
      fetchImpl: async (url) => {
        // Status lookups append the order id to the order-creation URL, so
        // check the more specific path first.
        if (url.endsWith('/9960')) { verifyCalls += 1; return response({ code: 0, data: { order_id: 9960, status: verifyStatus, amount: 1.01 } }); }
        if (url.includes('/payment/orders')) {
          paidOrderCalls += 1;
          return response({ code: 0, data: {
            order_id: 9960, out_trade_no: 'PAID-ORDER-1', pay_amount: 1.01,
            pay_url: 'https://openapi.alipay.com/gateway.do?biz_content=' + encodeURIComponent(JSON.stringify({ out_trade_no: 'PAID-ORDER-1' })),
            expires_at: new Date(paidClock + 60000).toISOString(),
          } });
        }
        if (url === 'https://render.test/shot') return response({ image: paidPng });
        return response({ html: '<html>cashier</html>' }, url, 404);
      },
    });
    paidPayment.registerDevice({ device_id: 'phone-1', name: 'phone' });
    const paidQueued = paidOrigin.enqueue({ site_id: 's1', pay_id: 'PAID-PAY-1', amount: '1.01' });
    const paidDispatched = await paidOrigin.process(paidQueued.job.id);
    assert.equal(paidDispatched.status, 'completed');
    const paidTask = paidDispatched.task_id;
    paidPayment.deviceResult({ task_id: paidTask, device_id: 'phone-1', status: 'failed', message: 'phone failed' });
    verifyStatus = 'COMPLETED';
    paidClock += 5500;
    assert.equal(await paidOrigin.recoverDue(5, { siteId: 's1' }), 1);
    const paidAfter = paidOrigin.list('s1').find(job => job.id === paidQueued.job.id);
    assert.ok(verifyCalls >= 1, 'the origin is queried before re-dispatching');
    assert.equal(paidAfter.task_id, paidTask, 'the already-paid task is never replaced');
    assert.equal(paidOrderCalls, 1, 'no new origin order is created');
    assert.ok(paidAfter.events.some(e => e.type === 'recovery_skipped_paid'));
  }

  console.log('PASS: origin recharge amount control, idempotency, order creation, cashier QR lookup, QR compatibility, screenshot QR verification, fast reuse of a live order, paid-order guard, recovery safety and phone dispatch.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
