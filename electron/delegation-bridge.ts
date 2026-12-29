/**
 * Peers bridge — the transport between the standalone MCP server (a child of the
 * root `claude`) and the Electron main process.
 *
 * The MCP server runs as a plain Node child and cannot touch the store, poller,
 * or window broadcasts that live in main. So for anything that needs the app, it
 * connects to this unix-domain socket and asks main to do it, then waits for the
 * result. These request types are routed by `type`:
 *
 *   • delegate  — spawn a *tracked, attachable* peer session and run a goal.
 *   • open_file — bring a file up in the app's file view ("Preview") so the user
 *                 can see it. Used by the `open_file` tool.
 *   • list_peers — the registry markdown. A remote peer's MCP server has no
 *                 store.json to read, so it asks over the forwarded socket.
 *   • whoami    — the asking session's identity (machine, peer, ids).
 *   • add_remote_peer — track a directory on another machine.
 *   • add_local_peer — track a directory on this machine ("Add directory").
 *   • remove_peer — untrack a peer (files are never touched).
 *   • connect_session — open an existing remote Claude session as a pinned chat.
 *   • fork_conversation — branch a copy of a chat on this machine (the Fork button).
 *   • routines  — list / create / update / delete / run a routine (`op`).
 *   • notify    — raise a notification in the app's bell (the `notify` tool).
 *   • hello     — the MCP server announcing it started, so main can stamp the
 *                 chat as having its Peers Flow tools (Conversation.mcpReadyAt).
 *   • delegation_status — is an earlier delegation still running, and if it
 *                 finished, its final envelope (the `delegation_status` tool).
 *
 * Protocol: newline-delimited JSON, one request per connection.
 *   → { type, id, rootConversationId, ... }
 *   ← { type: 'result', id, envelope }
 * A delegate request that sets `progress: true` may first get interim frames
 *   ← { type: 'progress', id, ... }
 * (the spawned conversation's id, so a caller whose connection drops during a
 * long wait still knows what to ask `delegation_status` about). They are only
 * sent on request: an older MCP server takes the first line as the result.
 */
import * as net from 'net';
import * as fs from 'fs';
import type { BridgeHealth } from '../shared/types';

export interface DelegateRequest {
  provider?: 'claude' | 'codex';
  type?: 'delegate';
  id: string;
  rootConversationId: string;
  directory: string;
  goal: string;
  deliverable: string;
  timeoutMs: number;
  // The caller reads interim `progress` frames before the result (see above).
  progress?: boolean;
}

// The `delegation_status` tool: `conversationId` is the delegated chat's id.
export interface DelegationStatusRequest { type: 'delegation_status'; id: string; rootConversationId: string; conversationId: string }

export interface OpenFileRequest {
  type: 'open_file';
  id: string;
  rootConversationId: string;
  // Which peer to open the file in (name / path / id). May be empty, in which
  // case main falls back to the requesting conversation's own directory.
  directory: string;
  // Absolute, or relative to the resolved peer's directory.
  file: string;
  // Optional 1-based line to scroll to.
  line?: number | null;
}

export interface ListPeersRequest { type: 'list_peers'; id: string; rootConversationId: string }
export interface WhoamiRequest { type: 'whoami'; id: string; rootConversationId: string }
// Track a directory on another machine — the MCP twin of the "Add remote peer"
// form. Field names mirror the form (camelCase); the MCP tool maps snake_case.
export interface AddRemotePeerRequest {
  type: 'add_remote_peer';
  id: string;
  rootConversationId: string;
  user: string;
  host: string;
  path: string;
  sshArgs?: string[];
  displayName?: string;
  envFile?: string;
  claudeBin?: string;
  nodeBin?: string;
  testOnly?: boolean;
}

// Track a directory on this machine — the MCP twin of the "Add directory" button.
export interface AddLocalPeerRequest {
  type: 'add_local_peer';
  id: string;
  rootConversationId: string;
  path: string;
  displayName?: string;
  testOnly?: boolean;
}

// Untrack a peer named by id, path or name (whichever the tool call gave).
export interface RemovePeerRequest {
  type: 'remove_peer';
  id: string;
  rootConversationId: string;
  peerId?: string;
  path?: string;
  name?: string;
}

// Open a Claude session that already exists on a remote peer's machine as a
// pinned chat (main validates and plans it: connect-session.ts).
export interface ConnectSessionRequest {
  type: 'connect_session';
  id: string;
  rootConversationId: string;
  peer: string;
  sessionId: string;
  title: string;
  cwd?: string;
  fork?: boolean;
  readOnly?: boolean;
  focus?: boolean;
  launcher?: string[];
}

// Branch a copy of a chat on the app's machine — the MCP twin of the Fork
// button. With neither id, main forks the asking chat (rootConversationId).
export interface ForkConversationRequest {
  type: 'fork_conversation';
  id: string;
  rootConversationId: string;
  conversationId?: string;
  sessionId?: string;
  // true = show the fork at once. Default: created in the background.
  focus?: boolean;
}

