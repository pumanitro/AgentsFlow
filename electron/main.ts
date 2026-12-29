import './cli-environment';
import { CodexAgents } from './codex-agent';
import * as codexServer from './codex-server';
import { codexUpgradeAvailable } from './codex-cli';
import { upgradeCodexWhenIdle } from './codex-upgrade';
import type { CodexReply } from '../shared/codex';
import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, Notification, powerMonitor, shell } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { v4 as uuid } from 'uuid';
import serve from 'electron-serve';
import { getLogFilePath, getStallStats, installCrashLogging, notePowerResume, notePowerSuspend, registerHealthProbe } from './logger';
import * as perf from './perf';
import * as sysmon from './sysmon';
import * as rendererPerf from './renderer-perf';
import { PERF_IPC } from '../shared/chat-open';
import { revealInFinder } from './finder-reveal';
import { buildPerfReport, reportBasename, serializeReportData } from './perf-report';

const APP_NAME = 'Peers Flow';
// Isolated data directory for development and smoke tests.
if (process.env.AGENTSFLOW_USER_DATA) app.setPath('userData', path.resolve(process.env.AGENTSFLOW_USER_DATA));
app.setName(APP_NAME);

// Earliest possible: mirror console.* to a log file and install last-resort
// uncaughtException/unhandledRejection/process-gone handlers, so any future
// incident leaves a trace on disk instead of only an OS-level .ips report.
installCrashLogging();

// Resolve icon for both dev (running from source) and packaged builds.
// __dirname in dev is dist/electron/electron, in packaged builds it lives under app.asar.
function resolveIconPath(): string | null {
  const candidates = [
    path.join(__dirname, '..', '..', '..', 'assets', 'icon.png'),
    path.join(process.resourcesPath || '', 'assets', 'icon.png'),
    path.join(app.getAppPath(), 'assets', 'icon.png'),
  ];
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  return null;
}
const ICON_PATH = resolveIconPath();

// The Claude Code guard hooks shipped in <repo>/guards (electron/hookguards installs them).
// Same three homes as the icon: source tree in dev, inside app.asar when packaged.
function resolveGuardsDir(): string {
  const candidates = [
    path.join(__dirname, '..', '..', '..', 'guards'),
    path.join(app.getAppPath(), 'guards'),
    path.join(process.resourcesPath || '', 'guards'),
  ];
  for (const p of candidates) {
    try { if (fs.existsSync(path.join(p, 'lib', 'killcheck.py'))) return p; } catch { /* ignore */ }
  }
  return path.join(app.getAppPath(), 'guards');
}

import { store } from './store';
import { freshServiceUsage, getUsage, getUsageForService, getUsageForToken, resetUsageCache } from './usage';
import { getUsageFromTokenProbe, needsProbe, tokenProbeRequest } from './usage-probe';
import { createTokenGuard } from './token-guard';
import * as accounts from './accounts';
import * as llt from './long-lived-token';
import { cancelMint, mintTokenFor } from './token-mint';
import { TOKEN_READS_USAGE } from './token-policy';
import * as codexAccounts from './codex-accounts';
import * as handover from './handover';
import * as rotation from './rotation';
import * as limitWatch from './limit-watch';
import * as wisprLearner from './wispr/learner';
import { createWisprDb, defaultWisprDbPath } from './wispr/wispr-db';
import { createClaudeTruth } from './wispr/truth-claude';
import { createCodexTruth } from './wispr/truth-codex';
import { collectKnownNames } from './wispr/vocabulary';
import * as keeper from './keeper/keeper';
import { consumeSkillContractNote, listSkillContractNotes } from './keeper/skill-contracts';
import * as guard from './guard/guard';
import * as services from './services/services';
import { servicesFiles } from './services/paths';
import { agentEnvironment } from './cli-environment';
import { withUtf8Locale } from './locale';
import { SERVICES_IPC, type ServicesMode } from '../shared/services';
import * as hookguards from './hookguards/install';
import { HOOKGUARDS_IPC } from '../shared/hookguards';
import { readKillLogSince } from './guard/kill-log';
import { worstMeter } from '../shared/usage';
import { forkTitle } from '../shared/fork-title';
import { findTranscript, latestContinuation, mungeCwd, transcriptExists as transcriptExistsUnder } from './transcript-path';
import { computeDisplayName } from './naming';
import { addLocalDirectory, addLocalPeerEnvelope, checkLocalDirectory, removePeerEnvelope, removeTrackedDirectory, type LocalPeersDeps } from './local-peers';
import {
  dispatchBackground,
  resolveSessionByDaemonShort,
  resolveLatestSessionInCwd,
  stopAgent as cliStop,
  removeAgent as cliRemove,
  readJobState,
  hasLiveDaemon,
  respawnAgent,
  jobStateMtimeMs,
  resumeBackground,
  suggestChatTitle,
  type ClaudeAgentJsonRow,
} from './claude-cli';
import { ensureWorkspaceTrusted } from './workspace-trust';
import { applyRemoteJobState, getLastAgentRows, refreshNow, setPollerForeground, startPoller, stopPoller, syncWatchers, unwatchConversation, watchConversation, watcherStats } from './poller';
import { bridgeSocketPath, buildBootstrapSystemPrompt, delegationsDir, getMcpServerInfo, writeMcpConfigForConversation, writeRemoteMcpConfig } from './mcp-bridge';
import { buildDelegatePrompt, buildRegistry, clampDelegateTimeout, delegationRunningNote, mayNotify, NOTIFY_REFUSED, renderRegistryMarkdown, resolveChatKind } from './registry';
import { startPeersBridge, type AddLocalPeerRequest, type AddRemotePeerRequest, type RemovePeerRequest, type DelegateRequest, type DelegationStatusRequest, type HelloRequest, type ListPeersRequest, type NotifyRequest, type OpenFileRequest, type PeersBridge, type RoutinesRequest, type WhoamiRequest, type MobileRequest, type ConnectSessionRequest } from './delegation-bridge';
import { planConnect, connectAttachOpts, transcriptProbeArgv, expandLauncher } from './connect-session';
import { resolveTrackedDirectory } from './local-peers';
import { RemoteHosts, setRemoteHosts } from './remote/remote-hosts';
import { remoteCommand, runRemote } from './remote/remote-exec';
import { hostKeyOf } from '../shared/remote';
import { createRoutinesStore } from './routines-store';
import { createRoutineScheduler } from './routine-scheduler';
import { ensureSeedRoutines } from './routines-seed';
import type { RoutineScheduler, RoutinesStore } from './routines-api';
import { createRoutine, handleRoutinesOp, patchRoutine } from './routines-mcp';
import { formatSlot } from '../shared/routine-schedule';
import { ROUTINES_IPC, markRunDone, type Routine, type RoutineInput, type RoutinePatch, type RoutineRun, type RoutinesSnapshot } from '../shared/routines';
import { createNotificationsStore, type NotificationsStore } from './notifications-store';
import {
  buildMcpMissingWarning,
  buildNotificationFromArgs,
  buildRunWarning,
  describeForTool,
  dismissNotification,
  markRead,
  shouldShowSystemNotification,
} from './notifications-mcp';
import { NOTIFICATIONS_IPC, type NotificationSource, type NotificationsSnapshot, type UserNotification } from '../shared/notifications';
import {
  buildProbeScript,
  delegationLooksFinished,
  lastAssistantText,
  localAttachmentPaths,
  parseProbeOutput,
  recomputeDisplayNamesKeepingRemote,
  remoteDisplayName,
  remoteSelfInfo,
  resolveSkillsDir,
  rewriteAttachmentPaths,
  validateAddRemoteRequest,
  whoamiEnvelope,
} from './main-remote';
import * as pty from './pty-manager';
import * as fileWatcher from './file-watcher';
import { gitStatus, listBranches, listFiles, listWorktrees, onWorktreesUpdated, removeWorktree } from './git';
import { searchInFiles } from './search';
import * as remoteFs from './remote/remote-fs';
import { deleteAttachmentFiles, pastedImagesRoot, prunePastedImages, sweepOrphanAttachments, todayDateSlug } from './attachments';
import { noteDirForPath, sweepNoteDir, sweepNoteImages } from './note-images';
import { disableLeftArrowAgents } from './attach-guard';
import { startMobileGateway } from './mobile/index';
import { modelArg, modelCommandLanded, switchSessionModel } from './mobile/model-switch';
import { emitConversationsChanged, emitNotificationsChanged, mobileBus } from './mobile/bus';
import { execFile as mobileExec } from './mobile/exec';
import { registerMobileIpc } from './mobile/ipc';
import { parseDotenv, readMobileEnv } from './mobile/dev-mode';
import type { MobileGateway } from './mobile/types';
import { MOBILE_IPC, type MobileStatus } from '../shared/mobile';
import * as keepAwake from './keep-awake';
import { Account, AccountsSnapshot, AddAccountResult, MintTokenResult, AddRemoteRequest, AgentProvider, BridgeHealth, ChatKind, CodexModel, Conversation, FileEntry, GuardPins, PerfReportResult, PinnedDivider, PinnedItemRef, PinnedTodo, ProbeAccountResult, ProbeCodexResult, RemoteHostStatus, RemoteProbeResult, RotationPolicy, RunContract, SlashCommand, SpawnRequest, SwitchAccountResult, SwitchCodexResult, TrackedDirectory, UsageResult } from '../shared/types';

const isDev = process.env.NODE_ENV === 'development';
const loadURL = isDev ? null : serve({ directory: path.join(__dirname, '..', '..', '..', 'renderer', 'out') });

let mainWindow: BrowserWindow | null = null;
let peersBridge: PeersBridge | null = null;
// Remote peers' SSH hosts. Created in whenReady (it needs userData and the
// bridge socket), so every IPC handler below reads it through `?.` — a call
// that lands before startup finishes just sees "no remote hosts yet".
let remoteHosts: RemoteHosts | null = null;
// Routines (Routines tab). Created in whenReady, after the poller; the IPC
// handlers below fail politely until then.
let routinesStore: RoutinesStore | null = null;
let routineScheduler: RoutineScheduler | null = null;
// What a chat is for, so every config and prompt writer agrees whether it may
// notify. A row older than the chatKind field counts as a routine's chat when a
// routine run points at it.
function chatKindOf(conv: Pick<Conversation, 'id' | 'chatKind'>): ChatKind {
  return resolveChatKind(conv, !!routinesStore?.listRuns().some((r) => r.conversationId === conv.id));
}
// Notifications (the bell + drawer). Created in whenReady before the routines,
// so a run that fails during the scheduler's first tick can already raise its
// warning; the IPC handlers below fail politely until then.
let notificationsStore: NotificationsStore | null = null;

/** hostKey of the machine a tracked dir runs on; undefined = this one. */
function remoteHostKeyForDir(dir: TrackedDirectory): string | undefined {
  return (remoteHosts ? remoteHosts.hostKeyForDir(dir) : dir.remote ? hostKeyOf(dir.remote) : null) ?? undefined;
}
// Built as a value rather than inline so the seed and limit hooks below can be
// added before the Codex runtime declares them — the alternative is an
// excess-property error on a literal passed straight to the constructor.
const codexDeps = {
  // Where the app-server's control socket lives, and how to enumerate the
  // conversations whose threads have to be rejoined after a restart. Both are
  // plain properties so this object type-checks before the Codex runtime
  // declares them.
  userData: app.getPath('userData'),
  list: () => store.getConversations(),
  get: (id: string) => store.getConversation(id),
  update: (id: string, patch: Partial<Conversation>) => { store.updateConversation(id, patch); broadcastConversations(); },
  // Every row, so a reconnect can find the pinned Codex threads to rejoin, and
  // the directory the app-server's own socket lives under.
  options: (conv: Conversation) => {
    const kind = chatKindOf(conv);
    const configPath = !conv.delegatedByConversationId ? writeMcpConfigForConversation(conv.id, conv.directoryPath, kind) : undefined;
    const server = configPath ? JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers.peersflow : undefined;
    return {
      // approvalPolicy / sandbox come from CodexAgents' unattended defaults
      // ('never' + danger-full-access), matching Claude's bypassPermissions mode.
      approvalsReviewer: 'user',
      ...(server ? {
        config: { 'mcp_servers.peersflow': { ...server, required: true, tool_timeout_sec: 1860 } },
        developerInstructions: buildBootstrapSystemPrompt(store.getDirectories(), undefined, kind),
      } : {}),
    };
  },
  changed: (snapshot: import('../shared/codex').CodexSnapshot) => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send('codex:updated', snapshot);
  },

  // ---- Fork seed ----
  // A conversation forked from Claude has no Codex thread of its own: its first
  // turn is the one that has to explain what already happened. The Claude
  // transcript is read HERE, when that thread actually starts, rather than
  // copied at fork time — a fork that never gets going costs nothing, and the
  // source is still running, so reading late gets the newest state of it.
  handoverContext: (conv: Conversation): string | undefined =>
    conv.handover?.from === 'claude'
      ? handover.buildHandoverContext({
          from: 'claude',
          history: handover.claudeHistoryFor(conv.handover),
          reason: conv.handover.reason,
        })
      : undefined,

  // Codex's own wall. The Claude side has a pool to rotate through; Codex is
  // one sign-in, so there is nowhere to move this chat to and nothing useful to
  // do automatically. Say so on the same status line the Claude rotation writes
  // to — once per refusal, which is what `limitedTurns` in codex-agent.ts
  // guarantees — so the morning after reads as an explanation rather than a
  // silence.
  onLimit: (id: string, message: string): void => {
    console.warn('[agentsflow][codex] a chat hit the Codex limit', { conversationId: id, message });
    const title = store.getConversation(id)?.title || 'a Codex chat';
    rotation.recordEvent(rotationDeps, `Hit the Codex limit in “${title}” — ${message}`);
  },
};

const codex = new CodexAgents(codexDeps);

// The Codex runtime surface this file needs, declared locally and optional so
// it compiles (and runs) both before and after the Codex side lands it. Every
// call below is guarded accordingly.
interface CodexRuntimeExt {
  /** The models `codex` offers right now. */
  listModels?(): Promise<CodexModel[]>;
  /** Drop the app-server connection so the next call picks up a new sign-in. */
  restart?(): Promise<void>;
  /** A condensed transcript of one Codex thread, for a move back to Claude. */
  historyText?(conversationId: string): Promise<string>;
  /** True while any Codex conversation has a turn in flight. */
  hasRunningTurn?(): boolean;
  /** Drop the cached account/usage read after a sign-in change. */
  invalidateAccount?(): void;
}
const codexExt = codex as unknown as CodexAgents & CodexRuntimeExt;

ipcMain.handle('codex:account', (_e, force?: boolean) => codex.accountStatus(Boolean(force)));

ipcMain.handle('codex:models', async (): Promise<CodexModel[]> => {
  try {
    return (await codexExt.listModels?.()) ?? [];
  } catch (err) {
    console.warn('[agentsflow][codex] could not list models', (err as Error)?.message ?? err);
    return [];
  }
});

ipcMain.handle('codex:snapshot', (_e, id: string, older?: boolean) => codex.snapshot(id, older));
ipcMain.handle('codex:send', (_e, id: string, prompt: string, images?: string[]) => codex.send(id, prompt, images));
ipcMain.handle('codex:reply', (_e, id: string, requestId: string | number, reply: CodexReply) => codex.reply(id, requestId, reply));


// Single-instance guard. Two overlapping mains race on the delegation-bridge
// socket: the one that quits first runs its teardown `unlinkSync` and deletes
// the SURVIVOR's socket file, leaving a bound-but-unreachable listener — every
// `delegate` then silently degrades to a headless (unwatchable) run for the
// rest of the session. Preventing a second instance removes that race at the
// root. The second launch quits immediately; we just focus the live window.
//
// Both sides of this handshake log. Silently, it produced a log that read like
// a crash: a `main process start` followed by `before-quit` in the same second,
// with nothing saying why — which is exactly what a fresh `npm run dev` against
// an already-running instance looks like. In dev that also tears down the whole
// new stack (`concurrently -k` kills `next` when `electron` exits), so it
// presents to the user as "the app won't start"/"the app crashed".
if (!app.requestSingleInstanceLock()) {
  console.log(
    '[agentsflow][lifecycle] another instance already holds the single-instance lock — exiting this one. ' +
      'The running instance was focused instead; quit it first if you meant to restart.',
  );
  app.quit();
}
app.on('second-instance', () => {
  // Logged on the *holder* side: a launch attempt against a live instance is a
  // strong breadcrumb that the user was trying to restart, which is context you
  // want when reading back whatever happened to this process next.
  console.log('[agentsflow][lifecycle] second-instance launch attempt — focusing the existing window');
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

/**
 * A snapshot of the delegation bridge's reachability for the renderer's health
 * dot / MCP modal. Falls back to an all-false snapshot if the bridge never came
 * up (so the UI shows "down" rather than nothing).
 */
function bridgeHealthSnapshot(): BridgeHealth {
  return (
    peersBridge?.health() ?? {
      socketPath: bridgeSocketPath(),
      listening: false,
      socketFileExists: false,
      healthy: false,
    }
  );
}

// Feed the heartbeat the subsystem counts worth trending over a long session:
// the PTY/pty-budget numbers whose exhaustion has historically aborted the app,
// and whether the delegation bridge is still reachable.
const healthProbe = () => ({
  ...pty.ptyStats(),
  ...watcherStats(),
  // Main CPU split (whole / JS loop / outside JS): a rising nativeCpuPct with
  // an idle loop is the macOS event-monitor leak, only cured by a restart.
  ...sysmon.mainThreadStats(),
  convs: store.getConversations().length,
  bridgeOk: bridgeHealthSnapshot().healthy,
  // Renderer memory by window: the app page vs the DevTools window (1.6 GB after
  // a day open, 2026-11-19), plus the page's own JS heap as the preload reports it.
  ...rendererPerf.rendererMemStats(appMetricsSafe(), rendererPids()),
  ...rendererPerf.rendererHeapStats(),
});
registerHealthProbe(healthProbe);
function appMetricsSafe(): Electron.ProcessMetric[] {
  try { return app.isReady() ? app.getAppMetrics() : []; } catch { return []; }
}
function rendererPids(): rendererPerf.RendererPids {
  try {
    const wc = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;
    if (!wc || wc.isDestroyed()) return {};
    const dt = wc.devToolsWebContents;
    return { page: wc.getOSProcessId(), devtools: dt && !dt.isDestroyed() ? dt.getOSProcessId() : null };
  } catch { return {}; }
}

// Names a `claude` process for the Performance panel's per-agent CPU table.
// Spawned chats carry their conversation id in the --mcp-config path and their
// session id in --resume/--session-id; --bg daemon workers carry neither, so
// those are matched by pid against the poller's last `claude agents` listing.
function resolveAgentForPerf(q: sysmon.AgentQuery): sysmon.AgentIdentity | null {
  const convs = store.getConversations();
  let conv = q.conversationId ? convs.find((c) => c.id === q.conversationId) : undefined;
  let sid = q.sessionId;
  if (!conv && !sid) sid = getLastAgentRows().find((r) => r.pid === q.pid)?.sessionId ?? null;
  if (!conv && sid) {
    const s = sid;
    conv = convs.find((c) => c.sessionId === s) ?? convs.find((c) => !!c.sessionId && (s.startsWith(c.sessionId) || c.sessionId.startsWith(s)));
  }
  if (!conv) return sid ? { sessionId: sid } : null;
  const dir = store.getDirectories().find((d) => d.id === conv!.directoryId);
  return {
    conversationId: conv.id,
    sessionId: conv.sessionId || sid,
    title: conv.title || conv.description || null,
    peer: dir?.displayName ?? null,
    status: conv.status ?? null,
  };
}

// ----- Per-operation performance instrumentation -----
// Wrap ipcMain.handle ONCE so every IPC handler (all of them live in this file)
// is timed and attributed to the peer it touched — no per-call-site changes, and
// future handlers are covered automatically. Slow ops (> perf.SLOW_MS) log
// immediately; a periodic summary + the stall dump surface the bottleneck when
// the UI lags. Peer resolution is lazy (only slow ops pay for it), so hot
// channels like term:write stay cheap. Must run before the first handler below.
function resolvePeerForArgs(args: unknown[]): string | undefined {
  const dirs = store.getDirectories();
  for (const a of args) {
    if (typeof a !== 'string' || !a) continue;
    const byId = dirs.find((d) => d.id === a);
    if (byId) return byId.displayName;
    const conv = store.getConversations().find((c) => c.id === a);
    if (conv) return conv.displayName;
    if (a.includes('/')) {
      const byPath = dirs.find((d) => a === d.path || a.startsWith(`${d.path}/`));
      if (byPath) return byPath.displayName;
    }
  }
  return undefined;
}

type IpcHandleFn = typeof ipcMain.handle;
const rawIpcHandle: IpcHandleFn = ipcMain.handle.bind(ipcMain);
const timedIpcHandle: IpcHandleFn = (channel, listener) =>
  rawIpcHandle(channel, (event, ...args) =>
    perf.timed(channel, () => listener(event, ...args), () => resolvePeerForArgs(args)),
  );
ipcMain.handle = timedIpcHandle;

/**
 * Shown in place of a silent white window when the main frame fails to load —
 * the signature of the `npm run dev` stack dying under the app (`:3030`
 * connection refused) and of broken packaged builds. For http targets the page
 * re-probes the original URL and navigates back by itself the moment the
 * server answers again.
 */
function failLoadPage(url: string, desc: string, code: number): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const isDevServer = url.startsWith('http://localhost:3030');
  const title = isDevServer ? 'Dev server is down' : 'Window failed to load';
  const hint = isDevServer
    ? 'The <code>npm run dev</code> stack behind this window is gone. Restart it — this window reconnects on its own.'
    : 'Check main.log for the <code>[fatal]</code> line with this failure.';
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
<body style="margin:0;display:flex;align-items:center;justify-content:center;height:100vh;background:#0f1115;color:#e6e9ef;font:15px/1.6 -apple-system,BlinkMacSystemFont,sans-serif">
<div style="max-width:560px;padding:0 32px">
<h1 style="font-size:22px;margin:0 0 12px;color:#ff6b6b">${title}</h1>
<p style="margin:0 0 8px">${hint}</p>
<p style="margin:0 0 20px;color:#8b93a7;word-break:break-all"><code>${esc(url)}</code> — ${esc(desc)} (${code})</p>
<button id="retry" style="padding:8px 20px;font-size:14px;font-weight:600;color:#0f1115;background:#e6e9ef;border:none;border-radius:6px;cursor:pointer">Retry now</button>
<span id="status" style="margin-left:12px;color:#8b93a7"></span>
</div>
<script>
  const target = ${JSON.stringify(url)};
  document.getElementById('retry').addEventListener('click', () => location.replace(target));
  if (/^https?:/.test(target)) {
    document.getElementById('status').textContent = 'retrying automatically…';
    setInterval(async () => {
      try {
        await fetch(target, { mode: 'no-cors', cache: 'no-store' });
        location.replace(target);
      } catch { /* still down */ }
    }, 3000);
  }
</script>
</body></html>`;
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 760,
    minHeight: 520,
    backgroundColor: '#0f1115',
    title: APP_NAME,
    titleBarStyle: 'hiddenInset',
    ...(ICON_PATH ? { icon: ICON_PATH } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // Chromium's built-in PDF viewer is gated behind the plugins flag in
      // Electron — without it, iframes pointing at application/pdf blob
      // URLs just download instead of rendering inline.
      plugins: true,
    },
  });

  // Route every link/`window.open` call to the system's default browser
  // instead of letting Electron spawn a bare child BrowserWindow. xterm's
  // WebLinksAddon calls window.open(url, '_blank') under the hood, which
  // otherwise produced an extra minimal popup window alongside the user's
  // real browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?:|mailto:)/i.test(url)) {
      shell.openExternal(url).catch((err) => {
        console.warn('[agentsflow] shell.openExternal failed', url, err);
      });
    }
    return { action: 'deny' };
  });
  // Belt-and-braces: refuse in-app navigations to anything that isn't the
  // dev server or the packaged app:// scheme — those should also go to the
  // system browser.
  win.webContents.on('will-navigate', (event, url) => {
    if (/^(https?:|mailto:)/i.test(url) && !url.startsWith('http://localhost:3030')) {
      event.preventDefault();
      shell.openExternal(url).catch((err) => {
        console.warn('[agentsflow] shell.openExternal failed', url, err);
      });
    }
  });

  if (isDev) {
    win.loadURL('http://localhost:3030');
    // DevTools no longer opens with every dev launch: left open for a day its
    // window grew to ~1.5 GB and its inspector slows the page (2026-11-19).
    // `PEERSFLOW_DEVTOOLS=1 npm run dev` opens it; Alt+Cmd+I toggles it any time.
    if (process.env.PEERSFLOW_DEVTOOLS === '1') win.webContents.openDevTools({ mode: 'detach' });
  } else {
    loadURL!(win);
  }
  mainWindow = win;
  // A failed main-frame load used to leave a silent white window with no log
  // line anywhere — what a dead dev server looks like to the user. -3
  // (ERR_ABORTED) is ordinary navigation churn, not a failure.
  win.webContents.on('did-fail-load', (_e, code, desc, failedUrl, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    console.error(`[agentsflow][fatal] window failed to load ${failedUrl}: ${desc} (${code})`);
    win
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(failLoadPage(failedUrl, desc, code))}`)
      .catch(() => undefined);
  });
  // Renderer-side stalls are observable from the main process even when the
  // renderer itself is wedged — pure diagnosis signal for a freeze report.
  win.webContents.on('unresponsive', () => console.error('[agentsflow][stall] renderer unresponsive'));
  win.webContents.on('responsive', () => console.log('[agentsflow][stall] renderer responsive again'));

  // Drive the poller's cadence from window visibility: fast 5s polling only
  // matters while the user is actually looking at the dots. Blur/hide/minimize
  // → back off to the slow cadence (kills the steady `claude agents --json`
  // churn while backgrounded); focus/show/restore → refresh immediately and go
  // fast again. macOS can't report cross-Space occlusion, so focus is the best
  // available proxy for "the user is elsewhere".
  const toBackground = () => setPollerForeground(false);
  const toForeground = () => setPollerForeground(true);
  win.on('focus', toForeground);
  win.on('show', toForeground);
  win.on('restore', toForeground);
  win.on('blur', toBackground);
  win.on('hide', toBackground);
  win.on('minimize', toBackground);

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
}

