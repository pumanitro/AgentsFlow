import type { Routine, RoutineInput, RoutinePatch, RoutineRun, RoutinesSnapshot } from './routines';   // type-only, cycle is fine
import type { NotificationsSnapshot, UserNotification } from './notifications';   // type-only, cycle is fine
import type { ServiceActionResult, ServicesMode, ServicesSnapshot } from './services';   // type-only, cycle is fine
import type { HookGuardsSnapshot } from './hookguards';   // type-only, cycle is fine
import type { MobileApi } from './mobile';   // type-only, cycle is fine
import type { ChatOpenReport, RendererStallReport } from './chat-open';   // type-only

export type AgentProvider = 'claude' | 'codex';

// Where a conversation forked to the other provider came from. A conversation
// belongs to one provider for its whole life; the only way across is "Fork to
// Codex" / "Fork to Claude", which starts a NEW conversation on the other side
// seeded with a condensed transcript of this one. This record names that
// source so the seed can be built when the new side first speaks.
export interface ConversationHandover {
  from: AgentProvider;
  // The Claude session (from === 'claude') or Codex thread (from === 'codex')
  // whose transcript is condensed into the first message on the new side.
  sessionId?: string;
  threadId?: string;
  directoryPath?: string;
  at: string;
  reason?: string;
}

// One saved Codex (ChatGPT) sign-in. `configDir` is the vault holding its
// auth.json — switching copies it into the Codex home the CLI reads.
export interface CodexAccount {
  id: string;
  email: string;
  label?: string;
  plan?: string;
  accountId?: string;
  configDir: string;
  addedAt: string;
}

// A model the Codex CLI offers, as reported by `model/list`.
export interface CodexModel {
  id: string;
  displayName: string;
  isDefault: boolean;
  description?: string;
}

export interface TrackedDirectory {
  id: string;
  path: string;
  displayName: string;
  addedAt: string;
  // A local peer's name pinned by `add_local_peer({ display_name })`; without
  // it the name is derived from the path and recomputed as peers come and go.
  customName?: string;
  // Set when this peer lives on another machine reached over SSH. `path` is
  // then a path on THAT machine and must never be stat-ed locally.
  remote?: RemotePeerSpec;
  // What we last learned about a remote peer (skills, CLAUDE.md, versions).
  // Persisted so registry/bootstrap prompts work while the host is offline.
  remoteCache?: RemotePeerCache;
}

// ---- Remote peers ----------------------------------------------------------
// How to reach a remote peer's machine. Everything the app runs there goes
// through `ssh` with these settings, so a peer is just "a directory over SSH".
export interface RemotePeerSpec {
  host: string;                 // ssh host name or IP
  user: string;                 // ssh login
  sshArgs: string[];            // extra argv for every ssh invocation (identity, ProxyCommand, …); [] allowed
  claudeBin: string;            // 'claude' unless the user overrides; resolved on the remote PATH
  nodeBin: string;              // 'node' unless overridden
  envFile?: string;             // remote file sourced (`set -a; . f; set +a`) before every claude/node command; may start with '~'
  extraPath: string[];          // prepended to PATH on the remote; default DEFAULT_EXTRA_PATH
  permissionMode: 'bypassPermissions';
}
// A project-scope slash command / skill found in a remote peer's `.claude`.
export interface RemotePeerSkill { name: string; description: string; kind: 'command' | 'skill' }
// Snapshot of a remote peer directory, refreshed whenever its host connects.
// It stands in for the local fs reads registry.buildPeerInfo does for local peers.
export interface RemotePeerCache {
  refreshedAt: string;
  exists: boolean; hasClaudeMd: boolean; hasAgentsMd: boolean; hasProjectMcp: boolean; hasCodexConfig: boolean;
  skills: RemotePeerSkill[];     // project scope only (same rules as registry.readProjectSkills), max 24
  hostname: string; home: string; claudeVersion: string; nodeVersion: string;
}
// Connection lifecycle of one SSH host (shared by every remote peer on it).
export type RemoteHostState = 'connecting' | 'ready' | 'unreachable';
// What the sidebar shows about a host: state, versions, and which peers ride on it.
export interface RemoteHostStatus {
  hostKey: string; state: RemoteHostState; since: string; error?: string;
  hostname?: string; home?: string; claudeVersion?: string; nodeVersion?: string; bundleHash?: string;
  bridgeForwarded: boolean; agentPid?: number; directoryIds: string[];
}
// Answer of the "Test connection" button in the add-remote form.
export interface RemoteProbeResult { ok: boolean; error?: string; hostname?: string; home?: string; claudeVersion?: string; nodeVersion?: string; dirExists?: boolean }
// What the add-remote form submits: connection settings plus the remote path.
export type AddRemoteRequest = RemotePeerSpec & { path: string; displayName?: string };

// What a chat is for. Only a routine's chat may reach the user's bell (notify);
// a casual chat answers in the chat itself. Missing on rows older than this
// field: resolveChatKind() treats a row a routine run points at as 'routine'.
export type ChatKind = 'routine' | 'chat' | 'voice';   // 'voice' = a task spoken on the phone (mobile gateway); cannot notify — only routines can

// test
export interface Conversation {
  provider?: AgentProvider; // Missing on legacy records means Claude.
  model?: string;
  lastResult?: string;
  // Set on a conversation forked from the other provider until its first turn
  // has been sent with the condensed transcript of the source; then this clears.
  handover?: ConversationHandover;
  id: string;
  sessionId: string;
  daemonShort: string;
  sessionName: string;
  directoryId: string;
  directoryPath: string;
  displayName: string;
  title: string;
  description: string;
  pinned: boolean;
  attachments?: string[];
  state: string;
  status: string;
  intent: string;
  createdAt: string;
  // ISO timestamp of the most recent pin→unpin transition. In AgentsFlow an
  // unpinned conversation means the task is considered "done", so this doubles
  // as the completion time. Undefined while still pinned / never unpinned.
  unpinnedAt?: string;
  lastPrompt: string;
  // Set when this conversation was spawned by a peer delegation (the `delegate`
  // MCP tool). Holds the id of the *root* conversation that requested it, so the
  // UI can nest it under its parent and the root's session view can show a live
  // "a peer is working" banner. Undefined for normal user-spawned conversations.
  delegatedByConversationId?: string;
  // Set when this conversation is a fork of another session. `sessionId` is
  // pre-assigned at fork time (passed to the CLI via `--session-id`), but the
  // transcript only materializes on first attach, which runs
  // `claude --resume <forkFromSessionId> --fork-session`. The field stays set —
  // attach routing checks the transcript file on disk to decide whether the
  // fork still needs to be performed, so a failed fork just retries.
  forkFromSessionId?: string;
  // Absolute path of the git worktree this chat is working inside, when that
  // differs from the peer's own directory. Nothing needs to observe worktree
  // *creation* to know this: a session that enters a worktree reports the new
  // cwd, so the association is simply read off the session rather than tracked.
  // Two sources, in order of authority:
  //   1. `claude agents --json` → row.cwd, while the daemon is alive (the
  //      poller reconciles it every tick, so a chat that moves is followed);
  //   2. the transcript's most recent `cwd`, backfilled lazily for chats whose
  //      daemon has already exited.
  // Persisted so the association outlives the process that established it.
  // Undefined means "the peer's own working tree" — the default.
  worktreePath?: string;
  // hostKey (`user@host`) of the remote peer this conversation runs on.
  // Undefined = this machine. Every CLI/PTY/status call routes on it.
  host?: string;
  // The run contract: how far this chat is meant to go on its own. Undefined
  // reads as 'once' (see renderer/lib/contract.ts `effectiveContract`).
  contract?: RunContract;
  // Who chose the contract — the composer chip, a skill's frontmatter, an
  // inference from the transcript, or nobody.
  contractSource?: ContractSource;
  // The Keeper's own bookkeeping for this chat (see electron/keeper/keeper.ts).
  keeper?: KeeperConvState;
  // ISO time the chat's peersflow MCP server said hello over the bridge (main
  // handleHello). Undefined = its Peers Flow tools never came up, or the chat
  // predates the hello protocol; the routine scheduler warns on a routine run's.
  mcpReadyAt?: string;
  chatKind?: ChatKind;
  // Set only on rows created by the connect_session MCP tool (see
  // ConversationConnect). Undefined for every other conversation.
  connect?: ConversationConnect;
}

