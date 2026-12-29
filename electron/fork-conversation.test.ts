// Forking a chat: the Fork button's logic and the fork_conversation MCP tool
// are one function, driven here against an in-memory store. The last block
// pins the wiring in main.ts, which cannot be loaded under `node --test`.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import type { Conversation } from '../shared/types';
import {
  FORK_DEDUPE_WINDOW_MS, ForkRefused, forkConversation, forkConversationEnvelope,
  type ForkEnvelopeDeps,
} from './fork-conversation';

const T0 = Date.parse('2026-12-25T10:00:00.000Z');
const SRC_SESSION = '4359c196-800c-4c31-9e63-16edfeb8f45d';

function conv(over: Partial<Conversation> = {}): Conversation {
  return {
    id: 'c-src', sessionId: SRC_SESSION, daemonShort: 'abc123', sessionName: 'fix-parser',
    directoryId: 'd1', directoryPath: '/Users/demo/arrow', displayName: 'arrow',
    title: 'Fix the parser', description: 'working', pinned: true, attachments: ['/Users/demo/a.png'],
    state: 'working', status: 'working', intent: 'fix it', createdAt: '2026-12-24T09:00:00.000Z',
    lastPrompt: 'fix the parser', chatKind: 'chat',
    ...over,
  };
}

function setup(initial: Conversation[] = [conv()]) {
  let convs = [...initial];
  let n = 0;
  let clock = T0;
  const calls = { added: [] as { id: string; after: string }[], onAdded: 0, shown: [] as string[], snapshots: [] as string[], logs: [] as string[] };
  const onDisk = new Set<string>();
  let window = true;
  const deps: ForkEnvelopeDeps = {
    getConversations: () => convs,
    addConversation: (c, opts) => { convs = [c, ...convs]; calls.added.push({ id: c.id, after: opts.afterConversationId }); },
    transcriptExists: (_cwd, sessionId) => onDisk.has(sessionId),
    chatKindOf: (c) => c.chatKind ?? 'chat',
    // What CodexAgents.load does on a forked row: thread/fork, then the new thread id on the row.
    codexSnapshot: async (id) => { calls.snapshots.push(id); convs = convs.map((c) => (c.id === id ? { ...c, sessionId: `thread-of-${id}` } : c)); },
    onAdded: () => { calls.onAdded += 1; },
    newId: () => `id-${++n}`,
    now: () => clock,
    log: (message) => { calls.logs.push(message); },
    show: (c) => { if (!window) return false; calls.shown.push(c.id); return true; },
  };
  return {
    deps, calls, onDisk,
    get: (id: string) => convs.find((c) => c.id === id)!,
    all: () => convs,
    tick: (ms: number) => { clock += ms; },
    closeWindow: () => { window = false; },
  };
}

async function refused(run: Promise<unknown>): Promise<ForkRefused> {
  try { await run; } catch (err) { assert.ok(err instanceof ForkRefused, `expected a ForkRefused, got ${String(err)}`); return err; }
  throw new Error('expected the fork to be refused');
}

