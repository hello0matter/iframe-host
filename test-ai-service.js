const assert = require('node:assert/strict');
const {
  normalizeAiConfig, publicAiSettings, endpointFor, redact, redactString,
  createAiService, parseJsonReply, resolveApiKey,
} = require('./ai-service');

function fakeFetch(reply, status = 200) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => typeof reply === 'string' ? reply : JSON.stringify(reply),
    };
  };
  fn.calls = calls;
  return fn;
}

(async () => {
  const ai = normalizeAiConfig({ enabled: true, base_url: 'https://api.1314mc.net/v1', model: 'gpt-5.5', api_key: 'sk-test', api_key_env: 'IH_AI_API_KEY' });
  assert.equal(ai.protocol, 'chat_completions');
  assert.equal(endpointFor(ai), 'https://api.1314mc.net/v1/chat/completions');
  assert.equal(endpointFor({ ...ai, protocol: 'responses' }), 'https://api.1314mc.net/v1/responses');
  assert.equal(endpointFor({ ...ai, baseUrl: 'https://x.test/v1/chat/completions' }), 'https://x.test/v1/chat/completions');
  assert.throws(() => normalizeAiConfig({ base_url: 'ftp://nope' }));

  const pub = publicAiSettings(ai);
  assert.equal(pub.has_api_key, true);
  assert.equal(pub.api_key, undefined, 'public settings must not expose the key');
  assert.equal(JSON.stringify(pub).includes('sk-test'), false);

  assert.equal(resolveApiKey(ai), 'sk-test');
  process.env.IH_AI_API_KEY = 'env-wins';
  assert.equal(resolveApiKey(ai), 'env-wins');
  delete process.env.IH_AI_API_KEY;

  const redacted = redact({ authorization: 'Bearer abc', cookie: 'a=b', password: 'x', nested: { token: 'y', ok: 'keep' } });
  assert.equal(redacted.authorization, '[REDACTED]');
  assert.equal(redacted.cookie, '[REDACTED]');
  assert.equal(redacted.password, '[REDACTED]');
  assert.equal(redacted.nested.token, '[REDACTED]');
  assert.equal(redacted.nested.ok, 'keep');
  const str = redactString('login user@example.com Bearer abcdef123456');
  assert.ok(str.includes('[REDACTED_EMAIL]'));
  assert.ok(str.includes('[REDACTED]'));
  assert.equal(str.includes('abcdef123456'), false);

  assert.deepEqual(parseJsonReply('```json\n{"summary":"hi"}\n```'), { summary: 'hi' });
  assert.deepEqual(parseJsonReply('prefix {"summary":"x"} suffix'), { summary: 'x' });
  assert.throws(() => parseJsonReply('not json'));

  // Chat-completions happy path.
  const chatReply = { choices: [{ message: { content: JSON.stringify({ summary: 'fix pay_url', observations: ['a'], risks: [], recommended_rules: [{ enabled: true, direction: 'response', url_pattern: '^/api/pay', match_mode: 'regex', target: 'json', key: 'data.pay_url', code: 'return value;', timeout_ms: 1000 }] }) } }] };
  const chatFetch = fakeFetch(chatReply);
  const chatService = createAiService({ fetchImpl: chatFetch });
  const testResult = await chatService.test(ai);
  assert.equal(testResult.ok, true);
  const analysis = await chatService.analyze({
    ai, site: { id: 's1', name: 'S', targetBase: 'https://u.test', proxyHosts: [] }, rules: [{ direction: 'response', url_pattern: '/sample', code: 'return "do-not-send-script";' }], audit: [{ timestamp: Date.now(), request: { method: 'POST', path: '/api/pay', headers: { authorization: 'Bearer secret' }, body: 'card=1234' }, response: { status: 200, headers: {}, body: '{"data":1}' } }],
    parseRule: require('./ai-service').parseJsonReply ? (arr) => arr.map(r => ({ enabled: r.enabled !== false, direction: r.direction, urlPattern: r.url_pattern, matchMode: r.match_mode, target: r.target, key: r.key, code: r.code, timeoutMs: r.timeout_ms })) : null,
  });
  assert.equal(analysis.ok, true);
  assert.equal(analysis.recommended_rules.length, 1);
  assert.equal(analysis.recommended_rules[0].key, 'data.pay_url');
  assert.equal(analysis.recommended_rules[0].enabled, false);
  // The outgoing payload must be redacted before it leaves the process.
  const sent = JSON.stringify(chatFetch.calls[chatFetch.calls.length - 1].body);
  assert.equal(sent.includes('Bearer secret'), false);
  assert.equal(sent.includes('do-not-send-script'), false);
  assert.ok(sent.includes('/sample'));
  assert.equal(sent.includes('card=1234'), true, 'non-secret body should be visible to analysis');

  // Responses protocol parsing.
  const respFetch = fakeFetch({ output: [{ content: [{ type: 'output_text', text: 'OK' }] }] });
  const respService = createAiService({ fetchImpl: respFetch });
  const resp = await respService.test({ ...ai, protocol: 'responses' });
  assert.equal(resp.ok, true);
  assert.equal(respFetch.calls[0].url, 'https://api.1314mc.net/v1/responses');
  assert.equal(respFetch.calls[0].body.input.length, 2);

  // Disabled and missing key guards.
  await assert.rejects(createAiService({ fetchImpl: fakeFetch({}) }).test({ ...ai, enabled: false }), /ai.disabled/);
  await assert.rejects(createAiService({ fetchImpl: fakeFetch({}) }).test({ ...ai, apiKey: '' }), /ai.api_key_missing/);

  // Upstream error must be redacted in the message.
  await assert.rejects(
    createAiService({ fetchImpl: fakeFetch('bad token Bearer leaky123', 401) }).test(ai),
    (err) => err.message.includes('ai.upstream_401') && !err.message.includes('leaky123'),
  );

  console.log('PASS: ai-service config, redaction, protocol, guards and parsing.');
})().catch(err => { console.error(err); process.exit(1); });
