// The one place that answers "does Anthropic's server still accept this
// token". Local signs (a CLI error line, a keychain that did not answer) have
// flagged working tokens as dead, so nothing may call a token dead without two
// 401s from the server, and a token already flagged is re-checked on a schedule.
import { createHash } from 'node:crypto';
import type { HeaderBag } from './usage-probe';

export type TokenVerdict = 'alive' | 'dead' | 'unknown';
export interface ProbeResponse { status: number; headers: HeaderBag }
export interface TokenGuardDeps {
  probe: (token: string) => Promise<ProbeResponse>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string, fields: Record<string, unknown>) => void; // never given a token
}

export const CONFIRM_DELAY_MS = 3_000;
export const ALIVE_TTL_MS = 10 * 60_000;
/** Wait before each re-check of a rejected token; the last one repeats. */
export const RECHECK_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000];

const UNIFIED_PREFIX = 'anthropic-ratelimit-unified-';

export function verdictFromResponse(r: ProbeResponse): TokenVerdict {
  if (r.status >= 200 && r.status < 300) return 'alive';
  if (r.status === 401) return 'dead';
  // Unified rate-limit headers are per account: the server recognised the
  // token and only refused the spend. A bare 429 says nothing about it.
  if (r.status === 429 && Object.keys(r.headers).some(
    (k) => k.toLowerCase().startsWith(UNIFIED_PREFIX) && r.headers[k] !== undefined,
  )) return 'alive';
  return 'unknown';
}

export interface TokenGuard {
  verify(accountId: string, token: string): Promise<TokenVerdict>; // never throws
  recheckRejected(rejected: ReadonlyArray<{ accountId: string; token: string }>): Promise<string[]>;
  forget(accountId: string): void;
}

const HASH_LEN = 64;

/** Hash first: its fixed length keeps the account id readable back out of the key. */
function pairKey(accountId: string, token: string): string {
  return createHash('sha256').update(token).digest('hex') + accountId;
}

export function createTokenGuard(deps: TokenGuardDeps): TokenGuard {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const log = deps.log ?? ((msg: string, fields: Record<string, unknown>) => console.log(msg, fields));

  const aliveAt = new Map<string, number>();
  const inflight = new Map<string, Promise<TokenVerdict>>();
  const rechecks = new Map<string, { checks: number; lastAt: number }>();

  async function askServer(accountId: string, token: string): Promise<TokenVerdict> {
    let status = 0;
    let verdict: TokenVerdict = 'unknown';
    try {
      let res = await deps.probe(token);
      if (res.status === 401) {
        // One stray 401 must not condemn a token.
        await sleep(CONFIRM_DELAY_MS);
        res = await deps.probe(token);
      }
      status = res.status;
      verdict = verdictFromResponse(res);
    } catch {
      // No answer is no verdict. The error text stays out of the log: it can
      // quote the request header, which carries the token.
      status = 0;
      verdict = 'unknown';
    }
    try { log('[agentsflow][token] verify', { accountId, status, verdict }); } catch { /* verify never throws */ }
    return verdict;
  }

  function verify(accountId: string, token: string): Promise<TokenVerdict> {
    const key = pairKey(accountId, token);
    const at = aliveAt.get(key);
    if (at !== undefined) {
      if (now() - at < ALIVE_TTL_MS) return Promise.resolve('alive');
      aliveAt.delete(key);
    }
    const running = inflight.get(key);
    if (running) return running;
    const flight: Promise<TokenVerdict> = askServer(accountId, token).then((verdict) => {
      // forget() during the flight detaches it; its answer is then not kept.
      if (inflight.get(key) === flight) {
        inflight.delete(key);
        if (verdict === 'alive') aliveAt.set(key, now());
      }
      return verdict;
    });
    inflight.set(key, flight);
    return flight;
  }

  async function recheckRejected(
    rejected: ReadonlyArray<{ accountId: string; token: string }>,
  ): Promise<string[]> {
    const listed = new Set(rejected.map((r) => r.accountId));
    for (const id of rechecks.keys()) if (!listed.has(id)) rechecks.delete(id);

    const due: Array<Promise<string | null>> = [];
    for (const { accountId, token } of rejected) {
      const state = rechecks.get(accountId);
      if (!state) {
        rechecks.set(accountId, { checks: 0, lastAt: now() });
        // The rejection is newer than any cached "alive"; the first re-check
        // has to ask the server, not repeat the old answer.
        aliveAt.delete(pairKey(accountId, token));
        continue;
      }
      const delay = RECHECK_DELAYS_MS[Math.min(state.checks, RECHECK_DELAYS_MS.length - 1)];
      if (now() - state.lastAt < delay) continue;
      // Advanced before the await, so an overlapping call does not check it too.
      state.checks += 1;
      state.lastAt = now();
      due.push(verify(accountId, token).then((verdict) => {
        if (verdict !== 'alive') return null;
        // A later rejection is a new event and starts at the short delay again.
        if (rechecks.get(accountId) === state) rechecks.delete(accountId);
        return accountId;
      }));
    }
    return (await Promise.all(due)).filter((id): id is string => id !== null);
  }

  function forget(accountId: string): void {
    rechecks.delete(accountId);
    for (const map of [aliveAt, inflight]) {
      for (const key of map.keys()) if (key.slice(HASH_LEN) === accountId) map.delete(key);
    }
  }

  return { verify, recheckRejected, forget };
}
