// Long-lived (one-year, inference-only) tokens, one per pooled account.
//
// A minted token lives in the keychain under its own service, keyed by the pool
// `Account.id` - never in the store and never in a log line (accounts are
// identified by id only). The keychain is read once at startup
// (`loadTokenCache`) and the in-memory cache is the source of truth from then
// on; `storeToken`/`forgetToken` keep both in step. A keychain that does not
// answer at startup (a busy Mac, a locked keychain) is not "no token": those
// accounts are pending, and are read again until it does answer.
//
// A token Claude Code rejected is remembered as a verdict: `hasToken` and
// `tokenFor` then report nothing, so every consumer falls back to the stored
// OAuth sign-in on its own.

import type { Account } from '../shared/types';
import { deleteKeychainItem, KeychainError, readKeychainItem, writeKeychainItem } from './keychain';

export const TOKEN_SERVICE = 'Peers Flow-longlived-token';

let service = TOKEN_SERVICE;
const cache = new Map<string, string>();
const rejected = new Map<string, string>();

/** Accounts whose keychain item could not be read yet: a token may well be there. */
const unreadable = new Set<string>();
/** Per account, how often its token was set or dropped; a read that started before the last change is stale. */
const changes = new Map<string, number>();
const listeners = new Set<() => void>();

/** The last delay repeats until every item has been read. */
const LOAD_RETRY_DELAYS_MS = [5_000, 15_000, 60_000];
let retryDelays: readonly number[] = LOAD_RETRY_DELAYS_MS;
let retryTimer: NodeJS.Timeout | null = null;
let retryAttempt = 0;
/** Bumped when the module is pointed elsewhere, so reads still in flight are dropped. */
let generation = 0;

function cancelRetry(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

function noteChange(accountId: string): void {
  changes.set(accountId, (changes.get(accountId) ?? 0) + 1);
  unreadable.delete(accountId);
}

/** Point the module at a self-test keychain service (null restores the real one). Also empties the cache and drops pending retries. */
export function __setServiceForTests(name: string | null): void {
  service = name ?? TOKEN_SERVICE;
  cache.clear();
  rejected.clear();
  unreadable.clear();
  changes.clear();
  cancelRetry();
  retryAttempt = 0;
  generation += 1;
}

/** Tests only; null restores the real delays. A retry already waiting is rescheduled with the new ones. */
export function __setLoadRetryDelaysForTests(delaysMs: number[] | null): void {
  retryDelays = delaysMs ?? LOAD_RETRY_DELAYS_MS;
  retryAttempt = 0;
  if (retryTimer) scheduleRetry();
}

/** Seed or drop a cache entry without touching the keychain. */
export function __setTokenForTests(accountId: string, token: string | undefined): void {
  if (token) cache.set(accountId, token);
  else cache.delete(accountId);
}

/** Reads the given items into the cache. Resolves to the ids that held a token and those the keychain did not answer for. */
async function readInto(ids: readonly string[]): Promise<{ withToken: string[]; notRead: string[] }> {
  const gen = generation;
  const withToken: string[] = [];
  const notRead: string[] = [];
  await Promise.all(ids.map(async (id) => {
    const before = changes.get(id);
    const r = await readKeychainItem({ service, account: id });
    // A token stored or forgotten while this read was in flight is the newer truth.
    if (gen !== generation || changes.get(id) !== before) return;
    if (r.state === 'unreadable') {
      unreadable.add(id); // whatever the cache holds stays
      notRead.push(id);
      return;
    }
    unreadable.delete(id);
    const token = r.state === 'found' ? r.value.trim() : '';
    if (token) {
      cache.set(id, token);
      withToken.push(id);
    } else {
      cache.delete(id);
    }
  }));
  return { withToken, notRead };
}

function scheduleRetry(): void {
  cancelRetry();
  if (unreadable.size === 0 || retryDelays.length === 0) return;
  const delay = retryDelays[Math.min(retryAttempt, retryDelays.length - 1)];
  retryAttempt += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void retryUnreadable();
  }, delay);
  retryTimer.unref();
}

