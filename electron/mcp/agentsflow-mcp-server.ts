/**
 * Peers Flow MCP server (stdio).
 *
 * `claude` spawns this as a plain Node child (via the generated mcp config),
 * NOT inside Electron — so it must only use Node built-ins and the
 * dependency-free `registry`/`locale` modules. It speaks newline-delimited
 * JSON-RPC 2.0 (the MCP stdio transport) and exposes these tools:
 *
 *   • list_peers — the live Peers Flow registry (read fresh from store.json, or
 *                  asked of the app over the bridge when there is no store —
 *                  the case for a session on a remote peer's machine)
 *   • delegate   — ask Peers Flow (over the bridge socket) to spawn a tracked,
 *                  watchable peer session; falls back to a headless `claude -p`
 *                  when run outside the app (no bridge socket).
 *   • delegation_status — is an earlier delegation still running; its final
 *                  result once it finished (bridge only).
 *   • open_file  — bring a file up in the app's file view (bridge only).
 *   • whoami     — this session's identity: machine, peer, conversation/session ids.
 *   • add_remote_peer — track a directory on another machine (ssh), like the app's form.
 *   • add_local_peer / remove_peer — track / untrack a peer, like "Add directory"
 *   • connect_session — open an existing remote Claude session as a pinned chat
 *                  and a card's "Remove" (bridge only; never deletes files).
 *   • fork_conversation — branch a copy of a chat on the app's machine, like the
 *                  Fork button; in the background unless asked to show it (bridge only).
 *   • list_routines / create_routine / update_routine / delete_routine / run_routine
 *                — the app's Routines tab (scheduled prompts), bridge only.
 *   • notify     — raise a notification in the app's bell (questions, to-dos,
 *                  files for the user), bridge only, routine chats only
 *                  (PEERSFLOW_CHAT_KIND=routine); a casual chat never lists it.
 *
 * The same compiled file also runs on a REMOTE peer's host (shipped there with
 * registry.js + locale.js and started by that host's `node`). There it has no
 * store.json and reaches the laptop's bridge through a reverse-forwarded unix
 * socket, so everything that needs the app goes over `bridgeRequest`.
 *
 * IMPORTANT: stdout is the JSON-RPC channel. Never write anything but protocol
 * frames to it — all logging goes to stderr.
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { withUtf8Locale } from '../locale';
import {
  NOTIFY_REFUSED,
  ROUTINE_TOOL_OPS,
  SERVER_ID,
  buildDelegatePrompt,
  chatKindFromEnv,
  buildRegistry,
  clampDelegateTimeout,
  delegationRunningNote,
  localBinPath,
  readDirectoriesFromStore,
  mayNotify,
  renderRegistryMarkdown,
  toolDefsFor,
} from '../registry';
import type { TrackedDirectory } from '../../shared/types';

const STORE_PATH = process.env.PEERSFLOW_STORE_PATH || '';
const DELEGATIONS_DIR =
  process.env.PEERSFLOW_DELEGATIONS_DIR || path.join(os.tmpdir(), 'peersflow-delegations');
const BRIDGE_SOCK = process.env.PEERSFLOW_BRIDGE_SOCK || '';
const ROOT_CONVERSATION_ID = process.env.PEERSFLOW_ROOT_CONVERSATION_ID || '';
// The directory this session is rooted in — the default target for `open_file`
// when the caller doesn't name a peer explicitly.
const ROOT_DIR = process.env.PEERSFLOW_ROOT_DIR || '';
const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';
// Only a routine's chat may notify. Baked into the mcp-config at spawn; missing
// means a casual chat, so an older config fails closed.
const CHAT_KIND = chatKindFromEnv(process.env);
// Depth in the delegation chain. The session that owns this server is depth 0;
// any session IT delegates to runs at depth 1 and is NOT given this MCP server
// (see the spawn below), so the chain is hard-capped at one hop — no cycles.
const DEPTH = Number.parseInt(process.env.PEERSFLOW_DELEGATION_DEPTH || '0', 10) || 0;
const MAX_DEPTH = 1;
const PROTOCOL_VERSION = '2025-06-18';
// How often an in-flight `delegate` reports progress. Claude Code stops waiting
// for an MCP tool call that has sent "no response or progress" for 1800 s; a
// `notifications/progress` resets that idle timer, so a peer that works for
// hours no longer loses its caller at the 30-minute mark.
const HEARTBEAT_MS = Number.parseInt(process.env.PEERSFLOW_DELEGATE_HEARTBEAT_MS || '', 10) || 60_000;

function log(...args: unknown[]): void {
  // stderr only — stdout is reserved for JSON-RPC.
  console.error('[peersflow-mcp]', ...args);
}

// ---------------------------------------------------------------------------
// JSON-RPC plumbing (newline-delimited frames over stdio)
// ---------------------------------------------------------------------------
type JsonRpcId = string | number | null;
interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}
function sendResult(id: JsonRpcId, result: unknown): void {
  send({ jsonrpc: '2.0', id, result });
}
function sendError(id: JsonRpcId, code: number, message: string): void {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}
function textContent(text: string, isError = false): Record<string, unknown> {
  return { content: [{ type: 'text', text }], isError };
}

/**
 * Keep a long tool call alive: a `notifications/progress` every HEARTBEAT_MS,
 * addressed with the `progressToken` the caller put in `params._meta`. MCP
 * allows progress only for a request that carried a token, so without one this
 * does nothing. Returns the function that stops it.
 */
