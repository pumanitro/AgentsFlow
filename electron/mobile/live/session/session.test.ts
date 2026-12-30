import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { FrontendError } from '../contracts';
import type { FeedItem } from '../../../../shared/mobile';
import { HttpError } from '../../server';
import { advance, deferred, rig, settle, START } from './fakes';

afterEach(() => mock.timers.reset());

const refused = (status: number, error: string | RegExp) => (e: unknown): boolean => {
  assert.ok(e instanceof HttpError, String(e));
  assert.equal(e.status, status);
  if (typeof error === 'string') assert.equal(e.message, error); else assert.match(e.message, error);
  return true;
};
const outcome = (conversationId: string, more: Partial<FeedItem> = {}): FeedItem =>
  ({ seq: 1, kind: 'outcome', conversationId, title: 't', peerName: 'LISA', at: '', spoken: 'Report is ready.', messageId: 'm', ...more });

// ---- create ----

test('create answers with the SDP at once, then attaches and warms the brain without being waited for', async () => {
  const r = rig();
  r.knobs.onAttach = () => new Promise(() => {});
  const res = await r.manager.create('phone', { ...r.request, language: 'en' });
  await settle();
  assert.deepEqual(res, { id: res.id, sdp: 'answer-live_1', provider: 'openai-gpt-live', dataChannelLabel: 'oai-events' });
  assert.equal(r.configs[0].instructions, 'lang:en');
  assert.equal(r.brains[0].warmed, 1);
  assert.equal(r.brains[0].opts.cwd, '/peers/lisa');
  assert.equal(r.calls[0].attaches.length, 1);
  assert.equal(r.manager.status('phone', res.id)?.state, 'connecting');
});

test('create refuses: empty sdp, no key, switched off, no budget, unknown peer', async () => {
  const r = rig();
  await assert.rejects(r.manager.create('phone', { ...r.request, sdp: ' ' }), refused(400, /sdp/));
  await assert.rejects(r.manager.create('phone', { ...r.request, peerId: 'nobody' }), refused(404, /peer/));
  r.knobs.hasKey = false;
  await assert.rejects(r.manager.create('phone', r.request), refused(503, 'live:no_key'));
  assert.deepEqual([r.manager.config().available, r.manager.config().reason], [false, 'no_key']);

  const off = rig({ enabled: false });
  await assert.rejects(off.manager.create('phone', off.request), refused(503, 'live:disabled'));
  assert.equal(off.manager.config().reason, 'disabled');

  const broke = rig({ dailyBudgetUsd: 0 });
  await assert.rejects(broke.manager.create('phone', broke.request), refused(503, 'live:budget'));
  assert.equal(broke.manager.config().reason, 'budget');
  assert.equal(r.calls.length + off.calls.length + broke.calls.length, 0, 'the provider was never asked');
});

test('provider failures become live codes', async () => {
  const r = rig();
  for (const [error, code] of [
    [new FrontendError(429, 'no_credits', 'x'), 'live:no_credits'], [new FrontendError(400, 'credit_balance_exhausted', 'x'), 'live:no_credits'],
    [new FrontendError(0, 'no_key', 'x'), 'live:no_key'], [new FrontendError(500, 'server error', 'x'), 'live:provider:500:server_error'],
    [new Error('secret detail'), 'live:provider:0:unknown'],
  ] as const) {
    r.knobs.createError = error;
    await assert.rejects(r.manager.create('phone', r.request), refused(503, code));
  }
});

test('config describes the live setup', () => {
  assert.deepEqual(rig().manager.config(), {
    available: true, provider: 'openai-gpt-live', model: 'gpt-live-1.2', voice: 'marin', brainModel: 'sonnet', transport: 'webrtc',
    dataChannelLabel: 'oai-events', maxSessionSec: 1800, silenceCloseSec: 120,
  });
});

test("a new session closes the device's earlier one, and only that device's", async () => {
  const r = rig();
  const other = await r.start('tablet');
  const first = await r.start('phone');
  const second = await r.start('phone');
  assert.equal(first.call.closes(), 1);
  assert.equal(r.of(first.id, 'closed')[0].reason, 'replaced');
  assert.equal(r.manager.status('phone', first.id), null);
  assert.equal(r.manager.status('phone', second.id)?.state, 'ready');
  assert.equal(r.manager.status('tablet', other.id)?.state, 'ready');
  assert.equal(r.brains.length, 1, 'one brain process per voice peer');
});

