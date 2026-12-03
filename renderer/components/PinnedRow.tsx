import { useEffect, useRef, useState } from 'react';
import { Conversation } from '../../shared/types';
import { contractTint, KEEPER_KEPT_ALIVE_LABEL, KEEPER_STALLED_LABEL, KEEPER_TICK_COLOR } from '../lib/contract';
import { statusDotClass } from '../lib/status';
import { useUIState } from '../lib/ui-state';
import ProviderIcon, { providerName } from './ProviderIcon';
import ChatKindPill from './ChatKindPill';
import { shortHost } from '../lib/remote';

interface Props {
  conv: Conversation;
  onAttach: () => void;
  onSaveTitle: (title: string) => void;
  onMarkDone: () => void;
  // Adds a task nested under this conversation (the "+" in the actions area).
  onAddTask?: () => void;
  // How many open tasks are already nested under it — shown next to the "+" so
  // the row says at a glance that it carries work.
  taskCount?: number;
  focused: boolean;
  // Caught by the rubber-band selection — highlighted, and moved as a block when
  // any selected row is dragged.
  selected?: boolean;
  suppressHover: boolean;
  justAdded?: boolean;
  onFocus: () => void;
  draggable?: boolean;
  // When the enclosing "unit" owns the drag handle (so it can be centered across
  // the whole parent+peer group), the row keeps its 16px handle column for
  // alignment but renders no grip of its own.
  hideHandle?: boolean;
  // When the enclosing unit paints the selection/hover background for the whole
  // group, the row renders no background of its own (so parent and peer rows
  // always match). It keeps its transparent 2px left rail for column alignment.
  bare?: boolean;
  // Drop the row's bottom divider (used for the parent of a unit so the
  // centered drag handle isn't bisected by a divider line).
  hideBottomBorder?: boolean;
  onDragStart?: (e: React.DragEvent) => void;
  onDragEnd?: (e: React.DragEvent) => void;
  // Notifies the parent when the inline title editor opens/closes, so the
  // enclosing draggable wrapper can stop hijacking the mouse (otherwise a
  // click-drag to select text starts a row drag instead).
  onEditingChange?: (editing: boolean) => void;
}

