'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-cert-'));
process.env.IFRAME_CERT_DIR = dir;
const certIssue = require('./cert-issue');

// normalizeDomain
assert.equal(certIssue.normalizeDomain('666.hacket.top'), '666.hacket.top');
assert.equal(certIssue.normalizeDomain(' 666.HACKET.top. '), '666.hacket.top');
assert.equal(certIssue.normalizeDomain('a-b.c-d.example'), 'a-b.c-d.example');
assert.equal(certIssue.normalizeDomain(''), null);
assert.equal(certIssue.normalizeDomain(null), null);
assert.equal(certIssue.normalizeDomain('localhost'), null, 'single label is not a public hostname');
assert.equal(certIssue.normalizeDomain('*.hacket.top'), null, 'wildcards cannot be issued');
assert.equal(certIssue.normalizeDomain('bad_host.hacket.top'), null);
assert.equal(certIssue.normalizeDomain('-bad.hacket.top'), null);
assert.equal(certIssue.normalizeDomain('bad-.hacket.top'), null);
assert.equal(certIssue.normalizeDomain('a..b'), null);
assert.equal(certIssue.normalizeDomain('a.' + 'b'.repeat(64) + '.top'), null);
assert.equal(certIssue.normalizeDomain('a.b'), 'a.b');

// pickDomain
const site = { id: '666ok', proxyHosts: ['666.hacket.top', '*.hacket.top'] };
assert.equal(certIssue.pickDomain(site, '666.hacket.top'), '666.hacket.top');
assert.equal(certIssue.pickDomain(site, '666.HACKET.top'), '666.hacket.top');
assert.throws(() => certIssue.pickDomain(site, 'other.hacket.top'), /not bound/);
assert.throws(() => certIssue.pickDomain(site, '*.hacket.top'), /invalid domain/);
assert.throws(() => certIssue.pickDomain({ id: 'x' }, '666.hacket.top'), /not bound/);
assert.throws(() => certIssue.pickDomain(site, ''), /invalid domain/);

// hostEntries tolerates both field names and host:port entries
assert.deepEqual(certIssue.hostEntries({ proxyHosts: ['a.b'] }), ['a.b']);
assert.deepEqual(certIssue.hostEntries({ proxy_hosts: ['a.b'] }), ['a.b']);
assert.deepEqual(certIssue.hostEntries(null), []);
assert.equal(certIssue.pickDomain({ proxyHosts: ['666.hacket.top:8443'] }, '666.hacket.top'), '666.hacket.top');

// enqueue -> pending -> done
const job = certIssue.enqueue(site, '666.hacket.top');
assert.equal(job.domain, '666.hacket.top');
assert.ok(fs.existsSync(path.join(dir, job.id + '.req')), 'request file written');
assert.equal(certIssue.poll(job.id).status, 'pending');

fs.writeFileSync(path.join(dir, job.id + '.res'), JSON.stringify({ ok: true, domain: job.domain, message: 'certificate ready' }));
fs.unlinkSync(path.join(dir, job.id + '.req'));
const done = certIssue.poll(job.id);
assert.equal(done.status, 'done');
assert.equal(done.ok, true);
assert.equal(done.domain, '666.hacket.top');
assert.equal(done.message, 'certificate ready');
assert.ok(!fs.existsSync(path.join(dir, job.id + '.res')), 'result file consumed once');
assert.equal(certIssue.poll(job.id).status, 'unknown');

const failed = certIssue.enqueue(site, '666.hacket.top');
fs.writeFileSync(path.join(dir, failed.id + '.res'), JSON.stringify({ ok: false, message: 'certbot failed' }));
assert.deepEqual(certIssue.poll(failed.id), { status: 'done', ok: false, domain: '', message: 'certbot failed' });

assert.throws(() => certIssue.poll('../../etc/passwd'), /invalid job id/);
assert.throws(() => certIssue.poll(''), /invalid job id/);

fs.rmSync(dir, { recursive: true, force: true });
console.log('PASS: certificate queue validation, domain binding and job polling.');
