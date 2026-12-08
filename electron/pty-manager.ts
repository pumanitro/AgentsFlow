import { BrowserWindow } from 'electron';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import type { IPty } from 'node-pty';
import { terminalEnvironment } from './terminal-environment';
import { buildResumeArgs, redactResumeArgs } from './resume-args';
import { codexResumeArgs } from './codex-resume-args';
import { pinnedCodexCli } from './codex-cli';
import { appendBuffer, replayText, type ReplayBuffer } from './replay-buffer';
import { launcherExitReason } from './connect-session';
import { allowReattach, findChatExit, LEFT_CHAT_GRACE_MS, type ScreenWatch } from './attach-guard';
import { liveWorkOf } from './pty-busy';
import { getRemoteHosts } from './remote/remote-hosts';
import { approvePeerApiKey } from './peer-provider-env';

// Re-exported so the PTY layer stays the single import site for terminal argv,
// while the builder itself lives in a module that pulls in neither `electron`
// nor `node-pty` and can therefore be unit-tested directly.
export { codexResumeArgs, codexRemoteUrl } from './codex-resume-args';

const execFileAsync = promisify(execFile);

let ptyMod: typeof import('node-pty') | null = null;
function getPty(): typeof import('node-pty') {
  if (!ptyMod) {
    // Lazy require so the rest of the app can boot even if rebuild hasn't run.
    ptyMod = require('node-pty');
  }
  return ptyMod!;
}

const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';

// The claude binary to name in a remote command line. Resolved on the remote
// PATH (RemoteHosts prepends the peer's extraPath), so it is the peer's own
// setting — never this machine's CLAUDE_BIN override.
function claudeBinFor(host: string): string {
  return getRemoteHosts()?.specFor(host)?.claudeBin ?? 'claude';
}

// ---------- node-pty callback safety ----------
// node-pty invokes our onData/onExit callbacks from a *native* N-API
// ThreadSafeFunction. If our JS callback throws, node-addon-api re-throws the
// exception as a C++ exception out of that native callback, which node-pty does
// not catch — it reaches std::terminate() → abort() and SIGABRTs the whole app.
// This is uncatchable by process.on('uncaughtException') because it terminates
// in native code, not the JS event loop. (Observed crash: an "Object has been
// destroyed" throw from webContents.send inside onExit during window teardown.)
// So every pty callback body MUST be wrapped so nothing can escape into native.
function guardCb<A extends unknown[]>(label: string, fn: (...args: A) => void): (...args: A) => void {
  return (...args: A) => {
    try {
      fn(...args);
    } catch (err) {
      // Swallow + log: throwing here would abort the process. Never re-throw.
      console.error(`[agentsflow][pty] ${label} callback threw (suppressed to avoid native abort)`, err);
    }
  };
}

// webContents can be destroyed independently of its BrowserWindow (reload,
// navigation, teardown), and win.isDestroyed() is racy against the send that
// follows it. Check both layers and never let a send throw — this is the
// specific call that was aborting the app from inside pty onExit.
function safeSend(win: BrowserWindow, channel: string, ...args: unknown[]): void {
  try {
    if (!win || win.isDestroyed()) return;
    const wc = win.webContents;
    if (!wc || wc.isDestroyed()) return;
    wc.send(channel, ...args);
  } catch (err) {
    console.error('[agentsflow][pty] webContents.send failed', { channel }, err);
  }
}

// ---------- Agent attaches ----------
// Three flavors, with deliberately different lifecycles:
//
//  - 'attach' mode: a viewer for a live *background daemon*. The daemon owns
//    execution and outlives this PTY, so the PTY is disposable — killed on
//    detach. Re-attaching spawns a fresh `claude attach` viewer.
//
//  - 'resume' mode: `claude --resume` runs the agent *inside this PTY* — there
//    is no separate daemon, so the PTY *is* the execution. It must survive
//    renderer detach exactly like a shell does: one persistent PTY per
//    sessionId, subscriber-tracked, with a replay buffer. Killing it on detach
//    is what was aborting in-progress turns when switching/closing the view.
//
//  - 'codex' mode: `codex resume <thread> --remote unix://<sock>` — the Codex
//    CLI's own TUI, pointed at the app-server this app owns. Execution lives in
//    that server, so this PTY is a *viewer* like 'attach'… but it shares
//    'resume' mode's plumbing (one PTY per thread id, subscriber-tracked,
//    replay-buffered) because two views of the same chat must show the same
//    screen and a detach must not tear the TUI down under the other one.
//    Measured (probe E4): killing the PTY is a pure detach — the thread stays
//    loaded, keeps its in-flight turn, and other clients see no event at all.
//    So the PTY lives exactly as long as someone is watching it: the last
//    detach kills it and the next open spawns a fresh TUI, which re-renders
//    the complete history at the current size (see detach for why a warm
//    replay is the wrong tool here).

const env = terminalEnvironment;

// terminalEnvironment() + the scrubbing agentEnvironment() does. `codex` treats
// CODEX_THREAD_ID as "you are already inside thread X"; inheriting the one from
// whatever spawned Peers Flow would point the TUI at a foreign thread. The rest
// identify the parent session, which this child is not part of.
const CODEX_SCRUBBED_VARS = ['CODEX_THREAD_ID', 'ELECTRON_RUN_AS_NODE', 'CLAUDECODE', 'ITERM_SESSION_ID'];
function codexEnv(): Record<string, string> {
  const e = env();
  for (const key of CODEX_SCRUBBED_VARS) delete e[key];
  return e;
}

interface ClaudeChannel { id: string; pty: IPty; win: BrowserWindow; sessionId: string; }
const claudeChannels = new Map<string, ClaudeChannel>();

interface ResumeSession extends ReplayBuffer {
  sessionId: string;
  pty: IPty;
  // A Codex TUI viewer ('codex' mode above): torn down on its last detach.
  isCodex: boolean;
  subscribers: Map<string, ShellSubscriber>;
  lastDataAt: number;            // last time the PTY produced output
  detachedAt: number | null;     // when the last subscriber left (null while watched)
}
const resumeSessions = new Map<string, ResumeSession>();
const resumeChannelToSessionId = new Map<string, string>();

// ---------- PTY capacity guard ----------
// node-pty's native spawn (PtyFork) throws a C++ exception when forkpty() fails
// — most commonly because the OS can't allocate a pseudo-terminal, i.e. macOS
// has hit its system-wide cap (`kern.tty.ptmx_max`, 511 by default). That throw
// crosses the native/V8 boundary and is *uncatchable* by the JS try/catch
// around spawn(): it reaches std::terminate → abort(), taking the whole app
// down with SIGABRT. So we must refuse to spawn *before* node-pty does, while
// the OS still has a pty to give us.
//
// Two ceilings, because there are two distinct ways to run out:
//
//  1. Our own handle count (MAX_LIVE_PTYS). A simple self-limit so a runaway in
//     this app alone can't monopolise the budget.
//
//  2. The *system-wide* live-pty count. This is the one that actually bit us:
//     `kern.tty.ptmx_max` is shared across EVERY process on the machine — our
//     terminals, the user's iTerm2 tabs, other Electron apps — so the app can
//     sit comfortably under its own ceiling while the system as a whole runs
//     dry, and the next forkpty() aborts. We read the live count straight from
//     devfs: every allocated unix98 pty has a `/dev/ttysNNN` slave node, so a
//     single readdir of /dev (~0.1ms, no subprocess, consumes no fds — which
//     matters precisely when fds/ptys are scarce) gives an accurate, slightly
//     conservative count. We refuse once within SYSTEM_PTY_MARGIN of the cap.
const MAX_LIVE_PTYS = Number(process.env.AGENTSFLOW_MAX_PTYS) || 64;
const SYSTEM_PTY_MARGIN = Number(process.env.AGENTSFLOW_PTY_MARGIN) || 60;
const SYSTEM_PTY_CACHE_MS = 1000;

