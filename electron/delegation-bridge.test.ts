// The bridge is the only way an MCP server (local or on a remote peer's host via
// a forwarded socket) reaches the app. A misrouted type would e.g. run a
// `list_peers` as a delegate and spawn an agent, so routing is pinned here
// against a real socket.

import { strict as assert } from 'node:assert';
import { after, before, describe, test } from 'node:test';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { startPeersBridge, type BridgeHandlers, type PeersBridge } from './delegation-bridge';

// macOS caps unix socket paths at ~104 bytes; keep it short.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfb-'));
const sock = path.join(dir, 'b.sock');

function ask(line: string): Promise<{ type: string; id: string; envelope: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const c = net.connect(sock);
    let buf = '';
    c.setEncoding('utf8');
    c.on('connect', () => c.write(`${line}\n`));
    c.on('data', (d: string) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        c.end();
        resolve(JSON.parse(buf.slice(0, nl)));
      }
    });
    c.on('error', reject);
  });
}

async function waitListening(b: PeersBridge): Promise<void> {
  for (let i = 0; i < 100 && !b.health().listening; i++) await new Promise((r) => setTimeout(r, 10));
}

describe('delegation bridge with every handler', () => {
  const seen: string[] = [];
  const handlers: BridgeHandlers = {
    onDelegate: async (r, progress) => {
      seen.push(`delegate:${r.directory}`);
      // Always offered; the bridge forwards it only to a caller that asked.
      progress({ conversationId: 'conv-d', sessionId: 's-d', directory: r.directory });
      return { status: 'success', via: 'delegate' };
    },
    onDelegationStatus: async (r) => { seen.push(`delegation_status:${r.conversationId}`); return { status: 'running', conversationId: r.conversationId }; },
    onOpenFile: async (r) => { seen.push(`open_file:${r.file}`); return { status: 'success', via: 'open_file' }; },
    onListPeers: async (r) => { seen.push(`list_peers:${r.rootConversationId}`); return { status: 'success', markdown: '# peers' }; },
    onWhoami: async (r) => { seen.push(`whoami:${r.rootConversationId}`); return { status: 'success', host: 'patryk@h', remote: true }; },
    onAddRemotePeer: async (r) => { seen.push(`add_remote_peer:${r.user}@${r.host}:${r.path}`); return { status: 'success', peer: { displayName: 'pf-peer' } }; },
    onAddLocalPeer: async (r) => { seen.push(`add_local_peer:${r.path}:${r.testOnly}`); return { status: 'success', via: 'add_local_peer' }; },
    onRemovePeer: async (r) => { seen.push(`remove_peer:${r.name}`); return { status: 'success', via: 'remove_peer' }; },
    onConnectSession: async (r) => { seen.push(`connect_session:${r.peer}:${r.sessionId}:${r.fork}:${(r.launcher ?? []).join(' ')}`); return { status: 'success', via: 'connect_session' }; },
    onForkConversation: async (r) => { seen.push(`fork_conversation:${r.rootConversationId}:${r.conversationId}:${r.sessionId}:${r.focus}`); return { status: 'success', via: 'fork_conversation' }; },
    onRoutines: async (r) => { seen.push(`routines:${r.op}:${JSON.stringify(r.args)}`); return { status: 'success', via: 'routines' }; },
    onNotify: async (r) => { seen.push(`notify:${r.rootConversationId}:${JSON.stringify(r.args)}`); return { status: 'success', via: 'notify' }; },
    onHello: async (r) => { seen.push(`hello:${r.rootConversationId}:${r.pid}:${r.startedAt}`); return { status: 'success' }; },
  };
  let bridge: PeersBridge;
  before(async () => { bridge = startPeersBridge(sock, handlers); await waitListening(bridge); });
  after(() => { bridge.stop(); });

  test('health() reports a live socket', () => {
    assert.deepEqual(bridge.health(), { socketPath: sock, listening: true, socketFileExists: true, healthy: true });
  });

  test('delegate (explicit type)', async () => {
    const r = await ask(JSON.stringify({ type: 'delegate', id: 'd1', rootConversationId: 'c', directory: 'arrow', goal: 'g', deliverable: '', timeoutMs: 1 }));
    assert.deepEqual(r, { type: 'result', id: 'd1', envelope: { status: 'success', via: 'delegate' } });
  });

  test('untyped request is still a delegate (pre-open_file protocol)', async () => {
    const r = await ask(JSON.stringify({ id: 'd2', rootConversationId: 'c', directory: 'legacy', goal: 'g', deliverable: '', timeoutMs: 1 }));
    assert.equal(r.envelope.via, 'delegate');
  });

  test('open_file', async () => {
    const r = await ask(JSON.stringify({ type: 'open_file', id: 'o1', rootConversationId: 'c', directory: '', file: 'README.md' }));
    assert.deepEqual(r, { type: 'result', id: 'o1', envelope: { status: 'success', via: 'open_file' } });
  });

  test('list_peers', async () => {
    const r = await ask(JSON.stringify({ type: 'list_peers', id: 'l1', rootConversationId: 'conv-9' }));
    assert.deepEqual(r, { type: 'result', id: 'l1', envelope: { status: 'success', markdown: '# peers' } });
  });

  test('whoami', async () => {
    const r = await ask(JSON.stringify({ type: 'whoami', id: 'w1', rootConversationId: 'conv-9' }));
    assert.deepEqual(r, { type: 'result', id: 'w1', envelope: { status: 'success', host: 'patryk@h', remote: true } });
  });

  test('add_remote_peer', async () => {
    const r = await ask(JSON.stringify({ type: 'add_remote_peer', id: 'a1', rootConversationId: 'conv-9', user: 'patryk', host: 'h', path: '/p' }));
    assert.deepEqual(r, { type: 'result', id: 'a1', envelope: { status: 'success', peer: { displayName: 'pf-peer' } } });
  });

  test('add_local_peer and remove_peer route to their handlers', async () => {
    const a = await ask(JSON.stringify({ type: 'add_local_peer', id: 'al1', rootConversationId: 'conv-9', path: '/p/arrow', testOnly: true }));
    assert.deepEqual(a, { type: 'result', id: 'al1', envelope: { status: 'success', via: 'add_local_peer' } });
    assert.equal(seen[seen.length - 1], 'add_local_peer:/p/arrow:true');
    const r = await ask(JSON.stringify({ type: 'remove_peer', id: 'rp1', rootConversationId: 'conv-9', name: 'arrow' }));
    assert.deepEqual(r, { type: 'result', id: 'rp1', envelope: { status: 'success', via: 'remove_peer' } });
    assert.equal(seen[seen.length - 1], 'remove_peer:arrow');
  });

  test('connect_session routes to its handler with every field', async () => {
    const r = await ask(JSON.stringify({ type: 'connect_session', id: 'cs1', rootConversationId: 'conv-9', peer: 'bcfc', sessionId: 's-1', title: 'T', fork: true, launcher: ['x', '--'] }));
    assert.deepEqual(r, { type: 'result', id: 'cs1', envelope: { status: 'success', via: 'connect_session' } });
    assert.equal(seen[seen.length - 1], 'connect_session:bcfc:s-1:true:x --');
  });

  test('routines', async () => {
    const r = await ask(JSON.stringify({ type: 'routines', id: 'r1', rootConversationId: 'conv-9', op: 'create', args: { name: 'Reddit daily' } }));
    assert.deepEqual(r, { type: 'result', id: 'r1', envelope: { status: 'success', via: 'routines' } });
  });

  test('notify routes to onNotify and keeps args untouched', async () => {
    const args = { title: '  Timesheet  ', level: 'action', questions: [{ text: 'Days off?', kind: 'yesno', extra: 1 }] };
    const r = await ask(JSON.stringify({ type: 'notify', id: 'n1', rootConversationId: 'conv-9', args }));
    assert.deepEqual(r, { type: 'result', id: 'n1', envelope: { status: 'success', via: 'notify' } });
    assert.equal(seen[seen.length - 1], `notify:conv-9:${JSON.stringify(args)}`);
  });

  test('hello routes to onHello with pid and startedAt', async () => {
    const r = await ask(JSON.stringify({ type: 'hello', id: 'h1', rootConversationId: 'conv-9', pid: 4242, startedAt: '2026-10-23T05:57:00.000Z' }));
    assert.deepEqual(r, { type: 'result', id: 'h1', envelope: { status: 'success' } });
  });

  test('a type this build does not know fails and is never run as a delegate', async () => {
    const r = await ask(JSON.stringify({ type: 'from_the_future', id: 'f1', rootConversationId: 'c', directory: 'arrow', goal: 'g' }));
    assert.deepEqual(r.envelope, { status: 'failure', error: 'from_the_future not supported by this Peers Flow' });
  });

  test('malformed line gets a failure envelope', async () => {
    const r = await ask('{not json');
    assert.deepEqual(r, { type: 'result', id: '', envelope: { status: 'failure', error: 'bad request json' } });
  });

  test('a throwing handler becomes a failure envelope', async () => {
    const orig = handlers.onOpenFile;
    handlers.onOpenFile = async () => { throw new Error('boom'); };
    try {
      const r = await ask(JSON.stringify({ type: 'open_file', id: 'o2', rootConversationId: 'c', directory: '', file: 'x' }));
      assert.deepEqual(r.envelope, { status: 'failure', error: 'bridge error: boom' });
    } finally {
      handlers.onOpenFile = orig;
    }
  });

  test('a delegate that asked for progress gets the spawned conversation first, then the result', async () => {
    const lines = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
      const c = net.connect(sock);
      let buf = '';
      c.setEncoding('utf8');
      c.on('connect', () => c.write(`${JSON.stringify({ type: 'delegate', id: 'd3', rootConversationId: 'c', directory: 'long', goal: 'g', deliverable: '', timeoutMs: 1, progress: true })}\n`));
      c.on('data', (d: string) => { buf += d; });
      c.on('close', () => resolve(buf.split('\n').filter(Boolean).map((l) => JSON.parse(l))));
      c.on('error', reject);
    });
    assert.deepEqual(lines, [
      { conversationId: 'conv-d', sessionId: 's-d', directory: 'long', type: 'progress', id: 'd3' },
      { type: 'result', id: 'd3', envelope: { status: 'success', via: 'delegate' } },
    ]);
  });

  test('delegation_status routes to its handler with the conversation id', async () => {
    const r = await ask(JSON.stringify({ type: 'delegation_status', id: 'ds1', rootConversationId: 'conv-9', conversationId: 'conv-d' }));
    assert.deepEqual(r, { type: 'result', id: 'ds1', envelope: { status: 'running', conversationId: 'conv-d' } });
  });

  test('fork_conversation routes to its handler with the ids and the focus flag', async () => {
    const r = await ask(JSON.stringify({ type: 'fork_conversation', id: 'fc1', rootConversationId: 'conv-9', conversationId: 'conv-x', focus: true }));
    assert.deepEqual(r, { type: 'result', id: 'fc1', envelope: { status: 'success', via: 'fork_conversation' } });
    assert.equal(seen[seen.length - 1], 'fork_conversation:conv-9:conv-x:undefined:true');
    // No id at all is a valid request: main forks the asking chat.
    await ask(JSON.stringify({ type: 'fork_conversation', id: 'fc2', rootConversationId: 'conv-9' }));
    assert.equal(seen[seen.length - 1], 'fork_conversation:conv-9:undefined:undefined:undefined');
  });

  test('every request reached exactly its handler', () => {
    assert.deepEqual(seen, ['delegate:arrow', 'delegate:legacy', 'open_file:README.md', 'list_peers:conv-9', 'whoami:conv-9', 'add_remote_peer:patryk@h:/p', 'add_local_peer:/p/arrow:true', 'remove_peer:arrow', 'connect_session:bcfc:s-1:true:x --', 'routines:create:{"name":"Reddit daily"}', 'notify:conv-9:{"title":"  Timesheet  ","level":"action","questions":[{"text":"Days off?","kind":"yesno","extra":1}]}', 'hello:conv-9:4242:2026-10-23T05:57:00.000Z', 'delegate:long', 'delegation_status:conv-d', 'fork_conversation:conv-9:conv-x:undefined:true', 'fork_conversation:conv-9:undefined:undefined:undefined']);
  });
});