// A row created by the connect_session MCP tool: it opens a Claude session that
// already exists on a remote peer's machine. ONLY rows carrying this record get
// the cwd override / launcher / read-only flags; every other row is untouched.
export interface ConversationConnect {
  sourceSessionId: string;   // the session named in connect_session
  cwd: string;               // absolute dir on conv.host the session was created in (inside the peer's path)
  fork?: true;               // conv.sessionId is a NEW pre-assigned uuid branched from sourceSessionId
  readOnly?: true;           // only with fork: --permission-mode manual --tools Read,Grep,Glob --strict-mcp-config, no peersflow MCP
  launcher?: string[];       // argv prefix run instead of bare claude; "{conversationId}" is substituted at spawn
  connectedAt: string;       // ISO
}

// Pushed on 'navigate:openConversation' to open a chat (e.g. after connect_session).
export interface OpenConversationNavPayload { conversationId: string; directoryId: string }

export interface PinnedDivider {
  id: string;
  title: string;
  createdAt: string;
}

// A plain task row in the pinned list — scoped to a peer but with no agent
// session behind it. Lives alongside conversations/dividers in `pinnedOrder`;
// marking it done removes it from the list and surfaces it in History (the
// same lifecycle as unpinning a conversation), from where it can be restored.
export interface PinnedTodo {
  id: string;
  // The peer this task belongs to (TrackedDirectory.id).
  directoryId: string;
  // Single text field — todos have no title/description split.
  text: string;
  createdAt: string;
  done: boolean;
  // When it was last marked done; mirrors Conversation.unpinnedAt and drives
  // the History timeline bucket. Cleared again on undo/restore.
  doneAt?: string;
  // When set, the task is NESTED under this conversation — rendered as a child
  // row of it (like a delegated peer) instead of standing on its own line in
  // the pinned list. Nested tasks never enter pinnedOrder; their place is their
  // parent's, and they die with it.
  conversationId?: string;
}

export type PinnedItemRef =
  | { kind: 'conversation'; id: string }
  | { kind: 'divider'; id: string }
  | { kind: 'todo'; id: string };

// A slash command / skill discoverable under a `.claude` directory. Surfaced
// in the Spawn bar's autocomplete when the prompt starts with "/".
export interface SlashCommand {
  // The base name without extension, e.g. "smart-commit". For nested command
  // folders this is namespaced with ":" (e.g. "git:commit").
  name: string;
  // What gets inserted into the prompt, e.g. "/smart-commit".
  invocation: string;
  // One-line summary pulled from YAML frontmatter `description:` if present,
  // otherwise the first non-empty line of the file.
  description: string;
  // Where it was found. Project (the spawn target's .claude) shadows user (~/.claude).
  scope: 'project' | 'user';
  // A plain command (.claude/commands/*.md) or a skill (.claude/skills/*/SKILL.md).
  kind: 'command' | 'skill';
  // Absolute path to the backing file.
  source: string;
  // The run contract a skill/command declares in its frontmatter `contract:`
  // (once | until-done | forever). Absent when it declares none.
  contract?: RunContract;
}

export interface SpawnRequest {
  provider?: AgentProvider;
  directoryId: string;
  prompt: string;
  attachments?: string[];
  // Model alias passed straight to `claude --model` (e.g. 'fable', 'opus',
  // 'sonnet', 'haiku'). Omitted ⇒ the session uses the user's configured default.
  model?: string;
  // The composer chip's pick. Omitted ⇒ the main process falls back to the
  // contract of the first `/skill` named in the prompt, else none.
  contract?: RunContract;
}

export interface SpawnResult {
  conversationId: string;
  sessionId: string;
  daemonShort: string;
}

// Payload broadcast to the renderer when a file should be opened in the app's
// file view. `filePath` is absolute. When `conversationId` is set, the file
// belongs to that conversation's directory, so the renderer opens it inside that
// session's file pane (which keeps the Chat/File toggle) instead of the
// standalone directory Preview page.
export interface OpenFileNavPayload {
  directoryId: string;
  conversationId?: string;
  filePath: string;
  line?: number;
}

// ---- Peers Flow MCP server (peer awareness + delegation) -------------------

export interface McpToolSummary {
  // Fully-qualified tool name as the peer would call it, e.g.
  // "mcp__peersflow__delegate".
  name: string;
  title: string;
  description: string;
  usage: string;
}

export interface McpPeerSummary {
  id: string;
  displayName: string;
  path: string;
  exists: boolean;
  // True when the directory has its own `.mcp.json` (its own connections).
  hasProjectMcp: boolean;
  // Names of the skills/commands this peer exposes.
  skills: string[];
}

// Everything the "MCP server" preview modal needs: connection details, the
// tools the server exposes, and a snapshot of the current peer registry.
/**
 * Liveness of the delegation bridge — the unix-domain socket the MCP server
 * calls back on to spawn *tracked, watchable* peer sessions. When it is down,
 * `delegate` returns an explicit failure. The UI surfaces a dead bridge instead
 * of silently launching duplicate, untracked work.
 */
export interface BridgeHealth {
  socketPath: string;
  // The main-process server reports itself as accepting connections.
  listening: boolean;
  // The socket file is present on disk. A bound-but-unlinked socket is
  // unreachable by any NEW client (ENOENT on connect) even while `listening` is
  // true — that exact split is the failure that silently disables delegation.
  socketFileExists: boolean;
  // Both of the above: the bridge is actually reachable by the MCP server.
  healthy: boolean;
}

export interface McpServerInfo {
  serverName: string;
  // Whether the compiled server script is present on disk (wired into spawns).
  connected: boolean;
  scriptPath: string;
  configPath: string;
  // The exact `--mcp-config` JSON every spawned session loads.
  configJson: string;
  tools: McpToolSummary[];
  peers: McpPeerSummary[];
  // Live delegation-bridge liveness (set by the `mcp:info` IPC handler).
  bridge?: BridgeHealth;
}

