// Live plan-usage meters, read from the same authenticated endpoint that powers
// Claude Code's `/usage` screen. We only ever READ: the OAuth access token comes
// from the macOS keychain entry Claude Code itself maintains (or, as a fallback,
// ~/.claude/.credentials.json). We never write tokens back or attempt a refresh —
// the constantly-running claude sessions in this app keep that token fresh, and
// touching it could race Claude Code's own token management.
//
// Endpoint (verified live): GET https://api.anthropic.com/api/oauth/usage
//   Authorization: Bearer <accessToken>
//   anthropic-beta: oauth-2025-04-20
// Response carries a clean `limits[]` array we normalise into UsageMeter rows.

import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import type { UsageMeter, UsageResult, UsageSnapshot } from '../shared/types';
import { readKeychainJson } from './keychain';

const KEYCHAIN_SERVICE = 'Claude Code-credentials';
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const OAUTH_BETA = 'oauth-2025-04-20';

// Don't hammer the endpoint: reuse a recent result for repeat callers (multiple
// windows, rapid polls). The renderer polls on a ~60s cadence anyway.
const MIN_FETCH_INTERVAL_MS = 25_000;

interface OAuthCreds {
  accessToken: string;
  expiresAt?: number; // epoch ms
  subscriptionType?: string;
  rateLimitTier?: string;
}

let cache: { result: UsageResult; atMs: number } | null = null;
let inflight: Promise<UsageResult> | null = null;

// "No credentials" and "the keychain did not answer" are different answers: the
// second says nothing about the account, so it must not read as signed out.
type CredsRead =
  | { state: 'found'; creds: OAuthCreds }
  | { state: 'missing' }
  | { state: 'unreadable'; kind: string };

// Read Claude Code's OAuth credentials. Prefer the macOS keychain (where the CLI
// stores them on darwin); fall back to the plaintext credentials file used on
// other platforms / older installs.
//
// `service` selects which keychain slot to read. It defaults to the main slot —
// whichever account is currently active — but a pooled account's own slot can be
// passed instead, so the Accounts panel can show meters for an account without
// having to switch into it first. The file fallback only applies to the main
// slot: a vault account has no plaintext counterpart.
async function readCreds(service: string = KEYCHAIN_SERVICE): Promise<CredsRead> {
  let nothing: CredsRead = { state: 'missing' };
  // 1) macOS keychain
  if (process.platform === 'darwin') {
    const r = await readKeychainJson({ service, timeoutMs: 4000 });
    if (r.state === 'found') {
      const creds = parseCreds(r.json);
      if (creds) return { state: 'found', creds };
    } else if (r.state === 'unreadable') {
      nothing = { state: 'unreadable', kind: r.kind };
      // eslint-disable-next-line no-console
      console.warn('[agentsflow][usage] keychain read failed', { service, kind: r.kind });
    }
  }
  if (service !== KEYCHAIN_SERVICE) return nothing;
  // 2) ~/.claude/.credentials.json fallback
  try {
    const p = path.join(os.homedir(), '.claude', '.credentials.json');
    const raw = fs.readFileSync(p, 'utf8');
    const creds = parseCreds(JSON.parse(raw));
    if (creds) return { state: 'found', creds };
  } catch { /* not present — fine */ }
  return nothing;
}

function parseCreds(json: unknown): OAuthCreds | null {
  const j = json as any;
  const o = j?.claudeAiOauth ?? j;
  if (o && typeof o.accessToken === 'string' && o.accessToken) {
    return {
      accessToken: o.accessToken,
      expiresAt: typeof o.expiresAt === 'number' ? o.expiresAt : undefined,
      subscriptionType: typeof o.subscriptionType === 'string' ? o.subscriptionType : undefined,
      rateLimitTier: typeof o.rateLimitTier === 'string' ? o.rateLimitTier : undefined,
    };
  }
  return null;
}

function httpGetJson(url: string, token: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          'anthropic-beta': OAUTH_BETA,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        timeout: 10_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c as Buffer));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end();
  });
}