test('of two creates in flight for one device only the newest gets an answer', async () => {
  const r = rig();
  const gate = deferred<void>();
  r.knobs.createGate = gate.promise;
  const older = r.manager.create('phone', r.request);
  const rejected = assert.rejects(older, refused(503, 'live:closed:replaced'));
  const newer = r.manager.create('phone', r.request);
  gate.resolve();
  await rejected;
  await newer;
  await settle();
  assert.equal(r.calls[0].closes(), 1);
  assert.equal(r.calls[1].closes(), 0);
});

test("two devices do not see each other's sessions", async () => {
  const r = rig();
  const a = await r.start('phone');
  assert.equal(r.manager.status('tablet', a.id), null);
  await assert.rejects(r.manager.typed('tablet', a.id, 'hi'), refused(404, /no such/));
  await assert.rejects(r.manager.close('tablet', a.id, 'user'), refused(404, /no such/));
  assert.ok(r.sent.every((s) => s.deviceId === 'phone'));
  assert.equal(r.manager.status('phone', a.id)?.state, 'ready');
});

// ---- captions ----

test('captions: at most ten a second per speaker, nothing lost, times kept', async () => {
  const r = rig();
  const s = await r.start();
  for (let i = 0; i < 50; i++) {
    s.call.user(`u${i} `, i * 20);
    if (i % 2) s.call.lisa(`a${i} `, i * 20);
    await advance(20, 20);
  }
  await advance(200);
  const caps = r.of(s.id, 'caption');
  const user = caps.filter((c) => c.speaker === 'user');
  assert.ok(user.length <= 11 && user.length >= 8, `${user.length} user captions in one second`);
  assert.equal(user.map((c) => c.delta).join(''), Array.from({ length: 50 }, (_, i) => `u${i} `).join(''));
  assert.equal(user[0].startMs, 0);
  assert.equal(user.at(-1)!.endMs, 49 * 20 + 100);
  assert.ok(caps.filter((c) => c.speaker === 'assistant').length <= 11);
});

// ---- a delegation ----

test('delegation: waits for the words to settle, asks with the slice, speaks the chunks in order', async () => {
  const r = rig();
  const s = await r.start();
  s.call.lisa('Cześć, słucham.');
  s.call.user('jaka jest');
  s.call.delegate('d1');
  assert.equal(r.manager.status('phone', s.id)?.state, 'working');
  await advance(200);
  s.call.user(' pogoda');
  await advance(250);
  assert.equal(s.brain.turns.length, 0, 'the last words came 250 ms ago');
  await advance(50);
  assert.equal(s.brain.turns.length, 1);
  assert.equal(s.brain.turns[0].text, [
    '[voice turn 1]', 'User said (speech-to-text, may contain errors): "jaka jest pogoda"', 'Assistant already said aloud: "Cześć, słucham."',
  ].join('\n'));
  assert.equal(r.manager.status('phone', s.id)?.brainBusy, true);

  await advance(700);
  s.brain.turns[0].say('Jest słonecznie.');
  s.brain.turns[0].say('Dwa stopnie');
  await advance(100);
  s.brain.turns[0].finish();
  assert.deepEqual(s.call.commands, ['say:d1:Jest słonecznie.', 'say:d1:Dwa stopnie']);
  assert.deepEqual(r.of(s.id, 'brain').map((e) => [e.phase, e.delegationId, e.elapsedMs, e.text]), [
    ['started', 'd1', 0, undefined], ['answer', 'd1', 1200, 'Jest słonecznie.'], ['answer', 'd1', 1300, 'Dwa stopnie'], ['done', 'd1', 1300, undefined],
  ]);
  assert.equal(r.manager.status('phone', s.id)?.state, 'ready');
  assert.equal(r.manager.status('phone', s.id)?.brainBusy, false);

  // The next slice starts where this one ended.
  s.call.user('a jutro');
  s.call.delegate('d2');
  await advance(300);
  assert.equal(s.brain.turns[1].text, '[voice turn 2]\nUser said (speech-to-text, may contain errors): "a jutro"');
});