// ---- Plan usage meters -----------------------------------------------------
// One usage limit as shown on Claude's Usage screen, normalised from the
// `/api/oauth/usage` endpoint's `limits[]`. `group` splits the rolling session
// window from the weekly windows; `severity` drives the bar colour.
export interface UsageMeter {
  // Stable identity for React keys: 'session' | 'weekly_all' | 'weekly:<model>'.
  key: string;
  // Human label: 'Current session' | 'All models' | a model name like 'Fable'.
  label: string;
  group: 'session' | 'weekly';
  // Percent of the window consumed, 0–100 (rounded).
  percent: number;
  severity: 'normal' | 'warning' | 'danger';
  // ISO timestamp when this window resets, or null if the API omitted it.
  resetsAt: string | null;
  // Whether this is currently the binding limit (per the API).
  isActive: boolean;
}

export interface UsageSnapshot {
  meters: UsageMeter[];
  // ISO timestamp of when this data was fetched (for the "updated" line).
  fetchedAt: string;
  // Plan tag, e.g. 'Max (20x)' — best-effort from the stored subscription info.
  plan?: string;
  // Where the numbers came from. Absent = the usage endpoint. 'token-probe' =
  // the rate-limit headers of a tiny message sent with the one-year token;
  // weekly only unless a 5h header came back.
  source?: 'token-probe';
}

export type UsageResult =
  | { ok: true; snapshot: UsageSnapshot }
  // `reason` lets the UI pick the right empty state without string-matching:
  //  - no-auth : no Claude Code credentials on this machine
  //  - expired : the token was rejected (401/403)
  //  - network : the request itself failed (offline, DNS, timeout)
  //  - unknown : reachable but unexpected status/body
  | { ok: false; reason: 'no-auth' | 'expired' | 'network' | 'unknown'; error: string };

// ---- Performance monitor ---------------------------------------------------
// One live sample for the sidebar Performance panel: the machine, this app's
// own processes, the main event loop, and the per-operation timings perf.ts
// already keeps for main.log — so "why is it laggy" is answerable from the UI
// without opening the log.
export interface PerfOpRow {
  label: string;
  count: number;
  totalMs: number;
  avgMs: number;
  maxMs: number;
  maxPeer?: string;
  // Samples in this window that crossed the slow threshold.
  overCount: number;
}

export interface PerfSlowOp {
  at: string;
  label: string;
  ms: number;
  peer?: string;
}

// One row of the "top CPU consumers" table: processes aggregated by name,
// with "who runs them": how many sit under an agent, and the biggest groups
// by origin (Chrome profile, node project, docker container…).
export interface PerfProcGroup {
  label: string;
  count: number;
  cpu: number;
}

export interface PerfProcRow {
  name: string;
  cpu: number;
  rssMB: number;
  count: number;
  // Processes in this row whose ancestor is a running agent (claude process).
  underAgents: { count: number; cpu: number };
  groups: PerfProcGroup[];
}

export interface PerfContainerRow {
  name: string;
  cpu: number;
  memMB: number;
}

// What an agent's subprocesses are doing, bucketed. `claude` is the agent
// process itself — Read/Write/Edit and model I/O happen in-process, so file
// work shows up there, not as a child.
export type PerfToolCategory = 'claude' | 'search' | 'git' | 'test' | 'build' | 'shell' | 'mcp' | 'browser' | 'other';

// Thread counts from one `ps -M` census. `running` is the number of threads
// on a CPU at that instant (state R) — the literal "threads in use"; the load
// average is its smoothed cousin.
export interface PerfThreadTotals {
  total: number;
  running: number;
  underAgents: number;
}

export interface PerfToolRow {
  name: string;
  // Short human-readable arguments, e.g. "exec vitest run --shard=2/4".
  cmd: string;
  category: PerfToolCategory;
  cpu: number;
  rssMB: number;
  count: number;
  // Threads across the grouped processes (absent from an older main process).
  threads?: number;
}

// One running `claude` process billed for everything under it in the process
// tree (nearest-agent-ancestor attribution, so a delegated peer session is its
// own row rather than folded into its parent).
export interface PerfAgentRow {
  pid: number;
  // session: `claude --resume/--session-id …` (an AgentsFlow chat, or a
  // terminal one); spare: a `--bg` daemon worker (claimed or idle).
  kind: 'session' | 'spare';
  sessionId: string | null;
  conversationId: string | null;
  title: string | null;
  peer: string | null;
  status: string | null;
  // Whole subtree, self included.
  cpu: number;
  selfCpu: number;
  rssMB: number;
  procs: number;
  // Threads in the whole subtree (absent from an older main process).
  threads?: number;
  tools: PerfToolRow[];
}

// One tool subprocess group (name + args) billed to one agent: the flat,
// cross-agent view of "which command is burning CPU right now". `pid` is the
// owning agent (PerfAgentRow.pid / PerfHistory.agentNames key).
export interface PerfActionRow extends PerfToolRow {
  pid: number;
}

export interface PerfAgentsSummary {
  rows: PerfAgentRow[];
  totalCpu: number;
  byCategory: Partial<Record<PerfToolCategory, number>>;
  // Hottest actions across every agent, not just each agent's top few.
  topActions: PerfActionRow[];
  // Threads in every agent subtree combined (absent from an older main process).
  threads?: number;
}

// One point of the rolling history behind the Timeline charts, sampled every
// few seconds in the main process. Census-derived fields are null until the
// first `ps` census exists and repeat the latest census between refreshes.
export interface PerfHistoryPoint {
  t: number; // epoch ms
  cpuBusyPct: number | null;
  load1: number;
  memUsedPct: number | null;
  // Worst event-loop lag since the previous point.
  lagMaxMs: number;
  mainCpuPct: number;
  rendererCpuPct: number;
  agentsCpu: number | null;
  byCategory: Partial<Record<PerfToolCategory, number>> | null;
  // Top agents at that census, by pid — names live in PerfHistory.agentNames.
  agents: Array<{ pid: number; cpu: number }> | null;
  // Top machine-wide commands at that census (Docker VM, Chrome, node…).
  topProcs: Array<{ name: string; cpu: number }> | null;
  // Hottest agent actions (command + owning agent) at that census.
  topActions: PerfActionRow[] | null;
  // Thread census at that sample (null before the first one / unsupported).
  threads: PerfThreadTotals | null;
}

export interface PerfHistory {
  intervalMs: number;
  points: PerfHistoryPoint[];
  agentNames: Record<string, { title: string | null; peer: string | null; kind: 'session' | 'spare' }>;
}

