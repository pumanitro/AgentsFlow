import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readConfirmed, saveConfirmed } from '../shared/confirmed-toggle';

const fail = () => Promise.reject(new Error('x'));

test('readConfirmed: missing bridge -> null', async () => { assert.equal(await readConfirmed(undefined), null); });
test('readConfirmed: rejection -> null', async () => { assert.equal(await readConfirmed(fail), null); });
test('readConfirmed: only true is true', async () => {
  assert.equal(await readConfirmed(async () => true), true);
  assert.equal(await readConfirmed(async () => 'yes' as unknown as boolean), false);
});
test('saveConfirmed: missing save keeps shown, not saved', async () => {
  assert.deepEqual(await saveConfirmed(true, false, undefined), { value: true, saved: false });
});
test('saveConfirmed: save confirms wanted', async () => {
  let reads = 0;
  assert.deepEqual(await saveConfirmed(false, true, async (on) => on, async () => { reads++; return false; }), { value: true, saved: true });
  assert.equal(reads, 0);
});
test('saveConfirmed: save returns other value -> not saved, shows returned', async () => {
  assert.deepEqual(await saveConfirmed(false, true, async () => false), { value: false, saved: false });
});
test('saveConfirmed: save rejects, read resolves -> read value', async () => {
  assert.deepEqual(await saveConfirmed(false, true, fail, async () => true), { value: true, saved: false });
});
test('saveConfirmed: save rejects, no read -> shown', async () => {
  assert.deepEqual(await saveConfirmed(true, false, fail), { value: true, saved: false });
});
test('saveConfirmed: save and read reject -> shown', async () => {
  assert.deepEqual(await saveConfirmed(false, true, fail, fail), { value: false, saved: false });
});
