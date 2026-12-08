// Switch the model of a RUNNING Claude chat from the phone.
//
// Claude Code 2.1.x has no session-only form of `/model <alias>`: an
// interactive session always saves the pick to ~/.claude/settings.json
// ("Set model to X and saved as your default for new sessions"). The "for this
// session only" branch is taken only when the save is skipped by the CLI itself
// (non-interactive sessions, managed settings), never by a flag or env var we
// can pass to an already-running session. So we type `/model <alias>` exactly
// like a reply and then put the user's saved default back as soon as the CLI
// has written its copy, so one chat's switch never changes new sessions.
import * as fs from 'fs';
import * as path from 'path';
import type { SendResult } from './types';

export interface ModelSwitchOptions {
  alias: string;                                   // '' = Default
  send: (text: string) => Promise<SendResult>;     // types the command into the chat's session
  settingsPath: string;                            // ~/.claude/settings.json
  timeoutMs?: number;                              // how long to keep watching after the send settles (30 s)
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

export type RestoreOutcome = 'restored' | 'unchanged' | 'unreadable';
export interface ModelSwitchResult {
  /** Settles once the saved default is back (or the wait gave up). Never rejects. */
  restore: Promise<RestoreOutcome>;
}

interface Snapshot { ok: boolean; has: boolean; value: unknown }

function readSettings(file: string): { ok: true; obj: Record<string, unknown> } | { ok: false } {
  try {
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? { ok: true, obj } : { ok: false };
  } catch { return { ok: false }; }
}

function snapshot(file: string): Snapshot {
  const r = readSettings(file);
  if (!r.ok) return { ok: false, has: false, value: undefined };
  return { ok: true, has: Object.prototype.hasOwnProperty.call(r.obj, 'model'), value: r.obj.model };
}

const same = (a: Snapshot, b: Snapshot) => a.has === b.has && JSON.stringify(a.value) === JSON.stringify(b.value);

/** Atomic write next to the real file (follows a symlinked settings.json), 2-space JSON like the CLI. */
function writeAtomic(file: string, obj: Record<string, unknown>): void {
  let target = file;
  try { target = fs.realpathSync(file); } catch { /* keep the given path */ }
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.pf-${process.pid}-${Date.now()}.tmp`);
  let mode: number | undefined;
  try { mode = fs.statSync(target).mode & 0o777; } catch { /* new file */ }
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', mode !== undefined ? { mode } : undefined);
  fs.renameSync(tmp, target);
}

// One switch at a time: a second switch must snapshot the user's value, not the
// first switch's not-yet-restored write.
let chain: Promise<unknown> = Promise.resolve();

/** Arg typed for an alias: '' (the Mac's default) is `default`. */
export const modelArg = (alias: string): string => alias || 'default';

/**
 * True once the chat's transcript (from byte [from]) records `/model <arg>`
 * having run: Claude writes `<command-name>/model</command-name>` and
 * `<command-args>arg</command-args>` as a local-command user line.
 */
export function modelCommandLanded(file: string, from: number, arg: string): boolean {
  let raw: string;
  try {
    const size = fs.statSync(file).size;
    const start = size < from ? 0 : from;
    if (size === start) return false;
    const fd = fs.openSync(file, 'r');
    try { const buf = Buffer.alloc(size - start); fs.readSync(fd, buf, 0, buf.length, start); raw = buf.toString('utf8'); } finally { fs.closeSync(fd); }
  } catch { return false; }
  return raw.split('\n').some((l) => l.includes('<command-name>/model</command-name>') && l.includes(`<command-args>${arg}</command-args>`));
}

export function switchSessionModel(o: ModelSwitchOptions): Promise<ModelSwitchResult> {
  const run = async (): Promise<{ result: ModelSwitchResult; error?: string }> => {
    const now = o.now ?? Date.now;
    const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const log = o.log ?? (() => {});
    const before = snapshot(o.settingsPath);
    // The watch runs WHILE the command is typed (the CLI can save mid-send) and
    // for timeoutMs after the send settles, success or not: a send reported as
    // failed may still have run late, and its save must not survive either.
    let deadline = Number.POSITIVE_INFINITY;
    const restore = (async (): Promise<RestoreOutcome> => {
      if (!before.ok) { log('model-switch restore skipped', { reason: 1 }); return 'unreadable'; }
      let polls = 0;
      while (now() < deadline) {
        polls++;
        const cur = readSettings(o.settingsPath);
        if (cur.ok) {
          const curSnap: Snapshot = { ok: true, has: Object.prototype.hasOwnProperty.call(cur.obj, 'model'), value: cur.obj.model };
          if (!same(before, curSnap)) {
            const obj = { ...cur.obj };
            if (before.has) obj.model = before.value; else delete obj.model;
            try { writeAtomic(o.settingsPath, obj); } catch { log('model-switch restore failed', { polls }); return 'unreadable'; }
            log('model-switch restored default', { polls, keys: Object.keys(obj).length });
            return 'restored';
          }
        }
        await sleep(o.pollMs ?? 100);
      }
      log('model-switch default unchanged', { polls });
      return 'unchanged';
    })().catch(() => 'unreadable' as const);
    let res: SendResult;
    try { res = await o.send(`/model ${modelArg(o.alias)}`); } catch (err) { res = { ok: false, error: (err as Error)?.message ?? String(err) }; }
    deadline = now() + (o.timeoutMs ?? 30_000);
    return { result: { restore }, error: res.ok ? undefined : (res.error || 'the chat did not accept the command') };
  };
  const p = chain.then(run);
  chain = p.then((x) => x.result.restore, () => undefined);
  // A failed send rejects at once; its watch still runs on (and blocks the next switch).
  return p.then((x) => { if (x.error) throw new Error(x.error); return x.result; });
}