test('Claude is not asked while the user is still talking, but after 15 s in any case', async () => {
  const r = rig();
  const s = await r.start();
  s.call.delegate('d1');
  for (let i = 0; i < 74; i++) { s.call.user('x '); await advance(200); }
  assert.equal(s.brain.turns.length, 0);
  for (let i = 0; i < 3; i++) { s.call.user('x '); await advance(200); }
  assert.equal(s.brain.turns.length, 1);
});

test('no transcript at all: the brain is told, not sent an empty riddle', async () => {
  const r = rig();
  const s = await r.start();
  s.call.delegate('d1');
  await advance(300);
  assert.match(s.brain.turns[0].text, /No transcript arrived/);
});

test('tool events become a note at most once per 4 s, without the command or path', async () => {
  const r = rig();
  const s = await r.start();
  s.call.delegate('d1');
  await advance(300);
  const [t] = s.brain.turns;
  t.tool('Bash: git status');
  await advance(3_900);
  t.tool('Bash: ls');
  await advance(100);
  t.tool('Read: notes');
  assert.deepEqual(s.call.commands, ['note:d1:Working: running a check on the Mac', 'note:d1:Working: running a check on the Mac']);
  assert.equal(r.of(s.id, 'brain').filter((e) => e.phase === 'progress').length, 2);
});

test('a half-said line is spoken before the tool runs, not after it', async () => {
  const r = rig();
  const s = await r.start();
  s.call.delegate('d1');
  await advance(300);
  const [t] = s.brain.turns;
  t.say('Let me check');
  assert.deepEqual(s.call.commands, []);
  t.tool('Bash: ls');
  assert.deepEqual(s.call.commands, ['say:d1:Let me check', 'note:d1:Working: running a check on the Mac']);
});

test('failure: one spoken sentence with the reason, then the session goes on', async () => {
  const r = rig();
  const s = await r.start();
  s.call.delegate('d1');
  await advance(300);
  s.brain.turns[0].fail('Claude reached its usage limit.');
  assert.deepEqual(s.call.commands, ['say:d1:That did not work: Claude reached its usage limit.']);
  assert.equal(r.of(s.id, 'brain').at(-1)!.phase, 'failed');
  assert.equal(r.manager.status('phone', s.id)?.state, 'ready');
  await advance(2_000);
  assert.equal(s.call.said().length, 1);
});

test('a turn that ends without an answer, or without any event, is not left in silence', async () => {
  const r = rig();
  const s = await r.start();
  s.call.delegate('d1');
  await advance(300);
  s.brain.turns[0].finish('');
  assert.match(s.call.said()[0], /no answer came back/);
  s.call.delegate('d2');
  await advance(300);
  s.brain.turns[1].settleSilently('Only in the promise.', false);
  await advance(1_000);
  assert.equal(s.call.said()[1], 'say:d2:Only in the promise.');
});

test('a brain that did not warm up does not end the session', async () => {
  const r = rig();
  r.knobs.onBrain = (b) => { b.warmError = new Error('no login'); };
  const s = await r.start();
  assert.equal(r.manager.status('phone', s.id)?.state, 'ready');
  assert.ok(r.logs.some((l) => l.msg === 'live.warm' && l.data?.ok === false));
});

test('"stop" interrupts: old turn silenced and cancelled, its hand-over dropped, new one asked', async () => {
  const r = rig();
  const s = await r.start();
  s.call.user('policz pliki');
  s.call.delegate('d1');
  await advance(300);
  const [old] = s.brain.turns;
  await advance(1_000);
  old.say('Zaczynam.');
  s.call.user('stop, ile jest zdjęć');
  s.call.delegate('d2');
  await advance(300);
  assert.equal(old.cancelled, 1);
  old.say('Spóźnione zdanie.<task:x:y>');
  old.finish();
  await advance(300);
  assert.equal(s.brain.turns.length, 2);
  assert.match(s.brain.turns[1].text, /^\[voice turn 2\]\nThe user interrupted your previous answer; it was cut off\.\nUser said .*"stop, ile jest zdjęć"$/);
  s.brain.turns[1].say('Sto.');
  s.brain.turns[1].finish();
  await advance(1_000);
  assert.deepEqual(s.call.said(), ['say:d1:Zaczynam.', 'say:d2:Sto.']);
  assert.equal(r.spawned.length, 0);
  assert.equal(s.brain.stops, 0);
  assert.deepEqual(r.turnLog().map((l) => l.outcome), ['interrupted', 'done']);
});