// kern.tty.ptmx_max, read once at startup. Defaults to the macOS default (511)
// if sysctl is unavailable (e.g. non-macOS), so the guard degrades safely.
const PTMX_MAX = (() => {
  try {
    const n = Number(execFileSync('sysctl', ['-n', 'kern.tty.ptmx_max'], { encoding: 'utf8' }).trim());
    return Number.isFinite(n) && n > 0 ? n : 511;
  } catch {
    return 511;
  }
})();

function livePtyCount(): number {
  return claudeChannels.size + resumeSessions.size + shells.size + headlessPtys.size;
}

// Short-lived PTYs with no viewer (the limit-watch nudge). Counted above so
// they can never sneak past the capacity guard, but deliberately NOT in
// claudeChannels: they have no channelId, no window, and nothing may route
// renderer traffic to them.
const headlessPtys = new Set<IPty>();

// Live system-wide unix98 pty count, via devfs slave nodes (`/dev/ttysNNN`).
// Cached briefly so a burst of spawns doesn't readdir on every call. Returns 0
// if /dev can't be read (non-macOS, sandbox), which disables only this check
// and leaves the own-count guard in force.
const TTYS_SLAVE_RE = /^ttys\d{3,}$/;
let cachedSystemPtys = 0;
let cachedSystemPtysAt = 0;
function systemPtyCount(): number {
  const now = Date.now();
  if (cachedSystemPtysAt && now - cachedSystemPtysAt < SYSTEM_PTY_CACHE_MS) return cachedSystemPtys;
  let count = 0;
  try {
    for (const name of fs.readdirSync('/dev')) {
      if (TTYS_SLAVE_RE.test(name)) count++;
    }
  } catch {
    count = 0;
  }
  cachedSystemPtys = count;
  cachedSystemPtysAt = now;
  return count;
}

// Final, resource-agnostic gate: can the OS create a child process *right now*?
// node-pty's native spawn does openpty() + fork(). In practice it aborts us not
// at the pty cap (the checks above) but one step deeper: fork() returning EAGAIN
// when the per-user process/thread table is full, or open("/dev/ptmx") returning
// EMFILE when *our own* fd table is full. Both modes are invisible to a count of
// ptys — the crash that motivated this guard happened with only a handful of our
// own PTYs live — and a forkpty() failure is an *uncatchable* native throw that
// SIGABRTs the whole app. So before handing control to node-pty, we probe the
// very same kernel operation with a throwaway child we can actually observe:
// child_process surfaces EAGAIN/EMFILE/ENFILE/ENOMEM as an ordinary `{ error }`
// to branch on instead of crashing. If the probe is starved, forkpty() would be
// too. (Caveat: Node uses posix_spawn while forkpty uses fork(), so a pure
// fork-only ENOMEM could slip past — but the dominant EAGAIN/EMFILE cases, which
// both share, are exactly the ones that were aborting us.)
//
// CRITICAL: this probe is *async* (execFile, not spawnSync). The synchronous
// version blocked the Electron main thread for the entire fork()+wait of a child
// — up to the 2s timeout — on EVERY pty spawn. During the agent re-attach burst
// (several `claude attach` PTYs spawned back-to-back on residency), those
// synchronous probes stacked up and froze the UI for tens of seconds, ending in
// a force-quit (a hang with no .ips and no JS trace). Awaiting an async probe
// keeps the event loop pumping while the throwaway child runs, so the window
// stays responsive no matter how many spawns are queued.
const FORK_PROBE_BIN = '/usr/bin/true';
const FORK_STARVED_ERRNOS = new Set(['EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM']);
async function forkStarvedErrno(): Promise<string | null> {
  try {
    await execFileAsync(FORK_PROBE_BIN, [], { timeout: 2000 });
    return null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // A real fork starvation surfaces as EAGAIN/EMFILE/ENFILE/ENOMEM. Anything
    // else — ENOENT (probe binary absent, e.g. non-macOS), ETIMEDOUT (the probe
    // child outran its budget), a non-zero exit — means "can't tell": fail open
    // so we never refuse a legitimate spawn on the probe's account.
    return code && FORK_STARVED_ERRNOS.has(code) ? code : null;
  }
}

// `win` is null for PTYs nobody is watching (the headless nudge below): there is
// no channel to report a refusal on, so the refusal is logged and swallowed.
function refusePty(win: BrowserWindow | null, channelId: string, message: string): false {
  if (win) {
    safeSend(win, 'terminal:data', channelId, `\r\n\x1b[31m${message}\x1b[0m\r\n`);
    safeSend(win, 'terminal:exit', channelId);
  }
  return false;
}

// True if another PTY may be spawned. On false, emits a graceful error to the
// channel (mirroring the spawn-failure path) so the renderer surfaces it
// instead of the app aborting. Async because the fork probe must not block the
// main thread (see forkStarvedErrno) — callers await it before node-pty spawn.
async function ensurePtyCapacity(win: BrowserWindow | null, channelId: string, label: string): Promise<boolean> {
  let live = livePtyCount();
  let sys = systemPtyCount();

  // Over either ceiling: reclaim before refusing. The guard used to be a dead
  // end — once the count was over the line it refused *every* subsequent spawn,
  // and since refusing frees nothing, the app could never open another terminal
  // until it was restarted. (2026-07-23: the machine sat at 453/511 ptys — only
  // 12 of them ours — and from then on every attach failed, which is what made a
  // recoverable resource squeeze look like a broken app.) Killing the PTYs that
  // are safely killable first turns the ceiling into something the app can climb
  // back down from on its own.
  if (live >= MAX_LIVE_PTYS || (sys > 0 && sys > PTMX_MAX - SYSTEM_PTY_MARGIN)) {
    const reclaimed = reapIdlePtys({ pressure: true });
    if (reclaimed > 0) {
      console.warn(`[agentsflow][pty] ${label} spawn hit the ceiling — reclaimed ${reclaimed} idle pty(s), re-checking`, { live, systemPtys: sys });
      cachedSystemPtysAt = 0; // the count just changed — don't trust the 1s cache
      live = livePtyCount();
      sys = systemPtyCount();
    }
  }

  if (live >= MAX_LIVE_PTYS) {
    console.error(`[agentsflow][pty] refusing to spawn ${label}: app PTY ceiling reached`, { live, max: MAX_LIVE_PTYS });
    return refusePty(win, channelId, `[${label} spawn refused] too many open terminals in this app (${live}/${MAX_LIVE_PTYS}). Close some sessions or shells, then retry.`);
  }
  if (sys > 0 && sys > PTMX_MAX - SYSTEM_PTY_MARGIN) {
    console.error(`[agentsflow][pty] refusing to spawn ${label}: system PTY budget nearly exhausted`, { systemPtys: sys, ptmxMax: PTMX_MAX, margin: SYSTEM_PTY_MARGIN });
    return refusePty(win, channelId, `[${label} spawn refused] the system is almost out of pseudo-terminals (${sys}/${PTMX_MAX} in use across all apps). Close some terminals here or in other apps, then retry.`);
  }
  const starved = await forkStarvedErrno();
  if (starved) {
    console.error(`[agentsflow][pty] refusing to spawn ${label}: OS cannot start a new process right now`, { errno: starved });
    return refusePty(win, channelId, `[${label} spawn refused] the system is temporarily out of resources to start a new process (${starved}). This usually clears on its own — close some sessions or other apps, then retry.`);
  }
  return true;
}