function startHeartbeat(progressToken: unknown, describe: () => string): () => void {
  if (typeof progressToken !== 'string' && typeof progressToken !== 'number') return () => {};
  const startedAt = Date.now();
  let beats = 0;
  const timer = setInterval(() => {
    beats += 1;
    const mins = Math.round((Date.now() - startedAt) / 60_000);
    send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: beats, message: `${describe()} (${mins} min)` } });
  }, HEARTBEAT_MS);
  return () => clearInterval(timer);
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------
async function toolListPeers(): Promise<Record<string, unknown>> {
  // No store but a bridge: we are on a remote peer's machine (the laptop's
  // store.json is not here), so the app renders the registry for us. Reading
  // an empty STORE_PATH would silently report "no peers", which is worse than
  // an honest failure.
  if (!STORE_PATH && BRIDGE_SOCK) {
    const envelope = await bridgeRequest(
      { type: 'list_peers', id: `${Date.now()}-${process.pid}`, rootConversationId: ROOT_CONVERSATION_ID },
      20_000,
    );
    if (!envelope) return textContent('Peers Flow did not respond (bridge unavailable or timed out).', true);
    if (typeof envelope.markdown !== 'string') return textContent(JSON.stringify(envelope, null, 2), true);
    return textContent(envelope.markdown);
  }
  const dirs = readDirectoriesFromStore(STORE_PATH);
  const reg = buildRegistry(dirs);
  return textContent(renderRegistryMarkdown(reg));
}

interface AddRemotePeerArgs {
  user?: unknown; host?: unknown; path?: unknown; ssh_args?: unknown; display_name?: unknown;
  env_file?: unknown; claude_bin?: unknown; node_bin?: unknown; test_only?: unknown;
}

/**
 * Add a remote peer through the app. Only the app can do it (it owns the store,
 * the ssh connections and the sidebar), so without a bridge this is a clean
 * failure. The app probes, saves, connects and waits for the host to be ready,
 * which can take a while on a first connect (it ships its helper script).
 */
async function toolAddRemotePeer(raw: AddRemotePeerArgs): Promise<Record<string, unknown>> {
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const user = str(raw.user), host = str(raw.host), dirPath = str(raw.path);
  if (!user || !host || !dirPath) {
    return textContent(JSON.stringify({ status: 'failure', error: '`user`, `host` and `path` are required.' }, null, 2), true);
  }
  if (raw.ssh_args !== undefined && !(Array.isArray(raw.ssh_args) && raw.ssh_args.every((a) => typeof a === 'string'))) {
    return textContent(JSON.stringify({ status: 'failure', error: '`ssh_args` must be an array of strings, one ssh argument each.' }, null, 2), true);
  }
  if (!BRIDGE_SOCK) {
    return textContent(JSON.stringify({ status: 'failure', error: 'Adding a peer requires the Peers Flow app (this session has no app bridge).' }, null, 2), true);
  }
  const envelope = await bridgeRequest(
    {
      type: 'add_remote_peer',
      id: `${Date.now()}-${process.pid}`,
      rootConversationId: ROOT_CONVERSATION_ID,
      user,
      host,
      path: dirPath,
      sshArgs: raw.ssh_args as string[] | undefined,
      displayName: str(raw.display_name),
      envFile: str(raw.env_file),
      claudeBin: str(raw.claude_bin),
      nodeBin: str(raw.node_bin),
      testOnly: raw.test_only === true,
    },
    330_000,
  );
  if (!envelope) return textContent('Peers Flow did not respond (bridge unavailable or timed out).', true);
  return textContent(JSON.stringify(envelope, null, 2), envelope.status === 'failure');
}

interface AddLocalPeerArgs { path?: unknown; display_name?: unknown; test_only?: unknown }

/**
 * Track a directory on the app's machine. The app does every check against its
 * own disk (exists, is a directory, not tracked yet) and owns the store and the
 * sidebar, so only the shape is checked here; without a bridge it is a clean failure.
 */
async function toolAddLocalPeer(raw: AddLocalPeerArgs): Promise<Record<string, unknown>> {
  const dirPath = typeof raw.path === 'string' ? raw.path.trim() : '';
  if (!dirPath) return textContent(JSON.stringify({ status: 'failure', error: '`path` is required (the absolute path of a local directory).' }, null, 2), true);
  if (!path.isAbsolute(dirPath)) return textContent(JSON.stringify({ status: 'failure', error: `Path must be absolute: ${dirPath}` }, null, 2), true);
  if (raw.display_name !== undefined && typeof raw.display_name !== 'string') {
    return textContent(JSON.stringify({ status: 'failure', error: '`display_name` must be a string.' }, null, 2), true);
  }
  if (!BRIDGE_SOCK) {
    return textContent(JSON.stringify({ status: 'failure', error: 'Adding a peer requires the Peers Flow app (this session has no app bridge).' }, null, 2), true);
  }
  const envelope = await bridgeRequest(
    {
      type: 'add_local_peer',
      id: `${Date.now()}-${process.pid}`,
      rootConversationId: ROOT_CONVERSATION_ID,
      path: dirPath,
      ...(raw.display_name !== undefined ? { displayName: raw.display_name } : {}),
      testOnly: raw.test_only === true,
    },
    150_000,
  );
  if (!envelope) return textContent('Peers Flow did not respond (bridge unavailable or timed out).', true);
  return textContent(JSON.stringify(envelope, null, 2), envelope.status === 'failure');
}