export interface PerfSnapshot {
  at: string;
  system: {
    // Whole-machine busy percentage across all cores (null until two samples exist).
    cpuBusyPct: number | null;
    load1: number;
    load5: number;
    load15: number;
    cores: number;
    memTotalMB: number;
    memUsedMB: number;
    memUsedPct: number;
    swapUsedMB: number;
    // macOS kernel memory-pressure level (null where unavailable). More honest
    // than a used-% on a machine whose file cache counts as "used".
    memPressure: 'normal' | 'warning' | 'critical' | null;
    // Thread census (`ps -M`): every thread on the machine, the ones on a CPU
    // at sample time, and the ones belonging to agent subtrees. Null until the
    // first census / where unsupported.
    threads: PerfThreadTotals | null;
  };
  app: {
    uptimeS: number;
    mainCpuPct: number;
    // Split of mainCpuPct: share of wall time the JS event loop was busy, and
    // what the process burned outside it (Chromium/AppKit native work). A high
    // nativeCpuPct with an idle loop is the macOS event-monitor leak — see
    // sysmon.nativeOverheadPct. Absent from an older main.
    loopBusyPct?: number;
    nativeCpuPct?: number;
    mainRssMB: number;
    heapMB: number;
    // Summed over every renderer / GPU / utility child of this app.
    rendererCpuPct: number;
    rendererRssMB: number;
    gpuCpuPct: number;
    totalRssMB: number;
  };
  loop: {
    // Main-process event-loop lag: the last 500 ms tick's drift, plus the worst
    // and mean drift over the trailing minute. Under CPU starvation this also
    // measures how long the OS left the process unscheduled — which is exactly
    // what the user feels as lag.
    lagNowMs: number;
    lagMaxMs: number;
    lagAvgMs: number;
    stalls: number;
    lastStallAt: string | null;
    lastStallMs: number;
  };
  // The health-heartbeat fields (PTY counts, watchers, convs, bridge state).
  resources: Record<string, number | boolean | string>;
  // When the machine census (ps / vm_stat / pressure) was last refreshed. It
  // runs in the background so a snapshot never waits on a starved `ps`; null
  // until the first one lands.
  censusAt: string | null;
  // Per-agent CPU: every `claude` process and the tool subprocesses under it.
  agents: PerfAgentsSummary | null;
  // Machine-wide process census (null until the first `ps` completes, or if it failed).
  processes: {
    total: number;
    claude: number;
    claudeRssMB: number;
    node: number;
    vitest: number;
    chrome: number;
    topCpu: PerfProcRow[];
  } | null;
  // `docker stats`, only when a Docker VM is running (null otherwise / if slow).
  docker: { containers: number; top: PerfContainerRow[] } | null;
  ops: {
    windowSince: string;
    rows: PerfOpRow[];
    recentSlow: PerfSlowOp[];
  };
  logPath: string | null;
}

// A perf report written to disk so a spawned Claude Code session can read it:
// the markdown digest a human (or an agent) reads, plus the raw JSON samples
// behind it. Both live under `<userData>/perf-reports/`.
export interface PerfReportResult {
  markdownPath: string;
  jsonPath: string;
  // Window the report covers, in minutes (the Timeline range the user picked).
  rangeMin: number;
  // History points that fell inside that window.
  samples: number;
  // "15 min · 180 samples · danger" — one line for the composer.
  summary: string;
}

// ---- Account pool ----------------------------------------------------------
// One Anthropic account in the switchable pool. Each has its own isolated
// credential home (`configDir`), which Claude Code keys its keychain slot off —
// so `configDir` is permanent: moving it orphans that account's credentials.
export interface Account {
  id: string;
  // The address this account signs in with — any domain, Google Workspace
  // included. Also its label in the UI and the value verified against
  // `claude auth status` after login.
  email: string;
  // Optional friendly name; memberships sharing an email remain distinct.
  label?: string;
  orgName?: string;
  // Vault path passed as CLAUDE_CONFIG_DIR. Permanent — see above.
  configDir: string;
  // Identity as reported by the CLI after a successful login. `accountUuid` is
  // paired with orgId distinguishes personal and managed memberships.
  accountUuid?: string;
  orgId?: string;
  // 'max' | 'pro' | … straight from `claude auth status --json`.
  subscriptionType?: string;
  addedAt: string;
  // Set (to a human-readable reason) while this account's stored sign-in is
  // known dead — its refresh token was rejected by the token server, so nothing
  // short of a fresh login brings it back. Runtime-only: filled into snapshots
  // by the main process, never persisted.
  needsLogin?: string;
  // Long-lived (one-year, inference-only) token minted by the app for this
  // account — what every chat spawned while it is active runs on. The token
  // itself lives in the keychain (electron/long-lived-token.ts); only its
  // bookkeeping is persisted here.
  tokenExpiresAt?: string;
  tokenMintedAt?: string;
  tokenScopes?: string[];
  // Runtime-only (filled into snapshots by main, never persisted): whether the
  // keychain holds this account's token right now.
  hasToken?: boolean;
  // Set when Claude Code cleared the signed-in slot right after this token was
  // installed — the token is dead; chats fell back to the stored sign-in.
  tokenRejected?: string;
}

export type MintTokenReason = 'cancelled' | 'timeout' | 'mismatch' | 'denied' | 'network' | 'busy' | 'unknown';
export type MintTokenResult =
  | { ok: true; account: Account }
  | { ok: false; reason: MintTokenReason; error: string };

export interface CodexAccountStatus {
  signedIn: boolean;
  email?: string;
  plan?: string;
  authType?: string;
  error?: string;
  usage: UsageResult;
}

export interface AccountsSnapshot {
  accounts: Account[];
  // Which account's credentials currently sit in the slot Claude Code reads.
  // null when the pool has never been switched into (the pre-existing login is
  // still in place and is not part of the pool).
  activeId: string | null;
  // Set only when the active account's sign-in is broken in a way the app cannot
  // repair by itself. Divergence between the two copies of a token is fixed
  // silently on a timer; this is reserved for "there is nothing left to restore",
  // which is the one case that really does need the user.
  authIssue?: string | null;
  // True when the signed-in keychain slot holds the active account's
  // long-lived token right now.
  tokenMode?: boolean;
  // Saved Codex sign-ins, and which of them is the CLI's current login (null
  // when the current login is not saved in the pool, or Codex is signed out).
  codexAccounts: CodexAccount[];
  activeCodexId: string | null;
}

export type ProbeCodexResult =
  | { status: 'pending' }
  | { status: 'ok'; account: CodexAccount }
  | { status: 'duplicate'; error: string };
export type SwitchCodexResult =
  | { ok: true; account: CodexAccount }
  | { ok: false; error: string };

// Started an add: the caller opens a terminal on `shellId` (the login command is
// already queued to run in it) and then polls `probeAccount(pendingId)`.
export type AddAccountResult =
  // `cwd` is where the login terminal opens — the renderer has no way to
  // resolve a home directory itself, and the shell attach rejects a fake path.
  | { ok: true; pendingId: string; shellId: string; email: string; cwd: string }
  | { ok: false; error: string };

// Polled while the login terminal is open. 'pending' means the browser flow has
// not completed yet; the two rejections tear the half-made vault back down.
export type ProbeAccountResult =
  | { status: 'pending' }
  | { status: 'ok'; account: Account }
  | { status: 'mismatch'; error: string }
  | { status: 'duplicate'; error: string };

export type SwitchAccountResult =
  | { ok: true; account: Account }
  | { ok: false; error: string };

// Automatic rotation: switch off the active account once its binding limit
// crosses `threshold`, so an unattended run rolls onto a fresh account instead
// of hitting the wall. Evaluated in the main process, so it fires with the
// window closed.
export interface RotationPolicy {
  enabled: boolean;
  // Percent of the binding limit at which to move (default 95).
  threshold: number;
  // When a chat actually hits the wall anyway — the threshold is a prediction
  // and predictions miss — switch on the spot and tell that chat to carry on,
  // instead of leaving it parked until someone reads the screen.
  resumeOnLimit: boolean;
}

