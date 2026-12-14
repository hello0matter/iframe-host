const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iframe-host-ai-proxy-'));
  const tlsKeyPath = path.join(tmp, 'key.pem');
  const tlsCertPath = path.join(tmp, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', tlsKeyPath, '-out', tlsCertPath, '-subj', '/CN=127.0.0.1', '-days', '1'], { stdio: 'ignore' });
  const upstreamPort = 19480 + Math.floor(Math.random() * 400);
  const proxyPort = upstreamPort + 500;
  let sawNote = false;
  const upstream = https.createServer({ key: fs.readFileSync(tlsKeyPath), cert: fs.readFileSync(tlsCertPath) }, (req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/v1/chat/completions') {
        sawNote = body.includes(' NOTE');
        // Requests with stream:true model streaming so the SSE audit path is
        // exercised; the strict NOTE check only applies to the rewrite test.
        if (body.includes('"stream":true')) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end('data: {"choices":[{"delta":{"content":"hel"}}]}\n\ndata: [DONE]\n\n');
          return;
        }
        if (!sawNote) { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":"missing"}'); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'ok NOTE' } }] }));
        return;
      }
      if (req.url === '/v1/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"hel"}}]}\n\n');
        setTimeout(() => res.end('data: {"choices":[{"delta":{"content":"lo"}}]}\n\ndata: [DONE]\n\n'), 60);
        return;
      }
      if (req.url === '/plain/order') {
        // Auto mode must not touch ordinary JSON APIs.
        if (body.includes(' NOTE')) { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":"rewritten"}'); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"orderId":"x"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise(resolve => upstream.listen(upstreamPort, '127.0.0.1', resolve));
  const config = {
    version: 2,
    port: proxyPort,
    bind_host: '127.0.0.1',
    admin_path: 'admin',
    admin_username: 'admin',
    admin_password: 'test-password-123',
    sites: [{
      id: 'ai', name: 'AI', enabled: true,
      target_url: 'https://127.0.0.1:' + upstreamPort + '/',
      proxy_prefix: '', proxy_hosts: ['ai.test'],
      replace_rules: [], oauth_bypass_paths: [], rewrite_request_headers: false,
      audit_probe: { enabled: true }, response_rules: [], captcha: { enabled: false },
      api_proxy: {
        enabled: true, path_prefixes: ['/v1'], apply_request_rules: false, apply_response_rules: false,
        rewrite_request_headers: false, ai_enabled: true, apply_ai_request: true, apply_ai_response: true,
        ai_plugin: { match: 'auto', urls: [], roles: ['system'], action: 'append', text: ' NOTE', skip_if_contains: '' },
      },
    }],
  };
  for (const file of ['server.js','ai-service.js','json-path.js','api-proxy.js','ai-request-plugin.js','sse-rewriter.js','callback-service.js','callback-routes.js','callback-script-worker.js','captcha-service.js','site-monitor.js','site-checkout.js','payment-service.js','payment-routes.js','origin-recharge-service.js','cert-issue.js']) fs.copyFileSync(path.join(__dirname,file), path.join(tmp,file));
  fs.mkdirSync(path.join(tmp,'public'), { recursive: true });
  fs.mkdirSync(path.join(tmp,'payment-adapters'), { recursive: true });
  for (const file of ['admin.html','callback-admin.js','callback-browser.html','captcha-client.js','payment-capture.js','device-selftest.html']) { try { fs.copyFileSync(path.join(__dirname,'public',file), path.join(tmp,'public',file)); } catch {} }
  for (const file of ['index.js','generic.js','xp-pay.js','vmq.js']) fs.copyFileSync(path.join(__dirname,'payment-adapters',file), path.join(tmp,'payment-adapters',file));
  fs.cpSync(path.join(__dirname,'node_modules'), path.join(tmp,'node_modules'), { recursive: true });
  const configPath = path.join(tmp, 'config.json');
  const auditDir = path.join(tmp, 'audit-logs');
  fs.writeFileSync(configPath, JSON.stringify(config));
  const proxy = spawn(process.execPath, ['server.js'], { cwd: tmp, env: { ...process.env, CONFIG_FILE: configPath, AUDIT_LOG_DIR: auditDir, NODE_TLS_REJECT_UNAUTHORIZED: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';

  const call = (method, pathname, body) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: proxyPort, path: pathname, method, headers: { host: 'ai.test', 'content-type': 'application/json' } }, res => {
      let text = '';
      res.on('data', c => text += c);
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
  try {
    for (let i = 0; i < 80; i++) {
      try { const ready = await call('GET', '/v1/models'); if (ready.status < 500) break; } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    const chat = await call('POST', '/v1/chat/completions', JSON.stringify({ model: 'm', messages: [{ role: 'system', content: 'base' }, { role: 'user', content: 'hi' }] }));
    assert.equal(chat.status, 200, chat.text + '\n' + output.slice(-1500));
    assert.equal(sawNote, true, 'request body must reach upstream rewritten');
    assert.match(chat.text, /ok NOTE/);
    const stream = await call('GET', '/v1/stream');
    assert.equal(stream.status, 200, stream.text);
    assert.match(stream.text, /hel/);
    assert.match(stream.text, /lo/);
    assert.match(stream.text, /\[DONE\]/);
    const plain = await call('POST', '/plain/order', JSON.stringify({ orderId: 'x', amount: 1 }));
    assert.equal(plain.status, 200, plain.text);
    const autoPath = await call('POST', '/v1/responses', JSON.stringify({ model: 'm', instructions: 'base', input: [{ role: 'developer', content: [{ type: 'input_text', text: 'x' }] }] }));
    assert.equal(autoPath.status, 200, autoPath.text + '\n' + output.slice(-1500));
    // Passthrough traffic must be audited (previously API mode skipped it).
    await new Promise(r => setTimeout(r, 400));
    const files = fs.existsSync(path.join(auditDir, 'ai')) ? fs.readdirSync(path.join(auditDir, 'ai')).filter(f => f.endsWith('.json')) : [];
    assert.ok(files.length >= 1, 'API passthrough audit record must be written');
    const rows = files.map(f => JSON.parse(fs.readFileSync(path.join(auditDir, 'ai', f), 'utf8')));
    assert.ok(rows.some(r => r.ai_protocol === 'responses'), 'Responses request must be classified');
    // An explicit whitelist must prevent unlisted traffic from ever landing on disk.
    const list = await fetch(`http://127.0.0.1:${proxyPort}/admin/api/login`, { method: 'POST', headers: { host: 'ai.test', 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'test-password-123' }) }).then(r => r.json());
    const auth = { host: 'ai.test', authorization: 'Bearer ' + list.token, 'content-type': 'application/json' };
    let site = await fetch(`http://127.0.0.1:${proxyPort}/admin/api/sites`, { headers: auth }).then(r => r.json());
    const siteBody = site.sites.find(x => x.id === 'ai');
    siteBody.api_proxy.apply_ai_request = true;
    const put = await fetch(`http://127.0.0.1:${proxyPort}/admin/api/sites/ai`, { method: 'PUT', headers: auth, body: JSON.stringify(siteBody) });
    assert.equal(put.status, 200, await put.text());
    const before = fs.readdirSync(path.join(auditDir, 'ai')).length;
    const sett = await fetch(`http://127.0.0.1:${proxyPort}/admin/api/global-settings`, { method: 'PUT', headers: auth, body: JSON.stringify({ audit_types: ['xhr'] }) });
    assert.equal(sett.status, 200, await sett.text());
    await call('POST', '/v1/chat/completions', JSON.stringify({ model: 'm', messages: [{ role: 'system', content: 'filtered' }] }));
    await new Promise(r => setTimeout(r, 400));
    assert.equal(fs.readdirSync(path.join(auditDir, 'ai')).length, before, 'unlisted AI type must not be written');

    // Production shape: AI plugin disabled, audit whitelist = AI only. The proxy
    // must still read the body to classify the request, or it is dropped as xhr.
    const off = await fetch(`http://127.0.0.1:${proxyPort}/admin/api/sites/ai`, { method: 'PUT', headers: auth, body: JSON.stringify({ ...siteBody, api_proxy: { ...siteBody.api_proxy, ai_enabled: false, apply_ai_request: false, apply_ai_response: false } }) });
    assert.equal(off.status, 200, await off.text());
    const onlyAi = await fetch(`http://127.0.0.1:${proxyPort}/admin/api/global-settings`, { method: 'PUT', headers: auth, body: JSON.stringify({ audit_types: ['ai-responses', 'ai-chat'] }) });
    assert.equal(onlyAi.status, 200, await onlyAi.text());
    const beforeOff = fs.readdirSync(path.join(auditDir, 'ai')).length;
    const resp = await call('POST', '/v1/responses', JSON.stringify({ model: 'm', input: 'hello' }));
    assert.equal(resp.status, 200, resp.text);
    await new Promise(r => setTimeout(r, 500));
    const afterOff = fs.readdirSync(path.join(auditDir, 'ai')).map(f => JSON.parse(fs.readFileSync(path.join(auditDir, 'ai', f), 'utf8')));
    assert.ok(afterOff.length > beforeOff, 'AI request must be audited even when the AI plugin is off');
    assert.ok(afterOff.some(r => r.ai_protocol === 'responses'), 'proxied Responses body must be classified');

    // SSE passthrough must also be audited, and must stay a stream.
    const beforeSse = afterOff.length;
    const sse = await call('POST', '/v1/chat/completions', JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] }));
    assert.equal(sse.status, 200, sse.text);
    await new Promise(r => setTimeout(r, 500));
    const afterSse = fs.readdirSync(path.join(auditDir, 'ai')).map(f => JSON.parse(fs.readFileSync(path.join(auditDir, 'ai', f), 'utf8')));
    assert.ok(afterSse.length > beforeSse, 'SSE passthrough must be audited');
    assert.ok(afterSse.some(r => r.ai_protocol === 'chat'), 'Chat request must be classified');
    console.log('PASS: AI passthrough request rewrite and SSE forwarding.');
  } finally {
    proxy.kill();
    await new Promise(resolve => upstream.close(resolve));
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  }
}
main().catch(error => { console.error('FAIL:', error.message || error); process.exit(1); });
