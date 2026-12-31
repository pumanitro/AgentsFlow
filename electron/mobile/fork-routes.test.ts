// Forking from the phone (contracts C2 "Routes" and C3), against a fake server
// and an in-memory list of chats. No `claude` process is ever started here.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Conversation } from '../../shared/types';
import type { ConversationSummary } from '../../shared/mobile';
import type { ApiContext, DeviceRecord, GatewayDeps, RouteCtx, RouteHandler, SendProgressInput } from './types';
import { ForkRefused, type ForkRefusal } from '../fork-conversation';
import { HttpError } from './server';
import { decorateForkSummary, isPendingFork, maybeStartPendingFork, registerForkRoutes, transcriptFor } from './fork-routes';

const ROUTE = 'POST /conversations/:id/fork';
const NEWER = 'Forking needs a newer Peers Flow on the Mac';
const device = { id: 'dev1', name: 'phone', scopes: ['view', 'talk'] } as unknown as DeviceRecord;

function conv(id: string, over: Partial<Conversation> = {}): Conversation {
  return {
    id, sessionId: `s-${id}`, daemonShort: `d-${id}`, sessionName: '', directoryId: 'a', directoryPath: '/p/a', displayName: 'a',
    title: `Title ${id}`, description: '', pinned: true, attachments: [], state: 'working', status: 'working', intent: '',
    createdAt: '2026-12-28T09:00:00.000Z', lastPrompt: '', ...over,
  };
}
const copyOf = (src: string, over: Partial<Conversation> = {}): Conversation =>
  conv('copy', { daemonShort: '', state: 'idle', status: 'idle', title: `V2 · Title ${src}`, forkFromSessionId: `s-${src}`, ...over });
const summary = (c: Conversation): ConversationSummary => ({ id: c.id, title: c.title } as ConversationSummary);

function setup(convs: Conversation[], over: Partial<GatewayDeps> = {}) {
  const routes = new Map<string, { scope: string; handler: RouteHandler }>();
  const idem = new Map<string, unknown>();
  const logs: { msg: string; data?: Record<string, unknown> }[] = [];
  const progress: { deviceId?: string; p: SendProgressInput }[] = [];
  const forked: string[] = [];
  const lookups: [string, string][] = [];
  const files = new Map<string, string>();   // sessionId → transcript
  const deps = {
    store: { getConversations: () => convs, getConversation: (id: string) => convs.find((c) => c.id === id) ?? null },
    findTranscript: (cwd: string, sessionId: string) => { lookups.push([cwd, sessionId]); return files.get(sessionId) ?? null; },
    fork: async (id: string) => {
      forked.push(id);
      const src = convs.find((c) => c.id === id)!;
      convs.push(conv(`copy-${forked.length}`, { title: `V2 · ${src.title}`, forkFromSessionId: src.sessionId }));
      return { conversationId: `copy-${forked.length}`, reused: false };
    },
    log: (msg: string, data?: Record<string, unknown>) => { logs.push({ msg, data }); },
    ...over,
  } as unknown as GatewayDeps;
  const ctx = {
    deps,
    server: { addRoute: (m: string, p: string, scope: string, handler: RouteHandler) => { routes.set(`${m} ${p}`, { scope, handler }); } },
    idem: { get: (k: string) => idem.get(k), set: (k: string, v: unknown) => { idem.set(k, v); }, flushSync: () => {} },
    progress: (deviceId: string | undefined, p: SendProgressInput) => { progress.push({ deviceId, p }); },
  } as unknown as ApiContext;
  registerForkRoutes(ctx);
  const fork = async (id: string, body: unknown): Promise<any> => {
    const r = routes.get(ROUTE);
    assert.ok(r, `no route ${ROUTE}`);
    return r.handler({ device, params: { id }, query: new URLSearchParams(), body, ip: '', devMode: true, headers: {} } as RouteCtx);
  };
  return { ctx, deps, routes, idem, logs, progress, forked, lookups, files, fork };
}

const isHttp = (status: number, code: string, message?: string) => (e: unknown): boolean => {
  assert.ok(e instanceof HttpError, `expected an HttpError, got ${String(e)}`);
  assert.deepEqual([e.status, e.code], [status, code]);
  if (message) assert.equal(e.message, message);
  return true;
};

function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((r) => { open = r; });
  return { promise, open };
}

