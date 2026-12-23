import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { TrackedDirectory } from '../../../shared/types';
import { VOICE_TASK_INLINE } from '../api';
import { startMobileGateway } from '../index';
import type { ApiContext, GatewayDeps } from '../types';
import type { BrainEvent, VoiceBrain } from './contracts';
import { createBrainMemory, createTaskSpawner, withBrainMemory } from './index';

const tmpDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-live-'));

function fakeDeps(userDataDir: string, over: Partial<GatewayDeps> = {}): GatewayDeps {
  const dirs: TrackedDirectory[] = [{ id: 'peer1', path: userDataDir, displayName: 'LISA', addedAt: '2026-12-22T00:00:00Z' }];
  return {
    userDataDir, projectsRoot: userDataDir, jobsRoot: userDataDir, port: 0, devMode: true, appVersion: 'test', env: { HOME: userDataDir },
    store: { getDirectories: () => dirs, getConversations: () => [], getConversation: () => null, getPinnedOrder: () => [] },
    liveRows: () => [], readJobState: () => null, jobStateMtimeMs: () => 0, findTranscript: () => null,
    sendToSession: async () => ({ ok: false, error: 'fake' }), stopAgent: async () => {}, setPinned: () => {},
    spawn: async () => { throw new Error('fake'); }, notifications: null, bus: new EventEmitter(),
    exec: async () => ({ code: 1, stdout: '', stderr: 'fake exec' }), log: () => {},
    ...over,
  };
}

/** A paired phone on a real gateway: `call` returns [status, body]. */
async function phone(over: Partial<GatewayDeps>) {
  const gw = await startMobileGateway(fakeDeps(tmpDir(), over));
  const base = `http://127.0.0.1:${gw.port}/api/v1`;
  const post = (body: unknown, token?: string) => ({
    method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body),
  });
  const { code } = await (await fetch(`${base}/dev/pair-code`, { method: 'POST' })).json();
  const { token } = await (await fetch(`${base}/pair`, post({ code, deviceName: 'test' }))).json();
  const call = async (method: 'GET' | 'POST', route: string, body: unknown = {}): Promise<[number, any]> => {
    const r = await fetch(base + route, method === 'GET' ? { headers: { authorization: `Bearer ${token}` } } : post(body, token));
    return [r.status, await r.json()];
  };
  return { gw, base, call };
}

const claude = { claudeBin: '/usr/bin/false', brainEnv: () => ({}) };
const OFF: [string, Partial<GatewayDeps>][] = [
  ['without deps.voice', {}],
  ['with PEERSFLOW_LIVE=0', { voice: claude, env: { PEERSFLOW_LIVE: '0' } }],
];
for (const [name, over] of OFF) {
  test(`a gateway ${name}: config says disabled, every other live route is 503 live:disabled`, async () => {
    const { gw, base, call } = await phone(over);
    try {
      assert.deepEqual(await call('GET', '/voice/live/config'), [200, {
        available: false, reason: 'disabled', provider: 'openai-gpt-live', model: 'gpt-live-1.2', voice: 'marin', brainModel: 'sonnet',
        transport: 'webrtc', dataChannelLabel: 'oai-events', maxSessionSec: 1800, silenceCloseSec: 120,
      }]);
      const off = [503, { error: 'live:disabled', code: 'unavailable' }];
      assert.deepEqual(await call('POST', '/voice/live/sessions', { sdp: 'v=0', clientId: 'c', source: 'test' }), off);
      assert.deepEqual(await call('GET', '/voice/live/sessions/x'), off);
      assert.deepEqual(await call('POST', '/voice/live/sessions/x/text', { text: 'hi', clientId: 'c' }), off);
      assert.deepEqual(await call('POST', '/voice/live/sessions/x/close'), off);
      assert.equal((await fetch(`${base}/voice/live/config`)).status, 401, 'an unpaired client is refused');
    } finally { await gw.stop(); }
  });
}

test('a gateway with deps.voice and no key starts and is not available', async () => {
  const { gw, call } = await phone({ voice: claude });
  try {
    const [status, cfg] = await call('GET', '/voice/live/config');
    assert.equal(status, 200);
    assert.equal(cfg.available, false);
    assert.ok(['disabled', 'no_key'].includes(cfg.reason), cfg.reason);   // 'disabled' while a part is still a stub
  } finally { await gw.stop(); }
});