export interface RotationStatus {
  // Human-readable account of the last thing rotation did or refused to do.
  lastEvent: string | null;
  lastEventAt: string | null;
  // Set when repeated failures stopped rotation; cleared by re-enabling it.
  disabledReason: string | null;
}

export interface AgentsFlowApi {
  // Mobile gateway controls (sidebar Mobile panel). Optional: absent in the browser mock.
  mobile?: MobileApi;
  listDirectories: () => Promise<TrackedDirectory[]>;
  addDirectory: () => Promise<TrackedDirectory | null>;
  removeDirectory: (id: string) => Promise<void>;

  // Lists the slash commands/skills available under `<dirPath>/.claude`
  // (project scope) merged with `~/.claude` (user scope). Pass null for the
  // user scope only. Project entries shadow user entries with the same name.
  // `directoryId` lets a remote peer be resolved by id, since its path means
  // nothing on this machine.
  listSlashCommands: (dirPath: string | null, directoryId?: string) => Promise<SlashCommand[]>;

  // Remote peers (directories on another machine over SSH).
  // Dry-run the connection + directory before adding it ('dirs:probeRemote').
  probeRemoteDirectory: (req: AddRemoteRequest) => Promise<RemoteProbeResult>;
  // Track a remote directory; returns at once, the cache fills in the background ('dirs:addRemote').
  addRemoteDirectory: (req: AddRemoteRequest) => Promise<{ ok: true; dir: TrackedDirectory } | { ok: false; error: string }>;
  // Current status of every SSH host that owns a tracked remote peer ('remote:hosts').
  listRemoteHosts: () => Promise<RemoteHostStatus[]>;
  // Drop and re-establish one host's connection ('remote:reconnect').
  reconnectRemoteHost: (hostKey: string) => Promise<void>;
  // Push whenever any host's status changes ('remote:hostsUpdated'). Returns an unsubscribe.
  onRemoteHostsUpdated: (cb: (hosts: RemoteHostStatus[]) => void) => () => void;
  // Push when the tracked directories change outside the renderer's own calls,
  // e.g. an agent added a remote peer over MCP ('dirs:updated'). Optional so a
  // stale preload degrades to "visible after the next reload".
  onDirectoriesUpdated?: (cb: (dirs: TrackedDirectory[]) => void) => () => void;

  // Connection info + tool catalogue + live peer registry for the MCP server
  // that powers peer awareness and delegation.
  getMcpServerInfo: () => Promise<McpServerInfo>;

  // Lightweight liveness of the delegation bridge socket — polled for the
  // at-a-glance health dot without rebuilding the whole MCP descriptor.
  getBridgeHealth: () => Promise<BridgeHealth>;

  // Live plan-usage meters (Current session / All models / per-model weekly),
  // read from the same authenticated endpoint that backs Claude Code's /usage
  // screen. Pass force=true to bypass the brief server-side cache (manual
  // refresh). Never throws — failures come back as { ok: false, reason }.
  getUsage: (force?: boolean) => Promise<UsageResult>;

  // One sample for the sidebar Performance panel (machine load, this app's
  // processes, event-loop lag, and the slowest main-thread ops right now).
  // Cheap enough to poll every few seconds while the panel is open.
  getPerfSnapshot: () => Promise<PerfSnapshot>;
  // The rolling history (≈1 h at 5 s) behind the Timeline charts.
  getPerfHistory: () => Promise<PerfHistory>;
  // Fire-and-forget reports the main process logs (shared/chat-open.ts). Optional:
  // the browser mock and an older preload simply lack them.
  reportChatOpen?: (report: ChatOpenReport) => void;
  reportRendererStall?: (report: RendererStallReport) => void;
  // Freezes what the Performance view is showing into files a spawned agent can
  // read: a markdown digest of the chosen window + the raw samples as JSON.
  savePerfReport: (rangeMin: number) => Promise<PerfReportResult>;

  // ---- Account pool ----
  // The switchable pool of Anthropic accounts. Switching swaps which account's
  // credentials sit in the keychain slot Claude Code reads — no browser, no
  // login: sessions already running pick it up on their next keychain read.
  getCodexAccount: (force?: boolean) => Promise<CodexAccountStatus>;
  listAccounts: () => Promise<AccountsSnapshot>;
  // Starts an add for an email address. Rejects malformed addresses and ones
  // already in the pool without touching anything.
  addAccount: (email: string, label?: string) => Promise<AddAccountResult>;
  // Polled while the login terminal is open; finalises the account once the
  // browser flow lands, or tears the vault down if it authorised the wrong one.
  probeAccount: (pendingId: string) => Promise<ProbeAccountResult>;
  // Abandons an in-progress add (modal closed) and removes the partial vault.
  cancelAddAccount: (pendingId: string) => Promise<void>;
  removeAccount: (id: string) => Promise<void>;
  switchAccount: (id: string) => Promise<SwitchAccountResult>;
  // Re-check (and if possible restore) the active account's sign-in right now.
  // Happens automatically on a timer; this is the button on the failure banner.
  repairAccounts: () => Promise<AccountsSnapshot>;
  // Usage meters for one pooled account, read with that account's own token —
  // works whether or not it is the active one.
  getAccountUsage: (id: string, force?: boolean) => Promise<UsageResult>;
  // Mint (or re-mint) this account's one-year token: opens the browser, waits
  // for the consent, verifies the identity, stores the token in the keychain.
  // Resolves when the flow ends (up to 5 min) — poll nothing.
  mintAccountToken: (id: string) => Promise<MintTokenResult>;
  cancelMintAccountToken: (id: string) => Promise<void>;
  onAccountsUpdated: (cb: (snapshot: AccountsSnapshot) => void) => () => void;

  // ---- The Codex pool ----
  // Adding runs `codex login` in a terminal with an isolated CODEX_HOME.
  addCodexAccount: (label?: string) => Promise<AddAccountResult>;
  probeCodexAccount: (pendingId: string) => Promise<ProbeCodexResult>;
  cancelAddCodexAccount: (pendingId: string) => Promise<void>;
  removeCodexAccount: (id: string) => Promise<void>;
  switchCodexAccount: (id: string) => Promise<SwitchCodexResult>;
  // Copies the CLI's current login into the pool without another browser flow.
  saveCurrentCodexLogin: (label?: string) => Promise<SwitchCodexResult>;
  // The models the Codex CLI offers right now (empty when it cannot be asked).
  listCodexModels: () => Promise<CodexModel[]>;

  // Automatic rotation at a usage threshold — what makes an unattended
  // overnight run possible without anyone clicking a switch.
  getRotationPolicy: () => Promise<{ policy: RotationPolicy; status: RotationStatus }>;
  setRotationPolicy: (policy: RotationPolicy) => Promise<{ policy: RotationPolicy; status: RotationStatus }>;
  onRotationStatus: (cb: (status: RotationStatus) => void) => () => void;