app.whenReady().then(() => {
  if (process.platform === 'darwin' && app.dock && ICON_PATH) {
    try {
      const img = nativeImage.createFromPath(ICON_PATH);
      if (!img.isEmpty()) app.dock.setIcon(img);
    } catch (err) {
      console.warn('[agentsflow] failed to set dock icon', err);
    }
  }
  // A chat pane shows a chat, never the CLI's agents list (← on an empty prompt).
  try {
    if (disableLeftArrowAgents(path.join(os.homedir(), '.claude.json'))) {
      console.log('[agentsflow] turned off leftArrowOpensAgents in ~/.claude.json');
    }
  } catch (err) {
    console.warn('[agentsflow] could not turn off leftArrowOpensAgents', err);
  }
  createWindow();
  startPoller(() => mainWindow);
  startNotifications();
  startRoutines();
  perf.startPerfSummary();
  // Live sampler behind the sidebar Performance panel (event-loop lag, CPU).
  sysmon.startSysmon({
    appMetrics: () => app.getAppMetrics(),
    health: healthProbe,
    stalls: getStallStats,
    logPath: getLogFilePath,
    resolveAgent: resolveAgentForPerf,
  });
  // Keep every pooled account's refresh token alive so "sign in once" holds
  // even for an account that has not been switched to in months.
  accounts.startKeepWarm(() => store.getAccounts(), () => store.getActiveAccountId());
  // Keep the active account's two copies of its tokens in agreement, and repair
  // the signed-in slot if it is the stale one. Started before anything can
  // spawn a session: a launch after the app has been closed for hours is exactly
  // when the main slot is most likely to be found stranded.
  //
  // Long-lived tokens are loaded first: the sync is what installs the active
  // account's token into that slot, and with an empty cache it would treat a
  // tokenised account as an ordinary sign-in for its first tick.
  accounts.configureTokenSource(llt.tokenFor, {
    verify: (id, token) => tokenGuard.verify(id, token),
    isPending: llt.tokenLoadPending,
  });
  // A token can turn up late (the keychain answered on a retry) or come back
  // (the server accepts it after all); install it now, not on the next tick.
  llt.onTokensChanged(() => {
    broadcastAccounts();
    void accounts.syncActiveCredentials(credentialSyncDeps);
  });
  void llt.loadTokenCache(store.getAccounts())
    .catch((err) => console.warn('[agentsflow][accounts] could not load long-lived tokens', (err as Error)?.message ?? err))
    .finally(() => {
      accounts.startCredentialSync(credentialSyncDeps);
      setInterval(() => { void recheckRejectedTokens(); }, 60_000).unref();
      broadcastAccounts();
    });
  // Watch the active account's meters and switch before it hits the wall. Opt-in
  // (disabled by default); the loop no-ops until the user enables it.
  rotation.startRotation(rotationDeps);
  // And catch the walls the threshold misses: a chat that reports a rate limit
  // gets a fresh account and a "continue" rather than sitting dead till morning.
  limitWatch.startLimitWatch(limitWatchDeps);
  // Teach Wispr Flow the words it mishears in our chats, from what was really sent.
  // Wispr can't see edits made in a terminal, so its own auto-learn misses them here.
  wisprLearner.startWisprLearner({
    userDataDir: app.getPath('userData'),
    db: createWisprDb({ dbPath: defaultWisprDbPath(os.homedir()) }),
    truth: [
      createClaudeTruth({ projectsRoot: path.join(os.homedir(), '.claude', 'projects') }),
      createCodexTruth({ sessionsRoot: path.join(os.homedir(), '.codex', 'sessions') }),
    ],
    knownNames: () => collectKnownNames(store.getDirectories().filter((d) => !d.remote).map((d) => d.path), os.homedir()),
  });
  // The memory guard samples pressure and judges containers (dry-run unless the
  // user says otherwise); the Keeper holds chats to their run contract. Guard
  // first: the Keeper reads its level.
  guard.startGuard(guardDeps);
  keeper.startKeeper(keeperDeps);
  keepAwake.setKeepAwake(store.getKeepAwake());
  console.log('[agentsflow][keep-awake] at startup:', store.getKeepAwake() ? 'on' : 'off');
  console.log('[agentsflow][keeper] auto-yes at startup:', store.getAutoApprove() ? 'on' : 'off');
  services.startServices(servicesDeps);
  // Install + self-test the Claude Code guards (mass-kill, cookies, second Chrome, memory
  // admission) and the kill shims every chat gets on PATH. PEERSFLOW_HOOKGUARDS=0 for test instances.
  if (process.env.PEERSFLOW_HOOKGUARDS !== '0') hookguards.startHookGuards(hookGuardsDeps);
  // The /until-done and /forever skills declare a chat's contract from inside
  // the chat; pick their notes up quickly so the chat is covered before it idles.
  void applySkillContracts();
  setInterval(() => { void applySkillContracts(); }, SKILL_CONTRACT_POLL_MS).unref();

  // OS sleep/wake: tell the stall detector so the multi-minute gap it sees on
  // resume is logged as a power event, not a "UI frozen" false alarm, and back
  // the poller off while suspended. (powerMonitor is only available after
  // `ready`, which is why this lives here rather than in installCrashLogging.)
  powerMonitor.on('suspend', () => { notePowerSuspend(); setPollerForeground(false); });
  powerMonitor.on('lock-screen', () => { notePowerSuspend(); setPollerForeground(false); });
  const onWake = () => {
    notePowerResume();
    // A machine that slept through the access token's lifetime wakes up in the
    // same state as a cold launch, so check the login before work resumes.
    void accounts.syncActiveCredentials(credentialSyncDeps);
    // Only resume fast polling if the window is actually in front on wake.
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused()) {
      setPollerForeground(true);
    }
  };
  powerMonitor.on('resume', onWake);
  powerMonitor.on('unlock-screen', onWake);

  // The bridge must be live before any session can call `delegate` / `open_file`.
  // The handlers are hoisted (function declarations), so it's safe to reference them here.
  try {
    peersBridge = startPeersBridge(bridgeSocketPath(), {
      onDelegate: handleDelegate,
      onOpenFile: handleOpenFile,
      onListPeers: handleListPeers,
      onWhoami: handleWhoami,
      onAddRemotePeer: handleAddRemotePeer,
      onAddLocalPeer: handleAddLocalPeer,
      onRemovePeer: handleRemovePeer,
      onConnectSession: handleConnectSession,
      onRoutines: handleRoutines,
      onMobile: handleMobile,
      onNotify: handleNotify,
      onHello: handleHello,
      onDelegationStatus: handleDelegationStatus,
    });
  } catch (err) {
    console.error('[agentsflow] failed to start peers bridge', err);
  }

  // Remote peers: one SSH connection per host that owns a tracked remote dir.
  // Started after the bridge because each host reverse-forwards that socket so
  // its sessions can delegate back. A failure here costs remote peers only.
  try {
    remoteHosts = new RemoteHosts({
      instanceId: app.getPath('userData'),
      // The dir that contains `electron/remote/remote-agent-script.js`. At
      // runtime __dirname is dist/electron/electron (see mcpServerScriptPath),
      // so one level up is dist/electron.
      bundleRoot: path.join(__dirname, '..'),
      localBridgeSock: bridgeSocketPath(),
      getDirectories: () => store.getDirectories(),
      updateDirectory: (id, patch) => {
        store.setDirectories(store.getDirectories().map((d) => (d.id === id ? { ...d, ...patch } : d)));
      },
      onHostsChanged: (hosts: RemoteHostStatus[]) => {
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
          mainWindow.webContents.send('remote:hostsUpdated', hosts);
        }
      },
      onJobState: (hostKey, short, state, mtimeMs) => applyRemoteJobState(hostKey, short, state, mtimeMs),
      // The poller reads rows from RemoteHosts' cache on its own tick.
      onAgentsRows: () => {},
      onFsEvent: (_hostKey, dir) => {
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
          mainWindow.webContents.send('files:updated', dir);
        }
      },
    });
    setRemoteHosts(remoteHosts);
    remoteHosts.start();
  } catch (err) {
    console.error('[agentsflow][remote] failed to start remote hosts', err);
  }

  try {
    const result = sweepOrphanAttachments(store.getDirectories(), store.getConversations());
    if (result.deleted > 0) console.log('[agentsflow] swept orphan attachments', result);
  } catch (err) {
    console.error('[agentsflow] sweep failed', err);
  }

  // One-time migration: the concurrent-run launch queue (added and removed
  // 2026-09-01) parked spawns as state 'queued'; with the gate gone nothing
  // would ever dispatch them. Closed rather than auto-launched: the stranded
  // rows were the user's own retries of launches the gate ate (one batch held
  // three copies of a time-logging command), so blind dispatch would run the
  // same work several times over.
  try {
    for (const c of store.getConversations()) {
      if ((c.state || '').toLowerCase() !== 'queued') continue;
      console.log('[agentsflow] closing run stranded by the removed launch queue', { id: c.id, title: c.title });
      const patch: Partial<Conversation> = {
        state: 'done', status: '', description: 'canceled — the launch queue was removed; start it again if still needed',
      };
      (patch as Record<string, unknown>).queuedSpawn = undefined;
      store.updateConversation(c.id, patch);
    }
  } catch (err) {
    console.error('[agentsflow] stranded-queued sweep failed', err);
  }

  try {
    const result = prunePastedImages(pastedImagesRoot(app.getPath('userData')));
    if (result.deletedFolders > 0) console.log('[agentsflow] pruned stale pasted-image folders', result);
  } catch (err) {
    console.error('[agentsflow] prune failed', err);
  }

  // Orphaned note images: pasted screenshots whose last markdown reference is
  // gone (note deleted, or the live editor GC missed them). Once at startup,
  // then periodically — cheap (notes dirs are tiny) and age-guarded.
  const sweepNotes = () => {
    try {
      const result = sweepNoteImages(path.join(app.getPath('userData'), 'notes'));
      if (result.deleted > 0) console.log('[agentsflow] swept orphaned note images', result);
    } catch (err) {
      console.error('[agentsflow] note-image sweep failed', err);
    }
  };
  sweepNotes();
  setInterval(sweepNotes, 6 * 60 * 60 * 1000);

  // Follow Codex updates: once a newer CLI is installed and nothing Codex is
  // running or on screen, move the app-server onto it (codex-upgrade.ts).
  const followCodexUpdates = () => void upgradeCodexWhenIdle({
    serverVersion: () => codexServer.probeCodexServerVersion(codexSocketPath()),
    available: codexUpgradeAvailable,
    busy: async () => {
      if (codexExt.hasRunningTurn?.()) return 'a Codex chat is working';
      if (pty.hasCodexViewers()) return 'a Codex chat is open';
      const active = await codex.activeThreadCount();
      return active ? `${active} Codex thread(s) have a turn in flight` : null;
    },
    restart: (note) => codex.restart(note),
    log: (message, detail) => console.log(`[agentsflow][codex-upgrade] ${message}`, detail ?? {}),
  }).catch((err) => console.warn('[agentsflow][codex-upgrade] check failed', (err as Error)?.message ?? err));
  setTimeout(followCodexUpdates, 20_000);
  setInterval(followCodexUpdates, 2 * 60 * 1000);

  startMobile();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// ----- Mobile gateway (phone companion app) -----
// The phone talks to an HTTP + WebSocket gateway bound to 127.0.0.1 only; the
// personal tailnet's `tailscale serve` is the one way in from outside (see
// design/mobile-companion/PLAN.md). PEERSFLOW_MOBILE=0 turns it off;
// PEERSFLOW_MOBILE_DEV=1 lets an emulator in over plain HTTP (10.0.2.2).
let mobileGateway: MobileGateway | null = null;

function pushMobileStatus(s: MobileStatus): void {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(MOBILE_IPC.updated, s);
  }
}
registerMobileIpc(ipcMain, () => mobileGateway, pushMobileStatus);

function startMobile(): void {
  if (process.env.PEERSFLOW_MOBILE === '0') { console.log('[agentsflow][mobile] disabled by PEERSFLOW_MOBILE=0'); return; }
  const env = readMobileEnv(process.env);
  void startMobileGateway({
    userDataDir: app.getPath('userData'),
    projectsRoot: projectsRoot(),
    jobsRoot: path.join(os.homedir(), '.claude', 'jobs'),
    port: env.port,
    devMode: env.devMode,
    appVersion: app.getVersion(),
    env: process.env,
    store: {
      getDirectories: () => store.getDirectories(),
      getConversations: () => store.getConversations(),
      getConversation: (id) => store.getConversation(id),
      getPinnedOrder: () => store.getPinnedOrder(),
      getDividers: () => store.getDividers(),
      getTodos: () => store.getTodos(),
    },
    liveRows: () => getLastAgentRows(),
    readJobState: (short, host) => readJobState(short, host),
    jobStateMtimeMs: (short, host) => jobStateMtimeMs(short, host),
    findTranscript: (cwd, sessionId) => findTranscript(projectsRoot(), cwd, sessionId),
    sendToSession: (o) => pty.sendToSession({ ...o, attachId: o.attachId || o.sessionId.slice(0, 8) }),
    stopAgent: (short, host) => cliStop(short, host),
    setPinned: (id, pinned) => { store.updateConversation(id, { pinned }); broadcastConversations(); broadcastPinnedOrder(); },
    setModel: async (conv, alias) => {
      // Confirmed from the transcript: `/model` must have RUN, not just been typed (a cold session runs it late).
      const file = findTranscript(projectsRoot(), conv.worktreePath ?? conv.directoryPath, conv.sessionId);
      const from = file ? fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0 : 0;
      const send = (text: string) => pty.sendToSession({
        sessionId: conv.sessionId, attachId: conv.daemonShort || conv.sessionId.slice(0, 8), text,
        verify: file ? () => modelCommandLanded(file, from, modelArg(alias)) : undefined,
      });
      const r = await switchSessionModel({ alias, send, settingsPath: path.join(os.homedir(), '.claude', 'settings.json'), log: (m, d) => console.log(`[agentsflow][mobile] ${m}`, d ?? {}) });
      void r.restore;
      store.updateConversation(conv.id, { model: alias || undefined }); broadcastConversations();
    },
    // Slash commands + skills of one peer for the phone's composer: the list the desktop "/" menu shows.
    listSkills: async (dir) => {
      if (dir.remote) return remoteHosts ? remoteHosts.skills(hostKeyOf(dir.remote), dir.path) : [];
      return Array.from(localSlashCommands(dir.path).values()).sort((a, b) => a.name.localeCompare(b.name));
    },
    spawn: (req) => spawnConversation({
      dir: req.dir, prompt: req.prompt, title: req.title, model: req.model, chatKind: req.chatKind,
      pinned: true, peerAware: true,
      row: req.contract && req.contract !== 'once' ? { contract: req.contract, contractSource: 'chip' } : undefined,
    }),
    notifications: {
      snapshot: () => notificationsStore ? notificationsStore.snapshot(Date.now()) : { notifications: [], now: new Date().toISOString() },
      dismiss: (id) => { saveNotification(dismissNotification(requireNotification(id), new Date().toISOString())); },
    },
    codexSnapshot: (id) => codex.snapshot(id),
    voice: {
      claudeBin: process.env.CLAUDE_BIN || 'claude',
      brainEnv: () => withUtf8Locale(agentEnvironment() as Record<string, string>),
    },
    bus: mobileBus,
    exec: mobileExec,
    log: (msg, data) => console.log(`[agentsflow][mobile] ${msg}`, data ?? {}),
  }).then((g) => {
    mobileGateway = g;
    g.onStatus(pushMobileStatus);
    pushMobileStatus(g.status());
    // The owner pin defaults to whoever runs the personal tailnet on this Mac.
    const adoptOwner = () => {
      const st = g.status();
      if (!st.settings.ownerLogin && st.tailnet.ownerLogin) {
        g.updateSettings({ ownerLogin: st.tailnet.ownerLogin });
        console.log('[agentsflow][mobile] owner login set from the personal tailnet');
      }
    };
    setTimeout(adoptOwner, 15_000).unref?.();
  }).catch((err) => console.error('[agentsflow][mobile] gateway failed to start', (err as Error)?.message ?? err));
}

app.on('window-all-closed', () => {
  console.log('[agentsflow][lifecycle] window-all-closed');
  stopPoller();
  pty.detachAll();
  fileWatcher.unwatchAll().catch(() => undefined);
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  try { void mobileGateway?.stop().catch(() => undefined); } catch { /* ignore */ }
  wisprLearner.stopWisprLearner();
  keeper.stopKeeper();
  keepAwake.setKeepAwake(false);
  guard.stopGuard();
  void services.stopServices();
  hookguards.stopHookGuards();
  codex.close();
  try { peersBridge?.stop(); } catch { /* ignore */ }
  // Best effort and not awaited: quitting must not wait on a dead ssh master.
  try { void remoteHosts?.stop().catch(() => undefined); } catch { /* ignore */ }
  // Flush any debounced store changes synchronously so a quit never loses the
  // last few mutations (the async debounce window would otherwise drop them).
  try { store.flushSync(); } catch { /* ignore */ }
  try { routineScheduler?.stop(); routinesStore?.flushSync(); } catch { /* ignore */ }
  try { notificationsStore?.flushSync(); } catch { /* ignore */ }
});

// ----- IPC -----

// Directories changed outside the renderer's own add/remove calls (an agent
// added a peer over MCP): push the list so the sidebar shows it without a reload.
function broadcastDirectories(): void {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send('dirs:updated', store.getDirectories());
  }
}
function broadcastConversations(): void {
  emitConversationsChanged();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('conversations:updated', store.getConversations());
  }
}
function broadcastDividers(): void {
  emitConversationsChanged();   // the phone's pinned list mirrors this
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('dividers:updated', store.getDividers());
  }
}
function broadcastPinnedOrder(): void {
  emitConversationsChanged();   // the phone's pinned list mirrors this
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('pinnedOrder:updated', store.getPinnedOrder());
  }
}
function broadcastTodos(): void {
  emitConversationsChanged();   // the phone's pinned list mirrors this
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('todos:updated', store.getTodos());
  }
}

ipcMain.handle('dirs:list', () => store.getDirectories());

// One code path for the "Add directory" button and the add_local_peer MCP tool.
const localPeersDeps: LocalPeersDeps = {
  getDirectories: () => store.getDirectories(),
  setDirectories: (dirs) => store.setDirectories(dirs),
  relinkConversationsByPath: (absPath, id, name) => store.relinkConversationsByPath(absPath, id, name),
  newId: () => uuid(),
  now: () => new Date(),
};