test('a delegation that arrives while the first is still settling: one request with all the words', async () => {
  const r = rig();
  const s = await r.start();
  s.call.user('jeden ');
  s.call.delegate('d1');
  await advance(100);
  s.call.user('dwa');
  s.call.delegate('d2');
  await advance(600);
  assert.equal(s.brain.turns.length, 1);
  assert.equal(s.brain.turns[0].text, '[voice turn 1]\nUser said (speech-to-text, may contain errors): "jeden dwa"');
});

test('an interrupted turn that will not stop: after 2 s its process is stopped and a new one continues the same Claude session', async () => {
  const r = rig();
  r.knobs.onBrain = (b) => { b.stubborn = r.brains.length === 0; };
  const s = await r.start();
  s.call.delegate('d1');
  await advance(300);
  s.call.user('inaczej');
  s.call.delegate('d2');
  await advance(2_200);
  assert.deepEqual([s.brain.turns.length, s.brain.stops, r.brains.length], [1, 0, 1]);
  await advance(150);
  assert.equal(s.brain.stops, 1);
  assert.equal(r.brains[1].opts.resumeSessionId, 'claude-1');
  assert.match(r.brains[1].turns[0].text, /inaczej/);
});

test('while the socket is down nothing is sent; afterwards everything goes out in order', async () => {
  const r = rig();
  const s = await r.start();
  s.call.delegate('d1');
  await advance(300);
  s.call.attached = false;
  s.brain.turns[0].say('Raz.');
  s.brain.turns[0].say('Dwa.');
  s.brain.turns[0].finish();
  await advance(1_000);
  assert.deepEqual(s.call.commands, []);
  s.call.attached = true;
  await advance(300);
  assert.deepEqual(s.call.commands, ['say:d1:Raz.', 'say:d1:Dwa.']);
});

// ---- the user talks on while Claude is busy ----

/** A session whose first request is being worked on: Claude has said a word and runs a tool. */
async function busy() {
  const r = rig();
  const s = await r.start();
  s.call.user('sprawdź listę');
  s.call.delegate('d1');
  await advance(300);
  s.brain.turns[0].say('Już szukam.');
  s.brain.turns[0].tool('Bash: grep');
  return { r, s, first: s.brain.turns[0] };
}

test('talking on does not stop a running lookup: it is finished and spoken, then the new words are asked', async () => {
  const { r, s, first } = await busy();
  s.call.user('a ja będę dyktował, mam kartę');
  s.call.delegate('d2');
  await advance(5_000);
  assert.equal(first.cancelled, 0);
  assert.equal(s.brain.turns.length, 1, 'one request at a time');
  assert.match(s.call.notes().at(-1)!, /^note:d2:.*answer comes first/);
  s.call.user(' i kabel');                                  // still dictating: goes into the waiting request
  first.say('Brakuje worka.');
  first.finish();
  await advance(50);
  assert.equal(s.brain.turns[1].text, '[voice turn 2]\nUser said (speech-to-text, may contain errors): "a ja będę dyktował, mam kartę i kabel"');
  s.brain.turns[1].say('Zapisane.');
  s.brain.turns[1].finish();
  await advance(1_200);
  assert.deepEqual(s.call.said(), ['say:d1:Już szukam.', 'say:d1:Brakuje worka.', 'say:d2:Zapisane.']);
  assert.deepEqual(r.turnLog().map((l) => l.outcome), ['done', 'done']);
  assert.equal(r.manager.status('phone', s.id)?.state, 'ready');
});

test('several remarks while Claude is busy become one request', async () => {
  const { s, first } = await busy();
  for (const [i, text] of ['mam kartę ', 'mam kabel ', 'mam wiatraki'].entries()) { s.call.user(text); s.call.delegate(`x${i}`); await advance(1_000); }
  first.finish('');
  await advance(50);
  assert.equal(s.brain.turns.length, 2);
  assert.match(s.brain.turns[1].text, /"mam kartę mam kabel mam wiatraki"$/);
});

test('the running request ends just after the next one was heard: no waiting', async () => {
  const { s, first } = await busy();
  s.call.user('i jeszcze kabel');
  s.call.delegate('d2');
  await advance(350);
  first.finish('');
  await advance(50);
  assert.equal(s.brain.turns.length, 2);
});