function normalizeSeverity(s: unknown): UsageMeter['severity'] {
  const v = String(s ?? '').toLowerCase();
  if (v === 'warning' || v === 'warn') return 'warning';
  if (v === 'danger' || v === 'critical' || v === 'exceeded' || v === 'error') return 'danger';
  return 'normal';
}

function labelFor(kind: string, scope: any): string {
  if (kind === 'session') return 'Current session';
  if (kind === 'weekly_all') return 'All models';
  const model = scope?.model?.display_name;
  const surface = scope?.surface;
  if (model) return surface ? `${model} · ${surface}` : String(model);
  if (surface) return String(surface);
  return 'Scoped limit';
}

function keyFor(kind: string, scope: any, idx: number): string {
  if (kind === 'session') return 'session';
  if (kind === 'weekly_all') return 'weekly_all';
  const id = scope?.model?.id ?? scope?.model?.display_name ?? scope?.surface ?? idx;
  return `weekly:${id}`;
}

function planLabel(creds: OAuthCreds): string | undefined {
  const t = creds.subscriptionType;
  if (!t) return undefined;
  const pretty = t.charAt(0).toUpperCase() + t.slice(1);
  // rateLimitTier occasionally encodes a multiplier (e.g. "default_max_20x").
  const m = creds.rateLimitTier?.match(/(\d+x)/i);
  return m ? `${pretty} (${m[1]})` : pretty;
}

// Exported (pure) so the meter shaping can be unit-tested without a network.
// `plan` is the already-pretty plan label (see planLabel), when known.
export function normalizeUsageJson(json: unknown, fetchedAt: string, plan?: string): UsageSnapshot {
  const j = json as any;
  const limits: any[] = Array.isArray(j?.limits) ? j.limits : [];
  const meters: UsageMeter[] = limits
    .map((l, i) => {
      const kind = String(l?.kind ?? '');
      const group: UsageMeter['group'] = l?.group === 'session' || kind === 'session' ? 'session' : 'weekly';
      const pct = Number(l?.percent);
      return {
        key: keyFor(kind, l?.scope, i),
        label: labelFor(kind, l?.scope),
        group,
        percent: Number.isFinite(pct) ? Math.max(0, Math.min(100, Math.round(pct))) : 0,
        severity: normalizeSeverity(l?.severity),
        resetsAt: typeof l?.resets_at === 'string' ? l.resets_at : null,
        isActive: Boolean(l?.is_active),
      } as UsageMeter;
    })
    // Session first, then the weekly rows in the order the API returned them.
    .sort((a, b) => (a.group === b.group ? 0 : a.group === 'session' ? -1 : 1));

  return { meters, fetchedAt, plan };
}

async function doFetch(service: string = KEYCHAIN_SERVICE): Promise<UsageResult> {
  const read = await readCreds(service);
  if (read.state === 'unreadable') {
    return { ok: false, reason: 'network', error: `Keychain did not answer (${read.kind}).` };
  }
  if (read.state === 'missing') {
    return { ok: false, reason: 'no-auth', error: 'Not signed in to Claude Code (no credentials found).' };
  }
  const { creds } = read;
  if (creds.expiresAt && creds.expiresAt < Date.now()) {
    // Let the request run anyway (the token may still be honoured briefly), but
    // if it 401s we report it as expired below.
    // eslint-disable-next-line no-console
    console.warn('[agentsflow][usage] access token appears expired; attempting fetch anyway');
  }
  return fetchUsage(creds.accessToken, planLabel(creds));
}

// The request + response handling shared by the keychain-slot readers above and
// the long-lived-token reader below: one bearer token in, one UsageResult out.
async function fetchUsage(token: string, plan?: string): Promise<UsageResult> {
  let resp: { status: number; body: string };
  try {
    resp = await httpGetJson(USAGE_URL, token);
  } catch (err) {
    return { ok: false, reason: 'network', error: `Network error: ${(err as Error)?.message ?? err}` };
  }
  if (resp.status === 401 || resp.status === 403) {
    return { ok: false, reason: 'expired', error: `Auth rejected (HTTP ${resp.status}). Open a Claude Code session to refresh sign-in.` };
  }
  if (resp.status < 200 || resp.status >= 300) {
    return { ok: false, reason: 'unknown', error: `Usage endpoint returned HTTP ${resp.status}.` };
  }
  let json: any;
  try {
    json = JSON.parse(resp.body);
  } catch {
    return { ok: false, reason: 'unknown', error: 'Usage endpoint returned unparseable data.' };
  }
  const fetchedAt = new Date().toISOString();
  return { ok: true, snapshot: normalizeUsageJson(json, fetchedAt, plan) };
}