ipcMain.handle('dirs:add', async (): Promise<TrackedDirectory | null> => {
  const win = mainWindow ?? BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const result = await dialog.showOpenDialog(win!, {
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  const v = checkLocalDirectory(result.filePaths[0]);
  if (!v.ok) return null;
  // Re-links any pre-existing conversations recorded for this path back onto
  // the freshly-minted directoryId — this is what makes "remove + re-add"
  // restore the history list instead of orphaning it.
  const { dir, relinked } = addLocalDirectory(v.path, localPeersDeps);
  if (relinked > 0) {
    console.log('[agentsflow] re-linked', relinked, 'conversations to', dir.path);
    broadcastConversations();
  }
  return dir;
});

ipcMain.handle('dirs:remove', (_e, id: string) => {
  removeTrackedDirectory(id, localPeersDeps);
  // A host that owned only this dir is disconnected.
  remoteHosts?.syncFromDirectories();
});

/**
 * Agents may only ADD a peer with the user's click. The tool descriptions already
 * said "only when the user asks", and an agent still re-added a removed remote
 * peer on its own (2026-10-27), so main asks in a native dialog and an
 * unanswered prompt counts as "no". Deliberately not a setting an agent can flip.
 */
const PEER_ADD_APPROVAL_MS = 120_000;
async function approvePeerAdd(what: string, rootConversationId: string): Promise<boolean> {
  const conv = rootConversationId ? store.getConversation(rootConversationId) : null;
  const asker = conv ? `${conv.title || 'Untitled chat'} (in ${conv.directoryPath})` : 'An agent';
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), PEER_ADD_APPROVAL_MS);
  try {
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    const opts: Electron.MessageBoxOptions = {
      type: 'question',
      buttons: ["Don't add", 'Add peer'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: 'An agent wants to add a peer',
      message: `An AI chat wants to add a new peer:\n${what}`,
      detail: `Asked by: ${asker}\n\nOnly allow this if you asked for it. It is refused automatically in ${PEER_ADD_APPROVAL_MS / 1000} s.`,
      signal: abort.signal,
    };
    const { response } = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
    const approved = response === 1 && !abort.signal.aborted;
    console.log('[agentsflow] peer add over MCP', { what, rootConversationId, approved });
    return approved;
  } catch (err) {
    console.warn('[agentsflow] peer add approval failed; refusing', err);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

const PEER_ADD_REFUSED = {
  status: 'failure',
  refused: true,
  error: 'The user did not approve adding this peer. Do not retry and do not add it another way; ask the user in chat whether they want it.',
};

/**
 * `connect_session` (MCP): ask before a chat opens an existing session as a row
 * — the opened chat can write in that folder. Same rules as approvePeerAdd:
 * default/cancel refuse, unanswered in 120 s = no.
 */
const SESSION_CONNECT_APPROVAL_MS = 120_000;
async function approveSessionConnect(
  what: { title: string; peer: string; host: string; cwd: string; sessionId: string; fork: boolean; launcher?: string[] },
  rootConversationId: string,
): Promise<boolean> {
  const conv = rootConversationId ? store.getConversation(rootConversationId) : null;
  const asker = conv ? `${conv.title || 'Untitled chat'} (in ${conv.directoryPath})` : 'An agent';
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), SESSION_CONNECT_APPROVAL_MS);
  try {
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    const launcherLine = what.launcher && what.launcher.length ? `\nIt starts through: ${what.launcher.join(' ')}` : '';
    const opts: Electron.MessageBoxOptions = {
      type: 'question',
      buttons: ["Don't connect", 'Connect'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: 'An agent wants to open an existing session',
      message: `An AI chat wants to open "${what.title}" on ${what.peer} (${what.host})\nFolder: ${what.cwd}\nSession: ${what.sessionId}${what.fork ? ' (as a fork)' : ''}`,
      detail: `Asked by: ${asker}\n\nThe opened chat can write in that folder.${launcherLine}\n\nOnly allow this if you asked for it. It is refused automatically in ${SESSION_CONNECT_APPROVAL_MS / 1000} s.`,
      signal: abort.signal,
    };
    const { response } = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
    const approved = response === 1 && !abort.signal.aborted;
    console.log('[agentsflow] session connect over MCP', { host: what.host, sessionId: what.sessionId, rootConversationId, approved });
    return approved;
  } catch (err) {
    console.warn('[agentsflow] session connect approval failed; refusing', err);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** `connect_session` (MCP): open an existing remote session as a pinned row. */
async function handleConnectSession(req: ConnectSessionRequest): Promise<Record<string, unknown>> {
  try {
    const plan = planConnect(
      { peer: req.peer, sessionId: req.sessionId, title: req.title, cwd: req.cwd, fork: req.fork, readOnly: req.readOnly, focus: req.focus, launcher: req.launcher },
      {
        directories: store.getDirectories(),
        conversations: store.getConversations(),
        resolvePeer: resolveTrackedDirectory,
        hostKeyFor: remoteHostKeyForDir,
        newId: uuid,
        now: () => new Date().toISOString(),
      },
    );
    if (plan.kind === 'failure') return { status: 'failure', stage: plan.stage, error: plan.error };
    let conv: Conversation;
    let reused: boolean;
    if (plan.kind === 'reuse') {
      reused = true;
      conv = plan.conversation;
      if (plan.patch) {
        conv = store.updateConversation(conv.id, plan.patch) ?? conv;
        broadcastConversations();
      }
    } else {
      reused = false;
      const row = plan.row;
      if (plan.needsApproval) {
        const ok = await approveSessionConnect({
          title: row.title, peer: plan.peer.displayName, host: row.host ?? '', cwd: row.connect?.cwd ?? row.directoryPath,
          sessionId: row.connect?.sourceSessionId ?? row.sessionId, fork: !!row.connect?.fork, launcher: row.connect?.launcher,
        }, req.rootConversationId);
        if (!ok) return { status: 'failure', refused: true, error: 'The user did not approve connecting to this session. Do not retry; ask the user in chat.' };
      }
      store.addConversation(row);
      store.flushSync();
      broadcastConversations();
      broadcastPinnedOrder();
      console.log('[agentsflow] connected session over MCP', { id: row.id, host: row.host, sessionId: row.sessionId, cwd: row.connect?.cwd, fork: !!row.connect?.fork, readOnly: !!row.connect?.readOnly });
      conv = row;
    }
    if (req.focus !== false && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('navigate:openConversation', { conversationId: conv.id, directoryId: conv.directoryId });
      try {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      } catch { /* best-effort focus */ }
    }
    return {
      status: 'success', conversationId: conv.id, sessionId: conv.sessionId, reused,
      peer: conv.displayName, host: conv.host, fork: !!conv.connect?.fork, readOnly: !!conv.connect?.readOnly,
    };
  } catch (err) {
    return { status: 'failure', error: (err as Error)?.message ?? String(err) };
  }
}

/**
 * `add_local_peer` (MCP): the "Add directory" button without the folder picker.
 * The renderer only learns of it through the push, and list_peers in another
 * chat reads store.json, so the store is written through before answering.
 */
async function handleAddLocalPeer(req: AddLocalPeerRequest): Promise<Record<string, unknown>> {
  if (!req.testOnly) {
    const check = addLocalPeerEnvelope({ path: req.path, displayName: req.displayName, testOnly: true }, localPeersDeps);
    if (check.envelope.status !== 'success') return check.envelope;
    if (!(await approvePeerAdd(`${req.path} (this Mac)`, req.rootConversationId))) return PEER_ADD_REFUSED;
  }
  const { envelope, changed, relinked } = addLocalPeerEnvelope(
    { path: req.path, displayName: req.displayName, testOnly: req.testOnly },
    localPeersDeps,
  );
  if (changed) {
    console.log('[agentsflow] added local peer over MCP', { id: changed.id, path: changed.path, relinked });
    store.flushSync();
    broadcastDirectories();
    if (relinked > 0) broadcastConversations();
  }
  return envelope;
}

/** `remove_peer` (MCP): a card's "Remove" — untrack only, history kept for a re-add. */
async function handleRemovePeer(req: RemovePeerRequest): Promise<Record<string, unknown>> {
  const { envelope, removed } = removePeerEnvelope({ id: req.peerId, path: req.path, name: req.name }, localPeersDeps);
  if (removed) {
    console.log('[agentsflow] removed peer over MCP', { id: removed.id, path: removed.path });
    store.flushSync();
    remoteHosts?.syncFromDirectories();
    broadcastDirectories();
  }
  return envelope;
}

// ---- Remote peers ----------------------------------------------------------

// The add-remote form's "Test connection": one ssh round trip that reports what
// the form needs before anything is saved — the machine's name, its home, the
// node/claude it would use, and whether the directory exists. Runs through the
// same bootstrap (PATH + env file) every real remote command gets, so a probe
// that passes means the peer will actually start.
async function probeRemoteDirectory(req: AddRemoteRequest): Promise<RemoteProbeResult> {
  const v = validateAddRemoteRequest(req);
  if (!v.ok) return { ok: false, error: v.error };
  try {
    const cmd = remoteCommand(v.spec, ['sh', '-c', buildProbeScript(v.spec, v.path)]);
    const res = await runRemote(v.spec, app.getPath('userData'), cmd, { timeoutMs: 25_000 });
    const out = parseProbeOutput(res);
    console.log('[agentsflow][remote] probe', { hostKey: hostKeyOf(v.spec), ok: out.ok, error: out.error, dirExists: out.dirExists });
    return out;
  } catch (err) {
    return { ok: false, error: (err as Error)?.message ?? String(err) };
  }
}
ipcMain.handle('dirs:probeRemote', (_e, req: AddRemoteRequest) => probeRemoteDirectory(req));

// Track a directory on another machine. Saved at once; the host connects and
// fills `remoteCache` (skills, versions, CLAUDE.md…) in the background, so the
// card appears immediately and lights up when the host is ready.
async function addRemoteDirectory(req: AddRemoteRequest): Promise<{ ok: true; dir: TrackedDirectory } | { ok: false; error: string }> {
  const v = validateAddRemoteRequest(req);
  if (!v.ok) return { ok: false, error: v.error };
  const hostKey = hostKeyOf(v.spec);
  const existing = store.getDirectories();
  const same = existing.find((d) => d.remote && hostKeyOf(d.remote) === hostKey && d.path === v.path);
  if (same) return { ok: true, dir: same };

  // Disambiguated by path only against the same host's dirs; a clash with a
  // peer on another machine (a local checkout of the same repo, typically)
  // gets ` @<host>` instead, which says more than a longer path would.
  const sameHost = existing.filter((d) => d.remote && hostKeyOf(d.remote) === hostKey);
  const base = v.displayName || computeDisplayName(v.path, sameHost);
  const newDir: TrackedDirectory = {
    id: uuid(),
    path: v.path,
    displayName: remoteDisplayName(base, v.spec.host, existing),
    addedAt: new Date().toISOString(),
    remote: v.spec,
  };
  const next = recomputeDisplayNamesKeepingRemote([...existing, newDir]);
  store.setDirectories(next);
  const persisted = next.find((d) => d.id === newDir.id) ?? newDir;
  remoteHosts?.syncFromDirectories();

  // Same "remove + re-add restores the history" rule as dirs:add, but matched
  // on host too: a local conversation with the same path is not this peer's.
  let relinked = 0;
  for (const c of store.getConversations()) {
    if (c.host !== hostKey || c.directoryPath !== persisted.path) continue;
    if (c.directoryId === persisted.id && c.displayName === persisted.displayName) continue;
    store.updateConversation(c.id, { directoryId: persisted.id, displayName: persisted.displayName });
    relinked += 1;
  }
  if (relinked > 0) {
    console.log('[agentsflow][remote] re-linked', relinked, 'conversations to', hostKey, persisted.path);
    broadcastConversations();
  }
  console.log('[agentsflow][remote] added remote peer', { id: persisted.id, hostKey, path: persisted.path });
  broadcastDirectories();
  return { ok: true, dir: persisted };
}
ipcMain.handle('dirs:addRemote', (_e, req: AddRemoteRequest) => addRemoteDirectory(req));

/**
 * `add_remote_peer` (MCP): the form's two buttons in one call. Probe first, so a
 * typo in the host or a missing folder comes back as an explanation instead of
 * a red card; then save, connect, and wait (bounded) for the host to be ready,
 * so the calling agent can delegate to the new peer right away.
 */
const ADD_REMOTE_READY_WAIT_MS = 90_000;
async function handleAddRemotePeer(req: AddRemotePeerRequest): Promise<Record<string, unknown>> {
  const form: AddRemoteRequest = {
    user: req.user,
    host: req.host,
    path: req.path,
    sshArgs: Array.isArray(req.sshArgs) ? req.sshArgs : [],
    claudeBin: req.claudeBin || 'claude',
    nodeBin: req.nodeBin || 'node',
    ...(req.envFile ? { envFile: req.envFile } : {}),
    extraPath: [],
    permissionMode: 'bypassPermissions',
    ...(req.displayName ? { displayName: req.displayName } : {}),
  };
  const probe = await probeRemoteDirectory(form);
  if (!probe.ok) return { status: 'failure', stage: 'test connection', error: probe.error ?? 'connection test failed', probe };
  if (probe.dirExists === false) {
    return { status: 'failure', stage: 'test connection', error: `Directory does not exist on ${probe.hostname ?? req.host}: ${req.path}`, probe };
  }
  if (req.testOnly) return { status: 'success', testOnly: true, probe };
  if (!(await approvePeerAdd(`${req.user}@${req.host}:${req.path}`, req.rootConversationId))) return { ...PEER_ADD_REFUSED, probe };

  const added = await addRemoteDirectory(form);
  if (!added.ok) return { status: 'failure', stage: 'add', error: added.error, probe };
  const dir = added.dir;
  const hostKey = hostKeyOf(dir.remote!);
  const started = Date.now();
  let host = remoteHosts?.status(hostKey) ?? null;
  while (host?.state !== 'ready' && Date.now() - started < ADD_REMOTE_READY_WAIT_MS) {
    await new Promise((r) => setTimeout(r, 1000));
    host = remoteHosts?.status(hostKey) ?? null;
  }
  const ready = host?.state === 'ready';
  return {
    status: ready ? 'success' : 'partial',
    peer: { id: dir.id, displayName: dir.displayName, path: dir.path, host: hostKey },
    delegateWith: `directory: "${dir.displayName}"`,
    hostStatus: host ? { state: host.state, hostname: host.hostname, claudeVersion: host.claudeVersion, bridgeForwarded: host.bridgeForwarded, error: host.error } : null,
    probe,
    note: ready
      ? 'The peer is saved and its host is connected; it appears in the Peers Flow sidebar and can be delegated to now.'
      : `The peer is saved but its host is not ready after ${Math.round(ADD_REMOTE_READY_WAIT_MS / 1000)} s (state: ${host?.state ?? 'unknown'}). It keeps retrying in the background; see the card's dot in the sidebar.`,
  };
}

ipcMain.handle('remote:hosts', (): RemoteHostStatus[] => remoteHosts?.statuses() ?? []);

ipcMain.handle('remote:reconnect', async (_e, hostKey: string): Promise<void> => {
  if (!remoteHosts || typeof hostKey !== 'string' || !hostKey) return;
  await remoteHosts.reconnect(hostKey);
});

ipcMain.handle('mcp:info', () => ({
  ...getMcpServerInfo(store.getDirectories()),
  bridge: bridgeHealthSnapshot(),
}));

// Lightweight liveness poll for the header health dot — avoids rebuilding the
// full MCP descriptor (which rescans peers/skills) on every tick.
ipcMain.handle('bridge:health', () => bridgeHealthSnapshot());

// Live plan-usage meters for the sidebar Usage panel. Read-only against the
// authenticated `/usage` endpoint; cached briefly inside getUsage().
ipcMain.handle('usage:get', (_e, force?: boolean) => activeUsage(Boolean(force)));

// Live sample for the sidebar Performance panel. Registered on the RAW handle
// so the monitor's own polling never shows up in the slow-op table it renders.
rawIpcHandle('perf:snapshot', () => sysmon.getPerfSnapshot());
rawIpcHandle('perf:history', () => sysmon.getPerfHistory());
// One-way reports from the renderer (shared/chat-open.ts): chat-open timings,
// the page's JS heap, and UI-thread tasks long enough to be felt.
ipcMain.on(PERF_IPC.chatOpen, (_e, raw) => { rendererPerf.noteChatOpen(raw, (id) => resolvePeerForArgs([id])); });
ipcMain.on(PERF_IPC.rendererHeap, (_e, raw) => { rendererPerf.noteRendererHeap(raw); });
ipcMain.on(PERF_IPC.rendererStall, (_e, raw) => { rendererPerf.noteRendererStall(raw); });

// Freeze the Performance view into files on disk, so a Claude Code session can
// be spawned with the numbers already in hand instead of being told "it's slow".
// Kept out of the tracked project dirs (a report is not the user's source) and
// pruned to the newest PERF_REPORT_KEEP so this never grows unbounded.
const PERF_REPORT_KEEP = 30;
rawIpcHandle('perf:report', async (_e: unknown, rangeMin: number): Promise<PerfReportResult> => {
  const fsMod = require('fs') as typeof import('fs');
  const pathMod = require('path') as typeof import('path');
  const span = Math.max(1, Math.min(360, Math.round(Number(rangeMin) || 15)));
  const [snapshot, history] = [await sysmon.getPerfSnapshot(), sysmon.getPerfHistory()];
  const report = buildPerfReport({ snapshot, history, rangeMin: span });
  const dir = pathMod.join(app.getPath('userData'), 'perf-reports');
  fsMod.mkdirSync(dir, { recursive: true });
  const base = reportBasename(span);
  const markdownPath = pathMod.join(dir, `${base}.md`);
  const jsonPath = pathMod.join(dir, `${base}.json`);
  fsMod.writeFileSync(markdownPath, report.markdown, 'utf8');
  fsMod.writeFileSync(jsonPath, serializeReportData(report.data), 'utf8');
  try {
    const stale = fsMod.readdirSync(dir).filter((f) => /^perf-.*\.(md|json)$/.test(f)).sort();
    for (const f of stale.slice(0, Math.max(0, stale.length - PERF_REPORT_KEEP * 2))) {
      try { fsMod.unlinkSync(pathMod.join(dir, f)); } catch { /* already gone */ }
    }
  } catch { /* pruning is best-effort */ }
  return { markdownPath, jsonPath, rangeMin: span, samples: report.data.samples, summary: report.summary };
});

// ----- Account pool -----
// Switching moves an account's credentials into the single keychain slot Claude
// Code reads, so sessions that are already running pick it up on their next
// keychain read (the CLI caches those for 30s). No browser, no login.

// Only ever set for the unrepairable case — see AccountsSnapshot.authIssue.
let authIssue: string | null = null;
// Whether the signed-in slot holds the active account's long-lived token, as
// last seen by a switch or a reconcile tick — see AccountsSnapshot.tokenMode.
let mainOnToken = false;
// Asks Anthropic's server whether a one-year token still works, so no local
// hiccup can condemn one.
const tokenGuard = createTokenGuard({ probe: tokenProbeRequest });

function accountsSnapshot(): AccountsSnapshot {
  const codexPool = store.getCodexAccounts();
  return {
    accounts: store.getAccounts().map((a) => {
      const needsLogin = accounts.revokedReason(a.id);
      const tokenRejected = llt.tokenRejectedReason(a.id);
      return {
        ...a,
        ...(needsLogin ? { needsLogin } : {}),
        // "Not read yet" is not "has none": the keychain is asked again shortly.
        hasToken: llt.hasToken(a.id) || llt.tokenLoadPending(a.id),
        ...(tokenRejected ? { tokenRejected } : {}),
      };
    }),
    activeId: store.getActiveAccountId(),
    authIssue,
    tokenMode: mainOnToken,
    codexAccounts: codexPool,
    // Read from the CLI's own auth.json rather than remembered: the user can
    // run `codex login` outside the app, and then the pool's idea of who is
    // signed in is simply wrong.
    activeCodexId: codexAccounts.currentAccountId(codexPool),
  };
}

function broadcastAccounts(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('accounts:updated', accountsSnapshot());
  }
}

// ----- Credential reconciliation -----
// The active account's tokens live in two keychain slots at once and only one of
// them can be current, because refreshing rotates the token. Left alone they
// drift apart and the CLI ends up holding the spent copy, which it reacts to by
// wiping its credentials and demanding `/login`. This loop keeps them in step —
// the fix for having to switch away and back to get working again.

// This runs every minute, and an unresolvable state would otherwise report
// itself 1440 times a day into the same log file that has frozen the app before.
let lastReconcileOutcome: string | null = null;

function applyReconcile(account: Account, result: accounts.ReconcileResult): void {
  const previousIssue = authIssue;
  const changed = result.outcome !== lastReconcileOutcome;
  lastReconcileOutcome = result.outcome;

  if (changed && result.outcome !== 'in-sync') {
    console.log('[agentsflow][accounts] reconcile', {
      email: account.email,
      outcome: result.outcome,
      ...(result.outcome === 'unreadable' ? { detail: result.error } : {}),
    });
  }
  // The keychain did not answer, so nothing was learned: keep what we knew.
  if (result.outcome === 'unreadable') return;

  const wasOnToken = mainOnToken;
  mainOnToken = result.outcome === 'installed-token' || (result.outcome === 'in-sync' && Boolean(result.onToken));

  switch (result.outcome) {
    case 'in-sync':
    case 'adopted-main':
      // Routine. Nothing to tell anyone: this is the loop doing its job.
      authIssue = null;
      break;

    case 'installed-token':
      // The slot now runs on the account's one-year token. Meters read from
      // that slot are stale for whoever held it before.
      resetUsageCache();
      authIssue = null;
      break;

    case 'token-rejected':
      // Claude Code threw the token out. Stop installing it — tokenFor() goes
      // quiet for this account, so the next tick restores the stored sign-in.
      llt.markTokenRejected(account.id, result.error);
      authIssue = result.error;
      break;

    case 'repaired-main':
      // The panel is very likely showing a signed-out Usage meter cached from
      // while the slot was broken, so drop it rather than make the user wait it out.
      resetUsageCache();
      authIssue = null;
      break;

    case 'foreign':
      // The keychain, not our JSON, is the truth about who is signed in. If the
      // login belongs to another pooled account, follow it instead of arguing.
      if (result.ownerAccountId && result.ownerAccountId !== store.getActiveAccountId()) {
        console.log('[agentsflow][accounts] the signed-in slot belongs to a different pooled account — following it');
        store.setActiveAccountId(result.ownerAccountId);
        resetUsageCache();
        authIssue = null;
        broadcastAccounts();
        return;
      }
      authIssue = null;
      break;

    case 'signed-out':
    case 'failed':
    case 'revoked':
      authIssue = result.error;
      break;
  }

  // Broadcast on change only — this runs every minute.
  if (authIssue !== previousIssue || result.outcome === 'repaired-main' || mainOnToken !== wasOnToken || result.outcome === 'token-rejected') {
    broadcastAccounts();
  }
}

const credentialSyncDeps: accounts.SyncDeps = {
  getAccounts: () => store.getAccounts(),
  getActiveId: () => store.getActiveAccountId(),
  onResult: applyReconcile,
};

/** Take a rejection back once the server accepts the token again; the guard spaces the checks. */
async function recheckRejectedTokens(): Promise<void> {
  try {
    // Called with an empty list too (no probe is sent then): that is how the
    // guard forgets accounts that are no longer rejected.
    for (const id of await tokenGuard.recheckRejected(llt.rejectedTokens())) {
      llt.clearTokenRejected(id, 'the server accepts it again');
    }
  } catch (err) {
    console.warn('[agentsflow][token] re-check of rejected tokens failed', (err as Error)?.message ?? err);
  }
}

ipcMain.handle('accounts:list', () => accountsSnapshot());

ipcMain.handle('accounts:add', (_e, email: string, label?: string): AddAccountResult => {
  const trimmed = (email ?? '').trim();
  if (!accounts.isEmailAddress(trimmed)) {
    return { ok: false, error: 'Enter an email address (…@gmail.com, or your work domain).' };
  }
  try {
    const entry = accounts.beginAdd(trimmed, label);
    // Queue the one-time login so it starts the moment the terminal attaches.
    pty.queueShellCommand(entry.shellId, accounts.loginCommandFor(entry.configDir, entry.email));
    return { ok: true, pendingId: entry.pendingId, shellId: entry.shellId, email: entry.email, cwd: os.homedir() };
  } catch (err) {
    return { ok: false, error: `Could not prepare the account: ${(err as Error)?.message ?? err}` };
  }
});

ipcMain.handle('accounts:probe', async (_e, pendingId: string): Promise<ProbeAccountResult> => {
  const result = await accounts.probeAdd(pendingId, store.getAccounts());
  if (result.status === 'ok') {
    store.addAccount(result.account);
    // Adding never changes who is signed in. But if this account IS the login
    // that predates the pool, record that — otherwise the panel would claim
    // nobody is active until the user switched to the account they are already on.
    if (
      !store.getActiveAccountId() &&
      accounts.isCurrentMembership(result.account)
    ) {
      store.setActiveAccountId(result.account.id);
    }
    broadcastAccounts();
  }
  return result;
});

ipcMain.handle('accounts:cancelAdd', async (_e, pendingId: string) => {
  const entry = accounts.getPending(pendingId);
  if (!entry) return;
  pty.cancelShellCommand(entry.shellId);
  accounts.clearPending(pendingId);
  await accounts.destroyVault(entry.configDir);
});

ipcMain.handle('accounts:remove', async (_e, id: string) => {
  const account = store.getAccounts().find((a) => a.id === id);
  if (!account) return;
  store.removeAccount(id);
  accounts.clearRevoked(id);
  await llt.forgetToken(id).catch((err) => console.warn('[agentsflow][accounts] could not forget the token', { email: account.email, error: (err as Error)?.message ?? err }));
  tokenGuard.forget(id);
  await accounts.destroyVault(account.configDir);
  broadcastAccounts();
});

ipcMain.handle('accounts:switch', async (_e, id: string): Promise<SwitchAccountResult> => {
  try {
    const account = await accounts.switchTo(id, {
      accounts: store.getAccounts(),
      activeId: store.getActiveAccountId(),
      onSwitched: (a) => store.setActiveAccountId(a.id),
    });
    mainOnToken = Boolean(llt.tokenFor(account.id));
    resetUsageCache();
    broadcastAccounts();
    return { ok: true, account };
  } catch (err) {
    const error = (err as Error)?.message ?? String(err);
    console.error('[agentsflow][accounts] switch failed', { id, error });
    return { ok: false, error };
  }
});

// Force a reconcile now. The loop already does this every minute, so this is
// only ever "I am looking at the banner and want it checked again this second".
ipcMain.handle('accounts:repair', async (): Promise<AccountsSnapshot> => {
  await accounts.syncActiveCredentials(credentialSyncDeps);
  return accountsSnapshot();
});

ipcMain.handle('accounts:usage', (_e, id: string, force?: boolean) => {
  const account = store.getAccounts().find((a) => a.id === id);
  if (!account) {
    return { ok: false, reason: 'no-auth', error: 'Account not found.' } as const;
  }
  return accountUsage(account, Boolean(force));
});

// The app's own `claude setup-token`: one browser consent mints a one-year
// token for this account. It goes into the keychain, never the store, and —
// when the account is the active one — straight into the signed-in slot.
ipcMain.handle('accounts:mintToken', async (_e, id: string): Promise<MintTokenResult> => {
  const account = store.getAccounts().find((a) => a.id === id);
  if (!account) return { ok: false, reason: 'unknown', error: 'That account is no longer in the pool.' };
  const outcome = await mintTokenFor(account, { openUrl: (u) => shell.openExternal(u) });
  if (!outcome.ok) return outcome;
  try {
    await llt.storeToken(id, outcome.token);
  } catch (err) {
    return { ok: false, reason: 'unknown', error: `The token was minted but the keychain refused it: ${(err as Error)?.message ?? err}` };
  }
  store.updateAccount(id, {
    tokenExpiresAt: new Date(outcome.expiresAt).toISOString(),
    tokenMintedAt: new Date().toISOString(),
    tokenScopes: outcome.scopes,
    ...(outcome.learned?.accountUuid ? { accountUuid: outcome.learned.accountUuid } : {}),
    ...(outcome.learned?.orgId ? { orgId: outcome.learned.orgId } : {}),
  });
  console.log('[agentsflow][accounts] long-lived token saved', { email: account.email });
  if (id === store.getActiveAccountId()) {
    // Install now rather than on the next reconcile tick: the user is looking.
    try {
      await accounts.switchTo(id, {
        accounts: store.getAccounts(),
        activeId: store.getActiveAccountId(),
        onSwitched: (a) => store.setActiveAccountId(a.id),
      });
      mainOnToken = true;
      resetUsageCache();
    } catch (err) {
      console.warn('[agentsflow][accounts] token saved, install deferred to the next sync', { email: account.email, error: (err as Error)?.message ?? err });
    }
  }
  broadcastAccounts();
  const row = accountsSnapshot().accounts.find((a) => a.id === id);
  return row ? { ok: true, account: row } : { ok: false, reason: 'unknown', error: 'The account vanished while its token was saved.' };
});

ipcMain.handle('accounts:cancelMintToken', (_e, id: string) => {
  cancelMint(id);
});

// ----- The Codex pool -----
// Saved Codex sign-ins, and which of them the CLI is currently logged in as.
// There is no app-wide provider to select beside it: each conversation names
// its own agent in the composer and keeps it for life.

ipcMain.handle('codexAccounts:add', (_e, label?: string): AddAccountResult => {
  try {
    const entry = codexAccounts.beginAdd(label);
    // The browser round-trip runs in a terminal the renderer opens on this
    // shell id; queueing it means it starts the moment that attaches.
    pty.queueShellCommand(entry.shellId, codexAccounts.loginCommandFor(entry.configDir));
    // Codex has no address to ask for up front — the e-mail only becomes known
    // once the login lands in the vault, which is what the probe reports.
    return { ok: true, pendingId: entry.pendingId, shellId: entry.shellId, email: '', cwd: os.homedir() };
  } catch (err) {
    return { ok: false, error: `Could not prepare the Codex account: ${(err as Error)?.message ?? err}` };
  }
});

ipcMain.handle('codexAccounts:probe', (_e, pendingId: string): ProbeCodexResult => {
  const result = codexAccounts.probeAdd(pendingId, store.getCodexAccounts());
  if (result.status === 'ok') {
    store.addCodexAccount(result.account);
    broadcastAccounts();
  }
  return result;
});

ipcMain.handle('codexAccounts:cancelAdd', (_e, pendingId: string) => {
  const entry = codexAccounts.getPending(pendingId);
  if (!entry) return;
  pty.cancelShellCommand(entry.shellId);
  codexAccounts.clearPending(pendingId);
  codexAccounts.destroyVault(entry.configDir);
});

ipcMain.handle('codexAccounts:remove', (_e, id: string) => {
  const account = store.getCodexAccounts().find((a) => a.id === id);
  if (!account) return;
  store.removeCodexAccount(id);
  codexAccounts.destroyVault(account.configDir);
  broadcastAccounts();
});

ipcMain.handle('codexAccounts:switch', async (_e, id: string): Promise<SwitchCodexResult> => {
  const account = store.getCodexAccounts().find((a) => a.id === id);
  if (!account) return { ok: false, error: 'That Codex account is no longer in the pool.' };
  // Switching replaces the file the app-server authenticates with and then
  // restarts it, which would abandon a turn mid-flight — the Claude pool can
  // swap a keychain slot under a running session, this cannot.
  if (codexExt.hasRunningTurn?.()) {
    return { ok: false, error: 'A Codex chat is still working. Stop it first, then switch accounts.' };
  }
  try {
    const outcome = codexAccounts.switchTo(account, store.getCodexAccounts());
    // An unpooled outgoing login is rescued into a vault rather than overwritten.
    if (outcome?.savedOutgoing) store.addCodexAccount(outcome.savedOutgoing);
    await codexExt.restart?.();
    codexExt.invalidateAccount?.();
    broadcastAccounts();
    console.log('[agentsflow][codex-accounts] switched', { email: account.email });
    return { ok: true, account };
  } catch (err) {
    const error = (err as Error)?.message ?? String(err);
    console.error('[agentsflow][codex-accounts] switch failed', { id, error });
    return { ok: false, error };
  }
});

ipcMain.handle('codexAccounts:saveCurrent', (_e, label?: string): SwitchCodexResult => {
  const result = codexAccounts.saveCurrentLogin(label, store.getCodexAccounts());
  if (result.ok) {
    store.addCodexAccount(result.account);
    broadcastAccounts();
  }
  return result;
});

// ----- Automatic rotation -----
// Runs the same switchTo() the button calls, on a threshold. Lives here rather
// than in the renderer so an overnight run keeps rotating with the window shut.

// The usage endpoint stays primary. When it cannot answer (dead or revoked
// sign-in, scope 403, a standing 429 or a stale snapshot) and the account has a
// one-year token, the rate-limit headers of a 1-token message fill in — weekly
// meter only, and it runs for revoked accounts too.
async function accountUsage(account: Account, force: boolean): Promise<UsageResult> {
  const primary = await endpointUsage(account, force);
  const token = llt.tokenFor(account.id);
  if (!token || !needsProbe(primary)) return primary;
  const probed = await getUsageFromTokenProbe(account.id, token, force, account.subscriptionType);
  if (!probed.ok && probed.reason === 'expired') void confirmTokenRefusal(account, token);
  return probed.ok ? probed : primary;
}

const confirmingRefusal = new Set<string>();

/** The usage probe was refused: flag the token only if the server refuses it again, twice. */
async function confirmTokenRefusal(account: Account, token: string): Promise<void> {
  if (confirmingRefusal.has(account.id)) return;
  confirmingRefusal.add(account.id);
  try {
    if (await tokenGuard.verify(account.id, token) !== 'dead') return;
    // Replaced, removed or already flagged while the server was being asked.
    if (llt.tokenFor(account.id) !== token) return;
    llt.markTokenRejected(account.id, `Anthropic's server refused ${account.email}'s one-year token (checked twice). Generate the token again.`);
    broadcastAccounts();
    void accounts.syncActiveCredentials(credentialSyncDeps);
  } finally {
    confirmingRefusal.delete(account.id);
  }
}

async function endpointUsage(account: Account, force: boolean): Promise<UsageResult> {
  const token = llt.tokenFor(account.id);
  if (TOKEN_READS_USAGE && token) return getUsageForToken(account.id, token, force, account.subscriptionType);
  const service = accounts.serviceNameFor(account.configDir);
  // A standby account's access token dies hours after the daily keep-warm
  // sweep, so freshen it just before reading. Never the active account, whose
  // refresh token the running CLI is holding — and an unknown active id proves
  // nothing about which account that is, so it means "leave every one alone".
  const activeId = store.getActiveAccountId();
  // A tokenised active account no longer shares its sign-in with the CLI (the
  // slot holds its token), so the app refreshes that vault like a standby one.
  if (account.id === activeId && !llt.hasToken(account.id)) return getUsageForService(service, force);
  // No recorded active account is a state that does not self-heal, so it must
  // not simply disable freshening — that would restore the overnight blindness
  // permanently. Fall back to the login's own identity, and act only on a
  // positive "this is not it".
  if (!activeId && !accounts.provablyNotTheLogin(account)) return getUsageForService(service, force);

  // Cache first: freshening reads the keychain (a `security` spawn) on every
  // call, which cost 0.4–26 s per account per tick on a loaded machine just to
  // return the 25 s-cached reading below anyway.
  const cached = force ? null : freshServiceUsage(service);
  if (cached) return cached;
  await accounts.freshenAccountToken(account, { force });
  const result = await getUsageForService(service, force);
  // A network blip is not a token problem, and an account with no credentials
  // at all cannot be refreshed into having some. Only spend a re-mint on a
  // reply that could actually be an expired token.
  if (result.ok || result.reason === 'network' || result.reason === 'no-auth') return result;

  // The stored expiry said the token was fine and the endpoint disagreed. The
  // endpoint is the authority (it answers an expired token with 429, which is
  // indistinguishable from real rate-limiting), so re-mint once on its word:
  // without this, an account whose expiry bookkeeping is wrong stays invisible
  // to rotation indefinitely — the very failure this whole path exists to end.
  const reminted = await accounts.freshenAccountToken(account, { force: true, distrustStoredExpiry: true });
  return reminted ? getUsageForService(service, true) : result;
}

/**
 * The active account's meters. A slot holding a long-lived token may not be
 * allowed to read them, so a tokenised active account reads through its vault.
 */
function activeUsage(force: boolean): Promise<UsageResult> {
  const active = store.getAccounts().find((a) => a.id === store.getActiveAccountId());
  return active && llt.hasToken(active.id) ? accountUsage(active, force) : getUsage(force);
}

const rotationDeps: rotation.RotationDeps = {
  getPolicy: () => store.getRotationPolicy(),
  getAccounts: () => store.getAccounts(),
  getActiveId: () => store.getActiveAccountId(),
  getAccountUsage: (account, force) => accountUsage(account, force),
  getActiveUsage: (force) => activeUsage(force),
  switchTo: async (accountId) => {
    const account = await accounts.switchTo(accountId, {
      accounts: store.getAccounts(),
      activeId: store.getActiveAccountId(),
      onSwitched: (a) => store.setActiveAccountId(a.id),
    });
    mainOnToken = Boolean(llt.tokenFor(account.id));
    resetUsageCache();
    broadcastAccounts();
    return account;
  },
  onStatus: (status) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('rotation:status', status);
    }
  },
};

// ----- A login that died under us -----
// A revoked token family is a wall with no reset time: every daemon on that
// account is stuck at "Please run /login" until the credentials in the main
// slot change. The moment the pool recognises one on the active account it
// moves — the same urgent pass limit-watch uses, with the same guards, so it
// still only lands on an account whose meters read fine. (2026-08-21: this
// state lasted 87 minutes with four healthy accounts in the pool.)
accounts.onAccountRevoked((account, reason) => {
  const isActive = account.id === store.getActiveAccountId();
  // A tokenised account's chats do not run on the revoked sign-in — only its
  // meters do. Say so, and do not flee a login nothing is using.
  if (isActive && llt.hasToken(account.id)) {
    authIssue = `${account.email}'s stored sign-in was revoked. Its chats keep running on the one-year token, but its meters are unreadable until you sign it in again.`;
    broadcastAccounts();
    return;
  }
  if (isActive) authIssue = reason;
  broadcastAccounts();
  if (!isActive) return;
  const attempt = (left: number) => {
    void rotation.runOnce(rotationDeps, { urgent: true, cause: 'the active login was revoked' }).then((outcome) => {
      if (outcome.switched) return;
      // The minute tick may be mid-pass; that is the one refusal worth one retry.
      if (left > 0 && /already running/.test(outcome.reason)) setTimeout(() => attempt(left - 1), 10_000);
      else console.warn('[agentsflow][rotation] could not switch away from the revoked login', { reason: outcome.reason });
    });
  };
  // Off the refresh call stack: the revocation is noticed inside a reconcile
  // or usage read, and a switch must not interleave with either.
  setTimeout(() => attempt(1), 0);
});

/**
 * Type `text` into a chat as a user turn and wait for the receipt. Shared by
 * the rate-limit rescue (limit-watch) and the Keeper: both need "say this to
 * that session, whether or not anyone has it open, and tell me it landed".
 */
async function nudgeConversation(conv: Conversation, text: string): Promise<pty.NudgeResult> {
  // The live row, not the snapshot the pass started from: a session id or a
  // daemon short id can have landed since the caller read it.
  const live = store.getConversation(conv.id) ?? conv;
  // Snapshotted BEFORE anything is typed: the receipt for this nudge is a
  // user turn that wasn't in the transcript a moment ago.
  //
  // Zero means the transcript could not be read (or holds no user turn yet),
  // and then "a user turn exists" proves nothing — it would match the
  // session's own opening prompt. Every chat the rate-limit path rescues has a
  // transcript deep enough to have one, since that is where its rate-limit
  // error was found, so a zero here is an anomaly and gets no false receipt.
  const before = limitWatch.lastUserTurnAt(live);
  return pty.sendToSession({
    sessionId: live.sessionId,
    // Mirrors term:attach's rule: the daemon short id when there is one, else
    // the session id's own 8-char prefix.
    attachId: live.daemonShort || live.sessionId.slice(0, 8),
    text,
    verify: before > 0 ? () => limitWatch.lastUserTurnAt(live) > before : undefined,
  });
}

// ----- The wall that got hit anyway -----
// Same switch, triggered by a chat's own rate-limit error instead of by a
// meter. Lives beside rotation because it shares the switch, the policy and the
// status line — see limit-watch.ts for why a forecast alone isn't enough.
const limitWatchDeps: limitWatch.LimitWatchDeps = {
  getPolicy: () => store.getRotationPolicy(),
  getConversations: () => store.getConversations().filter((c) => c.provider !== 'codex'),
  rotate: () => rotation.runOnce(rotationDeps, { urgent: true }),
  nudge: nudgeConversation,
  onEvent: (message) => rotation.recordEvent(rotationDeps, message),
};

// ----- Run contracts: the Keeper and the memory guard -----
// See keeper/keeper.ts and guard/guard.ts. Both are loops fed entirely through
// these deps, so everything they do to a chat or to the screen goes through the
// same store, PTY and push channels as the rest of this file.

function notifyUser(title: string, body: string): void {
  try {
    if (Notification.isSupported()) new Notification({ title, body }).show();
    else console.log('[agentsflow][notify]', { title, body });
  } catch (err) {
    console.warn('[agentsflow][notify] failed', { title, error: (err as Error)?.message ?? err });
  }
}

// One changed row to the renderer, on the incremental channel the poller uses.
function pushConversationPatch(saved: Conversation | null): void {
  if (saved && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('conversations:patched', [saved]);
  }
}

// The poller replaces its row array only on a SUCCESSFUL `claude agents --json`
// and keeps the last good one otherwise, so the array's identity changing is
// the only sign of a fresh listing. Stamped here so the Keeper can refuse to
// call a daemon dead on the strength of a listing that is minutes old. Until a
// first listing lands `at` is 0 — never fresh.
let liveRowsSeen: ClaudeAgentJsonRow[] | null = null;
let liveRowsAt = 0;
function liveRowsWithAge(): { rows: ClaudeAgentJsonRow[]; at: number } {
  const rows = getLastAgentRows();
  if (rows !== liveRowsSeen) {
    // The poller's initial empty array is "no listing yet", not a listing.
    if (liveRowsSeen !== null) liveRowsAt = Date.now();
    liveRowsSeen = rows;
  }
  return { rows, at: liveRowsAt };
}

// Applies the notes the /until-done and /forever skills leave (see
// keeper/skill-contracts.ts) to the conversation that owns each session. A note
// for a session this app does not know is left for a later pass — the row may
// not have its session id yet — and ages out on its own.
const SKILL_CONTRACT_POLL_MS = 10_000;
let applyingSkillContracts = false;
async function applySkillContracts(): Promise<void> {
  if (applyingSkillContracts) return;
  applyingSkillContracts = true;
  try {
    const notes = await listSkillContractNotes();
    if (notes.length === 0) return;
    const convs = store.getConversations();
    let applied = false;
    for (const { file, note } of notes) {
      const conv = convs.find((c) => !c.host && c.provider !== 'codex'
        && (c.sessionId === note.sessionId || (!!c.daemonShort && note.sessionId.startsWith(c.daemonShort))));
      if (!conv) continue;
      const prev = store.getConversation(conv.id)?.keeper;
      // A fresh declaration re-arms a chat that had reached its finish line.
      const { completedAt: _done, ...rest } = prev ?? { nudgesAt: [] };
      pushConversationPatch(store.updateConversation(conv.id, {
        contract: note.contract,
        contractSource: 'skill',
        keeper: note.contract === 'once' ? { ...rest, keptAlive: false, stalled: null } : rest,
      }));
      console.log('[agentsflow][keeper] contract set from inside the chat', { title: conv.title, contract: note.contract });
      await consumeSkillContractNote(file);
      applied = true;
    }
    if (applied) void keeper.runKeeperOnce(keeperDeps);
  } catch (err) {
    console.warn('[agentsflow][keeper] could not apply skill contracts', { error: (err as Error)?.message ?? err });
  } finally {
    applyingSkillContracts = false;
  }
}

/**
 * Resume a chat whose session is no longer running, in the background, with
 * `prompt` as its next user turn. The Keeper's relaunch, and the fallback when
 * a notification's answers cannot be typed into a live chat.
 */
async function relaunchConversation(conv: Conversation, prompt: string): Promise<{ ok: boolean; daemonShort?: string; error?: string }> {
  const live = store.getConversation(conv.id) ?? conv;
  if (!live.sessionId) return { ok: false, error: 'no session id' };
  const cwd = live.worktreePath ?? live.directoryPath;
  try {
    const r = await resumeBackground({
      sessionId: live.sessionId,
      cwd,
      prompt,
      mcpConfigPath: writeMcpConfigForConversation(live.id, cwd, chatKindOf(live)),
      appendSystemPrompt: buildBootstrapSystemPrompt(store.getDirectories(), undefined, chatKindOf(live)),
      model: live.model,
      peerDir: live.directoryPath,
    });
    if (!r.daemonShort) return { ok: false, error: r.raw.trim().slice(0, 300) || `claude exited ${r.code}` };
    pushConversationPatch(store.updateConversation(live.id, { daemonShort: r.daemonShort, state: 'starting', status: '' }));
    syncWatchers();
    void refreshNow().catch(() => undefined);
    return { ok: true, daemonShort: r.daemonShort };
  } catch (err) {
    return { ok: false, error: (err as Error)?.message ?? String(err) };
  }
}

const keeperDeps: keeper.KeeperDeps = {
  // Contracts are declared from inside a chat (/until-done, /forever), never
  // guessed: a chat nobody declared is left alone when it stops.
  inferContracts: false,
  getConversations: () => store.getConversations(),
  getConversation: (id) => store.getConversation(id) ?? null,
  updateConversation: (id, patch) => pushConversationPatch(store.updateConversation(id, patch)),
  liveRows: liveRowsWithAge,
  jobQuietAt: (conv) => jobStateMtimeMs(conv.daemonShort, conv.host),
  isWalled: (conv) => limitWatch.readLimitHit(conv) !== null,
  // Unreadable usage counts as headroom: a meter that cannot be read must not
  // silence the Keeper, and a genuinely walled chat is caught by isWalled.
  poolHasHeadroom: () => activeUsage(false).then((r) => !(r.ok && (worstMeter(r)?.percent ?? 0) >= 100)).catch(() => true),
  memLevel: () => guard.getMemLevel(),
  readKillsSince: (offset) => readKillLogSince(offset),
  nudge: nudgeConversation,
  autoApproveAll: () => store.getAutoApprove(),
  approve: (conv) => {
    const live = store.getConversation(conv.id) ?? conv;
    return pty.sendToSession({ sessionId: live.sessionId, attachId: live.daemonShort || live.sessionId.slice(0, 8), text: '', keys: '\r' });
  },
  relaunch: relaunchConversation,
  notify: notifyUser,
  onSnapshot: (s) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('keeper:updated', s);
  },
};

