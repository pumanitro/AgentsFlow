// Switchable pool of Anthropic accounts.
//
// The problem: one account's 5-hour session window runs out, and the only way
// back to work is `/login` in the CLI plus a browser round-trip. The fix here is
// to sign each account in ONCE, into its own isolated credential home, and then
// switch between them by moving credentials into the single keychain slot Claude
// Code actually reads. A switch is a keychain write — no browser, no login.
//
// How the isolation works (verified against CLI 2.1.220, not assumed):
//   • Claude Code reads OAuth credentials from keychain service
//     "Claude Code-credentials", account = $USER.
//   • With CLAUDE_CONFIG_DIR set, that service name gains a suffix derived from
//     the config dir: `Claude Code-credentials-<sha256(NFC(dir)).hex[0..8]>`,
//     and the config JSON moves to `<dir>/.claude.json`. So each config dir is
//     a completely separate login.
// We exploit that twice: as the per-account vault, and as the switch mechanism.
//
// CONSEQUENCE — `configDir` is permanent. The keychain slot name is derived from
// the path, so moving or renaming a vault dir orphans that account's credentials
// and forces a fresh login. Never "tidy up" these paths.
//
// Three invariants this module must never break:
//   1. The main slot's JSON also holds `mcpOAuth` (tokens for MCP servers, which
//      are NOT account-scoped). Every write MERGES — only `claudeAiOauth` is
//      ever replaced. Overwriting wholesale would silently sign the user out of
//      every OAuth MCP server they use.
//   2. Before overwriting the main slot we sync it back to the outgoing
//      account's vault, so a token rotation that happened while it was active is
//      preserved. Skipping this strands the vault on a dead refresh token.
//   3. The ACTIVE account's credentials exist in two slots at once — the main
//      one and its own vault — and a refresh invalidates the token it was bought
//      with. So only ONE party may ever refresh them: the CLI. We mirror; we do
//      not rotate behind its back. See "Reconciliation" below, which is the
//      whole of the fix for the "Login expired · Please run /login" bug.
//
// Nothing here logs token material — accounts are identified in logs by email
// and uuid only.

import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import type { Account, ProbeAccountResult } from '../shared/types';
import { deleteKeychainItem, KeychainError, readKeychainJson, writeKeychainItem } from './keychain';
import type { KeychainJsonRead } from './keychain';
import type { TokenVerdict } from './token-guard';

const MAIN_SERVICE = 'Claude Code-credentials';
// Pre-switch snapshot of the main slot. Lives in the keychain rather than a file
// so recovery never puts a token on disk.
const BACKUP_SERVICE = 'Claude Code-credentials-agentsflow-backup';

// Claude Code's public OAuth client, and the endpoint that exchanges a refresh
// token for a fresh access token. Both extracted from the CLI itself.
const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';

// Refresh when the access token has less than this left. Access tokens live ~3h.
const REFRESH_SKEW_MS = 5 * 60 * 1000;
// Refresh tokens are good for ~30 days and each use resets that clock, so a
// daily sweep keeps every pooled account permanently signed in.
const KEEP_WARM_INTERVAL_MS = 24 * 60 * 60 * 1000;

const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';

export interface OAuthCredentials {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  refreshTokenExpiresAt?: number;
  scopes?: string[];
  subscriptionType?: string;
  rateLimitTier?: string;
}

// ---------------------------------------------------------------------------
// Keychain naming — must match the CLI exactly or we read/write the wrong slot
// ---------------------------------------------------------------------------

/**
 * The keychain service name Claude Code uses for a given config dir. Pass
 * undefined for the default (`~/.claude`) home, which carries no suffix.
 * Mirrors the CLI: `Claude Code-credentials` + `-sha256(NFC(dir))[0..8]`.
 */
export function serviceNameFor(configDir?: string | null): string {
  if (!configDir) return MAIN_SERVICE;
  const normalized = configDir.normalize('NFC');
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').substring(0, 8);
  return `${MAIN_SERVICE}-${hash}`;
}

/** The keychain *account* the CLI files credentials under. */
export function keychainAccount(): string {
  let user: string;
  try {
    user = process.env.USER || os.userInfo().username;
  } catch {
    user = 'claude-code-user';
  }
  return /^[a-zA-Z0-9._-]+$/.test(user) ? user : 'claude-code-user';
}

// ---------------------------------------------------------------------------
// Small process/HTTP helpers
// ---------------------------------------------------------------------------

function httpPostForm(url: string, form: Record<string, string>): Promise<{ status: number; body: string }> {
  const payload = new URLSearchParams(form).toString();
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(payload),
          Accept: 'application/json',
        },
        timeout: 15_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c as Buffer));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('token request timed out')));
    req.on('error', reject);
    req.end(payload);
  });
}

// ---------------------------------------------------------------------------
// Keychain slot access
// ---------------------------------------------------------------------------

// Three readers, because "the slot is empty" and "the keychain did not answer"
// call for opposite actions. Rule: no write ever follows an unreadable read.

/** Full JSON blob of a keychain slot (claudeAiOauth + mcpOAuth + anything else), or why there is none. */
function readSlot(service: string): Promise<KeychainJsonRead> {
  return readKeychainJson({ service, account: keychainAccount() });
}

/** Null only when the slot does not exist; throws KeychainError when it could not be read. For any read a write depends on. */
async function readSlotStrict(service: string): Promise<Record<string, unknown> | null> {
  const r = await readSlot(service);
  if (r.state === 'unreadable') throw new KeychainError('read', r.kind, r.detail);
  return r.state === 'found' ? r.json : null;
}

/** Null for both. Only for questions where "don't know" and "nothing there" lead to doing nothing. */
async function readSlotLenient(service: string): Promise<Record<string, unknown> | null> {
  const r = await readSlot(service);
  return r.state === 'found' ? r.json : null;
}

async function writeSlotRaw(service: string, blob: Record<string, unknown>): Promise<void> {
  await writeKeychainItem({ service, account: keychainAccount(), value: JSON.stringify(blob) });
}

async function deleteSlot(service: string): Promise<void> {
  try {
    await deleteKeychainItem({ service, account: keychainAccount() });
  } catch (err) {
    console.warn('[agentsflow][accounts] could not delete a stored sign-in', (err as Error)?.message ?? err);
  }
}

function parseOAuth(blob: Record<string, unknown> | null): OAuthCredentials | null {
  const o = blob?.claudeAiOauth as Record<string, unknown> | undefined;
  if (!o || typeof o.accessToken !== 'string' || !o.accessToken) return null;
  return {
    accessToken: o.accessToken,
    refreshToken: typeof o.refreshToken === 'string' ? o.refreshToken : undefined,
    expiresAt: typeof o.expiresAt === 'number' ? o.expiresAt : undefined,
    refreshTokenExpiresAt: typeof o.refreshTokenExpiresAt === 'number' ? o.refreshTokenExpiresAt : undefined,
    scopes: Array.isArray(o.scopes) ? (o.scopes as string[]) : undefined,
    subscriptionType: typeof o.subscriptionType === 'string' ? o.subscriptionType : undefined,
    rateLimitTier: typeof o.rateLimitTier === 'string' ? o.rateLimitTier : undefined,
  };
}

/**
 * Replace ONLY `claudeAiOauth` in a slot, preserving every sibling key.
 * See invariant (1) at the top of the file — `mcpOAuth` lives here too.
 */
export function mergeOAuthInto(
  existing: Record<string, unknown> | null,
  oauth: OAuthCredentials,
): Record<string, unknown> {
  return { ...(existing ?? {}), claudeAiOauth: oauth };
}

async function writeOAuthToSlot(service: string, oauth: OAuthCredentials): Promise<void> {
  // Strict: merging into "nothing" because the read timed out would drop mcpOAuth.
  const existing = await readSlotStrict(service);
  await writeSlotRaw(service, mergeOAuthInto(existing, oauth));
}

/**
 * Whether main holds what we just wrote. `security` already reported success,
 * so a read-back that gets no answer is not a failure: undoing or abandoning
 * the write there would leave one account's login under another one's name.
 */
async function mainHolds(accessToken: string): Promise<boolean> {
  const after = await readSlot(MAIN_SERVICE);
  if (after.state === 'unreadable') {
    console.warn('[agentsflow][accounts] could not read the signed-in slot back after writing it', { kind: after.kind });
    return true;
  }
  return parseOAuth(after.state === 'found' ? after.json : null)?.accessToken === accessToken;
}

