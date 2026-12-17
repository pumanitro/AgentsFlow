import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { setKeepAwake, isKeepingAwake, _setSpawnerForTest, caffeinateArgs, CAFFEINATE } from './keep-awake';

const spawned: { cmd: string; args: string[]; killed: boolean; ee: EventEmitter }[] = [];
_setSpawnerForTest((cmd, args) => {
  const ee = new EventEmitter();
  const rec = { cmd, args, killed: false, ee };
  spawned.push(rec);
  return Object.assign(ee, { kill: () => { rec.killed = true; return true; } }) as unknown as ChildProcess;
});

test('caffeinate args tie it to our pid', () => {
  assert.deepEqual(caffeinateArgs(42), ['-dimsu', '-w', '42']);
});
test('on spawns once, off kills only our child, on again respawns', () => {
  setKeepAwake(true); setKeepAwake(true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, CAFFEINATE);
  assert.equal(isKeepingAwake(), true);
  setKeepAwake(false);
  assert.equal(spawned[0].killed, true);
  assert.equal(isKeepingAwake(), false);
  setKeepAwake(false);
  setKeepAwake(true);
  assert.equal(spawned.length, 2);
  setKeepAwake(false);
});
test('child that exits on its own is forgotten, so on respawns', () => {
  setKeepAwake(true);
  spawned[spawned.length - 1].ee.emit('exit', 0);
  assert.equal(isKeepingAwake(), false);
  setKeepAwake(true);
  assert.equal(isKeepingAwake(), true);
  setKeepAwake(false);
});