const guardDeps: guard.GuardDeps = {
  liveRows: () => getLastAgentRows(),
  getConversations: () => store.getConversations(),
  notify: notifyUser,
  onSnapshot: (s) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('guard:updated', s);
  },
};

const servicesDeps: services.ServicesDeps = {
  files: servicesFiles(app.getPath('userData')),
  notify: notifyUser,
  env: () => agentEnvironment(),
  onSnapshot: (s) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(SERVICES_IPC.updated, s);
  },
  guard: () => ({ level: guard.getMemLevel(), stopping: guard.getGuardSnapshot().containers.filter((c) => c.verdict === 'stopping').map((c) => c.name) }),
};

const hookGuardsDeps: hookguards.HookGuardsDeps = {
  shippedDir: resolveGuardsDir(),
  installDir: path.join(os.homedir(), '.claude', 'hooks', 'peersflow'),
  supersededDir: path.join(os.homedir(), '.claude', 'hooks', 'peersflow-superseded'),
  handmadeHooksDir: path.join(os.homedir(), '.claude', 'hooks'),
  settingsPath: path.join(os.homedir(), '.claude', 'settings.json'),
  backupDir: path.join(os.homedir(), '.claude', 'backups'),
  env: () => agentEnvironment(),
  log: (msg, detail) => console.log(`[agentsflow][hookguards] ${msg}`, detail ?? ''),
  onSnapshot: (s) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(HOOKGUARDS_IPC.updated, s);
  },
};

const RUN_CONTRACTS: readonly RunContract[] = ['once', 'until-done', 'forever'];
function isRunContract(v: unknown): v is RunContract {
  return typeof v === 'string' && (RUN_CONTRACTS as readonly string[]).includes(v);
}

ipcMain.handle('keepAwake:get', () => store.getKeepAwake());
ipcMain.handle('keepAwake:set', (_e, on: boolean) => {
  const saved = store.setKeepAwake(on === true);
  keepAwake.setKeepAwake(saved);
  console.log('[agentsflow][keep-awake]', saved ? 'on' : 'off');
  return saved;
});

ipcMain.handle('autoApprove:get', () => store.getAutoApprove());
ipcMain.handle('autoApprove:set', (_e, on: boolean) => {
  const was = store.getAutoApprove();
  const saved = store.setAutoApprove(on === true);
  console.log('[agentsflow][keeper] auto-yes', saved ? 'on' : 'off', `(was ${was ? 'on' : 'off'})`);
  if (saved) void keeper.runKeeperOnce(keeperDeps); // answer prompts already open
  return saved;
});

ipcMain.handle('convs:setContract', (_e, id: string, contract: RunContract): void => {
  if (!isRunContract(contract)) throw new Error('Unknown run contract');
  const prev = store.getConversation(id)?.keeper;
  pushConversationPatch(store.updateConversation(id, {
    contract,
    contractSource: 'chip',
    // Picking "Once" is the stop control: the Keeper lets go at once rather
    // than at its next tick.
    keeper: contract === 'once' ? { nudgesAt: [], ...prev, keptAlive: false, stalled: null } : prev,
  }));
  // Refresh the Keeper card now rather than at its next 30 s tick, so the row
  // and the sidebar never disagree about who is being kept alive.
  void keeper.runKeeperOnce(keeperDeps);
});

ipcMain.handle('keeper:snapshot', () => keeper.getKeeperSnapshot());
ipcMain.handle('guard:snapshot', () => guard.getGuardSnapshot());
ipcMain.handle('guard:setPins', (_e, patch: { mode?: GuardPins['mode']; idleMinutes?: number; keep?: { name: string; keep: boolean } }): GuardPins => guard.setPins(patch ?? {}));
ipcMain.handle(SERVICES_IPC.snapshot, () => services.getServicesSnapshot());
ipcMain.handle(SERVICES_IPC.wake, (_e, id: string) => services.wakeService(id, 'click'));
ipcMain.handle(SERVICES_IPC.sleep, (_e, id: string) => services.sleepService(id, 'click'));
ipcMain.handle(SERVICES_IPC.setPin, (_e, id: string, pinned: boolean) => services.setServicePin(id, pinned));
ipcMain.handle(SERVICES_IPC.setIdle, (_e, id: string, idleMinutes: number) => services.setServiceIdle(id, idleMinutes));
ipcMain.handle(SERVICES_IPC.setManaged, (_e, id: string, managed: boolean) => services.setServiceManaged(id, managed));
ipcMain.handle(SERVICES_IPC.setMode, (_e, mode: ServicesMode) => services.setServicesMode(mode));
ipcMain.handle(SERVICES_IPC.rediscover, () => services.rediscoverServices());
ipcMain.handle(HOOKGUARDS_IPC.snapshot, () => hookguards.getHookGuardsSnapshot());
ipcMain.handle(HOOKGUARDS_IPC.recheck, () => hookguards.recheckHookGuards());

ipcMain.handle('rotation:get', () => ({
  policy: store.getRotationPolicy(),
  status: rotation.getStatus(),
}));

ipcMain.handle('rotation:set', (_e, policy: RotationPolicy) => {
  const saved = store.setRotationPolicy(policy);
  // Turning it back on is also how a user clears a failure stop.
  if (saved.enabled) rotation.clearDisabled();
  console.log('[agentsflow][rotation] policy updated', saved);
  return { policy: saved, status: rotation.getStatus() };
});

ipcMain.handle('convs:list', () => store.getConversations());

/**
 * Start a `--bg` Claude session for an EXISTING conversation row and record the
 * ids it comes back with. Split out of spawnConversation because the row is
 * written and broadcast before the session exists: the UI shows a "starting…"
 * chat the moment it is asked for, and this fills in the ids when they land.
 */