test('spawnTask starts an until-done voice chat and tags its first message', async () => {
  const dir = tmpDir();
  const spawned: any[] = [];
  const noted: unknown[][] = [];
  const deps = fakeDeps(dir, { now: () => Date.parse('2026-12-22T10:00:00Z'), spawn: async (r) => { spawned.push(r); return { conversationId: 'c9', sessionId: 's', daemonShort: 'd' }; } });
  const spawnTask = createTaskSpawner({ deps, noteSent: (...a: unknown[]) => { noted.push(a); } } as unknown as ApiContext);

  assert.deepEqual(await spawnTask({ peerId: 'peer1', title: 'Raport', brief: ' zrób raport ' }), { conversationId: 'c9' });
  const inline = `${VOICE_TASK_INLINE}\n\nTask (spoken on the phone at 2026-12-22T10:00:00.000Z): zrób raport`;
  assert.equal(spawned[0].prompt, inline);
  assert.deepEqual([spawned[0].title, spawned[0].chatKind, spawned[0].contract, spawned[0].dir.id], ['Raport', 'voice', 'until-done', 'peer1']);
  assert.deepEqual(noted, [['c9', inline, 'voice']]);

  fs.mkdirSync(path.join(dir, '.claude', 'skills', 'voice-task'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude', 'skills', 'voice-task', 'SKILL.md'), '');
  await spawnTask({ peerId: 'peer1', title: '', brief: 'zrób raport' });
  assert.equal(spawned[1].prompt, '/voice-task zrób raport\n\nspokenAt: 2026-12-22T10:00:00.000Z');
  assert.equal(spawned[1].title, 'zrób raport');

  await assert.rejects(spawnTask({ peerId: 'nope', title: 't', brief: 'b' }), /no such peer/);
});

test('brain memory: reused for 12 h across restarts, per folder; a corrupt file is empty', () => {
  const file = path.join(tmpDir(), 'mobile-live-brain.json');
  let now = 1_000_000;
  const memory = createBrainMemory(file, () => now);
  assert.equal(memory.get('/a'), undefined);
  memory.remember('/a', 's1');
  now += 11 * 3_600_000;
  memory.remember('/a', 's1');                                   // seeing it again does not extend it
  assert.equal(createBrainMemory(file, () => now).get('/a'), 's1');
  assert.equal(memory.get('/b'), undefined);
  now += 3_600_000;
  assert.equal(memory.get('/a'), undefined);
  fs.writeFileSync(file, '{nope');
  assert.equal(memory.get('/a'), undefined);
  memory.remember('/a', 's2');
  assert.equal(memory.get('/a'), 's2');
});

test('withBrainMemory records the session and forgets a resumed one that never comes up', async () => {
  const memory = createBrainMemory(path.join(tmpDir(), 'b.json'), () => 5);
  let warm: VoiceBrain['warm'] = async () => ({ sessionId: 's1', bootMs: 1 });
  let events: BrainEvent[] = [];
  const inner: VoiceBrain = {
    warm: () => warm(), stop: async () => {}, sessionId: 's1',
    ask: (_t, on) => { events.forEach(on); return { id: 't', cancel() {}, done: Promise.resolve({ text: '', isError: false }) }; },
  };
  const first = withBrainMemory(inner, memory, '/a', undefined);
  await first.warm();
  assert.equal(memory.get('/a'), 's1');
  assert.equal(first.sessionId, 's1');

  // A failed turn on a session that did come up keeps it.
  const seen: string[] = [];
  events = [{ type: 'failed', error: 'rate limit' }];
  first.ask('x', (e) => seen.push(e.type));
  assert.deepEqual([seen, memory.get('/a')], [['failed'], 's1']);

  warm = async () => { throw new Error('no conversation found'); };
  await assert.rejects(withBrainMemory(inner, memory, '/a', 's1').warm(), /no conversation/);
  assert.equal(memory.get('/a'), undefined);

  events = [{ type: 'ready', sessionId: 's2', model: 'm', bootMs: 1 }];
  withBrainMemory(inner, memory, '/a', undefined).ask('x', () => {});
  assert.equal(memory.get('/a'), 's2');
});
