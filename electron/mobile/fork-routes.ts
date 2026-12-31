// Forking a chat from the phone (contract C3). The copy itself is made by the
// desktop's own fork logic (electron/fork-conversation.ts, injected as deps.fork).
// On the desktop a copy's session is created when its terminal first opens; the
// phone has no terminal, so the copy's first message starts it (deps.startFork).

import type { ConversationSummary, ForkResponse, ReplyResponse } from '../../shared/mobile';
import type { Conversation } from '../../shared/types';
import { ForkRefused } from '../fork-conversation';
import { HttpError } from './server';
import type { ApiContext, RouteCtx } from './types';

const MAX_CLIENT_ID = 80;
const MAX_ERROR = 300;

const cwdOf = (c: Conversation): string => c.worktreePath ?? c.directoryPath;
const needsNewerMac = (): HttpError => new HttpError(503, 'unavailable', 'Forking needs a newer Peers Flow on the Mac');
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function clientIdOf(body: unknown): string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'bad_request', 'request body must be a JSON object');
  const v = (body as Record<string, unknown>).clientId;
  if (typeof v !== 'string' || v.length < 1 || v.length > MAX_CLIENT_ID) {
    throw new HttpError(400, 'bad_request', `clientId must be a string of 1-${MAX_CLIENT_ID} characters`);
  }
  return v;
}

function toHttpError(err: unknown): HttpError {
  if (!(err instanceof ForkRefused)) return new HttpError(503, 'unavailable', messageOf(err));
  switch (err.reason) {
    case 'not_found': return new HttpError(404, 'not_found', 'no such conversation');
    case 'no_session': return new HttpError(409, 'conflict', 'This chat has not started yet, so there is nothing to copy');
    case 'remote': return new HttpError(409, 'conflict', 'Chats on a remote computer cannot be forked yet');
  }
}

/** POST /conversations/:id/fork */
export function registerForkRoutes(ctx: ApiContext): void {
  const { deps, idem } = ctx;
  const inflight = new Map<string, Promise<ForkResponse>>();

  const forkOnce = async (r: RouteCtx, key: string): Promise<ForkResponse> => {
    const conv = deps.store.getConversation(r.params.id);
    if (!conv) throw new HttpError(404, 'not_found', 'no such conversation');
    if (conv.provider === 'codex') throw new HttpError(503, 'unavailable', 'Codex chats are read-only on the phone for now');
    if (!deps.fork) throw needsNewerMac();
    const logBase = { deviceId: r.device?.id, conversationId: conv.id };
    let made: { conversationId: string; reused: boolean };
    try {
      made = await deps.fork(conv.id);
    } catch (err) {
      deps.log('fork', { ...logBase, ok: false, error: messageOf(err).slice(0, MAX_ERROR) });
      throw toHttpError(err);
    }
    const out: ForkResponse = { conversationId: made.conversationId, title: deps.store.getConversation(made.conversationId)?.title ?? '' };
    if (made.reused) out.reused = true;
    idem.set(key, out);
    deps.log('fork', { ...logBase, ok: true, reused: made.reused });
    return out;
  };

  // Exactly-once like the spawn route: a retry joins the running fork, a later one gets the same answer.
  ctx.server.addRoute('POST', '/conversations/:id/fork', 'talk', async (r): Promise<ForkResponse> => {
    const key = `fork:${clientIdOf(r.body)}`;
    const running = inflight.get(key);
    if (running) return { ...(await running), duplicate: true };
    const cached = idem.get(key) as ForkResponse | undefined;
    if (cached) return { ...cached, duplicate: true };
    const p = forkOnce(r, key);
    inflight.set(key, p);
    try { return await p; } finally { inflight.delete(key); }
  });
}

/** A copy that has not been started on the Mac. */
export function isPendingFork(conv: Conversation): boolean {
  return !!conv.forkFromSessionId && conv.provider !== 'codex' && !conv.host && !conv.daemonShort
    && conv.state === 'idle' && conv.status === 'idle';
}

function ownTranscript(ctx: ApiContext, conv: Conversation): string | null {
  return conv.sessionId ? ctx.deps.findTranscript(cwdOf(conv), conv.sessionId) : null;
}

/**
 * The transcript file a chat's messages come from; null when there is none. A
 * copy that has not started shows the original's: once it runs, its own file
 * holds the same entries under the same ids.
 */
export function transcriptFor(ctx: ApiContext, conv: Conversation): string | null {
  const own = ownTranscript(ctx, conv);
  if (own || !conv.forkFromSessionId) return own;
  return ctx.deps.findTranscript(cwdOf(conv), conv.forkFromSessionId);
}

/** The chat a copy was made from, while it is still in the list. */
function originalOf(ctx: ApiContext, conv: Conversation): Conversation | undefined {
  const from = conv.forkFromSessionId;
  return from ? ctx.deps.store.getConversations().find((c) => c.sessionId === from) : undefined;
}

/**
 * Adds forkOf / pendingFork to a summary. A new copy's row has no model, so until
 * it starts it shows the original's: the one its first message will start it on
 * (and save on the row). Runs for every chat on every sweep:
 * no file access, and only copies (a handful) look through the list.
 */
export function decorateForkSummary(ctx: ApiContext, conv: Conversation, s: ConversationSummary): ConversationSummary {
  if (!conv.forkFromSessionId) return s;
  const out = { ...s };
  const original = originalOf(ctx, conv);
  if (original) out.forkOf = original.id;
  if (isPendingFork(conv)) {
    out.pendingFork = true;
    const model = conv.model || original?.model;
    if (model) out.model = model;
  }
  return out;
}

// Starts under way, per gateway and chat: two first messages must not make two sessions.
const startsByContext = new WeakMap<ApiContext, Map<string, Promise<ReplyResponse>>>();

/** The first message of a pending fork starts it. null = not a pending fork, send as usual. */
export async function maybeStartPendingFork(ctx: ApiContext, conv: Conversation, text: string,
  o: { deviceId?: string; clientId: string; op: 'reply' | 'answer' }): Promise<ReplyResponse | null> {
  let starts = startsByContext.get(ctx);
  if (!starts) startsByContext.set(ctx, starts = new Map());
  const running = starts.get(conv.id);
  if (running) { await running; return null; }

  if (!isPendingFork(conv) || ownTranscript(ctx, conv)) return null;
  const startFork = ctx.deps.startFork;
  if (!startFork) throw needsNewerMac();

  const start = async (): Promise<ReplyResponse> => {
    ctx.progress(o.deviceId, { clientId: o.clientId, op: o.op, stage: 'starting', conversationId: conv.id });
    try {
      const model = conv.model || originalOf(ctx, conv)?.model;
      await startFork(model ? { ...conv, model } : conv, text);
      return { ok: true, via: 'fork-start' };
    } catch (err) {
      const line = messageOf(err).split('\n').map((l) => l.trim()).find(Boolean) ?? 'The copy could not be started';
      return { ok: false, error: line.slice(0, MAX_ERROR) };
    }
  };
  const p = start();
  starts.set(conv.id, p);
  try { return await p; } finally { starts.delete(conv.id); }
}
