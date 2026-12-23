// The Mac's line to one paid voice session. The audio runs from the phone
// straight to the provider, so a session dropped without a confirmed close
// stays billed and stays talkable: once `end` is called this keeps trying.

import type { LogFn } from '../../types';
import { FrontendError, type FrontendConnection, type FrontendEvent, type VoiceFrontend } from '../contracts';
import type { Meter } from './budget';
import { delay, message, settledWithin } from './timing';

const RETRY_MS = 5_000;
const CLOSE_LIMIT_MS = 20_000;      // the adapter itself waits at most 15 s
const MIN_TRYING_MS = 30_000;       // a session ended by its own time limit still gets retries
/** The adapter also reports these when it only lost sight of the session: the audio may still be running. */
const UNCONFIRMED = ['connection_lost', 'close_timeout'];

const NO_CREDIT = ['no_credits', 'insufficient_quota', 'credit_balance_exhausted'];

/** The phone-facing code of a provider failure. */
export function liveCode(status: number, code: string): string {
  if (NO_CREDIT.includes(code)) return 'live:no_credits';
  if (code === 'no_key') return 'live:no_key';
  return `live:provider:${status}:${code.replace(/[^\w.-]+/g, '_').slice(0, 60) || 'unknown'}`;
}
export const liveCodeOf = (e: unknown): string => (e instanceof FrontendError ? liveCode(e.status, e.code) : liveCode(0, 'unknown'));

export interface ProviderLink {
  connection(): FrontendConnection | null;
  attach(): Promise<FrontendConnection>;
  /** Closes the paid session. With a connection the close command goes out before this returns. Never rejects. */
  end(reason: string): Promise<void>;
  /** Settles once the close is confirmed or given up; the meter then holds the final figure. */
  readonly ended: Promise<void>;
}

export function createProviderLink(o: {
  frontend: VoiceFrontend; providerSessionId: string; startedAt: number; maxSessionSec: number; meter: Meter;
  now: () => number; log: LogFn; ids: { sessionId: string; deviceId: string }; onEvent: (e: FrontendEvent) => void;
}): ProviderLink {
  let conn: FrontendConnection | null = null;
  let attaching: Promise<FrontendConnection> | null = null;
  let wasAttached = false;
  let endReason: string | null = null;
  let settled = false;
  let resolveEnded!: () => void;
  const ended = new Promise<void>((resolve) => { resolveEnded = resolve; });

  const settle = (seconds: number | null, { error, reason }: { error?: string; reason?: string } = {}): void => {
    if (settled) return;
    settled = true;
    o.meter.final(seconds);
    const { usageSec, costUsd } = o.meter.known();
    o.log('live.close', { ...o.ids, reason: endReason ?? reason ?? 'provider', ok: !error, usageSec, costUsd, ...(error ? { error } : {}) });
    resolveEnded();
  };

  const attach = (): Promise<FrontendConnection> => {
    if (conn) return Promise.resolve(conn);
    attaching ??= (async () => o.frontend.attach(o.providerSessionId, (e) => {
      if (e.type === 'closed') {
        if (UNCONFIRMED.includes(e.reason)) conn = attaching = null;
        else settle(e.usageSeconds, { reason: e.reason });
      }
      o.onEvent(e);
    }))().then((c) => {
      conn = c;
      wasAttached = true;
      if (settled) c.close().catch(() => {});   // came up after we gave up, or after the provider ended it
      return c;
    }, (e) => { attaching = null; throw e; });
    return attaching;
  };

  const run = async (): Promise<void> => {
    const deadline = Math.max(o.startedAt + o.maxSessionSec * 1000, o.now() + MIN_TRYING_MS);
    while (!settled) {
      try {
        if (!conn) {
          const pending = attach();
          if (!await settledWithin(pending, deadline - o.now())) break;
          await pending;
        }
        if (settled || !conn) return;
        const closing = (conn as FrontendConnection).close();
        if (await settledWithin(closing, CLOSE_LIMIT_MS)) {
          const r = await closing;
          if (!UNCONFIRMED.includes(r.reason)) { settle(r.usageSeconds); return; }
        }
        o.log('live.close', { ...o.ids, ok: false, error: 'not confirmed', retry: true });
      } catch (e) {
        // A session we were attached to that no longer exists has ended.
        if (wasAttached && e instanceof FrontendError && (e.status === 404 || e.status === 410)) { settle(null); return; }
        o.log('live.close', { ...o.ids, ok: false, error: e instanceof FrontendError ? e.code : message(e), retry: true });
      }
      conn = attaching = null;
      if (settled) return;
      o.meter.estimate();
      await delay(Math.min(RETRY_MS, deadline - o.now()));
      if (o.now() >= deadline) break;
    }
    settle(null, { error: 'gave up' });
  };

  return {
    connection: () => conn,
    attach,
    end(reason) {
      if (endReason === null && !settled) { endReason = reason; void run(); if (!settled) o.meter.estimate(); }
      return ended;
    },
    ended,
  };
}