describe('forkConversation (the Fork button)', () => {
  test('a Claude chat: a pinned, idle row below its source with a pre-assigned session id', async () => {
    const s = setup();
    const r = await forkConversation('c-src', s.deps);
    assert.deepEqual(r, { conversationId: 'id-1', reused: false });
    assert.deepEqual(s.get('id-1'), {
      id: 'id-1', sessionId: 'id-2', daemonShort: '', sessionName: '',
      directoryId: 'd1', directoryPath: '/Users/demo/arrow', displayName: 'arrow',
      title: 'V2 · Fix the parser', description: 'forked copy — open the chat to continue',
      pinned: true, attachments: [], state: 'idle', status: 'idle', intent: 'fix it',
      createdAt: '2026-12-25T10:00:00.000Z', lastPrompt: 'fix the parser',
      forkFromSessionId: SRC_SESSION, chatKind: 'chat',
    });
    assert.deepEqual(s.calls.added, [{ id: 'id-1', after: 'c-src' }]);
    assert.equal(s.calls.onAdded, 1);
    assert.deepEqual(s.calls.snapshots, [], 'a Claude fork is materialized on first attach, not here');
    assert.deepEqual(s.calls.logs, ['forked conversation']);
    assert.deepEqual(s.get('c-src'), conv(), 'the source is untouched');
  });

  test('re-forking bumps the version, and an untitled chat falls back to its description', async () => {
    const s = setup([conv({ title: 'V2 · Fix the parser' }), conv({ id: 'c-blank', sessionId: 's-blank', title: '', description: 'draft' })]);
    assert.equal(s.get((await forkConversation('c-src', s.deps)).conversationId).title, 'V3 · Fix the parser');
    assert.equal(s.get((await forkConversation('c-blank', s.deps)).conversationId).title, 'V2 · draft');
  });

  test('a fork of a routine chat is still a routine chat', async () => {
    const s = setup([conv({ chatKind: 'routine' })]);
    assert.equal(s.get((await forkConversation('c-src', s.deps)).conversationId).chatKind, 'routine');
  });

  test('a second fork inside the window returns the un-opened one; later, or once opened, it mints', async () => {
    const s = setup();
    const first = await forkConversation('c-src', s.deps);
    s.tick(FORK_DEDUPE_WINDOW_MS - 1);
    assert.deepEqual(await forkConversation('c-src', s.deps), { conversationId: first.conversationId, reused: true });
    assert.equal(s.calls.added.length, 1);
    assert.equal(s.calls.logs[1], 'reusing existing un-opened fork instead of creating another');
    // Opened in the meantime: its transcript exists, so the next click is a real second branch.
    s.onDisk.add(s.get(first.conversationId).sessionId);
    const second = await forkConversation('c-src', s.deps);
    assert.equal(second.reused, false);
    assert.notEqual(second.conversationId, first.conversationId);
    // Past the window an un-opened fork no longer absorbs the click.
    s.tick(FORK_DEDUPE_WINDOW_MS + 1);
    assert.equal((await forkConversation('c-src', s.deps)).reused, false);
    assert.equal(s.calls.added.length, 3);
  });

  test('a Codex chat forks onto Codex: the row copies the source and its thread is loaded at once', async () => {
    const s = setup([conv({ provider: 'codex', model: 'gpt-5', sessionId: 'thread-src', lastResult: 'done', delegatedByConversationId: 'c-parent', unpinnedAt: '2026-12-24T12:00:00.000Z', pinned: false })]);
    const r = await forkConversation('c-src', s.deps);
    assert.deepEqual(r, { conversationId: 'id-1', reused: false });
    assert.deepEqual(s.calls.snapshots, ['id-1']);
    assert.deepEqual(s.calls.added, [{ id: 'id-1', after: 'c-src' }]);
    const fork = s.get('id-1');
    assert.equal(fork.provider, 'codex');
    assert.equal(fork.model, 'gpt-5');
    assert.equal(fork.forkFromSessionId, 'thread-src');
    assert.equal(fork.sessionId, 'thread-of-id-1');
    assert.equal(fork.title, 'V2 · Fix the parser');
    assert.equal(fork.description, 'Forked copy');
    assert.equal(fork.pinned, true);
    assert.equal(fork.lastResult, '');
    assert.equal(fork.delegatedByConversationId, undefined);
    assert.equal(fork.unpinnedAt, undefined);
    assert.equal(fork.createdAt, '2026-12-25T10:00:00.000Z');
  });

  test('refusals keep the exact text the Fork button shows', async () => {
    const s = setup([conv(), conv({ id: 'c-new', sessionId: '' }), conv({ id: 'c-remote', sessionId: 's-r', host: 'demo@box' })]);
    const missing = await refused(forkConversation('nope', s.deps));
    assert.equal(missing.reason, 'not_found');
    assert.equal(missing.message, 'conversation nope not found');
    const unstarted = await refused(forkConversation('c-new', s.deps));
    assert.equal(unstarted.reason, 'no_session');
    assert.equal(unstarted.message, 'source session has no sessionId yet — nothing to fork');
    const remote = await refused(forkConversation('c-remote', s.deps));
    assert.equal(remote.reason, 'remote');
    assert.equal(remote.message, 'Forking is not available on remote peers yet');
    // Electron puts `${err}` in the IPC error the renderer shows; it must still read "Error: …".
    assert.equal(String(remote), 'Error: Forking is not available on remote peers yet');
    assert.equal(s.all().length, 3, 'a refusal adds nothing');
    assert.equal(s.calls.onAdded, 0);
  });
});

