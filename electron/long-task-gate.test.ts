import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLongTaskGate } from '../shared/long-task-gate';

test('short tasks are not reported', () => {
  assert.equal(createLongTaskGate().accept(199, 0), false);
});

test('at most 6 a minute, then accepted again once the window moves on', () => {
  const g = createLongTaskGate();
  for (let i = 0; i < 6; i++) assert.equal(g.accept(250, i * 1000), true);
  assert.equal(g.accept(250, 7000), false);
  assert.equal(g.accept(250, 60_000), true);
});