interface RemovePeerArgs { name?: unknown; path?: unknown; id?: unknown }

/** Untrack a peer through the app. Files on disk are never touched. */
async function toolRemovePeer(raw: RemovePeerArgs): Promise<Record<string, unknown>> {
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const name = str(raw.name), dirPath = str(raw.path), peerId = str(raw.id);
  if (!name && !dirPath && !peerId) {
    return textContent(JSON.stringify({ status: 'failure', error: 'Pass the peer to remove: `name`, `path` or `id`, as shown by list_peers.' }, null, 2), true);
  }
  if (!BRIDGE_SOCK) {
    return textContent(JSON.stringify({ status: 'failure', error: 'Removing a peer requires the Peers Flow app (this session has no app bridge).' }, null, 2), true);
  }
  const envelope = await bridgeRequest(
    { type: 'remove_peer', id: `${Date.now()}-${process.pid}`, rootConversationId: ROOT_CONVERSATION_ID, name, path: dirPath, peerId },
    20_000,
  );
  if (!envelope) return textContent('Peers Flow did not respond (bridge unavailable or timed out).', true);
  return textContent(JSON.stringify(envelope, null, 2), envelope.status === 'failure');
}

interface ConnectSessionArgs { peer?: unknown; sessionId?: unknown; title?: unknown; cwd?: unknown; fork?: unknown; readOnly?: unknown; focus?: unknown; launcher?: unknown }

/** Open an existing remote session as a pinned chat. Shape checks only; the app validates the rest. */
async function toolConnectSession(raw: ConnectSessionArgs): Promise<Record<string, unknown>> {
  const fail = (error: string) => textContent(JSON.stringify({ status: 'failure', error }, null, 2), true);
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const peer = str(raw.peer), sessionId = str(raw.sessionId), title = str(raw.title);
  if (!peer || !sessionId || !title) return fail('Pass `peer`, `sessionId` and `title` as non-empty strings.');
  if (raw.cwd !== undefined && typeof raw.cwd !== 'string') return fail('`cwd` must be a string.');
  for (const k of ['fork', 'readOnly', 'focus'] as const) {
    if (raw[k] !== undefined && typeof raw[k] !== 'boolean') return fail(`\`${k}\` must be a boolean.`);
  }
  if (raw.launcher !== undefined && !(Array.isArray(raw.launcher) && raw.launcher.every((a) => typeof a === 'string'))) {
    return fail('`launcher` must be an array of strings.');
  }
  if (!BRIDGE_SOCK) return fail('Connecting a session requires the Peers Flow app (this session has no app bridge).');
  const req: Record<string, unknown> = { type: 'connect_session', id: `${Date.now()}-${process.pid}`, rootConversationId: ROOT_CONVERSATION_ID, peer, sessionId, title };
  if (raw.cwd !== undefined) req.cwd = raw.cwd;
  if (raw.fork !== undefined) req.fork = raw.fork;
  if (raw.readOnly !== undefined) req.readOnly = raw.readOnly;
  if (raw.focus !== undefined) req.focus = raw.focus;
  if (raw.launcher !== undefined) req.launcher = raw.launcher;
  const envelope = await bridgeRequest(req as Parameters<typeof bridgeRequest>[0], 150_000);
  if (!envelope) return textContent('Peers Flow did not respond (bridge unavailable or timed out).', true);
  return textContent(JSON.stringify(envelope, null, 2), envelope.status === 'failure');
}

interface ForkConversationArgs { conversationId?: unknown; sessionId?: unknown; focus?: unknown }

/**
 * Fork a chat through the app, which owns the store and the Fork button's
 * logic. Shape checks only; with neither id the app forks the calling chat,
 * which it knows from the root conversation id (as for whoami).
 */
