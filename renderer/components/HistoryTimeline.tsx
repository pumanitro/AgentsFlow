import { useEffect, useMemo, useRef, useState } from 'react';
import { Conversation, PinnedTodo, TrackedDirectory } from '../../shared/types';
import { buildHistoryDoc, highlightRanges, matchesHistoryDoc, parseHistoryQuery, HistoryDoc, HistoryQuery } from '../../shared/history-search';
import { statusDotClass } from '../lib/status';
import ChatKindPill from './ChatKindPill';

interface Props {
  conversations: Conversation[];
  // Done tasks appear in the same timeline as finished conversations.
  todos: PinnedTodo[];
  // The currently-tracked peers, already in the order the Tracked Peers list
  // shows them — the peer filter chips mirror this set and order exactly.
  dirs: TrackedDirectory[];
  onAttach: (c: Conversation) => void;
  onTogglePin: (c: Conversation) => void;
  onRemove: (c: Conversation) => void;
  // Undo a done task (back into the pinned list) / delete it forever.
  onRestoreTodo: (t: PinnedTodo) => void;
  onRemoveTodo: (t: PinnedTodo) => void;
}

// One row of the merged timeline: a finished conversation or a done task.
type HistoryEntry =
  | { kind: 'conversation'; ts: number; directoryId: string; conv: Conversation }
  | { kind: 'todo'; ts: number; directoryId: string; todo: PinnedTodo };

// How many rows to reveal per infinite-scroll page. The full (already-loaded)
// history is kept in memory, but we only ever render this many at a time and
// grow the window as the user scrolls, so opening the panel never paints
// hundreds of rows at once.
const PAGE = 25;

// Survives navigation to /session and back, like SpawnBar's draft: finding a
// chat means opening a few candidates, and each return would otherwise start
// the search over.
const sticky: { query: string; open: boolean; dirIds: string[] } = { query: '', open: false, dirIds: [] };

// The second line of a conversation row. Search reads exactly this text, so a
// match is always something the row can show.
const subtitleOf = (c: Conversation) => c.description || (c.lastPrompt || '').slice(0, 300);

// What a row can be found by.
function docOf(e: HistoryEntry, dirName: string | undefined): HistoryDoc {
  if (e.kind === 'todo') {
    const t = e.todo;
    return buildHistoryDoc([t.text, 'task', dirName], [Date.parse(t.createdAt), t.doneAt ? Date.parse(t.doneAt) : null]);
  }
  const c = e.conv;
  return buildHistoryDoc(
    [c.title, subtitleOf(c), c.displayName, dirName, c.chatKind === 'routine' || c.chatKind === 'voice' ? c.chatKind : ''],
    [Date.parse(c.createdAt), c.unpinnedAt ? Date.parse(c.unpinnedAt) : null],
  );
}

// The timestamp a conversation entered the history: the pin→unpin moment when
// it was marked done, falling back to its creation time for legacy rows that
// predate `unpinnedAt`.
function doneTs(c: Conversation): number {
  const iso = c.unpinnedAt || c.createdAt;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? 0 : t;
}

