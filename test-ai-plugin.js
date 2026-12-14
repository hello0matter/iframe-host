const assert = require('node:assert/strict');
const { normalizeApiProxy, matchesApiProxy } = require('./api-proxy');
const { patchRequest, shouldApply, applyResponseText, looksLikeAiRequest } = require('./ai-request-plugin');
const { createSseRewriter } = require('./sse-rewriter');

const plugin = { urls: ['/v1/chat/completions', '/v1/responses'], roles: ['system', 'developer'], action: 'append', text: ' EXTRA', skip_if_contains: 'SKIP' };
assert.equal(shouldApply('/v1/chat/completions', plugin), true);
assert.equal(shouldApply('/v1/responses', plugin), true);
assert.equal(shouldApply('/v1/chat/completions/extra', plugin), true, 'subpaths of a configured prefix must match');
assert.equal(shouldApply('/v10/chat', plugin), false, 'prefix must respect path boundary');

const chat = JSON.stringify({ model: 'm', messages: [{ role: 'system', content: 'hello' }, { role: 'user', content: 'hi' }, { role: 'developer', content: [{ type: 'text', text: 'dev' }] }] });
const patchedChat = JSON.parse(patchRequest(chat, plugin));
assert.equal(patchedChat.messages[0].content, 'hello EXTRA');
assert.equal(patchedChat.messages[1].content, 'hi');
assert.equal(patchedChat.messages[2].content[0].text, 'dev EXTRA');

const skip = JSON.stringify({ messages: [{ role: 'system', content: 'SKIP' }] });
assert.equal(patchRequest(skip, plugin), skip);

const responses = JSON.stringify({ instructions: 'base', input: [{ role: 'developer', content: [{ type: 'input_text', text: 'x' }] }] });
const patchedResponses = JSON.parse(patchRequest(responses, plugin));
assert.equal(patchedResponses.instructions, 'base EXTRA');
assert.equal(patchedResponses.input[0].content[0].text, 'x EXTRA');

const bad = 'not-json';
assert.equal(patchRequest(bad, plugin), bad);

const rewriter = createSseRewriter(line => {
  const m = /^(data:\s*)([\s\S]*)$/.exec(line);
  if (!m) return line;
  const payload = m[2].trim();
  if (!payload || payload === '[DONE]') return line;
  const body = JSON.parse(payload);
  body.marker = true;
  return m[1] + JSON.stringify(body);
});
const first = rewriter.push('data: {"a":1}\n\npartial');
assert.equal(first, 'data: {"a":1,"marker":true}\n\n');
assert.equal(rewriter.flush(), 'partial');

const cfg = normalizeApiProxy({ enabled: true, path_prefixes: ['/v1', '/api/v2'], apply_request_rules: true, apply_response_rules: true, ai_enabled: true, ai_plugin: { urls: ['/v1/chat/completions'], text: 'X' } });
assert.equal(matchesApiProxy(cfg, '/v1/models'), true);
assert.equal(matchesApiProxy(cfg, '/api/v2/models'), true);
assert.equal(cfg.ai_enabled, true);
assert.equal(cfg.ai_plugin.text, 'X');
assert.equal(normalizeApiProxy().apply_response_rules, false);
assert.equal(normalizeApiProxy().ai_enabled, false);
const onlyMaster = normalizeApiProxy({ enabled: true, ai_enabled: true });
assert.equal(onlyMaster.apply_ai_request, true, 'master switch alone must enable request rewrite');
assert.equal(onlyMaster.apply_ai_response, true, 'master switch alone must enable response rewrite');
assert.equal(shouldApply('/v1/chat/completions', { match: 'auto', urls: [] }), true, 'auto mode defers the decision to the request body');
const optedOut = normalizeApiProxy({ enabled: true, ai_enabled: true, apply_ai_response: false });
assert.equal(optedOut.apply_ai_request, true);
assert.equal(optedOut.apply_ai_response, false);
assert.equal(applyResponseText('hello', { text: ' NOTE', response_mode: 'off' }), 'hello');
assert.equal(applyResponseText('hello', { text: ' REDACTED', response_mode: 'replace' }), ' REDACTED');

const auto = { match: 'auto', urls: [], roles: ['system'], action: 'append', text: ' AUTO', skip_if_contains: '' };
assert.equal(looksLikeAiRequest(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })), true);
assert.equal(looksLikeAiRequest(JSON.stringify({ model: 'm', input: 'hello' })), true);
assert.equal(looksLikeAiRequest(JSON.stringify({ model: 'm', systemInstruction: { parts: [] }, contents: [{ parts: [] }] })), true);
assert.equal(looksLikeAiRequest(JSON.stringify({ orderId: 'x', amount: 1 })), false);
assert.equal(looksLikeAiRequest(JSON.stringify({ model: 'm', contents: [{ parts: [] }] })), true);
assert.equal(looksLikeAiRequest('not-json'), false);
const aiBody = JSON.stringify({ model: 'm', messages: [{ role: 'system', content: 'base' }] });
assert.equal(patchRequest(aiBody, auto), JSON.stringify({ model: 'm', messages: [{ role: 'system', content: 'base AUTO' }] }));
const genericBody = JSON.stringify({ orderId: 'x', amount: 1 });
assert.equal(patchRequest(genericBody, auto), genericBody, 'auto mode must not touch ordinary JSON APIs');
const all = { ...auto, match: 'all' };
assert.equal(patchRequest(JSON.stringify({ notes: [] }), all), JSON.stringify({ notes: [] }), 'non-AI shape stays unchanged even in all mode');
console.log('PASS: AI request plugin, SSE incremental rewrite and passthrough toggles.');