describe('POST /conversations/:id/fork', () => {
  test('forks, answers with the title from the store, and logs', async () => {
    const t = setup([conv('c1')]);
    assert.deepEqual(await t.fork('c1', { clientId: 'k1' }), { conversationId: 'copy-1', title: 'V2 · Title c1' });
    assert.equal(t.routes.get(ROUTE)!.scope, 'talk');
    assert.deepEqual(t.forked, ['c1']);
    assert.deepEqual(t.logs, [{ msg: 'fork', data: { deviceId: 'dev1', conversationId: 'c1', ok: true, reused: false } }]);
  });

  test('says when an unopened copy was handed back', async () => {
    const t = setup([conv('c1'), copyOf('c1')], { fork: async () => ({ conversationId: 'copy', reused: true }) });
    assert.deepEqual(await t.fork('c1', { clientId: 'k1' }), { conversationId: 'copy', title: 'V2 · Title c1', reused: true });
    assert.equal(t.logs[0].data!.reused, true);
  });

  test('400 for a bad body or clientId', async () => {
    const t = setup([conv('c1')]);
    for (const body of [undefined, null, 'x', [], {}, { clientId: '' }, { clientId: 7 }, { clientId: 'k'.repeat(81) }]) {
      await assert.rejects(t.fork('c1', body), isHttp(400, 'bad_request'));
    }
    assert.deepEqual(t.forked, []);
    await t.fork('c1', { clientId: 'k'.repeat(80) });
  });

  test('404 for an unknown chat', async () => {
    await assert.rejects(setup([]).fork('nope', { clientId: 'k' }), isHttp(404, 'not_found'));
  });

  test('503 for a Codex chat, and for a Mac without the fork logic', async () => {
    const t = setup([conv('c1', { provider: 'codex' })]);
    await assert.rejects(t.fork('c1', { clientId: 'k' }), isHttp(503, 'unavailable', 'Codex chats are read-only on the phone for now'));
    assert.deepEqual(t.forked, []);
    await assert.rejects(setup([conv('c1')], { fork: undefined }).fork('c1', { clientId: 'k' }), isHttp(503, 'unavailable', NEWER));
  });

  for (const [reason, status, code, message] of [
    ['not_found', 404, 'not_found', undefined],
    ['no_session', 409, 'conflict', 'This chat has not started yet, so there is nothing to copy'],
    ['remote', 409, 'conflict', 'Chats on a remote computer cannot be forked yet'],
  ] as [ForkRefusal, number, string, string | undefined][]) {
    test(`ForkRefused ${reason} becomes ${status}`, async () => {
      const t = setup([conv('c1')], { fork: async () => { throw new ForkRefused(reason, 'internal wording'); } });
      await assert.rejects(t.fork('c1', { clientId: 'k' }), isHttp(status, code, message));
      assert.equal(t.logs[0].data!.ok, false);
    });
  }

  test('any other failure leaves as an HttpError too, and stays retryable', async () => {
    let fail = true;
    const t = setup([conv('c1'), copyOf('c1')], { fork: async () => { if (fail) throw new Error('disk full'); return { conversationId: 'copy', reused: false }; } });
    await assert.rejects(t.fork('c1', { clientId: 'k' }), isHttp(503, 'unavailable', 'disk full'));
    fail = false;
    assert.deepEqual(await t.fork('c1', { clientId: 'k' }), { conversationId: 'copy', title: 'V2 · Title c1' });
  });

  test('the same clientId forks once and answers duplicate', async () => {
    const t = setup([conv('c1')]);
    const first = await t.fork('c1', { clientId: 'k1' });
    assert.deepEqual(await t.fork('c1', { clientId: 'k1' }), { ...first, duplicate: true });
    assert.deepEqual(t.forked, ['c1']);
    assert.deepEqual(t.idem.get('fork:k1'), first);
    assert.equal((await t.fork('c1', { clientId: 'k2' })).conversationId, 'copy-2');
  });

  test('a retry while the first is still running joins it', async () => {
    const g = gate();
    let n = 0;
    const t = setup([conv('c1'), copyOf('c1')], { fork: async () => { n++; await g.promise; return { conversationId: 'copy', reused: false }; } });
    const both = Promise.all([t.fork('c1', { clientId: 'k1' }), t.fork('c1', { clientId: 'k1' })]);
    g.open();
    const [a, b] = await both;
    assert.equal(n, 1);
    assert.deepEqual(b, { ...a, duplicate: true });
  });
});