// ---------- Idle-PTY reaper ----------
// Shells and resume sessions are deliberately kept alive across renderer detach
// (instant re-attach; in-progress turns aren't aborted). Their underlying
// processes (`zsh -l`, `claude --resume`) don't self-exit, so over a long
// session they accumulate toward the OS PTY cap — which is what drove the
// SIGABRT crashes. The reaper kills the ones that have been detached *and*
// silent past a TTL: nobody's watching and nothing's happening. Resume sessions
// get a longer TTL, and "idle" requires zero output, so an actively printing
// turn is never reaped — only a quiet, detached (very likely finished) one.
//
// "Quiet" is NOT "finished" for a Claude CLI that ended its turn with work
// pending — a background Bash task parked on a watcher, a scheduled wake-up, an
// active /goal — because the TUI paints nothing while it waits for that work.
// Twice (2026-10-09 21:12 UTC, 2026-10-10 11:02 UTC) the reaper killed exactly
// such a session, 11 minutes into a wait, mid-overnight loop. So before a
// resume session is reaped its process tree is read (pty-busy.ts): a CLI with a
// `caffeinate` child or a background shell child is working and is kept, TTL or
// not, pressure or not — a working session is never a "safe" kill. MCP-server
// children alone (every session has them) do not count.
//
// For a Codex PTY the trade is strictly cheaper still: the thread runs in the
// app-server, so reaping the viewer is a DETACH and never a stop. The worst
// case is a redraw on the next open.
const SHELL_IDLE_TTL_MS = Number(process.env.AGENTSFLOW_SHELL_IDLE_TTL_MS) || 30 * 60 * 1000;
// Lowered 60 min → 10 min. A detached `claude --resume` is not a dormant handle:
// it is a full Claude TUI process that keeps its MCP servers alive, keeps a PTY
// off a system-wide budget of 511, and keeps repainting into a main-process
// buffer through a native callback on the main thread. Eighteen of them were
// live here (412/511 system PTYs in use) with nobody watching any of them. Ten
// minutes still makes "close a chat, reopen it" instant, which is the case the
// long TTL existed for; an hour only benefited a re-open the user had already
// forgotten about, and cost the whole hour in the meantime.
const RESUME_IDLE_TTL_MS = Number(process.env.AGENTSFLOW_RESUME_IDLE_TTL_MS) || 10 * 60 * 1000;
// The reaper only acts on TTLs, so its own period has to be well under the
// shortest one or a 10-minute TTL takes up to 15 minutes to fire.
const REAPER_INTERVAL_MS = Number(process.env.AGENTSFLOW_PTY_REAP_INTERVAL_MS) || 2 * 60 * 1000;
// Under pressure (a spawn is being refused right now) the TTLs collapse.
// "Detached and silent for a few minutes" is a much weaker claim than the hour
// we normally wait — but it is still a strictly safe one: nobody is watching the
// PTY and nothing has printed on it. Weighed against the alternative, which is
// refusing every terminal the user opens until they restart the app, it is the
// better trade.
const PRESSURE_SHELL_TTL_MS = 2 * 60 * 1000;
const PRESSURE_RESUME_TTL_MS = 5 * 60 * 1000;

let reaperTimer: ReturnType<typeof setInterval> | null = null;
function startPtyReaper(): void {
  if (reaperTimer) return;
  reaperTimer = setInterval(reapIdlePtys, REAPER_INTERVAL_MS);
  // Don't keep the process alive just for the reaper.
  reaperTimer.unref?.();
}

/** Kills detached, silent PTYs. Returns how many were reclaimed. */
function reapIdlePtys(opts: { pressure?: boolean } = {}): number {
  const shellTtl = opts.pressure ? PRESSURE_SHELL_TTL_MS : SHELL_IDLE_TTL_MS;
  const resumeTtl = opts.pressure ? PRESSURE_RESUME_TTL_MS : RESUME_IDLE_TTL_MS;
  const why = opts.pressure ? ' (under pty pressure)' : '';
  const now = Date.now();
  let reclaimed = 0;
  for (const [shellId, s] of Array.from(shells.entries())) {
    if (s.subscribers.size > 0 || s.detachedAt == null) continue;
    if (now - s.detachedAt < shellTtl || now - s.lastDataAt < shellTtl) continue;
    console.log(`[agentsflow][pty] reaping idle shell${why}`, { shellId, idleMs: now - s.lastDataAt });
    try { s.pty.kill(); } catch { /* ignore */ }
    shells.delete(shellId);
    reclaimed++;
  }
  for (const [sessionId, s] of Array.from(resumeSessions.entries())) {
    if (s.subscribers.size > 0 || s.detachedAt == null) continue;
    if (now - s.detachedAt < resumeTtl || now - s.lastDataAt < resumeTtl) continue;
    const work = liveWorkOf(s.pty.pid);
    if (work.length > 0) {
      console.log(`[agentsflow][pty] keeping a silent resume session: its CLI is still working${why}`, { sessionId, idleMs: now - s.lastDataAt, work });
      continue;
    }
    console.log(`[agentsflow][pty] reaping idle resume session${why}`, { sessionId, idleMs: now - s.lastDataAt });
    try { s.pty.kill(); } catch { /* ignore */ }
    resumeSessions.delete(sessionId);
    reclaimed++;
  }
  return reclaimed;
}