async function toolForkConversation(raw: ForkConversationArgs): Promise<Record<string, unknown>> {
  const fail = (error: string) => textContent(JSON.stringify({ status: 'failure', error }, null, 2), true);
  const req: Record<string, unknown> = { type: 'fork_conversation', id: `${Date.now()}-${process.pid}`, rootConversationId: ROOT_CONVERSATION_ID };
  // null counts as left out (some clients send it for an unset optional field).
  for (const k of ['conversationId', 'sessionId'] as const) {
    const v = raw[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string') return fail(`\`${k}\` must be a string.`);
    // A blank id must not quietly turn into "fork the chat that is calling".
    if (!v.trim()) return fail(`\`${k}\` is empty. Leave both ids out to fork the chat that is calling.`);
    req[k] = v.trim();
  }
  if (raw.focus !== undefined && raw.focus !== null) {
    if (typeof raw.focus !== 'boolean') return fail('`focus` must be a boolean.');
    req.focus = raw.focus;
  }
  if (!req.conversationId && !req.sessionId && !ROOT_CONVERSATION_ID) {
    return fail('Pass `conversationId` or `sessionId`: this session has no Peers Flow chat of its own to fork.');
  }
  if (!BRIDGE_SOCK) return fail('Forking a chat requires the Peers Flow app (this session has no app bridge).');
  // A Codex fork loads its new thread before the app answers, so allow for that.
  const envelope = await bridgeRequest(req, 60_000);
  if (!envelope) return textContent('Peers Flow did not respond (bridge unavailable or timed out).', true);
  // This server can be newer than the running app (it is re-staged from every build, the app only on restart).
  if (envelope.status === 'failure' && /not supported by this Peers Flow$/.test(String(envelope.error))) {
    return fail('The running Peers Flow app is older than this tool and cannot fork chats for an agent until it is restarted. Nothing was forked.');
  }
  return textContent(JSON.stringify(envelope, null, 2), envelope.status === 'failure');
}

/**
 * Who and where this session is. The app knows the full picture (session id,
 * job id, which host) so it answers when reachable; without a bridge (headless
 * run) we report what this process can see for itself.
 */
async function toolWhoami(): Promise<Record<string, unknown>> {
  if (BRIDGE_SOCK) {
    const envelope = await bridgeRequest(
      { type: 'whoami', id: `${Date.now()}-${process.pid}`, rootConversationId: ROOT_CONVERSATION_ID },
      20_000,
    );
    if (!envelope) return textContent('Peers Flow did not respond (bridge unavailable or timed out).', true);
    return textContent(JSON.stringify(envelope, null, 2), envelope.status === 'failure');
  }
  return textContent(
    JSON.stringify(
      {
        host: os.hostname(),
        rootDir: ROOT_DIR,
        conversationId: ROOT_CONVERSATION_ID,
        remote: process.env.PEERSFLOW_REMOTE === '1',
      },
      null,
      2,
    ),
  );
}

/**
 * Every routine tool is one request to the app: it owns routines.json and the
 * scheduler, and it validates the arguments, so they travel untouched. There is
 * no headless fallback — a routine only exists inside the running app.
 */
async function toolRoutines(op: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!BRIDGE_SOCK) {
    return textContent(JSON.stringify({ status: 'failure', error: 'Routines require the Peers Flow app (this session has no app bridge).' }, null, 2), true);
  }
  const envelope = await bridgeRequest(
    { type: 'routines', id: `${Date.now()}-${process.pid}`, rootConversationId: ROOT_CONVERSATION_ID, op, args },
    60_000,
  );
  if (!envelope) return textContent('Peers Flow did not respond (bridge unavailable or timed out).', true);
  return textContent(JSON.stringify(envelope, null, 2), envelope.status === 'failure');
}

/** The phone gateway setup lives in the running app: one `mobile` bridge request per call. */
async function toolMobile(op: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!BRIDGE_SOCK) {
    return textContent(JSON.stringify({ status: 'failure', error: 'The phone setup requires the Peers Flow app (this session has no app bridge).' }, null, 2), true);
  }
  const envelope = await bridgeRequest(
    { type: 'mobile', id: `${Date.now()}-${process.pid}`, rootConversationId: ROOT_CONVERSATION_ID, op, args },
    20_000,
  );
  if (!envelope) return textContent('Peers Flow did not respond (bridge unavailable or timed out).', true);
  return textContent(JSON.stringify(envelope, null, 2), envelope.status === 'failure');
}

/**
 * Raise a notification in the app's bell. The app validates the arguments
 * (notifications-mcp.ts), so they travel untouched; like the routines there is
 * no headless fallback — the bell only exists inside the running app.
 */
async function toolNotify(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!BRIDGE_SOCK) {
    return textContent(JSON.stringify({ status: 'failure', error: 'Notifications require the Peers Flow app (this session has no app bridge).' }, null, 2), true);
  }
  const envelope = await bridgeRequest(
    { type: 'notify', id: `${Date.now()}-${process.pid}`, rootConversationId: ROOT_CONVERSATION_ID, args },
    20_000,
  );
  if (!envelope) {
    return textContent(JSON.stringify({ status: 'failure', error: 'Peers Flow did not respond (bridge unavailable or timed out).' }, null, 2), true);
  }
  return textContent(JSON.stringify(envelope, null, 2), envelope.status === 'failure');
}

interface OpenFileArgs {
  file?: unknown;
  directory?: unknown;
  line?: unknown;
}

/**
 * Ask the Peers Flow app to open a file in its file view ("Preview" mode). This
 * only works inside the running app — the bridge socket is how we reach it; a
 * headless `claude -p` run (no bridge) gets a clear failure instead.
 */
async function toolOpenFile(rawArgs: OpenFileArgs): Promise<Record<string, unknown>> {
  const file = typeof rawArgs.file === 'string' ? rawArgs.file.trim() : '';
  // Default the target to the directory this session is rooted in.
  const directoryToken =
    typeof rawArgs.directory === 'string' && rawArgs.directory.trim()
      ? rawArgs.directory.trim()
      : ROOT_DIR;
  const line =
    typeof rawArgs.line === 'number' && rawArgs.line > 0 ? Math.floor(rawArgs.line) : null;

  if (!file) {
    return textContent(
      JSON.stringify({ status: 'failure', error: '`file` is required (the path of the file to open).' }, null, 2),
      true,
    );
  }
  if (!BRIDGE_SOCK) {
    return textContent(
      JSON.stringify(
        {
          status: 'failure',
          error:
            'Opening files requires the Peers Flow app to be running — this session has no app bridge (e.g. it is a headless run).',
        },
        null,
        2,
      ),
      true,
    );
  }

  const envelope = await bridgeRequest(
    {
      type: 'open_file',
      id: `${Date.now()}-${process.pid}`,
      rootConversationId: ROOT_CONVERSATION_ID,
      directory: directoryToken,
      file,
      line,
    },
    20_000,
  );

  if (!envelope) {
    return textContent(
      JSON.stringify(
        { status: 'failure', error: 'Peers Flow did not respond (bridge unavailable or timed out).' },
        null,
        2,
      ),
      true,
    );
  }
  return textContent(JSON.stringify(envelope, null, 2), envelope.status === 'failure');
}

