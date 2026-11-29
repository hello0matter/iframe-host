'use strict';

// 后台“为代理域名签发证书”的队列封装。
// 网页进程（iframehost）只写 /var/lib/iframe-host/cert-requests/*.req，
// 由 root 的 systemd path 单元触发 iframe-host-cert-worker 执行 certbot 并写回 *.res。
// 服务单元保持 NoNewPrivileges=true，网页进程拿不到任何提权入口。

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REQ_DIR = process.env.IFRAME_CERT_DIR || '/var/lib/iframe-host/cert-requests';
const MAX_DOMAIN_LENGTH = 253;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const JOB_RE = /^[A-Za-z0-9-]{8,64}$/;

function normalizeDomain(input) {
  let value = String(input === undefined || input === null ? '' : input).trim().toLowerCase();
  if (value.endsWith('.')) value = value.slice(0, -1);
  if (!value || value.length > MAX_DOMAIN_LENGTH) return null;
  if (value.includes('*')) return null;
  const labels = value.split('.');
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!label || label.length > 63) return null;
    if (!LABEL_RE.test(label)) return null;
  }
  return value;
}

function hostEntries(site) {
  if (!site) return [];
  const raw = site.proxyHosts !== undefined ? site.proxyHosts : site.proxy_hosts;
  return Array.isArray(raw) ? raw : [];
}

function pickDomain(site, requested) {
  const domain = normalizeDomain(requested);
  if (!domain) throw new Error('invalid domain');
  const allowed = hostEntries(site).some(host => {
    const value = String(host || '').trim().toLowerCase();
    if (!value || value.includes('*')) return false;
    const bare = value.includes(':') ? value.slice(0, value.indexOf(':')) : value;
    return bare === domain;
  });
  if (!allowed) throw new Error('domain not bound to this site');
  return domain;
}

function enqueue(site, requested) {
  const domain = pickDomain(site, requested);
  const id = crypto.randomUUID();
  fs.mkdirSync(REQ_DIR, { recursive: true });
  const tmp = path.join(REQ_DIR, id + '.tmp');
  const target = path.join(REQ_DIR, id + '.req');
  fs.writeFileSync(tmp, JSON.stringify({ id, domain, at: new Date().toISOString() }), { mode: 0o644 });
  fs.renameSync(tmp, target);
  return { id, domain };
}

function poll(id) {
  const value = String(id || '');
  if (!JOB_RE.test(value)) throw new Error('invalid job id');
  const res = path.join(REQ_DIR, value + '.res');
  const req = path.join(REQ_DIR, value + '.req');
  if (fs.existsSync(res)) {
    let raw = '';
    try { raw = fs.readFileSync(res, 'utf8'); } catch { return { status: 'done', ok: false, message: 'cannot read result' }; }
    try { fs.unlinkSync(res); } catch {}
    let data;
    try { data = JSON.parse(raw); } catch { return { status: 'done', ok: false, message: 'invalid worker output' }; }
    return {
      status: 'done',
      ok: data && data.ok === true,
      domain: String((data && data.domain) || ''),
      message: String((data && data.message) || ''),
    };
  }
  if (fs.existsSync(req)) return { status: 'pending' };
  return { status: 'unknown' };
}

module.exports = { REQ_DIR, MAX_DOMAIN_LENGTH, normalizeDomain, hostEntries, pickDomain, enqueue, poll };
