/**
 * Forking a chat that lives on THIS machine. One code path for the app's
 * "⑂ Fork" button (the `convs:fork` IPC) and for the `fork_conversation` MCP
 * tool, so a fork an agent makes and one the user clicks can never differ.
 *
 * Dependency-free on purpose (no `electron`): main hands in the store calls,
 * the transcript lookup, the Codex snapshot and the window; the tests drive it
 * against an in-memory store.
 */
import type { ChatKind, Conversation } from '../shared/types';
import { forkTitle } from '../shared/fork-title';

// How long a freshly minted fork can absorb further ⑂ clicks on its source
// before they start minting new forks again. Sized for "nothing happened, click
// it again" on a laggy UI — a burst lands inside a few seconds — not for a
// considered second branch minutes later. A fork with an unparseable createdAt
// scores NaN here and fails the comparison, which mints: the safe direction.
export const FORK_DEDUPE_WINDOW_MS = 30_000;

export type ForkRefusal = 'not_found' | 'no_session' | 'remote';

/**
 * Why a fork was refused. `name` is deliberately left as "Error": the Fork
 * button shows the IPC error text, and that must not change.
 */
export class ForkRefused extends Error {
  constructor(readonly reason: ForkRefusal, message: string) {
    super(message);
  }
}

export interface ForkDeps {
  getConversations: () => Conversation[];
  addConversation: (c: Conversation, opts: { afterConversationId: string }) => void;
  /** Has this session materialized a transcript anywhere on this machine? */
  transcriptExists: (cwd: string, sessionId: string) => boolean;
  /** What the source chat is for; a fork of a routine's chat is still that routine's work. */
  chatKindOf: (conv: Conversation) => ChatKind;
  /** Loads a Codex fork's thread (this is what performs the `thread/fork`). */
  codexSnapshot: (conversationId: string) => Promise<unknown>;
  /** A row was added: push the conversation list and the pinned order to the UI. */
  onAdded: () => void;
  newId: () => string;
  /** Milliseconds since the epoch. */
  now: () => number;
  log?: (message: string, detail: Record<string, unknown>) => void;
}

export interface ForkResult {
  conversationId: string;
  /** True when an un-opened fork made moments ago was handed back instead of a new one. */
  reused: boolean;
}

/**
 * Branch a copy of an existing conversation's session ON THE SAME PROVIDER. The
 * fork gets its own conversation entry and a pre-assigned session id; the
 * transcript itself is materialized lazily on the fork's first attach, which
 * runs `claude --resume <source> --fork-session --session-id <new>`. Forking is
 * the escape hatch when the original can neither be attached nor resumed — e.g.
 * a bg daemon stuck in a crash-respawn loop: `--fork-session` branches the
 * transcript without needing the resident session at all.
 *
 * Throws a ForkRefused when there is nothing to fork from.
 */