export async function attach(opts: {
  channelId: string;
  sessionId: string;
  cols: number;
  rows: number;
  win: BrowserWindow;
  // 'attach' — connect to a live background daemon (default, original behavior)
  // 'resume' — load a saved transcript from disk and continue interactively
  // 'codex'  — the Codex TUI attached to a thread in our app-server
  mode?: 'attach' | 'resume' | 'codex';
  // Required when mode is 'resume' or 'codex'; ignored otherwise. The directory
  // the session was originally run in, so the CLI finds the right project.
  cwd?: string;
  // Required when mode==='codex': absolute path to the app-server control
  // socket. `sessionId` is the Codex thread id in that mode.
  codexSocket?: string;
  // Fork mode (resume only): branch a copy of THIS session id instead of
  // resuming `sessionId` itself. Spawns `--resume <forkFrom> --fork-session
  // --session-id <sessionId>`, so the new transcript lands at the caller's
  // pre-assigned `sessionId`. Forking sidesteps the CLI's residency guard —
  // it works even when `forkFrom` is held by a live (or crash-looping) daemon.
  forkFrom?: string;
  // Peer awareness (resume/fork only — see attachResume). Ignored in 'attach'
  // mode, where the daemon already carries what it was spawned with.
  mcpConfigPath?: string;
  appendSystemPrompt?: string;
  // Remote peer: hostKey to run the CLI on over `ssh -tt`, and the cwd on that
  // machine for resume mode. The local PTY is then the ssh client; everything
  // above it (attach-guard, replay buffers, subscribers) is unchanged.
  host?: string;
  remoteCwd?: string;
  // connect_session overrides (resume only). The launcher is an argv prefix run
  // on the remote host before claude, already expanded by the caller.
  permissionMode?: 'bypassPermissions' | 'manual';
  tools?: string[];
  strictMcpConfig?: boolean;
  launcher?: string[];
}): Promise<string> {
  startPtyReaper();
  const mode = opts.mode ?? 'attach';
  if (mode === 'codex') {
    if (!opts.codexSocket) throw new Error('codex attach needs the app-server socket path');
    return attachResume({ ...opts, codexSocket: opts.codexSocket });
  }
  if (mode === 'resume') return attachResume(opts);

  if (!(await ensurePtyCapacity(opts.win, opts.channelId, 'pty'))) return '';
  spawnAttachViewer(opts, []);
  return '';
}

// One `claude attach` viewer on a chat channel. Respawned in place (same
// channel, same xterm) when the viewer leaves the chat — see attach-guard.ts.
// Remote (`host`): the viewer is `ssh -tt … exec claude attach <id>`; a
// re-attach asks RemoteHosts for a fresh command line, so a host that dropped
// in between fails visibly instead of spawning a dead ssh.
function spawnAttachViewer(
  opts: { channelId: string; sessionId: string; cols: number; rows: number; win: BrowserWindow; host?: string },
  reattaches: number[],
): void {
  let bin = CLAUDE_BIN;
  let args = ['attach', opts.sessionId];
  const cwd = os.homedir();
  if (opts.host) {
    const spec = getRemoteHosts()?.ptyCommand(opts.host, [claudeBinFor(opts.host), 'attach', opts.sessionId]);
    if (!spec) {
      claudeChannels.delete(opts.channelId);
      failAttach(opts.win, opts.channelId, 'remote', new Error(`host ${opts.host} is not ready`));
      return;
    }
    bin = spec.bin;
    args = spec.args;
    // The ssh argv is mostly connection options; the remote argv is what matters.
    console.log('[agentsflow][pty] spawning', { bin, host: opts.host, remoteArgs: ['attach', opts.sessionId], cols: opts.cols, rows: opts.rows, cwd, mode: 'attach' });
  } else {
    console.log('[agentsflow][pty] spawning', { bin: CLAUDE_BIN, args, cols: opts.cols, rows: opts.rows, cwd, mode: 'attach' });
  }
  let pty: IPty;
  try {
    pty = getPty().spawn(bin, args, {
      name: 'xterm-256color',
      cols: Math.max(opts.cols, 20),
      rows: Math.max(opts.rows, 5),
      cwd,
      env: env(),
    });
  } catch (err) {
    console.error('[agentsflow][pty] spawn failed', err);
    safeSend(opts.win, 'terminal:data', opts.channelId, `\r\n\x1b[31m[pty spawn failed] ${(err as Error)?.message ?? err}\x1b[0m\r\n`);
    safeSend(opts.win, 'terminal:exit', opts.channelId);
    claudeChannels.delete(opts.channelId);
    return;
  }
  console.log('[agentsflow][pty] spawn ok', { pid: pty.pid });

  const prev = claudeChannels.get(opts.channelId);
  const ch: ClaudeChannel = prev ?? { id: opts.channelId, pty, win: opts.win, sessionId: opts.sessionId };
  ch.pty = pty;
  ch.win = opts.win;
  claudeChannels.set(opts.channelId, ch);

  const watch: ScreenWatch = { inChat: false };
  // Output after the viewer left the chat, held until we know why it left.
  let held: string[] | null = null;
  let exited = false;
  // The pane moved on to a fresh viewer; this one's exit is not the pane's.
  let replaced = false;
  const current = () => claudeChannels.get(opts.channelId) === ch && ch.pty === pty;

  pty.onData(guardCb('attach onData', (data) => {
    if (held) { held.push(data); return; }
    const at = findChatExit(watch, data);
    if (at === -1) { safeSend(ch.win, 'terminal:data', opts.channelId, data); return; }
    if (at > 0) safeSend(ch.win, 'terminal:data', opts.channelId, data.slice(0, at));
    held = [data.slice(at)];
    setTimeout(guardCb('attach left-chat check', () => {
      if (exited || !current()) return;
      const now = Date.now();
      if (!allowReattach(reattaches, now)) {
        console.warn('[agentsflow][pty] attach viewer keeps leaving the chat; showing it as-is', { sessionId: opts.sessionId });
        safeSend(ch.win, 'terminal:data', opts.channelId, held!.join(''));
        held = null;
        return;
      }
      reattaches.push(now);
      console.log('[agentsflow][pty] attach viewer left the chat (agents list / Ctrl+Z); re-attaching', {
        sessionId: opts.sessionId,
        pid: pty.pid,
      });
      replaced = true;
      try { pty.kill(); } catch { /* ignore */ }
      spawnAttachViewer({ ...opts, win: ch.win, cols: pty.cols, rows: pty.rows }, reattaches);
    }), LEFT_CHAT_GRACE_MS);
  }));
  // Logged like the shell/resume exits below. Without this, an attach PTY's
  // whole lifecycle was write-only in the log — every spawn recorded, no exit
  // ever — so "88 spawns, 0 exits" read as a leak when reconstructing an
  // incident, and a *real* leak would have looked identical.
  pty.onExit(guardCb('attach onExit', (e) => {
    exited = true;
    console.log('[agentsflow][pty] attach onExit', {
      sessionId: opts.sessionId,
      pid: pty.pid,
      exitCode: e?.exitCode,
      signal: e?.signal,
      replaced,
    });
    if (replaced || !current()) return;
    if (held) safeSend(ch.win, 'terminal:data', opts.channelId, held.join(''));
    safeSend(ch.win, 'terminal:exit', opts.channelId);
    claudeChannels.delete(opts.channelId);
  }));
}