function resolveDirectory(token: string, dirs: TrackedDirectory[]): TrackedDirectory | null {
  const t = token.trim();
  const lower = t.toLowerCase();
  return (
    dirs.find((d) => d.id === t) ||
    dirs.find((d) => d.path === t) ||
    dirs.find((d) => d.displayName.toLowerCase() === lower) ||
    dirs.find((d) => path.basename(d.path).toLowerCase() === lower) ||
    null
  );
}

interface DelegateArgs {
  provider?: unknown;
  directory?: unknown;
  goal?: unknown;
  deliverable?: unknown;
  timeout_ms?: unknown;
}

/**
 * Send one newline-delimited request to the Peers Flow app over the bridge
 * socket and resolve with the reply's `envelope`, or `null` if the bridge is
 * unavailable / errors / times out. Shared by every bridge-backed tool.
 */
function bridgeRequest(
  req: Record<string, unknown>,
  guardMs: number,
  // Interim `progress` frames the app sends before the result (delegate only).
  onFrame?: (frame: Record<string, unknown>) => void,
): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const sock = net.connect(BRIDGE_SOCK);
    let buf = '';
    let settled = false;
    const finish = (val: Record<string, unknown> | null) => {
      if (settled) return;
      settled = true;
      try { sock.end(); } catch { /* ignore */ }
      resolve(val);
    };
    const guard = setTimeout(() => finish(null), guardMs);
    sock.setEncoding('utf8');
    sock.on('connect', () => { sock.write(`${JSON.stringify(req)}\n`); });
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while (!settled && (nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        try {
          const msg = JSON.parse(line) as { type?: string; envelope?: Record<string, unknown> };
          if (msg.type === 'progress') { onFrame?.(msg as Record<string, unknown>); continue; }
          clearTimeout(guard);
          finish(msg.envelope ?? null);
        } catch {
          clearTimeout(guard);
          finish(null);
        }
      }
    });
    sock.on('error', (e) => { clearTimeout(guard); log('bridge connect error', (e as Error).message); finish(null); });
    sock.on('close', () => { clearTimeout(guard); finish(null); });
  });
}

/**
 * Ask the Peers Flow app (over the bridge socket) to spawn a *tracked,
 * watchable* peer session and run the goal to completion. Resolves to the
 * result envelope, or `null` if the bridge is unavailable / errors — in which
 * case the caller falls back to a headless `claude -p`.
 */
function runBridgeDelegate(
  directory: string,
  goal: string,
  deliverable: string,
  timeoutMs: number,
  provider?: 'claude' | 'codex',
  onFrame?: (frame: Record<string, unknown>) => void,
): Promise<Record<string, unknown> | null> {
  return bridgeRequest(
    {
      type: 'delegate',
      provider,
      id: `${Date.now()}-${process.pid}`,
      rootConversationId: ROOT_CONVERSATION_ID,
      directory,
      goal,
      deliverable,
      timeoutMs,
      // Ask for the spawned conversation's id up front (an older app ignores this).
      progress: true,
    },
    // Allow the full delegation timeout plus headroom for spawn + result harvest.
    timeoutMs + 60_000,
    onFrame,
  );
}

// Live `claude -p` delegate children spawned by the headless fallback. Tracked
// so that when this server shuts down (claude closed our stdin, or we were
// signalled) we tear the whole subtree down instead of orphaning a `claude -p`
// (and its own descendants) — a prime source of leaked processes that pile up
// toward the OS fork/pty limit over a long session.
const activeDelegateChildren = new Set<ReturnType<typeof spawn>>();

function spawnDelegate(
  dir: TrackedDirectory,
  prompt: string,
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const env: Record<string, string> = { ...process.env } as Record<string, string>;
    env.PATH = `${process.env.PATH}:${localBinPath()}`;
    env.NO_COLOR = '1';
    delete env.FORCE_COLOR;
    delete env.CLICOLOR_FORCE;
    withUtf8Locale(env);
    // Mark the chain depth for the child. We deliberately do NOT pass our own
    // --mcp-config to it, so the delegated agent cannot itself delegate — but
    // the env var documents the hop and future-proofs a deeper guard.
    env.PEERSFLOW_DELEGATION_DEPTH = String(DEPTH + 1);

    const args = ['-p', prompt, '--output-format', 'json', '--permission-mode', 'bypassPermissions'];
    const child = spawn(CLAUDE_BIN, args, { cwd: dir.path, env, stdio: ['ignore', 'pipe', 'pipe'] });
    activeDelegateChildren.add(child);
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout!.on('data', (d: Buffer) => outChunks.push(d));
    child.stderr!.on('data', (d: Buffer) => errChunks.push(d));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    const finish = (code: number) => {
      clearTimeout(timer);
      activeDelegateChildren.delete(child);
      resolve({
        code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        timedOut,
      });
    };
    child.on('close', (code) => finish(code ?? -1));
    child.on('error', (e) => {
      clearTimeout(timer);
      activeDelegateChildren.delete(child);
      resolve({ code: -1, stdout: '', stderr: String(e), timedOut });
    });
  });
}

function firstLines(s: string, n = 8): string {
  return s.split(/\r?\n/).slice(0, n).join('\n');
}