describe('isPendingFork', () => {
  test('true only for a local Claude copy that never ran', () => {
    assert.equal(isPendingFork(copyOf('c1')), true);
    for (const over of [
      { forkFromSessionId: undefined }, { provider: 'codex' }, { host: 'gpu-box' }, { daemonShort: 'abc123' }, { state: 'working' }, { status: 'working' }, { status: '' },
    ] as Partial<Conversation>[]) assert.equal(isPendingFork(copyOf('c1', over)), false, JSON.stringify(over));
  });
});

describe('transcriptFor', () => {
  test('own transcript, else the original for a copy, else null', () => {
    const t = setup([]);
    t.files.set('s-c1', '/t/original.jsonl');
    assert.equal(transcriptFor(t.ctx, copyOf('c1')), '/t/original.jsonl');
    t.files.set('s-copy', '/t/own.jsonl');
    assert.equal(transcriptFor(t.ctx, copyOf('c1')), '/t/own.jsonl');
    assert.equal(transcriptFor(t.ctx, copyOf('gone', { sessionId: 's-none' })), null);
    assert.equal(transcriptFor(t.ctx, conv('c2')), null);
  });
  test('no session id is never looked up; a worktree chat is looked up in its worktree', () => {
    const t = setup([]);
    assert.equal(transcriptFor(t.ctx, conv('c2', { sessionId: '' })), null);
    assert.deepEqual(t.lookups, []);
    transcriptFor(t.ctx, conv('c2', { worktreePath: '/p/a/wt' }));
    assert.deepEqual(t.lookups, [['/p/a/wt', 's-c2']]);
  });
});

describe('decorateForkSummary', () => {
  test('a pending copy carries pendingFork and forkOf', () => {
    const c = copyOf('c1');
    const t = setup([conv('c1'), c]);
    assert.deepEqual(decorateForkSummary(t.ctx, c, summary(c)), { ...summary(c), forkOf: 'c1', pendingFork: true });
    assert.deepEqual(t.lookups, [], 'the 5-second sweep must not touch files');
  });
  test('a started copy keeps forkOf only; without the original there is no forkOf', () => {
    const started = copyOf('c1', { daemonShort: 'abc', state: 'working', status: '' });
    const t = setup([conv('c1'), started]);
    assert.deepEqual(decorateForkSummary(t.ctx, started, summary(started)), { ...summary(started), forkOf: 'c1' });
    const orphan = copyOf('gone');
    assert.deepEqual(decorateForkSummary(t.ctx, orphan, summary(orphan)), { ...summary(orphan), pendingFork: true });
  });
  test('an ordinary chat is unchanged and costs no look through the list', () => {
    const c = conv('c1');
    const t = setup([c]);
    t.deps.store.getConversations = () => { throw new Error('must not be read'); };
    assert.deepEqual(decorateForkSummary(t.ctx, c, summary(c)), summary(c));
  });
});