  listConversations: () => Promise<Conversation[]>;
  codexSnapshot: (id: string, older?: boolean) => Promise<import('./codex').CodexSnapshot>;
  codexSend: (id: string, prompt: string, images?: string[]) => Promise<void>;
  codexReply: (id: string, requestId: string | number, reply: import('./codex').CodexReply) => Promise<void>;
  onCodexUpdated: (cb: (snapshot: import('./codex').CodexSnapshot) => void) => () => void;
  spawnAgent: (req: SpawnRequest) => Promise<SpawnResult>;
  // Branches a copy of an existing conversation's session (`--fork-session`):
  // full history, new session id, independent from the original — the escape
  // hatch when the original is stuck (e.g. held by a crash-looping bg daemon).
  forkConversation: (conversationId: string) => Promise<{ conversationId: string }>;
  // Starts a NEW conversation on the other provider, seeded with a condensed
  // transcript of this one, and kicks it off so it is live at once. The source
  // keeps running where it is. `model` is the target provider's model alias;
  // omitted ⇒ that provider's default.
  forkConversationTo: (conversationId: string, provider: AgentProvider, model?: string) => Promise<{ conversationId: string }>;
  updateConversationTitle: (id: string, title: string) => Promise<void>;
  setConversationPinned: (id: string, pinned: boolean) => Promise<void>;
  stopAgent: (id: string) => Promise<void>;
  removeAgent: (id: string) => Promise<void>;
  removeDirectoryWithHistory: (id: string) => Promise<{ removedConversations: number }>;

  attachTerminal: (conversationId: string, cols: number, rows: number) => Promise<{ channelId: string; replay?: string }>;
  attachShellTerminal: (shellId: string, cwd: string, cols: number, rows: number) => Promise<{ channelId: string; replay: string }>;
  killShell: (shellId: string) => Promise<void>;
  writeTerminal: (channelId: string, data: string) => Promise<void>;
  // Paste into a chat that runs on ANOTHER machine. Claude Code there reads its
  // own machine's clipboard, so an image copied on this Mac never arrives; main
  // reads this Mac's clipboard instead: an image is uploaded next to the session
  // and its path pasted, text is pasted as text, and a bare Ctrl+V with nothing
  // to send is passed through unchanged ('term:pasteRemote').
  pasteIntoRemoteChat?: (conversationId: string, channelId: string, key: 'cmd' | 'ctrl') => Promise<{ kind: 'image' | 'text' | 'none'; path?: string; error?: string }>;
  resizeTerminal: (channelId: string, cols: number, rows: number) => Promise<void>;
  detachTerminal: (channelId: string) => Promise<void>;
  onTerminalData: (cb: (channelId: string, data: string) => void) => () => void;
  /** `reason` is set only when the terminal never came up (a failed attach), not on an ordinary close. */
  onTerminalExit: (cb: (channelId: string, reason?: string) => void) => () => void;

  onConversationsUpdated: (cb: (conversations: Conversation[]) => void) => () => void;
  /**
   * Incremental counterpart to `onConversationsUpdated`: carries ONLY the
   * conversations whose fields changed, which is what a daemon state change
   * actually amounts to. The full list is reserved for structural changes
   * (added / removed). Optional so an older preload degrades to full pushes.
   */
  onConversationsPatched?: (cb: (changed: Conversation[]) => void) => () => void;

  // Run contracts, the Keeper and the memory guard. All OPTIONAL like
  // onConversationsPatched: a running app's preload can predate them, so every
  // renderer call site uses `api().x?.()` and degrades until restart.
  setConversationContract?: (id: string, contract: RunContract) => Promise<void>; // 'convs:setContract'
  getAutoApprove?: () => Promise<boolean>; // 'autoApprove:get' — global Auto-yes (☰ Settings)
  setAutoApprove?: (on: boolean) => Promise<boolean>; // 'autoApprove:set'
  getKeepAwake?: () => Promise<boolean>; // 'keepAwake:get' — "Don't turn off PC" (☰ Settings)
  setKeepAwake?: (on: boolean) => Promise<boolean>; // 'keepAwake:set'
  getKeeperSnapshot?: () => Promise<KeeperSnapshot>; // 'keeper:snapshot'
  onKeeperUpdated?: (cb: (s: KeeperSnapshot) => void) => () => void; // push 'keeper:updated'
  getGuardSnapshot?: () => Promise<GuardSnapshot>; // 'guard:snapshot'
  setGuardPins?: (patch: { mode?: GuardPins['mode']; idleMinutes?: number; keep?: { name: string; keep: boolean } }) => Promise<GuardPins>; // 'guard:setPins'
  onGuardUpdated?: (cb: (s: GuardSnapshot) => void) => () => void; // push 'guard:updated'

  // Sleeping services (electron/services): idle services are put to sleep and
  // woken on the first request or a click. OPTIONAL like the guard's — a running
  // app's preload can predate them, so the renderer uses `api().x?.()`.
  getServicesSnapshot?: () => Promise<ServicesSnapshot>;                               // 'services:snapshot'
  wakeService?: (id: string) => Promise<ServiceActionResult>;                           // 'services:wake'
  sleepService?: (id: string) => Promise<ServiceActionResult>;                          // 'services:sleep'
  setServicePin?: (id: string, pinned: boolean) => Promise<ServicesSnapshot>;           // 'services:setPin'
  setServiceIdle?: (id: string, idleMinutes: number) => Promise<ServicesSnapshot>;      // 'services:setIdle'
  setServiceManaged?: (id: string, managed: boolean) => Promise<ServicesSnapshot>;      // 'services:setManaged'
  setServicesMode?: (mode: ServicesMode) => Promise<ServicesSnapshot>;                  // 'services:setMode'
  rediscoverServices?: () => Promise<ServicesSnapshot>;                                 // 'services:rediscover'
  onServicesUpdated?: (cb: (s: ServicesSnapshot) => void) => () => void;                // push 'services:updated'
  // Claude Code guard hooks Peers Flow ships and installs (electron/hookguards).
  // OPTIONAL like the guard's: a running app's preload can predate them.
  getHookGuardsSnapshot?: () => Promise<HookGuardsSnapshot>;                        // 'hookguards:snapshot'
  recheckHookGuards?: () => Promise<HookGuardsSnapshot>;                            // 'hookguards:recheck'
  onHookGuardsUpdated?: (cb: (s: HookGuardsSnapshot) => void) => () => void;        // push 'hookguards:updated'

  // Fired when something (e.g. the `open_file` MCP tool) asks the app to bring a
  // file up in its file view. The renderer responds by navigating to that
  // directory's Preview page and opening the file.
  onOpenFile: (cb: (payload: OpenFileNavPayload) => void) => () => void;
  // Push 'navigate:openConversation' — main asks the UI to open a chat. Optional
  // so older preload builds still satisfy the type.
  onOpenConversation?: (cb: (payload: OpenConversationNavPayload) => void) => () => void;

  listDividers: () => Promise<PinnedDivider[]>;
  addDivider: (afterRef: PinnedItemRef | null) => Promise<PinnedDivider>;
  renameDivider: (id: string, title: string) => Promise<void>;
  removeDivider: (id: string) => Promise<void>;
  listPinnedOrder: () => Promise<PinnedItemRef[]>;
  reorderPinned: (orderedRefs: PinnedItemRef[]) => Promise<void>;
  onDividersUpdated: (cb: (dividers: PinnedDivider[]) => void) => () => void;
  onPinnedOrderUpdated: (cb: (order: PinnedItemRef[]) => void) => () => void;

