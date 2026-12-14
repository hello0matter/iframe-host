const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, 'public/admin.html'), 'utf8');
const source = html.match(/<script>([\s\S]*?)<\/script>/)[1];
new vm.Script(source);
assert.ok(html.includes('id="helpButton"'));
assert.ok(html.includes('id="helpContents"'));
assert.ok(html.includes('data-guide="siteModal"'));
assert.ok(html.includes('data-guide="globalModal"'));
assert.ok(!html.includes('id="loginLangButton"'));
assert.ok(!html.includes('id="langButton"'));
assert.ok(html.includes('id="globalLanguage"'));
assert.ok(html.includes('id="addVmqCheckoutRuleButton"'));
assert.ok(source.includes('function addVmqCheckoutRule'));
assert.ok(html.includes('id="addQrCompatRuleButton"'));
assert.ok(source.includes('function addQrCompatRule'));
assert.ok(source.includes('/__ih/vmq/checkout/'));
assert.ok(html.includes('id="siteInjectJs"'));
assert.ok(source.includes("$('siteInjectJs').value=site.inject_js||''"));
assert.ok(source.includes("inject_js:$('siteInjectJs').value"));
// The site form is very long: Save must live in the sticky header so it is
// reachable without scrolling to the bottom, and the certificate action must
// not sit inside the two-column target/domains grid.
assert.equal((html.match(/id="siteSave"/g) || []).length, 1, 'exactly one Save button');
assert.match(html, /class="header modal-head"[\s\S]*?id="siteSave"[\s\S]*?id="siteSaveStatus"/);
assert.match(html, /class="route-extra"[\s\S]*?id="siteCertButton"/);
// The site form is very long: Save must live in the sticky header so it is
// reachable without scrolling to the bottom, and the certificate action must
// not sit inside the two-column target/domains grid.
assert.equal((html.match(/id="siteSave"/g) || []).length, 1, 'exactly one Save button');
assert.match(html, /class="header modal-head"[\s\S]*?id="siteSave"[\s\S]*?id="siteSaveStatus"/);
assert.match(html, /class="route-extra"[\s\S]*?id="siteCertButton"/);
// The site form is very long: Save must live in the sticky header so it is
// reachable without scrolling to the bottom, and the certificate action must
// not sit inside the two-column target/domains grid.
assert.equal((html.match(/id="siteSave"/g) || []).length, 1, 'exactly one Save button');
assert.match(html, /class="header modal-head"[\s\S]*?id="siteSave"[\s\S]*?id="siteSaveStatus"/);
assert.match(html, /class="route-extra"[\s\S]*?id="siteCertButton"/);

const elements = new Map();
let focused = '';
let requests = 0;
let reply = null;
function element(id = '') {
  const attributes = new Map();
  return {
    id, value: '', textContent: '', innerHTML: '',
    setAttribute: (key, value) => attributes.set(key, value),
    getAttribute: key => attributes.get(key),
    removeAttribute: key => attributes.delete(key),
    focus: () => { focused = id; },
    scrollIntoView() {},
    after: child => elements.set(child.id, child),
    remove() { elements.delete(this.id); },
    classList: { toggle() {}, add() {}, remove() {} },
  };
}
const context = vm.createContext({
  location: { pathname: '/internal-content-admin/' },
  localStorage: { getItem: () => 'zh' },
  sessionStorage: { getItem: () => '' },
  navigator: { language: 'zh-CN' },
  NodeFilter: { SHOW_TEXT: 4 },
  document: {
    body: {},
    createTreeWalker: () => ({ nextNode: () => null }),
    getElementById(id) {
      if (id.endsWith('Error')) return elements.get(id);
      if (!elements.has(id)) elements.set(id, element(id));
      return elements.get(id);
    },
    createElement: () => element(),
    querySelector: selector => { if (selector === '[') throw new Error('invalid selector'); return null; },
  },
  URL, URLSearchParams,
  fetch: async () => {
    requests++;
    if (reply) return { ok: true, json: async () => reply };
    return { ok: false, json: async () => ({ message: 'site id: 1-64 chars [A-Za-z0-9_-]' }) };
  },
});
const bootstrap = source.lastIndexOf("$('loginButton').onclick=login;");
assert.ok(bootstrap > 0);
vm.runInContext(source.slice(0, bootstrap), context);
const evaluate = code => vm.runInContext(code, context);