/** Live PTY/subsystem counts for the heartbeat. Cheap: no subprocess, no fds. */
export function ptyStats(): Record<string, number> {
  return {
    attachPtys: claudeChannels.size,
    resumePtys: resumeSessions.size,
    shellPtys: shells.size,
    nudgePtys: headlessPtys.size,
    systemPtys: systemPtyCount(),
    ptmxMax: PTMX_MAX,
  };
}

/** A Codex viewer that exits non-zero this soon after spawn failed to attach; nobody closed it. */
const FAILED_ATTACH_MS = 5_000;

/** Terminal output minus its escape sequences, for a message shown outside xterm. */
function plainText(data: string): string {
  return data.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[=>]/g, '').replace(/\r/g, '');
}

function failAttach(win: BrowserWindow, channelId: string, label: string, err: unknown): string {
  const message = (err as Error)?.message ?? String(err);
  console.error(`[agentsflow][pty] ${label} attach failed`, err);
  safeSend(win, 'terminal:data', channelId, `\r\n\x1b[31m[${label} attach failed] ${message}\x1b[0m\r\n`);
  safeSend(win, 'terminal:exit', channelId, message);
  return '';
}

// Persistent, subscriber-based attach for `claude --resume` and for the Codex
// TUI (`codex resume --remote`). Mirrors attachShell: spawn once per session id,
// reuse on re-attach, and return a replay buffer so a re-mounted terminal can
// reconstruct the screen. Returns '' on spawn failure.
//
// Both agents share one map because the key spaces cannot collide — a Claude
// session id comes from the CLI, a Codex thread id from the app-server — and
// because everything downstream (write/resize/detach/reap) wants exactly the
// same behaviour for both.
async function attachResume(opts: {
  channelId: string;
  sessionId: string;
  cols: number;
  rows: number;
  win: BrowserWindow;
  cwd?: string;
  forkFrom?: string;
  mcpConfigPath?: string;
  appendSystemPrompt?: string;
  // Present ⇒ this is a Codex attach: `sessionId` is a thread id, and the PTY
  // is a viewer of a thread that runs in the app-server at this socket.
  codexSocket?: string;
  // Remote peer (Claude only): run `claude --resume …` on that host over
  // `ssh -tt`, in `remoteCwd` there.
  host?: string;
  remoteCwd?: string;
  // connect_session overrides (resume only). The launcher is an argv prefix run
  // on the remote host before claude, already expanded by the caller.
  permissionMode?: 'bypassPermissions' | 'manual';
  tools?: string[];
  strictMcpConfig?: boolean;
  launcher?: string[];
}): Promise<string> {
  const isCodex = Boolean(opts.codexSocket);
  const label = isCodex ? 'codex' : 'resume';
  let sess = resumeSessions.get(opts.sessionId);

  if (!sess) {
    let bin = CLAUDE_BIN;
    if (isCodex) {
      // The CLI this thread's app-server was started with, not `codex` on PATH:
      // a global update must not reach an open chat (codex-cli.ts). The record
      // lives beside the socket.
      try { bin = (await pinnedCodexCli(path.dirname(opts.codexSocket!))).bin; }
      catch (err) { return failAttach(opts.win, opts.channelId, label, err); }
    }
    let args = isCodex ? codexResumeArgs(opts.sessionId, opts.codexSocket!) : buildResumeArgs(opts);
    let cwd = opts.cwd || os.homedir();
    if (opts.host && !isCodex) {
      const remoteArgs = args;
      const spec = getRemoteHosts()?.ptyCommand(opts.host, [...(opts.launcher ?? []), claudeBinFor(opts.host), ...remoteArgs], { cwd: opts.remoteCwd });
      if (!spec) return failAttach(opts.win, opts.channelId, 'remote', new Error(`host ${opts.host} is not ready`));
      bin = spec.bin;
      args = spec.args;
      // The local end is just the ssh client; the remote cwd is set by the
      // remote command line itself.
      cwd = os.homedir();
      // Log the remote argv redacted: the ssh argv embeds the whole remote
      // command, system prompt included (see the log-storm freeze).
      console.log(`[agentsflow][pty] spawning ${label}`, { bin, host: opts.host, remoteArgs: redactResumeArgs(remoteArgs), launcher: opts.launcher, remoteCwd: opts.remoteCwd, cols: opts.cols, rows: opts.rows });
    } else {
      console.log(`[agentsflow][pty] spawning ${label}`, { bin, args: redactResumeArgs(args), cwd, cols: opts.cols, rows: opts.rows });
      // A provider-routed peer's key would otherwise stop the chat on an approval prompt.
      if (!isCodex) approvePeerApiKey([cwd]);
    }
    if (!(await ensurePtyCapacity(opts.win, opts.channelId, label))) return '';
    let pty: IPty;
    try {
      pty = getPty().spawn(bin, args, {
        name: 'xterm-256color',
        cols: Math.max(opts.cols, 20),
        rows: Math.max(opts.rows, 5),
        cwd,
        env: isCodex ? codexEnv() : env(),
      });
    } catch (err) {
      return failAttach(opts.win, opts.channelId, label, err);
    }
    console.log(`[agentsflow][pty] ${label} spawn ok`, { sessionId: opts.sessionId, pid: pty.pid });
    const spawnedAt = Date.now();

    const newSess: ResumeSession = {
      sessionId: opts.sessionId,
      pty,
      isCodex,
      buffer: [],
      bufferBytes: 0,
      trimmed: false,
      subscribers: new Map(),
      lastDataAt: Date.now(),
      detachedAt: null,
    };
    resumeSessions.set(opts.sessionId, newSess);
    sess = newSess;

    // Both callbacks check that the session under this id is still OURS: a
    // Codex TUI is killed on its last detach, and the next open — possibly
    // before that process has reported its exit — spawns a fresh one under the
    // same thread id. The old process's trailing output and exit must not land
    // on the new session's viewers.
    pty.onData(guardCb(`${label} onData`, (data) => {
      const s = resumeSessions.get(opts.sessionId);
      if (!s || s.pty !== pty) return;
      s.lastDataAt = Date.now();
      appendBuffer(s, data, RESUME_BUFFER_MAX_BYTES);
      for (const sub of s.subscribers.values()) {
        safeSend(sub.win, 'terminal:data', sub.channelId, data);
      }
    }));
    pty.onExit(guardCb(`${label} onExit`, (e) => {
      console.log(`[agentsflow][pty] ${label} onExit`, { sessionId: opts.sessionId, pid: pty.pid, exitCode: e.exitCode, signal: e.signal });
      const s = resumeSessions.get(opts.sessionId);
      if (!s || s.pty !== pty) return;
      // A viewer that dies at once never attached: say so, with what it printed,
      // instead of the pane's "closing only detaches the view".
      let reason = isCodex && e.exitCode !== 0 && Date.now() - spawnedAt < FAILED_ATTACH_MS
        ? `Codex could not attach (${bin} exited ${e.exitCode}).\n${plainText(replayText(s)).slice(-600)}`.trim()
        : undefined;
      // A connect_session lock wrapper exits 75 when the session is busy remotely.
      if (reason === undefined) reason = launcherExitReason(e.exitCode, opts.launcher, plainText(replayText(s)).slice(-400));
      for (const sub of s.subscribers.values()) {
        safeSend(sub.win, 'terminal:exit', sub.channelId, reason);
        resumeChannelToSessionId.delete(sub.channelId);
      }
      resumeSessions.delete(opts.sessionId);
    }));
  } else {
    // Re-attaching to a running session — resize to the new viewer's geometry,
    // which also nudges the TUI to redraw the current screen.
    try {
      sess.pty.resize(Math.max(opts.cols, 20), Math.max(opts.rows, 5));
    } catch {
      // ignore
    }
  }

  sess.subscribers.set(opts.channelId, { channelId: opts.channelId, win: opts.win });
  sess.detachedAt = null;
  resumeChannelToSessionId.set(opts.channelId, opts.sessionId);

  // Replay buffer is written by the renderer after its data listener is wired.
  return replayText(sess);
}