test('"aha, dobra" while Claude is busy is not a request', async () => {
  const { r, s, first } = await busy();
  s.call.user('Aha, dobra.');
  s.call.delegate('d2');
  await advance(1_000);
  assert.equal(first.cancelled, 0);
  first.say('Brakuje worka.');
  first.finish();
  await advance(1_000);
  assert.equal(s.brain.turns.length, 1);
  assert.equal(r.manager.status('phone', s.id)?.state, 'ready');
});

test('"tak" after a question is an answer, also while Claude is still busy', async () => {
  const { s, first } = await busy();
  first.say('Mam zacząć od karty?');
  s.call.user('Tak.');
  s.call.delegate('d2');
  await advance(1_000);
  first.finish('');
  await advance(50);
  assert.match(s.brain.turns[1]?.text ?? '', /"Tak\."/);
});

test('talking on before Claude has begun: one request with all the words, none lost', async () => {
  const r = rig();
  const s = await r.start();
  s.call.user('sprawdź serwer ');
  s.call.delegate('d1');
  await advance(300);
  s.call.user('i szafę');
  s.call.delegate('d2');
  await advance(300);
  assert.equal(s.brain.turns[0].cancelled, 1);
  assert.equal(s.brain.turns[1].text, '[voice turn 2]\nUser said (speech-to-text, may contain errors): "sprawdź serwer i szafę"');
});

test('a request that hangs does not block the next one for ever', async () => {
  const { s, first } = await busy();
  s.call.user('co z tym');
  s.call.delegate('d2');
  await advance(31_000, 500);
  assert.equal(first.cancelled, 1);
  assert.equal(s.brain.turns.length, 2);
});

test('hanging up with one request running and one waiting ends both', async () => {
  const { r, s, first } = await busy();
  s.call.user('i kabel');
  s.call.delegate('d2');
  await advance(1_000);
  await r.manager.close('phone', s.id, 'user');
  assert.equal(first.cancelled, 1);
  await advance(40_000, 1_000);
  assert.equal(s.brain.turns.length, 1);
});

// ---- the next session goes on where this one stopped ----

const again = async (r: ReturnType<typeof rig>, source: string) => {
  const { id } = await r.manager.create('phone', { ...r.request, source });
  await settle();
  return { id, call: r.calls.at(-1)!, brain: r.brains.at(-1)! };
};

test('after a dropped link the new session knows what was said, asked and started', async () => {
  const { r, s } = await busy();
  s.call.user(' mam wiatraki');
  s.call.emit({ type: 'closed', reason: 'connection_lost', usageSeconds: 30 });
  await settle();
  const n = await again(r, 'reconnect');
  assert.deepEqual(r.asked.at(-1), { reconnect: true, history: [{ role: 'user', text: 'sprawdź listę mam wiatraki' }] });
  n.call.user(' i kabel', 1_000);
  n.call.delegate('n1');
  await advance(300);
  const [first, link, said] = n.brain.turns.at(-1)!.text.split('\n');
  assert.equal(first, '[voice turn 2]');
  assert.match(link, /link had dropped/);
  assert.match(said, /sprawdź listę.*mam wiatraki.*i kabel/, 'the unanswered request, the words after it and the new ones');
});

test('a new call within half an hour remembers too, but is greeted; later, or on another phone, it starts empty', async () => {
  const r = rig();
  const s = await r.start();
  s.call.user('mam kartę');
  await r.manager.close('phone', s.id, 'user');
  await again(r, 'wake');
  assert.deepEqual(r.asked.at(-1), { reconnect: false, history: [{ role: 'user', text: 'mam kartę' }] });
  await r.start('tablet');
  assert.deepEqual(r.asked.at(-1), { reconnect: false, history: undefined });
  await r.manager.closeAll('paused');
  await advance(31 * 60_000, 60_000);
  await again(r, 'reconnect');
  assert.deepEqual(r.asked.at(-1), { reconnect: false, history: undefined });
});

test('a job from the earlier session is still known, but does not keep the new one open', async () => {
  const r = rig({ silenceCloseSec: 10 });
  const s = await r.start();
  s.call.delegate('d1');
  await advance(300);
  s.brain.turns[0].finish('Ok.<task:Raport:b>');
  await settle();
  await r.manager.close('phone', s.id, 'user');
  const n = await again(r, 'wake');
  assert.equal(r.manager.status('phone', n.id)?.tasks.length, 1);
  await advance(11_000, 500);
  assert.equal(n.call.closes(), 1);
});