/** Credentials of a pooled account, straight from its own vault slot. */
export async function readAccountCreds(account: Account): Promise<OAuthCredentials | null> {
  return parseOAuth(await readSlotLenient(serviceNameFor(account.configDir)));
}

// ---------------------------------------------------------------------------
// Token refresh — headless, no browser
// ---------------------------------------------------------------------------

function isExpiring(creds: OAuthCredentials): boolean {
  if (!creds.expiresAt) return false;
  return creds.expiresAt - Date.now() < REFRESH_SKEW_MS;
}

/**
 * Exchange the refresh token for a fresh access token. The response rotates the
 * refresh token too, so the caller MUST persist the result or the account is
 * left holding a spent one.
 */
export async function refreshCredentials(creds: OAuthCredentials): Promise<OAuthCredentials> {
  if (!creds.refreshToken) throw new Error('no refresh token stored for this account');
  const form: Record<string, string> = {
    grant_type: 'refresh_token',
    client_id: CLIENT_ID,
    refresh_token: creds.refreshToken,
  };
  if (creds.scopes?.length) form.scope = creds.scopes.join(' ');

  const resp = await httpPostForm(TOKEN_URL, form);
  if (resp.status < 200 || resp.status >= 300) {
    throw new TokenRefreshError(resp.status);
  }
  let json: any;
  try {
    json = JSON.parse(resp.body);
  } catch {
    throw new Error('token refresh returned unparseable data');
  }
  if (typeof json?.access_token !== 'string') throw new Error('token refresh returned no access token');

  const expiresIn = Number(json.expires_in);
  return {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : creds.refreshToken,
    expiresAt: Number.isFinite(expiresIn) ? Date.now() + expiresIn * 1000 : undefined,
    // The refresh response doesn't restate these, so carry the stored values.
    refreshTokenExpiresAt: creds.refreshTokenExpiresAt,
    scopes: typeof json.scope === 'string' ? json.scope.split(' ') : creds.scopes,
    subscriptionType: creds.subscriptionType,
    rateLimitTier: creds.rateLimitTier,
  };
}

/** The token endpoint said no. `rejected` separates a dead token from weather. */
export class TokenRefreshError extends Error {
  constructor(public readonly status: number) {
    super(`token refresh rejected (HTTP ${status})`);
    this.name = 'TokenRefreshError';
  }
  /**
   * 400/401 from the token endpoint means the refresh token itself is no
   * good — spent, revoked, or past its 30 days. Nothing on our side changes
   * that. 5xx, 429 and timeouts are the endpoint's problem and may pass.
   */
  get rejected(): boolean {
    return this.status === 400 || this.status === 401;
  }
}

// ---------------------------------------------------------------------------
// Revocation — knowing when an account is DEAD rather than merely unreadable
// ---------------------------------------------------------------------------
// A refresh token is single-use. When several processes share one (every
// `claude` daemon on the active login holds the same copy) and two of them
// refresh close together, the second use trips the server's reuse detection
// and the entire token family is revoked: every access token answers "401
// OAuth access token has been revoked" and every refresh answers 400. That is
// what happened at 03:47 on 2026-08-21. For 85 minutes afterwards the repair
// loop below re-wrote the dead vault copy into the main slot once a minute, the
// account's row showed "?", and rotation — which never chooses an account it
// cannot read — had nothing to say. The pool knew the account was unusable
// and had no word for it.
//
// This gives it the word. A rejected refresh is a strike; three strikes, or
// one strike against a copy whose access token has already expired (so there
// is nothing usable left anywhere), marks the account revoked. A revoked
// account is shown as "sign in again", is never written into the main slot,
// and — when it is the active one — is switched away from at once.
const REVOKED_AFTER_STRIKES = 3;

const refreshStrikes = new Map<string, number>();
const revokedById = new Map<string, string>();
type RevokedListener = (account: Account, reason: string) => void;
const revokedListeners = new Set<RevokedListener>();

/** Pure: whether a run of rejections amounts to "this account is dead". */
export function revocationVerdict(opts: { strikes: number; accessTokenExpired: boolean }): boolean {
  return opts.strikes >= REVOKED_AFTER_STRIKES || opts.accessTokenExpired;
}

export function isRevoked(accountId: string): boolean {
  return revokedById.has(accountId);
}

export function revokedReason(accountId: string): string | undefined {
  return revokedById.get(accountId);
}

/** Forget a revocation — on removal, or when the login is seen working again. */
export function clearRevoked(accountId: string): void {
  refreshStrikes.delete(accountId);
  revokedById.delete(accountId);
}

export function onAccountRevoked(cb: RevokedListener): () => void {
  revokedListeners.add(cb);
  return () => { revokedListeners.delete(cb); };
}

function markRevoked(account: Account, reason: string): void {
  revokedById.set(account.id, reason);
  console.warn('[agentsflow][accounts] account revoked — it needs a fresh sign-in', { email: account.email, reason });
  for (const cb of revokedListeners) {
    try { cb(account, reason); } catch (err) { console.warn('[agentsflow][accounts] revoked listener threw', (err as Error)?.message ?? err); }
  }
}

/**
 * `refreshCredentials` with the strike accounting. Every refresh in this module
 * goes through here so a dead account is recognised wherever it is first met —
 * a standby freshen, a switch target, or the repair of the active slot.
 */
async function refreshFor(account: Account, creds: OAuthCredentials): Promise<OAuthCredentials> {
  try {
    const fresh = await refreshCredentials(creds);
    refreshStrikes.delete(account.id);
    if (revokedById.delete(account.id)) {
      console.log('[agentsflow][accounts] account is signed in again', { email: account.email });
    }
    return fresh;
  } catch (err) {
    if (err instanceof TokenRefreshError && err.rejected && !revokedById.has(account.id)) {
      const strikes = (refreshStrikes.get(account.id) ?? 0) + 1;
      refreshStrikes.set(account.id, strikes);
      const accessTokenExpired = Boolean(creds.expiresAt && creds.expiresAt < Date.now());
      if (revocationVerdict({ strikes, accessTokenExpired })) {
        markRevoked(
          account,
          `${account.email}'s sign-in was revoked (the token server rejected its refresh token${accessTokenExpired ? ' and its access token has expired' : ` ${strikes}×`}). Remove it and add it again.`,
        );
      }
    }
    throw err;
  }
}

/**
 * Refresh a vault's login and store the result there. The vault is read BEFORE
 * the refresh: once the old refresh token is spent the new one must be written,
 * and finding out only then that the slot cannot be read would lose the login.
 */
async function refreshVault(account: Account, creds: OAuthCredentials): Promise<OAuthCredentials> {
  const service = serviceNameFor(account.configDir);
  const blob = await readSlotStrict(service);
  const fresh = await refreshFor(account, creds);
  await writeSlotRaw(service, mergeOAuthInto(blob, fresh));
  return fresh;
}

/** Refresh-if-needed, persisting any rotation back into the account's vault. */
export async function ensureFresh(account: Account, creds: OAuthCredentials): Promise<OAuthCredentials> {
  if (!isExpiring(creds)) return creds;
  const fresh = await refreshVault(account, creds);
  console.log('[agentsflow][accounts] refreshed token', { email: account.email });
  return fresh;
}

// ---------------------------------------------------------------------------
// On-demand freshen — how a STANDBY account stays readable around the clock
// ---------------------------------------------------------------------------
// Access tokens live only a few hours; the daily keep-warm sweep exists for the
// 30-day refresh token, not for them. So by night every standby account's token
// is dead, the usage endpoint rejects it, and rotation reads "no other account
// is below 95%" while accounts with real headroom sit unreadable (2026-08-20).
// Refreshing at the moment a meter is about to be read closes that hole.
//
// MUST NOT re-mint the ACTIVE account's token: the CLI holds the main-slot copy
// of its refresh token, and rotating it under a running session is the exact
// sequence that ends in "Login expired". The active vault stays fresh via
// mirroring instead. Callers pass their idea of which account is active, but
// the invariant does not rely on them — an account whose credentials ARE the
// ones in the main slot is refused here, whatever the caller believed.

// A refresh that failed must not be retried on every 60s tick all night.
const FRESHEN_RETRY_MS = 10 * 60 * 1000;

/** A pass in flight, tagged with whether it doubts the stored expiry. */
interface FreshenRun { p: Promise<boolean>; distrust: boolean }

const freshenInflight = new Map<string, FreshenRun>();
const freshenFailedAt = new Map<string, number>();
const freshenDistrustedAt = new Map<string, number>();