async function retryUnreadable(): Promise<void> {
  const gen = generation;
  const ids = [...unreadable];
  if (ids.length === 0) return;
  const { withToken, notRead } = await readInto(ids);
  if (gen !== generation) return;
  console.log('[agentsflow][token] cache retry', { tried: ids.length, withToken, notRead });
  scheduleRetry();
  // "There is no token after all" is news too: consumers were told to wait.
  if (notRead.length < ids.length) fireTokensChanged();
}

/** Keychain → memory for every pooled account; called once at startup, before any spawn. */
export async function loadTokenCache(accounts: ReadonlyArray<Pick<Account, 'id'>>): Promise<void> {
  const gen = generation;
  const { withToken, notRead } = await readInto(accounts.map((a) => a.id));
  console.log('[agentsflow][token] cache loaded', { accounts: accounts.length, withToken, notRead });
  if (gen !== generation) return;
  retryAttempt = 0;
  scheduleRetry();
}

/** True while the keychain has not answered for this account: "not loaded yet", not "no token". */
export function tokenLoadPending(accountId: string | null | undefined): boolean {
  return !!accountId && unreadable.has(accountId);
}

/** Called when a token appears without anyone storing it: a late keychain read, or a verdict withdrawn. Returns the unsubscribe. */
export function onTokensChanged(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

function fireTokensChanged(): void {
  for (const cb of [...listeners]) {
    try {
      cb();
    } catch (err) {
      console.warn('[agentsflow][token] a tokens-changed listener failed', (err as Error)?.message ?? err);
    }
  }
}

/** Keychain (-U) + cache. Throws a KeychainError (which never carries the token) if the keychain refuses. */
export async function storeToken(accountId: string, token: string): Promise<void> {
  await writeKeychainItem({ service, account: accountId, value: token });
  noteChange(accountId);
  cache.set(accountId, token);
  rejected.delete(accountId);
  console.log('[agentsflow][token] stored', { accountId });
}

export async function forgetToken(accountId: string): Promise<void> {
  noteChange(accountId);
  cache.delete(accountId);
  rejected.delete(accountId);
  try {
    await deleteKeychainItem({ service, account: accountId });
  } catch (err) {
    console.warn('[agentsflow][token] the keychain item could not be deleted', {
      accountId,
      kind: err instanceof KeychainError ? err.kind : 'error',
    });
  }
  // A read that began before the delete finished may have found the item still there.
  noteChange(accountId);
  cache.delete(accountId);
  console.log('[agentsflow][token] forgotten', { accountId });
}

/** Cached AND not rejected. */
export function hasToken(accountId: string | null | undefined): boolean {
  return !!accountId && cache.has(accountId) && !rejected.has(accountId);
}

/** undefined when none or rejected, so consumers fall back to the OAuth path. */
export function tokenFor(accountId: string | null | undefined): string | undefined {
  return hasToken(accountId) ? cache.get(accountId as string) : undefined;
}

/** Claude Code refused this token; remembered until `storeToken` replaces it or `clearTokenRejected` withdraws the verdict. */
export function markTokenRejected(accountId: string, reason: string): void {
  rejected.set(accountId, reason);
  console.log('[agentsflow][token] rejected', { accountId, reason });
}

export function tokenRejectedReason(accountId: string): string | undefined {
  return rejected.get(accountId);
}

/** The refused tokens still in memory, for a later check whether the refusal holds. */
export function rejectedTokens(): Array<{ accountId: string; token: string }> {
  return [...rejected.keys()].flatMap((accountId) => {
    const token = cache.get(accountId);
    return token ? [{ accountId, token }] : [];
  });
}

/** Withdraw the verdict, so the token is used again. False when there was none. */
export function clearTokenRejected(accountId: string, why: string): boolean {
  if (!rejected.delete(accountId)) return false;
  console.log('[agentsflow][token] rejection cleared', { accountId, why });
  fireTokensChanged();
  return true;
}