function writeArtifact(envelope: Record<string, unknown>, dirName: string): string | null {
  try {
    fs.mkdirSync(DELEGATIONS_DIR, { recursive: true });
    const safe = dirName.replace(/[^a-z0-9_-]+/gi, '-').slice(0, 40);
    const file = path.join(DELEGATIONS_DIR, `${Date.now()}-${safe}.json`);
    fs.writeFileSync(file, JSON.stringify(envelope, null, 2), 'utf8');
    return file;
  } catch (e) {
    log('failed to write delegation artifact', e);
    return null;
  }
}

interface DelegationStatusArgs { conversationId?: unknown; conversation_id?: unknown }

/** `delegation_status`: ask the app whether a delegated chat is still running, and for its result. */
async function toolDelegationStatus(raw: DelegationStatusArgs): Promise<Record<string, unknown>> {
  const fail = (error: string) => textContent(JSON.stringify({ status: 'failure', error }, null, 2), true);
  const given = typeof raw.conversationId === 'string' ? raw.conversationId : typeof raw.conversation_id === 'string' ? raw.conversation_id : '';
  const conversationId = given.trim();
  if (!conversationId) return fail('`conversationId` is required: the one the `delegate` result carried.');
  if (!BRIDGE_SOCK) return fail('Checking a delegation requires the Peers Flow app (this session has no app bridge).');
  const envelope = await bridgeRequest(
    { type: 'delegation_status', id: `${Date.now()}-${process.pid}`, rootConversationId: ROOT_CONVERSATION_ID, conversationId },
    45_000,
  );
  if (!envelope) return fail('Peers Flow did not respond. The delegation itself is not affected: ask again in a moment, and do not delegate again.');
  // This server can be newer than the running app (it is re-staged from every build, the app only on restart).
  if (envelope.status === 'failure' && /not supported by this Peers Flow$/.test(String(envelope.error))) {
    return fail('The running Peers Flow app is older than this tool and cannot report on delegations until it is restarted. The delegated chat is unaffected and visible in the app; do not delegate again.');
  }
  return textContent(JSON.stringify(envelope, null, 2), envelope.status === 'failure');
}

async function toolDelegate(rawArgs: DelegateArgs, progressToken?: unknown): Promise<Record<string, unknown>> {
  if (rawArgs.provider !== undefined && rawArgs.provider !== 'claude' && rawArgs.provider !== 'codex') return textContent('Unknown agent provider', true);
  const provider = rawArgs.provider as 'claude' | 'codex' | undefined;
  const directoryToken = typeof rawArgs.directory === 'string' ? rawArgs.directory : '';
  const goal = typeof rawArgs.goal === 'string' ? rawArgs.goal : '';
  const deliverable = typeof rawArgs.deliverable === 'string' ? rawArgs.deliverable : '';
  // Up to 6 hours. This used to be silently cut to 30 minutes, after which a
  // peer that was still working was reported as failed.
  const timeoutMs = clampDelegateTimeout(rawArgs.timeout_ms);

  if (!directoryToken || !goal) {
    return textContent(
      JSON.stringify(
        { status: 'failure', error: 'Both `directory` and `goal` are required.' },
        null,
        2,
      ),
      true,
    );
  }

  // Preferred path: hand off to the Peers Flow app, which spawns the peer as a
  // tracked, attachable session the user can watch live. Only the app sets
  // PEERSFLOW_BRIDGE_SOCK, so headless/test runs skip straight to the fallback.
  if (BRIDGE_SOCK) {
    log(`delegating "${directoryToken}" via bridge — timeout ${timeoutMs}ms`);
    // What the app said it spawned, kept so a lost connection is not a lost delegation.
    let spawned: Record<string, unknown> | null = null;
    const stopHeartbeat = startHeartbeat(progressToken, () =>
      spawned ? `${directoryToken} is working — conversation ${String(spawned.conversationId)}` : `${directoryToken} is working`);
    let envelope: Record<string, unknown> | null;
    try {
      envelope = await runBridgeDelegate(directoryToken, goal, deliverable, timeoutMs, provider, (frame) => { spawned = frame; });
    } finally {
      stopHeartbeat();
    }
    const started = spawned as Record<string, unknown> | null;
    if (!envelope && started && typeof started.conversationId === 'string') {
      // The app spawned the peer, then the connection to it went away before the
      // result (a reverse-forwarded socket rarely survives hours). The peer is
      // still running in the app — say so instead of reporting a failure.
      const lost = {
        status: 'running',
        directory: started.directory ?? directoryToken,
        goal,
        conversationId: started.conversationId,
        sessionId: started.sessionId ?? null,
        note: `The connection to Peers Flow dropped while waiting. ${delegationRunningNote(started.conversationId)}`,
        error: null,
      };
      return textContent(JSON.stringify({ ...lost, watchable: true, artifactPath: writeArtifact(lost, String(lost.directory)) }, null, 2), false);
    }
    // An app from before 2026-12-09 reports a peer that outlived the wait as this
    // failure, though it never stops the peer. Same answer as a current app gives.
    if (envelope && envelope.status === 'failure' && typeof envelope.conversationId === 'string' && /^peer timed out after \d+ms$/.test(String(envelope.error))) {
      envelope = { ...envelope, status: 'running', summary: '(still running)', deliverable: null, error: null, note: delegationRunningNote(envelope.conversationId) };
    }
    if (envelope) {
      const artifactPath = writeArtifact(envelope, String(envelope.directory || directoryToken));
      // `watchable: true` — this ran as a tracked app session with a sub-peer row.
      return textContent(JSON.stringify({ ...envelope, watchable: true, artifactPath }, null, 2), envelope.status === 'failure');
    }
    // BRIDGE_SOCK was set (we're inside the app) but the bridge was unreachable.
    // It may have accepted the work before the connection failed. Do not launch
    // a duplicate task or silently substitute a provider.
    return textContent(JSON.stringify({ status: 'failure', error: 'Peers Flow bridge is unavailable. Reopen the app before retrying; no second agent was launched.' }), true);
  }

  if (provider === 'codex') return textContent('Codex delegation requires the running Peers Flow app.', true);
  // Headless run: the peer is our own `claude -p` child, killed when the wait
  // runs out, so a timeout there really is a failure (nothing is left running).
  const stopHeartbeat = startHeartbeat(progressToken, () => `${directoryToken} is working`);
  try {
    return await runInlineDelegate(directoryToken, goal, deliverable, timeoutMs, false);
  } finally {
    stopHeartbeat();
  }
}