test('the reason of a close that comes too late is still logged', async () => {
  const r = rig();
  const s = await r.start();
  s.call.emit({ type: 'closed', reason: 'remote_hangup', usageSeconds: 1 });
  await settle();
  await assert.rejects(r.manager.close('phone', s.id, 'provider:ice_failed'), refused(404, /no such/));
  assert.ok(r.logs.some((l) => l.msg === 'live.close.late' && l.data?.reason === 'provider:ice_failed'));
});

// ---- long work ----

test('<task>: chat started, note sent, event sent, outcome spoken in this session only', async () => {
  const r = rig();
  const s = await r.start('phone');
  const other = await r.start('tablet');
  s.call.delegate('d1');
  await advance(300);
  s.brain.turns[0].say('Zlecam to.<task:Raport:Zrób raport>');
  s.brain.turns[0].finish();
  await settle();
  assert.deepEqual(r.spawned, [{ peerId: 'lisa', title: 'Raport', brief: 'Zrób raport' }]);
  assert.deepEqual(s.call.said(), ['say:d1:Zlecam to.']);
  assert.match(s.call.notes()[0], /^note:d1:The task "Raport" is now running.*announced/);
  const ev = r.of(s.id, 'brain').at(-1)!;
  assert.deepEqual([ev.phase, ev.conversationId, ev.text], ['task', 'conv-1', 'Raport']);
  assert.deepEqual(r.manager.status('phone', s.id)?.tasks, [{ conversationId: 'conv-1', title: 'Raport' }]);

  r.manager.onOutcome(outcome('some-other-chat'));
  assert.equal(s.call.said().length, 1);
  r.manager.onOutcome(outcome('conv-1', { needs: 'pick a date' }));
  assert.equal(s.call.said()[1], 'say:null:The task "Raport" has a result: Report is ready. It needs a decision: pick a date');
  assert.deepEqual(other.call.commands, []);

  s.call.user('co wyszło');
  s.call.delegate('d2');
  await advance(300);
  assert.match(s.brain.turns[1].text, /\[tasks\]\n- "Raport": finished: Report is ready\./);
});

test('a task that cannot be started is said aloud', async () => {
  const r = rig();
  r.knobs.spawn = async () => { throw new Error('no such peer'); };
  const s = await r.start();
  s.call.delegate('d1');
  await advance(300);
  s.brain.turns[0].finish('<task:Raport:x>');
  await settle();
  assert.deepEqual(s.call.said(), ['say:d1:The task "Raport" could not be started: no such peer.']);
});

// ---- typed ----

test('typed text: a note to speak, and part of the next request', async () => {
  const r = rig();
  const s = await r.start();
  assert.deepEqual(await r.manager.typed('phone', s.id, 'adres to Długa 5'), { ok: true });
  assert.deepEqual(s.call.commands, ['note:null:The caller typed "adres to Długa 5". Reply aloud now.']);
  s.call.delegate('d1');
  await advance(300);
  assert.equal(s.brain.turns[0].text, '[voice turn 1]\nUser typed: "adres to Długa 5"');
  s.call.appendError = new Error('timeout');
  await assert.rejects(r.manager.typed('phone', s.id, 'x'), refused(503, 'live:provider:0:append_failed'));
});

// ---- the end ----

test('silence closes the session, but not while a turn or a task is running', async () => {
  const r = rig({ silenceCloseSec: 10 });
  const s = await r.start();
  await advance(9_000, 500);
  s.call.lisa('Hej.');
  await advance(9_500, 500);
  assert.equal(s.call.closes(), 0);
  s.call.delegate('d1');
  await advance(60_000, 1_000);
  assert.equal(s.call.closes(), 0, 'a turn is running');
  s.brain.turns[0].finish('Ok.<task:T:b>');
  await advance(60_000, 1_000);
  assert.equal(s.call.closes(), 0, 'a task is running');
  r.manager.onOutcome(outcome('conv-1'));
  await advance(9_500, 500);
  assert.equal(s.call.closes(), 0);
  await advance(1_000, 500);
  assert.equal(s.call.closes(), 1);
  assert.deepEqual(r.of(s.id, 'closed'), [{ kind: 'closed', reason: 'silence', usageSec: 60, costUsd: 0.05 }]);
});

