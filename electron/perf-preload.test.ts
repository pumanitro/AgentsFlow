import test from 'node:test';
import assert from 'node:assert/strict';
import { PERF_IPC } from '../shared/chat-open';
import { sampleHeap, makeRendererPerfApi, type RendererProcessLike } from './perf-preload';

const proc: RendererProcessLike = {
  getHeapStatistics: () => ({ usedHeapSize: 51200, totalHeapSize: 102400 }),
  getBlinkMemoryInfo: () => ({ allocated: 10240, total: 20480 }),
};

function recorder() {
  const sent: { channel: string; args: unknown[] }[] = [];
  return { sent, ipc: { send: (channel: string, ...args: unknown[]) => { sent.push({ channel, args }); } } };
}

test.describe('sampleHeap', () => {
  test('converts KB to MB', () => {
    assert.deepEqual(sampleHeap(proc), { usedMB: 50, totalMB: 100, blinkMB: 10 });
  });
  test('blink missing → null blinkMB; heap missing or throwing → null', () => {
    assert.equal(sampleHeap({ getHeapStatistics: proc.getHeapStatistics })?.blinkMB, null);
    assert.equal(sampleHeap({}), null);
    assert.equal(sampleHeap({ getHeapStatistics: () => { throw new Error('x'); } }), null);
  });
});

test.describe('makeRendererPerfApi', () => {
  test('uses the three channel names', () => {
    const { sent, ipc } = recorder();
    const api = makeRendererPerfApi(ipc, proc);
    const report = { conversationId: 'c', importMs: 1, attachMs: 1, replayBytes: 0, replayChunks: 0, replayMs: 0, firstDataMs: null, totalMs: 2 };
    api.reportChatOpen(report);
    api.reportRendererStall({ ms: 300, route: '/' });
    const stop = api.startHeapPings(60_000);
    stop();
    assert.deepEqual(sent.map((s) => s.channel), [PERF_IPC.chatOpen, PERF_IPC.rendererStall, PERF_IPC.rendererHeap]);
    assert.deepEqual(sent[0].args, [report]);
  });
  test('a throwing ipc.send is swallowed', () => {
    const api = makeRendererPerfApi({ send: () => { throw new Error('boom'); } }, proc);
    api.reportChatOpen({ conversationId: 'c', importMs: 0, attachMs: 0, replayBytes: 0, replayChunks: 0, replayMs: 0, firstDataMs: null, totalMs: 0 });
    api.reportRendererStall({ ms: 1, route: '/' });
    const stop = api.startHeapPings(5);
    stop();
  });
  test('startHeapPings sends now, again soon, and stops', async () => {
    const { sent, ipc } = recorder();
    const stop = makeRendererPerfApi(ipc, proc).startHeapPings(5);
    try {
      assert.equal(sent.length, 1);
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(sent.length >= 2);
    } finally { stop(); }
    const n = sent.length;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sent.length, n);
  });
  test('null sample is skipped', () => {
    const { sent, ipc } = recorder();
    makeRendererPerfApi(ipc, {}).startHeapPings(60_000)();
    assert.equal(sent.length, 0);
  });
});
