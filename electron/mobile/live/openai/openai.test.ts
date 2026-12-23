import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { WebSocket } from 'ws';
import { FrontendError, type FrontendConnection, type FrontendEvent, type VoiceFrontendSessionConfig } from '../contracts';
import { startFakeLive, type FakeLive } from './fake-server';
import { buildSessionConfig, createOpenAiLiveFrontend } from './index';
import { attachSideband, isReflectedAudio, normalise, TIMING } from './sideband';

const KEY = 'sk-test-SECRET';
const SPOKEN = 'Jutro o czternastej masz spotkanie.';
const until = async (what: string, fn: () => unknown, ms = 4000): Promise<void> => {
  for (const end = Date.now() + ms; !(await fn());) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
const failsWith = (code: string, status?: number) => (e: unknown): boolean => {
  assert.ok(e instanceof FrontendError);
  assert.equal(e.code, code);
  if (status !== undefined) assert.equal(e.status, status);
  return true;
};

let fake: FakeLive;
let logged: string[];
let events: FrontendEvent[];
let open: FrontendConnection[];
const log = (msg: string, data?: Record<string, unknown>): void => { logged.push(`${msg} ${JSON.stringify(data ?? {})}`); };
const cfg = (): VoiceFrontendSessionConfig => buildSessionConfig({ language: 'pl', voice: 'marin', standby: false });
const frontend = (over: Partial<Parameters<typeof createOpenAiLiveFrontend>[0]> = {}) => createOpenAiLiveFrontend({ apiKey: () => KEY, baseUrl: fake.baseUrl, model: 'gpt-live-1.2', log, ...over });
const post = async (route: string, body: unknown = {}): Promise<any> => {
  const r = await fetch(`${fake.baseUrl}/__fake/${route}`, { method: 'POST', body: JSON.stringify(body) });
  const json = await r.json();
  assert.equal(r.status, 200, JSON.stringify(json));
  return json;
};
const fakeLog = async (): Promise<any> => (await fetch(`${fake.baseUrl}/__fake/log`)).json();
const of = <T extends FrontendEvent['type']>(type: T) => events.filter((e): e is Extract<FrontendEvent, { type: T }> => e.type === type);

async function attach(timing: Partial<typeof TIMING> = {}): Promise<{ id: string; conn: FrontendConnection }> {
  const { providerSessionId: id } = await frontend().create('v=0 offer', cfg());
  const conn = await attachSideband({ baseUrl: fake.baseUrl, key: KEY, sessionId: id, onEvent: (e) => events.push(e), log, WebSocketImpl: WebSocket, timing });
  open.push(conn);
  return { id, conn };
}

beforeEach(async () => { logged = []; events = []; open = []; fake = await startFakeLive({ port: 0 }); });
afterEach(async () => {
  await Promise.all(open.map((c) => c.close()));
  await fake.close();
  assert.doesNotMatch(logged.join('\n'), /SECRET|czternastej|Sprawdź|offer/, 'no key, text or SDP in the log');
});

// ---- create ----

test('create sends exactly the documented request, once', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ session: { id: 'live_1' }, transport: { type: 'webrtc', sdp: 'answer' } }), { status: 201 });
  }) as unknown as typeof fetch;
  const c: VoiceFrontendSessionConfig = {
    ...cfg(), instructions: 'be LISA', greeting: 'Greet.', history: [{ role: 'user', text: 'hej' }, { role: 'assistant', text: 'cześć' }],
    standby: { idleTimeoutS: 30, vadThreshold: 0.5 },
  };
  assert.deepEqual(await frontend({ fetchImpl }).create('OFFER', c), { providerSessionId: 'live_1', answerSdp: 'answer' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${fake.baseUrl}/v1/live/sessions`);
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(calls[0].init.headers, { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' });
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
    session: {
      model: 'gpt-live-1.2', instructions: 'be LISA', audio: { output: { voice: 'marin' } }, speech_eagerness: 'medium',
      delegation: { type: 'client', acknowledgement_delay_ms: 0 },
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hej' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'cześć' }] },
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Greet.' }] },
      ],
      store: false, wake_policy: { type: 'speech', vad_threshold: 0.5 }, idle_timeout_s: 30,
    },
    transport: { type: 'webrtc', sdp: 'OFFER' },
  });
});

test('create leaves out what is not set, and cuts the oldest history first', async () => {
  await frontend().create('v=0', { ...cfg(), greeting: undefined });
  await frontend().create('v=0', { ...cfg(), greeting: undefined, history: [{ role: 'user', text: 'x'.repeat(15_000) }, { role: 'assistant', text: 'y'.repeat(2_000) }] });
  const [bare, long] = (await fakeLog()).creates.map((c: any) => c.body.session);
  assert.deepEqual(Object.keys(bare).sort(), ['audio', 'delegation', 'instructions', 'model', 'speech_eagerness', 'store']);
  assert.deepEqual(long.input.map((m: any) => m.role), ['assistant']);
});

test('create maps failures and never retries', async () => {
  const cases: [number, unknown, string][] = [
    [429, { type: 'insufficient_quota', code: 'insufficient_quota' }, 'no_credits'],
    [400, { type: 'invalid_request_error', code: 'credit_balance_exhausted' }, 'no_credits'],
    [429, { type: 'insufficient_quota', code: 'rate_limit_exceeded' }, 'rate_limit_exceeded'],   // the type alone is not proof
    [401, { type: 'invalid_request_error', code: 'invalid_api_key', message: `bad key ${KEY}` }, 'invalid_api_key'],
    [500, { type: 'server_error', code: null }, 'server_error'],
    [502, undefined, 'unknown'],
  ];
  for (const [status, error, code] of cases) {
    let calls = 0;
    const fetchImpl = (async () => { calls += 1; return new Response(error ? JSON.stringify({ error }) : '<html>', { status }); }) as unknown as typeof fetch;
    await assert.rejects(frontend({ fetchImpl }).create('o', cfg()), (e: Error) => { assert.doesNotMatch(e.message, /SECRET/); return failsWith(code, status)(e); });
    assert.equal(calls, 1);
  }
  await assert.rejects(frontend({ fetchImpl: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch }).create('o', cfg()), failsWith('network', 0));
  await assert.rejects(frontend({ fetchImpl: (async () => { throw new DOMException('t', 'TimeoutError'); }) as typeof fetch }).create('o', cfg()), failsWith('timeout', 0));
  await assert.rejects(frontend({ fetchImpl: (async () => new Response('{}', { status: 201 })) as typeof fetch }).create('o', cfg()), failsWith('bad_response', 201));
});

test('without a key nothing is sent', async () => {
  const f = frontend({ apiKey: () => ' ' });
  assert.deepEqual(f.available(), { ok: false, reason: 'no_key' });
  assert.deepEqual(frontend().available(), { ok: true });
  await assert.rejects(f.create('o', cfg()), failsWith('no_key'));
  await assert.rejects(f.attach('live_1', () => {}), failsWith('no_key'));
  assert.equal((await fakeLog()).creates.length, 0);
});

// ---- events ----

test('a spoken request arrives as transcript and delegation, and the result is spoken back', async () => {
  const f = frontend();
  const { providerSessionId } = await f.create('v=0', cfg());
  const conn = await f.attach(providerSessionId, (e) => events.push(e));
  open.push(conn);
  assert.equal(conn.attached, true);
  const { delegationId } = await post('say', { userText: 'Sprawdź mój kalendarz' });
  await until('delegation', () => of('delegation').length);
  assert.deepEqual(events.map((e) => e.type), ['started', 'user.transcript', 'user.transcript', 'user.transcript', 'delegation']);
  assert.equal(of('user.transcript').map((e) => e.delta).join(''), 'Sprawdź mój kalendarz');
  assert.equal(of('delegation')[0].delegationId, delegationId);

  await conn.note('Working: calendar', delegationId);
  await conn.say(SPOKEN, delegationId);
  await conn.say('Zadanie gotowe.', null);
  await conn.instruct('Stop speaking.');
  await conn.setMicMuted(true);
  await conn.setMicMuted(false);
  await until('echo', () => of('assistant.transcript').length === 2);
  assert.equal(of('assistant.transcript')[0].delta, SPOKEN);

  const sent = (await fakeLog()).commands.map((c: any) => c.command);
  const ids = sent.map((c: any) => c.event_id);
  assert.equal(new Set(ids).size, 6, 'a fresh event_id each time');
  assert.deepEqual(sent.map(({ event_id, ...c }: any) => c), [
    { type: 'session.thinking.append', delegation_id: delegationId, content: 'Working: calendar' },
    { type: 'session.commentary.append', delegation_id: delegationId, content: SPOKEN },
    { type: 'session.commentary.append', delegation_id: null, content: 'Zadanie gotowe.' },
    { type: 'session.instructions.append', delegation_id: null, content: 'Stop speaking.' },
    { type: 'session.input_audio.mute' },
    { type: 'session.input_audio.unmute' },
  ]);
});

test('reflected audio is recognised without parsing and never surfaces', async () => {
  const sound = 'A'.repeat(4000);
  assert.ok(isReflectedAudio(Buffer.from(JSON.stringify({ type: 'session.output_audio.delta', delta: sound, start_ms: 1 }))));
  assert.ok(isReflectedAudio(Buffer.from(JSON.stringify({ audio: sound, type: 'session.input_audio.append' }))), 'type at the end');
  assert.ok(isReflectedAudio(Buffer.from('{ "type" : "session.input_audio.append", "audio": broken')), 'needs no valid JSON');
  const quoted = JSON.stringify({ type: 'session.input_transcript.delta', delta: '"type":"session.output_audio.delta"' });
  assert.equal(isReflectedAudio(Buffer.from(quoted)), false, 'quoted inside speech');

  await attach();
  const realParse = JSON.parse;
  const parsed: string[] = [];
  JSON.parse = ((t: string, r?: any) => { if (t.includes(sound) && new Error().stack?.includes('sideband')) parsed.push('audio'); return realParse(t, r); }) as typeof JSON.parse;
  try {
    await post('emit', { type: 'session.output_audio.delta', delta: sound, start_ms: 0, end_ms: 10 });
    await post('emit', { type: 'session.paused' });
    await until('paused', () => of('paused').length);
  } finally { JSON.parse = realParse; }
  assert.deepEqual(parsed, []);
  assert.deepEqual(events.map((e) => e.type), ['started', 'paused']);
});

test('usage, errors and foreign delegations are normalised', () => {
  assert.deepEqual(normalise({ type: 'session.usage.updated', usage: { seconds: 12, active_seconds: 10 }, context_window: { usage_ratio: 0.4 } }),
    { type: 'usage', seconds: 12, activeSeconds: 10, pausedSeconds: undefined, contextRatio: 0.4 });
  assert.deepEqual(normalise({ type: 'error', error: { type: 'invalid_request_error', code: 'credit_balance_exhausted', message: 'key sk-ab**cd', client_event_id: 'e1' } }),
    { type: 'error', code: 'no_credits', message: 'key sk-…', clientEventId: 'e1', fatal: true });
  assert.equal(normalise({ type: 'session.delegation.created', delegation: { id: 'd', target: 'responses' } }), null);
  assert.equal(normalise({ type: 'info', code: 'x' }), null);
});

test('attached too late for session.started: the first event still announces the start, once', async () => {
  const { providerSessionId: id } = await frontend().create('v=0', cfg());
  await new Promise((r) => setTimeout(r, 3100));   // past the replay window
  open.push(await frontend().attach(id, (e) => events.push(e)));
  assert.equal(events.length, 0);
  await post('say', { userText: 'Hej', delegate: false });
  await until('transcript', () => of('user.transcript').length);
  assert.deepEqual(events.slice(0, 2).map((e) => e.type), ['started', 'user.transcript']);
});

test('a listener that throws does not break the connection', async () => {
  const { providerSessionId: id } = await frontend().create('v=0', cfg());
  const conn = await frontend().attach(id, () => { throw new Error(SPOKEN); });
  open.push(conn);
  await conn.say(SPOKEN, null);
});

// ---- acks ----

test('a rejected command rejects its own promise only', async () => {
  const { conn } = await attach();
  const [bad, good] = await Promise.allSettled([conn.say(SPOKEN, 'del_unknown'), conn.say(SPOKEN, null)]);
  assert.equal(bad.status, 'rejected');
  failsWith('invalid_value')((bad as PromiseRejectedResult).reason);
  assert.equal(good.status, 'fulfilled');
  await until('error event', () => of('error').length);
  assert.equal(of('error')[0].fatal, false);
  assert.ok(of('error')[0].clientEventId);
});

test('no ack: the command times out', async () => {
  assert.equal(TIMING.ackMs, 5000);
  assert.equal(TIMING.closeMs, 15_000);
  assert.deepEqual(TIMING.attachBackoffMs, [300, 600, 1200]);
  const { conn } = await attach({ ackMs: 80 });
  await post('fail', { ackOff: true });
  await assert.rejects(conn.say(SPOKEN, null), failsWith('timeout'));
});

test('empty and over-long texts are refused before sending', async () => {
  const { conn } = await attach();
  await assert.rejects(conn.say('x'.repeat(1201), null), failsWith('too_long'));
  await assert.rejects(conn.note('  ', null), failsWith('empty'));
  await conn.say('x'.repeat(1200), null);
  assert.equal((await fakeLog()).commands.length, 1);
});

// ---- connection ----

test('attach waits out 503 with backoff, then gives up; other refusals fail at once', async () => {
  const { providerSessionId: id } = await frontend().create('v=0', cfg());
  await post('fail', { attach503: 2 });
  const t0 = Date.now();
  open.push(await frontend().attach(id, () => {}));
  assert.ok(Date.now() - t0 >= 890, '0.3 s + 0.6 s');

  await post('fail', { attach503: 99 });
  const quick = { attachBackoffMs: [5, 5, 5] };
  const direct = (sessionId: string) => attachSideband({ baseUrl: fake.baseUrl, key: KEY, sessionId, onEvent: () => {}, log, WebSocketImpl: WebSocket, timing: quick });
  await assert.rejects(direct(id), failsWith('service_unavailable', 503));
  assert.match(logged.at(-1)!, /"attempts":4/);
  await post('fail', {});
  await assert.rejects(direct('live_nope'), failsWith('session_not_found', 404));
  assert.match(logged.at(-1)!, /"attempts":1/);
});

test('after a drop it reconnects and does not repeat replayed events', async () => {
  const { id, conn } = await attach({ reconnectBackoffMs: [0, 20, 20] });
  await post('say', { userText: 'Sprawdź kalendarz' });
  await until('delegation', () => of('delegation').length);
  const before = events.length;
  await post('fail', { attach503: 1 });
  await post('drop');
  await until('reconnect', async () => (await fakeLog()).sessions[0].attaches === 2 && conn.attached);
  await post('say', { userText: 'dalej', delegate: false });
  await until('new event', () => events.length > before);
  assert.deepEqual(events.slice(before).map((e) => e.type), ['user.transcript']);
  assert.equal(of('started').length, 1);
  assert.equal(of('delegation').length, 1);
  assert.equal((await fakeLog()).sessions[0].id, id);
});

test('a command given while disconnected is sent once the socket is back; a sent one is not repeated', async () => {
  const { conn } = await attach({ reconnectBackoffMs: [60, 60], ackMs: 400 });
  await post('fail', { ackOff: true });
  const lost = assert.rejects(conn.say('raz', null), failsWith('timeout'));
  await until('sent', async () => (await fakeLog()).commands.length === 1);
  await post('drop');
  await until('down', () => !conn.attached);
  await post('fail', {});
  await conn.say('dwa', null);
  await lost;
  assert.deepEqual((await fakeLog()).commands.map((c: any) => c.command.content), ['raz', 'dwa']);
});

test('a session that is gone, or a server that stays away, ends the connection once', async () => {
  const { conn } = await attach({ reconnectBackoffMs: [5, 5, 5] });
  await post('fail', { attach503: 99 });
  await post('drop');
  await until('closed', () => of('closed').length);
  assert.deepEqual(of('closed'), [{ type: 'closed', reason: 'connection_lost', usageSeconds: null }]);
  assert.equal(conn.attached, false);
  await assert.rejects(conn.say(SPOKEN, null), failsWith('closed'));
  assert.equal((await conn.close()).reason, 'connection_lost');
  await post('fail', {});
});

test('a silent socket is noticed and replaced', async () => {
  let sockets = 0;
  class Deaf extends WebSocket {
    constructor(...a: ConstructorParameters<typeof WebSocket>) { super(...a); sockets += 1; if (sockets === 1) this.on('open', () => this.pause()); }
  }
  const { providerSessionId: id } = await frontend().create('v=0', cfg());
  const conn = await attachSideband({ baseUrl: fake.baseUrl, key: KEY, sessionId: id, onEvent: (e) => events.push(e), log, WebSocketImpl: Deaf as unknown as typeof WebSocket, timing: { pingMs: 40 } });
  open.push(conn);
  await until('second socket', () => sockets >= 2 && conn.attached);
  await conn.say(SPOKEN, null);
});

// ---- close ----

test('close waits for session.closed and reports its usage', async () => {
  const { conn } = await attach();
  await post('emit', { type: 'session.usage.updated', usage: { seconds: 7 } });
  await until('usage', () => of('usage').length);
  const [a, b] = [conn.close(), conn.close()];
  assert.deepEqual(await a, { usageSeconds: 0, reason: 'close_requested' });
  assert.deepEqual(await b, await a);
  assert.deepEqual(of('closed'), [{ type: 'closed', reason: 'close_requested', usageSeconds: 0 }]);
  assert.equal((await fakeLog()).commands.filter((c: any) => c.command.type === 'session.close').length, 1);
  await assert.rejects(conn.say(SPOKEN, null), failsWith('closed'));
});

test('close asked for while disconnected reaches the server after the reconnect', async () => {
  const { conn } = await attach({ reconnectBackoffMs: [60, 60] });
  await post('drop');
  await until('down', () => !conn.attached);
  assert.equal((await conn.close()).reason, 'close_requested');
  assert.equal((await fakeLog()).sessions[0].open, false);
});

test('close gives up when session.closed never comes, keeping the last known usage', async () => {
  // A server that attaches and reports usage, but ignores every command.
  const { WebSocketServer } = await import('ws');
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  let got = '';
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'session.usage.updated', event_id: 'u1', usage: { seconds: 9 } }));
    ws.on('message', (m) => { got = JSON.parse(String(m)).type; });
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  try {
    const conn = await attachSideband({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, key: KEY, sessionId: 's', onEvent: (e) => events.push(e), log, WebSocketImpl: WebSocket, timing: { closeMs: 100 } });
    await until('usage', () => of('usage').length);
    assert.deepEqual(await conn.close(), { usageSeconds: 9, reason: 'close_timeout' });
    assert.equal(got, 'session.close');
    assert.equal(of('closed').length, 1);
  } finally { wss.close(); server.closeAllConnections(); server.close(); }
});

test('the vendor ending the session is reported', async () => {
  await attach();
  await post('close', { reason: 'expired' });
  await until('closed', () => of('closed').length);
  assert.equal(of('closed')[0].reason, 'expired');
});

// ---- instructions ----

test('instructions and greeting follow the language', () => {
  const pl = buildSessionConfig({ language: 'auto', voice: 'cedar', standby: true });
  assert.match(pl.instructions, /Speak Polish by default/);
  for (const heading of ['Backchannel policy:', 'Interruption policy:', 'Delegation policy:']) assert.ok(pl.instructions.includes(heading));
  assert.match(pl.greeting!, /in Polish .*Cześć, słucham/);
  assert.deepEqual([pl.voice, pl.speechEagerness, pl.acknowledgementDelayMs, pl.standby], ['cedar', 'medium', 0, { idleTimeoutS: 30, vadThreshold: 0.5 }]);
  const en = buildSessionConfig({ language: 'en', voice: 'marin', standby: false });
  assert.match(en.greeting!, /in English/);
  assert.match(en.instructions, /Speak English by default/);
  assert.equal(en.standby, null);
});

// ---- stand-in ----

test('the stand-in refuses undocumented create fields', async () => {
  const send = async (patch: Record<string, unknown>) => {
    const r = await fetch(`${fake.baseUrl}/v1/live/sessions`, {
      method: 'POST', headers: { Authorization: 'Bearer x' },
      body: JSON.stringify({ session: { model: 'm', delegation: { type: 'client' }, ...patch }, transport: { type: 'webrtc', sdp: 'o' } }),
    });
    return [r.status, ((await r.json()) as any).error?.code];
  };
  assert.deepEqual(await send({ voice: 'marin' }), [400, 'unknown_parameter']);
  assert.deepEqual(await send({ audio: { format: {} } }), [400, 'invalid_value']);
  assert.deepEqual(await send({}), [201, undefined]);
});

test('the stand-in runs from the command line and passes the offer to an answerer', async () => {
  let offer: unknown;
  const answerer = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { offer = JSON.parse(b); res.end(JSON.stringify({ sdp: 'real answer' })); }); });
  await new Promise<void>((r) => { answerer.listen(0, '127.0.0.1', r); });
  const child = spawn(process.execPath, [path.join(__dirname, 'fake-server.js'), '--port', '0', '--answerer', `http://127.0.0.1:${(answerer.address() as AddressInfo).port}/answer`]);
  try {
    const line = await new Promise<string>((resolve, reject) => { child.stdout.once('data', (d) => resolve(String(d))); child.once('exit', () => reject(new Error('exited'))); });
    const baseUrl = /http:\/\/127\.0\.0\.1:\d+/.exec(line)![0];
    const r = await frontend({ baseUrl }).create('my offer', cfg());
    assert.equal(r.answerSdp, 'real answer');
    assert.deepEqual(offer, { type: 'offer', sdp: 'my offer' });
  } finally { child.kill(); answerer.closeAllConnections(); answerer.close(); }
});