// The `*_routine` tools. `args` is the tool call's arguments untouched: main
// owns the routines store, so it also owns their validation (routines-mcp.ts).
// The `mobile_*` tools: read / change the phone gateway setup in the running app.
export interface MobileRequest { type: 'mobile'; id: string; rootConversationId: string; op: string; args: Record<string, unknown> }

export interface RoutinesRequest {
  type: 'routines';
  id: string;
  rootConversationId: string;
  op: string;
  args: Record<string, unknown>;
}

// The `notify` tool: raw tool arguments travel untouched, main validates them (notifications-mcp.ts).
export interface NotifyRequest { type: 'notify'; id: string; rootConversationId: string; args: Record<string, unknown> }

// Sent once, fire-and-forget, by the MCP server right after it starts. A routine
// chat that never says hello ran without its tools; the scheduler warns about it.
export interface HelloRequest { type: 'hello'; id: string; rootConversationId: string; pid: number; startedAt: string }

export type BridgeEnvelope = Record<string, unknown>;

export interface BridgeHandlers {
  // `progress` sends an interim frame to the caller; a no-op unless it asked for them.
  onDelegate: (req: DelegateRequest, progress: (frame: Record<string, unknown>) => void) => Promise<BridgeEnvelope>;
  onOpenFile: (req: OpenFileRequest) => Promise<BridgeEnvelope>;
  // Optional so an app build that does not serve them yet still type-checks;
  // the router answers a clean failure instead of misrouting to delegate.
  onListPeers?: (req: ListPeersRequest) => Promise<BridgeEnvelope>;
  onWhoami?: (req: WhoamiRequest) => Promise<BridgeEnvelope>;
  onAddRemotePeer?: (req: AddRemotePeerRequest) => Promise<BridgeEnvelope>;
  onAddLocalPeer?: (req: AddLocalPeerRequest) => Promise<BridgeEnvelope>;
  onRemovePeer?: (req: RemovePeerRequest) => Promise<BridgeEnvelope>;
  onConnectSession?: (req: ConnectSessionRequest) => Promise<BridgeEnvelope>;
  onForkConversation?: (req: ForkConversationRequest) => Promise<BridgeEnvelope>;
  onRoutines?: (req: RoutinesRequest) => Promise<BridgeEnvelope>;
  onMobile?: (req: MobileRequest) => Promise<BridgeEnvelope>;
  onNotify?: (req: NotifyRequest) => Promise<BridgeEnvelope>;
  onHello?: (req: HelloRequest) => Promise<BridgeEnvelope>;
  onDelegationStatus?: (req: DelegationStatusRequest) => Promise<BridgeEnvelope>;
}

type BridgeRequest = DelegateRequest | OpenFileRequest | ListPeersRequest | WhoamiRequest | AddRemotePeerRequest | AddLocalPeerRequest | RemovePeerRequest | ConnectSessionRequest | ForkConversationRequest | RoutinesRequest | MobileRequest | NotifyRequest | HelloRequest | DelegationStatusRequest;

function unsupported(type: string): Promise<BridgeEnvelope> {
  return Promise.resolve({ status: 'failure', error: `${type} not supported by this Peers Flow` });
}

/** Handle to a running bridge: query its liveness or shut it down. */
export interface PeersBridge {
  /** A fresh snapshot of the bridge's reachability, for the UI health dot. */
  health: () => BridgeHealth;
  /** Stop the watchdog, close the server, and remove the socket file. */
  stop: () => void;
}

// How often the watchdog re-checks the socket. The socket can be silently
// disabled if something deletes the file out from under a live listener (a
// bound-but-unlinked socket stays "listening" yet is unreachable — ENOENT on
// connect). A cheap periodic check turns "dead until restart" into "self-heals
// within one tick".
const WATCHDOG_INTERVAL_MS = 10_000;

