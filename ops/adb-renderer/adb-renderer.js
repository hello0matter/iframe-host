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
const DEFAULT_SERIAL = String(process.env.ADB_SERIAL || '').trim();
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

function serialValue(value) {
  const text = String(value || '').trim();
  if (!text || text.length > 255) return '';
  const match = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:]+\]):(\d{1,5})$/.exec(text);
  if (!match) return '';
  const port = Number(match[1]);
  return port >= 1 && port <= 65535 ? text : '';
}

function adbRaw(args, timeout = 30000) {
  return new Promise((resolve, reject) => {
    execFile(ADB, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message || '').trim().slice(0, 500);
        reject(new Error('adb ' + args.join(' ') + ' failed: ' + detail));
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

function adb(serial, args, timeout = 30000) {
  return adbRaw(serial ? ['-s', serial, ...args] : args, timeout);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Quote a value for the on-device shell. `adb shell` runs its argument through
// the phone's `sh -c`, so an unescaped "&" in a URL is parsed as a command
// separator and truncates the URL. Single-quote the value and escape embedded
// single quotes the POSIX way.
function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

let renderChain = Promise.resolve();
function serialize(task) {
  const run = renderChain.then(task, task);
  renderChain = run.catch(() => {});
  return run;
}

async function deviceState(serial) {
  try {
    const out = await adbRaw(['devices'], 10000);
    for (const line of String(out || '').split(/\r?\n/)) {
      const match = /^(\S+)\s+(\S+)$/.exec(line.trim());
      if (match && match[1] === serial) return match[2];
    }
  } catch {}
  return '';
}

// The phone reaches us through an FRP tunnel that flaps when the phone dozes or
// switches Wi-Fi. `adb connect` alone is not enough: a stale "offline" entry
// keeps failing until it is dropped, so disconnect first and wait for the
// tunnel to come back before running the real command.
async function ensureConnected(serial) {
  await adbRaw(['start-server'], 15000).catch(() => {});
  if (!serial || !serial.includes(':')) return;
  if (await deviceState(serial) === 'device') return;
  await adbRaw(['disconnect', serial], 10000).catch(() => {});
  await adbRaw(['connect', serial], 15000).catch(() => {});
  for (let attempt = 0; attempt < 8; attempt++) {
    await sleep(1000);
    if (await deviceState(serial) === 'device') return;
    if (attempt === 3) await adbRaw(['connect', serial], 15000).catch(() => {});
  }
  throw new Error('ADB_TUNNEL_OFFLINE: ' + serial + ' 未连接（手机熄屏/掉网或 frp 未连上）');
}

async function keyguardShowing(serial) {
  try {
    const out = await adb(serial, ['shell', "dumpsys window 2>/dev/null | grep mCurrentFocus"], 8000);
    return /Bouncer|Keyguard|NotificationShade/.test(String(out || ''));
  } catch {
    return false;
  }
}

async function screenSize(serial) {
  try {
    const out = await adb(serial, ['shell', 'wm size'], 8000);
    const match = /(\d+)\s*x\s*(\d+)/.exec(out || '');
    if (match) return { width: Number(match[1]), height: Number(match[2]) };
  } catch {}
  return { width: 0, height: 0 };
}

async function capture(serial, url, tap) {
  try {
    return await captureOnce(serial, url, tap);
  } catch (error) {
    const message = String((error && error.message) || error);
    if (!/device offline|device not found|no devices|closed|ADB_TUNNEL_OFFLINE/i.test(message)) throw error;
    log('adb dropped mid-shot, reconnecting: ' + message);
    await ensureConnected(serial);
    return captureOnce(serial, url, tap);
  }
}

async function captureOnce(serial, url, tap) {
  await ensureConnected(serial);
  await adb(serial, ['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'], 10000).catch(() => {});
  await adb(serial, ['shell', 'wm', 'dismiss-keyguard'], 10000).catch(() => {});
  await sleep(600);
  if (await keyguardShowing(serial)) {
    throw new Error('PHONE_LOCKED: 手机仍在锁屏，无法打开支付页/截图；请在 IH 支付助手里开启常亮并解锁一次');
  }
  await adb(serial, ['shell', 'am start -a android.intent.action.VIEW -d ' + shellQuote(url)], 20000);
  await sleep(WAIT_MS);
  // Optional follow-up tap (fractions of the screen, 0..1) so a multi-step page
  // can be driven before the screenshot, e.g. the Alipay cashier's
  // "扫一扫付款" tab that reveals the scannable QR.
  if (tap && Number.isFinite(tap.x) && Number.isFinite(tap.y) && tap.x > 0 && tap.x < 1 && tap.y > 0 && tap.y < 1) {
    const size = await screenSize(serial);
    if (size.width > 0 && size.height > 0) {
      const px = Math.round(size.width * tap.x);
      const py = Math.round(size.height * tap.y);
      await adb(serial, ['shell', 'input tap ' + px + ' ' + py], 10000).catch(() => {});
      await sleep(Number.isFinite(tap.wait_ms) ? Math.min(Math.max(tap.wait_ms, 500), 15000) : 3000);
    }
  }
  await adb(serial, ['shell', 'screencap', '-p', REMOTE_SHOT], 40000);
  const local = path.join(os.tmpdir(), 'ih-render-' + process.pid + '-' + Date.now() + '.png');
  try {
    await adb(serial, ['pull', REMOTE_SHOT, local], 40000);
    const bytes = fs.readFileSync(local);
    if (bytes.length < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
      throw new Error('capture is not a PNG');
    }
    return bytes;
  } finally {
    fs.rmSync(local, { force: true });
    adb(serial, ['shell', 'rm', '-f', REMOTE_SHOT], 10000).catch(() => {});
    adb(serial, ['shell', 'input', 'keyevent', 'KEYCODE_HOME'], 10000).catch(() => {});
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
    ensureConnected(DEFAULT_SERIAL)
      .then(() => adbRaw(['devices'], 10000))
      .then(out => send(res, 200, { ok: true, serial: DEFAULT_SERIAL, devices: out.trim() }))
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
    let serial = DEFAULT_SERIAL;
    if (Object.prototype.hasOwnProperty.call(input, 'serial') && String(input.serial || '').trim()) {
      serial = serialValue(input.serial);
      if (!serial) return send(res, 400, { ok: false, error: 'invalid_serial' });
    }
    if (!serial) return send(res, 400, { ok: false, error: 'serial_required' });
    const tap = input.tap && typeof input.tap === 'object' ? { x: Number(input.tap.x), y: Number(input.tap.y), wait_ms: Number(input.tap.wait_ms) } : null;
    serialize(() => capture(serial, url, tap))
      .then(bytes => {
        log('shot ok serial=' + serial + ' ' + url.slice(0, 120) + ' (' + bytes.length + ' bytes)');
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
  log('adb renderer listening on ' + HOST + ':' + PORT + ' default_serial=' + (DEFAULT_SERIAL || '(per-request)'));
  if (DEFAULT_SERIAL) ensureConnected(DEFAULT_SERIAL).catch(error => log('initial adb connect failed: ' + error.message));
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