async function dispatchClaudeInto(
  conversationId: string,
  cwd: string,
  prompt: string,
  opts: { peerAware: boolean; model?: string; delegated?: boolean; dir: TrackedDirectory; chatKind: ChatKind },
): Promise<{ sessionId: string; daemonShort: string }> {
  // Remote peer: everything below runs on that machine — the MCP config and the
  // trust record are written THERE, and the CLI is driven through RemoteHosts.
  const host = remoteHostKeyForDir(opts.dir);
  let mcpConfigPath: string | undefined;
  let appendSystemPrompt: string | undefined;
  if (host) {
    if (!remoteHosts) {
      const reason = 'Remote peers are not ready yet — try again in a moment';
      store.updateConversation(conversationId, { state: 'error', status: 'error', description: reason });
      broadcastConversations();
      throw new Error(reason);
    }
    if (opts.peerAware) {
      try {
        mcpConfigPath = await writeRemoteMcpConfig(host, conversationId, cwd, opts.chatKind);
        appendSystemPrompt = buildBootstrapSystemPrompt(store.getDirectories(), remoteSelfInfo(host, opts.dir, cwd, opts.dir.displayName), opts.chatKind);
      } catch (err) {
        mcpConfigPath = undefined;
        appendSystemPrompt = undefined;
        console.error('[agentsflow][remote] MCP bootstrap failed — spawning without peer awareness', { host, error: (err as Error)?.message ?? err });
      }
    }
    // Same reason as ensureWorkspaceTrusted below, but in the REMOTE ~/.claude.json.
    await remoteHosts.trust(host, cwd).catch((err) => {
      console.error('[agentsflow][remote][trust] could not record workspace trust', { host, cwd, error: (err as Error)?.message ?? err });
    });
    prompt = await copyAttachmentsToRemote(remoteHosts, host, conversationId, prompt);
  } else {
    if (opts.peerAware) {
      try {
        mcpConfigPath = writeMcpConfigForConversation(conversationId, cwd, opts.chatKind);
        appendSystemPrompt = buildBootstrapSystemPrompt(store.getDirectories(), undefined, opts.chatKind);
      } catch (err) {
        console.error('[agentsflow] MCP bootstrap failed — spawning without peer awareness', err);
      }
    }

    // A newly added peer has never had the CLI's trust prompt accepted, and
    // `claude --bg` refuses such a directory outright (see workspace-trust.ts).
    await ensureWorkspaceTrusted(cwd).catch((err) => {
      console.error('[agentsflow][trust] could not record workspace trust', { cwd, err });
    });
  }

  const startedBefore = Date.now();
  const claimedSessionIds = new Set(store.getConversations().map((c) => c.sessionId).filter(Boolean));
  const dispatch = await dispatchBackground({ cwd, prompt, mcpConfigPath, appendSystemPrompt, model: opts.model, host, peerDir: opts.dir.path });
  const daemonShortFromOut = dispatch.daemonShort ?? '';
  let resolved = daemonShortFromOut
    ? await resolveSessionByDaemonShort(daemonShortFromOut, 10000, host)
    : null;
  // A CLI that exited non-zero without backgrounding anything started no
  // session, so there is nothing for the cwd fallback to find.
  if (!resolved && (daemonShortFromOut || dispatch.code === 0)) {
    console.warn('[agentsflow] dispatch.daemonShort empty or unresolved — falling back to latest-session-in-cwd lookup');
    resolved = await resolveLatestSessionInCwd({
      cwd,
      startedAfterMs: startedBefore,
      excludeSessionIds: claimedSessionIds,
      maxWaitMs: 10000,
      host,
    });
  }

  const sessionId = resolved?.sessionId ?? '';
  const daemonShort = daemonShortFromOut || (sessionId ? sessionId.slice(0, 8) : '');
  console.log('[agentsflow] spawn resolved', { sessionId, daemonShort, daemonShortFromOut, delegated: Boolean(opts.delegated) });
  if (!sessionId && !daemonShortFromOut) {
    // Nothing started. Say why on the row rather than leaving it "starting…"
    // forever — the CLI's own message is the actionable part.
    const reason = dispatch.raw.split('\n').map((l) => l.trim()).find(Boolean)
      // A remote cwd cannot be checked from here; the CLI's own message covers it.
      || ((host ? true : fs.existsSync(cwd)) ? `claude exited with code ${dispatch.code ?? 'unknown'}` : `Directory does not exist: ${cwd}`);
    store.updateConversation(conversationId, { state: 'error', status: 'error', description: reason });
    broadcastConversations();
    throw new Error(reason);
  }
  store.updateConversation(conversationId, { sessionId, daemonShort });
  syncWatchers();

  const job = readJobState(daemonShort, host);
  if (job) {
    store.updateConversation(conversationId, {
      state: job.state ?? 'idle',
      description: (job.detail ?? 'starting…') || 'starting…',
    });
  }

  // Don't block the spawn on a full `claude agents --json` poll. The 5s poller
  // and the per-conversation file-watcher already reconcile this session, and
  // awaiting a refresh here both added ~1.5s of latency to every spawn AND
  // injected an extra heavy agent-list spawn into the middle of a spawn burst —
  // the main driver of the multi-second spawn latency observed under load. Fire
  // it detached so a not-yet-listed daemon is still picked up promptly, then
  // return on the optimistic + job-state we already applied above.
  void refreshNow().catch(() => undefined);
  broadcastConversations();
  return { sessionId, daemonShort };
}

/**
 * A prompt names its attachments by local absolute path, which a session on
 * another machine cannot open. Copy each one to that machine (0600, under the
 * conversation's own attachments dir) and point the prompt at the copies. A
 * file that fails to copy keeps its local path: the session then reports it
 * missing, which is clearer than a silently dropped attachment.
 */
async function copyAttachmentsToRemote(rh: RemoteHosts, host: string, conversationId: string, prompt: string): Promise<string> {
  const local = localAttachmentPaths(store.getConversation(conversationId)?.attachments);
  if (local.length === 0) return prompt;
  const remoteDir = rh.attachmentsDir(host, conversationId);
  if (!remoteDir) {
    console.warn('[agentsflow][remote] no attachments dir yet — sending local paths', { host, count: local.length });
    return prompt;
  }
  const map = new Map<string, string>();
  const used = new Set<string>();
  for (const [i, file] of local.entries()) {
    const base = path.basename(file);
    // Two attachments can share a basename (pasted-image folders differ by day).
    const name = used.has(base) ? `${i}-${base}` : base;
    used.add(name);
    const remotePath = `${remoteDir}/${name}`;
    try {
      const bytes = await fs.promises.readFile(file);
      await rh.writeFile(host, remotePath, bytes, 0o600);
      map.set(file, remotePath);
    } catch (err) {
      console.warn('[agentsflow][remote] could not copy attachment', { host, file: base, error: (err as Error)?.message ?? err });
    }
  }
  return rewriteAttachmentPaths(prompt, map);
}

async function applyAutoTitle(conversationId: string, createdTitle: string, prompt: string): Promise<void> {
  try {
    const suggested = await suggestChatTitle(prompt);
    const conv = store.getConversation(conversationId);
    // Only if nobody renamed it meanwhile — a manual title always wins.
    if (!suggested || !conv || conv.title !== createdTitle) return;
    store.updateConversation(conversationId, { title: suggested });
    broadcastConversations();
  } catch (error) {
    console.warn('[agentsflow][auto-title] failed', { error: (error as Error).message });
  }
}

/**
 * Spawns a tracked background session in `dir` and returns its ids. Shared by
 * the user-initiated `convs:spawn` IPC and the delegation bridge.
 *
 * - `peerAware` attaches the Peers Flow MCP config (so the session can list and
 *   delegate to peers) and injects the registry snapshot into its system prompt.
 *   Delegated peers run with this OFF, which is also what caps delegation at one
 *   hop — a delegated peer has no `delegate` tool.
 * - `delegatedByConversationId`, when set, nests this session under its parent
 *   in the UI and feeds the parent's "a peer is working" banner.
 * - `provider` binds this conversation to one agent for its whole life; it is
 *   never changed afterwards. Omitted means Claude, except for a delegated peer,
 *   which belongs to the chat that spawned it and follows that chat's agent.
 * - `row` / `afterConversationId` / `cwd` exist for "fork to the other provider"
 *   (see `convs:forkTo`), which needs extra fields on the row, a place in the
 *   pinned list beside its source, and the source's worktree as its directory.
 */
async function spawnConversation(opts: {
  dir: TrackedDirectory;
  provider?: 'claude' | 'codex';
  prompt: string;
  // Display title for the conversation. Defaults to the (possibly boilerplate)
  // prompt — delegations pass the human-readable goal instead.
  title?: string;
  attachments?: string[];
  pinned: boolean;
  peerAware: boolean;
  delegatedByConversationId?: string;
  // Model alias passed to `claude --model`; undefined ⇒ CLI default.
  model?: string;
  // Extra fields written onto the new row, e.g. a fork's own description and
  // the seed its first turn has to carry.
  row?: Partial<Conversation>;
  // Anchors the row in the pinned list; default is the end of the first section.
  afterConversationId?: string;
  // Where the session runs. Defaults to the tracked directory's path.
  cwd?: string;
  // 'routine' only for a routine's chat — the one kind that may notify.
  chatKind?: ChatKind;
}): Promise<{ conversationId: string; sessionId: string; daemonShort: string }> {
  const { dir, prompt } = opts;
  const conversationId = uuid();
  const title = (opts.title ?? prompt).trim().slice(0, 80);
  const parent = opts.delegatedByConversationId ? store.getConversation(opts.delegatedByConversationId) : null;
  const provider: AgentProvider = opts.provider ?? parent?.provider ?? 'claude';
  const cwd = opts.cwd || dir.path;

  const optimistic: Conversation = {
    id: conversationId,
    provider,
    model: opts.model,
    sessionId: '',
    daemonShort: '',
    sessionName: '',
    directoryId: dir.id,
    directoryPath: dir.path,
    displayName: dir.displayName,
    title,
    description: 'starting…',
    pinned: opts.pinned,
    attachments: opts.attachments ?? [],
    state: 'starting',
    status: 'starting',
    intent: prompt,
    createdAt: new Date().toISOString(),
    lastPrompt: prompt,
    delegatedByConversationId: opts.delegatedByConversationId,
    // Set once, here: which machine this conversation runs on for its whole life.
    ...(remoteHostKeyForDir(dir) ? { host: remoteHostKeyForDir(dir) } : {}),
    chatKind: opts.chatKind ?? 'chat',
    ...opts.row,
  };
  store.addConversation(optimistic, opts.afterConversationId ? { afterConversationId: opts.afterConversationId } : undefined);
  broadcastConversations();
  broadcastPinnedOrder();

  // A chat started from a typed prompt gets a 1–4 word Haiku title, once.
  // Delegations and routines pass their own title and are left alone.
  if (opts.title === undefined && !opts.delegatedByConversationId && optimistic.chatKind !== 'routine') {
    void applyAutoTitle(conversationId, title, prompt);
  }

  if (provider === 'codex') {
    // The Codex app-server runs on this machine only; a remote peer has none.
    if (dir.remote) {
      const error = new Error('Codex is not available on remote peers yet');
      store.updateConversation(conversationId, { state: 'error', status: 'error', description: error.message });
      broadcastConversations();
      throw error;
    }
    try {
      await codex.send(conversationId, prompt, opts.attachments);
      return { conversationId, sessionId: store.getConversation(conversationId)?.sessionId || '', daemonShort: '' };
    } catch (error) {
      store.updateConversation(conversationId, { state: 'error', status: 'error', description: (error as Error).message });
      broadcastConversations();
      throw error;
    }
  }

  const { sessionId, daemonShort } = await dispatchClaudeInto(conversationId, cwd, prompt, {
    peerAware: opts.peerAware,
    model: opts.model,
    delegated: Boolean(opts.delegatedByConversationId),
    dir,
    chatKind: optimistic.chatKind ?? 'chat',
  });
  return { conversationId, sessionId, daemonShort };
}

ipcMain.handle('convs:spawn', async (_e, req: SpawnRequest): Promise<{ conversationId: string; sessionId: string; daemonShort: string }> => {
  const dir = store.getDirectories().find((d) => d.id === req.directoryId);
  if (!dir) throw new Error('directory not found');
  const prompt = req.prompt.trim();
  if (!prompt) throw new Error('prompt required');
  if (req.provider && req.provider !== 'claude' && req.provider !== 'codex') throw new Error('Unknown agent provider');
  // The run contract: whatever the first skill/command named in the prompt
  // declares for itself (/until-done, /forever), so the chat is covered from
  // its first second; the skill's own note confirms it once it runs.
  let row: Partial<Conversation> | undefined;
  if (isRunContract(req.contract) && req.contract !== 'once') {
    row = { contract: req.contract, contractSource: 'chip' };
  } else {
    const declared = contractFromPrompt(prompt, dir);
    if (declared) row = { contract: declared, contractSource: 'skill' };
  }
  return spawnConversation({
    dir, prompt,
    provider: req.provider,
    attachments: req.attachments, model: req.model, pinned: true, peerAware: true,
    row,
  });
});

// How long a freshly minted fork can absorb further ⑂ clicks on its source
// before they start minting new forks again. Sized for "nothing happened, click
// it again" on a laggy UI — a burst lands inside a few seconds — not for a
// considered second branch minutes later. A fork with an unparseable createdAt
// scores NaN here and fails the comparison, which mints: the safe direction.
const FORK_DEDUPE_WINDOW_MS = 30_000;

// Branch a copy of an existing conversation's session ON THE SAME PROVIDER. The
// fork gets its own conversation entry and a pre-assigned session id; the
// transcript itself is materialized lazily on the fork's first attach, which
// runs `claude --resume <source> --fork-session --session-id <new>`. Forking is
// the escape hatch when the original can neither be attached nor resumed — e.g.
// a bg daemon stuck in a crash-respawn loop: `--fork-session` branches the
// transcript without needing the resident session at all.
//
// A function rather than only an IPC handler because `convs:forkTo` routes here
// whenever the provider asked for is the one the conversation is already on.
async function forkConversation(conversationId: string): Promise<{ conversationId: string }> {
  const src = store.getConversations().find((c) => c.id === conversationId);
  if (!src) throw new Error(`conversation ${conversationId} not found`);
  if (!src.sessionId) throw new Error('source session has no sessionId yet — nothing to fork');
  // A fork materializes from the transcript on THIS machine; v1 has no remote fork.
  if (src.host) throw new Error('Forking is not available on remote peers yet');

  if (src.provider === 'codex') {
    const fork: Conversation = { ...src, id: uuid(), sessionId: '', provider: 'codex', daemonShort: '',
      title: forkTitle(src.title), description: 'Forked copy', state: 'idle', status: 'idle',
      pinned: true, attachments: [], lastResult: '', createdAt: new Date().toISOString(),
      forkFromSessionId: src.sessionId, delegatedByConversationId: undefined, unpinnedAt: undefined,
      // Explicit, not just spread: a legacy routine row has no chatKind of its own.
      chatKind: chatKindOf(src) };
    store.addConversation(fork, { afterConversationId: src.id });
    broadcastConversations(); broadcastPinnedOrder();
    await codex.snapshot(fork.id);
    return { conversationId: fork.id };
  }

  // Forking is one click, but each fork that gets opened costs a *persistent*
  // `claude --resume` PTY which lives until it has been both detached and silent
  // past the reaper's TTL — so a user clicking ⑂ repeatedly (exactly what a
  // sluggish UI invites) multiplies heavyweight sessions with nothing to stop it.
  // On 2026-07-23 five forks of one session inside two minutes helped push the
  // machine to 453/511 ptys. A fork that has never been opened has no content of
  // its own yet, so it is indistinguishable from the one the next click would
  // create — hand the existing one back instead of minting a duplicate.
  //
  // That is a DEBOUNCE, though, and it was first written as a permanent rule:
  // one live un-opened fork per source blocked every later click on that source,
  // forever. Deliberately branching the same session twice is legitimate — two
  // parallel attempts from the same history — and the two failure modes are not
  // symmetric. Reusing too eagerly silently teleports the user into somebody
  // else's branch and leaves them no way to fork at all; reusing too rarely
  // leaves an extra idle row they can see and delete. So bias to minting, and
  // require all three signals to agree that this click is a repeat of the last:
  // recent, still seeded-idle (never attached), and no transcript on disk.
  const cutoff = Date.now() - FORK_DEDUPE_WINDOW_MS;
  const unopened = store.getConversations().find(
    (c) =>
      c.forkFromSessionId === src.sessionId &&
      c.sessionId &&
      Date.parse(c.createdAt) >= cutoff &&
      c.state === 'idle' &&
      c.status === 'idle' &&
      !transcriptExists(c.directoryPath, c.sessionId),
  );
  if (unopened) {
    console.log('[agentsflow] reusing existing un-opened fork instead of creating another', {
      from: src.id, fromSession: src.sessionId, existing: unopened.id,
    });
    return { conversationId: unopened.id };
  }

  const fork: Conversation = {
    id: uuid(),
    sessionId: uuid(),
    daemonShort: '',
    sessionName: '',
    directoryId: src.directoryId,
    directoryPath: src.directoryPath,
    displayName: src.displayName,
    title: forkTitle(src.title || src.description),
    description: 'forked copy — open the chat to continue',
    pinned: true,
    attachments: [],
    state: 'idle',
    status: 'idle',
    intent: src.intent,
    createdAt: new Date().toISOString(),
    lastPrompt: src.lastPrompt,
    forkFromSessionId: src.sessionId,
    // A fork of a routine's chat is still that routine's work, so it may notify.
    chatKind: chatKindOf(src),
  };
  // The fork lands directly below its source in the pinned list, so versions
  // of the same task stay visually grouped in their section.
  store.addConversation(fork, { afterConversationId: src.id });
  broadcastConversations();
  broadcastPinnedOrder();
  console.log('[agentsflow] forked conversation', { from: src.id, fromSession: src.sessionId, to: fork.id, toSession: fork.sessionId });
  return { conversationId: fork.id };
}

ipcMain.handle('convs:fork', (_e, conversationId: string) => forkConversation(conversationId));

// ---------------------------------------------------------------------------
// Fork to the other provider
// ---------------------------------------------------------------------------
// The only way a piece of work crosses from Claude to Codex or back. It does
// NOT move the conversation: a NEW one is started on the other agent, seeded
// with a condensed transcript of this one and kicked off immediately so it is
// live, while the source keeps running untouched. That is the whole difference
// from the app-wide provider switch this replaced, which cleared the session id
// of every pinned chat to move it — and lost eighteen of them when the sessions
// it named turned out to be the only way back in.
ipcMain.handle('convs:forkTo', async (_e, conversationId: string, provider: AgentProvider, model?: string): Promise<{ conversationId: string }> => {
  if (provider !== 'claude' && provider !== 'codex') throw new Error('Unknown agent provider');
  const src = store.getConversation(conversationId);
  if (!src) throw new Error(`conversation ${conversationId} not found`);
  if (src.host) throw new Error('Forking is not available on remote peers yet');
  const from: AgentProvider = src.provider === 'codex' ? 'codex' : 'claude';
  // Asking for the agent it is already on is an ordinary fork of the session.
  if (from === provider) return forkConversation(conversationId);
  if (!src.sessionId) {
    throw new Error('this conversation has not started yet — send it a message first, then fork it to the other agent');
  }

  // A Codex thread lives inside the app-server, which forgets it on a restart
  // or a sign-in change, so it has to be read NOW and travel inside the first
  // Claude prompt. The other direction reads a file on disk when the Codex
  // thread starts (see `handoverContext`), so it passes no history here.
  let history = '';
  if (from === 'codex') {
    try {
      history = (await codexExt.historyText?.(src.id)) ?? '';
    } catch (err) {
      console.warn('[agentsflow][fork] could not read the Codex transcript', { conversationId: src.id, error: (err as Error)?.message ?? err });
    }
    if (!history.trim()) {
      console.warn('[agentsflow][fork] forking without a transcript — the new chat is told it could not be read', { conversationId: src.id });
    }
  }

  const plan = handover.planFork({ source: src, target: provider, at: new Date().toISOString(), history });
  // The tracked directory is where the row's file tree is rooted. A source whose
  // directory has since been untracked still carries all three fields itself,
  // and a fork of it is more useful than a refusal.
  const dir = store.getDirectories().find((d) => d.id === src.directoryId)
    ?? { id: src.directoryId, path: src.directoryPath, displayName: src.displayName, addedAt: src.createdAt };

  const spawn = await spawnConversation({
    dir,
    provider,
    prompt: plan.prompt,
    title: plan.title,
    model,
    pinned: true,
    peerAware: true,
    row: plan.row,
    afterConversationId: src.id,
    cwd: plan.cwd,
    chatKind: chatKindOf(src),
  });
  console.log('[agentsflow][fork] forked to the other provider', { from: src.id, to: spawn.conversationId, provider, cwd: plan.cwd });
  return { conversationId: spawn.conversationId };
});

// ----- Routines: scheduled prompts that each run as a pinned chat -----

function broadcastRoutines(): void {
  if (mainWindow && !mainWindow.isDestroyed() && routinesStore) {
    mainWindow.webContents.send(ROUTINES_IPC.updated, routinesStore.snapshot(Date.now()));
  }
}

function startRoutines(): void {
  routinesStore = createRoutinesStore(path.join(app.getPath('userData'), 'routines.json'));
  const seeded = ensureSeedRoutines(routinesStore, store.getDirectories(), new Date().toISOString());
  if (seeded.created.length) console.log('[agentsflow][routines] seeded', seeded.created.map((r) => r.name));
  routineScheduler = createRoutineScheduler({
    store: routinesStore,
    now: Date.now,
    getDirectories: () => store.getDirectories(),
    getConversation: (id) => store.getConversation(id),
    spawn: async (routine, run) => {
      const dir = store.getDirectories().find((d) => d.id === routine.directoryId);
      if (!dir) throw new Error('peer not found — edit the routine and pick a directory');
      const r = await spawnConversation({
        dir,
        prompt: routine.prompt,
        title: `${routine.name} · ${formatSlot(run.slotAt)}`,
        pinned: true,
        peerAware: true,
        model: routine.model || undefined,
        provider: routine.provider,
        chatKind: 'routine',
      });
      return { conversationId: r.conversationId };
    },
    settleQuietRun: settleQuietRoutineRun,
    restartNeverStarted,
    onChange: broadcastRoutines,
    // A run that failed or was missed raises one warning in the bell (never a
    // second one for the same run, even when the scheduler writes it again).
    onRunEnded: (run, routine) => {
      if (!notificationsStore) return;
      if (notificationsStore.findOpen((n) => !!n.source.auto && n.source.runId === run.id)) return;
      const peer = store.getDirectories().find((d) => d.id === routine?.directoryId)?.displayName ?? null;
      notificationsStore.add(buildRunWarning(run, routine, peer, uuid(), new Date().toISOString(), formatSlot));
      broadcastNotifications();
    },
    // The run's chat never heard from its peersflow MCP server: one warning in
    // the bell per run, so the owner knows it ran without delegate / notify.
    onMcpMissing: (run, routine, conv) => {
      console.log('[agentsflow][routines] peersflow MCP never connected', { runId: run.id, conversationId: conv.id });
      if (!notificationsStore) return;
      if (notificationsStore.findOpen((n) => n.source.runId === run.id && n.title.endsWith('Peers Flow tools never connected'))) return;
      const peer = store.getDirectories().find((d) => d.id === routine?.directoryId)?.displayName ?? null;
      notificationsStore.add(buildMcpMissingWarning(run, routine, peer, uuid(), new Date().toISOString(), formatSlot));
      broadcastNotifications();
    },
    log: (m, d) => console.log(`[agentsflow][routines] ${m}`, d ?? {}),
  });
  routineScheduler.start();
}

/**
 * The same fallback waitForDelegationCompletion uses: a `--bg` daemon can answer
 * and never write a terminal state. The scheduler calls this only after the run
 * has looked quiet for 3 ticks; we confirm with the job state, take the answer
 * from the transcript, and settle the chat row the way the delegate path does.
 */
async function settleQuietRoutineRun(conv: Conversation, run: RoutineRun): Promise<{ summary: string } | null> {
  if (conv.provider === 'codex' || !conv.sessionId) return null;
  const job = readJobState(conv.daemonShort, conv.host);
  if (!delegationLooksFinished(conv, job)) return null;
  let harvested: { text: string; at: string } | null = null;
  try {
    const jsonl = await readDelegateTranscript(conv);
    harvested = jsonl ? lastAssistantText(jsonl) : null;
  } catch (err) {
    console.warn('[agentsflow][routines] quiet-run fallback could not read the transcript', { runId: run.id, conversationId: conv.id, host: conv.host, error: (err as Error)?.message ?? err });
  }
  if (!harvested) return null;
  const result = (job?.output?.result || '').trim() || harvested.text;
  const firstLine = result.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? 'done';
  console.log('[agentsflow][routines] settled from the transcript — daemon never wrote a terminal state', { runId: run.id, conversationId: conv.id, host: conv.host, chars: result.length });
  store.updateConversation(conv.id, { state: 'done', description: firstLine.slice(0, 200) });
  broadcastConversations();
  return { summary: firstLine };
}

function requireRoutinesStore(): RoutinesStore {
  if (!routinesStore) throw new Error('routines are still starting — try again in a moment');
  return routinesStore;
}

ipcMain.handle(ROUTINES_IPC.list, (): RoutinesSnapshot =>
  routinesStore ? routinesStore.snapshot(Date.now()) : { routines: [], runs: [], now: new Date().toISOString() });

ipcMain.handle(ROUTINES_IPC.create, (_e, input: RoutineInput): Routine => {
  const r = createRoutine(requireRoutinesStore(), input, store.getDirectories(), new Date().toISOString(), uuid());
  broadcastRoutines();
  return r;
});

ipcMain.handle(ROUTINES_IPC.update, (_e, id: string, patch: RoutinePatch): Routine => {
  const r = patchRoutine(requireRoutinesStore(), id, patch, store.getDirectories(), Date.now());
  broadcastRoutines();
  return r;
});

ipcMain.handle(ROUTINES_IPC.remove, (_e, id: string): void => {
  requireRoutinesStore().removeRoutine(id);
  broadcastRoutines();
});

ipcMain.handle(ROUTINES_IPC.runNow, (_e, id: string): Promise<RoutineRun> => {
  if (!routineScheduler) throw new Error('routines are still starting — try again in a moment');
  return routineScheduler.runNow(id);
});

ipcMain.handle(ROUTINES_IPC.markRunDone, (_e, runId: string): RoutineRun => {
  const store = requireRoutinesStore();
  const run = store.getRun(runId);
  if (!run) throw new Error('run not found');
  const done = store.upsertRun(markRunDone(run, new Date().toISOString()));
  console.log('[agentsflow][routines] run marked done', { routineId: run.routineId, runId, was: run.status, error: run.error });
  broadcastRoutines();
  // The run is settled by hand, so its automatic warning has nothing left to say.
  if (notificationsStore) {
    const now = new Date().toISOString();
    const stale = notificationsStore.list().filter((n) => n.source.auto && n.source.runId === runId);
    for (const n of stale) notificationsStore.update(n.id, { dismissedAt: now });
    if (stale.length) broadcastNotifications();
  }
  return done;
});

