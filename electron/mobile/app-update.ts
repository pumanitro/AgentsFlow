// The phone app's own updates (contract C2, /app routes): which build is on
// offer, a ticket for it, and the APK bytes. The download carries no device key,
// because Android's downloader and a browser cannot send one; the ticket in the
// address is the permission. android/publish-apk.sh fills the folder.

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { MOBILE_API_PREFIX, type AppRelease, type AppTicketResponse } from '../../shared/mobile';
import { HttpError } from './server';
import type { ApiContext, RawResponse } from './types';

const TICKET_TTL_MS = 7 * 24 * 60 * 60_000;
const FIRST_CHECK_MS = 1_000;
const CHECK_EVERY_MS = 15_000;
const APK = 'peersflow.apk';

interface Ticket { value: string; expiresMs: number; versionCode: number; sha256: string }

const nothing = (): AppRelease => ({ available: false, versionCode: 0, versionName: '', sizeBytes: 0, sha256: '', builtAt: '' });
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function readRelease(dir: string): AppRelease {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(dir, 'release.json'), 'utf8')) as Record<string, unknown> | null;
    if (!r || typeof r.versionCode !== 'number' || !Number.isInteger(r.versionCode) || r.versionCode <= 0) return nothing();
    const apk = fs.statSync(path.join(dir, APK));
    if (!apk.isFile() || apk.size !== r.sizeBytes) return nothing();   // also the moment between the two renames of a publish
    return { available: true, versionCode: r.versionCode, versionName: str(r.versionName), sizeBytes: apk.size, sha256: str(r.sha256), builtAt: str(r.builtAt) };
  } catch {
    return nothing();
  }
}

/** Constant time, whatever the length of the guess. */
function sameTicket(a: string, b: string): boolean {
  const h = (s: string): Buffer => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(h(a), h(b));
}

export function registerAppRoutes(ctx: ApiContext): void {
  const { server, deps } = ctx;
  const dir = deps.appReleaseDir;
  const now = (): number => (deps.now ? deps.now() : Date.now());

  let ticket: Ticket | null = null;
  let written = '';
  const logged = new Set<string>();
  const logOnce = (msg: string, err: unknown): void => {
    if (logged.has(msg)) return;
    logged.add(msg);
    // The code only: a message can carry a path, and link.json's content must never get near a log.
    deps.log(msg, { error: (err as NodeJS.ErrnoException)?.code ?? 'error' });
  };

  const urlOf = (t: Ticket): string => `${ctx.pairUrl()}${MOBILE_API_PREFIX}/app/download/${t.value}`;

  const writeLink = (t: Ticket): void => {
    if (!dir) return;
    let url: string;
    // In dev mode the address holds the port, unknown until the server listens: the next check writes the file.
    try { url = urlOf(t); } catch { return; }
    const text = JSON.stringify({ ticket: t.value, expiresAt: new Date(t.expiresMs).toISOString(), versionCode: t.versionCode, url }) + '\n';
    if (text === written) return;
    const tmp = path.join(dir, '.link.json.tmp');
    try {
      fs.writeFileSync(tmp, text, { mode: 0o600 });
      fs.renameSync(tmp, path.join(dir, 'link.json'));
      written = text;
    } catch (e) {
      logOnce('app link file not written', e);
    }
  };

  /** Reads what is on offer and keeps the ticket and link.json in step with it. */
  const refresh = (): AppRelease => {
    if (!dir) return nothing();
    try { fs.accessSync(dir); } catch (e) { logOnce('app release folder not readable', e); return nothing(); }
    const rel = readRelease(dir);
    if (!rel.available) return rel;
    if (!ticket || now() >= ticket.expiresMs || ticket.versionCode !== rel.versionCode || ticket.sha256 !== rel.sha256) {
      ticket = { value: crypto.randomBytes(16).toString('hex'), expiresMs: now() + TICKET_TTL_MS, versionCode: rel.versionCode, sha256: rel.sha256 };
    }
    writeLink(ticket);
    return rel;
  };

  server.addRoute('GET', '/app/latest', 'view', () => refresh());

  server.addRoute('POST', '/app/ticket', 'view', (r): AppTicketResponse => {
    const rel = refresh();
    if (!rel.available || !ticket) throw new HttpError(404, 'not_found', 'No phone app is published on the Mac yet');
    deps.log('app ticket', { deviceId: r.device?.id, versionCode: rel.versionCode });
    return { url: urlOf(ticket), expiresAt: new Date(ticket.expiresMs).toISOString() };
  });

  server.addRoute('GET', '/app/download/:ticket', 'none', (r): RawResponse => {
    const rel = refresh();
    if (!dir || !rel.available || !ticket || !sameTicket(r.params.ticket, ticket.value)) {
      deps.log('app download', { ok: false });
      throw new HttpError(404, 'not_found', 'This download link is wrong or has expired');
    }
    deps.log('app download', { ok: true, versionCode: rel.versionCode });
    return {
      raw: true,
      status: 200,
      file: path.join(dir, APK),
      headers: {
        'content-type': 'application/vnd.android.package-archive',
        'content-length': String(rel.sizeBytes),
        'content-disposition': `attachment; filename="peersflow-${rel.versionName.replace(/[^\w.+-]+/g, '_') || rel.versionCode}.apk"`,
      },
    };
  });

  if (!dir) return;
  refresh();
  // A build published while the app runs must reach link.json without a restart or a phone asking first.
  setTimeout(refresh, FIRST_CHECK_MS).unref?.();
  setInterval(refresh, CHECK_EVERY_MS).unref?.();
}
