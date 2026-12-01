const assert = require('node:assert/strict');
const { splitJsonPath, isWildcardPath, getJsonPath, setJsonPath, resolveJsonTargets, applyJsonPath } = require('./json-path');

const payload = { data: { items: [{ id: 1, pay_amount: 1.64 }, { id: 2, pay_amount: 2.02 }] } };

assert.deepEqual(splitJsonPath('data.items[*].pay_amount'), ['data', 'items', '*', 'pay_amount']);
assert.deepEqual(splitJsonPath('data.items[].pay_amount'), ['data', 'items', '*', 'pay_amount']);
assert.deepEqual(splitJsonPath('$.data.items[0].pay_amount'), ['data', 'items', '0', 'pay_amount']);
assert.equal(isWildcardPath('data.items[*].pay_amount'), true);
assert.equal(isWildcardPath('data.items[0].pay_amount'), false);

assert.equal(getJsonPath(payload, 'data.items[0].pay_amount'), 1.64);
assert.equal(getJsonPath(payload, '$.data.items[1].id'), 2);

const targets = resolveJsonTargets(payload, 'data.items[*].pay_amount');
assert.equal(targets.length, 2);
assert.equal(applyJsonPath(payload, 'data.items[*].pay_amount', value => Number((Number(value) * 1.2).toFixed(2))), 2);
assert.equal(payload.data.items[0].pay_amount, 1.97);
assert.equal(payload.data.items[1].pay_amount, 2.42);

const created = { data: {} };
assert.equal(setJsonPath(created, 'data.pay_amount', 1), true);
assert.equal(created.data.pay_amount, 1);
assert.equal(setJsonPath(created, 'data.items[0].pay_amount', 2), true);
assert.equal(created.data.items[0].pay_amount, 2);
assert.equal(setJsonPath(created, 'data.items[*].pay_amount', 3), false);

const keep = { a: { b: 5 } };
assert.equal(applyJsonPath(keep, 'a.b', () => undefined), 0);
assert.equal(keep.a.b, 5);
assert.equal(applyJsonPath(keep, 'a.b', () => null), 1);
assert.equal(keep.a.b, null);

const rootArray = [{ pay_amount: 1 }, { pay_amount: 2 }];
assert.equal(applyJsonPath(rootArray, '[*].pay_amount', value => value + 10), 2);
assert.deepEqual(rootArray.map(item => item.pay_amount), [11, 12]);

console.log('PASS: JSON path parsing, array wildcards and per-element value rules.');