// The clock time a conversation was finished, e.g. "2:43 PM". Shown in its own
// aligned column so the gaps between chats on a given day are easy to scan.
function timeOfDay(ts: number): string {
  return new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

// Both ends of a row for the time tooltip. Search matches the started day too,
// which the day headers (finished day) alone would not explain.
function timeSpan(startedIso: string, finishedIso?: string | null): string {
  const fmt = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const known = (iso?: string | null): iso is string => !!iso && !Number.isNaN(Date.parse(iso));
  return [known(startedIso) && `Started ${fmt(startedIso)}`, known(finishedIso) && `Finished ${fmt(finishedIso)}`]
    .filter(Boolean)
    .join(' · ');
}

function dayStart(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function countDirs(entries: HistoryEntry[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const e of entries) m.set(e.directoryId, (m.get(e.directoryId) ?? 0) + 1);
  return m;
}

// Shared chip styling for the peer filter: a strongly highlighted accent fill
// when selected, a quiet bordered pill otherwise. While searching, `hasMatches`
// makes the peers that hold a result stand out from those that don't.
function chipClass(active: boolean, hasMatches?: boolean): string {
  const quiet =
    hasMatches === undefined ? 'text-muted border-border' : hasMatches ? 'text-text border-border' : 'text-subtle border-border/50';
  return `text-[11px] leading-none px-2 py-1 rounded-md border transition-colors ${
    active
      ? 'bg-accent text-bg border-accent font-semibold'
      : `${quiet} hover:text-text hover:bg-panel2`
  }`;
}

// Day-aligned timeline headers: Today · Yesterday · then the full date for
// every earlier day ("Tuesday, June 2", with the year once it differs from
// the current one).
function bucketOf(ts: number, now: number): string {
  const diffDays = Math.round((dayStart(now) - dayStart(ts)) / 86_400_000);
  if (diffDays <= 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  const sameYear = new Date(ts).getFullYear() === new Date(now).getFullYear();
  return new Date(ts).toLocaleDateString(
    undefined,
    sameYear
      ? { weekday: 'long', month: 'long', day: 'numeric' }
      : { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' },
  );
}

const EMPTY_ACTION_CLASS =
  'text-xs px-2.5 py-1 rounded-md border border-border text-text hover:bg-panel2 outline-none focus-visible:ring-1 focus-visible:ring-accent';

const ROW_CLASS =
  'group grid grid-cols-[auto_auto_minmax(0,1fr)_auto] items-start gap-3 px-4 py-2.5 border-b border-border hover:bg-panel2 ' +
  // The scroll margin keeps a row reached by keyboard clear of the sticky day header.
  'scroll-mt-8 outline-none focus-visible:bg-panel2 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent';

// Text with the parts that matched the search marked, same look as SearchModal.
function Highlighted({ text, query }: { text: string; query: HistoryQuery }) {
  const ranges = highlightRanges(text, query);
  if (ranges.length === 0) return <>{text}</>;
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) parts.push(text.slice(cursor, start));
    parts.push(<mark key={start} className="bg-accent/30 text-accent2 rounded-sm">{text.slice(start, end)}</mark>);
    cursor = end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return <>{parts}</>;
}

const hasModifier = (e: React.KeyboardEvent) => e.metaKey || e.ctrlKey || e.altKey || e.shiftKey;

export default function HistoryTimeline({ conversations, todos, dirs, onAttach, onTogglePin, onRemove, onRestoreTodo, onRemoveTodo }: Props) {
  // A search left active when a chat was opened comes back with its panel;
  // without one, History starts closed.
  const [restored] = useState(() => sticky.open && sticky.query.trim() !== '');
  const [open, setOpen] = useState(restored);
  const [query, setQuery] = useState(restored ? sticky.query : '');
  const [visibleCount, setVisibleCount] = useState(PAGE);
  // Peers selected in the filter. Empty = no filter, i.e. show every peer.
  const [selectedDirIds, setSelectedDirIds] = useState<Set<string>>(() => new Set(restored ? sticky.dirIds : []));
  const inputRef = useRef<HTMLInputElement | null>(null);
  const fieldRef = useRef<HTMLDivElement | null>(null);
  // Set only by the user's own click on the toggle, see the focus effect below.
  const focusOnOpen = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  const dirNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const d of dirs) m.set(d.id, d.displayName);
    return m;
  }, [dirs]);

  // Newest-first list of everything that's been marked done: unpinned
  // conversations merged with done tasks, on one timeline.
  const history = useMemo<HistoryEntry[]>(() => {
    const entries: HistoryEntry[] = [
      ...conversations
        .filter((c) => !c.pinned)
        .map((c): HistoryEntry => ({ kind: 'conversation', ts: doneTs(c), directoryId: c.directoryId, conv: c })),
      ...todos
        .filter((t) => t.done)
        .map((t): HistoryEntry => {
          const iso = t.doneAt || t.createdAt;
          const ts = new Date(iso).getTime();
          return { kind: 'todo', ts: Number.isNaN(ts) ? 0 : ts, directoryId: t.directoryId, todo: t };
        }),
    ];
    return entries.sort((a, b) => b.ts - a.ts);
  }, [conversations, todos]);

  // Re-stamp "now" each time the panel is opened so relative times are fresh
  // without re-rendering on a timer while it sits closed.
  const now = useMemo(() => Date.now(), [open]);

  const parsed = useMemo(() => parseHistoryQuery(query, now), [query, now]);
  const searching = open && !parsed.empty;

  // Thousands of rows are folded once per history change, not per keystroke,
  // and not at all until someone searches.
  const docs = useMemo(
    () => (searching ? history.map((e) => docOf(e, dirNameById.get(e.directoryId))) : null),
    [searching, history, dirNameById],
  );
  const matched = useMemo(
    () => (docs ? history.filter((_, i) => matchesHistoryDoc(docs[i], parsed)) : history),
    [docs, history, parsed],
  );

  // How many history entries each peer (keyed by directoryId) contributes, and
  // how many of those the search leaves.
  const countByDir = useMemo(() => countDirs(history), [history]);
  const matchesByDir = useMemo(() => countDirs(matched), [matched]);

  // Filter chips: the currently-tracked peers that actually have something in
  // history, in the same order as the Tracked Peers list (`dirs` arrives
  // pre-sorted). Deriving from the tracked `dirs` — rather than from the history
  // rows themselves — means peers that are no longer tracked, plus the stale
  // duplicate ids left behind when a path is removed and re-added under a fresh
  // id, never show up as chips: we only ever offer peers still being tracked.
  const peerOptions = useMemo(
    () =>
      dirs
        .map((d) => ({ id: d.id, name: d.displayName, count: countByDir.get(d.id) ?? 0 }))
        .filter((p) => p.count > 0),
    [dirs, countByDir],
  );

  // Search results narrowed to the selected peers. An empty selection means "all".
  const filtered = useMemo(
    () => (selectedDirIds.size === 0 ? matched : matched.filter((e) => selectedDirIds.has(e.directoryId))),
    [matched, selectedDirIds],
  );
  let scopeTotal = history.length;
  if (selectedDirIds.size > 0) {
    scopeTotal = 0;
    selectedDirIds.forEach((id) => { scopeTotal += countByDir.get(id) ?? 0; });
  }

  const togglePeer = (id: string) =>
    setSelectedDirIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const changeQuery = (next: string) => {
    setQuery(next);
    // New results start from the top, in the same commit that shows them.
    setVisibleCount(PAGE);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };

  useEffect(() => {
    sticky.query = query;
    sticky.open = open;
    sticky.dirIds = [...selectedDirIds];
  }, [query, open, selectedDirIds]);

  // Never a plain focus(): Chromium centres the field then and the page jumps.
  const focusField = () => {
    inputRef.current?.focus({ preventScroll: true });
    fieldRef.current?.scrollIntoView({ block: 'nearest' });
  };

  const toggleOpen = () => {
    focusOnOpen.current = !open;
    // A filter nobody can see must not quietly hide rows on the next opening.
    if (open) changeQuery('');
    setOpen(!open);
  };

  // The caret goes to the search field only when the user opens History. A
  // restored search leaves the keyboard with the pinned list's shortcuts.
  useEffect(() => {
    if (!open || !focusOnOpen.current) return;
    focusOnOpen.current = false;
    inputRef.current?.focus({ preventScroll: true });
    // History sits at the bottom of the page: bring the table into view, then
    // the field, each by the least movement that shows it.
    scrollRef.current?.scrollIntoView({ block: 'nearest' });
    fieldRef.current?.scrollIntoView({ block: 'nearest' });
  }, [open]);

  const focusRow = (row: Element | null | undefined) => {
    if (!(row instanceof HTMLElement)) return;
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: 'nearest' });
  };
  const renderedRows = () => [...(scrollRef.current?.querySelectorAll('[data-testid="history-row"]') ?? [])];

  // Nothing typed here may reach the window-level pinned-list shortcuts, which
  // act on ⌘+arrows even inside inputs.
  const onFieldKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation();
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      changeQuery('');
      e.currentTarget.blur();
    } else if (e.key === 'ArrowDown' && !hasModifier(e)) {
      e.preventDefault();
      focusRow(renderedRows()[0]);
    }
  };

  // Same model as the pinned list: arrows move, ⌘→ (or Enter) opens. `onOpen`
  // is absent for tasks, which have nothing to open.
  const onRowKeyDown = (e: React.KeyboardEvent<HTMLDivElement>, onOpen?: () => void) => {
    if (e.target !== e.currentTarget) return; // the row's own buttons keep their native keys
    e.stopPropagation();
    const plain = !hasModifier(e);
    if (plain && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      const rows = renderedRows();
      const next = rows.indexOf(e.currentTarget) + (e.key === 'ArrowDown' ? 1 : -1);
      if (next < 0) focusField();
      else focusRow(rows[next]);
    } else if ((plain && e.key === 'Enter') || (e.key === 'ArrowRight' && e.metaKey && !e.shiftKey && !e.altKey && !e.ctrlKey)) {
      e.preventDefault();
      onOpen?.();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      focusField();
    }
  };

  // Shared by the "open" button and the row's keys, so they can never differ.
  const openConversation = (c: Conversation) => {
    if (c.sessionId) onAttach(c);
  };

  // Reset the scroll window every time the panel is (re)opened or the filter
  // changes, so a new selection always starts from the top.
  useEffect(() => {
    if (open) setVisibleCount(PAGE);
  }, [open, selectedDirIds]);

  const visible = filtered.slice(0, visibleCount);
  const hasMore = visibleCount < filtered.length;

  // Infinite scroll: grow the window when the sentinel scrolls into view.
  useEffect(() => {
    if (!open || !hasMore) return;
    const root = scrollRef.current;
    const sentinel = sentinelRef.current;
    if (!root || !sentinel) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisibleCount((n) => Math.min(filtered.length, n + PAGE));
        }
      },
      { root, rootMargin: '200px' },
    );
    io.observe(sentinel);
    return () => io.disconnect();
  }, [open, hasMore, filtered.length, visibleCount]);

  let lastBucket: string | null = null;
  const mark = (text: string) => (searching ? <Highlighted text={text} query={parsed} /> : text);

  return (
    <section className="px-4 pt-6">
      <div className="flex justify-end">
      <button
        data-testid="history-toggle"
        onClick={toggleOpen}
        className="flex items-center gap-2 text-xs uppercase tracking-wider text-muted hover:text-text"
        aria-expanded={open}
        title={open ? 'Hide history' : 'Show history of finished conversations'}
      >
        <svg
          width="10"
          height="10"
          viewBox="0 0 16 16"
          fill="currentColor"
          className={`transition-transform ${open ? 'rotate-90' : ''}`}
          aria-hidden="true"
        >
          <path d="M5 3l6 5-6 5V3z" />
        </svg>
        <span>History</span>
        {history.length > 0 && (
          <span className="text-[10px] tabular-nums text-subtle normal-case tracking-normal">
            {history.length}
          </span>
        )}
      </button>
      </div>

      {open && peerOptions.length > 1 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-[10px] uppercase tracking-wider text-subtle">Peers</span>
          <button
            onClick={() => setSelectedDirIds(new Set())}
            className={chipClass(selectedDirIds.size === 0)}
            title="Show every peer"
          >
            All
          </button>
          {peerOptions.map((p) => {
            const active = selectedDirIds.has(p.id);
            const count = searching ? matchesByDir.get(p.id) ?? 0 : p.count;
            return (
              <button
                key={p.id}
                data-testid="history-peer-chip"
                data-dir-id={p.id}
                data-count={count}
                onClick={() => togglePeer(p.id)}
                className={chipClass(active, searching ? count > 0 : undefined)}
                title={active ? `Hide ${p.name}` : `Show ${p.name}`}
              >
                {p.name}
                <span className={`ml-1.5 text-[9px] tabular-nums ${active ? 'text-bg/80' : searching && count > 0 ? 'text-muted' : 'text-subtle'}`}>
                  {count}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {open && history.length > 0 && (
        <div
          ref={fieldRef}
          className="mt-2 flex items-center gap-2 bg-panel border border-border rounded-md px-2.5 py-1.5 focus-within:border-accent"
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" className="text-muted shrink-0" aria-hidden="true">
            <circle cx="7" cy="7" r="4.5" />
            <path d="M10.5 10.5 L14 14" strokeLinecap="round" />
          </svg>
          <input
            ref={inputRef}
            type="text"
            data-testid="history-search"
            value={query}
            onChange={(e) => changeQuery(e.target.value)}
            onKeyDown={onFieldKeyDown}
            placeholder="Search history, e.g. council 11 dec"
            aria-label="Search history"
            autoComplete="off"
            spellCheck={false}
            className="flex-1 min-w-0 bg-transparent outline-none text-sm text-text placeholder:text-muted"
          />
          {searching && (
            <span
              data-testid="history-search-count"
              data-count={filtered.length}
              data-total={scopeTotal}
              aria-live="polite"
              className="shrink-0 text-[11px] tabular-nums text-muted"
            >
              {`${filtered.length.toLocaleString()} of ${scopeTotal.toLocaleString()}`}
            </span>
          )}
          {query !== '' && (
            <button
              data-testid="history-search-clear"
              onClick={() => { changeQuery(''); focusField(); }}
              aria-label="Clear search"
              title="Clear search"
              className="shrink-0 -my-0.5 -mr-1 p-1 rounded text-muted hover:text-text hover:bg-panel2 outline-none focus-visible:ring-1 focus-visible:ring-accent"
            >
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                <path d="M3.5 3.5 L12.5 12.5 M12.5 3.5 L3.5 12.5" />
              </svg>
            </button>
          )}
        </div>
      )}

      {open && (
        <div
          ref={scrollRef}
          data-testid="history-list"
          className="mt-2 rounded-lg border border-border bg-panel/50 overflow-y-auto max-h-[60vh]"
        >
          {history.length === 0 ? (
            <div className="px-4 py-8 text-center text-sm text-muted">
              Nothing here yet. Conversations and tasks you mark done move into history.
            </div>
          ) : filtered.length === 0 && searching ? (
            <div data-testid="history-empty" className="px-4 py-8 text-center text-sm text-muted">
              <div className="text-text break-words">No history matches “{query.trim()}”.</div>
              <div className="mt-1">Search looks at titles, summaries, peer names and dates. Try “council 11 dec”.</div>
              <div className="mt-3 flex flex-wrap justify-center gap-2">
                {selectedDirIds.size > 0 && matched.length > 0 && (
                  <button onClick={() => setSelectedDirIds(new Set())} className={EMPTY_ACTION_CLASS}>
                    Show {matched.length.toLocaleString()} in all peers
                  </button>
                )}
                <button onClick={() => { changeQuery(''); focusField(); }} className={EMPTY_ACTION_CLASS}>
                  Clear search
                </button>
              </div>
            </div>
          ) : filtered.length === 0 ? (
            <div className="px-4 py-8 text-center text-sm text-muted">
              No history for the selected peers.
            </div>
          ) : (
            <>
              {visible.map((e) => {
                const ts = e.ts;
                const bucket = bucketOf(ts, now);
                const showHeader = bucket !== lastBucket;
                lastBucket = bucket;
                const dirName = dirNameById.get(e.directoryId);
                const header = showHeader && (
                  <div className="sticky top-0 z-10 px-4 py-1.5 text-[10px] uppercase tracking-wider text-subtle bg-panel border-b border-border">
                    {bucket}
                  </div>
                );
                if (e.kind === 'todo') {
                  const t = e.todo;
                  return (
                    <div key={`todo:${t.id}`}>
                      {header}
                      <div data-testid="history-row" data-row-id={t.id} tabIndex={-1} onKeyDown={(ev) => onRowKeyDown(ev)} className={ROW_CLASS}>
                        {/* Checked square where conversations show their status
                            dot — same marker as in the pinned list. */}
                        <span className="inline-flex items-center justify-center w-2.5 h-2.5 rounded-[3px] border border-ok/70 text-ok mt-1.5" aria-hidden>
                          <svg width="7" height="7" viewBox="0 0 16 16" fill="currentColor"><path d="M6.5 11.207L3.146 7.854l.708-.708L6.5 9.793l5.646-5.647.708.708L6.5 11.207z"/></svg>
                        </span>
                        <div className="w-24 shrink-0 min-w-0">
                          {dirName && (
                            <div className="truncate text-[10px] uppercase tracking-wider text-subtle">
                              {mark(dirName)}
                            </div>
                          )}
                          <div className="text-[11px] text-muted tabular-nums mt-0.5" title={timeSpan(t.createdAt, t.doneAt)}>
                            {timeOfDay(ts)}
                          </div>
                        </div>
                        <div className="min-w-0">
                          <div className="truncate text-sm font-medium text-text">
                            {t.text ? mark(t.text) : <span className="text-muted italic">untitled</span>}
                          </div>
                          <div className="truncate text-xs text-muted mt-0.5 italic">task</div>
                        </div>
                        <div className="flex items-center gap-1">
                          <button
                            onClick={() => onRestoreTodo(t)}
                            className="text-xs px-2 py-1 rounded text-muted hover:text-accent hover:bg-panel flex items-center gap-1"
                            title="Restore to the pinned list (marks it not done)"
                          >
                            <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M8 3a5 5 0 100 10 5 5 0 000-10zM2 8a6 6 0 1112 0A6 6 0 012 8zm7-3v3h2v1H8V5h1z" /></svg>
                            Restore
                          </button>
                          <button
                            onClick={() => onRemoveTodo(t)}
                            className="text-xs px-2 py-1 rounded text-muted hover:text-err hover:bg-panel"
                            title="Remove forever"
                          >✕</button>
                        </div>
                      </div>
                    </div>
                  );
                }
                const c = e.conv;
                return (
                  <div key={`conv:${c.id}`}>
                    {header}
                    <div data-testid="history-row" data-row-id={c.id} tabIndex={-1} onKeyDown={(ev) => onRowKeyDown(ev, () => openConversation(c))} className={ROW_CLASS}>
                      <span className={`inline-block w-2 h-2 rounded-full mt-1.5 ${statusDotClass(c)}`} />
                      <div className="w-24 shrink-0 min-w-0">
                        {(c.displayName || dirName) && (
                          <div className="truncate text-[10px] uppercase tracking-wider text-subtle">
                            {mark(c.displayName || dirName || '')}
                          </div>
                        )}
                        <div className="text-[11px] text-muted tabular-nums mt-0.5" title={timeSpan(c.createdAt, c.unpinnedAt)}>
                          {timeOfDay(ts)}
                        </div>
                      </div>
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-text">
                          {c.title ? mark(c.title) : <span className="text-muted italic">untitled</span>}
                          <ChatKindPill conv={c} className="ml-1.5 align-middle" />
                        </div>
                        <div className="truncate text-xs text-muted mt-0.5">
                          {subtitleOf(c) ? mark(subtitleOf(c)) : <span className="italic">—</span>}
                        </div>
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          onClick={() => onTogglePin(c)}
                          className="text-xs px-2 py-1 rounded text-muted hover:text-accent hover:bg-panel flex items-center gap-1"
                          title="Restore to pinned conversations"
                        >
                          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M8 3a5 5 0 100 10 5 5 0 000-10zM2 8a6 6 0 1112 0A6 6 0 012 8zm7-3v3h2v1H8V5h1z" /></svg>
                          Restore
                        </button>
                        <button
                          onClick={() => openConversation(c)}
                          disabled={!c.sessionId}
                          className="text-xs px-2 py-1 rounded text-muted hover:text-text hover:bg-panel disabled:opacity-40 disabled:cursor-not-allowed"
                          title={c.sessionId ? 'Attach terminal' : 'Session is still starting…'}
                        >open →</button>
                        <button
                          onClick={() => onRemove(c)}
                          className="text-xs px-2 py-1 rounded text-muted hover:text-err hover:bg-panel"
                          title="Stop & remove forever"
                        >✕</button>
                      </div>
                    </div>
                  </div>
                );
              })}
              {hasMore && (
                <div ref={sentinelRef} className="px-4 py-4 text-center text-[11px] text-subtle">
                  Loading more…
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
