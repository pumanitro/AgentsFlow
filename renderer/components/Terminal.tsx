import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/ipc';
import { createPathLinkProvider } from '../lib/path-links';
import { cleanTerminalCopy, cleanOsc52Copy, type CopyRow } from '../../shared/terminal-copy';
import { decodeOsc52 } from '../../shared/terminal-osc52';
import type { RemoteHostStatus } from '../../shared/types';
import { splitReplay } from '../../shared/replay-chunks';
import { chatOpenReport, FIRST_DATA_WAIT_MS } from '../../shared/chat-open';
import { capLiveRegion } from '../../shared/xterm-live-region';

interface Props {
  conversationId?: string;
  // The chat runs on another machine: ⌘V / Ctrl+V paste goes through main so an
  // image on THIS Mac's clipboard reaches the remote Claude (see pasteIntoRemoteChat).
  remote?: boolean;
  // Short machine name for the "Connecting to …" overlay shown while a remote
  // chat waits for its host.
  remoteHostLabel?: string;
  // The host's key, so that overlay can show why the link is not up yet.
  remoteHostKey?: string;
  shellId?: string;
  shellCwd?: string;
  // Directory that relative paths in the terminal output are resolved against
  // when turning them into clickable "reveal in Finder" links. For a chat pane
  // this is the conversation's directory; for a shell it's the shell's cwd.
  baseDir?: string;
  /** `reason` is set only when the terminal never came up (a failed attach). */
  onExit?: (reason?: string) => void;
  // Controls whether the terminal grabs focus on mount and refocuses on window
  // focus. Shells pass false so they never steal focus from the chat/file pane.
  autoFocus?: boolean;
  // Hold the view at the bottom while the attached chat streams its history in,
  // so opening lands on the latest output. Used for Codex chats — see pinToBottom.
  followOnOpen?: boolean;
}

// Private xterm 5.3 internals, reached for at teardown — see disposeTerm below.
interface XtermViewport {
  _refreshAnimationFrame: number | null;
  _innerRefresh: () => void;
  syncScrollArea: (immediate?: boolean) => void;
}

