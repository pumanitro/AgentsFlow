// Timers of the live session. All unref'd: none of them may keep the app alive.

export type Timer = ReturnType<typeof setTimeout>;

export function later(ms: number, fn: () => void): Timer {
  const t = setTimeout(fn, Math.max(0, ms));
  t.unref?.();
  return t;
}

export const delay = (ms: number): Promise<void> => new Promise((resolve) => { later(ms, resolve); });

/** Waits for `p`, but never longer than `ms`. Resolves to whether `p` settled in time; never rejects. */
export function settledWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = later(ms, () => resolve(false));
    const done = (): void => { clearTimeout(timer); resolve(true); };
    p.then(done, done);
  });
}

export const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
