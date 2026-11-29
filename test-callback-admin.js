const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const elements = new Map();
const source = fs.readFileSync('public/callback-admin.js', 'utf8');
const context = vm.createContext({
  LANG: 'zh',
  $: id => {
    if (!elements.has(id)) elements.set(id, {});
    return elements.get(id);
  },
});
vm.runInContext(source, context);
const evaluate = code => vm.runInContext(code, context);
const steps = [
  { type: 'server_node', enabled: true },
  { type: 'browser_js', enabled: false },
];
context.steps = steps;
assert.equal(evaluate('cbNew().type'), 'server_node');
assert.equal(evaluate('cbNew().enabled'), true);
assert.equal(evaluate('cbNew("browser_js").enabled'), false);
assert.deepEqual(JSON.parse(evaluate('JSON.stringify(cbExecutionPlan(steps))')), { backend: 1, admin: 0, disabled: 1 });
assert.match(evaluate('cbPlanText(steps)'), /纯后端/);
assert.match(evaluate('cbPlanText(steps)'), /自动执行后端/);
steps[1].enabled = true;
assert.match(evaluate('cbPublishPrompt(steps)'), /必须由管理员/);
steps[1].enabled = false;
steps.forEach(step => { step.enabled = false; });
assert.match(evaluate('cbPlanText(steps)'), /没有开启的步骤/);
assert.match(evaluate('cbPlanText([])'), /不会执行任何业务动作/);
assert.match(evaluate('cbStepHint("server_node")'), /没有 fetch/);
assert.match(evaluate('cbStepHint("browser_js")'), /不是服务器里的无头浏览器/);
evaluate('LANG = "en"');
assert.match(evaluate('cbPublishPrompt([{type:"browser_js"}])'), /Manual intervention required/);
assert.match(evaluate('cbPlanText([{type:"server_node"}])'), /Backend-only/);
assert.ok(source.includes('id="cbOptionalSteps"'));
assert.ok(source.includes('aria-live="polite"'));
assert.ok(source.includes('cbPublishPrompt(cbCollect().steps)'));
assert.ok(source.includes("cbUpdatePlan"));
assert.ok(!source.includes('page_refresh'));
assert.ok(!source.includes('cbAddPage'));
assert.ok(!source.includes('waiting_page'));
console.log('PASS: backend-first defaults, optional admin calculation, bilingual execution plans, and no user-page callback steps.');