describe('fork_conversation (MCP tool)', () => {
  test('happy path: a local chat by conversation id, created in the background', async () => {
    const s = setup();
    const env = await forkConversationEnvelope({ conversationId: 'c-src' }, 'c-caller', s.deps);
    assert.deepEqual(env, {
      status: 'success',
      conversationId: 'id-1',
      sessionId: 'id-2',
      title: 'V2 · Fix the parser',
      directory: 'arrow',
      directoryPath: '/Users/demo/arrow',
      provider: 'claude',
      forkedFrom: { conversationId: 'c-src', sessionId: SRC_SESSION, title: 'Fix the parser' },
      reused: false,
      focused: false,
      note: 'The fork is a pinned chat directly below the original, which is untouched. It was created in the background: Peers Flow did not switch to it or raise its window. Its history is copied from the original when the chat is first opened.',
    });
    assert.deepEqual(s.calls.shown, [], 'the window must be left alone by default');
    assert.deepEqual(s.calls.added, [{ id: 'id-1', after: 'c-src' }]);
  });

  test('the row it makes is the Fork button\'s row', async () => {
    const viaTool = setup();
    const viaButton = setup();
    const env = await forkConversationEnvelope({ conversationId: 'c-src' }, '', viaTool.deps);
    const r = await forkConversation('c-src', viaButton.deps);
    assert.deepEqual(viaTool.get(String(env.conversationId)), viaButton.get(r.conversationId));
  });

  test('focus: only `true` shows the fork; false and omitted never touch the window', async () => {
    const s = setup([conv(), conv({ id: 'c-2', sessionId: 's-2' }), conv({ id: 'c-3', sessionId: 's-3' })]);
    const quiet = await forkConversationEnvelope({ conversationId: 'c-src', focus: false }, '', s.deps);
    assert.equal(quiet.focused, false);
    const omitted = await forkConversationEnvelope({ conversationId: 'c-2' }, '', s.deps);
    assert.equal(omitted.focused, false);
    assert.deepEqual(s.calls.shown, []);
    const shown = await forkConversationEnvelope({ conversationId: 'c-3', focus: true }, '', s.deps);
    assert.equal(shown.focused, true);
    assert.deepEqual(s.calls.shown, [String(shown.conversationId)]);
    assert.match(String(shown.note), /Peers Flow switched to it\./);
  });

  test('focus: true with no window still forks and says it could not be shown', async () => {
    const s = setup();
    s.closeWindow();
    const env = await forkConversationEnvelope({ conversationId: 'c-src', focus: true }, '', s.deps);
    assert.equal(env.status, 'success');
    assert.equal(env.focused, false);
    assert.match(String(env.note), /no window to show it in/);
  });

  test('by session id, and by either id in either field', async () => {
    const s = setup([conv(), conv({ id: 'c-2', sessionId: 's-2', title: 'Other' })]);
    assert.equal(((await forkConversationEnvelope({ sessionId: 's-2' }, '', s.deps)).forkedFrom as { conversationId: string }).conversationId, 'c-2');
    s.tick(FORK_DEDUPE_WINDOW_MS + 1);
    assert.equal(((await forkConversationEnvelope({ conversationId: 's-2' }, '', s.deps)).forkedFrom as { conversationId: string }).conversationId, 'c-2');
    s.tick(FORK_DEDUPE_WINDOW_MS + 1);
    assert.equal(((await forkConversationEnvelope({ sessionId: 'c-2' }, '', s.deps)).forkedFrom as { conversationId: string }).conversationId, 'c-2');
    s.tick(FORK_DEDUPE_WINDOW_MS + 1);
    // Both, agreeing.
    assert.equal((await forkConversationEnvelope({ conversationId: 'c-2', sessionId: 's-2' }, '', s.deps)).status, 'success');
  });

  test('no id forks the calling chat; with no caller it asks for an id', async () => {
    const s = setup([conv(), conv({ id: 'c-caller', sessionId: 's-caller', title: 'Me' })]);
    const env = await forkConversationEnvelope({}, 'c-caller', s.deps);
    assert.equal(env.status, 'success');
    assert.deepEqual(env.forkedFrom, { conversationId: 'c-caller', sessionId: 's-caller', title: 'Me' });
    assert.equal(env.title, 'V2 · Me');
    for (const caller of ['', 'c-gone']) {
      const none = await forkConversationEnvelope({}, caller, s.deps);
      assert.deepEqual(none, { status: 'failure', reason: 'args', error: 'Pass `conversationId` or `sessionId`: this session is not a chat Peers Flow knows, so there is no "this chat" to fork.' });
    }
    assert.equal(s.calls.added.length, 1);
  });

  test('unknown id: a failure that names it, and nothing is added', async () => {
    const s = setup();
    const env = await forkConversationEnvelope({ conversationId: 'c-nope' }, 'c-src', s.deps);
    assert.deepEqual(env, {
      status: 'failure', reason: 'not_found',
      error: 'Unknown chat "c-nope": no conversation in Peers Flow has that conversation id or session id. Call whoami for this chat\'s own ids.',
    });
    assert.equal((await forkConversationEnvelope({ sessionId: 's-nope' }, 'c-src', s.deps)).reason, 'not_found');
    assert.equal(s.all().length, 1);
    assert.equal(s.calls.onAdded, 0);
  });

  test('a chat on a remote peer is refused, by either id and as the caller', async () => {
    const s = setup([conv({ id: 'c-remote', sessionId: 's-remote', host: 'demo@box', title: 'On the studio' })]);
    const expected = {
      status: 'failure', reason: 'remote', conversationId: 'c-remote', host: 'demo@box',
      error: 'Forking is not available on remote peers yet: "On the studio" runs on demo@box, and only chats on this Mac can be forked.',
    };
    assert.deepEqual(await forkConversationEnvelope({ conversationId: 'c-remote' }, '', s.deps), expected);
    assert.deepEqual(await forkConversationEnvelope({ sessionId: 's-remote' }, '', s.deps), expected);
    assert.deepEqual(await forkConversationEnvelope({}, 'c-remote', s.deps), expected);
    assert.deepEqual(await forkConversationEnvelope({ conversationId: 'c-remote', focus: true }, '', s.deps), expected);
    assert.equal(s.all().length, 1);
    assert.deepEqual(s.calls.shown, []);
  });

  test('a chat with no session id yet is refused', async () => {
    const s = setup([conv({ id: 'c-new', sessionId: '', title: 'Just started', state: 'starting', status: 'starting' })]);
    assert.deepEqual(await forkConversationEnvelope({ conversationId: 'c-new' }, '', s.deps), {
      status: 'failure', reason: 'no_session', conversationId: 'c-new',
      error: '"Just started" has no session id yet (it has not started, or is still starting), so there is nothing to fork. Try again once it has run its first turn.',
    });
    assert.equal(s.all().length, 1);
  });

  test('a Codex chat forks like the button does and reports its new thread id', async () => {
    const s = setup([conv({ provider: 'codex', sessionId: 'thread-src' })]);
    const env = await forkConversationEnvelope({ conversationId: 'c-src' }, '', s.deps);
    assert.equal(env.status, 'success');
    assert.equal(env.provider, 'codex');
    assert.equal(env.sessionId, 'thread-of-id-1');
    assert.deepEqual(s.calls.snapshots, ['id-1']);
    assert.doesNotMatch(String(env.note), /first opened/);
  });

  test('a Codex chat that has not run a turn has no thread, so it is refused like the button', async () => {
    const s = setup([conv({ provider: 'codex', sessionId: '', title: 'Fresh Codex' })]);
    const env = await forkConversationEnvelope({ conversationId: 'c-src' }, '', s.deps);
    assert.equal(env.reason, 'no_session');
    assert.deepEqual(s.calls.snapshots, []);
  });

  test('a Codex fork whose thread cannot be loaded is a failure, not a throw', async () => {
    const s = setup([conv({ provider: 'codex', sessionId: 'thread-src' })]);
    s.deps.codexSnapshot = async () => { throw new Error('Codex app-server is not running'); };
    assert.deepEqual(await forkConversationEnvelope({ conversationId: 'c-src' }, '', s.deps), {
      status: 'failure', reason: 'error', conversationId: 'c-src',
      error: 'Could not fork "Fix the parser": Codex app-server is not running',
    });
  });

  test('a repeat inside the dedupe window says so with reused: true', async () => {
    const s = setup();
    const first = await forkConversationEnvelope({ conversationId: 'c-src' }, '', s.deps);
    const again = await forkConversationEnvelope({ conversationId: 'c-src' }, '', s.deps);
    assert.equal(again.conversationId, first.conversationId);
    assert.equal(again.sessionId, first.sessionId);
    assert.equal(again.reused, true);
    assert.match(String(again.note), /^An un-opened fork of this chat made in the last 30 seconds was returned instead of a duplicate\./);
    assert.equal(s.calls.added.length, 1);
  });

  test('bad argument shapes are refused before anything is looked up', async () => {
    const s = setup();
    assert.deepEqual(await forkConversationEnvelope({ conversationId: 7 }, 'c-src', s.deps), { status: 'failure', reason: 'args', error: '`conversationId` must be a string.' });
    assert.deepEqual(await forkConversationEnvelope({ sessionId: {} }, 'c-src', s.deps), { status: 'failure', reason: 'args', error: '`sessionId` must be a string.' });
    assert.deepEqual(await forkConversationEnvelope({ conversationId: 'c-src', focus: 'yes' }, 'c-src', s.deps), { status: 'failure', reason: 'args', error: '`focus` must be a boolean.' });
    assert.equal(s.all().length, 1);
  });

  test('a blank id is an error, never a silent fork of the calling chat; null counts as left out', async () => {
    const s = setup();
    for (const args of [{ conversationId: '' }, { conversationId: '   ' }]) {
      assert.deepEqual(await forkConversationEnvelope(args, 'c-src', s.deps), { status: 'failure', reason: 'args', error: '`conversationId` is empty. Leave both ids out to fork the chat that is calling.' });
    }
    assert.deepEqual(await forkConversationEnvelope({ sessionId: '' }, 'c-src', s.deps), { status: 'failure', reason: 'args', error: '`sessionId` is empty. Leave both ids out to fork the chat that is calling.' });
    assert.equal(s.all().length, 1);
    const env = await forkConversationEnvelope({ conversationId: null, sessionId: null, focus: null }, 'c-src', s.deps);
    assert.equal(env.status, 'success');
    assert.equal((env.forkedFrom as { conversationId: string }).conversationId, 'c-src');
    assert.equal(env.focused, false);
    assert.deepEqual(s.calls.shown, []);
  });

  test('two ids that name different chats, and a session id several chats share', async () => {
    const s = setup([conv(), conv({ id: 'c-2', sessionId: 's-2' }), conv({ id: 'c-twin-a', sessionId: 's-twin', title: 'A' }), conv({ id: 'c-twin-b', sessionId: 's-twin', title: 'B' })]);
    assert.deepEqual(await forkConversationEnvelope({ conversationId: 'c-src', sessionId: 's-2' }, '', s.deps), {
      status: 'failure', reason: 'args', error: '`conversationId` and `sessionId` name two different chats. Pass only one of them.',
    });
    const twins = await forkConversationEnvelope({ sessionId: 's-twin' }, '', s.deps);
    assert.equal(twins.reason, 'ambiguous');
    assert.deepEqual((twins.candidates as { conversationId: string }[]).map((c) => c.conversationId), ['c-twin-a', 'c-twin-b']);
    assert.equal(s.all().length, 4);
  });
});

