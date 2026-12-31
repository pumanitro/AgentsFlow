// The background start of a forked chat, driven with a fake CLI: no test here
// may launch a real `claude`.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Conversation } from '../shared/types';
import { forkBackgroundArgs, startForkInBackground, type ForkBackgroundDeps, type ForkBackgroundOpts } from './fork-background';

const SRC = '4359c196-800c-4c31-9e63-16edfeb8f45d';
const NEW = 'ab12cd34-0000-4000-8000-000000000001';

function copy(over: Partial<Conversation> = {}): Conversation {
  return {
    id: 'c-copy', sessionId: 'pre-assigned', daemonShort: '', sessionName: '',
    directoryId: 'd1', directoryPath: '/Users/demo/arrow', displayName: 'arrow',
    title: 'V2 · Fix the parser', description: 'forked copy — open the chat to continue', pinned: true, attachments: [],
    state: 'idle', status: 'idle', intent: '', createdAt: '2026-12-28T09:00:00.000Z', lastPrompt: 'old', forkFromSessionId: SRC,
    ...over,
  };
}

function setup(over: Partial<ForkBackgroundDeps> = {}) {
  const order: string[] = [];
  const dispatched: ForkBackgroundOpts[] = [];
  const patches: { id: string; patch: Partial<Conversation> }[] = [];
  const logs: unknown[] = [];
  const deps: ForkBackgroundDeps = {
    updateConversation: (id, patch) => { order.push('update'); patches.push({ id, patch }); },
    dispatch: async (o) => { order.push('dispatch'); dispatched.push(o); return { daemonShort: 'ab12cd34', raw: 'backgrounded · ab12cd34', code: 0 }; },
    resolveSession: async (short) => { order.push(`resolve ${short}`); return { sessionId: NEW }; },
    peerAwareness: () => ({ mcpConfigPath: '/tmp/mcp.json', appendSystemPrompt: 'peers' }),
    ensureTrusted: async (cwd) => { order.push(`trust ${cwd}`); },
    onStarted: () => { order.push('started'); },
    log: (message, detail) => { logs.push([message, detail]); },
    ...over,
  };
  return { deps, order, dispatched, patches, logs };
}

describe('startForkInBackground', () => {
  test('trusts, dispatches, resolves, saves the row and reports, in that order', async () => {
    const t = setup();
    const conv = copy({ model: 'opus' });
    assert.deepEqual(await startForkInBackground(conv, 'try it another way', t.deps), { sessionId: NEW, daemonShort: 'ab12cd34' });
    assert.deepEqual(t.order, ['trust /Users/demo/arrow', 'dispatch', 'resolve ab12cd34', 'update', 'started']);
    assert.deepEqual(t.dispatched, [{
      sourceSessionId: SRC, cwd: '/Users/demo/arrow', prompt: 'try it another way',
      mcpConfigPath: '/tmp/mcp.json', appendSystemPrompt: 'peers', model: 'opus', peerDir: '/Users/demo/arrow',
    }]);
    // Exactly these fields: forkFromSessionId is not in the patch, so it stays on the row.
    assert.deepEqual(t.patches, [{ id: 'c-copy', patch: {
      sessionId: NEW, daemonShort: 'ab12cd34', state: 'starting', status: '', description: 'starting…', lastPrompt: 'try it another way', model: 'opus',
    } }]);
  });

  test('a copy on the default model gets no model on its row', async () => {
    const t = setup();
    await startForkInBackground(copy(), 'go', t.deps);
    assert.equal('model' in t.patches[0].patch, false);
  });

  test('never logs the prompt', async () => {
    const t = setup();
    await startForkInBackground(copy(), 'a very private sentence', t.deps);
    assert.ok(!JSON.stringify(t.logs).includes('private'));
  });

  test('a trust failure does not stop the start', async () => {
    const t = setup({ ensureTrusted: async () => { throw new Error('config locked'); } });
    assert.equal((await startForkInBackground(copy(), 'go', t.deps)).sessionId, NEW);
  });

  for (const [name, over, message] of [
    ['a chat that is not a copy', { forkFromSessionId: undefined }, /not a copy/i],
    ['a Codex chat', { provider: 'codex' }, /codex/i],
    ['a chat on a remote computer', { host: 'gpu-box' }, /remote computer/i],
  ] as [string, Partial<Conversation>, RegExp][]) {
    test(`refuses ${name} before touching anything`, async () => {
      const t = setup();
      await assert.rejects(startForkInBackground(copy(over), 'go', t.deps), message);
      assert.deepEqual(t.order, []);
    });
  }

  for (const [name, result, message] of [
    ['the first non-empty output line', { daemonShort: null, raw: '\n  \n  No conversation found with that id  \nmore', code: 1 }, 'No conversation found with that id'],
    ['the exit code when there is no output', { daemonShort: null, raw: ' \n\n', code: 143 }, 'claude exited 143'],
  ] as [string, { daemonShort: null; raw: string; code: number }, string][]) {
    test(`a start that backgrounds nothing fails with ${name} and leaves the row alone`, async () => {
      const t = setup({ dispatch: async () => result });
      await assert.rejects(startForkInBackground(copy(), 'go', t.deps), { message });
      assert.deepEqual(t.patches, []);
      assert.ok(!t.order.includes('started'));
    });
  }

  test('a session that cannot be found fails and leaves the row alone', async () => {
    const t = setup({ resolveSession: async () => null });
    await assert.rejects(startForkInBackground(copy(), 'go', t.deps), { message: 'The copy started but its session could not be found' });
    assert.deepEqual(t.patches, []);
    assert.ok(!t.order.includes('started'));
  });
});

describe('forkBackgroundArgs', () => {
  test('the bare form, prompt last', () => {
    assert.deepEqual(forkBackgroundArgs({ sourceSessionId: SRC, cwd: '/p', prompt: 'hello there' }),
      ['--bg', '--resume', SRC, '--fork-session', '--permission-mode', 'bypassPermissions', 'hello there']);
  });
  test('every option, in the contract order; cwd and peerDir are not arguments', () => {
    assert.deepEqual(
      forkBackgroundArgs({ sourceSessionId: SRC, cwd: '/p', peerDir: '/q', prompt: 'hi', model: 'haiku', mcpConfigPath: '/m.json', appendSystemPrompt: 'sys' }),
      ['--bg', '--resume', SRC, '--fork-session', '--permission-mode', 'bypassPermissions', '--model', 'haiku', '--mcp-config', '/m.json', '--append-system-prompt', 'sys', 'hi']);
  });
});
