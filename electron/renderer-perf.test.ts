import test from 'node:test';
import assert from 'node:assert/strict';
import * as perf from './perf';
import {
  rendererMemStats, sanitizeChatOpenReport, sanitizeHeapSample, sanitizeStallReport,
  noteChatOpen, noteRendererHeap, noteRendererStall, rendererHeapStats, resetRendererPerfForTest,
  HEAP_SAMPLE_MAX_AGE_MS,
} from './renderer-perf';

const count = (label: string) => perf.windowSnapshot(1000).rows.find((r) => r.label === label)?.count ?? 0;

// perf.record warns on slow ops; keep test output quiet and capture console.log lines.
function capture<T>(fn: () => T): { out: T; lines: unknown[][] } {
  const lines: unknown[][] = [];
  const log = console.log; const warn = console.warn;
  console.log = (...a: unknown[]) => { lines.push(a); };
  console.warn = () => {};
  try { return { out: fn(), lines }; } finally { console.log = log; console.warn = warn; }
}

const good = { conversationId: 'c1', importMs: 10.4, attachMs: 20, replayBytes: 500, replayChunks: 2, replayMs: 30, firstDataMs: 40, totalMs: 100 };

test.describe('rendererMemStats', () => {
  test('splits page, devtools and other renderers; ignores non-Tab rows', () => {
    const m = [
      { pid: 1, type: 'Browser', memory: { workingSetSize: 999999 } },
      { pid: 2, type: 'GPU', memory: { workingSetSize: 999999 } },
      { pid: 3, type: 'Utility', memory: { workingSetSize: 999999 } },
      { pid: 10, type: 'Tab', memory: { workingSetSize: 204800 } },
      { pid: 11, type: 'Tab', memory: { workingSetSize: 102400 } },
      { pid: 12, type: 'Tab', memory: { workingSetSize: 51200 } },
      { pid: 13, type: 'Tab', memory: { workingSetSize: 51200 } },
    ];
    assert.deepEqual(rendererMemStats(m, { page: 10, devtools: 11 }), { pageRssMB: 200, devtoolsRssMB: 100, otherRendererRssMB: 100 });
    assert.deepEqual(rendererMemStats(m, { page: 99, devtools: null }), { pageRssMB: null, devtoolsRssMB: null, otherRendererRssMB: 400 });
    assert.deepEqual(rendererMemStats(m, {}), { pageRssMB: null, devtoolsRssMB: null, otherRendererRssMB: 400 });
  });
});

test.describe('sanitizers', () => {
  test('chat open: valid is rounded, extra keys dropped', () => {
    assert.deepEqual(sanitizeChatOpenReport({ ...good, evil: 1 }), { ...good, importMs: 10 });
    assert.equal(sanitizeChatOpenReport({ ...good, firstDataMs: null })?.firstDataMs, null);
  });
  test('chat open: garbage, NaN, Infinity, bad ids → null', () => {
    for (const bad of [null, undefined, 'x', 5, [good], new Date(), { ...good, conversationId: '' },
      { ...good, conversationId: 'x'.repeat(101) }, { ...good, conversationId: 3 }, { ...good, totalMs: NaN },
      { ...good, attachMs: Infinity }, { ...good, importMs: '5' }, { ...good, replayMs: undefined }]) {
      assert.equal(sanitizeChatOpenReport(bad), null);
    }
  });
  test('chat open: negatives and oversized clamp', () => {
    const r = sanitizeChatOpenReport({ ...good, importMs: -5, totalMs: 9e9, replayBytes: 1e12, replayChunks: 1e9 });
    assert.equal(r?.importMs, 0); assert.equal(r?.totalMs, 600000);
    assert.equal(r?.replayBytes, 67108864); assert.equal(r?.replayChunks, 100000);
  });
  test('heap sample', () => {
    assert.deepEqual(sanitizeHeapSample({ usedMB: 10.6, totalMB: 20, blinkMB: null, x: 1 }), { usedMB: 11, totalMB: 20, blinkMB: null });
    assert.deepEqual(sanitizeHeapSample({ usedMB: -1, totalMB: 1e9, blinkMB: 3 }), { usedMB: 0, totalMB: 65536, blinkMB: 3 });
    assert.equal(sanitizeHeapSample({ usedMB: NaN, totalMB: 1, blinkMB: null }), null);
    assert.equal(sanitizeHeapSample({ usedMB: 1, totalMB: Infinity, blinkMB: null }), null);
    assert.equal(sanitizeHeapSample('nope'), null);
  });
  test('stall report', () => {
    assert.deepEqual(sanitizeStallReport({ ms: 250.7, route: '/session/', x: 1 }), { ms: 251, route: '/session/' });
    assert.deepEqual(sanitizeStallReport({ ms: -3 }), { ms: 0, route: '?' });
    assert.equal(sanitizeStallReport({ ms: 1e9, route: 'r'.repeat(200) })?.route.length, 80);
    assert.equal(sanitizeStallReport({ ms: 1e9 })?.ms, 600000);
    assert.equal(sanitizeStallReport({ ms: NaN }), null);
    assert.equal(sanitizeStallReport(null), null);
  });
});

test.describe('noteChatOpen', () => {
  test('logs one line and records open, replay and firstData', () => {
    const before = [count('chat:open'), count('chat:replay'), count('chat:firstData')];
    const { out, lines } = capture(() => noteChatOpen(good, () => 'peerA'));
    assert.ok(out);
    assert.equal(lines.length, 1);
    assert.ok(String(lines[0][0]).includes('chat-open'));
    assert.equal((lines[0][1] as { peer?: string }).peer, 'peerA');
    assert.deepEqual([count('chat:open'), count('chat:replay'), count('chat:firstData')], before.map((n) => n + 1));
  });
  test('no replay and no first data → only chat:open; throwing peerOf still logs', () => {
    const before = [count('chat:open'), count('chat:replay'), count('chat:firstData')];
    const { lines } = capture(() => noteChatOpen({ ...good, replayBytes: 0, firstDataMs: null }, () => { throw new Error('x'); }));
    assert.equal(lines.length, 1);
    assert.equal((lines[0][1] as { peer?: string }).peer, undefined);
    assert.deepEqual([count('chat:open'), count('chat:replay'), count('chat:firstData')], [before[0] + 1, before[1], before[2]]);
  });
  test('garbage → null, no log', () => {
    const { out, lines } = capture(() => noteChatOpen({ nope: 1 }));
    assert.equal(out, null); assert.equal(lines.length, 0);
  });
});

test.describe('heap and stall', () => {
  test('heap stats null → value → null past max age', () => {
    resetRendererPerfForTest();
    assert.deepEqual(rendererHeapStats(1000), { pageHeapMB: null, pageBlinkMB: null });
    noteRendererHeap({ usedMB: 50, totalMB: 80, blinkMB: 12 }, 1000);
    assert.deepEqual(rendererHeapStats(2000), { pageHeapMB: 50, pageBlinkMB: 12 });
    assert.deepEqual(rendererHeapStats(1000 + HEAP_SAMPLE_MAX_AGE_MS + 1), { pageHeapMB: null, pageBlinkMB: null });
    resetRendererPerfForTest();
  });
  test('stall records renderer:longtask', () => {
    const before = count('renderer:longtask');
    const { out } = capture(() => noteRendererStall({ ms: 300, route: '/session/' }));
    assert.deepEqual(out, { ms: 300, route: '/session/' });
    assert.equal(count('renderer:longtask'), before + 1);
    assert.equal(noteRendererStall('junk'), null);
  });
});