// main.ts imports electron, so it cannot run here. What can be pinned is that it
// holds no fork logic of its own: the button's IPC and the MCP handler both go
// through this module, with one shared set of dependencies.
describe('main.ts wiring', () => {
  // Compiled tests run from <out>/electron/electron; the sources are three up.
  const main = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'electron', 'main.ts'), 'utf8');

  test('the Fork button\'s IPC handler calls the shared forkConversation', () => {
    assert.match(main, /import \{ forkConversation as forkConversationShared, forkConversationEnvelope, type ForkEnvelopeDeps \} from '\.\/fork-conversation';/);
    assert.match(main, /async function forkConversation\(conversationId: string\): Promise<\{ conversationId: string \}> \{\n {2}const fork = await forkConversationShared\(conversationId, forkDeps\);\n {2}return \{ conversationId: fork\.conversationId \};\n\}/);
    assert.match(main, /ipcMain\.handle\('convs:fork', \(_e, conversationId: string\) => forkConversation\(conversationId\)\);/);
    // "Fork to" for the provider the chat is already on is the same fork.
    assert.match(main, /if \(from === provider\) return forkConversation\(conversationId\);/);
  });

  test('the MCP handler uses the same dependencies and is registered on the bridge', () => {
    assert.match(main, /async function handleForkConversation\(req: ForkConversationRequest\)[\s\S]{0,200}forkConversationEnvelope\(\s*\{ conversationId: req\.conversationId, sessionId: req\.sessionId, focus: req\.focus \},\s*req\.rootConversationId,\s*forkDeps,\s*\)/);
    assert.match(main, /onForkConversation: handleForkConversation,/);
  });

  test('main.ts builds no fork row itself', () => {
    assert.doesNotMatch(main, /forkTitle\(/, 'the fork title is computed in fork-conversation.ts');
    assert.doesNotMatch(main, /FORK_DEDUPE_WINDOW_MS/, 'the dedupe window lives in fork-conversation.ts');
    assert.doesNotMatch(main, /forkFromSessionId: src\.sessionId/, 'a fork row is built in fork-conversation.ts only');
  });
});