// 后台界面的每一段可见英文都必须能在 i18n 里找到，否则切到中文会残留英文。
{
  const literalAllow = new Set([
    'English', 'data.pay_url', 'return_url', '/__ih/vmq/checkout/&lt;site id&gt;',
    'queued', 'completed', 'failed', 'awaiting_dispatch', 'COMPLETED', 'PENDING', 'EXPIRED',
  ]);
  const enValues = new Set(
    JSON.parse(evaluate('JSON.stringify(Object.values(I18N.en))')).map(v => String(v).trim()),
  );
  let body = html.slice(html.indexOf('<body'));
  const scriptAt = body.indexOf('<script');
  if (scriptAt > 0) body = body.slice(0, scriptAt);
  const hasLetter = s => s.split('').some(ch => (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z'));
  const missing = new Set();
  let i = 0;
  while (true) {
    const lt = body.indexOf('<', i);
    if (lt < 0) break;
    const gt = body.indexOf('>', lt);
    if (gt < 0) break;
    const nextLt = body.indexOf('<', gt + 1);
    const text = body.slice(gt + 1, nextLt < 0 ? body.length : nextLt).trim();
    i = gt + 1;
    if (text && hasLetter(text) && !enValues.has(text) && !literalAllow.has(text)) missing.add(text);
  }
  assert.deepEqual([...missing], [], 'untranslated admin text: ' + [...missing].join(' | '));
}

async function main() {
  const sampleOrders = `[{amount_source:'vmq_paid',requested_amount:'2.00',paid_amount:'2.02',request_amount:'1.60',pay_amount:'1.64'},{amount_source:'manual',paid_amount:'9.99',amount:'9.99'}]`;
  assert.equal(evaluate(`orderAmountCells(${sampleOrders}[0])`), '<td>2.00</td><td>2.02</td><td>1.60</td><td>1.64</td>');
  assert.equal(evaluate(`orderAmountCells(${sampleOrders}[1])`), '<td>—</td><td>—</td><td>—</td><td>—</td>');
  assert.match(evaluate(`ordersCsv(${sampleOrders})`), /"2\.00","2\.02","1\.60","1\.64"/);
  assert.equal(evaluate(`orderRows=${sampleOrders};$('ordersSearch').value='1.60';orderFiltered().length`), 1);
  const visibility = new Map();
  for (const id of ['sitePaymentCaptureOptions', 'sitePaymentRechargeFixedField', 'sitePaymentRechargeMultiplierField']) {
    const node = context.document.getElementById(id);
    node.classList.toggle = (name, hidden) => { if (name === 'hidden') visibility.set(id, hidden); };
  }
  evaluate("$('sitePaymentEnabled').value='true';$('sitePaymentCapture').value='true';$('sitePaymentAdapter').value='vmq';$('sitePaymentRechargeAmountMode').value='fixed';$('sitePaymentRechargeMultiplier').value='0.8';refreshPaymentVisibility()");
  assert.equal(visibility.get('sitePaymentCaptureOptions'), false);
  assert.equal(visibility.get('sitePaymentRechargeFixedField'), false);
  assert.equal(visibility.get('sitePaymentRechargeMultiplierField'), true);
  assert.equal(evaluate("$('sitePaymentAdapterHint').textContent"), evaluate("t('payment.adapterHintVmq')"));
  evaluate("$('sitePaymentCapture').value='false';$('sitePaymentRechargeAmountMode').value='settled';refreshPaymentVisibility()");
  assert.equal(visibility.get('sitePaymentCaptureOptions'), true);
  assert.equal(visibility.get('sitePaymentRechargeFixedField'), true);
  assert.equal(visibility.get('sitePaymentRechargeMultiplierField'), false);
  assert.equal(evaluate("$('sitePaymentRechargeMultiplier').value"), '0.8');
  const draft = evaluate("(() => { const original = addResponseRule; let draft; try { addResponseRule = rule => { draft = rule; }; addVmqCheckoutRule(); return draft; } finally { addResponseRule = original; } })()");
  assert.equal(draft.enabled, false);
  assert.equal(draft.key, 'data');
  const sample = { out_trade_no: 'demo-1', order_amount: '2.00', pay_amount: '2.02', payment_type: 'simplehub_alipay', pay_url: '/pay/demo/embed' };
  const sandbox = { value: sample, site: { id: 'demo' } };
  assert.equal(vm.runInNewContext(`(function(){${draft.code}})()`, sandbox), undefined);
  const legacy = draft.code.replace('const checkoutOrigin = "";', 'const checkoutOrigin = "https://checkout.example.test";');
  assert.equal(vm.runInNewContext(`(function(){${legacy}})()`, sandbox), undefined);
  const example = legacy.replace('const originalAmountField = "";', 'const originalAmountField = "order_amount";');
  assert.equal(vm.runInNewContext(`(function(){${example}})()`, sandbox).pay_url, 'https://checkout.example.test/__ih/vmq/checkout/demo?pay_id=demo-1&price=2.00&type=2');
  assert.equal(vm.runInNewContext(`(function(){${example}})()`, { ...sandbox, value: { ...sample, payment_type: 'balance' } }), undefined);
  const qrDrafts = evaluate("(() => { const original = addResponseRule; const drafts = []; try { addResponseRule = rule => { drafts.push(rule); }; addQrCompatRule(); return drafts; } finally { addResponseRule = original; } })()");
  assert.equal(qrDrafts.length, 4);
  const [qrDraft, amountDraft, flowQrDraft, flowPayDraft] = qrDrafts;
  assert.equal(qrDraft.enabled, true);
  assert.equal(qrDraft.direction, 'response');
  assert.equal(qrDraft.target, 'text');
  assert.equal(qrDraft.match_mode, 'regex');
  assert.equal(qrDraft.url_pattern, '^/assets/.*PaymentView.*\\.js(?:[?#]|$)');
  assert.ok(qrDraft.code.includes('/__ih/vmq/checkout/'));
  assert.equal(amountDraft.url_pattern, '^/assets/.*PaymentView.*\\.js(?:[?#]|$)');
  assert.ok(amountDraft.key.includes('payAmount'));
  assert.ok(amountDraft.code.includes('/__ih/vmq/checkout/'));
  assert.equal(flowQrDraft.url_pattern, '^/assets/.*paymentFlow.*\\.js(?:[?#]|$)');
  assert.ok(flowQrDraft.key.includes('I\\.test'));
  assert.ok(flowQrDraft.code.includes('/__ih/vmq/checkout/'));
  assert.equal(flowPayDraft.url_pattern, '^/assets/.*paymentFlow.*\\.js(?:[?#]|$)');
  assert.ok(flowPayDraft.key.includes('S\\.test'));
  assert.ok(flowPayDraft.code.includes('/__ih/vmq/checkout/'));
  const qrPattern = new RegExp(qrDraft.key);
  const compatSource = 'function mn(d){try{const z=new URL(d);return z.protocol==="https:"&&z.hostname==="qr.alipay.com"&&!z.search&&!z.hash}catch{return false}}';
  const compatBody = compatSource.replace(qrPattern, vm.runInNewContext(`(function(){${qrDraft.code}})()`, {}));
  const compat = vm.runInNewContext(`(function(){${compatBody};return mn})()`, { URL });
  assert.equal(compat('https://hacket.top/__ih/vmq/checkout/666ok?ticket=TEST'), true);
  assert.equal(compat('https://qr.alipay.com/abc'), false);
  assert.equal(compat('http://hacket.top/__ih/vmq/checkout/666ok'), false);
  const applyTextDraft = (source, draft) => {
    const pattern = String.raw`${draft.key}`.replace(/\\\\/g, '\\');
    const replaced = source.replace(new RegExp(pattern), match => vm.runInNewContext(`(function(){${draft.code}})()`, { value: match }));
    if (replaced.includes('undefined')) { console.log('BADCODE', JSON.stringify(draft.code.slice(0, 160))); }
    return replaced;
  };
  const flowSource = 'const f="payment.recovery.current",M="simplehub_inline",S=/^\\/pay\\/WR\\d{14}[A-Z0-9]{10}\\/embed$/;function _(e){return typeof e=="string"&&S.test(e)?e:""}const I=/^https:\\/\\/qr\\.alipay\\.com\\/[A-Za-z0-9_-]{16,128}$/;function v(e){return typeof e=="string"&&I.test(e)?e:""}';
  const flowPatched = applyTextDraft(applyTextDraft(flowSource, flowPayDraft), flowQrDraft);
  const flow = vm.runInNewContext(`(function(){${flowPatched};return {v,_}})()`, { URL });
  assert.equal(flow.v('https://hacket.top/__ih/vmq/checkout/666ok?ticket=TEST'), 'https://hacket.top/__ih/vmq/checkout/666ok?ticket=TEST');
  assert.equal(flow.v('https://qr.alipay.com/abcdefghijklmnop'), 'https://qr.alipay.com/abcdefghijklmnop');
  assert.equal(flow.v('http://hacket.top/__ih/vmq/checkout/666ok'), '');
  assert.equal(flow._('/pay/WR12345678901234ABCDEFGHIJ/embed'), '/pay/WR12345678901234ABCDEFGHIJ/embed');
  assert.equal(flow._('https://hacket.top/__ih/vmq/checkout/666ok?ticket=TEST'), 'https://hacket.top/__ih/vmq/checkout/666ok?ticket=TEST');
  assert.equal(flow._('http://hacket.top/__ih/vmq/checkout/666ok'), '');
  const amountSource = 'function Nn(e,a){return typeof e==="number"?Math.round(e*100):null}function Zn(e){return typeof e==="string"&&e.trim().toUpperCase()==="CNY"}function fa(e,a,i){const u=Nn(a.payAmount,a.currency),b=Nn(e.pay_amount,e.currency||"");return u===i.requestedMinor&&b===i.payableMinor&&Zn(e.currency)&&Zn(a.currency)&&Number.isFinite(e.amount)&&e.amount>0}';
  const amountPatched = applyTextDraft(amountSource, amountDraft);
  if (!amountPatched.includes('vm=x.protocol')) { console.log('DEBUGKEY', JSON.stringify(amountDraft.key)); console.log('DEBUGSRC', amountSource); console.log('DEBUGOUT', amountPatched); }
  assert.ok(amountPatched.includes('vm=x.protocol'), 'amount compatibility draft must rewrite the current validator');
  const amountCheck = vm.runInNewContext(`(function(){${amountPatched};return fa})()`, { URL });
  const amountOrder = { amount: 1, pay_amount: 1.02, currency: 'CNY', qr_code: 'https://hacket.top/__ih/vmq/checkout/666ok?ticket=TEST', pay_url: 'https://hacket.top/__ih/vmq/checkout/666ok?ticket=TEST' };
  const amountConfirmed = { payAmount: 1.01, currency: 'CNY' };
  const amountQuote = { requestedMinor: 101, payableMinor: 102, currency: 'CNY' };
  assert.equal(amountCheck(amountOrder, amountConfirmed, amountQuote), true);
  assert.equal(amountCheck(amountOrder, { ...amountConfirmed, payAmount: 1.02 }, amountQuote), true, 'VMQ confirmation may use the payable amount');
  assert.equal(amountCheck({ ...amountOrder, qr_code: 'https://qr.alipay.com/abc', pay_url: '' }, { ...amountConfirmed, payAmount: 1.02 }, amountQuote), false, 'payable amount does not loosen non-VMQ validation');
  assert.equal(amountCheck({ ...amountOrder, qr_code: 'https://qr.alipay.com/abc', pay_url: '' }, { ...amountConfirmed, payAmount: 1 }, amountQuote), false);
  assert.equal(amountCheck(amountOrder, { ...amountConfirmed, payAmount: 0.99 }, amountQuote), true, 'VMQ allows up to two cents of gateway adjustment');
  assert.equal(amountCheck({ ...amountOrder, pay_amount: 1.03 }, amountConfirmed, amountQuote), false, 'pay_amount must match the QR quote exactly');
  assert.equal(amountCheck({ ...amountOrder, qr_code: 'https://qr.alipay.com/abc', pay_url: '', pay_amount: 1.03 }, { ...amountConfirmed, payAmount: 1.02 }, amountQuote), false, 'non-VMQ must still match exactly');
  assert.equal(amountCheck(amountOrder, { ...amountConfirmed, payAmount: 1.03 }, amountQuote), true, 'VMQ may adjust the payable amount by a few cents');
  const duplicate = evaluate(`(() => { const list = $('responseRuleList'); const originalQuery = list.querySelectorAll; const originalAdd = addResponseRule; let added = false; try { list.querySelectorAll = () => ${JSON.stringify(qrDrafts)}.map(rule => ({ querySelector: s => ({ value: s.includes('pattern') ? rule.url_pattern : rule.key }) })); addResponseRule = () => { added = true; }; addQrCompatRule(); return added; } finally { list.querySelectorAll = originalQuery; addResponseRule = originalAdd; } })()`);
  assert.equal(duplicate, false, 'an existing QR compatibility rule must not be duplicated');
  assert.equal(evaluate("Object.keys(I18N.en).sort().join()"), evaluate("Object.keys(I18N.zh).sort().join()"));
  assert.ok(evaluate("localizeError('site id: 1-64 chars [A-Za-z0-9_-]')").includes('站点 ID'));
  assert.ok(evaluate("localizeError('invalid credentials')").includes('用户名或密码'));
  assert.ok(evaluate("localizeError('site id already exists')").includes('已存在'));
  assert.equal(evaluate("localizeError('unmapped detail')"), 'unmapped detail');

  for (const value of ['', '中文', '-bad', '_bad', 'a'.repeat(65), 'https://example.com']) {
    evaluate(`$('siteId').value=${JSON.stringify(value)}`);
    assert.throws(() => evaluate('validateSiteForm()'), /站点 ID/);
    assert.equal(focused, 'siteId');
    assert.equal(elements.get('siteId').getAttribute('aria-invalid'), 'true');
    assert.ok(elements.get('siteIdError').textContent.includes('my-site'));
  }
  assert.equal(evaluate("I18N.zh['response.direction']"), '取值方向');
  const replaceFields = { pattern: 'scope-marker', replacement: 'changed', mode: 'literal', scope: 'css', comment: 'scope test' };
  const replaceCard = { querySelector(selector) { const match = selector.match(/data-rule-(pattern|replacement|mode|scope|comment)/); return { value: match ? replaceFields[match[1]] : '' }; } };
  const replaceList = element('ruleList');
  replaceList.querySelectorAll = () => [replaceCard];
  elements.set('ruleList', replaceList);
  assert.deepEqual(JSON.parse(evaluate('JSON.stringify(collectRules())')), [{ pattern: 'scope-marker', replacement: 'changed', mode: 'literal', scope: 'css', comment: 'scope test' }]);
  replaceFields.scope = 'invalid';
  assert.equal(evaluate('collectRules()[0].scope'), 'all', 'unknown scope must fall back to all');
  replaceFields.scope = undefined;
  assert.equal(evaluate('collectRules()[0].scope'), 'all', 'legacy rules without scope must default to all');
  replaceList.querySelectorAll = () => [];
  const ruleFields = {
    enabled: 'true', direction: 'request', pattern: '/api/user', mode: 'literal',
    target: 'query', key: 'lang', timeout: '1000', code: 'return "zh-CN";',
  };
  const ruleCard = { querySelector(selector) { return { value: ruleFields[selector.match(/data-response-(.+)\]/)[1]] }; } };
  const list = elements.get('responseRuleList') || element('responseRuleList');
  list.querySelectorAll = () => [ruleCard];
  elements.set('responseRuleList', list);
  assert.deepEqual(JSON.parse(evaluate('JSON.stringify(collectResponseRules())')), [{
    enabled: true, direction: 'request', url_pattern: '/api/user', match_mode: 'literal',
    target: 'query', key: 'lang', code: 'return "zh-CN";', timeout_ms: 1000,
  }]);
  ruleFields.direction = 'response';
  ruleFields.target = 'json';
  assert.equal(evaluate('collectResponseRules()[0].direction'), 'response');
  list.querySelectorAll = () => [];
  await evaluate('saveSite()');
  assert.equal(requests, 0, 'invalid ID must be rejected before an API request');
  assert.ok(elements.get('siteSaveStatus').textContent.includes('站点 ID'));

  evaluate("$('siteId').value='My-site_01';$('siteName').value='中文名称';$('siteTargetUrl').value='https://example.com';validateSiteForm()");
  assert.equal(elements.get('siteId').getAttribute('aria-invalid'), undefined);
  assert.equal(elements.has('siteIdError'), false);
  evaluate("$('siteName').value=''");
  assert.throws(() => evaluate('validateSiteForm()'), /显示名称/);
  assert.equal(focused, 'siteName');
  evaluate("$('siteName').value='test';$('siteTargetUrl').value='http://example.com'");
  assert.throws(() => evaluate('validateSiteForm()'), /HTTPS/);
  assert.equal(focused, 'siteTargetUrl');

  await assert.rejects(evaluate("api('/api/sites')"), /站点 ID/);
  evaluate('renderHelp()');
  assert.ok(elements.get('helpContents').innerHTML.includes('href="#guide-0"'));
  assert.ok(elements.get('helpContent').innerHTML.includes('全局设置与中英文切换'));
  assert.ok(elements.get('helpContent').innerHTML.includes('审计'));
  assert.ok(html.includes('id="ordersHelp"'));
  assert.ok(elements.get('helpContents').innerHTML.includes('href="#guide-payment-amounts"'));
  assert.ok(elements.get('helpContent').innerHTML.includes('¥2.02 × 0.8 ≈ ¥1.62'));
  assert.ok(elements.get('helpContent').innerHTML.includes('AI 不算金额、不下单、不验签、不付款'));
  evaluate("guideReturnTab='orders';renderHelp()");
  assert.equal(elements.get('helpBack').textContent, '返回支付订单');
  evaluate("LANG='en';renderHelp()");
  assert.ok(elements.get('helpContent').innerHTML.includes('Global settings and language'));
  assert.ok(elements.get('helpContents').innerHTML.includes('href="#guide-payment-ai"'));
  assert.ok(elements.get('helpContent').innerHTML.includes('Payment amounts: a ¥2 example'));
  assert.equal(elements.get('helpBack').textContent, 'Back to payment orders');
  assert.ok(evaluate("localizeError('site id: 1-64 chars [A-Za-z0-9_-]')").includes('Site ID'));
  assert.equal(evaluate('HELP.zh.length'), evaluate('HELP.en.length'));
  for (const lang of ['zh', 'en']) {
    const sections = JSON.parse(evaluate(`JSON.stringify(HELP.${lang})`));
    const vmqGuide = JSON.stringify(sections.find(section => section.h.includes('VMQ') && section.h.includes('JS')));
    assert.ok(vmqGuide.includes('/__ih/callback/vmq/SITE_ID') || vmqGuide.includes('/__ih/callback/vmq/站点ID'));
    assert.ok(vmqGuide.includes('IH_CALLBACK_VMQ_KEY'));
    const guide = sections.filter(section => /^(Verification|验证码)/.test(section.h));
    assert.equal(guide.length, 3);
    assert.deepEqual(guide.map(section => section.items.length), [5, 3, 4]);
    const text = guide.map(section => section.items.join(' ')).join(' ');
    for (const example of ['https://hacket.top/666/login', '#captcha-token', 'name="verification"', 'app.onVerified', '&lt;div']) {
      assert.ok(text.includes(example), `${lang} guide must explain ${example}`);
    }
    assert.ok(!/<(?:input|div)\b/i.test(text), 'example markup must be escaped');
    for (const example of ['window.app.onVerified(token)', 'window.handleCaptcha', 'pageVerified(token)', 'callback: pageVerified', 'window.receivedToken = token;']) {
      assert.ok(text.includes(example), `${lang} guide must explain callback behavior: ${example}`);
    }
    assert.ok(!text.includes('console.log'), 'examples must not encourage logging verification tokens');
  }
  evaluate('loadCallbackForm({})');
  assert.deepEqual(JSON.parse(evaluate('JSON.stringify(collectCallbackForm())')), { enabled:false, template_id:'', signing_key_env:'IH_CALLBACK_SIGNING_KEY', auto_run:false, vmq_enabled:false, vmq_key_env:'IH_CALLBACK_VMQ_KEY' });
  evaluate("$('siteCallbackVmqEnabled').value='true';$('siteCallbackVmqKeyEnv').value='IH_CALLBACK_SITE_VMQ'");
  assert.equal(evaluate('collectCallbackForm().vmq_enabled'),true);
  assert.equal(evaluate('collectCallbackForm().vmq_key_env'),'IH_CALLBACK_SITE_VMQ');
  evaluate("$('siteCallbackVmqKeyEnv').value='VMQ_SECRET'");
  assert.throws(()=>evaluate('collectCallbackForm()'), /callback|回调/);
  evaluate('loadCallbackForm({})');
  evaluate("$('siteCallbackEnabled').value='true'");
  assert.throws(()=>evaluate('collectCallbackForm()'), /template|模板/);
  evaluate("$('siteCallbackTemplate').value='cb-0123456789abcdef01234567';$('siteCallbackAuto').value='true'");
  assert.equal(evaluate('collectCallbackForm().auto_run'),true);
  evaluate("$('siteCallbackKeyEnv').value='PATH'");
  assert.throws(()=>evaluate('collectCallbackForm()'), /callback|回调/);
  evaluate('loadCallbackForm({})');
  assert.ok(html.includes('data-tab="callbacks"'));
  new vm.Script(fs.readFileSync(path.join(__dirname,'public/callback-admin.js'),'utf8'));
  const browserFrame = fs.readFileSync(path.join(__dirname,'public/callback-browser.html'),'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
  new vm.Script(browserFrame);
  assert.ok(html.includes('src="/__ih/callback/admin.js"'));
  evaluate('loadApiProxyForm({})');
  assert.deepEqual(JSON.parse(evaluate('JSON.stringify(collectApiProxyForm())')), { enabled: false, path_prefixes: ['/v1'], first_byte_timeout_seconds: 120, idle_timeout_seconds: 120, apply_request_rules: false, apply_response_rules: false, apply_ai_request: true, apply_ai_response: true, ai_enabled: false, rewrite_request_headers: false, ai_plugin: { match: 'auto', urls: [], roles: ['system', 'developer'], action: 'append', text: '', skip_if_contains: '' } });
  for (const bad of ['', 'v1', '//v1', '/v1//x', '/v1/../x', '/v1?key=1', '/v1/*']) {
    evaluate(`$('siteApiPaths').value=${JSON.stringify(bad)}`);
    assert.throws(() => evaluate('collectApiProxyForm()'), /API/);
  }
  evaluate("loadApiProxyForm({enabled:true,path_prefixes:['/v1','/api/v2'],first_byte_timeout_seconds:300,idle_timeout_seconds:60,apply_request_rules:true,rewrite_request_headers:true})");
  assert.equal(evaluate('collectApiProxyForm().enabled'), true);
  assert.equal(evaluate('collectApiProxyForm().path_prefixes.join()'), '/v1,/api/v2');
  assert.equal(evaluate('collectApiProxyForm().first_byte_timeout_seconds'), 300);
  assert.equal(evaluate('collectApiProxyForm().apply_request_rules'), true);
  for (const n of ['0', '3601', '1.5', '']) {
    evaluate(`$('siteApiIdleTimeout').value=${JSON.stringify(n)}`);
    assert.throws(() => evaluate('collectApiProxyForm()'), /API/);
  }
  evaluate('loadApiProxyForm({})');
  for (const id of ['siteApiEnabled', 'siteApiPaths', 'siteApiFirstTimeout', 'siteApiIdleTimeout', 'siteApiRules', 'siteApiRewriteHeaders', 'siteApiAiMatch']) assert.ok(html.includes('id="' + id + '"'));
  evaluate(`loadPaymentForm({
    enabled: true,
    adapter: 'xp_pay',
    capture_enabled: true,
    capture_url_pattern: '^/api/v1/payment/orders(?:[?#]|$)',
    capture_match_mode: 'regex',
    field_map: { order_ref: 'out_trade_no', amount: 'pay_amount' },
    require_user_approval: false,
    auto_dispatch: true,
    default_execution: 'qr_open_device',
    device_id: 'phone-1',
    device_token_env: 'IH_DEVICE_AGENT_TOKEN',
    recharge: {
      enabled: true,
      url: 'https://8888ok.cc/api/v1/payment/orders',
      token_env: 'IH_ORIGIN_8888_TOKEN',
      refresh_token_env: 'IH_ORIGIN_8888_REFRESH_TOKEN',
      amount_mode: 'settled',
      fixed_amount: '',
      amount_multiplier: 1,
      min_amount: '1.00',
      body_template: { amount: '{{amount}}' },
      headers: { 'X-Test': 'yes' },
      timeout_ms: 12345,
      refresh_url: 'https://8888ok.cc/api/v1/auth/refresh',
      qr_api_body_template: { order_id: '{{cashier_order_id}}' },
      qr_api_qrcode_path: 'data.qr',
      qr_api_scheme_path: 'data.scheme',
      qr_api_qrcode_data_path: 'data.image'
    }
  })`);
  assert.equal(elements.get('sitePaymentRechargeMin').value, '1.00');
  const paymentForm = JSON.parse(evaluate('JSON.stringify(collectPaymentForm())'));
  assert.equal(paymentForm.recharge.min_amount, '1.00');
  assert.equal(paymentForm.recharge.headers['X-Test'], 'yes');
  assert.equal(paymentForm.recharge.timeout_ms, 12345);
  assert.equal(paymentForm.recharge.qr_api_qrcode_path, 'data.qr');
  assert.equal(paymentForm.recharge.qr_api_scheme_path, 'data.scheme');
  assert.equal(paymentForm.recharge.qr_api_qrcode_data_path, 'data.image');
  assert.equal(paymentForm.recharge.refresh_url, 'https://8888ok.cc/api/v1/auth/refresh');
  assert.equal(paymentForm.recharge.qr_api_body_template.order_id, '{{cashier_order_id}}');
  evaluate("$('sitePaymentRechargeMin').value='0.00x'");
  assert.throws(() => evaluate('collectPaymentForm()'), /minimum amount/);
  evaluate("$('sitePaymentRechargeMin').value=''");
  evaluate("$('sitePaymentRechargeTimeout').value='500'");
  assert.throws(() => evaluate('collectPaymentForm()'), /timeout/);
  evaluate("$('sitePaymentRechargeTimeout').value='20000'");
  evaluate("$('sitePaymentRechargeHeaders').value='[]'");
  assert.throws(() => evaluate('collectPaymentForm()'), /headers/);
  evaluate("$('sitePaymentRechargeHeaders').value='{}'");
  evaluate("$('sitePaymentRechargeUrl').value=''");
  assert.throws(() => evaluate('collectPaymentForm()'), /URL/);
  evaluate("$('sitePaymentRechargeUrl').value='https://8888ok.cc/api/v1/payment/orders'");
  evaluate("$('sitePaymentRechargeQrApiUrl').value=''");
  assert.equal(JSON.parse(evaluate('JSON.stringify(collectPaymentForm())')).recharge.qr_api_url, '');
  evaluate('loadPaymentForm({})');
  evaluate('loadCaptchaForm({})');
  assert.equal(evaluate('collectCaptchaForm().mode'), 'native_first');
  assert.equal(evaluate('collectCaptchaForm().waiting_message'), '');
  evaluate("$('siteCaptchaWaitingMessage').value=' 正在验证 ';$('siteCaptchaReadyMessage').value='验证完成 ✅'");
  assert.equal(evaluate('collectCaptchaForm().waiting_message'), '正在验证');
  assert.equal(evaluate('collectCaptchaForm().ready_message'), '验证完成 ✅');
  evaluate("$('siteCaptchaReadyMessage').value='x'.repeat(201)");
  assert.throws(() => evaluate('collectCaptchaForm()'), /200/);
  evaluate("loadCaptchaForm({waiting_message:'请稍候',ready_message:'可以登录'})");
  assert.equal(elements.get('siteCaptchaWaitingMessage').value, '请稍候');
  assert.equal(elements.get('siteCaptchaReadyMessage').value, '可以登录');
  evaluate('loadCaptchaForm({})');

  assert.equal(evaluate("$('siteCaptchaOtherMessages').open"), false);
  const extras = JSON.parse(evaluate('JSON.stringify(CAPTCHA_EXTRA_MESSAGES)'));
  for (const name of extras) {
    assert.ok(html.includes('id="siteCaptchaMessage_' + name + '"'));
    evaluate(`loadCaptchaForm(${JSON.stringify({ [name + '_message']: '提示 ' + name })})`);
    assert.equal(evaluate('collectCaptchaForm()')[name + '_message'], '提示 ' + name);
    assert.equal(evaluate("$('siteCaptchaOtherMessages').open"), true);
    evaluate(`$('siteCaptchaMessage_${name}').value='x'.repeat(201)`);
    assert.throws(() => evaluate('collectCaptchaForm()'), /200/);
  }
  evaluate('loadCaptchaForm({})');
  assert.equal(evaluate("$('siteCaptchaAdvanced').open"), false);
  assert.match(html, /<details id="siteCaptchaAdvanced"/);
  assert.match(html, /class="captcha-billing"/);
  assert.equal((html.match(/id="captchaStatusButton"/g) || []).length, 1);
  assert.equal((html.match(/id="siteCaptchaMode"/g) || []).length, 1);
  for (const config of [{ response_selector: '#token' }, { response_field_name: 'verification' }, { callback_path: 'app.onVerified' }]) {
    evaluate(`loadCaptchaForm(${JSON.stringify(config)})`);
    assert.equal(evaluate("$('siteCaptchaAdvanced').open"), true);
  }
  evaluate('loadCaptchaForm({})');
  assert.equal(evaluate("$('siteCaptchaAdvanced').open"), false);
  assert.match(html, /id="siteCaptchaLimit"[^>]*min="1"[^>]*max="100"/);
  for (const lang of ['zh', 'en']) {
    evaluate(`LANG='${lang}'`);
    for (const limit of [1, 20, 21, 100]) {
      evaluate(`$('siteCaptchaLimit').value='${limit}'`);
      assert.equal(evaluate('collectCaptchaForm().max_tasks_per_hour'), limit);
    }
    for (const limit of ['', '0', '-1', '101', '1.5', 'invalid']) {
      evaluate(`$('siteCaptchaLimit').value=${JSON.stringify(limit)}`);
      assert.throws(() => evaluate('collectCaptchaForm()'), /1[– ](?:to )?100/);
    }
    assert.equal(evaluate("localizeError('captcha: hourly limit must be 1-100')"), evaluate("t('captcha.invalidLimit')"));
  }
  evaluate("$('siteCaptchaLimit').value='100'");
  evaluate("$('siteCaptchaMode').value='provider_only';$('siteCaptchaSelector').value='#token';$('siteCaptchaCallback').value='app.onVerified';$('siteCaptchaFieldName').value='verification_token'");
  assert.equal(evaluate('collectCaptchaForm().response_selector'), '#token');
  assert.equal(evaluate('collectCaptchaForm().callback_path'), 'app.onVerified');
  evaluate("$('siteCaptchaSelector').value='['");
  assert.throws(() => evaluate('collectCaptchaForm()'), /CSS selector/);
  evaluate("$('siteCaptchaSelector').value='';$('siteCaptchaCallback').value='constructor.constructor'");
  assert.throws(() => evaluate('collectCaptchaForm()'), /global function path/);
  evaluate("state.editingSiteId='test';$('siteCaptchaEnabled').value='true';LANG='zh'");
  reply = { data: { enabled: false, mode: 'provider_only', key_configured: true, storage_healthy: true, tasks_this_hour: 0, hourly_limit: 1, active: false, recent_events: [{ at: '2026-11-18T00:00:00Z', source: 'browser', event: 'original_callback_done', page: 'abcdef123456' }] } };
  await evaluate('checkCaptchaStatus()');
  assert.ok(elements.get('captchaConfigStatus').textContent.includes('已保存服务开关：关闭'));
  assert.ok(elements.get('captchaConfigStatus').textContent.includes('请先保存'));
  assert.ok(elements.get('captchaDiagnosticEvents').textContent.includes('网页原回调已返回，未抛同步异常'));
  reply.data.recent_events = [];
  await evaluate('checkCaptchaStatus()');
  assert.ok(elements.get('captchaDiagnosticEvents').textContent.includes('暂无诊断记录'));
  reply.data.debug_enabled = false;
  await evaluate('checkCaptchaStatus()');
  assert.ok(elements.get('captchaDiagnosticEvents').textContent.includes('调试日志已关闭'));
  assert.ok(html.includes('id="siteDebugEnabled"'));
  assert.ok(html.includes('id="siteValueRulesEnabled"'));
  // Opening an existing site must render the linked rule cards, not throw on a missing helper.
  assert.ok(source.includes('function renderResponseRuleEditor'));
  assert.ok(source.includes('function addResponseRule('));
  for (const id of ['ruleList', 'responseRuleList']) { const list = elements.get(id) || element(id); list.replaceChildren = () => {}; list.append = () => {}; elements.set(id, list); }
  const siteModal = elements.get('siteModal') || element('siteModal');
  siteModal.classList.contains = () => false;
  siteModal.classList.toggle = () => {};
  elements.set('siteModal', siteModal);
  evaluate("state.sites = [{ id: 'demo', name: 'Demo', target_url: 'https://example.com', proxy_hosts: [], replace_rules: [], response_rules: [{ enabled: true, direction: 'response', url_pattern: '^/x', match_mode: 'literal', target: 'json', key: 'data.pay_url', code: 'return value;', timeout_ms: 1000 }] }]");
  const originalCreate = context.document.createElement;
  context.document.createElement = (tag) => {
    const el = originalCreate(tag);
    el.dataset = {};
    const fields = {};
    el.querySelector = (selector) => {
      const match = String(selector).match(/data-response-(enabled|pattern|mode|direction|target|key|timeout|code|template)/);
      if (match) return { value: '', options: [], innerHTML: '', placeholder: '', textContent: '', dispatchEvent() {} };
      if (selector === '[data-response-key-label]' || selector === '[data-response-key-hint]' || selector === '[data-response-code-hint]') return {};
      return { value: '', textContent: '', placeholder: '' };
    };
    el.querySelectorAll = () => [];
    el.append = () => {};
    return el;
  };
  assert.doesNotThrow(() => evaluate("openSite('demo')"));
  context.document.createElement = originalCreate;
  console.log('PASS: admin guide entries, bilingual errors, field validation, saved verification state and diagnostics.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