describe('maybeStartPendingFork', () => {
  const o = { deviceId: 'dev1', clientId: 'k1', op: 'reply' as const };

  test('starts the copy with the text and announces it first', async () => {
    const c = copyOf('c1');
    const started: [string, string, number][] = [];
    const t = setup([conv('c1'), c], { startFork: async (cv, text) => { started.push([cv.id, text, t.progress.length]); return { sessionId: 'n', daemonShort: 'd' }; } });
    assert.deepEqual(await maybeStartPendingFork(t.ctx, c, 'go on', o), { ok: true, via: 'fork-start' });
    assert.deepEqual(started, [['copy', 'go on', 1]]);
    assert.deepEqual(t.progress, [{ deviceId: 'dev1', p: { clientId: 'k1', op: 'reply', stage: 'starting', conversationId: 'copy' } }]);
  });

  test('null, with nothing started, for an ordinary chat and for a copy that has its own transcript', async () => {
    const t = setup([], { startFork: async () => { throw new Error('must not start'); } });
    assert.equal(await maybeStartPendingFork(t.ctx, conv('c1'), 'x', o), null);
    assert.deepEqual(t.lookups, [], 'an ordinary reply pays no extra file lookup');
    t.files.set('s-copy', '/t/own.jsonl');
    assert.equal(await maybeStartPendingFork(t.ctx, copyOf('c1'), 'x', o), null);
    assert.deepEqual(t.progress, []);
  });

  test('503 when the Mac cannot start copies', async () => {
    const t = setup([]);
    await assert.rejects(maybeStartPendingFork(t.ctx, copyOf('c1'), 'x', o), isHttp(503, 'unavailable', NEWER));
    assert.deepEqual(t.progress, []);
  });

  test('a failed start answers its first line, at most 300 characters, and can be retried', async () => {
    let error = 'No conversation found\nstack';
    let n = 0;
    const c = copyOf('c1');
    const t = setup([c], { startFork: async () => { n++; if (error) throw new Error(error); return { sessionId: 'n', daemonShort: 'd' }; } });
    assert.deepEqual(await maybeStartPendingFork(t.ctx, c, 'x', o), { ok: false, error: 'No conversation found' });
    assert.equal(isPendingFork(t.deps.store.getConversation('copy')!), true);
    error = 'e'.repeat(500);
    assert.deepEqual(await maybeStartPendingFork(t.ctx, c, 'x', o), { ok: false, error: 'e'.repeat(300) });
    error = '';
    assert.deepEqual(await maybeStartPendingFork(t.ctx, c, 'x', o), { ok: true, via: 'fork-start' });
    assert.equal(n, 3);
  });

  for (const fails of [false, true]) {
    test(`a second message during a start that ${fails ? 'fails' : 'works'} waits, then answers null`, async () => {
      const g = gate();
      let n = 0;
      const c = copyOf('c1');
      const t = setup([c], { startFork: async () => { n++; await g.promise; if (fails) throw new Error('no'); return { sessionId: 'n', daemonShort: 'd' }; } });
      const first = maybeStartPendingFork(t.ctx, c, 'one', o);
      let settled = false;
      const second = maybeStartPendingFork(t.ctx, c, 'two', { ...o, clientId: 'k2' }).then((r) => { settled = true; return r; });
      await new Promise((r) => setImmediate(r));
      assert.equal(settled, false);
      g.open();
      assert.equal((await first)!.ok, !fails);
      assert.equal(await second, null);
      assert.equal(n, 1);
      assert.equal(t.progress.length, 1);
    });
  }

  test('two different copies start side by side', async () => {
    const g = gate();
    let n = 0;
    const t = setup([], { startFork: async () => { n++; await g.promise; return { sessionId: 'n', daemonShort: 'd' }; } });
    const both = [maybeStartPendingFork(t.ctx, copyOf('c1'), 'x', o), maybeStartPendingFork(t.ctx, copyOf('c1', { id: 'copy2' }), 'x', o)];
    await new Promise((r) => setImmediate(r));
    assert.equal(n, 2);
    g.open();
    for (const r of await Promise.all(both)) assert.equal(r!.ok, true);
  });
});

describe('the model of a copy', () => {
  const o = { deviceId: 'dev1', clientId: 'k1', op: 'reply' as const };
  // What the phone shows, and what the copy is started with.
  async function modelOf(copy: Conversation, others: Conversation[]): Promise<[string | undefined, string | undefined]> {
    let started: Conversation | undefined;
    const t = setup([...others, copy], { startFork: async (c) => { started = c; return { sessionId: 'n', daemonShort: 'd' }; } });
    // toSummary copies the row's own model before the summary is decorated.
    const shown = decorateForkSummary(t.ctx, copy, { ...summary(copy), ...(copy.model ? { model: copy.model } : {}) }).model;
    await maybeStartPendingFork(t.ctx, copy, 'x', o);
    assert.equal(started?.id, 'copy');
    assert.equal(copy.model, t.deps.store.getConversation('copy')!.model);
    return [shown, started?.model];
  }

  test('a copy without a model of its own takes the original\'s', async () => {
    assert.deepEqual(await modelOf(copyOf('c1'), [conv('c1', { model: 'haiku' })]), ['haiku', 'haiku']);
  });
  test('a copy whose model was changed keeps its own', async () => {
    assert.deepEqual(await modelOf(copyOf('c1', { model: 'opus' }), [conv('c1', { model: 'haiku' })]), ['opus', 'opus']);
  });
  test('no model when the original has none or is gone', async () => {
    assert.deepEqual(await modelOf(copyOf('c1'), [conv('c1')]), [undefined, undefined]);
    assert.deepEqual(await modelOf(copyOf('c1'), []), [undefined, undefined]);
  });
  test('a started copy switched back to Default is not relabelled with the original\'s model', () => {
    const started = copyOf('c1', { daemonShort: 'abc', state: 'working', status: '' });
    const t = setup([conv('c1', { model: 'haiku' }), started]);
    assert.equal(decorateForkSummary(t.ctx, started, summary(started)).model, undefined);
  });
});
