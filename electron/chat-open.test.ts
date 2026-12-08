import test from 'node:test';
import assert from 'node:assert/strict';
import { chatOpenReport } from '../shared/chat-open';

test.describe('chatOpenReport', () => {
  test('with replay', () => {
    const r = chatOpenReport('c', { start: 0, imported: 10, attachStart: 10, attachEnd: 30, replayStart: 31, replayEnd: 80, firstData: 130 }, 500, 3);
    assert.deepEqual(r, { conversationId: 'c', importMs: 10, attachMs: 20, replayBytes: 500, replayChunks: 3, replayMs: 49, firstDataMs: 100, totalMs: 80 });
  });
  test('without replay: replayMs 0, totalMs ends at attachEnd', () => {
    const r = chatOpenReport('c', { start: 0, imported: 5, attachStart: 5, attachEnd: 25, replayStart: null, replayEnd: null, firstData: 40 }, 0, 0);
    assert.equal(r.replayMs, 0); assert.equal(r.totalMs, 25);
  });
  test('firstData null', () => {
    const r = chatOpenReport('c', { start: 0, imported: 1, attachStart: 1, attachEnd: 2, replayStart: null, replayEnd: null, firstData: null }, 0, 0);
    assert.equal(r.firstDataMs, null);
  });
  test('backwards clock never goes negative', () => {
    const r = chatOpenReport('c', { start: 100, imported: 50, attachStart: 50, attachEnd: 10, replayStart: 9, replayEnd: 1, firstData: 0 }, 1, 1);
    for (const v of [r.importMs, r.attachMs, r.replayMs, r.firstDataMs, r.totalMs]) assert.ok((v as number) >= 0);
  });
});
