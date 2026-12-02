'use strict';

// Local screenshot renderer that drives an Android phone through adb.
//
// Contract (same as the external renderer used by origin-recharge-service.js):
//   POST /shot  {"url": "https://...", "selector": ""}
//     -> 200 {"image": "data:image/png;base64,..."}
//   GET  /health -> {"ok": true}
//
// The service opens the URL in the phone's default browser, waits ADB_WAIT_MS,
// captures the screen (screencap + adb pull), and returns it inline. It is meant
// to be bound to 127.0.0.1 so only the iframe-host process can reach it.

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const HOST = String(process.env.ADB_RENDERER_HOST || '127.0.0.1').trim();
const PORT = intEnv('ADB_RENDERER_PORT', 18090, 1, 65535);
const SERIAL = String(process.env.ADB_SERIAL || '39.108.179.250:6005').trim();
const TOKEN = String(process.env.ADB_RENDERER_TOKEN || '').trim();
const WAIT_MS = intEnv('ADB_WAIT_MS', 6000, 1000, 30000);
const ADB = String(process.env.ADB_BIN || 'adb').trim();
const REMOTE_SHOT = '/sdcard/ih_render.png';
const MAX_BODY = 32 * 1024;
const REQUEST_TIMEOUT_MS = 90000;

function intEnv(name, fallback, min, max) {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function log(message) {
  console.log('[' + new Date().toISOString() + '] ' + message);
}

function adb(args, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const full = SERIAL ? ['-s', SERIAL, ...args] : args;
    execFile(ADB, full, { timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message || '').trim().slice(0, 500);
        reject(new Error('adb ' + full.join(' ') + ' failed: ' + detail));
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

let renderChain = Promise.resolve();
function serialize(task) {
  const run = renderChain.then(task, task);
  renderChain = run.catch(() => {});
  return run;
}

async function ensureConnected() {
  await adb(['start-server'], 15000).catch(() => {});
  if (SERIAL.includes(':')) await adb(['connect', SERIAL], 15000).catch(() => {});
}

async function capture(url) {
  await ensureConnected();
  await adb(['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'], 10000).catch(() => {});
  await adb(['shell', 'wm', 'dismiss-keyguard'], 10000).catch(() => {});
  await adb(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url], 20000);
  await sleep(WAIT_MS);
  await adb(['shell', 'screencap', '-p', REMOTE_SHOT], 40000);
  const local = path.join(os.tmpdir(), 'ih-render-' + process.pid + '-' + Date.now() + '.png');
  try {
    await adb(['pull', REMOTE_SHOT, local], 40000);
    const bytes = fs.readFileSync(local);
    if (bytes.length < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
      throw new Error('capture is not a PNG');
    }
    return bytes;
  } finally {
    fs.rmSync(local, { force: true });
    adb(['shell', 'rm', '-f', REMOTE_SHOT], 10000).catch(() => {});
    adb(['shell', 'input', 'keyevent', 'KEYCODE_HOME'], 10000).catch(() => {});
  }
}

function tokenOk(req) {
  if (!TOKEN) return true;
  const supplied = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(supplied);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

const server = http.createServer((req, res) => {
  res.setTimeout(REQUEST_TIMEOUT_MS);
  const pathname = (req.url || '').split('?')[0];
  if (req.method === 'GET' && pathname === '/health') {
    ensureConnected()
      .then(() => adb(['devices'], 10000))
      .then(out => send(res, 200, { ok: true, serial: SERIAL, devices: out.trim() }))
      .catch(error => send(res, 503, { ok: false, error: String(error.message || error) }));
    return;
  }
  if (req.method !== 'POST' || pathname !== '/shot') {
    send(res, 404, { ok: false, error: 'not_found' });
    return;
  }
  if (!tokenOk(req)) {
    send(res, 401, { ok: false, error: 'unauthorized' });
    return;
  }
  let body = '';
  req.on('data', chunk => {
    body += chunk;
    if (body.length > MAX_BODY) {
      send(res, 413, { ok: false, error: 'body_too_large' });
      req.destroy();
    }
  });
  req.on('end', () => {
    if (res.writableEnded) return;
    let input;
    try { input = JSON.parse(body || '{}'); } catch { return send(res, 400, { ok: false, error: 'invalid_json' }); }
    const url = String(input.url || '').trim();
    if (!/^https?:\/\//i.test(url) || url.length > 4000) return send(res, 400, { ok: false, error: 'invalid_url' });
    serialize(() => capture(url))
      .then(bytes => {
        log('shot ok ' + url.slice(0, 120) + ' (' + bytes.length + ' bytes)');
        send(res, 200, { image: 'data:image/png;base64,' + bytes.toString('base64') });
      })
      .catch(error => {
        log('shot failed ' + error.message);
        send(res, 502, { ok: false, error: String(error.message || error) });
      });
  });
  req.on('error', () => {});
});

server.listen(PORT, HOST, () => {
  log('adb renderer listening on ' + HOST + ':' + PORT + ' serial=' + SERIAL);
  ensureConnected().catch(error => log('initial adb connect failed: ' + error.message));
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
