// Decides which UI-thread stalls are worth reporting: only long ones, and only a
// few per minute so a freeze storm cannot flood the main process log.
export const LONG_TASK_MIN_MS = 200;
export const LONG_TASK_MAX_PER_MIN = 6;

export interface LongTaskGate { accept(durationMs: number, nowMs: number): boolean }

const WINDOW_MS = 60_000;

export function createLongTaskGate(minMs: number = LONG_TASK_MIN_MS, maxPerMin: number = LONG_TASK_MAX_PER_MIN): LongTaskGate {
  let accepted: number[] = [];
  return {
    accept(durationMs: number, nowMs: number): boolean {
      if (durationMs < minMs) return false;
      accepted = accepted.filter((t) => nowMs - t < WINDOW_MS);
      if (accepted.length >= maxPerMin) return false;
      accepted.push(nowMs);
      return true;
    },
  };
}