// The `*_routine` MCP tools: the same store, rules and scheduler as the tab above.
// The `mobile_status` / `mobile_configure` tools. Never returns the speech key.
async function handleMobile(req: MobileRequest): Promise<Record<string, unknown>> {
  const g = mobileGateway;
  if (!g) return { status: 'failure', error: 'the phone gateway is not running (PEERSFLOW_MOBILE=0, or still starting)' };
  const view = () => {
    const s = g.status();
    return {
      running: s.running, port: s.port, devMode: s.devMode, paused: s.paused, connectedSockets: s.connectedSockets,
      publicUrl: s.settings.publicUrl ?? '', ownerLogin: s.settings.ownerLogin, speechKeySet: s.settings.sttKeySet,
      tailnet: s.tailnet.available ? { dnsName: s.tailnet.dnsName, serveOn: s.tailnet.serveOn } : { available: false },
      phones: s.devices.map((d) => ({ id: d.id, name: d.name, scopes: d.scopes, lastSeenAt: d.lastSeenAt, connected: d.connected })),
      pairing: s.pairing ? { code: s.pairing.code, url: s.pairing.url, expiresAt: s.pairing.expiresAt, qr: s.pairing.qr } : null,
    };
  };
  if (req.op === 'status') return { status: 'success', ...view() };
  if (req.op !== 'configure') return { status: 'failure', error: `unknown op ${req.op}` };
  const a = req.args ?? {};
  const patch: { publicUrl?: string; ownerLogin?: string } = {};
  if (typeof a.publicUrl === 'string') {
    if (a.publicUrl.trim() && !/^https:\/\//i.test(a.publicUrl.trim())) return { status: 'failure', error: 'publicUrl must start with https://' };
    patch.publicUrl = a.publicUrl.trim();
  }
  if (typeof a.ownerLogin === 'string') patch.ownerLogin = a.ownerLogin.trim();
  if (typeof a.speechKeyFile === 'string' && a.speechKeyFile.trim()) {
    let raw = '';
    try { raw = fs.readFileSync(a.speechKeyFile.trim(), 'utf8'); } catch { return { status: 'failure', error: 'cannot read speechKeyFile' }; }
    const key = parseDotenv(raw)['OPENAI_API_KEY'];
    if (!key) return { status: 'failure', error: 'no OPENAI_API_KEY in that file' };
    (patch as { sttKey?: string }).sttKey = key;   // never logged, never returned
  }
  if (Object.keys(patch).length) g.updateSettings(patch);
  if (typeof a.paused === 'boolean') g.setPaused(a.paused);
  if (a.pair === true) g.startPairing();
  console.log('[agentsflow][mobile] configured from chat', { conversationId: req.rootConversationId, keys: Object.keys(a) });
  return { status: 'success', ...view() };
}

async function handleRoutines(req: RoutinesRequest): Promise<Record<string, unknown>> {
  const scheduler = routineScheduler;
  if (!routinesStore || !scheduler) return { status: 'failure', error: 'routines are still starting — try again in a moment' };
  const envelope = await handleRoutinesOp(req.op, req.args, {
    store: routinesStore,
    getDirectories: () => store.getDirectories(),
    callerDirectoryId: () => store.getConversation(req.rootConversationId)?.directoryId ?? null,
    runNow: (id) => scheduler.runNow(id),
    now: Date.now,
    newId: uuid,
    onChange: broadcastRoutines,
  });
  console.log('[agentsflow][routines] mcp', { op: req.op, status: envelope.status, conversationId: req.rootConversationId, error: envelope.error });
  return envelope;
}

// ----- Notifications: the bell + drawer (shared/notifications.ts) -----
// Raised by an agent through the `notify` MCP tool, or by the app itself when
// a routine run fails or is missed. The rules live in notifications-mcp.ts;
// this section only loads, saves, pushes and delivers.

function broadcastNotifications(): void {
  emitNotificationsChanged();
  if (mainWindow && !mainWindow.isDestroyed() && notificationsStore) {
    mainWindow.webContents.send(NOTIFICATIONS_IPC.updated, notificationsStore.snapshot(Date.now()));
  }
}

function startNotifications(): void {
  notificationsStore = createNotificationsStore(path.join(app.getPath('userData'), 'notifications.json'));
  console.log('[agentsflow][notifications] loaded', { open: notificationsStore.list().length });
}

function requireNotificationsStore(): NotificationsStore {
  if (!notificationsStore) throw new Error('notifications are still starting — try again in a moment');
  return notificationsStore;
}

function requireNotification(id: string): UserNotification {
  const n = requireNotificationsStore().get(id);
  if (!n) throw new Error('notification not found');
  return n;
}

/** Store a changed record, push the new list, hand the record back to the caller. */
function saveNotification(n: UserNotification): UserNotification {
  const saved = requireNotificationsStore().update(n.id, n);
  if (!saved) throw new Error('notification not found');
  broadcastNotifications();
  return saved;
}

/**
 * The macOS banner for an "action" notice raised while the user is elsewhere.
 * Clicking it brings the window forward and opens the drawer on that notice.
 */
const liveBanners = new Set<Notification>();

function showActionBanner(n: UserNotification): void {
  try {
    if (!Notification.isSupported()) {
      console.log('[agentsflow][notifications] banner unsupported', { id: n.id, title: n.title });
      return;
    }
    const banner = new Notification({ title: n.title, body: n.body ?? 'Open Peers Flow to see what is needed.' });
    // Hold the banner until it is clicked or closed: a garbage-collected
    // Notification silently drops its click handler on macOS.
    liveBanners.add(banner);
    banner.on('close', () => { liveBanners.delete(banner); });
    banner.on('click', () => {
      liveBanners.delete(banner);
      const win = mainWindow;
      if (!win || win.isDestroyed()) return;
      try {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      } catch { /* best-effort focus */ }
      win.webContents.send(NOTIFICATIONS_IPC.open, { id: n.id });
    });
    banner.show();
  } catch (err) {
    console.warn('[agentsflow][notifications] banner failed', { id: n.id, error: (err as Error)?.message ?? err });
  }
}

// The `notify` MCP tool: the raw arguments are validated by
// buildNotificationFromArgs; the source is the routine run's chat that asked.
async function handleNotify(req: NotifyRequest): Promise<Record<string, unknown>> {
  if (!notificationsStore) return { status: 'failure', error: 'notifications are still starting — try again in a moment' };
  const conv = req.rootConversationId ? store.getConversation(req.rootConversationId) : undefined;
  // The MCP server of a casual chat never offers notify, but a daemon started
  // before that rule (or an unknown conversation) still can call it: refuse here
  // too, so only a routine's chat ever reaches the bell.
  const kind: ChatKind = conv ? chatKindOf(conv) : 'chat';
  if (!mayNotify(kind)) {
    console.log('[agentsflow][notifications] refused — not a routine chat', { conversationId: req.rootConversationId });
    return { status: 'failure', error: NOTIFY_REFUSED };
  }
  const dir = conv ? store.getDirectories().find((d) => d.id === conv.directoryId) : undefined;
  // listRuns is oldest first, so the last match is the newest run of this chat.
  const run = conv ? routinesStore?.listRuns().filter((r) => r.conversationId === conv.id).pop() : undefined;
  const routine = run ? routinesStore?.getRoutine(run.routineId) ?? null : null;
  const source: NotificationSource = { kind: 'routine' };
  if (req.rootConversationId) source.conversationId = req.rootConversationId;
  if (conv?.title) source.conversationTitle = conv.title;
  if (dir) { source.directoryId = dir.id; source.peerName = dir.displayName; }
  if (run) { source.routineId = run.routineId; source.runId = run.id; }
  if (routine?.name) source.routineName = routine.name;
  // `~/` is this Mac's home; a relative path is relative to the peer that asked.
  // A remote peer's paths are left as given: they are paths on that host.
  const resolvePath = (p: string): string =>
    p.startsWith('~/') ? path.join(os.homedir(), p.slice(2))
      : path.isAbsolute(p) ? path.normalize(p)
        : dir && !dir.remote ? path.join(dir.path, p)
          : p;
  let n: UserNotification;
  try {
    n = buildNotificationFromArgs(req.args, { id: uuid(), now: new Date().toISOString(), source, resolvePath });
  } catch (err) {
    console.log('[agentsflow][notifications] mcp rejected', { conversationId: req.rootConversationId, error: (err as Error)?.message ?? err });
    return { status: 'failure', error: (err as Error)?.message ?? String(err) };
  }
  notificationsStore.add(n);
  broadcastNotifications();
  if (shouldShowSystemNotification(n, !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused())) showActionBanner(n);
  console.log('[agentsflow][notifications] mcp', { id: n.id, level: n.level, conversationId: req.rootConversationId });
  return describeForTool(n);
}

ipcMain.handle(NOTIFICATIONS_IPC.list, (): NotificationsSnapshot =>
  notificationsStore ? notificationsStore.snapshot(Date.now()) : { notifications: [], now: new Date().toISOString() });

ipcMain.handle(NOTIFICATIONS_IPC.markRead, (_e, id: string): UserNotification =>
  saveNotification(markRead(requireNotification(id), new Date().toISOString())));

ipcMain.handle(NOTIFICATIONS_IPC.dismiss, (_e, id: string): UserNotification => {
  const n = saveNotification(dismissNotification(requireNotification(id), new Date().toISOString()));
  console.log('[agentsflow][notifications] dismissed', { id, level: n.level });
  return n;
});

// Open goes through the same path as the `open_file` tool: PDFs to the system
// viewer, everything else into the peer's file view.
ipcMain.handle(NOTIFICATIONS_IPC.openFile, async (_e, id: string, filePath: string): Promise<{ status: 'success' | 'failure'; error?: string }> => {
  const n = requireNotification(id);
  const r = await handleOpenFile({ type: 'open_file', id: `n-${id}`, rootConversationId: n.source.conversationId ?? '', directory: n.source.directoryId ?? '', file: filePath, line: null });
  return r.status === 'success' ? { status: 'success' } : { status: 'failure', error: typeof r.error === 'string' ? r.error : 'could not open the file' };
});

// ----- Delegation bridge: the MCP server asks main to spawn a tracked peer ----

// Conversation states that mean the agent has finished its run. Used both to
// resolve a delegated peer's result and to decide attach-vs-resume below.
const FINISHED_STATES = new Set(['done', 'completed', 'failed', 'error']);

/**
 * Polls a delegated conversation until the poller drives it to a terminal state,
 * then harvests the peer's final result from its job state. The `delegate` MCP
 * tool blocks on this so the root agent gets a result it can rely on — while the
 * user can attach and watch the very same session live.
 */
type DelegationOutcome = { status: 'success' | 'failure' | 'running'; result: string; sessionId: string; error?: string };

async function waitForDelegationCompletion(
  conversationId: string,
  timeoutMs: number,
  // Nobody is blocked on the answer (the late-result watcher): check every 15 s
  // and ride the app's own poller instead of forcing a `claude agents` each time.
  passive = false,
): Promise<DelegationOutcome> {
  const start = Date.now();
  const minRunMs = 2500; // don't declare "done" on a momentary startup blip
  let lastResult = '';
  let lastSessionId = '';
  // Consecutive polls on which the child looked finished without saying so
  // (see the transcript fallback below).
  let quietPolls = 0;
  while (Date.now() - start < timeoutMs) {
    // Quick answers are caught fast; a long run (waits now go up to 6 h) is
    // polled at the app's own 5 s cadence instead of 1.2 s for hours.
    await new Promise((r) => setTimeout(r, passive ? 15_000 : Date.now() - start > 60_000 ? 5000 : 1200));
    if (!passive && store.getConversation(conversationId)?.provider !== 'codex') {
      try { await refreshNow(); } catch { /* retry on transient CLI failure */ }
    }
    const conv = store.getConversations().find((c) => c.id === conversationId);
    if (!conv) return { status: 'failure', result: lastResult, sessionId: lastSessionId, error: 'delegated conversation was removed' };
    if (conv.sessionId) lastSessionId = conv.sessionId;
    const job = conv.provider === 'codex' ? null : readJobState(conv.daemonShort, conv.host);
    const r = (conv.provider === 'codex' ? conv.lastResult || '' : job?.output?.result || '').trim();
    if (r) lastResult = r;
    const st = (conv.state || '').toLowerCase();
    if (Date.now() - start > minRunMs && FINISHED_STATES.has(st)) {
      const failed = st === 'failed' || st === 'error';
      const result = lastResult || (conv.description || '').trim();
      return {
        status: failed ? 'failure' : 'success',
        result,
        sessionId: lastSessionId,
        error: failed ? (result || 'peer reported an error') : undefined,
      };
    }

    // Fallback. A `--bg` daemon can answer its brief and then never write a
    // terminal state: state.json stays `working` with tempo `idle`, nothing in
    // flight and no output, and `claude agents` agrees — seen live on
    // 2026-10-09 with a 6 s answer that the caller waited 300 s for. When the
    // child has looked quiet on 3 consecutive polls (≥ 3.6 s), take its answer
    // from the transcript instead. The transcript belongs to this freshly
    // spawned session, so any assistant text in it came after the delegate
    // prompt — no clock comparison needed (a remote host's clock may differ).
    if (conv.provider !== 'codex' && conv.sessionId && Date.now() - start > minRunMs && delegationLooksFinished(conv, job)) {
      quietPolls += 1;
      if (quietPolls >= 3) {
        quietPolls = 0; // a miss retries after another quiet stretch, not every poll
        let harvested: { text: string; at: string } | null = null;
        try {
          const jsonl = await readDelegateTranscript(conv);
          harvested = jsonl ? lastAssistantText(jsonl) : null;
        } catch (err) {
          console.warn('[agentsflow][delegate] transcript fallback could not read the transcript', { conversationId, host: conv.host, error: (err as Error)?.message ?? err });
        }
        if (harvested) {
          const result = lastResult || harvested.text;
          const firstLine = result.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? 'done';
          console.log('[agentsflow][delegate] settled from the transcript — daemon never wrote a terminal state', { conversationId, host: conv.host, chars: result.length });
          // Stop the row pulsing; the poller has nothing terminal to apply.
          store.updateConversation(conversationId, { state: 'done', description: firstLine.slice(0, 200) });
          broadcastConversations();
          return { status: 'success', result, sessionId: lastSessionId };
        }
      }
    } else {
      quietPolls = 0;
    }
  }
  // The wait ran out and nothing said the peer stopped: its row is still live
  // in the app. That is not a failure — reporting one made a caller retry and
  // start a second agent in the same directory (2026-12-09). The caller is told
  // it is still running and collects the result through `delegation_status`.
  return { status: 'running', result: lastResult, sessionId: lastSessionId };
}

// ----- Delegation results that outlive the caller's wait ----------------------

/** delegations/<conversationId>.json: the final envelope of a delegated chat. */
function delegationResultPath(conversationId: string): string | null {
  return /^[A-Za-z0-9_-]{1,80}$/.test(conversationId) ? path.join(delegationsDir(), `${conversationId}.json`) : null;
}

function persistDelegationEnvelope(envelope: Record<string, unknown>): void {
  const file = delegationResultPath(String(envelope.conversationId || ''));
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(envelope, null, 2), 'utf8');
  } catch (err) {
    console.warn('[agentsflow][delegate] could not persist the final envelope', { conversationId: envelope.conversationId, error: (err as Error)?.message ?? err });
  }
}

function readDelegationEnvelope(conversationId: string): Record<string, unknown> | null {
  const file = delegationResultPath(conversationId);
  if (!file) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>; } catch { return null; }
}

/** The envelope `delegate` returns, from the delegated chat's row and how its run ended. */
function delegationEnvelope(conv: Conversation, outcome: DelegationOutcome, goal?: string): Record<string, unknown> {
  const running = outcome.status === 'running';
  return {
    status: outcome.status,
    directory: conv.displayName,
    directoryPath: conv.directoryPath,
    goal: goal ?? conv.title,
    summary: running ? '(still running)' : (outcome.result || '').split(/\r?\n/).slice(0, 8).join('\n') || '(no textual result)',
    deliverable: running ? null : outcome.result,
    conversationId: conv.id,
    sessionId: outcome.sessionId || conv.sessionId,
    durationMs: Math.max(0, Date.now() - (Date.parse(conv.createdAt) || Date.now())),
    error: outcome.error ?? null,
    ...(running ? { note: delegationRunningNote(conv.id) } : {}),
  };
}

// Delegations whose caller stopped waiting while the peer kept working. Each is
// watched until it settles (a day at most), then its final envelope is persisted.
const lateDelegations = new Map<string, Promise<void>>();
const LATE_DELEGATION_WATCH_MS = 24 * 60 * 60 * 1000;

function watchLateDelegation(conversationId: string, goal?: string): void {
  if (lateDelegations.has(conversationId)) return;
  const watch = waitForDelegationCompletion(conversationId, LATE_DELEGATION_WATCH_MS, true)
    .then((outcome) => {
      const conv = store.getConversation(conversationId);
      if (!conv || outcome.status === 'running') return;
      persistDelegationEnvelope(delegationEnvelope(conv, outcome, goal));
      console.log('[agentsflow][delegate] late result persisted', { conversationId, status: outcome.status });
    })
    .catch((err) => { console.warn('[agentsflow][delegate] late watch failed', { conversationId, error: (err as Error)?.message ?? err }); })
    .finally(() => { lateDelegations.delete(conversationId); });
  lateDelegations.set(conversationId, watch);
}

/**
 * `delegation_status`: is a delegated chat still running, and if it finished,
 * its final envelope. Works for a delegation this process is not watching (the
 * app was restarted since, or it predates this build): a short probe settles a
 * chat that already finished, anything else is reported as running and watched.
 */
async function handleDelegationStatus(req: DelegationStatusRequest): Promise<Record<string, unknown>> {
  const conversationId = (req.conversationId || '').trim();
  if (!conversationId) return { status: 'failure', error: '`conversationId` is required (the one the `delegate` result carried).' };
  const saved = readDelegationEnvelope(conversationId);
  if (saved) return { status: 'finished', conversationId, sessionId: saved.sessionId ?? null, envelope: saved };
  const conv = store.getConversation(conversationId);
  if (!conv) return { status: 'failure', conversationId, error: 'Unknown delegation: no such conversation in Peers Flow, and no saved result for it.' };
  if (!conv.delegatedByConversationId) return { status: 'failure', conversationId, error: 'That conversation is not a delegation.' };
  if (!lateDelegations.has(conversationId)) {
    const outcome = await waitForDelegationCompletion(conversationId, 12_000);
    const now = store.getConversation(conversationId) ?? conv;
    if (outcome.status !== 'running') {
      const envelope = delegationEnvelope(now, outcome);
      persistDelegationEnvelope(envelope);
      return { status: 'finished', conversationId, sessionId: envelope.sessionId, envelope };
    }
    watchLateDelegation(conversationId);
  }
  const live = store.getConversation(conversationId) ?? conv;
  return {
    status: 'running',
    conversationId,
    sessionId: live.sessionId || null,
    directory: live.displayName,
    goal: live.title,
    state: live.state,
    startedAt: live.createdAt,
    note: 'Still running. Ask again later; do not delegate the same goal again.',
  };
}

/**
 * The child's transcript, for the delegation fallback. Local: wherever the
 * session actually wrote it (findTranscript follows worktree moves). Remote:
 * the direct path on that machine only — a miss gives up rather than scanning
 * the remote projects dir.
 */
async function readDelegateTranscript(conv: Conversation): Promise<string | null> {
  if (conv.host) {
    const home = remoteHosts?.home(conv.host);
    if (!remoteHosts || !home) return null;
    const file = `${home}/.claude/projects/${mungeCwd(conv.directoryPath)}/${conv.sessionId}.jsonl`;
    const read = await remoteHosts.readFile(conv.host, file, 4 * 1024 * 1024);
    return read.content.toString('utf8');
  }
  const file = findTranscript(projectsRoot(), conv.directoryPath, conv.sessionId);
  return file ? fs.promises.readFile(file, 'utf8') : null;
}

async function handleDelegate(req: DelegateRequest, progress?: (frame: Record<string, unknown>) => void): Promise<Record<string, unknown>> {
  const dirs = store.getDirectories();
  const token = (req.directory || '').trim();
  const lower = token.toLowerCase();
  const dir =
    dirs.find((d) => d.id === token) ||
    dirs.find((d) => d.path === token) ||
    dirs.find((d) => d.displayName.toLowerCase() === lower) ||
    dirs.find((d) => path.basename(d.path).toLowerCase() === lower) ||
    null;
  if (!dir) {
    return { status: 'failure', error: `Unknown peer "${token}". Call list_peers to see valid peers.`, known: dirs.map((d) => d.displayName) };
  }
  // A remote path cannot be stat-ed from here: trust the last peerinfo, and
  // assume it exists until the host has reported otherwise.
  const exists = dir.remote ? (dir.remoteCache?.exists ?? true) : fs.existsSync(dir.path);
  if (!exists) {
    return { status: 'failure', directory: dir.displayName, error: `Path does not exist: ${dir.path}` };
  }

  const parent = store.getConversation(req.rootConversationId);
  if (!parent || parent.delegatedByConversationId) return { status: 'failure', error: 'Delegation requires a root conversation and is limited to one hop.' };
  if (req.provider && req.provider !== 'claude' && req.provider !== 'codex') return { status: 'failure', error: 'Unknown agent provider' };
  const prompt = buildDelegatePrompt(req.goal, req.deliverable || '');
  const spawn = await spawnConversation({
    dir,
    // Omitted means "the agent the calling chat runs on" — resolved from the
    // parent inside spawnConversation, which is where that rule lives.
    provider: req.provider,
    prompt,
    // The goal is the human-readable summary — use it as the row title instead
    // of the delegate-prompt boilerplate.
    title: req.goal,
    pinned: false,
    peerAware: false,
    delegatedByConversationId: req.rootConversationId || undefined,
  });

  // Tell the caller which chat this is before the (possibly hours-long) wait:
  // if its connection drops mid-wait it can still ask `delegation_status`.
  progress?.({ conversationId: spawn.conversationId, sessionId: spawn.sessionId, directory: dir.displayName });

  const outcome = await waitForDelegationCompletion(spawn.conversationId, clampDelegateTimeout(req.timeoutMs));
  const conv = store.getConversation(spawn.conversationId);
  // Removed mid-run (the wait already answered 'failure'): nothing to key a result on.
  if (!conv) {
    return { status: outcome.status, directory: dir.displayName, directoryPath: dir.path, goal: req.goal, summary: '(no textual result)', deliverable: outcome.result, conversationId: spawn.conversationId, sessionId: outcome.sessionId || spawn.sessionId, error: outcome.error ?? null };
  }
  const envelope = delegationEnvelope(conv, { ...outcome, sessionId: outcome.sessionId || spawn.sessionId }, req.goal);
  if (outcome.status === 'running') watchLateDelegation(spawn.conversationId, req.goal);
  else persistDelegationEnvelope(envelope);
  return envelope;
}

/**
 * Resolve a peer + file from an `open_file` request, then tell the renderer to
 * navigate to that peer's file view and display the file. Returns a small
 * envelope the calling agent can report back from.
 */