test('the time limit ends even a busy session', async () => {
  const r = rig({ maxSessionSec: 60 });
  const s = await r.start();
  await advance(59_000, 1_000);
  s.call.delegate('d1');
  await advance(500);
  assert.equal(s.call.closes(), 0);
  await advance(600);
  assert.equal(s.call.closes(), 1);
  assert.equal(s.brain.turns[0].cancelled, 1);
  assert.equal(r.of(s.id, 'closed')[0].reason, 'max_duration');
});

test('the provider ending the session ends it here, without a close command', async () => {
  const r = rig();
  const s = await r.start();
  s.call.emit({ type: 'closed', reason: 'remote_hangup', usageSeconds: 30 });
  await settle();
  assert.deepEqual(r.of(s.id, 'closed'), [{ kind: 'closed', reason: 'remote_hangup', usageSec: 30, costUsd: 0.025 }]);
  assert.equal(s.call.closes(), 0);
  assert.equal(r.manager.status('phone', s.id), null);
});

test('a lost connection is not a confirmed end: the Mac attaches again to close it', async () => {
  const r = rig();
  const s = await r.start();
  s.call.emit({ type: 'closed', reason: 'connection_lost', usageSeconds: 30 });
  await settle();
  assert.equal(s.call.attaches.length, 2);
  assert.equal(s.call.closes(), 1);
  assert.equal(r.of(s.id, 'closed')[0].reason, 'connection_lost');
});

test('after a lost connection, "no such session" from the provider counts as ended', async () => {
  const r = rig();
  const s = await r.start();
  s.call.emit({ type: 'usage', seconds: 30 });
  r.knobs.onAttach = () => { throw new FrontendError(404, 'not_found', 'x'); };
  s.call.emit({ type: 'closed', reason: 'connection_lost', usageSeconds: 30 });
  await advance(20_000, 1_000);
  assert.equal(s.call.attaches.length, 2);
  assert.equal(r.of(s.id, 'closed')[0].usageSec, 30);
});

test('attach fails in a normal start: the phone is told once and at once, the Mac keeps trying to close the paid session', async () => {
  const r = rig();
  r.knobs.onAttach = () => { throw new FrontendError(503, 'busy', 'x'); };
  const s = await r.start();
  assert.deepEqual(r.events(s.id), [
    { kind: 'state', state: 'error', detail: 'live:provider:503:busy' },
    { kind: 'closed', reason: 'live:provider:503:busy', usageSec: null, costUsd: null },
  ]);
  assert.equal(r.manager.status('phone', s.id), null);
  assert.ok(r.logs.some((l) => l.msg === 'live.failed' && l.data?.code === 'live:provider:503:busy'));
  const before = s.call.attaches.length;
  await advance(9_000, 500);
  assert.equal(s.call.attaches.length, before + 1, 'one more try after 5 s');
  r.knobs.onAttach = null;
  await advance(5_000, 500);
  assert.equal(s.call.closes(), 1);
  await advance(30_000, 1_000);
  assert.equal(s.call.attaches.length, before + 2);
  assert.equal(r.events(s.id).length, 2);
  assert.equal(r.usageFile().usd, 0.05);
});

test('attach that never works is given up at the session limit', async () => {
  const r = rig({ maxSessionSec: 60 });
  r.knobs.onAttach = () => { throw new FrontendError(503, 'busy', 'x'); };
  const s = await r.start();
  await advance(120_000, 1_000);
  const tries = s.call.attaches.length;
  assert.ok(tries >= 12 && tries <= 14, String(tries));
  assert.equal(r.logs.filter((l) => l.data?.error === 'gave up').length, 1);
  assert.equal(r.of(s.id, 'closed').length, 1);
});

test('no credits after a successful attach: live:no_credits in state and closed, at once; harmless errors change nothing', async () => {
  const r = rig();
  const s = await r.start();
  s.call.closeGate = new Promise(() => {});          // the provider has not confirmed anything yet
  s.call.emit({ type: 'error', code: 'odd', message: 'm', fatal: false });
  assert.equal(r.manager.status('phone', s.id)?.state, 'ready');
  s.call.emit({ type: 'error', code: 'no_credits', message: 'm', fatal: true });
  assert.deepEqual(r.events(s.id).slice(-2), [
    { kind: 'state', state: 'error', detail: 'live:no_credits' },
    { kind: 'closed', reason: 'live:no_credits', usageSec: null, costUsd: null },
  ]);
  assert.equal(s.call.closes(), 1);
});

