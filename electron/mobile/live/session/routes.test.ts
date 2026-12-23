import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGatewayServer, HttpError } from '../../server';
import type { AuthService, DeviceRecord } from '../../types';
import type { LiveVoiceManager } from '../contracts';
import { registerLiveRoutes } from './routes';

/** The routes on the real gateway server; the token is the device id, `viewer` may only look. */
async function serve(over: Partial<LiveVoiceManager> = {}) {
  const seen: unknown[][] = [];
  const manager = {
    config: () => ({ available: true }),
    create: async (...a: unknown[]) => { seen.push(['create', ...a]); return { id: 's1', sdp: 'answer' }; },
    close: async (...a: unknown[]) => { seen.push(['close', ...a]); return { ok: true, usageSec: 1, costUsd: 0.1 }; },
    typed: async (...a: unknown[]) => { seen.push(['typed', ...a]); return { ok: true }; },
    status: (deviceId: string, id: string) => (deviceId === 'phone' && id === 's1' ? { id, state: 'ready' } : null),
    ...over,
  } as unknown as LiveVoiceManager;
  const auth = {
    authenticate: (h: Record<string, unknown>) => {
      const id = String(h.authorization ?? '').replace('Bearer ', '');
      return id ? { ok: true, device: { id, scopes: id === 'viewer' ? ['view'] : ['view', 'talk'] } as unknown as DeviceRecord }
        : { ok: false, status: 401, code: 'unauthorized', error: 'no token' };
    },
  } as unknown as AuthService;
  const server = createGatewayServer({ port: 0, devMode: false, auth, log: () => {}, paused: () => false });
  const logs: unknown[] = [];
  registerLiveRoutes(server, manager, (msg, data) => { logs.push([msg, data]); });
  const base = `http://127.0.0.1:${await server.listen()}/api/v1/voice/live`;
  const call = async (method: string, route: string, body?: unknown, device = 'phone'): Promise<[number, any]> => {
    const res = await fetch(base + route, {
      method, headers: { authorization: `Bearer ${device}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return [res.status, await res.json()];
  };
  return { server, seen, logs, call };
}

test('the five routes pass device, id and body on', async () => {
  const { server, seen, call } = await serve();
  try {
    assert.deepEqual(await call('GET', '/config'), [200, { available: true }]);
    assert.deepEqual(await call('POST', '/sessions', { sdp: 'v=0', clientId: 'c', source: 'hi-lisa', language: 'pl' }), [200, { id: 's1', sdp: 'answer' }]);
    assert.deepEqual(await call('GET', '/sessions/s1'), [200, { id: 's1', state: 'ready' }]);
    assert.deepEqual(await call('POST', '/sessions/s1/text', { text: ' hej ', clientId: 'c2' }), [200, { ok: true }]);
    assert.deepEqual(await call('POST', '/sessions/s1/close', {}), [200, { ok: true, usageSec: 1, costUsd: 0.1 }]);
    assert.deepEqual(seen, [
      ['create', 'phone', { sdp: 'v=0', clientId: 'c', source: 'hi-lisa', peerId: undefined, language: 'pl' }],
      ['typed', 'phone', 's1', 'hej'], ['close', 'phone', 's1', 'user'],
    ]);
  } finally { await server.close(); }
});

test('bad input is 400, a foreign session 404, a view-only phone 403, live codes stay 503', async () => {
  const { server, seen, call } = await serve({ create: async () => { throw new HttpError(503, 'unavailable', 'live:no_credits'); } });
  try {
    for (const body of [{ sdp: '', clientId: 'c' }, { sdp: ' ', clientId: 'c' }, { sdp: 'v=0' }, { sdp: 'v=0', clientId: 'c', language: 'de' }, []]) {
      const [status, err] = await call('POST', '/sessions', body);
      assert.deepEqual([status, err.code], [400, 'bad_request']);
    }
    assert.equal((await call('POST', '/sessions/s1/text', { text: '', clientId: 'c' }))[0], 400);
    assert.deepEqual((await call('GET', '/sessions/s1', undefined, 'tablet'))[1].code, 'not_found');
    assert.equal((await call('POST', '/sessions', { sdp: 'v=0', clientId: 'c' }, 'viewer'))[0], 403);
    assert.equal((await call('GET', '/config', undefined, 'viewer'))[0], 200);
    assert.deepEqual(await call('POST', '/sessions', { sdp: 'v=0', clientId: 'c' }), [503, { error: 'live:no_credits', code: 'unavailable' }]);
    assert.deepEqual(seen, []);
  } finally { await server.close(); }
});

test('the same typed line sent twice is passed on once; a failed one may be repeated; its text is not logged', async () => {
  let fail = false;
  let passed = 0;
  const { server, logs, call } = await serve({
    typed: async () => { passed++; if (fail) throw new HttpError(503, 'unavailable', 'live:provider:0:append_failed'); return { ok: true }; },
  });
  try {
    await call('POST', '/sessions/s1/text', { text: 'sekret', clientId: 'a' });
    await call('POST', '/sessions/s1/text', { text: 'sekret', clientId: 'a' });
    assert.equal(passed, 1);
    await call('POST', '/sessions/s1/text', { text: 'sekret', clientId: 'a' }, 'tablet');
    assert.equal(passed, 2, 'another phone is another line');
    fail = true;
    assert.equal((await call('POST', '/sessions/s1/text', { text: 'x', clientId: 'b' }))[0], 503);
    fail = false;
    assert.equal((await call('POST', '/sessions/s1/text', { text: 'x', clientId: 'b' }))[0], 200);
    assert.doesNotMatch(JSON.stringify(logs), /sekret/);
  } finally { await server.close(); }
});