// ---------- Shells: one PTY per shellId, survives renderer detach ----------

interface ShellSubscriber { channelId: string; win: BrowserWindow; }
interface ShellState extends ReplayBuffer {
  shellId: string;
  pty: IPty;
  cwd: string;
  subscribers: Map<string, ShellSubscriber>;
  lastDataAt: number;            // last time the PTY produced output
  detachedAt: number | null;     // when the last subscriber left (null while watched)
}
const shells = new Map<string, ShellState>();
const shellChannelToShellId = new Map<string, string>();

const SHELL_BUFFER_MAX_BYTES = 256 * 1024;
// Resume sessions get a much larger replay cap than shells. On re-attach, xterm
// is rebuilt entirely from this buffer (there's no fresh reprint like a cold
// `claude --resume`), so the cap is the ceiling on how far back you can scroll.
// A full Claude transcript reprint — ANSI colors, box-drawing, tool output,
// in-place repaints — easily blows past 256 KB, which used to evict the top of
// the conversation and leave the terminal unable to scroll to it. Resume ptys
// are few and user-opened (unlike chatty shells), so the memory trade-off is
// cheap. ~4 MB comfortably holds a reprint within xterm's 10 000-line window.
const RESUME_BUFFER_MAX_BYTES = Number(process.env.AGENTSFLOW_RESUME_BUFFER_MAX_BYTES) || 4 * 1024 * 1024;

// A command to run automatically the first time a given shell is spawned. Used
// by the account-add flow, which must open a terminal *and* start the one-time
// `claude auth login` inside it. Registered before the renderer attaches, and
// written on spawn — so it can't race the user's own typing or a subscriber.
const pendingShellCommands = new Map<string, string>();

/** Queue `command` to run when shell `shellId` is next spawned (one-shot). */
export function queueShellCommand(shellId: string, command: string): void {
  pendingShellCommands.set(shellId, command);
}

export function cancelShellCommand(shellId: string): void {
  pendingShellCommands.delete(shellId);
}

export async function attachShell(opts: {
  shellId: string;
  channelId: string;
  cwd: string;
  cols: number;
  rows: number;
  win: BrowserWindow;
  // Remote peer: open a login zsh on that host (in `cwd` there) over `ssh -tt`.
  host?: string;
}): Promise<string> {
  startPtyReaper();
  let shell = shells.get(opts.shellId);

  if (!shell) {
    let shellBin = process.env.SHELL || '/bin/zsh';
    let shellArgs = ['-l'];
    let spawnCwd = opts.cwd;
    if (opts.host) {
      const spec = getRemoteHosts()?.ptyCommand(opts.host, ['/bin/zsh', '-l'], { cwd: opts.cwd });
      if (!spec) {
        const message = `host ${opts.host} is not ready`;
        console.error('[agentsflow][pty] remote shell unavailable', { shellId: opts.shellId, host: opts.host });
        safeSend(opts.win, 'terminal:data', opts.channelId, `\r\n\x1b[31m[shell spawn failed] ${message}\x1b[0m\r\n`);
        safeSend(opts.win, 'terminal:exit', opts.channelId);
        return '';
      }
      shellBin = spec.bin;
      shellArgs = spec.args;
      // `opts.cwd` is a path on the remote host; the ssh client runs from home.
      spawnCwd = os.homedir();
      console.log('[agentsflow][pty] spawning shell', { shellId: opts.shellId, host: opts.host, shell: '/bin/zsh', remoteCwd: opts.cwd, cols: opts.cols, rows: opts.rows });
    } else {
      console.log('[agentsflow][pty] spawning shell', { shellId: opts.shellId, shell: shellBin, cwd: opts.cwd, cols: opts.cols, rows: opts.rows });
    }
    if (!(await ensurePtyCapacity(opts.win, opts.channelId, 'shell'))) return '';
    let pty: IPty;
    try {
      pty = getPty().spawn(shellBin, shellArgs, {
        name: 'xterm-256color',
        cols: Math.max(opts.cols, 20),
        rows: Math.max(opts.rows, 5),
        cwd: spawnCwd,
        env: env(),
      });
    } catch (err) {
      console.error('[agentsflow][pty] shell spawn failed', err);
      safeSend(opts.win, 'terminal:data', opts.channelId, `\r\n\x1b[31m[shell spawn failed] ${(err as Error)?.message ?? err}\x1b[0m\r\n`);
      safeSend(opts.win, 'terminal:exit', opts.channelId);
      return '';
    }
    console.log('[agentsflow][pty] shell spawn ok', { shellId: opts.shellId, pid: pty.pid });

    const newShell: ShellState = {
      shellId: opts.shellId,
      pty,
      cwd: opts.cwd,
      buffer: [],
      bufferBytes: 0,
      trimmed: false,
      subscribers: new Map(),
      lastDataAt: Date.now(),
      detachedAt: null,
    };
    shells.set(opts.shellId, newShell);
    shell = newShell;

    pty.onData(guardCb('shell onData', (data) => {
      const s = shells.get(opts.shellId);
      if (!s) return;
      s.lastDataAt = Date.now();
      appendBuffer(s, data, SHELL_BUFFER_MAX_BYTES);
      for (const sub of s.subscribers.values()) {
        safeSend(sub.win, 'terminal:data', sub.channelId, data);
      }
    }));
    // One-shot startup command (account login). Written after the handlers are
    // wired so its output is captured in the replay buffer like anything else.
    const queued = pendingShellCommands.get(opts.shellId);
    if (queued) {
      pendingShellCommands.delete(opts.shellId);
      try {
        pty.write(`${queued}\r`);
      } catch (err) {
        console.warn('[agentsflow][pty] queued shell command failed to write', (err as Error)?.message ?? err);
      }
    }

    pty.onExit(guardCb('shell onExit', (e) => {
      console.log('[agentsflow][pty] shell onExit', { shellId: opts.shellId, exitCode: e.exitCode, signal: e.signal });
      const s = shells.get(opts.shellId);
      if (!s) return;
      for (const sub of s.subscribers.values()) {
        safeSend(sub.win, 'terminal:exit', sub.channelId);
        shellChannelToShellId.delete(sub.channelId);
      }
      shells.delete(opts.shellId);
    }));
  } else {
    // Re-attaching to an existing shell — resize PTY to the new viewer's geometry.
    try {
      shell.pty.resize(Math.max(opts.cols, 20), Math.max(opts.rows, 5));
    } catch {
      // ignore
    }
  }

  shell.subscribers.set(opts.channelId, { channelId: opts.channelId, win: opts.win });
  shell.detachedAt = null;
  shellChannelToShellId.set(opts.channelId, opts.shellId);

  // Return the replay buffer to the caller so the renderer can write it AFTER
  // it has registered its `terminal:data` listener. Sending the replay through
  // the data IPC here would race the listener registration and get dropped.
  return replayText(shell);
}

