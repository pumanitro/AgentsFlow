// Money: what a session has cost so far, and the daily total kept on disk.

import * as fs from 'fs';
import * as path from 'path';
import type { LogFn } from '../../types';
import type { LiveVoiceSettings } from '../contracts';

const WRITE_EVERY_MS = 10_000;

export interface Usage { seconds: number; activeSeconds?: number; pausedSeconds?: number }
type Rates = Pick<LiveVoiceSettings, 'usdPerActiveMin' | 'usdPerStandbyMin'>;

const pausedOf = (u: Usage): number => Math.max(0, u.pausedSeconds ?? (u.activeSeconds === undefined ? 0 : u.seconds - u.activeSeconds));
const round = (usd: number): number => Math.round(usd * 1e6) / 1e6;

export function costOf(u: Usage, r: Rates): number {
  const paused = pausedOf(u);
  const active = Math.max(0, u.activeSeconds ?? u.seconds - paused);
  return round((active * r.usdPerActiveMin + paused * r.usdPerStandbyMin) / 60);
}

export interface DailyBudget {
  spentToday(): number;
  exhausted(): boolean;
  /** Sets what one session has cost so far; only the change is added, so it can be called often and corrected later. */
  record(sessionId: string, usd: number, flush: boolean): void;
  forget(sessionId: string): void;
}

export function createDailyBudget(o: { file: string; limitUsd: number; now: () => number; log: LogFn }): DailyBudget {
  const dayNow = (): string => {
    const d = new Date(o.now());
    return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
  };
  let day = dayNow();
  let usd = 0;
  let writtenAt = -Infinity;
  const counted = new Map<string, number>();
  try {
    const raw = JSON.parse(fs.readFileSync(o.file, 'utf8'));
    if (raw?.date === day && typeof raw.usd === 'number' && raw.usd > 0) usd = raw.usd;
  } catch { /* first run, or unreadable: starts at zero */ }

  /** A session running over midnight adds only its later part to the new day. */
  const rollover = (): void => { const today = dayNow(); if (today !== day) { day = today; usd = 0; } };
  const write = (): void => {
    writtenAt = o.now();
    const tmp = `${o.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(o.file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, date: day, usd: round(usd) }), { mode: 0o600 });
      fs.renameSync(tmp, o.file);
    } catch (e) { o.log('live.budget', { ok: false, error: e instanceof Error ? e.message : String(e) }); }
  };
  const spentToday = (): number => { rollover(); return round(usd); };

  return {
    spentToday,
    exhausted: () => spentToday() >= o.limitUsd,
    record(sessionId, total, flush) {
      rollover();
      usd = Math.max(0, usd + total - (counted.get(sessionId) ?? 0));
      counted.set(sessionId, total);
      if (flush || o.now() - writtenAt >= WRITE_EVERY_MS) write();
    },
    forget(sessionId) { counted.delete(sessionId); },
  };
}

/** One session's meter. `known` is what the provider reported; the budget also gets an estimate while no final figure exists. */
export interface Meter {
  update(u: Usage): void;
  known(): { usageSec: number | null; costUsd: number | null };
  /** No final figure yet: count the time since the start, so a lost close can never look free. */
  estimate(): void;
  final(seconds: number | null): void;
}

export function createMeter(o: { sessionId: string; startedAt: number; maxSec: number; rates: Rates; budget: DailyBudget; now: () => number }): Meter {
  let last: Usage | null = null;
  const at = (seconds: number): Usage => ({ seconds, pausedSeconds: last ? Math.min(seconds, pausedOf(last)) : 0 });
  const record = (u: Usage, flush: boolean): void => o.budget.record(o.sessionId, costOf(u, o.rates), flush);
  const estimate = (): void => {
    const elapsed = Math.min(o.maxSec, Math.max(0, (o.now() - o.startedAt) / 1000));
    record(at(Math.max(last?.seconds ?? 0, elapsed)), true);
  };
  return {
    update(u) { last = u; record(u, false); },
    known: () => (last ? { usageSec: last.seconds, costUsd: costOf(last, o.rates) } : { usageSec: null, costUsd: null }),
    estimate,
    final(seconds) {
      if (seconds === null) estimate();
      else { last = at(seconds); record(last, true); }
      o.budget.forget(o.sessionId);
    },
  };
}