  // Peer-scoped todo rows in the pinned list. `addTodo` inserts after
  // `afterRef` when given (mirrors addDivider), else at the end of the first
  // section (mirrors a fresh spawn). `setTodoDone` moves it out of/back into
  // the pinned list, like un/re-pinning a conversation.
  listTodos: () => Promise<PinnedTodo[]>;
  // `conversationId` nests the task under that conversation instead of adding
  // it as a standalone pinned row (afterRef is then ignored).
  addTodo: (directoryId: string, afterRef: PinnedItemRef | null, conversationId?: string) => Promise<PinnedTodo>;
  updateTodoText: (id: string, text: string) => Promise<void>;
  setTodoDone: (id: string, done: boolean) => Promise<void>;
  removeTodo: (id: string) => Promise<void>;
  onTodosUpdated: (cb: (todos: PinnedTodo[]) => void) => () => void;

  // ---- Routines: chats that start themselves on a schedule (shared/routines.ts) ----
  listRoutines: () => Promise<RoutinesSnapshot>;                               // 'routines:list'
  createRoutine: (input: RoutineInput) => Promise<Routine>;                    // 'routines:create' — rejects with validateRoutineInput's message
  updateRoutine: (id: string, patch: RoutinePatch) => Promise<Routine>;        // 'routines:update' — same validation on the merged routine; enabling with directoryId '' rejects
  removeRoutine: (id: string) => Promise<void>;                                 // 'routines:remove'
  runRoutineNow: (id: string) => Promise<RoutineRun>;                           // 'routines:runNow'
  markRoutineRunDone: (runId: string) => Promise<RoutineRun>;                   // 'routines:markRunDone' — failed/missed/attention → success, error kept; rejects otherwise
  onRoutinesUpdated: (cb: (snapshot: RoutinesSnapshot) => void) => () => void; // 'routines:updated' — full snapshot on every change

  // ---- Notifications: the bell + drawer (shared/notifications.ts). Optional: in dev the renderer hot-reloads ahead of
  //      a not-yet-restarted preload, and then the bell simply stays hidden. ----
  listNotifications?: () => Promise<NotificationsSnapshot>;                                            // 'notifications:list'
  markNotificationRead?: (id: string) => Promise<UserNotification>;                                   // 'notifications:markRead'
  dismissNotification?: (id: string) => Promise<UserNotification>;                                    // 'notifications:dismiss' — always allowed
  openNotificationFile?: (id: string, filePath: string) => Promise<{ status: 'success' | 'failure'; error?: string }>; // 'notifications:openFile'
  onNotificationsUpdated?: (cb: (snapshot: NotificationsSnapshot) => void) => () => void;             // push 'notifications:updated'
  onNotificationOpen?: (cb: (payload: { id: string }) => void) => () => void;                          // push 'notifications:open'

  gitStatus: (dirPath: string) => Promise<GitStatusResult>;
  listFiles: (dirPath: string) => Promise<FileEntry[]>;