/**
 * Headless fallback used when there's no app bridge (e.g. the MCP server is
 * driven directly by `claude -p` in tests). Runs the peer as a transient
 * `claude -p` and returns the same envelope shape — but it is NOT watchable.
 */
async function runInlineDelegate(
  directoryToken: string,
  goal: string,
  deliverable: string,
  timeoutMs: number,
  // True when we're inside the app (BRIDGE_SOCK set) but the bridge was
  // unreachable — the run is NOT watchable and produces no sub-peer row, so
  // every envelope below is stamped so the caller can surface that.
  degraded: boolean,
): Promise<Record<string, unknown>> {
  // Shared markers merged into every envelope this function returns. A headless
  // run is never watchable; `degraded` additionally means it *should* have been.
  const inlineMarkers: Record<string, unknown> = {
    watchable: false,
    degraded,
    note: degraded
      ? 'App bridge was unreachable — this ran as a headless `claude -p` (NOT watchable, no sub-peer row). Restart Peers Flow to restore live, watchable delegation.'
      : undefined,
  };
  if (DEPTH >= MAX_DEPTH) {
    return textContent(
      JSON.stringify(
        {
          status: 'failure',
          error:
            'Delegation depth limit reached. A delegated sub-agent cannot itself delegate (depth is capped at 1 hop to prevent cycles).',
        },
        null,
        2,
      ),
      true,
    );
  }

  const dirs = readDirectoriesFromStore(STORE_PATH);
  const dir = resolveDirectory(directoryToken, dirs);
  if (!dir) {
    return textContent(
      JSON.stringify(
        {
          status: 'failure',
          error: `Unknown directory "${directoryToken}". Call list_peers to see valid peers.`,
          known: dirs.map((d) => d.displayName),
        },
        null,
        2,
      ),
      true,
    );
  }
  if (!fs.existsSync(dir.path)) {
    return textContent(
      JSON.stringify(
        { status: 'failure', directory: dir.displayName, error: `Path does not exist: ${dir.path}` },
        null,
        2,
      ),
      true,
    );
  }

  log(`delegating to "${dir.displayName}" (${dir.path}) — timeout ${timeoutMs}ms`);
  const startedAt = Date.now();
  const prompt = buildDelegatePrompt(goal, deliverable);
  const res = await spawnDelegate(dir, prompt, timeoutMs);
  const durationMs = Date.now() - startedAt;

  if (res.timedOut) {
    const envelope = {
      status: 'failure' as const,
      directory: dir.displayName,
      directoryPath: dir.path,
      goal,
      error: `Sub-agent timed out after ${timeoutMs}ms.`,
      durationMs,
    };
    const artifactPath = writeArtifact({ ...envelope, ...inlineMarkers }, dir.displayName);
    return textContent(JSON.stringify({ ...envelope, ...inlineMarkers, artifactPath }, null, 2), true);
  }

  // `claude -p --output-format json` prints a single JSON result object.
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
  } catch {
    parsed = null;
  }

  if (!parsed) {
    const envelope = {
      status: res.code === 0 ? ('partial' as const) : ('failure' as const),
      directory: dir.displayName,
      directoryPath: dir.path,
      goal,
      summary: 'Sub-agent produced output that could not be parsed as JSON.',
      deliverable: res.stdout.trim() || null,
      error: res.code === 0 ? null : firstLines(res.stderr) || `Exit code ${res.code}`,
      durationMs,
    };
    const artifactPath = writeArtifact({ ...envelope, ...inlineMarkers }, dir.displayName);
    return textContent(JSON.stringify({ ...envelope, ...inlineMarkers, artifactPath }, null, 2), envelope.status === 'failure');
  }

  const result = typeof parsed.result === 'string' ? parsed.result : '';
  const isError = parsed.is_error === true || parsed.subtype === 'error';
  const envelope = {
    status: isError ? ('failure' as const) : ('success' as const),
    directory: dir.displayName,
    directoryPath: dir.path,
    goal,
    summary: firstLines(result) || '(no textual result)',
    deliverable: result,
    sessionId: typeof parsed.session_id === 'string' ? parsed.session_id : undefined,
    durationMs,
    costUsd: typeof parsed.total_cost_usd === 'number' ? parsed.total_cost_usd : undefined,
    numTurns: typeof parsed.num_turns === 'number' ? parsed.num_turns : undefined,
    error: isError ? result || 'Sub-agent reported an error.' : null,
  };
  const artifactPath = writeArtifact({ ...envelope, ...inlineMarkers }, dir.displayName);
  return textContent(JSON.stringify({ ...envelope, ...inlineMarkers, artifactPath }, null, 2), isError);
}