export function startPeersBridge(
  socketPath: string,
  handlers: BridgeHandlers,
): PeersBridge {
  let server: net.Server | null = null;
  let stopped = false;

  const makeServer = (): net.Server => {
    const s = net.createServer((sock) => {
      let buffer = '';
      let handled = false;
      sock.setEncoding('utf8');
      sock.on('data', (chunk: string) => {
        buffer += chunk;
        const nl = buffer.indexOf('\n');
        if (nl < 0 || handled) return;
        handled = true;
        const line = buffer.slice(0, nl).trim();
        let req: BridgeRequest & { id?: string } | null = null;
        try {
          req = JSON.parse(line) as BridgeRequest;
        } catch {
          sock.end(`${JSON.stringify({ type: 'result', id: '', envelope: { status: 'failure', error: 'bad request json' } })}\n`);
          return;
        }
        const reply = (envelope: BridgeEnvelope) => {
          try { sock.end(`${JSON.stringify({ type: 'result', id: req!.id, envelope })}\n`); } catch { /* socket gone */ }
        };
        // Route by request type. Anything without an explicit type is a delegate
        // (the original, pre-open_file protocol).
        let run: Promise<BridgeEnvelope>;
        if (req.type === 'open_file') run = handlers.onOpenFile(req as OpenFileRequest);
        else if (req.type === 'list_peers') {
          run = handlers.onListPeers ? handlers.onListPeers(req as ListPeersRequest) : unsupported('list_peers');
        } else if (req.type === 'whoami') {
          run = handlers.onWhoami ? handlers.onWhoami(req as WhoamiRequest) : unsupported('whoami');
        } else if (req.type === 'add_remote_peer') {
          run = handlers.onAddRemotePeer ? handlers.onAddRemotePeer(req as AddRemotePeerRequest) : unsupported('add_remote_peer');
        } else if (req.type === 'add_local_peer') {
          run = handlers.onAddLocalPeer ? handlers.onAddLocalPeer(req as AddLocalPeerRequest) : unsupported('add_local_peer');
        } else if (req.type === 'remove_peer') {
          run = handlers.onRemovePeer ? handlers.onRemovePeer(req as RemovePeerRequest) : unsupported('remove_peer');
        } else if (req.type === 'connect_session') {
          run = handlers.onConnectSession ? handlers.onConnectSession(req as ConnectSessionRequest) : unsupported('connect_session');
        } else if (req.type === 'fork_conversation') {
          run = handlers.onForkConversation ? handlers.onForkConversation(req as ForkConversationRequest) : unsupported('fork_conversation');
        } else if (req.type === 'routines') {
          run = handlers.onRoutines ? handlers.onRoutines(req as RoutinesRequest) : unsupported('routines');
        } else if (req.type === 'mobile') {
          run = handlers.onMobile ? handlers.onMobile(req as MobileRequest) : unsupported('mobile');
        } else if (req.type === 'notify') {
          run = handlers.onNotify ? handlers.onNotify(req as NotifyRequest) : unsupported('notify');
        } else if (req.type === 'hello') {
          run = handlers.onHello ? handlers.onHello(req as HelloRequest) : unsupported('hello');
        } else if (req.type === 'delegation_status') {
          run = handlers.onDelegationStatus ? handlers.onDelegationStatus(req as DelegationStatusRequest) : unsupported('delegation_status');
        } else if (req.type === undefined || req.type === 'delegate') {
          const wantsProgress = (req as DelegateRequest).progress === true;
          run = handlers.onDelegate(req as DelegateRequest, (frame) => {
            if (!wantsProgress) return;
            try { sock.write(`${JSON.stringify({ ...frame, type: 'progress', id: req!.id })}\n`); } catch { /* socket gone */ }
          });
        }
        // A type this build does not know (a newer MCP server talking to an
        // older app) must fail cleanly, never spawn an agent as a "delegate".
        else run = unsupported(String((req as { type?: unknown }).type));
        run
          .then(reply)
          .catch((e) => reply({ status: 'failure', error: `bridge error: ${(e as Error).message}` }));
      });
      sock.on('error', () => { /* client vanished mid-flight; nothing to do */ });
    });
    s.on('error', (err) => {
      // EADDRINUSE / permission errors land here; the watchdog will retry a bind.
      console.error('[peersflow] bridge server error', err);
    });
    return s;
  };

  const bind = (): void => {
    if (stopped) return;
    // A stale socket file (a previous run, or one left behind) makes listen()
    // fail with EADDRINUSE, so clear it first, then bind a fresh one.
    try { fs.unlinkSync(socketPath); } catch { /* not present */ }
    server = makeServer();
    server.listen(socketPath, () => {
      console.log('[peersflow] bridge listening at', socketPath);
    });
  };

  bind();

  // Watchdog: if the socket file vanished or the server dropped out of the
  // listening state, rebind so the bridge recovers on its own instead of
  // silently forcing every delegate onto the unwatchable headless fallback.
  const watchdog = setInterval(() => {
    if (stopped) return;
    const fileOk = fs.existsSync(socketPath);
    const listening = !!server?.listening;
    if (!fileOk || !listening) {
      console.error(`[peersflow] bridge unhealthy (socketFile=${fileOk} listening=${listening}) — rebinding`);
      try { server?.close(); } catch { /* ignore */ }
      bind();
    }
  }, WATCHDOG_INTERVAL_MS);
  watchdog.unref?.();

  return {
    health: (): BridgeHealth => {
      const listening = !stopped && !!server?.listening;
      const socketFileExists = !stopped && fs.existsSync(socketPath);
      return { socketPath, listening, socketFileExists, healthy: listening && socketFileExists };
    },
    stop: (): void => {
      stopped = true;
      clearInterval(watchdog);
      try { server?.close(); } catch { /* ignore */ }
      try { fs.unlinkSync(socketPath); } catch { /* ignore */ }
    },
  };
}