  // Lists every git worktree for the repo that `dirPath` belongs to (the
  // primary working tree plus any linked ones under `.claude/worktrees/`),
  // each annotated with its uncommitted change count and whether its commits
  // have landed in `refBranch`. `refBranch` defaults to the primary working
  // tree's branch; an unknown one falls back to that default.
  // Returns [] when `dirPath` is not a git repo.
  // Warm calls may return cached rows; background results arrive via the event.
  listWorktrees: (dirPath: string, refBranch?: string) => Promise<WorktreeInfo[]>;
  onWorktreesUpdated: (cb: (dirPath: string, refBranch: string | undefined, rows: WorktreeInfo[]) => void) => () => void;
  // Branches for the reference picker, most-recent-commit first, split into
  // local and remote-tracking. Remotes are not deduplicated against locals —
  // `v3.1.0` and `origin/v3.1.0` are different questions.
  listBranches: (dirPath: string) => Promise<BranchList>;
  // Removes a linked worktree (`git worktree remove`). `repoDir` anchors the
  // command inside the repo; `worktreePath` is the worktree to drop. Refuses to
  // remove the primary working tree. Pass `force: true` to remove a worktree
  // that still has uncommitted/untracked changes.
  removeWorktree: (
    repoDir: string,
    worktreePath: string,
    force?: boolean,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;

  // The per-peer private "notes" folder, stored under Peers Flow's app-data
  // (NOT inside the project, so note files never appear in git or the project
  // tree). Creates it on first access and returns its absolute path.
  notesRoot: (dirPath: string) => Promise<{ root: string }>;
  // The single GLOBAL notes folder — shared across every peer, not tied to any
  // tracked directory. Stored under Peers Flow's app-data. Creates it on first
  // access and returns its absolute path.
  globalNotesRoot: () => Promise<{ root: string }>;
  // Plain recursive listing of a notes folder (no git semantics).
  listNotes: (root: string) => Promise<FileEntry[]>;

  // Full-text search across the non-ignored files in `dirPath` (the same set
  // the Files tree shows). Returns matching lines grouped by file.
  searchFiles: (dirPath: string, query: string, opts?: SearchOptions) => Promise<SearchResult>;

  // Subscribe to filesystem changes for `dirPath`. The callback is invoked
  // (after a small debounce) when files in the workspace change. Call the
  // returned function to unsubscribe — the underlying watcher is reference-
  // counted, so the OS-level subscription is torn down only when no
  // listeners remain for that path.
  watchFiles: (dirPath: string) => Promise<void>;
  unwatchFiles: (dirPath: string) => Promise<void>;
  onFilesUpdated: (cb: (dirPath: string) => void) => () => void;
  saveImageFromPaste: (dataBase64: string, mimeType: string) => Promise<{ savedPath: string }>;
  // Saves image bytes into `targetDir` (the MD editor uses this to keep pasted
  // images next to the opened file) and returns the absolute saved path.
  saveImageToDir: (targetDir: string, dataBase64: string, mimeType: string) => Promise<{ savedPath: string }>;

  readTextFile: (filePath: string) => Promise<ReadFileResult>;
  writeTextFile: (filePath: string, content: string) => Promise<{ ok: true }>;
  readBinaryFile: (filePath: string) => Promise<ReadBinaryResult>;

  // Creates a new empty file. Fails if a file already exists at that path;
  // missing parent directories are created.
  createFile: (filePath: string) => Promise<{ ok: true }>;
  renamePath: (oldPath: string, newPath: string) => Promise<{ ok: true }>;
  removePath: (targetPath: string) => Promise<{ ok: true }>;

  copyImageToClipboard: (filePath: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  // Copies raw image bytes (base64, any format nativeImage can decode) to the
  // OS clipboard. Optional so a renderer served by a newer dev server degrades
  // gracefully against a main process that predates the handler — callers fall
  // back to the web clipboard API.
  copyImageDataToClipboard?: (dataBase64: string) => Promise<{ ok: true } | { ok: false; error: string }>;

  // Puts text on THIS Mac's clipboard. Used for OSC 52 copies, which arrive
  // from programs running on a remote peer, where pbcopy can't reach us.
  copyTextToClipboard?: (text: string) => Promise<void>;

  // Reveals the file/dir in the OS file browser (Finder on macOS, Explorer
  // on Windows, default file manager on Linux).
  revealInFinder: (targetPath: string) => Promise<{ ok: true } | { ok: false; error: string }>;

  // Opens a file link clicked in a chat: pages and documents in their default
  // app, anything else in Finder. Optional: the page hot-reloads ahead of a main
  // process that predates the handler.
  openFileLink?: (link: string, onRemoteHost: boolean) => Promise<void>;

  // Resolves a token from terminal output (absolute, `~`-prefixed, or relative
  // to `baseDir`) to an absolute path and reports whether it exists. Powers the
  // terminal's clickable-path links: only tokens that resolve to a real file or
  // directory become clickable. Returns null when the token is unresolvable
  // (e.g. relative with no baseDir).
  probePath: (baseDir: string | null, token: string) => Promise<{ exists: boolean; absPath: string } | null>;

  // Hands the file path to Electron's native drag-and-drop session so the
  // user can drop the file on any external app (Finder, Chrome, etc.).
  startFileDrag: (filePath: string) => Promise<void>;
}

export interface ReadBinaryResult {
  dataUrl: string;
  mime: string;
  size: number;
  truncated: boolean;
  error?: string;
}

export interface ReadFileResult {
  content: string;
  size: number;
  truncated: boolean;
  binary: boolean;
  error?: string;
}

export type GitEntryStatus = 'untracked' | 'added' | 'modified' | 'deleted' | 'renamed' | 'unknown';

export interface GitEntry {
  path: string;
  status: GitEntryStatus;
  staged: boolean;
  unstaged: boolean;
  oldPath?: string;
}

export interface GitStatusResult {
  isRepo: boolean;
  branch?: string;
  entries: GitEntry[];
}

export interface FileEntry {
  path: string;
  isIgnored: boolean;
}

// Branches offered by the worktree panel's reference picker.
export interface BranchList {
  local: string[];   // e.g. 'v3.1.0'
  remote: string[];  // e.g. 'origin/v3.1.0'
}

// One entry in the Changes-view worktree list. The primary working tree and
// every linked worktree both show up as a WorktreeInfo.
export interface WorktreeInfo {
  path: string;          // absolute worktree directory
  branch: string;        // short branch name, or 'HEAD' when detached
  head: string;          // short HEAD sha
  isMain: boolean;       // the repo's primary working tree
  isCurrent: boolean;    // path === the directory the sidebar was opened for
  changedCount: number;  // uncommitted (working-tree) file count
  dirty: boolean;        // changedCount > 0
  // --- publish state, measured against `refBranch` ------------------------
  // The branch every row was compared against, '' when none could be resolved
  // (a detached primary working tree with no pinned reference).
  refBranch: string;
  ahead: number;         // raw commits here that the ref does not have
  behind: number;        // commits on the ref that are not here
  // `ahead` minus the commits that already reached the ref by cherry-pick or
  // rebase (matched on patch-id) — i.e. the work genuinely still outstanding.
  // Squash-merged branches are not detected and read as unpublished.
  unpublished: number;
  published: boolean;    // everything on this branch is in the ref
}

export interface SearchOptions {
  caseSensitive?: boolean;
  isRegex?: boolean;
}

// One matching line within a file. `ranges` are [start, end) offsets into
// `text` marking where the query matched, so the UI can highlight them.
export interface SearchMatchLine {
  line: number; // 1-based
  text: string;
  ranges: [number, number][];
}

export interface SearchFileResult {
  path: string; // relative to the searched directory
  matches: SearchMatchLine[];
}

export interface SearchResult {
  files: SearchFileResult[];
  totalMatches: number;
  filesScanned: number;
  // True when a cap (max files / matches) was hit and results are incomplete.
  truncated: boolean;
  // Set when the query itself was invalid (e.g. a malformed regex).
  error?: string;
}

// ---- Run contracts & the Keeper -------------------------------------------
export type RunContract = 'once' | 'until-done' | 'forever';
export type ContractSource = 'chip' | 'skill' | 'inferred' | 'default';
export type KeeperCause = 'stopped-short' | 'daemon-dead' | 'memory-deferred' | 'killed-workload' | 'rate-limit' | 'permission';

export interface KeeperConvState {
  nudgesAt: number[];            // epoch ms of nudges+relaunches in the trailing hour (pruned by the Keeper)
  lastNudgeAt?: string;          // ISO
  lastNudgeReason?: KeeperCause;
  stalled?: string | null;       // set while the Keeper deliberately does NOT nudge: "asked you a question at 09:41"
  keptAlive?: boolean;           // contract unmet and the Keeper is actively keeping it alive
  completedAt?: string;          // until-done reached its finish line
}

export interface KeeperItem {
  conversationId: string; title: string; peer: string;
  contract: RunContract; contractSource: ContractSource;
  status: 'kept-alive' | 'stalled' | 'waiting-memory' | 'relaunching' | 'idle';
  detail: string; lastNudgeAt: string | null; lastNudgeReason: KeeperCause | null; nudgesLeftThisHour: number;
}
export interface KeeperDeferredItem {
  file: string; sessionId: string; conversationId: string | null; title: string | null;
  cwd: string; at: string; what: string; waitingFor: 'memory' | 'idle-chat';
}
export interface KeeperRecent { at: string; conversationId: string; title: string; cause: KeeperCause; ok: boolean; detail: string }
export interface KeeperSnapshot {
  at: string; enabled: boolean; paused: string | null;
  items: KeeperItem[]; deferred: KeeperDeferredItem[]; recent: KeeperRecent[];   // recent: newest first, max 20
}

// ---- Memory guard ----------------------------------------------------------
export type MemLevel = 'ok' | 'warn' | 'closed' | 'critical' | 'unknown';
export interface MemSample { at: number; pressure: 1 | 2 | 4 | null; compressedGB: number; swapUsedGB: number; availGB: number | null }
export type ContainerVerdict = 'keep-pinned' | 'keep-live-chat' | 'keep-active' | 'keep-autoremove' | 'keep-young' | 'stop-candidate' | 'stopping' | 'stopped-by-guard';
export interface GuardContainerRow {
  name: string; project: string | null; projectDir: string | null; autoRemove: boolean; pinned: boolean; running: boolean;
  cpuPct: number | null; memMB: number | null; publishedPorts: number[]; establishedConns: number;
  lastActiveAt: string | null; idleMinutes: number | null; verdict: ContainerVerdict; note: string; stoppingAt?: string;
}
export interface KillLogEntry {
  at: string; by: 'peersflow-guard' | 'memguard-system'; kind: 'container' | 'process-group';
  name: string; dry: boolean; reason: string;
  pgid?: number; family?: string; cmd?: string; cwd?: string; projectDir?: string; claudePid?: number; sessionId?: string;
}
export interface GuardPins { version: 1; keep: string[]; mode: 'dry-run' | 'live'; idleMinutes: number }
export interface GuardSnapshot {
  at: string; level: MemLevel; levelSince: string; reasons: string[]; sample: MemSample | null; swapGrowthGBper5min: number | null;
  mode: 'dry-run' | 'live'; idleMinutes: number; admissionClosed: boolean; containers: GuardContainerRow[]; recent: KillLogEntry[];
}
export interface DeferredMarker {
  schema: 1; at: string; sessionId: string; cwd: string; transcriptPath: string; toolName: string; what: string;
  subagentType?: string; model?: string; reason: string; availGB: number | null; state: string;
}

declare global {
  interface Window {
    agentsflow: AgentsFlowApi;
  }
}