/**
 * Whether these are the credentials the CLI is running on — the one account
 * whose refresh token must never be re-minted behind its back.
 *
 * Asked two ways because either alone has a hole. Identity is definitive but
 * absent for an account added before the pool recorded uuids; the token
 * comparison catches the mirrored copy but not one that has already diverged
 * (the CLI rotated main and our vault copy is stale). Together they cover
 * every case a caller's `activeId` could be wrong about.
 */
async function holdsMainSlot(account: Account, creds: OAuthCredentials): Promise<boolean> {
  const main = await readSlot(MAIN_SERVICE);
  // Not knowing what the CLI holds is no permission to spend a refresh token.
  if (main.state === 'unreadable') return true;
  const mainCreds = parseOAuth(main.state === 'found' ? main.json : null);
  // Token-slot mode: a main slot with no refresh token means no CLI process
  // holds ANY refresh family, so there is nobody to race and the app is the
  // vault's only refresher. (A main copy identical to these creds is still
  // refused below — it is the same refresh-less login, and there is nothing a
  // refresh could buy it.) See "Token-slot mode".
  if (isTokenBlob(mainCreds) && mainCreds!.accessToken !== creds.accessToken) return false;
  const signedInAs = cachedLoginIdentity();
  if (signedInAs.accountUuid && signedInAs.accountUuid === account.accountUuid &&
      compareMembership(signedInAs, account) !== 'different') return true;
  return sameCreds(mainCreds, creds);
}

/**
 * Positive proof that this account is NOT the login the CLI is running on.
 *
 * For the caller that has no recorded active account and must still decide.
 * Absence of proof is never proof: an unknown uuid on either side answers
 * false, which callers must read as "leave this one alone". Token equality is
 * deliberately not consulted here — it goes stale the moment the CLI rotates
 * its own copy, and a stale comparison is exactly how the active account gets
 * mistaken for a standby one.
 */
export function provablyNotTheLogin(account: Account): boolean {
  return compareMembership(cachedLoginIdentity(), account) === 'different';
}

export interface FreshenOptions {
  /** Retry through the post-failure back-off (a manual refresh, an urgent pass). */
  force?: boolean;
  /**
   * Re-mint even though the stored expiry still looks valid. For use after the
   * server has actually rejected the token — a rejection outranks our own
   * bookkeeping, which is the only witness `isExpiring` consults.
   */
  distrustStoredExpiry?: boolean;
}

/**
 * Make a standby account's access token usable if it isn't. Returns whether a
 * new token was actually minted, so a caller can tell "nothing needed doing"
 * from "try that read again".
 *
 * Failures are swallowed: the caller is about to read usage, and a failed
 * refresh simply leaves that read unreadable — as it was before, minus the
 * silence in the log.
 */
export function freshenAccountToken(account: Account, opts: FreshenOptions = {}): Promise<boolean> {
  const { force = false, distrustStoredExpiry = false } = opts;
  const running = freshenInflight.get(account.id);
  if (running) {
    // Sharing a pass in flight is right only when it answers the same question.
    // A plain freshen BELIEVES the stored expiry, which is the one thing a
    // rejection-driven pass exists to doubt — riding it would return its
    // "nothing needed doing" and silently skip the re-mint that the endpoint
    // just told us was needed. Wait for it instead, then ask properly.
    if (!distrustStoredExpiry || running.distrust) return running.p;
    return running.p.then((minted) => (minted ? true : freshenAccountToken(account, opts)));
  }
  if (!force && Date.now() - (freshenFailedAt.get(account.id) ?? 0) < FRESHEN_RETRY_MS) {
    return Promise.resolve(false);
  }
  // Distrusting the stored expiry means nothing else limits the rate, so this
  // path carries its own back-off: otherwise a token the server keeps refusing
  // for some other reason would be re-minted on every tick all night.
  if (distrustStoredExpiry && Date.now() - (freshenDistrustedAt.get(account.id) ?? 0) < FRESHEN_RETRY_MS) {
    return Promise.resolve(false);
  }

  const p = (async () => {
    try {
      const creds = await readAccountCreds(account);
      if (!creds) return false;
      // No stored expiry at all means we cannot forecast; treat that as stale
      // rather than as healthy, or the account stays invisible forever.
      if (!distrustStoredExpiry && creds.expiresAt && !isExpiring(creds)) return false;

      // The safety net for the invariant above, independent of any caller.
      if (await holdsMainSlot(account, creds)) return false;

      if (distrustStoredExpiry) freshenDistrustedAt.set(account.id, Date.now());
      const wasRevoked = revokedById.has(account.id);
      await refreshVault(account, creds);
      freshenFailedAt.delete(account.id);
      console.log('[agentsflow][accounts] freshened a standby token', {
        email: account.email,
        afterRejection: distrustStoredExpiry,
        recovered: wasRevoked,
      });
      return true;
    } catch (err) {
      freshenFailedAt.set(account.id, Date.now());
      // A revoked account is already on the status line and in the panel; the
      // retry that keeps checking whether it came back does not need to say so
      // every ten minutes.
      if (!revokedById.has(account.id)) {
        console.warn('[agentsflow][accounts] token freshen failed — meters stay unreadable', {
          email: account.email,
          error: (err as Error)?.message ?? String(err),
        });
      }
      return false;
    }
  })().finally(() => { freshenInflight.delete(account.id); });
  freshenInflight.set(account.id, { p, distrust: distrustStoredExpiry });
  return p;
}

// ---------------------------------------------------------------------------
// ~/.claude.json — swap the recorded account identity alongside the tokens
// ---------------------------------------------------------------------------

export function mainConfigJsonPath(): string {
  return path.join(os.homedir(), '.claude.json');
}

function vaultConfigJsonPath(configDir: string): string {
  return path.join(configDir, '.claude.json');
}

/**
 * The CLI guards `.claude.json` with a mkdir-based mutex. Honour it so we never
 * interleave with a concurrent CLI write. A lock older than STALE_MS is assumed
 * abandoned (a crashed CLI would otherwise block switching forever).
 */