// ---------------------------------------------------------------------------
// Request dispatch
// ---------------------------------------------------------------------------
async function handleToolsCall(id: JsonRpcId, params: Record<string, unknown>): Promise<void> {
  const name = typeof params.name === 'string' ? params.name : '';
  const args = (params.arguments as Record<string, unknown>) || {};
  try {
    if (name === 'list_peers') {
      sendResult(id, await toolListPeers());
      return;
    }
    if (name === 'whoami') {
      sendResult(id, await toolWhoami());
      return;
    }
    if (name === 'add_remote_peer') {
      sendResult(id, await toolAddRemotePeer(args as AddRemotePeerArgs));
      return;
    }
    if (name === 'add_local_peer') {
      sendResult(id, await toolAddLocalPeer(args as AddLocalPeerArgs));
      return;
    }
    if (name === 'remove_peer') {
      sendResult(id, await toolRemovePeer(args as RemovePeerArgs));
      return;
    }
    if (name === 'connect_session') {
      sendResult(id, await toolConnectSession(args as ConnectSessionArgs));
      return;
    }
    if (name === 'fork_conversation') {
      sendResult(id, await toolForkConversation(args as ForkConversationArgs));
      return;
    }
    if (name === 'delegate') {
      const meta = params._meta as { progressToken?: unknown } | undefined;
      sendResult(id, await toolDelegate(args as DelegateArgs, meta?.progressToken));
      return;
    }
    if (name === 'delegation_status') {
      sendResult(id, await toolDelegationStatus(args as DelegationStatusArgs));
      return;
    }
    if (name === 'open_file') {
      sendResult(id, await toolOpenFile(args as OpenFileArgs));
      return;
    }
    // A casual chat never lists notify, but a model may still guess the name:
    // refuse here, without bothering the app, and say where the question goes.
    if (name === 'notify' && !mayNotify(CHAT_KIND)) {
      sendResult(id, textContent(JSON.stringify({ status: 'failure', error: NOTIFY_REFUSED }, null, 2), true));
      return;
    }
    if (name === 'notify') {
      sendResult(id, await toolNotify(args));
      return;
    }
    if (Object.prototype.hasOwnProperty.call(ROUTINE_TOOL_OPS, name)) {
      sendResult(id, await toolRoutines(ROUTINE_TOOL_OPS[name], args));
      return;
    }
    if (name === 'mobile_status' || name === 'mobile_configure') {
      sendResult(id, await toolMobile(name === 'mobile_status' ? 'status' : 'configure', args));
      return;
    }
    sendError(id, -32602, `Unknown tool: ${name}`);
  } catch (e) {
    // Surface tool failures as a tool result (isError) rather than a transport
    // error, so the calling model sees them and can react.
    sendResult(id, textContent(`Tool "${name}" threw: ${(e as Error).message}`, true));
  }
}

async function handle(req: JsonRpcRequest): Promise<void> {
  const { id, method, params = {} } = req;
  const isNotification = id === undefined;

  switch (method) {
    case 'initialize':
      sendResult(id ?? null, {
        protocolVersion:
          typeof params.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_ID, version: '1.0.0' },
      });
      return;
    case 'tools/list':
      sendResult(id ?? null, {
        tools: toolDefsFor(CHAT_KIND).map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      });
      return;
    case 'tools/call':
      await handleToolsCall(id ?? null, params);
      return;
    case 'ping':
      sendResult(id ?? null, {});
      return;
    default:
      if (isNotification) return; // notifications/initialized, cancellations, etc.
      sendError(id ?? null, -32601, `Method not found: ${method}`);
  }
}

// ---------------------------------------------------------------------------
// stdin loop
// ---------------------------------------------------------------------------
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let nl: number;
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(line) as JsonRpcRequest;
    } catch {
      log('failed to parse incoming line', line.slice(0, 200));
      continue;
    }
    void handle(req);
  }
});
// Kill any in-flight delegate children before we go, so we never leave an
// orphaned `claude -p` subtree behind when claude tears this server down.
function shutdown(): never {
  for (const child of activeDelegateChildren) {
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
  }
  activeDelegateChildren.clear();
  process.exit(0);
}
process.stdin.on('end', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

log(`started · store=${STORE_PATH || '(none)'} · bridge=${BRIDGE_SOCK ? 'yes' : 'no'} · remote=${process.env.PEERSFLOW_REMOTE === '1'} · depth=${DEPTH} · kind=${CHAT_KIND}`);
// Tell the app this chat's Peers Flow tools are up (main stamps Conversation.mcpReadyAt);
// a routine chat that never says hello gets a bell warning. Fire-and-forget: stdout
// stays protocol-only, and a failure is at most bridgeRequest's one stderr line.
if (BRIDGE_SOCK && ROOT_CONVERSATION_ID) {
  void bridgeRequest(
    { type: 'hello', id: `${Date.now()}-${process.pid}`, rootConversationId: ROOT_CONVERSATION_ID, pid: process.pid, startedAt: new Date().toISOString() },
    5_000,
  );
}