export function listShellIds(): string[] {
  return Array.from(shells.keys());
}

// True if this app already holds a live `claude --resume` PTY for the session.
// term:attach checks this FIRST: an in-app resume registers itself in
// `claude agents` as an "interactive" session, so consulting daemon residency
// would misroute the re-attach to a `claude attach` viewer of our own child
// instead of re-subscribing to the PTY we already own.
export function hasResumeSession(sessionId: string): boolean {
  return !!sessionId && resumeSessions.has(sessionId);
}

// True if a Claude session is currently being watched in the app — either an
// `attach` viewer or a live `resume` session. The daemon reaper uses this to
// avoid stopping a daemon the user is actively looking at.
export function hasLiveViewer(sessionId: string): boolean {
  if (!sessionId) return false;
  if (resumeSessions.has(sessionId)) return true;
  for (const ch of claudeChannels.values()) {
    if (ch.sessionId === sessionId) return true;
  }
  return false;
}

// ---------- Typing into a session nobody is watching ----------
// The account pool can take a walled agent's account away and give it a fresh
// one, but the agent doesn't retry on its own — it has already ended its turn
// on "You've hit your session limit". Something has to send the next message,
// and the CLI offers no headless way to do it (`claude agents` manages
// sessions; it cannot post to one). So we do exactly what a person does: open
// the session and type.
//
// Two paths, because the app may already have the session open:
//   • a live in-app PTY (an open chat, or a `--resume` we own) → write into it,
//     costing nothing and appearing in the terminal the user is looking at;
//   • otherwise a throwaway `claude attach` PTY, closed as soon as the message
//     is in. The daemon keeps running either way — an attach viewer is just a
//     viewer.

// `claude attach` replays the transcript before it accepts input, so we wait
// for the output to go quiet rather than guessing a fixed delay — a 90 MB
// transcript takes a lot longer to replay than an empty one. The floor matters
// as much as the quiet window: the TUI emits its opening burst, then goes
// silent while it finishes wiring up input, and typing into that gap is exactly
// how a keystroke gets dropped.
const NUDGE_QUIET_MS = 1500;
const NUDGE_SETTLE_MIN_MS = 4000;
const NUDGE_SETTLE_MAX_MS = 30_000;
// Enter goes separately from the text: a single write of "continue\r" can land
// as a bracketed paste, where the \r becomes a newline in the composer rather
// than a submit — the message would sit there typed but never sent.
const NUDGE_SUBMIT_DELAY_MS = 750;
// How long to wait for proof the turn was accepted before trying again.
const NUDGE_CONFIRM_MS = 12_000;
// Let the daemon read the submitted turn before the viewer goes away.
const NUDGE_DRAIN_MS = 2000;

export type NudgeResult =
  | { ok: true; via: 'open-chat' | 'headless' }
  | { ok: false; error: string };

/**
 * Send `text` to a Claude session as a user turn, with or without a viewer.
 *
 * `sessionId` is the full id (used to find a PTY this app already holds);
 * `attachId` is the daemon short id `claude attach` wants.
 *
 * `verify` is what makes this trustworthy rather than hopeful. Driving a TUI
 * through a PTY is a timing bet, and it loses: measured against a live daemon,
 * the text reached the composer and the Enter that followed 250 ms later did
 * nothing — the call reported success and the session sat there with a message
 * typed and unsent, which for an unattended rescue is worse than a clean
 * failure. So the caller supplies a check for "the turn actually landed", and
 * this retries — Enter first, since the likeliest state is text sitting in the
 * composer — until it is satisfied or out of attempts.
 */
export async function sendToSession(opts: {
  sessionId: string;
  attachId: string;
  text: string;
  /** True once the message is visibly accepted. Polled; must be cheap. */
  verify?: () => boolean;
  /** Raw keystrokes written as-is (no submit, no verify) — e.g. '\r' to confirm an open dialog. Replaces `text`. */
  keys?: string;
}): Promise<NudgeResult> {
  const text = opts.text.trim();
  if (!text && !opts.keys) return { ok: false, error: 'nothing to send' };

  // 1) A PTY we already own — the chat is open, or a resume session is live.
  const existing = findLivePtyForSession(opts.sessionId);
  if (existing) {
    try {
      const landed = opts.keys ? (existing.write(opts.keys), true) : await typeAndConfirm(existing, text, opts.verify);
      if (!landed) return { ok: false, error: 'the open session did not accept the message' };
      console.log('[agentsflow][nudge] sent through the open session', { sessionId: opts.sessionId, text });
      return { ok: true, via: 'open-chat' };
    } catch (err) {
      return { ok: false, error: `writing to the open session failed: ${(err as Error)?.message ?? err}` };
    }
  }

  // 2) Headless attach.
  if (!opts.attachId) return { ok: false, error: 'no daemon id to attach to' };
  if (!(await ensurePtyCapacity(null, '', 'nudge'))) {
    return { ok: false, error: 'no PTY capacity to open the session' };
  }

  let pty: IPty;
  try {
    pty = getPty().spawn(CLAUDE_BIN, ['attach', opts.attachId], {
      name: 'xterm-256color',
      cols: 120,
      rows: 40,
      cwd: os.homedir(),
      env: env(),
    });
  } catch (err) {
    return { ok: false, error: `could not open the session: ${(err as Error)?.message ?? err}` };
  }
  headlessPtys.add(pty);
  console.log('[agentsflow][nudge] opened a headless viewer', { attachId: opts.attachId, pid: pty.pid });

  let lastDataAt = Date.now();
  let sawData = false;
  let exited = false;
  pty.onData(guardCb('nudge onData', () => { lastDataAt = Date.now(); sawData = true; }));
  pty.onExit(guardCb('nudge onExit', () => { exited = true; headlessPtys.delete(pty); }));

  const startedAt = Date.now();
  while (!exited && Date.now() - startedAt < NUDGE_SETTLE_MAX_MS) {
    const settled = sawData && Date.now() - lastDataAt > NUDGE_QUIET_MS;
    if (settled && Date.now() - startedAt > NUDGE_SETTLE_MIN_MS) break;
    await delay(200);
  }
  // An attach that exits on its own found no daemon to attach to — the session
  // is cold. Resuming it would be a different (and much heavier) operation, so
  // say so rather than pretending the message went anywhere.
  if (exited) {
    headlessPtys.delete(pty);
    return { ok: false, error: 'the session is no longer running (attach exited)' };
  }
  if (!sawData) {
    killHeadless(pty);
    return { ok: false, error: 'the session never opened (no output from attach)' };
  }

  let landed: boolean;
  try {
    landed = opts.keys ? (pty.write(opts.keys), true) : await typeAndConfirm(pty, text, opts.verify);
  } catch (err) {
    killHeadless(pty);
    return { ok: false, error: `typing into the session failed: ${(err as Error)?.message ?? err}` };
  }
  await delay(NUDGE_DRAIN_MS);
  killHeadless(pty);
  if (!landed) return { ok: false, error: 'the session did not accept the message' };
  console.log('[agentsflow][nudge] sent through a headless viewer', { attachId: opts.attachId, text });
  return { ok: true, via: 'headless' };
}