test('close by the phone returns the final usage, is safe to repeat, and leaves the brain warm for a while', async () => {
  const r = rig();
  const s = await r.start();
  const gate = deferred<void>();
  s.call.closeGate = gate.promise;
  const first = r.manager.close('phone', s.id, 'user');
  const again = r.manager.close('phone', s.id, 'user');
  assert.equal(r.manager.status('phone', s.id)?.state, 'closing');
  await assert.rejects(r.manager.typed('phone', s.id, 'x'), refused(404, /closing/));
  gate.resolve();
  assert.deepEqual(await first, { ok: true, usageSec: 60, costUsd: 0.05 });
  assert.deepEqual(await again, await first);
  assert.equal(s.call.closes(), 1);
  assert.equal(r.of(s.id, 'closed').length, 1);
  await advance(599_000, 10_000);
  assert.equal(s.brain.stops, 0);
  await advance(2_000);
  assert.equal(s.brain.stops, 1);
  await r.start();
  assert.equal(r.brains.length, 2);
});

test('stop: close command and brain stop leave at once, later creates are refused', async () => {
  const r = rig();
  const s = await r.start();
  const stopped = r.manager.stop();
  assert.equal(s.call.closes(), 1);
  assert.equal(s.brain.stops, 1);
  await stopped;
  await assert.rejects(r.manager.create('phone', r.request), refused(503, 'live:disabled'));
});

// ---- money and logs ----

test('usage is priced with both rates, added up over the day, and refuses new sessions past the limit', async () => {
  const r = rig({ dailyBudgetUsd: 0.12 });
  const a = await r.start();
  a.call.emit({ type: 'usage', seconds: 120, activeSeconds: 60, pausedSeconds: 60 });
  assert.equal(r.manager.status('phone', a.id)?.usageSec, 120);
  a.call.closeResult = { usageSeconds: 180, reason: 'close_requested' };
  assert.deepEqual(await r.manager.close('phone', a.id, 'user'), { ok: true, usageSec: 180, costUsd: 0.12 });
  assert.equal(r.usageFile().usd, 0.12);
  await assert.rejects(r.manager.create('phone', r.request), refused(503, 'live:budget'));

  const restarted = rig({ dailyBudgetUsd: 0.12 }, r.userDataDir);
  assert.equal(restarted.manager.config().reason, 'budget');
  mock.timers.setTime(START + 24 * 3600_000);
  assert.equal(restarted.manager.config().available, true);
});

test('a close nobody confirms is counted by the clock, never as free, and the phone is not kept waiting', async () => {
  const r = rig();
  const s = await r.start();
  await advance(60_000, 1_000);
  s.call.closeResult = { usageSeconds: null, reason: 'close_timeout' };
  const res = r.manager.close('phone', s.id, 'user');
  await advance(16_000, 1_000);
  assert.deepEqual(await res, { ok: true, usageSec: null, costUsd: null });
  assert.equal(r.usageFile().usd, 0.0625);              // 75 s at the last retry
  assert.ok(s.call.closes() >= 3);
});

test('turn timings go to the log and the file; text only when switched on', async () => {
  for (const logText of [false, true]) {
    const r = rig({ logText });
    const s = await r.start();
    s.call.user('tajne pytanie');
    s.call.delegate('d1');
    await advance(300);
    await advance(700);
    s.brain.turns[0].say('Tajna ');
    await advance(100);
    s.brain.turns[0].say('odpowiedź.');
    await advance(200);
    s.brain.turns[0].finish();
    const [line] = r.turnLog();
    const timing = { delegationToAskMs: 300, firstTextMs: 1000, firstSayMs: 1100, doneMs: 1300, chars: 16 };
    assert.deepEqual({ ...line, ...timing }, line);
    assert.equal(line.answer, logText ? 'Tajna odpowiedź.' : undefined);
    const logged = r.logs.find((l) => l.msg === 'live.turn')!.data!;
    assert.deepEqual({ ...logged, ...timing }, logged);
    assert.doesNotMatch(JSON.stringify(r.logs), /tajn/i);
  }
});