describe('delegation bridge without the optional handlers', () => {
  const sock2 = path.join(dir, 'c.sock');
  let delegated = 0;
  let bridge: PeersBridge;
  before(async () => {
    bridge = startPeersBridge(sock2, {
      onDelegate: async () => { delegated++; return { status: 'success' }; },
      onOpenFile: async () => ({ status: 'success' }),
    });
    await waitListening(bridge);
  });

  const askOn = (line: string) => new Promise<{ envelope: Record<string, unknown> }>((resolve, reject) => {
    const c = net.connect(sock2);
    let buf = '';
    c.setEncoding('utf8');
    c.on('connect', () => c.write(`${line}\n`));
    c.on('data', (d: string) => { buf += d; if (buf.includes('\n')) { c.end(); resolve(JSON.parse(buf.slice(0, buf.indexOf('\n')))); } });
    c.on('error', reject);
  });

  test('list_peers / whoami answer "not supported" and never fall through to delegate', async () => {
    const l = await askOn(JSON.stringify({ type: 'list_peers', id: 'l', rootConversationId: 'c' }));
    const w = await askOn(JSON.stringify({ type: 'whoami', id: 'w', rootConversationId: 'c' }));
    assert.deepEqual(l.envelope, { status: 'failure', error: 'list_peers not supported by this Peers Flow' });
    assert.deepEqual(w.envelope, { status: 'failure', error: 'whoami not supported by this Peers Flow' });
    const a = await askOn(JSON.stringify({ type: 'add_remote_peer', id: 'a', rootConversationId: 'c', user: 'u', host: 'h', path: '/p' }));
    assert.deepEqual(a.envelope, { status: 'failure', error: 'add_remote_peer not supported by this Peers Flow' });
    const n = await askOn(JSON.stringify({ type: 'notify', id: 'n', rootConversationId: 'c', args: { title: 't', level: 'warn' } }));
    assert.deepEqual(n.envelope, { status: 'failure', error: 'notify not supported by this Peers Flow' });
    const h = await askOn(JSON.stringify({ type: 'hello', id: 'h', rootConversationId: 'c', pid: 1, startedAt: '2026-10-23T05:57:00.000Z' }));
    assert.deepEqual(h.envelope, { status: 'failure', error: 'hello not supported by this Peers Flow' });
    const cs = await askOn(JSON.stringify({ type: 'connect_session', id: 'cs', rootConversationId: 'c', peer: 'p', sessionId: 's', title: 't' }));
    assert.deepEqual(cs.envelope, { status: 'failure', error: 'connect_session not supported by this Peers Flow' });
    const ds = await askOn(JSON.stringify({ type: 'delegation_status', id: 'ds', rootConversationId: 'c', conversationId: 'x' }));
    assert.deepEqual(ds.envelope, { status: 'failure', error: 'delegation_status not supported by this Peers Flow' });
    const fc = await askOn(JSON.stringify({ type: 'fork_conversation', id: 'fc', rootConversationId: 'c', conversationId: 'x' }));
    assert.deepEqual(fc.envelope, { status: 'failure', error: 'fork_conversation not supported by this Peers Flow' });
    assert.equal(delegated, 0);
  });

  test('stop() removes the socket file and reports unhealthy', () => {
    assert.ok(fs.existsSync(sock2));
    bridge.stop();
    assert.equal(fs.existsSync(sock2), false);
    assert.equal(bridge.health().healthy, false);
  });
});

after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});