async function handleOpenFile(req: OpenFileRequest): Promise<Record<string, unknown>> {
  const dirs = store.getDirectories();
  const token = (req.directory || '').trim();
  const lower = token.toLowerCase();
  let dir =
    dirs.find((d) => d.id === token) ||
    dirs.find((d) => d.path === token) ||
    dirs.find((d) => d.displayName.toLowerCase() === lower) ||
    dirs.find((d) => path.basename(d.path).toLowerCase() === lower) ||
    null;
  // No (or unknown) directory token → fall back to the directory of the
  // conversation that asked, so "open this file" just works without naming a peer.
  if (!dir && req.rootConversationId) {
    const conv = store.getConversations().find((c) => c.id === req.rootConversationId);
    if (conv) dir = dirs.find((d) => d.id === conv.directoryId) ?? null;
  }
  if (!dir) {
    return { status: 'failure', error: `Unknown peer "${token}". Call list_peers to see valid peers.`, known: dirs.map((d) => d.displayName) };
  }
  const rawFile = (req.file || '').trim();
  if (!rawFile) {
    return { status: 'failure', directory: dir.displayName, error: '`file` is required.' };
  }
  // A remote peer's paths are paths on that host: resolve them with POSIX rules
  // and stat them through its agent instead of the laptop's disk.
  const remoteHost = dir.remote ? (remoteHosts?.hostKeyForDir(dir) ?? hostKeyOf(dir.remote)) : null;
  const P = remoteHost ? path.posix : path;
  const abs = P.isAbsolute(rawFile) ? P.normalize(rawFile) : P.join(dir.path, rawFile);
  const inside = abs === dir.path || abs.startsWith(dir.path + P.sep);
  // A relative path must stay inside the peer's directory — no `../` escapes.
  // On a remote peer an absolute path must too: the editor reads files through
  // files:readText, which only routes paths inside a remote peer to its host.
  if (!inside && (!P.isAbsolute(rawFile) || remoteHost)) {
    return { status: 'failure', directory: dir.displayName, error: `Refusing to open a path outside the peer: ${rawFile}` };
  }
  let isFile: boolean;
  if (remoteHost) {
    let st;
    try {
      st = await remoteFs.statPath(remoteHost, abs);
    } catch (err) {
      return { status: 'failure', directory: dir.displayName, error: `Could not reach ${remoteHost}: ${(err as Error)?.message ?? String(err)}` };
    }
    if (!st.exists) return { status: 'failure', directory: dir.displayName, error: `File not found: ${abs}` };
    isFile = st.isFile;
  } else {
    try {
      isFile = fs.statSync(abs).isFile();
    } catch {
      return { status: 'failure', directory: dir.displayName, error: `File not found: ${abs}` };
    }
  }
  if (!isFile) {
    return { status: 'failure', directory: dir.displayName, error: `Not a file: ${abs}` };
  }

  // PDFs render better in a native viewer, so prefer handing them to the OS
  // default application. shell.openPath returns '' on success and an error
  // string when there's no associated app (or it failed to launch) — in that
  // case we fall through to our own in-app PDF preview. A remote PDF is not on
  // this disk, so it always goes in-app (files:readBinary is routed).
  if (!remoteHost && path.extname(abs).toLowerCase() === '.pdf') {
    const openErr = await shell.openPath(abs);
    if (!openErr) {
      return {
        status: 'success',
        directory: dir.displayName,
        directoryPath: dir.path,
        filePath: abs,
        openedWith: 'external',
        summary: `Opened ${path.basename(abs)} in the system's default PDF application.`,
      };
    }
    console.warn('[agentsflow] shell.openPath failed; falling back to in-app editor', abs, openErr);
  }

  const line = typeof req.line === 'number' && req.line > 0 ? Math.floor(req.line) : undefined;
  if (!mainWindow || mainWindow.isDestroyed()) {
    return { status: 'failure', directory: dir.displayName, error: 'Peers Flow window is not available.' };
  }
  // If the request came from a conversation rooted in the same directory as the
  // file, open it inside that conversation's session view (so the user keeps the
  // Chat/File toggle and can flip back to the chat). Otherwise the renderer falls
  // back to the standalone directory Preview.
  const conv = req.rootConversationId
    ? store.getConversations().find((c) => c.id === req.rootConversationId)
    : undefined;
  const conversationId = conv && conv.directoryId === dir.id ? conv.id : undefined;
  mainWindow.webContents.send('navigate:openFile', { directoryId: dir.id, conversationId, filePath: abs, line });
  try {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  } catch { /* best-effort focus */ }

  return {
    status: 'success',
    directory: dir.displayName,
    directoryPath: dir.path,
    filePath: abs,
    line: line ?? null,
    openedWith: 'inApp',
    summary: conversationId
      ? `Opened ${path.basename(abs)} in the file pane of this Peers Flow chat — the user can toggle back to Chat anytime.`
      : `Opened ${path.basename(abs)} in Peers Flow (file view of "${dir.displayName}").`,
  };
}

/**
 * `list_peers` for a session that cannot read the store file — a remote one.
 * Same registry, same rendering as the local MCP server builds for itself.
 */
async function handleListPeers(_req: ListPeersRequest): Promise<Record<string, unknown>> {
  return { status: 'success', markdown: renderRegistryMarkdown(buildRegistry(store.getDirectories())) };
}

/** `whoami`: which machine, peer, conversation and session the caller is. */
async function handleWhoami(req: WhoamiRequest): Promise<Record<string, unknown>> {
  const conv = store.getConversation(req.rootConversationId);
  if (!conv) return { status: 'failure', error: 'unknown conversation' };
  const dir = store.getDirectories().find((d) => d.id === conv.directoryId);
  return whoamiEnvelope(conv, dir, os.hostname());
}

/** `hello`: the chat's MCP server just started — stamp the chat as having its Peers Flow tools. */
async function handleHello(req: HelloRequest): Promise<Record<string, unknown>> {
  if (store.getConversation(req.rootConversationId)) {
    store.updateConversation(req.rootConversationId, { mcpReadyAt: new Date().toISOString() });
    broadcastConversations();
  }
  return { status: 'success' };
}

ipcMain.handle('convs:updateTitle', (_e, id: string, title: string) => {
  store.updateConversation(id, { title });
  broadcastConversations();
});

ipcMain.handle('convs:setPinned', (_e, id: string, pinned: boolean) => {
  store.updateConversation(id, { pinned });
  broadcastConversations();
  broadcastPinnedOrder();
});

ipcMain.handle('convs:stop', async (_e, id: string) => {
  const conv = store.getConversations().find((c) => c.id === id);
  if (!conv) return;
  if (conv.provider === 'codex') await codex.stop(conv.id);
  // A chat that has not started yet has no daemon — stopping the empty id
  // would address whatever the CLI makes of an empty string.
  else if (conv.daemonShort) await cliStop(conv.daemonShort, conv.host);
});

ipcMain.handle('convs:remove', async (_e, id: string) => {
  const conv = store.getConversations().find((c) => c.id === id);
  if (!conv) return;
  if (conv.provider === 'codex') await codex.forget(conv.id);
  else if (conv.daemonShort) {
    await cliStop(conv.daemonShort, conv.host).catch(() => undefined);
    await cliRemove(conv.daemonShort, conv.host).catch(() => undefined);
  }
  unwatchConversation(id);
  deleteAttachmentFiles(conv.attachments);
  store.removeConversation(id);
  broadcastConversations();
  // removeConversation also drops the tasks nested under it.
  broadcastTodos();
  broadcastPinnedOrder();
});

ipcMain.handle('dirs:removeWithHistory', async (_e, id: string): Promise<{ removedConversations: number }> => {
  const dir = store.getDirectories().find((d) => d.id === id);
  if (!dir) return { removedConversations: 0 };
  const targets = store.getConversations().filter((c) => c.directoryId === id);
  for (const c of targets) {
    if (c.provider === 'codex') await codex.forget(c.id);
    else if (c.daemonShort) {
      await cliStop(c.daemonShort, c.host).catch(() => undefined);
      await cliRemove(c.daemonShort, c.host).catch(() => undefined);
    }
    unwatchConversation(c.id);
    deleteAttachmentFiles(c.attachments);
    store.removeConversation(c.id);
  }
  const dirs = store.getDirectories().filter((d) => d.id !== id);
  store.setDirectories(recomputeDisplayNamesKeepingRemote(dirs));
  remoteHosts?.syncFromDirectories();
  broadcastConversations();
  // Their nested tasks went with them.
  broadcastTodos();
  broadcastPinnedOrder();
  return { removedConversations: targets.length };
});

ipcMain.handle('dividers:list', () => store.getDividers());

ipcMain.handle('dividers:add', (_e, afterRef: PinnedItemRef | null): PinnedDivider => {
  const divider: PinnedDivider = {
    id: uuid(),
    title: '',
    createdAt: new Date().toISOString(),
  };
  store.addDivider(divider, afterRef ?? null);
  broadcastDividers();
  broadcastPinnedOrder();
  return divider;
});

ipcMain.handle('dividers:rename', (_e, id: string, title: string) => {
  store.updateDivider(id, { title });
  broadcastDividers();
});

ipcMain.handle('dividers:remove', (_e, id: string) => {
  store.removeDivider(id);
  broadcastDividers();
  broadcastPinnedOrder();
});

ipcMain.handle('todos:list', () => store.getTodos());

ipcMain.handle('todos:add', (_e, directoryId: string, afterRef: PinnedItemRef | null, conversationId?: string): PinnedTodo => {
  const todo: PinnedTodo = {
    id: uuid(),
    directoryId,
    text: '',
    createdAt: new Date().toISOString(),
    done: false,
    // Nested under a conversation when the "+" on that row asked for it; the
    // store then keeps it out of the flat pinned order.
    ...(conversationId ? { conversationId } : {}),
  };
  store.addTodo(todo, afterRef ?? null);
  broadcastTodos();
  broadcastPinnedOrder();
  return todo;
});

ipcMain.handle('todos:updateText', (_e, id: string, text: string) => {
  store.updateTodo(id, { text });
  broadcastTodos();
});

ipcMain.handle('todos:setDone', (_e, id: string, done: boolean) => {
  store.updateTodo(id, { done });
  broadcastTodos();
  broadcastPinnedOrder();
});

ipcMain.handle('todos:remove', (_e, id: string) => {
  store.removeTodo(id);
  broadcastTodos();
  broadcastPinnedOrder();
});

ipcMain.handle('pinned:list', () => store.getPinnedOrder());

ipcMain.handle('pinned:reorder', (_e, orderedRefs: PinnedItemRef[]) => {
  store.setPinnedOrder(Array.isArray(orderedRefs) ? orderedRefs : []);
  broadcastPinnedOrder();
});

// Where Claude Code keeps every session transcript, one dir per project.
function projectsRoot(): string {
  return path.join(app.getPath('home'), '.claude', 'projects');
}

// Has this session materialized a transcript anywhere? Deliberately NOT a plain
// existsSync of the cwd's project dir — see transcript-path.ts for why a live
// session's transcript can be somewhere else entirely.
function transcriptExists(cwd: string, sessionId: string): boolean {
  return transcriptExistsUnder(projectsRoot(), cwd, sessionId);
}

/**
 * A background job that died before its session started (the daemon's
 * "… before init" verdict — e.g. macOS killed the worker mid-exec) leaves a chat
 * that can't be opened: no daemon to attach to and no transcript to --resume
 * ("No conversation found"). `claude respawn` starts that same job again with
 * the flags and prompt it was spawned with. Resolves true once it is resident.
 */