export default function PinnedRow({ conv, onAttach, onSaveTitle, onMarkDone, onAddTask, taskCount = 0, focused, selected, suppressHover, justAdded, onFocus, draggable, hideHandle, bare, hideBottomBorder, onDragStart, onDragEnd, onEditingChange }: Props) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(conv.title);
  const [showProviderIcon] = useUIState('showProviderIcon');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!editing) setDraft(conv.title);
  }, [conv.title, editing]);

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  const beginEdit = () => {
    setEditing(true);
    onEditingChange?.(true);
  };
  const commit = () => {
    setEditing(false);
    onEditingChange?.(false);
    const v = draft.trim();
    if (v !== conv.title) onSaveTitle(v);
  };
  const cancel = () => {
    setEditing(false);
    onEditingChange?.(false);
    setDraft(conv.title);
  };

  // A Claude chat needs its session; a Codex chat has a thread instead, which
  // its own view creates on the first turn — so it must not be parked at
  // "starting…" while waiting for one.
  const ready = !!conv.sessionId || conv.provider === 'codex';
  // A Claude chat whose spawn never produced a session: the CLI's reason is in
  // the description, and the row must say so instead of "starting…" forever.
  const failed = !ready && conv.state === 'error';

  // Missing on legacy rows means Claude.
  const provider = conv.provider ?? 'claude';

  const handleRowClick = () => {
    // eslint-disable-next-line no-console
    console.log('[agentsflow] row clicked', { id: conv.id, sessionId: conv.sessionId, ready });
    onFocus();
    if (ready) onAttach();
  };

  return (
    <div
      data-focused={focused}
      data-selected={selected ? 'true' : undefined}
      data-testid={`pinned-row-${conv.id}`}
      draggable={draggable}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onClick={handleRowClick}
      className={`group grid grid-cols-[16px_200px_minmax(0,1fr)_auto] items-center gap-3 px-4 py-2.5 border-l-2 ${bare ? 'border-l-transparent' : (focused ? 'border-l-accent bg-panel2' : selected ? 'border-l-accent/60 bg-accent/10' : `border-l-transparent ${suppressHover ? '' : 'hover:bg-panel2'}`)} ${hideBottomBorder ? '' : 'border-b border-b-border'} cursor-pointer ${ready ? '' : 'opacity-80'} ${justAdded ? 'row-just-added' : ''}`}
      title={ready
        ? (conv.description ? `${conv.description}\n\nOpen terminal · drag to reorder` : 'Open terminal · drag to reorder')
        : failed ? `Could not start: ${conv.description}` : 'Session is still starting…'}
    >
      <span
        className="text-muted/60 group-hover:text-muted opacity-50 group-hover:opacity-100 cursor-grab active:cursor-grabbing shrink-0"
        title="Drag to reorder"
        aria-hidden
      >
        {!hideHandle && (
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><circle cx="4" cy="4" r="1.4"/><circle cx="4" cy="8" r="1.4"/><circle cx="4" cy="12" r="1.4"/><circle cx="9" cy="4" r="1.4"/><circle cx="9" cy="8" r="1.4"/><circle cx="9" cy="12" r="1.4"/></svg>
        )}
      </span>

      <div className="flex items-center gap-2 min-w-0">
        <span
          className={`inline-block w-2 h-2 rounded-full shrink-0 ${statusDotClass(conv)}`}
          title={conv.state || conv.status || 'idle'}
        />
        {/* The provider mark belongs to the name, not to the dot: extra air on
            its left, the normal gap on its right. */}
        {showProviderIcon && <ProviderIcon provider={provider} size={12} className="text-muted ml-1.5" title={providerName(provider)} />}
        <ChatKindPill conv={conv} />
        {/* Name on top; for a remote peer conversation, the machine it runs on
            sits on a second line underneath so the name keeps its full width. */}
        <div className="min-w-0 flex flex-col leading-tight">
          <div className="truncate text-text font-medium">{conv.displayName}</div>
          {conv.host && (
            <span className="truncate text-[10px] text-muted font-mono" title={conv.host}>⇅ {shortHost(conv.host)}</span>
          )}
        </div>
      </div>

      <div className="min-w-0 flex items-center gap-2">
        {editing ? (
          <input
            ref={inputRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); commit(); }
              if (e.key === 'Escape') { e.preventDefault(); cancel(); }
            }}
            onClick={(e) => e.stopPropagation()}
            className="flex-1 bg-panel border border-border rounded px-2 py-1 text-sm text-text outline-none focus:border-accent"
          />
        ) : (
          <div className="min-w-0 flex items-center gap-1 flex-1">
            <button
              type="button"
              onDoubleClick={(e) => { e.stopPropagation(); beginEdit(); }}
              onClick={(e) => e.stopPropagation()}
              className="min-w-0 truncate text-left text-sm select-text rounded px-1 -mx-1 hover:bg-bg/40 text-text/90"
              title="Double-click to rename"
            >
              {conv.title || <span className="text-muted italic">—</span>}
            </button>
            <button
              onClick={(e) => { e.stopPropagation(); beginEdit(); }}
              className="shrink-0 text-muted hover:text-accent p-1 rounded hover:bg-bg/40 opacity-60 group-hover:opacity-100"
              title="Rename title"
              aria-label="Rename title"
            >
              <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M11.207 2.5l2.293 2.293-8.5 8.5-2.293-.707-.707-2.293 8.5-8.5zm.707-.707l1-1a1 1 0 011.414 0l1.293 1.293a1 1 0 010 1.414l-1 1L11.914 1.793zM2 14h12v1H2v-1z"/></svg>
            </button>
          </div>
        )}
      </div>

      <div className="flex items-center gap-1">
        {failed
          ? <span className="min-w-0 max-w-[28rem] truncate text-xs text-err mr-1">{conv.description}</span>
          : !ready && <span className="shrink-0 text-xs text-muted italic mr-1">starting…</span>}
        {conv.keeper?.stalled && (
          <span
            className="shrink-0 text-[11px] font-semibold leading-none px-1.5 py-1 rounded border border-warn bg-warn/20 text-warn whitespace-nowrap"
            title={conv.keeper.stalled}
          >
            {KEEPER_STALLED_LABEL}
          </span>
        )}
        {conv.keeper?.keptAlive && (conv.contract === 'forever' || conv.contract === 'until-done') && (
          <span
            className="shrink-0 text-[11px] font-semibold leading-none px-1.5 py-1 rounded border whitespace-nowrap"
            style={{ color: KEEPER_TICK_COLOR, borderColor: KEEPER_TICK_COLOR, backgroundColor: contractTint(KEEPER_TICK_COLOR, 0x33) }}
            title={`${conv.contract === 'forever' ? 'Forever' : 'Until done'} — the Keeper keeps this chat going${conv.contractSource === 'skill' ? ' (turned on from inside the chat)' : conv.contractSource === 'inferred' ? ' (guessed from what the chat is doing)' : ''}. Stop it with "Stop" on the Keeper card.`}
          >
            {KEEPER_KEPT_ALIVE_LABEL}
          </span>
        )}
        {onAddTask && (
          <button
            onClick={(e) => { e.stopPropagation(); onAddTask(); }}
            className="text-xs text-muted hover:text-accent hover:bg-accent/10 px-2 py-1 rounded border border-transparent hover:border-accent/40 flex items-center gap-1 opacity-60 group-hover:opacity-100"
            title="Add a task under this conversation"
            aria-label="Add a task under this conversation"
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M7.25 2.5h1.5v4.75H13.5v1.5H8.75V13.5h-1.5V8.75H2.5v-1.5h4.75V2.5z"/></svg>
            {taskCount > 0 && <span className="tabular-nums">{taskCount}</span>}
          </button>
        )}
        {/* Gap before Done: it's the button that gets hit all day, so it must
            not sit flush against the "+" and invite a misclick. */}
        <button
          onClick={(e) => { e.stopPropagation(); onMarkDone(); }}
          className="ml-4 text-xs text-muted hover:text-ok hover:bg-ok/10 px-2 py-1 rounded border border-transparent hover:border-ok/40 flex items-center gap-1 opacity-70 group-hover:opacity-100"
          title="Mark done (moves to history, can be reopened)"
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M6.5 11.207L3.146 7.854l.708-.708L6.5 9.793l5.646-5.647.708.708L6.5 11.207z"/></svg>
          Done
        </button>
      </div>
    </div>
  );
}