// Public entry: returns a normalised usage snapshot, cached briefly. Pass
// force=true to bypass the cache (the panel's manual refresh button).
export async function getUsage(force = false): Promise<UsageResult> {
  const now = Date.now();
  if (!force && cache && now - cache.atMs < MIN_FETCH_INTERVAL_MS) {
    return cache.result;
  }
  if (inflight) return inflight;
  inflight = doFetch()
    .then((result) => {
      // Cache successes; also cache hard-auth failures (no point re-hammering a
      // signed-out state), but let transient network errors retry next tick.
      if (result.ok || result.reason === 'no-auth' || result.reason === 'expired') {
        cache = { result, atMs: Date.now() };
      } else if (cache && cache.result.ok) {
        // Keep serving the last good snapshot through a transient blip.
        return cache.result;
      }
      return result;
    })
    .finally(() => { inflight = null; });
  return inflight;
}

// Same, for one pooled account's own keychain slot. Kept in a separate cache map
// keyed by service name so N accounts obey the same per-account rate discipline
// as the main meter instead of multiplying the request rate.
const byService = new Map<string, { result: UsageResult; atMs: number }>();
const inflightByService = new Map<string, Promise<UsageResult>>();

// A still-fresh GOOD reading for one keychain slot, or null. Lets callers skip
// the work they do before a fetch (keychain reads, token freshening) when the
// fetch would only return this cached value anyway.
export function freshServiceUsage(service: string): UsageResult | null {
  const hit = byService.get(service);
  return hit && hit.result.ok && Date.now() - hit.atMs < MIN_FETCH_INTERVAL_MS ? hit.result : null;
}

export async function getUsageForService(service: string, force = false): Promise<UsageResult> {
  const hit = byService.get(service);
  if (!force && hit && Date.now() - hit.atMs < MIN_FETCH_INTERVAL_MS) return hit.result;
  const running = inflightByService.get(service);
  if (running) return running;
  const p = doFetch(service)
    .then((result) => {
      if (result.ok || result.reason === 'no-auth' || result.reason === 'expired') {
        byService.set(service, { result, atMs: Date.now() });
      } else if (hit && hit.result.ok) {
        return hit.result;
      }
      return result;
    })
    .finally(() => { inflightByService.delete(service); });
  inflightByService.set(service, p);
  return p;
}

// Same again, read with an account's long-lived token (the one its chats run on
// in token mode) instead of a keychain OAuth slot. Shares byService under a
// `token:<cacheKey>` key — cacheKey is the pool account id, never the token — so
// the same per-account rate discipline applies and resetUsageCache clears it.
export async function getUsageForToken(cacheKey: string, token: string, force = false, plan?: string): Promise<UsageResult> {
  const key = `token:${cacheKey}`;
  const hit = byService.get(key);
  if (!force && hit && Date.now() - hit.atMs < MIN_FETCH_INTERVAL_MS) return hit.result;
  const running = inflightByService.get(key);
  if (running) return running;
  const p = fetchUsage(token, plan)
    .then((result) => {
      if (result.ok || result.reason === 'no-auth' || result.reason === 'expired') {
        byService.set(key, { result, atMs: Date.now() });
      } else if (hit && hit.result.ok) {
        return hit.result;
      }
      return result;
    })
    .finally(() => { inflightByService.delete(key); });
  inflightByService.set(key, p);
  return p;
}

/**
 * Drop every cached snapshot (keychain slots and long-lived tokens alike). Called right after an account switch so the panel
 * shows the account you moved to rather than a stale snapshot of the one you left.
 */
export function resetUsageCache(): void {
  cache = null;
  byService.clear();
}
