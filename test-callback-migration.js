const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCallbackService } = require('./callback-service');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-callback-migration-'));
const stateFile = path.join(tmp, 'state.json');
const templateId = 'cb-' + 'a'.repeat(24);
const now = Date.now();
const pageStep = { name: 'Legacy refresh', type: 'page_refresh', enabled: true, timeout_ms: 1000, code: '' };
const state = {
  version: 1,
  templates: [{
    id: templateId,
    draft: { name: 'Legacy', description: '', ack_body: 'success', steps: [pageStep] },
    published: { name: 'Legacy', description: '', ack_body: 'success', steps: [pageStep], version: 1, published_at: now },
    archived: false,
    enabled: true,
    created_at: now,
    updated_at: now,
  }],
  jobs: [
    { id: 'waiting', site_id: 'demo', template_id: templateId, version: 1, steps: [pageStep], ack_body: 'success', event_id: 'event-waiting', digest: 'd1', event: {}, input: {}, results: [], step: 0, status: 'waiting_page', created_at: now, updated_at: now, source: 'signed_external', payment_verified: false },
    { id: 'completed', site_id: 'demo', template_id: templateId, version: 1, steps: [pageStep], ack_body: 'success', event_id: 'event-completed', digest: 'd2', event: {}, input: {}, results: [], step: 1, status: 'completed', created_at: now, updated_at: now, source: 'signed_external', payment_verified: false },
  ],
};
fs.writeFileSync(stateFile, JSON.stringify(state));

const service = createCallbackService({ stateFile, getSite: () => ({ id: 'demo', enabled: true, externalCallback: { enabled: false } }) });
assert.equal(service.status().storage_healthy, true);
const listed = service.list();
assert.equal(listed.templates[0].draft.steps[0].type, 'server_node');
assert.equal(listed.templates[0].draft.steps[0].enabled, false);
assert.equal(listed.templates[0].published.steps[0].type, 'server_node');
assert.equal(service.job('waiting').status, 'needs_review');
assert.equal(service.job('waiting').error, 'CALLBACK_PAGE_REMOVED');
assert.equal(service.job('completed').status, 'completed');
assert.throws(() => service.save(null, { name: 'Reject refresh', steps: [{ type: 'page_refresh', enabled: false, timeout_ms: 1000, code: '' }] }), /CALLBACK_STEPS_INVALID/);
fs.rmSync(tmp, { recursive: true, force: true });
console.log('PASS: legacy page-refresh templates migrate to disabled backend steps; waiting page jobs need review; completed jobs stay completed; new page-refresh steps are rejected.');