async function restartNeverStarted(conv: Conversation): Promise<boolean> {
  if (conv.host || conv.provider === 'codex' || conv.forkFromSessionId || !conv.daemonShort || !conv.sessionId) return false;
  if (transcriptExists(conv.directoryPath, conv.sessionId)) return false;
  if (await hasLiveDaemon(conv.daemonShort)) return false;
  const ok = await respawnAgent(conv.daemonShort);
  console.log('[agentsflow] respawned never-started session', { conversationId: conv.id, daemonShort: conv.daemonShort, detail: conv.description, ok });
  if (!ok) return false;
  for (let i = 0; i < 40; i++) {
    if (await hasLiveDaemon(conv.daemonShort)) {
      store.updateConversation(conv.id, { state: 'working', status: 'busy', description: conv.intent || conv.lastPrompt || '' });
      return true;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

/**
 * The peer-awareness flags a session needs when it is (re)started *in this
 * process* — `claude --resume` / `--fork-session`.
 *
 * `--mcp-config` and `--append-system-prompt` are per-INVOCATION flags. A
 * resume boots a brand-new CLI that reconstructs its system prompt and MCP set
 * from the current command line, NOT from the transcript, so a resume that
 * omits them silently drops the whole `peersflow` server: no `open_file`, no
 * `delegate`, no `list_peers`, and no peer registry in the system prompt. The
 * chat looks identical, which is why this went unnoticed — the session simply
 * stops believing Peers Flow can open a file and falls back to `open -a`.
 *
 * `claude attach` needs none of this: there the daemon is still the original
 * spawn and carries the config it was given.
 */
function resumePeerAwareness(conv: Conversation): { mcpConfigPath?: string; appendSystemPrompt?: string } {
  try {
    return {
      mcpConfigPath: writeMcpConfigForConversation(conv.id, conv.directoryPath, chatKindOf(conv)),
      appendSystemPrompt: buildBootstrapSystemPrompt(store.getDirectories(), undefined, chatKindOf(conv)),
    };
  } catch (err) {
    console.error('[agentsflow] MCP bootstrap failed — resuming without peer awareness', err);
    return {};
  }
}

/**
 * resumePeerAwareness for a conversation on a remote peer: the MCP config is
 * written on THAT machine (it points at the bundle and the forwarded bridge
 * socket there), and the bootstrap prompt says where the session is running.
 */
async function remoteResumePeerAwareness(conv: Conversation & { host: string }): Promise<{ mcpConfigPath?: string; appendSystemPrompt?: string }> {
  try {
    const dirs = store.getDirectories();
    const dir = dirs.find((d) => d.id === conv.directoryId);
    return {
      mcpConfigPath: await writeRemoteMcpConfig(conv.host, conv.id, conv.directoryPath, chatKindOf(conv)),
      appendSystemPrompt: buildBootstrapSystemPrompt(dirs, remoteSelfInfo(conv.host, dir, conv.directoryPath, conv.displayName), chatKindOf(conv)),
    };
  } catch (err) {
    console.error('[agentsflow][remote] MCP bootstrap failed — resuming without peer awareness', { host: conv.host, error: (err as Error)?.message ?? err });
    return {};
  }
}

// The socket the detached Codex server listens on (see codex-server.ts).
function codexSocketPath(): string {
  return codexServer.codexSocketPath(app.getPath('userData'));
}

/**
 * Opening a remote chat or shell right after launch (or after the Mac slept)
 * finds its host still connecting: ssh up, helper shipped, bridge forwarded.
 * Failing at once showed "host … is not ready" for something that would have
 * worked two seconds later, so wait for it (the pane shows "Connecting…"),
 * nudge a host that gave up into retrying now, and only then report a real
 * failure with the host's own error.
 */
const REMOTE_ATTACH_WAIT_MS = 60_000;
async function waitForRemoteHost(host: string): Promise<void> {
  if (!remoteHosts) throw new Error('remote peers are not available in this build');
  const started = Date.now();
  let nudged = false;
  for (;;) {
    const st = remoteHosts.status(host);
    if (st?.state === 'ready') return;
    if (st?.state === 'unreachable' && !nudged) { nudged = true; void remoteHosts.reconnect(host).catch(() => undefined); }
    if (Date.now() - started > REMOTE_ATTACH_WAIT_MS) {
      const name = host.replace(/^[^@]*@/, '').split('.')[0];
      throw new Error(`Could not connect to ${name} within ${REMOTE_ATTACH_WAIT_MS / 1000} s${st?.error ? `: ${st.error}` : ` (state: ${st?.state ?? 'unknown'})`}`);
    }
    await new Promise((r) => setTimeout(r, 400));
  }
}

/**
 * term:attach for a connect_session row. Running → re-subscribe to our PTY;
 * else spawn `--resume` (or the pending fork) in connect.cwd on the host.
 */
async function attachConnected(
  conv: Conversation & { host: string; connect: NonNullable<Conversation['connect']> },
  channelId: string, cols: number, rows: number, win: BrowserWindow,
): Promise<string> {
  const running = pty.hasResumeSession(conv.sessionId);
  let materialized = true;
  if (conv.connect.fork && !running) {
    if (!remoteHosts) throw new Error('remote peers are not available in this build');
    materialized = (await remoteHosts.exec(conv.host, transcriptProbeArgv(conv.sessionId), { timeoutMs: 10_000 })).code === 0;
  }
  const o = connectAttachOpts(conv, materialized);
  const awareness = o.peerAwareness && !running ? await remoteResumePeerAwareness(conv) : {};
  console.log('[agentsflow][remote] attaching connected session', {
    host: conv.host, sessionId: conv.sessionId, cwd: o.remoteCwd, fork: !!conv.connect.fork, readOnly: !!conv.connect.readOnly, materialized, running,
  });
  return pty.attach({
    channelId, sessionId: conv.sessionId, cols, rows, win, mode: 'resume',
    cwd: conv.directoryPath, host: conv.host, remoteCwd: o.remoteCwd,
    forkFrom: o.forkFrom, launcher: expandLauncher(o.launcher, conv.id),
    permissionMode: o.permissionMode, tools: o.tools, strictMcpConfig: o.strictMcpConfig,
    ...awareness,
  });
}

ipcMain.handle('term:attach', async (_e, conversationId: string, cols: number, rows: number) => {
  console.log('[agentsflow] term:attach received', { conversationId, cols, rows });
  let conv = store.getConversations().find((c) => c.id === conversationId);
  if (!conv) {
    console.error('[agentsflow] term:attach: conversation not found', { conversationId, all: store.getConversations().map((c) => c.id) });
    throw new Error(`conversation ${conversationId} not found`);
  }
  if (!conv.sessionId) {
    // Codex reaches this too: a thread only exists once the first message has
    // been sent, and there is nothing to attach a TUI to until then.
    console.error('[agentsflow] term:attach: no sessionId yet', conv);
    throw new Error('session not ready (sessionId is empty)');
  }
  if (conv.host) await waitForRemoteHost(conv.host);
  const win = mainWindow ?? BrowserWindow.fromWebContents(_e.sender);
  if (!win) throw new Error('no window');
  const channelId = uuid();

  // Codex: the chat pane IS the Codex CLI's own TUI. `codex resume <thread>
  // --remote unix://<sock>` attaches it to the thread already living in the
  // app-server we own, so it renders the full history, joins an in-flight turn,
  // and receives any pending approval. It is a viewer, not the execution: the
  // thread outlives the PTY, the app, and the machine going to sleep. See the
  // 'codex' mode note in pty-manager for why it rides the resume machinery.
  if (conv.provider === 'codex') {
    const cwd = conv.worktreePath || conv.directoryPath;
    console.log('[agentsflow] spawning pty for codex resume', { threadId: conv.sessionId, cwd, channelId });
    const replay = await pty.attach({
      channelId, sessionId: conv.sessionId, cols, rows, win,
      mode: 'codex', cwd, codexSocket: codexSocketPath(),
    });
    return { channelId, replay };
  }

  // The chat was parked into a background job (← / Ctrl+B in the pane): its
  // later turns live under a new session id. Point the conversation there, or
  // Reopen would show it frozen at "Backgrounding…".
  // Remote: the transcripts live on the other machine, so there is nothing
  // here to follow.
  if (!conv.host && !pty.hasResumeSession(conv.sessionId) && !conv.forkFromSessionId) {
    const latest = latestContinuation(projectsRoot(), conv.directoryPath, conv.sessionId);
    if (latest !== conv.sessionId) {
      console.log('[agentsflow] following continued-in to the parked session', { from: conv.sessionId, to: latest, conversationId: conv.id });
      conv = store.updateConversation(conv.id, { sessionId: latest, daemonShort: latest.slice(0, 8) }) ?? conv;
    }
  }

  const attachId = conv.daemonShort || conv.sessionId.slice(0, 8);

  // Rows made by connect_session: always our own resume PTY in the session's own
  // folder, through the row's launcher. Never `claude attach` (that would step
  // around the remote lock wrapper and the read-only flags).
  if (conv.host && conv.connect) {
    const replay = await attachConnected({ ...conv, host: conv.host, connect: conv.connect }, channelId, cols, rows, win);
    return { channelId, replay };
  }

  // An in-app `claude --resume` PTY already runs this session → re-subscribe
  // to it. This must be checked BEFORE daemon residency: our own resume child
  // registers itself in `claude agents` as an "interactive" session, so the
  // residency check below would misroute the re-attach into a `claude attach`
  // viewer of our own child instead of the PTY we already hold.
  if (pty.hasResumeSession(conv.sessionId)) {
    console.log('[agentsflow] re-attaching live in-app resume pty', { sessionId: conv.sessionId, channelId });
    const replay = await pty.attach({
      channelId, sessionId: conv.sessionId, cols, rows, win, mode: 'resume', cwd: conv.directoryPath,
      ...(conv.host ? { host: conv.host, remoteCwd: conv.directoryPath } : {}),
    });
    return { channelId, replay };
  }

  // Remote peer: the same attach-vs-resume rule as below, asked of that
  // machine's `claude agents`, and both PTYs run there over `ssh -tt`. No
  // pending-fork branch — forking is refused for remote conversations.
  if (conv.host) {
    const host = conv.host;
    const live = await hasLiveDaemon(attachId, host);
    let replay = '';
    if (live) {
      console.log('[agentsflow][remote] spawning pty for claude attach', { host, attachId, sessionId: conv.sessionId, channelId });
      replay = await pty.attach({ channelId, sessionId: attachId, cols, rows, win, mode: 'attach', host });
    } else {
      console.log('[agentsflow][remote] using --resume', { host, sessionId: conv.sessionId, cwd: conv.directoryPath, channelId });
      replay = await pty.attach({
        channelId, sessionId: conv.sessionId, cols, rows, win,
        mode: 'resume', cwd: conv.directoryPath, host, remoteCwd: conv.directoryPath,
        ...(await remoteResumePeerAwareness({ ...conv, host })),
      });
    }
    return { channelId, replay };
  }

  // Pending fork: this conversation has a pre-assigned session id whose
  // transcript doesn't exist yet — materialize it by branching the source
  // session (`--fork-session` works even when the source is resident or
  // crash-looping, which a plain `--resume` refuses). Routed by disk state
  // rather than a one-shot flag, so a fork that failed to boot simply retries
  // on the next attach; once the transcript exists, normal routing takes over.
  // The lookup must be location-independent (see transcriptExists): a fork that
  // entered a worktree keeps its transcript elsewhere, and mistaking that for
  // "never materialized" would re-fork the source over the top of it.
  if (conv.forkFromSessionId && !transcriptExists(conv.directoryPath, conv.sessionId)) {
    console.log('[agentsflow] forking session on first attach', { forkFrom: conv.forkFromSessionId, sessionId: conv.sessionId, channelId });
    const replay = await pty.attach({
      channelId, sessionId: conv.sessionId, cols, rows, win,
      mode: 'resume', cwd: conv.directoryPath, forkFrom: conv.forkFromSessionId,
      ...resumePeerAwareness(conv),
    });
    return { channelId, replay };
  }

  // Decide between `claude attach` (connect to a resident daemon) and
  // `claude --resume` (load a cold transcript from disk and continue it). The
  // deciding factor is RESIDENCY, not the turn-state.
  //
  // A `--bg` background agent stays resident in `claude agents` after its turn
  // ends — listed with a live pid and a turn-state of `working`, `blocked`, or
  // `done`/idle. For ANY such resident agent:
  //   • `claude --resume <id>` is REFUSED ("…is currently running as a
  //     background agent (bg). Use `claude agents` … or add --fork-session…") and
  //     exits at once, so the chat closes the instant it opens — exactly the
  //     "choose path" bug: a done/idle bg agent that could never be reopened.
  //   • `claude attach <id>` connects to the live daemon and stays interactive
  //     whether it's working, blocked, or idle/done — so you can watch it or send
  //     the next turn.
  // So we attach whenever the session is still resident, regardless of turn
  // state. (An earlier guard tried to `--resume` finished-but-resident agents to
  // avoid an attach that "replays and exits"; but that replay-and-exit only
  // happens for a daemon that has actually left the process table, not for a
  // resident idle agent — which attach holds open. That guard caused this bug.)
  //
  // Only a truly cold session — one no longer listed by `claude agents` — is
  // resumed, loading its transcript and continuing it in the original cwd.
  // `hasLiveDaemon` fails open to `true` (attach) when the agents list itself
  // errors: a `--resume` of a live session forks its transcript, whereas an
  // attach that finds no daemon just replays and exits, after which the renderer
  // shows Reopen/Back rather than bouncing home.
  let live = await hasLiveDaemon(attachId);
  if (!live && await restartNeverStarted(conv)) live = true;
  let replay = '';
  if (live) {
    console.log('[agentsflow] spawning pty for claude attach', { attachId, sessionId: conv.sessionId, channelId, state: conv.state });
    replay = await pty.attach({ channelId, sessionId: attachId, cols, rows, win, mode: 'attach' });
  } else {
    console.log('[agentsflow] using --resume', { sessionId: conv.sessionId, cwd: conv.directoryPath, channelId, live, state: conv.state });
    replay = await pty.attach({
      channelId, sessionId: conv.sessionId, cols, rows, win,
      mode: 'resume', cwd: conv.directoryPath,
      ...resumePeerAwareness(conv),
    });
  }
  return { channelId, replay };
});

ipcMain.handle('term:attachShell', async (_e, shellId: string, cwd: string, cols: number, rows: number) => {
  console.log('[agentsflow] term:attachShell received', { shellId, cwd, cols, rows });
  if (!shellId || typeof shellId !== 'string') throw new Error('shellId required');
  if (!cwd || typeof cwd !== 'string') throw new Error('cwd required');
  // A path inside a remote peer opens the shell on that machine instead.
  const host = remoteHosts?.hostKeyForPath(cwd) ?? undefined;
  if (!host && !fs.existsSync(cwd)) throw new Error(`cwd does not exist: ${cwd}`);
  if (host) await waitForRemoteHost(host);
  const win = mainWindow ?? BrowserWindow.fromWebContents(_e.sender);
  if (!win) throw new Error('no window');
  const channelId = uuid();
  const replay = await pty.attachShell({ shellId, channelId, cwd, cols, rows, win, host });
  return { channelId, replay };
});

ipcMain.handle('term:killShell', (_e, shellId: string) => {
  if (!shellId || typeof shellId !== 'string') return;
  pty.killShell(shellId);
});

ipcMain.handle('term:write', (_e, channelId: string, data: string) => {
  pty.write(channelId, data);
});

// Paste into a remote chat (see AgentsFlowApi.pasteIntoRemoteChat). Everything
// goes in as a bracketed paste, which is how Claude Code tells a paste from
// typing — and a pasted path to an image file is what it turns into an image
// attachment. Uploaded images live in the session's attachments dir on the host.
ipcMain.handle('term:pasteRemote', async (_e, conversationId: string, channelId: string, key: 'cmd' | 'ctrl') => {
  const conv = store.getConversation(conversationId);
  const host = conv?.host;
  const paste = (text: string) => pty.write(channelId, `\x1b[200~${text}\x1b[201~`);
  const img = clipboard.readImage();
  if (host && remoteHosts && !img.isEmpty()) {
    const dir = remoteHosts.attachmentsDir(host, conversationId);
    if (!dir) return { kind: 'none' as const, error: `host ${host} is not ready` };
    const remotePath = `${dir}/pasted-${Date.now()}.png`;
    try {
      await remoteHosts.writeFile(host, remotePath, img.toPNG(), 0o600);
    } catch (err) {
      const error = (err as Error)?.message ?? String(err);
      console.error('[agentsflow][remote] image paste upload failed', { host, error });
      return { kind: 'none' as const, error };
    }
    paste(remotePath);
    console.log('[agentsflow][remote] pasted image', { host, remotePath });
    return { kind: 'image' as const, path: remotePath };
  }
  if (key === 'ctrl') { pty.write(channelId, '\x16'); return { kind: 'none' as const }; }
  const text = clipboard.readText();
  if (text) { paste(text); return { kind: 'text' as const }; }
  return { kind: 'none' as const };
});

ipcMain.handle('term:resize', (_e, channelId: string, cols: number, rows: number) => {
  pty.resize(channelId, cols, rows);
});

ipcMain.handle('term:detach', (_e, channelId: string) => {
  pty.detach(channelId);
});

// --- Slash command / skill discovery -------------------------------------
// The value of a frontmatter `contract:` key, as a run contract. Accepts
// once | until-done | "until done" | forever, in any case; anything else is
// treated as not declared.
function parseContractValue(raw: string): RunContract | undefined {
  const v = raw.trim().replace(/^["']|["']$/g, '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  return isRunContract(v) ? v : undefined;
}

// Parses a command/skill markdown file's one-line description — a YAML
// frontmatter `description:` field, otherwise the first non-empty, non-heading
// line — and the run contract it declares in frontmatter `contract:`, if any.
function readMarkdownMeta(filePath: string): { description: string; contract?: RunContract } {
  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { description: '' };
  }
  const lines = raw.split(/\r?\n/);
  // YAML frontmatter block delimited by ---
  if (lines[0]?.trim() === '---') {
    let description: string | undefined;
    let contract: RunContract | undefined;
    for (let i = 1; i < lines.length; i++) {
      const t = lines[i].trim();
      if (t === '---') break;
      if (description === undefined) {
        const m = /^description\s*:\s*(.+)$/i.exec(t);
        if (m) { description = m[1].trim().replace(/^["']|["']$/g, ''); continue; }
      }
      if (contract === undefined) {
        const c = /^contract\s*:\s*(.+)$/i.exec(t);
        if (c) contract = parseContractValue(c[1]);
      }
    }
    if (description === undefined) {
      // No description in frontmatter — use first body line after it.
      description = '';
      const end = lines.indexOf('---', 1);
      for (let i = end + 1; i < lines.length; i++) {
        const t = lines[i].trim();
        if (t && !t.startsWith('#')) { description = t; break; }
      }
    }
    return contract ? { description, contract } : { description };
  }
  for (const line of lines) {
    const t = line.trim();
    if (t && !t.startsWith('#')) return { description: t };
  }
  return { description: '' };
}

// Reads all slash commands and skills under a single `.claude` directory.
// `commands/*.md` (recursively, ":"-namespaced) become commands; each
// `skills/<name>/SKILL.md` becomes a skill.
function readClaudeScope(claudeDir: string, scope: 'project' | 'user'): SlashCommand[] {
  const out: SlashCommand[] = [];

  const commandsDir = path.join(claudeDir, 'commands');
  const walkCommands = (dir: string, prefix: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walkCommands(full, `${prefix}${ent.name}:`);
      } else if (ent.isFile() && ent.name.endsWith('.md')) {
        const name = `${prefix}${ent.name.replace(/\.md$/, '')}`;
        out.push({
          name,
          invocation: `/${name}`,
          ...readMarkdownMeta(full),
          scope,
          kind: 'command',
          source: full,
        });
      }
    }
  };
  walkCommands(commandsDir, '');

  const skillsDir = path.join(claudeDir, 'skills');
  let skillEntries: fs.Dirent[] = [];
  try {
    skillEntries = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    /* no skills dir */
  }
  for (const ent of skillEntries) {
    // Symlinked skill folders (e.g. ~/.claude/skills/x -> ~/Desktop/ai-advantage/x)
    // are Dirents of type symlink, not directory; the SKILL.md check below
    // follows the link and filters out dangling ones.
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    const skillFile = path.join(skillsDir, ent.name, 'SKILL.md');
    if (!fs.existsSync(skillFile)) continue;
    out.push({
      name: ent.name,
      invocation: `/${ent.name}`,
      ...readMarkdownMeta(skillFile),
      scope,
      kind: 'skill',
      source: skillFile,
    });
  }

  return out;
}

// This machine's commands and skills for a directory, by name.
function localSlashCommands(dirPath: string | null): Map<string, SlashCommand> {
  const byName = new Map<string, SlashCommand>();
  // User scope first so project entries overwrite (shadow) same-named ones.
  const userClaude = path.join(app.getPath('home'), '.claude');
  for (const cmd of readClaudeScope(userClaude, 'user')) byName.set(cmd.name, cmd);
  if (dirPath) {
    const projectClaude = path.join(dirPath, '.claude');
    for (const cmd of readClaudeScope(projectClaude, 'project')) byName.set(cmd.name, cmd);
  }
  return byName;
}

// The run contract declared by the first `/name` in a prompt that declares one.
// Local peers only: a remote peer's skills live on its machine, and the Keeper
// does not cover remote chats. The directory walk is skipped entirely for the
// ordinary prompt that names no command.
function contractFromPrompt(prompt: string, dir: TrackedDirectory): RunContract | undefined {
  if (dir.remote) return undefined;
  const calls = Array.from(prompt.matchAll(/(?:^|\s)\/([A-Za-z0-9][\w:.-]*)(?:[ \t]+(\S+))?/g), (m) => ({ name: m[1], arg: (m[2] ?? '').toLowerCase() }));
  if (calls.length === 0) return undefined;
  try {
    const commands = localSlashCommands(dir.path);
    for (const { name, arg } of calls) {
      const contract = commands.get(name)?.contract;
      // "/forever stop|off|once" is the skill's own off switch, not a declaration.
      if (contract && (arg === 'stop' || arg === 'off' || arg === 'once')) return undefined;
      if (contract) return contract;
    }
  } catch (err) {
    console.warn('[agentsflow][keeper] could not read skill contracts', { error: (err as Error)?.message ?? err });
  }
  return undefined;
}

ipcMain.handle('skills:list', async (_e, dirPath: string | null, directoryId?: string): Promise<SlashCommand[]> => {
  // A remote peer's commands are the ones on ITS machine (user + project
  // scope there), listed by the agent script. Resolved by id first, since a
  // remote peer may share its path with a local checkout.
  const dir = resolveSkillsDir(store.getDirectories(), dirPath, directoryId);
  if (dir?.remote) {
    if (!remoteHosts) return [];
    try {
      return await remoteHosts.skills(hostKeyOf(dir.remote), dirPath ?? dir.path);
    } catch (err) {
      console.warn('[agentsflow][remote] skills unavailable', { hostKey: hostKeyOf(dir.remote), error: (err as Error)?.message ?? err });
      return [];
    }
  }
  return Array.from(localSlashCommands(dirPath).values()).sort((a, b) => a.name.localeCompare(b.name));
});

// Every files:* / git:* handler below routes a path that belongs to a remote
// peer to remote-fs (same return shapes), so the renderer never needs to know
// which machine a file lives on.
ipcMain.handle('git:status', async (_e, dirPath: string) => {
  const r = remoteFs.resolveRemotePath(dirPath);
  if (r) return remoteFs.gitStatus(r.hostKey, dirPath);
  return gitStatus(dirPath);
});
// The worktree panel is not offered for remote repos in v1.
ipcMain.handle('git:worktrees', async (_e, dirPath: string, refBranch?: string) => {
  if (remoteFs.resolveRemotePath(dirPath)) return [];
  return listWorktrees(dirPath, refBranch);
});
onWorktreesUpdated((dirPath, refBranch, rows) => {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send('git:worktreesUpdated', dirPath, refBranch, rows);
  }
});
ipcMain.handle('git:branches', async (_e, dirPath: string) => {
  if (remoteFs.resolveRemotePath(dirPath)) return { local: [], remote: [] };
  return listBranches(dirPath);
});
ipcMain.handle('git:removeWorktree', async (_e, repoDir: string, worktreePath: string, force?: boolean) => {
  if (remoteFs.resolveRemotePath(repoDir)) return { ok: false as const, error: 'not available for remote peers' };
  return removeWorktree(repoDir, worktreePath, force);
});
ipcMain.handle('files:list', async (_e, dirPath: string) => {
  const r = remoteFs.resolveRemotePath(dirPath);
  if (r) return remoteFs.listFiles(r.hostKey, dirPath);
  return listFiles(dirPath);
});
ipcMain.handle('files:search', async (_e, dirPath: string, query: string, opts) => {
  const r = remoteFs.resolveRemotePath(dirPath);
  if (r) return remoteFs.search(r.hostKey, dirPath, query, opts);
  try {
    return await searchInFiles(dirPath, query, opts);
  } catch (err) {
    return { files: [], totalMatches: 0, filesScanned: 0, truncated: false, error: (err as Error)?.message ?? String(err) };
  }
});

// ---- Notes: a per-peer private scratch folder kept OUTSIDE the project ------
// Each tracked directory ("peer") gets its own notes folder under Peers Flow's
// app-data, so note files never appear in the project tree or git. Keyed on the
// peer's tracked-directory id (stable across display-name renames); falls back
// to a hash of the path for any dir not in the store. Once the absolute root is
// known, every mutation reuses the existing files:* handlers unchanged.
function notesRootFor(dirPath: string): string {
  const match = store.getDirectories().find((d) => d.path === dirPath);
  const key = match
    ? match.id
    : require('crypto').createHash('sha1').update(dirPath).digest('hex').slice(0, 16);
  return path.join(app.getPath('userData'), 'notes', key);
}

ipcMain.handle('notes:root', async (_e, dirPath: string): Promise<{ root: string }> => {
  const root = notesRootFor(dirPath);
  fs.mkdirSync(root, { recursive: true });
  return { root };
});

// The single GLOBAL notes folder — not tied to any tracked peer. Shared across
// every peer and surfaced at the bottom of the home screen's Tracked Peers pane.
// Stored under the same app-data notes/ tree as per-peer notes, keyed on a
// reserved name that can't collide with a peer id or path hash. Reuses every
// notes:list / files:* mutation handler unchanged.
function globalNotesRoot(): string {
  return path.join(app.getPath('userData'), 'notes', '__global__');
}

ipcMain.handle('notes:globalRoot', async (): Promise<{ root: string }> => {
  const root = globalNotesRoot();
  fs.mkdirSync(root, { recursive: true });
  return { root };
});

ipcMain.handle('notes:list', async (_e, root: string): Promise<FileEntry[]> => {
  // Plain recursive walk — the notes folder isn't a git repo and notes have no
  // changed/ignored concept, so we deliberately skip the git-aware listFiles().
  const out: FileEntry[] = [];
  const walk = (sub: string) => {
    const here = sub ? path.join(root, sub) : root;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(here, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.name === '.DS_Store') continue;
      const rel = sub ? path.join(sub, ent.name) : ent.name;
      if (ent.isDirectory()) walk(rel);
      else out.push({ path: rel, isIgnored: false });
    }
  };
  walk('');
  return out;
});

ipcMain.handle('files:watch', async (e, dirPath: string) => {
  const win = BrowserWindow.fromWebContents(e.sender) ?? mainWindow;
  if (!win) return;
  const r = remoteFs.resolveRemotePath(dirPath);
  if (r) return remoteFs.watch(r.hostKey, dirPath, win);
  await fileWatcher.watch(dirPath, win);
});

ipcMain.handle('files:unwatch', async (e, dirPath: string) => {
  const win = BrowserWindow.fromWebContents(e.sender) ?? mainWindow;
  if (!win) return;
  const r = remoteFs.resolveRemotePath(dirPath);
  if (r) return remoteFs.unwatch(r.hostKey, dirPath, win);
  await fileWatcher.unwatch(dirPath, win);
});

ipcMain.handle('files:readText', async (_e, filePath: string) => {
  const r = remoteFs.resolveRemotePath(filePath);
  if (r) return remoteFs.readText(r.hostKey, filePath);
  const fsMod = require('fs') as typeof import('fs');
  try {
    const stat = fsMod.statSync(filePath);
    const MAX = 2 * 1024 * 1024; // 2 MB cap for the editor
    if (stat.size > MAX) {
      return { content: '', size: stat.size, truncated: true, binary: false };
    }
    const buf = fsMod.readFileSync(filePath);
    // Heuristic: any NUL byte in the first 8 KB → binary
    const sniff = buf.subarray(0, Math.min(buf.length, 8192));
    const isBinary = sniff.includes(0);
    if (isBinary) {
      return { content: '', size: stat.size, truncated: false, binary: true };
    }
    return { content: buf.toString('utf8'), size: stat.size, truncated: false, binary: false };
  } catch (err) {
    return { content: '', size: 0, truncated: false, binary: false, error: (err as Error).message };
  }
});

ipcMain.handle('files:writeText', async (_e, filePath: string, content: string) => {
  const r = remoteFs.resolveRemotePath(filePath);
  if (r) return remoteFs.writeText(r.hostKey, filePath, content);
  const fsMod = require('fs') as typeof import('fs');
  // Write to a temp sibling and rename into place — writeFileSync truncates
  // before writing, so a crash mid-write would leave the file empty.
  const tmp = `${filePath}.${process.pid}.agentsflow-tmp`;
  fsMod.writeFileSync(tmp, content, 'utf8');
  try {
    fsMod.renameSync(tmp, filePath);
  } catch (err) {
    try { fsMod.unlinkSync(tmp); } catch {}
    throw err;
  }
  return { ok: true as const };
});

ipcMain.handle('files:readBinary', async (_e, filePath: string) => {
  const r = remoteFs.resolveRemotePath(filePath);
  if (r) return remoteFs.readBinary(r.hostKey, filePath);
  const fsMod = require('fs') as typeof import('fs');
  const pathMod = require('path') as typeof import('path');
  const MIME: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg', jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    bmp: 'image/bmp',
    ico: 'image/x-icon',
    avif: 'image/avif',
    pdf: 'application/pdf',
  };
  try {
    const stat = fsMod.statSync(filePath);
    const ext0 = pathMod.extname(filePath).slice(1).toLowerCase();
    // Bump the cap for PDFs — scans and multi-page documents routinely
    // exceed the 8 MB image budget but Chromium handles them fine.
    const MAX = ext0 === 'pdf' ? 64 * 1024 * 1024 : 8 * 1024 * 1024;
    if (stat.size > MAX) return { dataUrl: '', mime: '', size: stat.size, truncated: true };
    const ext = pathMod.extname(filePath).slice(1).toLowerCase();
    const mime = MIME[ext] || 'application/octet-stream';
    const buf = fsMod.readFileSync(filePath);
    return { dataUrl: `data:${mime};base64,${buf.toString('base64')}`, mime, size: stat.size, truncated: false };
  } catch (err) {
    return { dataUrl: '', mime: '', size: 0, truncated: false, error: (err as Error).message };
  }
});

ipcMain.handle('files:create', async (_e, filePath: string) => {
  const r = remoteFs.resolveRemotePath(filePath);
  if (r) return remoteFs.createFile(r.hostKey, filePath);
  const fsMod = require('fs') as typeof import('fs');
  const pathMod = require('path') as typeof import('path');
  if (!pathMod.isAbsolute(filePath)) {
    throw new Error('create: path must be absolute');
  }
  fsMod.mkdirSync(pathMod.dirname(filePath), { recursive: true });
  // 'wx' fails if the file already exists — creating must never clobber.
  fsMod.writeFileSync(filePath, '', { encoding: 'utf8', flag: 'wx' });
  return { ok: true as const };
});

ipcMain.handle('files:rename', async (_e, oldPath: string, newPath: string) => {
  // Routed by the source path; a rename never crosses machines.
  const r = remoteFs.resolveRemotePath(oldPath);
  if (r) {
    if (remoteFs.resolveRemotePath(newPath)?.hostKey !== r.hostKey) {
      throw new Error('rename: cannot move a file between machines');
    }
    return remoteFs.renamePath(r.hostKey, oldPath, newPath);
  }
  const fsMod = require('fs') as typeof import('fs');
  const pathMod = require('path') as typeof import('path');
  if (!pathMod.isAbsolute(oldPath) || !pathMod.isAbsolute(newPath)) {
    throw new Error('rename: paths must be absolute');
  }
  if (fsMod.existsSync(newPath)) {
    throw new Error(`rename: target already exists at ${newPath}`);
  }
  fsMod.mkdirSync(pathMod.dirname(newPath), { recursive: true });
  fsMod.renameSync(oldPath, newPath);
  return { ok: true as const };
});

ipcMain.handle('files:remove', async (_e, targetPath: string) => {
  const r = remoteFs.resolveRemotePath(targetPath);
  if (r) return remoteFs.removePath(r.hostKey, targetPath);
  const fsMod = require('fs') as typeof import('fs');
  const pathMod = require('path') as typeof import('path');
  if (!pathMod.isAbsolute(targetPath)) {
    throw new Error('remove: path must be absolute');
  }
  // Guardrails: refuse to nuke roots / very short paths.
  if (targetPath === '/' || targetPath.split(pathMod.sep).filter(Boolean).length < 2) {
    throw new Error(`remove: refusing to delete suspicious path ${targetPath}`);
  }
  fsMod.rmSync(targetPath, { recursive: true, force: false });
  // Deleting a note (or anything else inside a note folder) can orphan pasted
  // images only that file referenced — sweep just that folder right away.
  // Age-guarded, so a freshly pasted image in a still-open editor is safe.
  const noteDir = noteDirForPath(pathMod.join(app.getPath('userData'), 'notes'), targetPath);
  if (noteDir) {
    try { sweepNoteDir(noteDir); } catch {}
  }
  return { ok: true as const };
});

ipcMain.handle('files:revealInFinder', async (_e, targetPath: string): Promise<{ ok: true } | { ok: false; error: string }> => {
  if (remoteFs.resolveRemotePath(targetPath)) return { ok: false, error: 'not available for remote peers' };
  const fsMod = require('fs') as typeof import('fs');
  const pathMod = require('path') as typeof import('path');
  if (!pathMod.isAbsolute(targetPath)) return { ok: false, error: 'path must be absolute' };
  if (!fsMod.existsSync(targetPath)) return { ok: false, error: `path does not exist: ${targetPath}` };
  // Selects the file/dir in the OS file browser, reusing the open Finder
  // window on macOS instead of spawning a new one per click.
  revealInFinder(targetPath);
  return { ok: true };
});

// Resolves a bare token pulled from terminal output (an absolute path, a
// `~`-prefixed path, or a path relative to the terminal's cwd) to an absolute
// path and reports whether it exists on disk. The terminal link provider calls
// this while hovering a line so that ONLY real, resolvable paths light up as
// clickable — a non-existent match never becomes a link. Kept cheap (a single
// existsSync) because it runs per candidate token on hover.
ipcMain.handle(
  'files:probePath',
  async (_e, baseDir: string | null, token: string): Promise<{ exists: boolean; absPath: string } | null> => {
    if (typeof token !== 'string' || !token || token.length > 4096) return null;
    // A terminal rooted in a remote peer resolves its tokens on that host.
    const r = baseDir ? remoteFs.resolveRemotePath(baseDir) : null;
    if (r) return remoteFs.probePath(r.hostKey, baseDir, token);
    let candidate = token;
    if (candidate === '~' || candidate.startsWith('~/')) {
      candidate = path.join(app.getPath('home'), candidate.slice(1));
    }
    let abs: string;
    if (path.isAbsolute(candidate)) {
      abs = path.normalize(candidate);
    } else if (baseDir && path.isAbsolute(baseDir)) {
      abs = path.resolve(baseDir, candidate);
    } else {
      // A relative token with no base directory to anchor it — unresolvable.
      return null;
    }
    let exists = false;
    try {
      exists = fs.existsSync(abs);
    } catch {
      exists = false;
    }
    return { exists, absPath: abs };
  },
);

ipcMain.handle('files:startDrag', async (e, filePath: string): Promise<void> => {
  // Dragging needs a file on this disk; remote files are not draggable in v1.
  if (remoteFs.resolveRemotePath(filePath)) return;
  if (!path.isAbsolute(filePath)) return;
  if (!fs.existsSync(filePath)) return;
  // Prefer the OS-rendered file icon (Finder-style). Fall back to a 1x1
  // PNG because Electron rejects an empty NativeImage.
  let icon = await app.getFileIcon(filePath, { size: 'small' }).catch(() => null);
  if (!icon || icon.isEmpty()) {
    icon = nativeImage.createFromBuffer(
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Vx5y3wAAAAASUVORK5CYII=', 'base64'),
    );
  }
  e.sender.startDrag({ file: filePath, icon });
});

ipcMain.handle('clipboard:copyImage', async (_e, filePath: string): Promise<{ ok: true } | { ok: false; error: string }> => {
  const pathMod = require('path') as typeof import('path');
  const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif', 'tif', 'tiff']);
  if (!pathMod.isAbsolute(filePath)) return { ok: false, error: 'path must be absolute' };
  const ext = pathMod.extname(filePath).slice(1).toLowerCase();
  if (!IMAGE_EXTS.has(ext)) return { ok: false, error: `not an image (.${ext})` };
  try {
    const img = nativeImage.createFromPath(filePath);
    if (img.isEmpty()) return { ok: false, error: 'failed to decode image' };
    clipboard.writeImage(img);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error)?.message ?? String(err) };
  }
});

ipcMain.handle('clipboard:copyImageData', async (_e, dataBase64: string): Promise<{ ok: true } | { ok: false; error: string }> => {
  try {
    const img = nativeImage.createFromBuffer(Buffer.from(dataBase64, 'base64'));
    if (img.isEmpty()) return { ok: false, error: 'failed to decode image' };
    clipboard.writeImage(img);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error)?.message ?? String(err) };
  }
});

// OSC 52 copy from a terminal (see AgentsFlowApi.copyTextToClipboard).
ipcMain.handle('clipboard:writeText', (_e, text: string) => {
  if (typeof text !== 'string') return;
  clipboard.writeText(text);
});

ipcMain.handle('images:saveFromPaste', async (_e, dataBase64: string, mimeType: string): Promise<{ savedPath: string }> => {
  const fsMod = require('fs') as typeof import('fs');
  const pathMod = require('path') as typeof import('path');
  const ext = (mimeType.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
  const root = pastedImagesRoot(app.getPath('userData'));
  const targetDir = pathMod.join(root, todayDateSlug());
  fsMod.mkdirSync(targetDir, { recursive: true });
  const filename = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  const fullPath = pathMod.join(targetDir, filename);
  const buf = Buffer.from(dataBase64, 'base64');
  fsMod.writeFileSync(fullPath, buf);
  try { prunePastedImages(root); } catch {}
  return { savedPath: fullPath };
});

ipcMain.handle('images:saveToDir', async (_e, targetDir: string, dataBase64: string, mimeType: string): Promise<{ savedPath: string }> => {
  const fsMod = require('fs') as typeof import('fs');
  const pathMod = require('path') as typeof import('path');
  if (remoteFs.resolveRemotePath(targetDir)) {
    throw new Error('pasting images into remote files is not available yet');
  }
  if (!pathMod.isAbsolute(targetDir)) {
    throw new Error('saveToDir: targetDir must be absolute');
  }
  const ext = (mimeType.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
  fsMod.mkdirSync(targetDir, { recursive: true });
  const filename = `pasted-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  const fullPath = pathMod.join(targetDir, filename);
  // 'wx' — never clobber an existing file, however unlikely the name collision.
  fsMod.writeFileSync(fullPath, Buffer.from(dataBase64, 'base64'), { flag: 'wx' });
  return { savedPath: fullPath };
});