/**
 * Type, submit, and make sure it took. Without a `verify` there is nothing to
 * check against, so the first attempt is taken on trust — the callers that care
 * (limit-watch) always pass one.
 */
async function typeAndConfirm(p: IPty, text: string, verify?: () => boolean): Promise<boolean> {
  p.write(text);
  await delay(NUDGE_SUBMIT_DELAY_MS);
  p.write('\r');
  if (!verify) { await delay(NUDGE_SUBMIT_DELAY_MS); return true; }
  if (await waitFor(verify, NUDGE_CONFIRM_MS)) return true;

  // Most likely state: the text is sitting in the composer and only the submit
  // was lost. A bare Enter sends it; on an empty composer it does nothing.
  console.warn('[agentsflow][nudge] no turn appeared — pressing enter again');
  p.write('\r');
  if (await waitFor(verify, NUDGE_CONFIRM_MS)) return true;

  // Otherwise the keystrokes never arrived at all. Retype from scratch.
  console.warn('[agentsflow][nudge] still nothing — retyping the message');
  p.write(text);
  await delay(NUDGE_SUBMIT_DELAY_MS);
  p.write('\r');
  return waitFor(verify, NUDGE_CONFIRM_MS);
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try { if (predicate()) return true; } catch { /* treat a throwing check as "not yet" */ }
    await delay(400);
  }
  return false;
}

function findLivePtyForSession(sessionId: string): IPty | null {
  if (!sessionId) return null;
  const resume = resumeSessions.get(sessionId);
  if (resume) return resume.pty;
  for (const ch of claudeChannels.values()) {
    if (ch.sessionId === sessionId) return ch.pty;
  }
  return null;
}

function killHeadless(p: IPty): void {
  headlessPtys.delete(p);
  try { p.kill(); } catch { /* already gone */ }
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => { setTimeout(r, ms); });
}

export function killShell(shellId: string): void {
  const s = shells.get(shellId);
  if (!s) return;
  try { s.pty.kill(); } catch { /* ignore */ }
  // onExit handler will clean up subscribers + map entries.
}

// ---------- Shared per-channel API ----------

export function write(channelId: string, data: string): void {
  const cc = claudeChannels.get(channelId);
  if (cc) { cc.pty.write(data); return; }
  const rsid = resumeChannelToSessionId.get(channelId);
  if (rsid) { resumeSessions.get(rsid)?.pty.write(data); return; }
  const sid = shellChannelToShellId.get(channelId);
  if (!sid) return;
  shells.get(sid)?.pty.write(data);
}

export function resize(channelId: string, cols: number, rows: number): void {
  try {
    const cc = claudeChannels.get(channelId);
    if (cc) { cc.pty.resize(Math.max(cols, 20), Math.max(rows, 5)); return; }
    const rsid = resumeChannelToSessionId.get(channelId);
    if (rsid) { resumeSessions.get(rsid)?.pty.resize(Math.max(cols, 20), Math.max(rows, 5)); return; }
    const sid = shellChannelToShellId.get(channelId);
    if (!sid) return;
    shells.get(sid)?.pty.resize(Math.max(cols, 20), Math.max(rows, 5));
  } catch {
    // ignore
  }
}

/** True while a Codex chat pane is open: restarting the app-server would close it. */
export function hasCodexViewers(): boolean {
  for (const s of resumeSessions.values()) if (s.isCodex && s.subscribers.size > 0) return true;
  return false;
}

export function detach(channelId: string): void {
  // Claude attach-mode viewer: kill the PTY (the daemon keeps running).
  const cc = claudeChannels.get(channelId);
  if (cc) {
    try { cc.pty.kill(); } catch { /* ignore */ }
    claudeChannels.delete(channelId);
    return;
  }
  // Resume session (Claude `--resume`, or the Codex TUI): just unsubscribe —
  // the agent keeps running (in the PTY for Claude, in the app-server for
  // Codex) so the in-progress turn isn't aborted by detaching the view.
  const rsid = resumeChannelToSessionId.get(channelId);
  if (rsid) {
    const rs = resumeSessions.get(rsid);
    rs?.subscribers.delete(channelId);
    resumeChannelToSessionId.delete(channelId);
    if (rs && rs.subscribers.size === 0) {
      // Codex: the last viewer leaving ends the TUI. Keeping it warm for an
      // instant re-open is what blanked the chat (2026-09-14): a working
      // thread's status line repaints ~10×/s, so within the hour the replay
      // buffer hits its cap and evicts its head — which is the history the
      // TUI printed once, on spawn, and never again. The re-open then replayed
      // an hour of spinner frames drawn for the old geometry, opening on a
      // torn escape sequence ("5;49m" top-left) over an otherwise empty pane.
      // A fresh `codex resume` re-renders the whole thread at the current size
      // in about a second, and the kill is a pure detach (probe E4): the turn
      // runs on in the app-server. The history a second viewer joins from is
      // still the replay buffer, so that path is unchanged.
      if (rs.isCodex) {
        console.log('[agentsflow][pty] codex viewer closed — ending the TUI', { sessionId: rsid, pid: rs.pty.pid });
        resumeSessions.delete(rsid);
        try { rs.pty.kill(); } catch { /* ignore */ }
        return;
      }
      // Last viewer gone — start the idle clock so the reaper can reclaim the PTY.
      rs.detachedAt = Date.now();
    }
    return;
  }
  // Shell: just unsubscribe — PTY stays alive for future re-attach.
  const sid = shellChannelToShellId.get(channelId);
  if (!sid) return;
  const s = shells.get(sid);
  s?.subscribers.delete(channelId);
  shellChannelToShellId.delete(channelId);
  if (s && s.subscribers.size === 0) s.detachedAt = Date.now();
}

export function detachAll(): void {
  for (const id of Array.from(claudeChannels.keys())) {
    const cc = claudeChannels.get(id);
    if (cc) { try { cc.pty.kill(); } catch { /* ignore */ } claudeChannels.delete(id); }
  }
  for (const sid of Array.from(resumeSessions.keys())) {
    const s = resumeSessions.get(sid);
    if (s) { try { s.pty.kill(); } catch { /* ignore */ } resumeSessions.delete(sid); }
  }
  for (const id of Array.from(shells.keys())) killShell(id);
}
