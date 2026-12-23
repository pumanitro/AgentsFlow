// Forced end: unpairing, pausing or losing the right to talk cuts a session at once.
import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { FrontendError } from '../contracts';
import type { FeedItem } from '../../../../shared/mobile';
import { HttpError } from '../../server';
import { advance, deferred, rig, settle } from './fakes';

afterEach(() => mock.timers.reset());

const http = (status: number, error?: string) => (e: unknown): boolean =>
  e instanceof HttpError && e.status === status && (error === undefined || e.message === error);

test("1: closeDevice ends only that device's session, and the closed event is out before anything is awaited", async () => {
  const r = rig();
  const mine = await r.start('phone');
  const other = await r.start('tablet');
  mine.call.emit({ type: 'usage', seconds: 12 });
  const n = r.manager.closeDevice('phone', 'revoked');
  assert.deepEqual(r.sent.at(-1), { deviceId: 'phone', sessionId: mine.id, ev: { kind: 'closed', reason: 'revoked', usageSec: 12, costUsd: 0.01 } });
  assert.equal(mine.call.closes(), 1);
  assert.equal(await n, 1);
  assert.equal(r.manager.status('phone', mine.id), null);
  assert.equal(r.manager.status('tablet', other.id)?.state, 'ready');
  assert.equal(other.call.closes(), 0);
});

test('2: closeAll ends every session and the manager stays usable', async () => {
  const r = rig();
  const a = await r.start('phone');
  const b = await r.start('tablet');
  assert.equal(await r.manager.closeAll('paused'), 2);
  assert.deepEqual([a, b].map((s) => r.of(s.id, 'closed').map((e) => e.reason)), [['paused'], ['paused']]);
  const again = await r.start('phone');
  assert.equal(r.manager.status('phone', again.id)?.state, 'ready');
});

test('3 + 4: a running turn is silenced and cancelled, its <task> dropped, its brain kept because it settled in time', async () => {
  const r = rig();
  const s = await r.start();
  s.call.delegate('d1');
  await advance(300);
  const [turn] = s.brain.turns;
  turn.say('Zaczynam.<task:A:a>');
  const before = s.call.commands.length;
  void r.manager.closeDevice('phone', 'revoked');
  assert.equal(turn.cancelled, 1);
  turn.tool('Bash: ls');
  turn.say('Dalej.<task:T:b>');
  turn.finish('Koniec.');
  await advance(5_000);
  assert.deepEqual(s.call.commands.slice(before), ['close']);
  assert.equal(r.spawned.length, 0);
  assert.equal(s.brain.stops, 0);
});

test('3: a cancelled turn still running after 2 s gets its brain stopped', async () => {
  const r = rig();
  r.knobs.onBrain = (b) => { b.stubborn = true; };
  const s = await r.start();
  s.call.delegate('d1');
  await advance(300);
  void r.manager.closeDevice('phone', 'revoked');
  await advance(1_950);
  s.brain.turns[0].say('Wciąż mówię.');
  assert.equal(s.brain.stops, 0);
  await advance(100);
  assert.equal(s.brain.stops, 1);
  assert.deepEqual(s.call.commands, ['close']);
});

for (const [name, cut, reason] of [
  ['closeDevice', (m: ReturnType<typeof rig>['manager']) => m.closeDevice('phone', 'revoked'), 'revoked'],
  ['closeAll', (m: ReturnType<typeof rig>['manager']) => m.closeAll('paused'), 'paused'],
] as const) {
  test(`5: ${name} while create is in flight: no SDP, no brain, and the new paid session is closed`, async () => {
    const r = rig();
    const gate = deferred<void>();
    r.knobs.createGate = gate.promise;
    const creating = r.manager.create('phone', r.request);
    const rejected = assert.rejects(creating, http(503, `live:closed:${reason}`));
    await settle();
    void cut(r.manager);
    gate.resolve();
    await rejected;
    await settle();
    assert.equal(r.calls[0].attaches.length, 1);
    assert.deepEqual(r.calls[0].commands, ['close']);
    assert.equal(r.brains.length, 0);
    assert.equal(r.sent.length, 0);
    assert.equal(r.usageFile().usd, 0.05);
    r.knobs.createGate = null;
    assert.ok((await r.start()).id);
  });
}

test('5: a cut for another device leaves a create in flight alone', async () => {
  const r = rig();
  const gate = deferred<void>();
  r.knobs.createGate = gate.promise;
  const creating = r.manager.create('phone', r.request);
  await r.manager.closeDevice('tablet', 'revoked');
  gate.resolve();
  assert.equal((await creating).sdp, 'answer-live_1');
});

test('6: not attached yet: the close goes out the moment attach resolves; the call itself waits at most 3 s', async () => {
  const r = rig();
  const gate = deferred<void>();
  r.knobs.onAttach = () => gate.promise;
  const s = await r.start();
  let ended: number | null = null;
  void r.manager.closeDevice('phone', 'revoked').then((n) => { ended = n; });
  await advance(2_900);
  assert.equal(ended, null);
  await advance(150);
  assert.equal(ended, 1);
  assert.deepEqual(s.call.commands, []);
  gate.resolve();
  await settle();
  assert.deepEqual(s.call.commands, ['close']);
  assert.equal(s.call.attaches.length, 1);
  assert.equal(r.usageFile().usd, 0.05);
});