export default function Terminal({ conversationId, remote = false, remoteHostLabel, remoteHostKey, shellId, shellCwd, baseDir, onExit, autoFocus = true, followOnOpen = false }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  // Read fresh inside the link provider so a later prop change is picked up
  // without rebuilding the xterm instance.
  const baseDirRef = useRef<string | undefined>(baseDir);
  const remoteRef = useRef(remote);
  remoteRef.current = remote;
  baseDirRef.current = baseDir ?? shellCwd;
  const cleanupRef = useRef<(() => void) | null>(null);
  const termFocusRef = useRef<() => void>(() => {});
  const [termGen, setTermGen] = useState(0);
  // True while a remote chat's attach is waiting for its host to connect.
  const [connecting, setConnecting] = useState(false);
  // Why the remote host is not reachable yet, in its own words; null while fine.
  const [linkError, setLinkError] = useState<string | null>(null);
  useEffect(() => {
    if (!connecting || !remoteHostKey) { setLinkError(null); return; }
    const a = api();
    let alive = true;
    const apply = (hosts: RemoteHostStatus[]) => {
      const h = hosts.find((x) => x.hostKey === remoteHostKey);
      if (alive) setLinkError(h && h.state !== 'ready' && h.error ? h.error : null);
    };
    a.listRemoteHosts?.().then(apply).catch(() => undefined);
    const off = a.onRemoteHostsUpdated?.(apply);
    return () => { alive = false; off?.(); };
  }, [connecting, remoteHostKey]);
  const onExitRef = useRef<typeof onExit>(onExit);
  onExitRef.current = onExit;
  const followOnOpenRef = useRef(followOnOpen);
  followOnOpenRef.current = followOnOpen;


  useEffect(() => {
    let disposed = false;
    let channelId: string | null = null;
    let off: Array<() => void> = [];
    let detach: (() => void) | null = null;

    (async () => {
      // How long this chat open took, phase by phase; sent once to main for the perf log.
      const tStart = performance.now();
      let tImported = tStart;
      let tAttachStart = tStart;
      let tAttachEnd = tStart;
      let firstDataAt: number | null = null;
      let replayDone: { start: number | null; end: number | null; chunks: number } | null = null;
      let replayLength = 0;
      let reportSent = false;
      let reportTimer: number | null = null;
      const maybeReport = (timedOut: boolean) => {
        if (reportSent || disposed || !conversationId || shellId || !replayDone) return;
        if (firstDataAt === null && !timedOut) {
          // Live output may never come (an idle chat), so report without it after a while.
          if (reportTimer === null) reportTimer = window.setTimeout(() => maybeReport(true), FIRST_DATA_WAIT_MS);
          return;
        }
        reportSent = true;
        if (reportTimer !== null) { clearTimeout(reportTimer); reportTimer = null; }
        const marks = {
          start: tStart, imported: tImported, attachStart: tAttachStart, attachEnd: tAttachEnd,
          replayStart: replayDone.start, replayEnd: replayDone.end, firstData: firstDataAt,
        };
        try { api().reportChatOpen?.(chatOpenReport(conversationId, marks, replayLength, replayDone.chunks)); } catch { /* timing is best-effort */ }
      };
      let xtermMod, fitMod, linksMod;
      try {
        xtermMod = await import('xterm');
        fitMod = await import('xterm-addon-fit');
        linksMod = await import('xterm-addon-web-links');
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('[agentsflow] failed to import xterm modules', err);
        return;
      }
      tImported = performance.now();
      if (disposed || !containerRef.current) return;

      // Open every terminal link in the system browser by handing the REAL url
      // to window.open(url, '_blank'). The main process's setWindowOpenHandler
      // forwards http(s)/mailto urls to shell.openExternal and then denies the
      // popup, so no stray BrowserWindow appears.
      //
      // We must supply this explicitly for BOTH link kinds because both of
      // xterm's built-in handlers are broken under our deny-by-default open
      // handler: they call window.open() with NO url and only afterwards set
      // newWindow.location.href = uri. Since the open is denied, window.open()
      // returns null and the url (never passed to the main process) is dropped
      // — the link silently never opens. The OSC 8 handler additionally pops a
      // "WARNING: this link could be dangerous" confirm() first; routing it
      // through our handler replaces that default entirely, so the dialog and
      // the dead no-op both go away.
      const openLink = (_event: MouseEvent, uri: string) => {
        // The page may not navigate to file:, so main opens those.
        if (/^(file:|\/)/i.test(uri)) {
          api().openFileLink?.(uri, remoteRef.current)
            .catch((err) => console.error('[agentsflow] openFileLink failed', err));
          return;
        }
        if (!/^(https?:|mailto:)/i.test(uri)) return;
        window.open(uri, '_blank', 'noopener,noreferrer');
      };

      const term = new xtermMod.Terminal({
        // OSC 8 hyperlinks (e.g. a GitHub PR rendered as a clickable label).
        // Without allowNonHttpProtocols xterm never makes a file: link clickable;
        // openLink decides which schemes do anything.
        linkHandler: { activate: openLink, allowNonHttpProtocols: true },
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: 13,
        cursorBlink: true,
        scrollback: 10000,
        scrollOnUserInput: true,
        // Treat the macOS Option key as Meta so ⌥+Backspace / ⌥+← send the
        // word-delete / word-move escape sequences (ESC-prefixed) that zsh
        // expects. Without this, xterm uses Option as a dead/compose key and
        // injects stray characters instead, leaving the line in a state where
        // normal Backspace can't cleanly remove them.
        macOptionIsMeta: true,
        // `claude attach` turns on mouse tracking, so a plain drag goes to the
        // TUI. ⌥+drag still makes a native xterm selection that ⌘C copies.
        macOptionClickForcesSelection: true,
        theme: {
          background: '#0f1115',
          foreground: '#e6e8ee',
          cursor: '#ff7847',
          black: '#0f1115',
          brightBlack: '#5b6478',
          red: '#ef4444',
          green: '#4ade80',
          yellow: '#fbbf24',
          blue: '#60a5fa',
          magenta: '#c084fc',
          cyan: '#22d3ee',
          white: '#e6e8ee',
          brightRed: '#ff7b86',
          brightGreen: '#86efac',
          brightYellow: '#fde68a',
          brightBlue: '#93c5fd',
          brightMagenta: '#d8b4fe',
          brightCyan: '#67e8f9',
          brightWhite: '#ffffff',
        },
      });

      const fit = new fitMod.FitAddon();
      term.loadAddon(fit);
      // Plain-text URLs detected in the output. Same handler so both link
      // kinds funnel through shell.openExternal instead of window.open()'s
      // urlless no-op.
      term.loadAddon(new linksMod.WebLinksAddon(openLink));

      // Filesystem paths in the output → click to reveal in Finder. Only paths
      // that actually exist on disk (resolved via the main process) light up.
      const pathLinks = term.registerLinkProvider(
        createPathLinkProvider(term, {
          getBaseDir: () => baseDirRef.current ?? null,
          probe: (dir, token) => api().probePath(dir, token),
          reveal: (absPath) => {
            api()
              .revealInFinder(absPath)
              .catch((err) => console.error('[agentsflow] revealInFinder failed', err));
          },
        }),
      );

      term.open(containerRef.current);
      fit.fit();

      // Tearing a terminal down is not just term.dispose(). xterm 5.3's Viewport
      // schedules _innerRefresh() through requestAnimationFrame (Viewport._refresh)
      // and never cancels that frame when the terminal is disposed — it is the one
      // frame scheduler in the library that doesn't (RenderDebouncer.dispose(), for
      // instance, cancels its own). The stale frame then reads
      // this._renderService.dimensions, a getter that dereferences a
      // MutableDisposable which reports `value === undefined` once disposed, and so
      // throws "Cannot read properties of undefined (reading 'dimensions')" from
      // inside a rAF callback — where no try/catch of ours can reach it, leaving it
      // an unhandled renderer error that takes the window down. Unmounting while
      // output is streaming leaves exactly such a frame pending (each write syncs the
      // scroll area, which calls _refresh), so switching away from a busy agent's
      // terminal triggers it.
      //
      // Cancel the frame xterm forgot, and no-op the two methods that read
      // .dimensions: the Viewport also schedules callbacks we hold no handle for (a
      // setTimeout(syncScrollArea) in its constructor, an rAF in reset()), and a
      // terminal being destroyed loses nothing by skipping a refresh.
      const disposeTerm = () => {
        const viewport = (term as unknown as { _core?: { viewport?: XtermViewport } })._core?.viewport;
        if (viewport) {
          if (typeof viewport._refreshAnimationFrame === 'number') {
            window.cancelAnimationFrame(viewport._refreshAnimationFrame);
            viewport._refreshAnimationFrame = null;
          }
          viewport._innerRefresh = () => {};
          viewport.syncScrollArea = () => {};
        } else {
          // eslint-disable-next-line no-console
          console.warn('[agentsflow] xterm viewport internals missing — dispose-race guard inactive');
        }
        term.dispose();
      };
      // Claim the teardown now rather than after the async attach below: an unmount
      // landing while attachTerminal is still in flight would otherwise find detach
      // still null and leak this terminal, its DOM and its renderer for the life of
      // the window.
      detach = disposeTerm;

      // The first fit() can run before the monospace web font has finished
      // loading. xterm then measures the character cell with a fallback font and
      // locks in the wrong cols/rows; once the real font loads, glyphs render
      // against a mismatched grid (text looks clipped/"missing") and mouse
      // selection maps to the wrong cells. Refit after the layout settles and
      // again once fonts are ready so the grid matches the rendered glyphs.
      // This is what a manual window resize / reattach was implicitly fixing.
      const refit = () => {
        if (disposed) return;
        try {
          fit.fit();
          if (channelId) api().resizeTerminal(channelId, term.cols, term.rows);
        } catch {}
      };
      requestAnimationFrame(refit);
      const fontsApi = (document as Document & { fonts?: { ready?: Promise<unknown> } }).fonts;
      fontsApi?.ready?.then(refit).catch(() => undefined);


      const focusTerm = () => { try { term.focus(); } catch {} };
      termFocusRef.current = focusTerm;
      setTermGen((g) => g + 1);
      const onContainerMouseDown = () => focusTerm();
      containerRef.current.addEventListener('mousedown', onContainerMouseDown);

      // The canvas renderer publishes nothing to the macOS accessibility tree —
      // the only AX node a terminal exposes is xterm's hidden helper textarea,
      // which is empty except in the instant after a paste. Dictation tools
      // (Wispr Flow) therefore see an editable-but-empty text field and collect
      // no vocabulary from what is on screen, so terminal-specific words get
      // transcribed as whatever the generic language model prefers.
      //
      // screenReaderMode makes xterm mirror the viewport into real DOM text
      // that Chromium then publishes over AX. It rebuilds a <div> per row on
      // every render, so it stays off for the dozens of background terminals
      // and is enabled only for the one that currently has focus.
      let a11yOffTimer: number | null = null;
      let a11yMirrorUnsafe = false;
      const setA11yMirror = (on: boolean) => {
        if (on && a11yMirrorUnsafe) return;
        try {
          if (term.options.screenReaderMode !== on) term.options.screenReaderMode = on;
          if (!on) return;
          // The mode also collects every printed character until 21 line feeds
          // have passed. A full-screen chat never sends one, so the collected
          // text grew to the whole history and froze the window on each update.
          const manager = (term as unknown as { _core?: { _accessibilityManager?: { value?: unknown } } })
            ._core?._accessibilityManager?.value;
          if (!capLiveRegion(manager)) {
            // Without the limit the mirror can freeze the app: do without it.
            a11yMirrorUnsafe = true;
            term.options.screenReaderMode = false;
            // eslint-disable-next-line no-console
            console.warn('[agentsflow] xterm accessibility internals missing — screen mirror for dictation is off');
          }
        } catch {}
      };
      const onFocusIn = () => {
        if (a11yOffTimer !== null) { clearTimeout(a11yOffTimer); a11yOffTimer = null; }
        setA11yMirror(true);
      };
      // Focus moving between elements inside the terminal fires focusout then
      // focusin. Settle first so that round trip doesn't tear the mirror down
      // and immediately rebuild it.
      const onFocusOut = () => {
        if (a11yOffTimer !== null) clearTimeout(a11yOffTimer);
        a11yOffTimer = window.setTimeout(() => {
          a11yOffTimer = null;
          setA11yMirror(false);
        }, 150);
      };
      containerRef.current.addEventListener('focusin', onFocusIn);
      containerRef.current.addEventListener('focusout', onFocusOut);

      // xterm copies raw cells, so a selection over Claude Code's output carries
      // its quote gutter (▎), the reply's indent and the TUI's own hard wraps.
      // Capture phase runs before xterm's copy handler on its child element.
      const onCopy = (e: ClipboardEvent) => {
        if (!e.clipboardData) return;
        const sel = term.getSelectionPosition();
        // No xterm selection: the text came from the TUI's own selection over
        // OSC 52 (or there is none). xterm would write an empty string here and
        // wipe it, so keep the clipboard as it is.
        if (!sel) { e.preventDefault(); e.stopPropagation(); return; }
        const buf = term.buffer.active;
        const rows: CopyRow[] = [];
        for (let y = sel.start.y; y <= sel.end.y; y++) {
          const line = buf.getLine(y);
          if (!line) continue;
          let width = line.length;
          while (width > 0 && /^\s?$/.test(line.getCell(width - 1)?.getChars() ?? '')) width--;
          rows.push({
            selected: line.translateToString(
              true,
              y === sel.start.y ? sel.start.x : 0,
              y === sel.end.y ? sel.end.x : undefined,
            ),
            width,
            wrapped: line.isWrapped,
          });
        }
        e.clipboardData.setData('text/plain', cleanTerminalCopy(rows, term.cols));
        e.preventDefault();
        e.stopPropagation();
      };
      containerRef.current.addEventListener('copy', onCopy, { capture: true });

      // OSC 52: a program in the terminal asks for text on the clipboard. The
      // `claude attach` TUI copies its own mouse selection this way, and on a
      // remote peer it is the only route back to this Mac (pbcopy there fills
      // the other machine's clipboard). Read requests are never answered.
      const osc52 = term.parser.registerOscHandler(52, (payload: string) => {
        const decoded = decodeOsc52(payload);
        const text = decoded === null ? null : cleanOsc52Copy(decoded, term.cols);
        if (text) {
          const a = api();
          if (a.copyTextToClipboard) void a.copyTextToClipboard(text).catch(() => undefined);
          else void navigator.clipboard?.writeText(text).catch(() => undefined);
        }
        return true;
      });

      let cid: string;
      let replay = '';
      if (remoteRef.current && !shellId) setConnecting(true);
      tAttachStart = performance.now();
      try {
        if (shellId && shellCwd) {
          const res = await api().attachShellTerminal(shellId, shellCwd, term.cols, term.rows);
          cid = res.channelId;
          replay = res.replay || '';
        } else {
          const res = await api().attachTerminal(conversationId!, term.cols, term.rows);
          cid = res.channelId;
          replay = res.replay || '';
        }
      } catch (err) {
        if (!disposed) setConnecting(false);
        // eslint-disable-next-line no-console
        console.error('[agentsflow] attachTerminal failed', err);
        if (!disposed) term.write(`\r\n\x1b[31m[attach failed] ${(err as Error)?.message ?? err}\x1b[0m\r\n`);
        return;
      }
      tAttachEnd = performance.now();
      replayLength = replay.length;
      channelId = cid;
      if (!disposed) setConnecting(false);

      // attachTerminal above is async — by the time it resolves the component may
      // have unmounted (e.g. the user navigated away, or `open_file` switched to
      // the file view, while the attach was still in flight). The cleanup has then
      // already run (disposed=true, and it disposed the terminal through the detach
      // claimed above) and the container ref is gone, so every `containerRef.current`
      // below would be null. Bail before touching it, and release the channel we just
      // claimed so it isn't leaked.
      if (disposed || !containerRef.current) {
        api().detachTerminal(cid).catch(() => undefined);
        return;
      }
      const container = containerRef.current;

      // Push the current (possibly font-corrected) size to the freshly-attached
      // PTY. The font-ready refit above can run while channelId is still null —
      // it fixes xterm's grid but skips its resizeTerminal() call, leaving the
      // shell with a stale COLUMNS. That desync makes zsh's line redraw land in
      // the wrong cells, so backspace can't erase the leftmost characters.
      // Re-asserting the size here closes that race.
      api().resizeTerminal(cid, term.cols, term.rows);

      // Opening a Codex chat should land on its latest output. On attach the TUI
      // streams the whole thread history into scrollback (hundreds of KB, or the
      // replay buffer on a re-attach). During that burst the viewport can receive
      // a scroll event whose scrollTop lags the growing scroll area; xterm reads
      // it as a scroll-up, marks the buffer "user is scrolling", and every later
      // line lands below the view — the chat opens mid-history. scrollToBottom()
      // clears that mark, so re-pin after each write until the output goes quiet
      // (bounded, since a working thread's spinner never does).
      //
      // Let go the moment the user wheels, clicks or presses a key. Those are
      // synchronous DOM events; gating on onScroll instead lags a busy stream and
      // drags the user back down mid-gesture.
      const FOLLOW_QUIET_MS = 600;
      const FOLLOW_MAX_MS = 8000;
      const followDeadline = performance.now() + FOLLOW_MAX_MS;
      // Any replay is history the user wants to land below, so follow it too.
      let following = followOnOpenRef.current || replay.length > 0;
      let followTimer: number | null = null;
      const stopFollowing = () => {
        following = false;
        if (followTimer !== null) { clearTimeout(followTimer); followTimer = null; }
        container.removeEventListener('wheel', stopFollowing, { capture: true } as any);
        container.removeEventListener('mousedown', stopFollowing, { capture: true } as any);
        container.removeEventListener('keydown', stopFollowing, { capture: true } as any);
      };
      const pinToBottom = () => {
        if (!following || disposed) return;
        term.scrollToBottom();
        if (followTimer !== null) clearTimeout(followTimer);
        const wait = Math.min(FOLLOW_QUIET_MS, followDeadline - performance.now());
        if (wait <= 0) { stopFollowing(); return; }
        followTimer = window.setTimeout(() => {
          followTimer = null;
          if (following && !disposed) term.scrollToBottom();
          stopFollowing();
        }, wait);
      };
      if (following) {
        container.addEventListener('wheel', stopFollowing, { capture: true, passive: true });
        container.addEventListener('mousedown', stopFollowing, { capture: true });
        container.addEventListener('keydown', stopFollowing, { capture: true });
        // A freshly spawned TUI takes a moment to print anything, so the quiet
        // window only starts with the first write; this bounds a silent attach.
        followTimer = window.setTimeout(stopFollowing, FOLLOW_MAX_MS);
      }
      const afterWrite = () => { pinToBottom(); };

      const offData = api().onTerminalData((id, data) => {
        if (id !== cid) return;
        if (firstDataAt === null) { firstDataAt = performance.now(); maybeReport(false); }
        term.write(data, afterWrite);
      });
      const offExit = api().onTerminalExit((id, reason) => {
        if (id !== cid) return;
        onExitRef.current?.(reason);
      });
      off.push(offData, offExit);

      term.onData((data) => api().writeTerminal(cid, data));

      // ⌥+Backspace should delete the previous word; ⌘+Backspace clears the
      // whole input (cursor → start of line). We send the byte sequences zsh
      // binds explicitly so the behavior doesn't depend on macOptionIsMeta /
      // keymap quirks: ⌥ → Ctrl-W (\x17 backward-kill-word), ⌘ → Ctrl-U
      // (\x15 backward-kill-line). Returning false stops xterm's default.
      // Remote chat paste: main reads this Mac's clipboard (an image is uploaded
      // to the host and its path pasted). The keydown does the work; the paste
      // event that may still follow (e.g. via the Edit menu) is swallowed so the
      // text never arrives twice — and handled itself if no keydown came first.
      let remotePasteAt = 0;
      const pasteRemote = (key: 'cmd' | 'ctrl') => {
        remotePasteAt = Date.now();
        if (!conversationId) return;
        void api().pasteIntoRemoteChat?.(conversationId, cid, key)?.catch(() => undefined);
      };
      const onPasteCapture = (e: ClipboardEvent) => {
        if (!remoteRef.current || !conversationId || shellId) return;
        e.preventDefault();
        e.stopPropagation();
        if (Date.now() - remotePasteAt > 400) pasteRemote('cmd');
      };
      containerRef.current?.addEventListener('paste', onPasteCapture, { capture: true });
      term.attachCustomKeyEventHandler((e) => {
        if (e.type !== 'keydown') return true;
        if (remoteRef.current && conversationId && !shellId && (e.key === 'v' || e.key === 'V') && !e.altKey && !e.shiftKey && (e.metaKey !== e.ctrlKey)) {
          e.preventDefault();
          pasteRemote(e.metaKey ? 'cmd' : 'ctrl');
          return false;
        }
        const isBackspace = e.key === 'Backspace' || e.code === 'Backspace';
        if (isBackspace && e.metaKey) {
          api().writeTerminal(cid, '\x15'); // ⌘+Backspace → kill whole line
          return false;
        }
        if (isBackspace && e.altKey) {
          api().writeTerminal(cid, '\x17'); // ⌥+Backspace → kill previous word
          return false;
        }
        // xterm sends a bare \r for Shift+Enter, identical to plain Enter, so
        // Claude Code can't tell them apart and submits either way. \x1b\r
        // (ESC + CR) is the sequence Claude Code's /terminal-setup configures
        // other terminals to send, and it already reads it as "insert newline,
        // don't submit". Guard the other modifiers so ⌘/⌥/Ctrl+Enter stay free.
        //
        // preventDefault is required, not defensive: returning false makes xterm
        // bail out of _keyDown before its own cancel(), so the browser still
        // fires keypress, and xterm's _keyPress sends Enter's charCode as a bare
        // \r — Claude Code would get \x1b\r then \r, i.e. newline-then-submit.
        // Canceling the keydown suppresses keypress entirely. The Backspace
        // branches above need no such thing: they emit no printable keypress.
        if (e.key === 'Enter' && e.shiftKey && !e.metaKey && !e.altKey && !e.ctrlKey) {
          api().writeTerminal(cid, '\x1b\r'); // Shift+Enter → newline, no submit
          e.preventDefault();
          return false;
        }
        return true;
      });

      // Replay buffered history now that the data listener is registered. Doing
      // this earlier would race with listener wiring and the replay would be lost.
      // Written in slices: xterm parses one write call without yielding, so a 4 MB
      // replay in one call froze the window; between calls it yields every 12 ms.
      if (replay) {
        const slices = splitReplay(replay);
        const tReplayStart = performance.now();
        slices.forEach((s, i) => term.write(s, i === slices.length - 1
          ? () => { afterWrite(); replayDone = { start: tReplayStart, end: performance.now(), chunks: slices.length }; maybeReport(false); }
          : afterWrite));
      } else {
        replayDone = { start: null, end: null, chunks: 0 };
        maybeReport(false);
      }

      // In alternate-screen mode (TUI apps like Claude Code), xterm has no scrollback,
      // so wheel events have no effect. Translate them into Page Up/Down bytes the app can read.
      // Capture phase ensures we run before xterm's own .xterm-viewport wheel handler.
      //
      // Each page key forces the app to repaint its whole screen, which streams
      // back over IPC for xterm to re-render — an expensive round-trip per key.
      // Trackpads make this worse: they emit a long momentum tail of small-delta
      // wheel events after the finger lifts. If we turn every event into page keys
      // we queue a backlog the app can't repaint fast enough, so scrolling lurches
      // on to "catch up" after the gesture ended — that reads as lag.
      //
      // So we (1) accumulate deltaY and only page once a pixel threshold is crossed
      // (de-sensitises the burst), (2) throttle to a fixed max rate, and (3) DROP
      // surplus accumulation on each emit rather than banking it — momentum can't
      // build a backlog, so scrolling stops when your finger stops.
      const WHEEL_PX_PER_PAGE = 120;   // accumulated pixels per page key
      const WHEEL_MIN_INTERVAL = 90;   // ms between page keys — caps speed, kills backlog
      let wheelAccum = 0;
      let lastWheelTs = 0;
      const onWheel = (e: WheelEvent) => {
        if (term.buffer.active.type !== 'alternate') return;
        e.preventDefault();
        e.stopPropagation();
        // Reset on direction change so a reversal responds immediately instead of
        // first having to burn off leftover accumulation in the old direction.
        if (wheelAccum !== 0 && Math.sign(e.deltaY) !== Math.sign(wheelAccum)) wheelAccum = 0;
        wheelAccum += e.deltaY;
        if (Math.abs(wheelAccum) < WHEEL_PX_PER_PAGE) return;
        const now = performance.now();
        if (now - lastWheelTs < WHEEL_MIN_INTERVAL) return; // throttle: drop, don't queue
        lastWheelTs = now;
        const key = wheelAccum > 0 ? '\x1b[6~' : '\x1b[5~'; // Page Down / Page Up
        wheelAccum = 0; // consume everything so momentum can't bank a backlog
        api().writeTerminal(cid, key);
      };
      container.addEventListener('wheel', onWheel, { passive: false, capture: true });

      const ro = new ResizeObserver(() => {
        try {
          fit.fit();
          api().resizeTerminal(cid, term.cols, term.rows);
          pinToBottom();
        } catch {}
      });
      ro.observe(container);

      detach = () => {
        stopFollowing();
        pathLinks.dispose();
        if (reportTimer !== null) { clearTimeout(reportTimer); reportTimer = null; }
        ro.disconnect();
        container.removeEventListener('mousedown', onContainerMouseDown);
        container.removeEventListener('focusin', onFocusIn);
        container.removeEventListener('focusout', onFocusOut);
        container.removeEventListener('copy', onCopy, { capture: true } as any);
        osc52.dispose();
        if (a11yOffTimer !== null) clearTimeout(a11yOffTimer);
        container.removeEventListener('wheel', onWheel, { capture: true } as any);
        if (channelId) api().detachTerminal(channelId).catch(() => undefined);
        disposeTerm();
        termFocusRef.current = () => {};
      };
    })();

    cleanupRef.current = () => {
      disposed = true;
      off.forEach((fn) => fn());
      detach?.();
    };
    return () => cleanupRef.current?.();
  }, [conversationId, shellId, shellCwd]);

  // Auto-focus is gated separately so toggling the prop (e.g. switching the
  // session pane from File back to Chat) re-focuses without rebuilding the
  // xterm instance. termGen bumps each time a fresh terminal is mounted, so
  // a new terminal also gets focused if autoFocus is true.
  useEffect(() => {
    if (!autoFocus || termGen === 0) return;
    const f = () => termFocusRef.current();
    f();
    const raf = requestAnimationFrame(f);
    const to = window.setTimeout(f, 60);
    // Coming back to the window must not yank focus out of the shell pane (or
    // any other field) the user was typing in: ⌘V right after copying in the
    // browser would land in the chat. Chromium restores the previous focus on
    // its own, so only step in when nothing ended up focused.
    const onWinFocus = () => window.setTimeout(() => {
      const el = document.activeElement;
      if (!el || el === document.body) f();
    }, 0);
    window.addEventListener('focus', onWinFocus);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(to);
      window.removeEventListener('focus', onWinFocus);
    };
  }, [autoFocus, termGen]);

  // Scrollbar: rely solely on xterm's own native viewport scrollbar (the "left"
  // bar sitting inside the terminal). We used to also render a custom overlay
  // track as a flex sibling to its right, but since Claude Code renders inline
  // in the normal buffer that produced two bars at once. The native scrollbar is
  // real (bound to xterm's scrollback), works by wheel + drag, and is the single
  // source of truth — so the overlay track is gone.
  return (
    <div className="absolute inset-0 bg-bg">
      <div ref={containerRef} className="absolute inset-0" />
      {connecting && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-bg/90 text-sm text-muted" role="status" aria-live="polite">
          <span className="inline-block w-6 h-6 rounded-full border-2 border-border border-t-accent animate-spin" aria-hidden />
          <span>Connecting to <span className="text-text font-medium">{remoteHostLabel || 'the remote machine'}</span>…</span>
          {linkError ? (
            <>
              <span className="max-w-xl px-4 text-center text-xs text-text break-words" role="alert">Not connected yet: {linkError}</span>
              <span className="text-xs">Still retrying.</span>
              <button
                onClick={() => { if (remoteHostKey) api().reconnectRemoteHost?.(remoteHostKey).catch(() => undefined); }}
                className="px-3 py-1 text-[11px] uppercase tracking-wider rounded-md border border-border bg-panel text-muted hover:text-text hover:bg-panel2"
              >Retry now</button>
            </>
          ) : (
            <span className="text-xs">Opening the ssh link and starting the session there. This takes a few seconds after launch.</span>
          )}
        </div>
      )}
    </div>
  );
}