export async function withConfigLock<T>(fn: () => Promise<T>, configPath = mainConfigJsonPath()): Promise<T> {
  const lockDir = `${configPath}.lock`;
  const STALE_MS = 10_000;
  const DEADLINE_MS = 5_000;
  const start = Date.now();
  let held = false;
  while (Date.now() - start < DEADLINE_MS) {
    try {
      fs.mkdirSync(lockDir);
      held = true;
      break;
    } catch {
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > STALE_MS) {
          fs.rmdirSync(lockDir);
          continue;
        }
      } catch {
        continue; // vanished between mkdir and stat — retry immediately
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  try {
    return await fn();
  } finally {
    if (held) {
      try { fs.rmdirSync(lockDir); } catch { /* someone else cleaned up */ }
    }
  }
}

/**
 * Copy `oauthAccount` from the target vault's config into the main one, leaving
 * every other key of that (large) file untouched. Exported for testing.
 */
export function mergeOAuthAccount(mainJson: any, vaultJson: any): any {
  const account = vaultJson?.oauthAccount;
  if (!account) return mainJson;
  return { ...mainJson, oauthAccount: account };
}

async function patchMainConfigIdentity(configDir: string): Promise<void> {
  let vaultJson: any = null;
  try {
    vaultJson = JSON.parse(fs.readFileSync(vaultConfigJsonPath(configDir), 'utf8'));
  } catch {
    return; // vault has no recorded identity — tokens alone still switch fine
  }
  if (!vaultJson?.oauthAccount) return;

  await withConfigLock(async () => {
    const target = mainConfigJsonPath();
    let mainJson: any = {};
    try {
      mainJson = JSON.parse(fs.readFileSync(target, 'utf8'));
    } catch {
      mainJson = {};
    }
    const merged = mergeOAuthAccount(mainJson, vaultJson);
    const tmp = `${target}.agentsflow.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(merged), { mode: 0o600 });
    fs.renameSync(tmp, target);
  });
}

// ---------------------------------------------------------------------------
// Vault lifecycle
// ---------------------------------------------------------------------------

export function vaultRoot(): string {
  return path.join(os.homedir(), '.agentsflow', 'accounts');
}

// Any real address, not just gmail.com: a Google Workspace account signs in
// through the same Google flow but carries its own domain, and Anthropic logins
// are not Google-bound anyway. Shape-check only — whether the address can
// actually authorise is settled by the login itself, not by a regex.
const EMAIL_RE = /^[a-zA-Z0-9._%+'-]+@(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\.)+[a-zA-Z]{2,}$/;

/** Address shape, checked before anything is created. */
export function isEmailAddress(email: string): boolean {
  return EMAIL_RE.test(email.trim());
}

/** Filesystem-safe, collision-resistant vault directory name for an address. */
export function slugForEmail(email: string): string {
  const local = email.trim().toLowerCase().replace(/@.*$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const hash = crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex').substring(0, 6);
  return `${local || 'account'}-${hash}`;
}

export interface AuthStatus {
  loggedIn: boolean;
  email?: string;
  orgId?: string;
  orgName?: string;
  subscriptionType?: string;
}

export function parseAuthStatus(stdout: string): AuthStatus {
  try {
    const j = JSON.parse(stdout.trim());
    return {
      loggedIn: Boolean(j?.loggedIn && j?.authMethod === 'claude.ai'),
      email: typeof j?.email === 'string' ? j.email : undefined,
      orgId: typeof j?.orgId === 'string' ? j.orgId : undefined,
      orgName: typeof j?.orgName === 'string' ? j.orgName : undefined,
      subscriptionType: typeof j?.subscriptionType === 'string' ? j.subscriptionType : undefined,
    };
  } catch {
    return { loggedIn: false };
  }
}

/**
 * `claude auth status --json` scoped to a vault via CLAUDE_CONFIG_DIR — this is
 * the login-completed signal the add flow polls on.
 */
export function authStatusIn(configDir: string): Promise<AuthStatus> {
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: configDir, NO_COLOR: '1' };
  // A shell API key must not make an unfinished subscription login look done.
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  return new Promise((resolve) => {
    execFile(
      CLAUDE_BIN,
      ['auth', 'status', '--json'],
      {
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
        env,
      },
      (err, stdout) => {
        if (err && !stdout) resolve({ loggedIn: false });
        else resolve(parseAuthStatus(stdout));
      },
    );
  });
}

export interface ClaudeMembership { accountUuid?: string; orgId?: string }

// Email identifies the person, not the subscription. The same person can have
// a personal subscription and an organization membership with separate tokens.
export function compareMembership(a: ClaudeMembership, b: ClaudeMembership): 'same' | 'different' | 'unknown' {
  if (a.accountUuid && b.accountUuid && a.accountUuid !== b.accountUuid) return 'different';
  if (a.orgId && b.orgId && a.orgId !== b.orgId) return 'different';
  if (a.accountUuid && a.accountUuid === b.accountUuid && a.orgId && a.orgId === b.orgId) return 'same';
  return 'unknown';
}

function readIdentity(file: string): ClaudeMembership {
  try {
    const a = JSON.parse(fs.readFileSync(file, 'utf8'))?.oauthAccount;
    return { accountUuid: typeof a?.accountUuid === 'string' ? a.accountUuid : undefined,
      orgId: typeof a?.organizationUuid === 'string' ? a.organizationUuid : undefined };
  } catch { return {}; }
}

/** The account UUID is only one part of a membership's identity. */
export function readVaultAccountUuid(configDir: string): string | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(vaultConfigJsonPath(configDir), 'utf8'));
    const uuid = j?.oauthAccount?.accountUuid;
    return typeof uuid === 'string' ? uuid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The account Claude Code is signed in as right now. Lets a freshly added
 * account be recognised as already-active when it happens to be the login that
 * predates the pool — otherwise the pool would look like nobody is signed in
 * until the user pointlessly switches to the account they are already on.
 */
export function currentLoginAccountUuid(): string | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(mainConfigJsonPath(), 'utf8'));
    const uuid = j?.oauthAccount?.accountUuid;
    return typeof uuid === 'string' ? uuid : undefined;
  } catch {
    return undefined;
  }
}

export function isCurrentMembership(account: Account): boolean {
  return compareMembership(cachedLoginIdentity(), account) === 'same';
}

/**
 * Same, memoised on the file's mtime. `~/.claude.json` is a large file that the
 * CLI rewrites constantly, and the reconcile loop below asks this question on a
 * timer — parsing megabytes every tick to answer "still the same account?" is
 * exactly the kind of thing that shows up in the perf log as a stall.
 */
let identityCache: { file: string; mtimeMs: number; identity: ClaudeMembership } | null = null;
function cachedLoginIdentity(): ClaudeMembership {
  try {
    const file = mainConfigJsonPath();
    const { mtimeMs } = fs.statSync(file);
    if (identityCache?.file === file && identityCache.mtimeMs === mtimeMs) return identityCache.identity;
    const identity = readIdentity(file);
    identityCache = { file, mtimeMs, identity };
    return identity;
  } catch {
    return {};
  }
}

/** The command run in the login terminal. One browser round-trip, once ever. */
export function loginCommandFor(configDir: string, email: string): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return `env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CONFIG_DIR=${q(configDir)} ${q(CLAUDE_BIN)} auth login --claudeai --email ${q(email)}`;
}

export function createVaultDir(email: string, root = vaultRoot()): string {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  // Every attempt gets its own vault. Cancelling a repeated email must never
  // remove a previously saved membership's credentials.
  return fs.mkdtempSync(path.join(root, `${slugForEmail(email)}-`));
}

/** Remove a vault directory and its keychain slot — used on reject and remove. */
export async function destroyVault(configDir: string): Promise<void> {
  await deleteSlot(serviceNameFor(configDir));
  try {
    fs.rmSync(configDir, { recursive: true, force: true });
  } catch (err) {
    console.warn('[agentsflow][accounts] vault cleanup failed', (err as Error)?.message ?? err);
  }
}

/**
 * Decide whether a just-completed login may join the pool. Rejects the two ways
 * a browser already signed into another account silently returns the wrong one.
 * Pure, so the policy is unit-testable.
 */
export function evaluateLogin(opts: {
  status: AuthStatus;
  expectedEmail: string;
  accountUuid?: string;
  existing: Account[];
}): { verdict: 'pending' } | { verdict: 'ok' } | { verdict: 'mismatch' | 'duplicate'; error: string } {
  const { status, expectedEmail, accountUuid, existing } = opts;
  if (!status.loggedIn) return { verdict: 'pending' };

  const got = (status.email ?? '').trim().toLowerCase();
  const want = expectedEmail.trim().toLowerCase();
  if (got && got !== want) {
    return {
      verdict: 'mismatch',
      error: `That browser was signed in as ${status.email}, not ${expectedEmail}. Sign out of claude.ai (or use an incognito window / separate Chrome profile) and try again.`,
    };
  }
  const dupe = existing.find((a) => accountUuid && a.accountUuid === accountUuid &&
    compareMembership({ accountUuid, orgId: status.orgId }, {
      accountUuid: a.accountUuid, orgId: a.orgId || readIdentity(vaultConfigJsonPath(a.configDir)).orgId,
    }) !== 'different');
  if (dupe) {
    return {
      verdict: 'duplicate',
      error: `This membership is already saved as ${dupe.label || dupe.orgName || dupe.email}, or its organization could not be distinguished. Sign in again and choose a different Claude organization or personal subscription.`,
    };
  }
  return { verdict: 'ok' };
}

// ---------------------------------------------------------------------------
// Token-slot mode — a long-lived token in the main slot instead of a login
// ---------------------------------------------------------------------------
// When an account has a long-lived token the main slot gets THAT instead of its
// OAuth creds: {accessToken: token, expiresAt: +1y, scopes, no refreshToken}.
// The CLI never refreshes a token a year from expiry, so nothing races. The
// vault keeps the account's refreshing login purely for meters/identity, and
// the app is its only refresher.
//
// Everything above was written for a main slot that is a COPY of the vault, so
// three things go wrong the moment it is not, and each has its rule:
//   • Adopt-into-vault. The token blob's +1y expiry makes `newerCreds` call main
//     the newer copy, and the reconcile tick would mirror it into the vault —
//     overwriting the only copy of that account's refresh family. So a tokenised
//     account is recognised (main holds its token → in-sync, nothing written)
//     before the copies are compared, and every comparison goes through
//     `liveCopy`, where a copy that can refresh beats one that cannot. That also
//     covers a token still sitting in main after we stopped offering it, so no
//     path copies a refresh-less blob into a vault.
//   • Frozen freshen. `holdsMainSlot` answers true for the active account by
//     identity, so the vault would never be refreshed again — the CLI no longer
//     does it either — and by night the meters go blind and rotation switches
//     blind. A refresh-less main slot therefore answers "nobody races the vault"
//     there, and keep-warm sends the active vault down the standby branch.
//   • Re-install loop. If the server refuses the token the CLI clears the slot,
//     and the timer would put the same dead token back every minute. But a
//     cleared slot is not proof of a refusal, so main found EMPTY within
//     TOKEN_REINSTALL_WINDOW_MS of our own install is a question for the server.
//     `dead` → `token-rejected`, main.ts stops offering the token (tokenFor →
//     undefined) and the next tick repairs from the vault. Any other answer →
//     the token goes back, until the slot has been cleared
//     TOKEN_CLEARED_LIMIT times in a row; then we wait the window out.
//   • Silence. A keychain that does not answer, or a token that is not loaded
//     yet, gives `unreadable`: nothing decided, nothing written.
// The timer only ever installs over a main slot that provably belongs to this
// account, or over an empty one. Without a token every path is today's.

const TOKEN_REINSTALL_WINDOW_MS = 10 * 60 * 1000;
/** Consecutive clearings after which re-installing pauses for the rest of the window. */
const TOKEN_CLEARED_LIMIT = 3;
const TOKEN_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000;

let tokenSource: (accountId: string) => string | undefined = () => undefined;
let verifyToken: TokenVerifier = async () => 'unknown';
let isTokenPending: (accountId: string) => boolean = () => false;
/** When we last wrote each account's token into the main slot. */
const tokenInstalledAt = new Map<string, number>();
/** How often in a row main was found cleared right after an install, per account. */
const tokenClearedStreak = new Map<string, number>();

export type TokenVerifier = (accountId: string, token: string) => Promise<TokenVerdict>;
export interface TokenSourceOptions {
  /** Asks Anthropic's server about a token. Default: 'unknown', which never condemns one. */
  verify?: TokenVerifier;
  /** The account has a token, but the keychain has not handed it over yet. */
  isPending?: (accountId: string) => boolean;
}

/** Injected once by main (llt.tokenFor). Default: () => undefined ⇒ no account has a token. */
export function configureTokenSource(fn: (accountId: string) => string | undefined, opts: TokenSourceOptions = {}): void {
  tokenSource = fn;
  verifyToken = opts.verify ?? (async () => 'unknown');
  isTokenPending = opts.isPending ?? (() => false);
  tokenInstalledAt.clear();
  tokenClearedStreak.clear();
}

/** Pure. The blob the CLI reads for a tokenised account. No refreshToken, no refreshTokenExpiresAt. */
export function tokenCredsFor(
  account: Pick<Account, 'tokenExpiresAt' | 'tokenScopes' | 'subscriptionType'>,
  token: string,
  vaultCreds?: OAuthCredentials | null,
  now = Date.now(),
): OAuthCredentials {
  return {
    accessToken: token,
    expiresAt: Date.parse(account.tokenExpiresAt ?? '') || now + TOKEN_LIFETIME_MS,
    scopes: account.tokenScopes ?? ['user:inference'],
    subscriptionType: account.subscriptionType ?? vaultCreds?.subscriptionType,
    rateLimitTier: vaultCreds?.rateLimitTier,
  };
}

/** Pure. A main-slot blob the CLI cannot refresh — a long-lived token. */
export function isTokenBlob(creds: OAuthCredentials | null): boolean {
  return Boolean(creds && !creds.refreshToken);
}

// ---------------------------------------------------------------------------
// Switching
// ---------------------------------------------------------------------------

let switchInFlight: Promise<Account> | null = null;

export interface SwitchDeps {
  accounts: Account[];
  activeId: string | null;
  onSwitched: (account: Account) => void;
}

/**
 * Move `target`'s credentials into the slot Claude Code reads.
 *
 * Ordered so that a failure at any step leaves the current account working:
 * sync-back → backup → refresh → write → verify → identity → commit.
 */
export async function switchTo(targetId: string, deps: SwitchDeps): Promise<Account> {
  if (switchInFlight) throw new Error('a switch is already in progress');
  const run = doSwitch(targetId, deps).finally(() => { switchInFlight = null; });
  switchInFlight = run;
  return run;
}

async function doSwitch(targetId: string, deps: SwitchDeps): Promise<Account> {
  const target = deps.accounts.find((a) => a.id === targetId);
  if (!target) throw new Error('account not found');

  const token = tokenSource(target.id);
  // Its token exists but is not loaded yet; switching on the stored login now
  // would put the account on the credentials the token is there to replace.
  if (!token && isTokenPending(target.id)) {
    throw new KeychainError('read', 'error', `${target.email}'s one-year token is not loaded yet`);
  }

  // Switching to the account already in the main slot is a reconcile, not a
  // switch: its vault copy may well be the older of the two, and installing that
  // over the CLI's live token would break the very session doing the asking.
  // With a token that is not in main yet (a token just generated for the active
  // account) it IS a switch — the one that installs the token.
  // Every read below that a write depends on is strict: a keychain that does not
  // answer fails the switch as transient, with nothing written.
  if (isCurrentMembership(target) &&
      (!token || parseOAuth(await readSlotStrict(MAIN_SERVICE))?.accessToken === token)) {
    const result = await reconcileActive(target, deps.accounts);
    if (result.outcome === 'unreadable') throw new KeychainError('read', 'error', result.error);
    if (!['in-sync', 'adopted-main', 'repaired-main', 'installed-token'].includes(result.outcome)) throw new Error('Could not verify the current Claude membership. Check its sign-in before switching.');
    deps.onSwitched(target);
    return target;
  }

  const targetService = serviceNameFor(target.configDir);
  let targetCreds = parseOAuth(await readSlotStrict(targetService));
  // A token switches without the stored login — that only feeds the meters.
  if (!targetCreds && !token) {
    throw new Error(`${target.email} is not signed in any more — remove it and add it again.`);
  }

  // 1. Sync-back: whatever the CLI rotated into the main slot belongs to the
  //    outgoing account. Losing it would strand that vault on a spent token.
  //    Only when main is genuinely the newer copy, though — a main slot that has
  //    gone stale must not be allowed to overwrite live credentials on its way
  //    out, which would turn one broken account into two. A token blob in main
  //    is never synced back: it has no refresh family to preserve, and copying
  //    it would overwrite the outgoing vault's only one (see Token-slot mode).
  const mainBlob = await readSlotStrict(MAIN_SERVICE);
  const mainCreds = parseOAuth(mainBlob);
  const outgoing = deps.accounts.find((a) => isCurrentMembership(a));
  if (mainCreds?.refreshToken && outgoing && (outgoing.id !== target.id || token)) {
    const outgoingService = serviceNameFor(outgoing.configDir);
    const outgoingVault = parseOAuth(await readSlotStrict(outgoingService));
    // A retry after a cut-off write finds the target's own login here, under the
    // outgoing account's name. That is not the outgoing account's to keep.
    if (liveCopy(mainCreds, outgoingVault) === 'main' && !(await vaultOwnerOf(mainCreds, outgoing, deps.accounts))) {
      await writeOAuthToSlot(outgoingService, mainCreds);
    }
  }

  // 2. Backup — recovery without ever writing a token to disk.
  if (mainBlob) await writeSlotRaw(BACKUP_SERVICE, mainBlob);

  // 3. Refresh if the stored token is stale. Abort the whole switch on failure
  //    so we never install credentials that would 401 on first use. A token
  //    needs no refresh, and the vault login is not what gets installed.
  if (!token) targetCreds = await ensureFresh(target, targetCreds!);

  // 4. Write — merging, so MCP server tokens in the same blob survive.
  const installed = token ? tokenCredsFor(target, token, targetCreds) : targetCreds!;
  try {
    await writeSlotRaw(MAIN_SERVICE, mergeOAuthInto(mainBlob, installed));
  } catch (err) {
    // A write cut off by the timeout may have landed all the same. Then main is
    // the target's already, and giving up would leave it under the old name.
    const after = await readSlot(MAIN_SERVICE);
    if (after.state !== 'found' || parseOAuth(after.json)?.accessToken !== installed.accessToken) throw err;
    console.warn('[agentsflow][accounts] the switch write reported a failure but landed, carrying on', { to: target.email });
  }

  // 5. Verify the slot really holds what we intended before committing.
  if (!(await mainHolds(installed.accessToken))) {
    if (mainBlob) await writeSlotRaw(MAIN_SERVICE, mainBlob); // put it back
    throw new Error('keychain write could not be verified — nothing was changed');
  }

  // 6. Swap the recorded identity so the CLI agrees about who is signed in.
  await patchMainConfigIdentity(target.configDir);
  if (token) {
    tokenInstalledAt.set(target.id, Date.now());
    tokenClearedStreak.delete(target.id);
  }

  console.log('[agentsflow][accounts] switched', {
    to: target.email,
    uuid: target.accountUuid,
    from: outgoing?.email ?? '(pre-existing login)',
    ...(token ? { installed: true } : {}),
  });
  deps.onSwitched(target);
  return target;
}

// ---------------------------------------------------------------------------
// Reconciliation — keeping the active account's two copies in agreement
// ---------------------------------------------------------------------------
//
// THE BUG THIS EXISTS TO KILL. While an account is active its credentials sit
// in two keychain slots: the main one, which the Claude Code CLI both reads and
// WRITES, and its own vault. A refresh mints a new access token *and* rotates
// the refresh token, invalidating the one it was bought with. So the instant
// those two copies diverge, one of them holds a refresh token that is already
// dead server-side — and if that one is the main slot, the CLI's next refresh is
// rejected, at which point it does not merely fail: it CLEARS its stored
// credentials and prints "Login expired · Please run /login".
//
// That is precisely what the old keep-warm sweep did. It refreshed every pooled
// account including the active one, through the vault, leaving the CLI holding a
// spent token — a time bomb armed 60s after every launch (which is why "close
// and reopen the app" was the reliable way to trigger it) and detonating up to
// eight hours later when the access token finally expired. The only repair was
// switching away and back, because doSwitch is the one path that copies the
// vault's live tokens into the main slot.
//
// The rule that makes it safe: FOR THE ACTIVE ACCOUNT THE MAIN SLOT IS THE
// SOURCE OF TRUTH AND THE VAULT IS A MIRROR. We never rotate its tokens behind
// the CLI's back — we only copy the newer of the two copies over the older one,
// in whichever direction that turns out to be, so they can never disagree for
// longer than one tick.

/** The same login state — same tokens, so neither copy can be the spent one. */
export function sameCreds(a: OAuthCredentials | null, b: OAuthCredentials | null): boolean {
  if (!a || !b) return a === b;
  return a.accessToken === b.accessToken && a.refreshToken === b.refreshToken;
}

/**
 * Which copy was refreshed most recently — equivalently, which one's refresh
 * token is still live. Every refresh mints an access token with a later expiry
 * and kills the token that bought it, so "later `expiresAt`" is exactly the test.
 *
 * Ties and missing expiries go to main. The CLI is the only other writer, and
 * when we cannot tell who is newer, deferring to it is the answer that cannot
 * break a session that is running right now.
 */
export function newerCreds(
  main: OAuthCredentials | null,
  vault: OAuthCredentials | null,
): 'main' | 'vault' | 'neither' {
  if (!main && !vault) return 'neither';
  if (!main) return 'vault';
  if (!vault) return 'main';
  return (vault.expiresAt ?? 0) > (main.expiresAt ?? 0) ? 'vault' : 'main';
}

/**
 * Which copy is worth keeping. `newerCreds` alone is fooled by a long-lived
 * token, whose expiry a year out beats any login. A copy that can refresh
 * always beats one that cannot; two that can: newerCreds; none can: 'neither'.
 */
export function liveCopy(
  main: OAuthCredentials | null,
  vault: OAuthCredentials | null,
): 'main' | 'vault' | 'neither' {
  if (main?.refreshToken && vault?.refreshToken) return newerCreds(main, vault);
  if (main?.refreshToken) return 'main';
  if (vault?.refreshToken) return 'vault';
  return 'neither';
}

export type ReconcileResult =
  /**
   * The two copies already agree — the overwhelmingly common case, and free.
   * `onToken`: main holds this account's long-lived token (nothing written,
   * vault untouched).
   */
  | { outcome: 'in-sync'; onToken?: true }
  /** The CLI rotated the tokens; the vault has been re-mirrored from main. */
  | { outcome: 'adopted-main' }
  /** Main was stale or wiped; the live credentials have been put back. */
  | { outcome: 'repaired-main' }
  /** Main now holds the account's long-lived token (written from the timer). */
  | { outcome: 'installed-token' }
  /**
   * Main found EMPTY within TOKEN_REINSTALL_WINDOW_MS of our install, and the
   * server confirmed it refuses the token. The caller must mark it rejected.
   */
  | { outcome: 'token-rejected'; error: string }
  /** Main is stale or wiped AND the vault copy is dead too — only a sign-in fixes this. */
  | { outcome: 'revoked'; error: string }
  /** Main belongs to a login that is not the account we think is active. */
  | { outcome: 'foreign'; ownerAccountId?: string }
  /** Neither copy has credentials left — only a real sign-in fixes this. */
  | { outcome: 'signed-out'; error: string }
  /** We knew what to do and could not do it (keychain refused the write, or something keeps clearing the slot). */
  | { outcome: 'failed'; error: string }
  /** The keychain did not answer, or a token is not loaded yet. Nothing was decided and nothing written. */
  | { outcome: 'unreadable'; error: string };

/**
 * Bring the active account's two copies back into agreement, repairing the main
 * slot when it is the stale one. This is the "switch away and back" the user had
 * to do by hand, done automatically and in the correct direction.
 *
 * Read-only on the happy path: two keychain reads and nothing else, so it is
 * cheap enough to run on a timer.
 */
let reconcileChain: Promise<void> = Promise.resolve();

export function reconcileActive(account: Account, pool: Account[] = [], getLoginIdentity: () => ClaudeMembership = cachedLoginIdentity): Promise<ReconcileResult> {
  // Serialised: the minute timer and the daily keep-warm sweep both land here,
  // and each pass is a read-then-write. Interleaving two of them could decide
  // "vault is newer" against a main slot the other one has already repaired.
  const run = reconcileChain.then(() => doReconcile(account, pool, getLoginIdentity));
  reconcileChain = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * The other pooled account whose vault holds exactly these credentials, if any.
 *
 * Asked before main is mirrored into a vault, because ~/.claude.json alone can
 * misname main: a switch writes the slot first and the name second, and a write
 * that landed without anyone hearing of it stops in between. The install came
 * out of the target's vault, so that vault still has the same copy. Reads the
 * keychain rather than remembering the switch, so it survives a restart.
 *
 * Throws KeychainError when a vault gives no answer. A corrupt vault is passed
 * over: nothing was ever installed from it, and it must not block every switch.
 */
async function vaultOwnerOf(creds: OAuthCredentials, self: Account, pool: Account[]): Promise<Account | null> {
  for (const other of pool) {
    if (other.id === self.id) continue;
    const vault = await readSlot(serviceNameFor(other.configDir));
    if (vault.state === 'unreadable' && vault.kind !== 'corrupt') throw new KeychainError('read', vault.kind, vault.detail);
    if (vault.state === 'found' && sameCreds(parseOAuth(vault.json), creds)) return other;
  }
  return null;
}

/**
 * Mirror main into the account's vault, unless main turns out to be another
 * account's login. Then that switch is finished here, name included, and the
 * result to report is returned. Null means the vault now has main's copy.
 */
async function adoptMain(account: Account, pool: Account[], mainCreds: OAuthCredentials): Promise<ReconcileResult | null> {
  let owner: Account | null;
  try {
    owner = await vaultOwnerOf(mainCreds, account, pool);
  } catch (err) {
    return { outcome: 'unreadable', error: `Could not check whose login is in the signed-in slot: ${(err as Error).message}` };
  }
  if (owner) {
    await patchMainConfigIdentity(owner.configDir);
    console.warn('[agentsflow][accounts] the signed-in slot holds another account\'s login, finished that switch', { to: owner.email, from: account.email });
    return { outcome: 'foreign', ownerAccountId: owner.id };
  }
  await writeOAuthToSlot(serviceNameFor(account.configDir), mainCreds);
  return null;
}

async function doReconcile(account: Account, pool: Account[], getLoginIdentity: () => ClaudeMembership): Promise<ReconcileResult> {
  const vaultService = serviceNameFor(account.configDir);
  const main = await readSlot(MAIN_SERVICE);
  const vault = await readSlot(vaultService);
  for (const [name, slot] of [['signed-in slot', main], ['stored sign-in', vault]] as const) {
    if (slot.state === 'unreadable') {
      return { outcome: 'unreadable', error: `The keychain did not answer for the ${name} (${slot.kind}: ${slot.detail}).` };
    }
  }
  const mainBlob = main.state === 'found' ? main.json : null;
  const mainCreds = parseOAuth(mainBlob);
  const vaultCreds = parseOAuth(vault.state === 'found' ? vault.json : null);

  const token = tokenSource(account.id);
  if (token) return reconcileToken(account, pool, getLoginIdentity, token, mainBlob, mainCreds, vaultCreds);
  if (isTokenPending(account.id)) {
    return { outcome: 'unreadable', error: `${account.email}'s one-year token is not loaded from the keychain yet.` };
  }

  // Tested before the agreement check below: two empty slots technically agree,
  // and calling that "in sync" would report an account with no credentials
  // anywhere as perfectly healthy — the one state that does need the user.
  if (!mainCreds && !vaultCreds) {
    return {
      outcome: 'signed-out',
      error: `${account.email} has no stored credentials any more. Remove it and add it again.`,
    };
  }
  if (sameCreds(mainCreds, vaultCreds)) return { outcome: 'in-sync' };

  const source = liveCopy(mainCreds, vaultCreds);
  if (source === 'neither') {
    // Only token copies are left. One in main may still be running chats, and
    // there is nothing better to put there or to save from it.
    if (mainCreds) return { outcome: 'in-sync' };
    return {
      outcome: 'signed-out',
      error: `${account.email}'s stored sign-in is gone (only a copy of an old token is left). Generate its token again, or remove the account and add it again.`,
    };
  }

  // Only past this point do we write anything, and a write to the wrong account
  // is worse than the divergence we came to fix — so this is where (and only
  // where) it is worth reading the recorded identity.
  const login = getLoginIdentity();
  const membership = compareMembership(login, account);
  if (membership === 'different' || (membership === 'unknown' && mainCreds)) {
    const owner = pool.find((a) => compareMembership(a, login) === 'same');
    return { outcome: 'foreign', ownerAccountId: owner?.id };
  }

  switch (source) {
    case 'main': {
      // The CLI refreshed while it was active — adopt that into the vault so a
      // later switch back to this account does not install a spent token.
      const notOurs = await adoptMain(account, pool, mainCreds!);
      if (notOurs) return notOurs;
      // Newer credentials in the main slot are a working login — for an account
      // we had given up on, that is the user having run /login again.
      if (revokedById.has(account.id)) {
        clearRevoked(account.id);
        console.log('[agentsflow][accounts] account is signed in again', { email: account.email });
      }
      return { outcome: 'adopted-main' };
    }

    case 'vault': {
      // Main is stranded (stale, or cleared by the CLI after a rejected
      // refresh). The vault holds the live chain, so put it back — unless that
      // chain is known dead, in which case writing it would only hand the CLI
      // a token that 401s, and we would be back here next minute.
      if (revokedById.has(account.id)) {
        return { outcome: 'revoked', error: revokedById.get(account.id)! };
      }
      let creds = vaultCreds!;
      try {
        // Hand the CLI something usable *now* rather than something it has to
        // refresh on first use — it just failed doing exactly that.
        creds = await ensureFresh(account, creds);
      } catch (err) {
        // The vault stopped answering: these creds may be spent, so write nothing.
        if (err instanceof KeychainError) throw err;
        console.warn('[agentsflow][accounts] could not pre-refresh during repair', {
          email: account.email,
          error: (err as Error)?.message ?? String(err),
        });
        if (revokedById.has(account.id)) {
          return { outcome: 'revoked', error: revokedById.get(account.id)! };
        }
      }
      await writeSlotRaw(MAIN_SERVICE, mergeOAuthInto(mainBlob, creds));
      if (!(await mainHolds(creds.accessToken))) {
        return { outcome: 'failed', error: 'The keychain would not accept the restored credentials.' };
      }
      await patchMainConfigIdentity(account.configDir);
      console.log('[agentsflow][accounts] repaired the signed-in credentials', { email: account.email });
      return { outcome: 'repaired-main' };
    }
  }
}

/**
 * doReconcile for an account with a long-lived token. The literal rule order is
 * the design (see "Token-slot mode"): recognise the token before anything can
 * compare expiries, never install over a login we cannot prove is this
 * account's, and ask the server why a slot was emptied right after an install.
 */
async function reconcileToken(
  account: Account,
  pool: Account[],
  getLoginIdentity: () => ClaudeMembership,
  token: string,
  mainBlob: Record<string, unknown> | null,
  mainCreds: OAuthCredentials | null,
  vaultCreds: OAuthCredentials | null,
): Promise<ReconcileResult> {
  // 1. Already running on it — read-only, as the happy path must be.
  if (mainCreds?.accessToken === token) {
    tokenClearedStreak.delete(account.id);
    return { outcome: 'in-sync', onToken: true };
  }

  // 2. Another pooled account's token.
  if (mainCreds) {
    const tokenOwner = pool.find((a) => a.id !== account.id && tokenSource(a.id) === mainCreds.accessToken);
    if (tokenOwner) return { outcome: 'foreign', ownerAccountId: tokenOwner.id };
  }

  // 3. A login we cannot prove is this account's is never installed over.
  const login = getLoginIdentity();
  if (mainCreds && compareMembership(login, account) !== 'same') {
    const owner = pool.find((a) => compareMembership(a, login) === 'same');
    return { outcome: 'foreign', ownerAccountId: owner?.id };
  }

  // 4. Emptied right after our install. The CLI clears a token the server
  //    refused, but other things empty the slot too, so ask the server.
  const installedAt = tokenInstalledAt.get(account.id);
  if (!mainCreds && installedAt !== undefined && Date.now() - installedAt < TOKEN_REINSTALL_WINDOW_MS) {
    let verdict: TokenVerdict = 'unknown';
    try { verdict = await verifyToken(account.id, token); } catch { /* no answer is no verdict */ }

    // Asking takes seconds. If a login landed or the token was replaced
    // meanwhile, what we read before is no longer what we would write over.
    // (An unreadable slot starts over too, and ends as `unreadable`.)
    const now = await readSlot(MAIN_SERVICE);
    const nowBlob = now.state === 'found' ? now.json : null;
    if (now.state === 'unreadable' || parseOAuth(nowBlob) || tokenSource(account.id) !== token) {
      return doReconcile(account, pool, getLoginIdentity);
    }
    mainBlob = nowBlob;

    if (verdict === 'dead') {
      tokenInstalledAt.delete(account.id);
      tokenClearedStreak.delete(account.id);
      console.warn('[agentsflow][accounts] the server refused the one-year token', {
        email: account.email,
        outcome: 'token-rejected',
      });
      return {
        outcome: 'token-rejected',
        error: `Anthropic's server refused ${account.email}'s one-year token (checked twice). Generate the token again.`,
      };
    }

    const streak = (tokenClearedStreak.get(account.id) ?? 0) + 1;
    tokenClearedStreak.set(account.id, streak);
    console.warn('[agentsflow][accounts] the signed-in slot was cleared right after its token was installed', {
      email: account.email,
      verdict,
      streak,
    });
    if (streak >= TOKEN_CLEARED_LIMIT) {
      // The install time stays, so the next attempt comes when the window ends.
      return {
        outcome: 'failed',
        error: `Something keeps clearing the signed-in slot right after ${account.email}'s token is put there. The token still works; trying again in 10 minutes.`,
      };
    }
  }

  // 5. Main is this account's refreshing login: if it is the live copy,
  //    preserve its refresh family before the token replaces it.
  let meterCreds = vaultCreds;
  if (mainCreds && liveCopy(mainCreds, vaultCreds) === 'main') {
    const notOurs = await adoptMain(account, pool, mainCreds);
    if (notOurs) return notOurs;
    meterCreds = mainCreds;
  }

  // 6. Install, verify, and say who is signed in.
  await writeSlotRaw(MAIN_SERVICE, mergeOAuthInto(mainBlob, tokenCredsFor(account, token, meterCreds)));
  if (!(await mainHolds(token))) {
    return { outcome: 'failed', error: 'The keychain would not accept the one-year token.' };
  }
  await patchMainConfigIdentity(account.configDir);
  tokenInstalledAt.set(account.id, Date.now());
  console.log('[agentsflow][accounts] put the one-year token into the signed-in slot', {
    email: account.email,
    outcome: 'installed-token',
    installed: true,
  });
  return { outcome: 'installed-token' };
}

// The loop. Runs in the main process so it keeps the login healthy with the
// window closed — the same reason rotation lives there.
const SYNC_INTERVAL_MS = 60_000;

export interface SyncDeps {
  getAccounts: () => Account[];
  getActiveId: () => string | null;
  /** Told about every pass, including the boring ones, so policy stays in main.ts. */
  onResult: (account: Account, result: ReconcileResult) => void;
}

let syncTimer: NodeJS.Timeout | null = null;
let syncing = false;

/** One pass. Exported so startup, wake-from-sleep and the UI can force it. */
export async function syncActiveCredentials(deps: SyncDeps): Promise<ReconcileResult | null> {
  if (syncing) return null;
  const activeId = deps.getActiveId();
  if (!activeId) return null;
  const account = deps.getAccounts().find((a) => a.id === activeId);
  if (!account) return null;

  syncing = true;
  try {
    const result = await reconcileActive(account, deps.getAccounts());
    deps.onResult(account, result);
    return result;
  } catch (err) {
    console.warn('[agentsflow][accounts] credential sync failed', (err as Error)?.message ?? err);
    return null;
  } finally {
    syncing = false;
  }
}

export function startCredentialSync(deps: SyncDeps): void {
  if (syncTimer) return;
  // Immediately, not on the first tick: a launch after the app has been closed
  // for hours is the single most likely moment to find the main slot stranded,
  // and sessions spawn seconds later.
  void syncActiveCredentials(deps);
  syncTimer = setInterval(() => { void syncActiveCredentials(deps); }, SYNC_INTERVAL_MS);
  syncTimer.unref?.();
}

export function stopCredentialSync(): void {
  if (syncTimer) clearInterval(syncTimer);
  syncTimer = null;
}

/** Restore the pre-switch snapshot. The escape hatch if a switch goes wrong. */
export async function restoreBackup(): Promise<boolean> {
  const backup = await readSlotStrict(BACKUP_SERVICE);
  if (!backup || !parseOAuth(backup)) return false;
  await writeSlotRaw(MAIN_SERVICE, backup);
  console.log('[agentsflow][accounts] restored pre-switch credentials from backup');
  return true;
}

// ---------------------------------------------------------------------------
// Keep-warm — what makes "sign in once" literally true
// ---------------------------------------------------------------------------

let keepWarmTimer: NodeJS.Timeout | null = null;

/**
 * The active account is the one this sweep must NOT touch. Its tokens are also
 * in the main slot, so refreshing them here would invalidate the copy the CLI is
 * holding — the exact sequence that used to end in "Login expired". Its refresh
 * token is kept alive by the CLI's own use instead, which is what a refresh
 * token is for.
 *
 * The one case that still needs us: an account left active but unused long
 * enough for the refresh token's own ~30-day clock to run down. Then we renew it
 * once and write BOTH copies in the same breath, so they never diverge.
 */
const ACTIVE_RENEWAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

async function keepActiveWarm(account: Account, pool: Account[]): Promise<void> {
  const result = await reconcileActive(account, pool);
  if (result.outcome === 'foreign' || result.outcome === 'signed-out' || result.outcome === 'unreadable') return;

  // Read before the refresh and merged into after it: once the old refresh token
  // is spent, no unanswered read may stand between us and storing the new one.
  const mainBlob = await readSlotStrict(MAIN_SERVICE);
  const creds = parseOAuth(mainBlob);
  if (!creds?.refreshTokenExpiresAt) return;
  if (creds.refreshTokenExpiresAt - Date.now() > ACTIVE_RENEWAL_WINDOW_MS) return;
  // An access token that is still live means the CLI is using this account and
  // refreshing it perfectly well on its own — so there is nothing to rescue, and
  // stepping in would only take a token away from a running session. (We also
  // cannot trust `refreshTokenExpiresAt` to be current: the token endpoint does
  // not restate it, so our copy decays even as the server extends the real one.
  // Requiring an idle account keeps that staleness from causing daily churn.)
  if (!creds.expiresAt || creds.expiresAt > Date.now()) return;

  const fresh = await refreshVault(account, creds);
  await writeSlotRaw(MAIN_SERVICE, mergeOAuthInto(mainBlob, fresh));
  console.log('[agentsflow][accounts] renewed the active refresh token', { email: account.email });
}

/**
 * Refresh every pooled account on a daily timer so no refresh token ever lapses
 * into a re-login — every account except the active one, which is mirrored
 * rather than rotated (see keepActiveWarm above and invariant 3 at the top).
 */
export async function keepWarm(accounts: Account[], activeId?: string | null): Promise<void> {
  for (const account of accounts) {
    try {
      const main = await readSlot(MAIN_SERVICE);
      if (main.state === 'unreadable') {
        // Whether the CLI holds this login is unknown, so leave it for the next sweep.
        console.warn('[agentsflow][accounts] keep-warm skipped, the signed-in slot is unreadable', { email: account.email, kind: main.kind });
        continue;
      }
      // The active account is mirrored, not rotated — unless main holds a token,
      // in which case no CLI refreshes its vault any more and it is kept warm
      // like a standby one (holdsMainSlot lets it through; see Token-slot mode).
      if (activeId && account.id === activeId && !isTokenBlob(parseOAuth(main.state === 'found' ? main.json : null))) {
        await keepActiveWarm(account, accounts);
        continue;
      }
      const creds = await readAccountCreds(account);
      if (!creds) continue;
      // "Not the active id" is not the same as "nobody else holds these": with
      // no active id recorded, the branch above never runs and the signed-in
      // account arrives here like any other. Ask the login itself instead.
      if (await holdsMainSlot(account, creds)) continue;
      // Deliberately refresh well before expiry so an account that is never
      // switched to still exercises (and therefore extends) its refresh token.
      // Safe here precisely because nothing else holds a copy of these.
      await refreshVault(account, creds);
      console.log('[agentsflow][accounts] kept warm', { email: account.email });
    } catch (err) {
      console.warn('[agentsflow][accounts] keep-warm failed', {
        email: account.email,
        error: (err as Error)?.message ?? String(err),
      });
    }
  }
}

export function startKeepWarm(getAccounts: () => Account[], getActiveId: () => string | null): void {
  if (keepWarmTimer) return;
  const tick = () => { void keepWarm(getAccounts(), getActiveId()); };
  // First sweep a minute after launch so it never competes with startup work.
  setTimeout(tick, 60_000).unref?.();
  keepWarmTimer = setInterval(tick, KEEP_WARM_INTERVAL_MS);
  keepWarmTimer.unref?.();
}

// ---------------------------------------------------------------------------
// In-progress adds
// ---------------------------------------------------------------------------

export interface PendingAdd {
  pendingId: string;
  email: string;
  label?: string;
  configDir: string;
  shellId: string;
  startedAt: number;
}

const pending = new Map<string, PendingAdd>();

export function beginAdd(email: string, label?: string): PendingAdd {
  const configDir = createVaultDir(email);
  const pendingId = crypto.randomUUID();
  const entry: PendingAdd = {
    pendingId,
    email: email.trim(),
    label: label?.trim().slice(0, 80) || undefined,
    configDir,
    shellId: `account-login-${pendingId.slice(0, 8)}`,
    startedAt: Date.now(),
  };
  pending.set(pendingId, entry);
  return entry;
}

export function getPending(pendingId: string): PendingAdd | undefined {
  return pending.get(pendingId);
}

export function clearPending(pendingId: string): void {
  pending.delete(pendingId);
}

/**
 * Poll an in-progress add. Returns 'pending' until the browser flow lands, then
 * either the finished Account or a rejection (which tears the vault down).
 */
const probes = new Map<string, Promise<ProbeAccountResult>>();
export function probeAdd(pendingId: string, existing: Account[]): Promise<ProbeAccountResult> {
  const previous = probes.get(pendingId);
  if (previous) return previous;
  const run = doProbeAdd(pendingId, existing).finally(() => probes.delete(pendingId));
  probes.set(pendingId, run);
  return run;
}

async function doProbeAdd(
  pendingId: string,
  existing: Account[],
): Promise<ProbeAccountResult> {
  const entry = pending.get(pendingId);
  if (!entry) return { status: 'pending' };

  const status = await authStatusIn(entry.configDir);
  if (pending.get(pendingId) !== entry) return { status: 'pending' };
  const accountUuid = readVaultAccountUuid(entry.configDir);
  const verdict = evaluateLogin({ status, expectedEmail: entry.email, accountUuid, existing });

  if (verdict.verdict === 'pending') return { status: 'pending' };

  if (verdict.verdict !== 'ok') {
    console.warn('[agentsflow][accounts] rejected login', { email: entry.email, verdict: verdict.verdict });
    await destroyVault(entry.configDir);
    pending.delete(pendingId);
    return { status: verdict.verdict, error: verdict.error };
  }

  const account: Account = {
    id: crypto.randomUUID(),
    email: status.email || entry.email,
    label: entry.label,
    orgName: status.orgName,
    configDir: entry.configDir,
    accountUuid,
    orgId: status.orgId,
    subscriptionType: status.subscriptionType,
    addedAt: new Date().toISOString(),
  };
  pending.delete(pendingId);
  console.log('[agentsflow][accounts] added', { email: account.email, uuid: account.accountUuid });
  return { status: 'ok', account };
}
