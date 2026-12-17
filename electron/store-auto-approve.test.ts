import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Temp userData only: never the real Peers Flow store.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-store-auto-approve-'));
const file = path.join(dir, 'store.json');
fs.writeFileSync(file, '{}');
const electronId = require.resolve('electron');
require.cache[electronId] = {
  id: electronId, filename: electronId, loaded: true,
  exports: { app: { getPath: () => dir } }, children: [], paths: [],
} as unknown as NodeJS.Module;

type Store = typeof import('./store').store;
function restart(): Store {
  delete require.cache[require.resolve('./store')];
  return (require('./store') as typeof import('./store')).store;
}
const onDisk = () => JSON.parse(fs.readFileSync(file, 'utf8'));
let store = restart();
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

test('fresh store: auto-yes off', () => { assert.equal(store.getAutoApprove(), false); });
test('on survives a restart', () => {
  assert.equal(store.setAutoApprove(true), true);
  store.flushSync();
  assert.equal(onDisk().autoApprove, true);
  store = restart();
  assert.equal(store.getAutoApprove(), true);
});
test('off survives a restart', () => {
  assert.equal(store.setAutoApprove(false), false);
  store.flushSync();
  assert.equal(onDisk().autoApprove, false);
  store = restart();
  assert.equal(store.getAutoApprove(), false);
});
test('debounced save reaches disk without flush', async () => {
  store.setAutoApprove(true);
  const t0 = Date.now();
  while (onDisk().autoApprove !== true && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 50));
  assert.equal(onDisk().autoApprove, true);
  store = restart();
  assert.equal(store.getAutoApprove(), true);
});
test('other writes keep the setting', () => {
  store.setAutoApprove(true);
  store.setDirectories([]);
  store.flushSync();
  store = restart();
  assert.equal(store.getAutoApprove(), true);
});
test('non-boolean value on disk reads as off', () => {
  store.flushSync();
  fs.writeFileSync(file, '{"autoApprove":"yes"}');
  store = restart();
  assert.equal(store.getAutoApprove(), false);
  store.flushSync();
});

test('keep-awake: on by default, off survives a restart, non-boolean reads on', () => {
  fs.writeFileSync(file, '{}');
  store = restart();
  assert.equal(store.getKeepAwake(), true);
  assert.equal(store.setKeepAwake(false), false);
  store.flushSync();
  store = restart();
  assert.equal(store.getKeepAwake(), false);
  assert.equal(store.setKeepAwake(true), true);
  store.flushSync();
  store = restart();
  assert.equal(store.getKeepAwake(), true);
  store.flushSync();
});