test('6: attach keeps failing: tried every 5 s, given up at the session limit', async () => {
  const r = rig({ maxSessionSec: 60 });
  const gate = deferred<void>();
  r.knobs.onAttach = () => gate.promise;
  const s = await r.start();
  void r.manager.closeDevice('phone', 'revoked');
  r.knobs.onAttach = () => { throw new FrontendError(503, 'busy', 'x'); };
  gate.reject(new FrontendError(503, 'busy', 'x'));
  await advance(120_000, 500);
  const gaps = s.call.attaches.slice(1).map((t, i) => t - s.call.attaches[i]);
  assert.equal(s.call.attaches.length, 12);
  assert.ok(gaps.every((g) => g === 5_000), gaps.join());
  assert.deepEqual(r.logs.filter((l) => l.data?.error === 'gave up').map((l) => [l.msg, l.data?.ok]), [['live.close', false]]);
  assert.equal(r.usageFile().usd, 0.05, 'an unconfirmed session is counted for its whole allowed time');
});

test('6: attach recovers after two failures and the session is closed', async () => {
  const r = rig();
  const gate = deferred<void>();
  r.knobs.onAttach = () => gate.promise;
  const s = await r.start();
  void r.manager.closeDevice('phone', 'revoked');
  let left = 1;
  r.knobs.onAttach = () => { if (left-- > 0) throw new FrontendError(503, 'busy', 'x'); };
  gate.reject(new FrontendError(503, 'busy', 'x'));
  await advance(60_000, 500);
  assert.equal(s.call.attaches.length, 3);
  assert.equal(s.call.closes(), 1);
});

test('7: words and delegations after the cut reach neither the brain nor the phone', async () => {
  const r = rig();
  const s = await r.start();
  const gate = deferred<void>();
  s.call.closeGate = gate.promise;
  s.call.user('a');
  s.call.user('b');                    // waiting in the caption throttle
  s.call.delegate('d1');               // still settling
  void r.manager.closeDevice('phone', 'scope');
  const sent = r.sent.length;
  s.call.user('c');
  s.call.lisa('d');
  s.call.delegate('d2');
  await advance(5_000);
  assert.equal(s.brain.turns.length, 0);
  assert.equal(r.sent.length, sent);
  gate.resolve();
  await settle();
  assert.equal(r.sent.length, sent);
});

test('8: typed, status and close for an ended session answer 404', async () => {
  const r = rig();
  const s = await r.start();
  void r.manager.closeDevice('phone', 'revoked');
  assert.equal(r.manager.status('phone', s.id), null);
  await assert.rejects(r.manager.typed('phone', s.id, 'x'), http(404));
  await assert.rejects(r.manager.close('phone', s.id, 'user'), http(404));
});

test('9: the outcome of a task started before the cut is not spoken into the ended session', async () => {
  const r = rig();
  const s = await r.start();
  s.call.delegate('d1');
  await advance(300);
  s.brain.turns[0].finish('Ok.<task:T:b>');
  await settle();
  void r.manager.closeDevice('phone', 'revoked');
  r.manager.onOutcome({ seq: 1, kind: 'outcome', conversationId: 'conv-1', title: 'T', peerName: 'LISA', at: '', spoken: 'Done.', messageId: 'm' } as FeedItem);
  await advance(1_000);
  assert.equal(s.call.commands.at(-1), 'close');
});

test('10: the final usage of a forced close lands in the daily file', async () => {
  const r = rig();
  const s = await r.start();
  s.call.closeResult = { usageSeconds: 600, reason: 'close_requested' };
  await r.manager.closeDevice('phone', 'revoked');
  assert.equal(r.usageFile().usd, 0.5);
  assert.deepEqual(r.logs.filter((l) => l.msg === 'live.close').map((l) => [l.data?.ok, l.data?.usageSec]), [[true, 600]]);
});

test('11: a second closeDevice resolves 0 and sends nothing', async () => {
  const r = rig();
  const s = await r.start();
  const first = r.manager.closeDevice('phone', 'revoked');
  assert.equal(await r.manager.closeDevice('phone', 'revoked'), 0);
  assert.equal(await first, 1);
  assert.equal(await r.manager.closeAll('revoked'), 0);
  assert.equal(r.of(s.id, 'closed').length, 1);
  assert.equal(s.call.closes(), 1);
});

test('a forced end during an ordinary close: one closed event, at once, with the forced reason', async () => {
  const r = rig();
  const s = await r.start();
  const gate = deferred<void>();
  s.call.closeGate = gate.promise;
  const closing = r.manager.close('phone', s.id, 'user');
  const forced = r.manager.closeDevice('phone', 'revoked');
  assert.deepEqual(r.of(s.id, 'closed').map((e) => e.reason), ['revoked']);
  gate.resolve();
  assert.equal((await closing).usageSec, 60);
  assert.equal(await forced, 1);
  assert.equal(r.of(s.id, 'closed').length, 1);
  assert.equal(s.call.closes(), 1);
});

test('a failing events channel does not stop a forced end', async () => {
  const r = rig();
  const s = await r.start();
  r.deps.send = () => { throw new Error('hub gone'); };
  assert.equal(await r.manager.closeDevice('phone', 'revoked'), 1);
  assert.equal(s.call.closes(), 1);
});