export async function forkConversation(conversationId: string, deps: ForkDeps): Promise<ForkResult> {
  const src = deps.getConversations().find((c) => c.id === conversationId);
  if (!src) throw new ForkRefused('not_found', `conversation ${conversationId} not found`);
  if (!src.sessionId) throw new ForkRefused('no_session', 'source session has no sessionId yet — nothing to fork');
  // A fork materializes from the transcript on THIS machine; v1 has no remote fork.
  if (src.host) throw new ForkRefused('remote', 'Forking is not available on remote peers yet');

  if (src.provider === 'codex') {
    const fork: Conversation = { ...src, id: deps.newId(), sessionId: '', provider: 'codex', daemonShort: '',
      title: forkTitle(src.title), description: 'Forked copy', state: 'idle', status: 'idle',
      pinned: true, attachments: [], lastResult: '', createdAt: new Date(deps.now()).toISOString(),
      forkFromSessionId: src.sessionId, delegatedByConversationId: undefined, unpinnedAt: undefined,
      // Explicit, not just spread: a legacy routine row has no chatKind of its own.
      chatKind: deps.chatKindOf(src) };
    deps.addConversation(fork, { afterConversationId: src.id });
    deps.onAdded();
    await deps.codexSnapshot(fork.id);
    return { conversationId: fork.id, reused: false };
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
  const cutoff = deps.now() - FORK_DEDUPE_WINDOW_MS;
  const unopened = deps.getConversations().find(
    (c) =>
      c.forkFromSessionId === src.sessionId &&
      c.sessionId &&
      Date.parse(c.createdAt) >= cutoff &&
      c.state === 'idle' &&
      c.status === 'idle' &&
      !deps.transcriptExists(c.directoryPath, c.sessionId),
  );
  if (unopened) {
    deps.log?.('reusing existing un-opened fork instead of creating another', {
      from: src.id, fromSession: src.sessionId, existing: unopened.id,
    });
    return { conversationId: unopened.id, reused: true };
  }

  const fork: Conversation = {
    id: deps.newId(),
    sessionId: deps.newId(),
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
    createdAt: new Date(deps.now()).toISOString(),
    lastPrompt: src.lastPrompt,
    forkFromSessionId: src.sessionId,
    // A fork of a routine's chat is still that routine's work, so it may notify.
    chatKind: deps.chatKindOf(src),
  };
  // The fork lands directly below its source in the pinned list, so versions
  // of the same task stay visually grouped in their section.
  deps.addConversation(fork, { afterConversationId: src.id });
  deps.onAdded();
  deps.log?.('forked conversation', { from: src.id, fromSession: src.sessionId, to: fork.id, toSession: fork.sessionId });
  return { conversationId: fork.id, reused: false };
}

// ---------------------------------------------------------------------------
// The `fork_conversation` MCP tool
// ---------------------------------------------------------------------------

export interface ForkConversationArgs {
  /** The chat to fork, by its Peers Flow conversation id. */
  conversationId?: unknown;
  /** The chat to fork, by its Claude session id / Codex thread id. */
  sessionId?: unknown;
  /** true = show the fork at once (switch to it and raise the window). Default false. */
  focus?: unknown;
}

export interface ForkEnvelopeDeps extends ForkDeps {
  /** Ask the app window to open this chat and come forward. False when there is no window to ask. */
  show: (conv: Conversation) => boolean;
}

type Lookup =
  | { ok: true; conv: Conversation }
  | { ok: false; envelope: Record<string, unknown> };

function describe(c: Conversation): Record<string, unknown> {
  return { conversationId: c.id, sessionId: c.sessionId || null, title: c.title, directory: c.displayName };
}

/** A chat by conversation id, else by session id — an agent holds either, and often mixes them up. */
function lookUp(token: string, convs: Conversation[]): Lookup {
  const byId = convs.find((c) => c.id === token);
  if (byId) return { ok: true, conv: byId };
  const bySession = convs.filter((c) => c.sessionId === token);
  if (bySession.length === 1) return { ok: true, conv: bySession[0] };
  if (bySession.length > 1) {
    return {
      ok: false,
      envelope: {
        status: 'failure', reason: 'ambiguous',
        error: `${bySession.length} chats share the session id "${token}". Pass the \`conversationId\` of the one to fork.`,
        candidates: bySession.map(describe),
      },
    };
  }
  return {
    ok: false,
    envelope: {
      status: 'failure', reason: 'not_found',
      error: `Unknown chat "${token}": no conversation in Peers Flow has that conversation id or session id. Call whoami for this chat's own ids.`,
    },
  };
}

function refusalEnvelope(reason: ForkRefusal, src: Conversation, fallback: string): Record<string, unknown> {
  if (reason === 'remote') {
    return {
      status: 'failure', reason, conversationId: src.id, host: src.host ?? null,
      error: `Forking is not available on remote peers yet: "${src.title || 'Untitled chat'}" runs on ${src.host}, and only chats on this Mac can be forked.`,
    };
  }
  if (reason === 'no_session') {
    return {
      status: 'failure', reason, conversationId: src.id,
      error: `"${src.title || 'Untitled chat'}" has no session id yet (it has not started, or is still starting), so there is nothing to fork. Try again once it has run its first turn.`,
    };
  }
  return { status: 'failure', reason, conversationId: src.id, error: fallback };
}

/**
 * `fork_conversation`: fork the named chat — or, with no id, the chat that
 * asked (`callerConversationId`, the same identity `whoami` reports) — through
 * the Fork button's own logic. Created in the background unless `focus` is
 * true. Never throws.
 */
export async function forkConversationEnvelope(
  args: ForkConversationArgs,
  callerConversationId: string,
  deps: ForkEnvelopeDeps,
): Promise<Record<string, unknown>> {
  const fail = (reason: string, error: string) => ({ status: 'failure', reason, error });
  // null counts as left out (some clients send it for an unset optional field).
  for (const k of ['conversationId', 'sessionId'] as const) {
    const v = args[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string') return fail('args', `\`${k}\` must be a string.`);
    // A blank id must not quietly turn into "fork the chat that is calling".
    if (!v.trim()) return fail('args', `\`${k}\` is empty. Leave both ids out to fork the chat that is calling.`);
  }
  if (args.focus !== undefined && args.focus !== null && typeof args.focus !== 'boolean') return fail('args', '`focus` must be a boolean.');
  const conversationId = typeof args.conversationId === 'string' ? args.conversationId.trim() : '';
  const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';

  const convs = deps.getConversations();
  let src: Conversation;
  if (conversationId || sessionId) {
    const first = lookUp(conversationId || sessionId, convs);
    if (!first.ok) return first.envelope;
    src = first.conv;
    if (conversationId && sessionId) {
      const second = lookUp(sessionId, convs);
      if (!second.ok) return second.envelope;
      if (second.conv.id !== src.id) {
        return fail('args', '`conversationId` and `sessionId` name two different chats. Pass only one of them.');
      }
    }
  } else {
    const self = callerConversationId ? convs.find((c) => c.id === callerConversationId) : undefined;
    if (!self) {
      return fail('args', 'Pass `conversationId` or `sessionId`: this session is not a chat Peers Flow knows, so there is no "this chat" to fork.');
    }
    src = self;
  }

  let result: ForkResult;
  try {
    result = await forkConversation(src.id, deps);
  } catch (err) {
    if (err instanceof ForkRefused) return refusalEnvelope(err.reason, src, err.message);
    return { status: 'failure', reason: 'error', conversationId: src.id, error: `Could not fork "${src.title || 'Untitled chat'}": ${(err as Error)?.message ?? String(err)}` };
  }

  // Read the row back: a Codex fork gets its thread id while it is loaded.
  const fork = deps.getConversations().find((c) => c.id === result.conversationId);
  if (!fork) return { status: 'failure', reason: 'error', conversationId: src.id, error: 'The fork was removed before it could be reported.' };
  const focused = args.focus === true ? deps.show(fork) : false;
  const provider = fork.provider === 'codex' ? 'codex' : 'claude';
  const where = focused
    ? 'Peers Flow switched to it.'
    : args.focus === true
      ? 'Peers Flow has no window to show it in right now; it is in the pinned list.'
      : 'It was created in the background: Peers Flow did not switch to it or raise its window.';
  const copy = provider === 'claude' ? ' Its history is copied from the original when the chat is first opened.' : '';
  return {
    status: 'success',
    conversationId: fork.id,
    sessionId: fork.sessionId || null,
    title: fork.title,
    directory: fork.displayName,
    directoryPath: fork.directoryPath,
    provider,
    forkedFrom: { conversationId: src.id, sessionId: src.sessionId, title: src.title },
    reused: result.reused,
    focused,
    note: result.reused
      ? `An un-opened fork of this chat made in the last ${FORK_DEDUPE_WINDOW_MS / 1000} seconds was returned instead of a duplicate. ${where}`
      : `The fork is a pinned chat directly below the original, which is untouched. ${where}${copy}`,
  };
}
