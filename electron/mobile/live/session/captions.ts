// Captions for the phone: at most 10 per second per speaker, nothing lost.

import type { LiveVoiceEvent } from '../../../../shared/mobile';
import { later, type Timer } from './timing';

const EVERY_MS = 100;
type Caption = Extract<LiveVoiceEvent, { kind: 'caption' }>;

export interface Captions { push(c: Omit<Caption, 'kind'>): void; flush(): void; stop(): void }

export function createCaptions(send: (c: Caption) => void): Captions {
  const lanes = new Map<Caption['speaker'], { waiting: Caption | null; timer: Timer }>();
  const open = (speaker: Caption['speaker'], c: Caption): void => {
    send(c);
    lanes.set(speaker, { waiting: null, timer: later(EVERY_MS, () => {
      const next = lanes.get(speaker)?.waiting;
      lanes.delete(speaker);
      if (next) open(speaker, next);
    }) });
  };
  const stop = (): void => { for (const l of lanes.values()) clearTimeout(l.timer); lanes.clear(); };
  return {
    push(c) {
      const lane = lanes.get(c.speaker);
      if (!lane) open(c.speaker, { kind: 'caption', ...c });
      else if (lane.waiting) lane.waiting = { ...lane.waiting, delta: lane.waiting.delta + c.delta, endMs: c.endMs };
      else lane.waiting = { kind: 'caption', ...c };
    },
    flush() {
      const rest = [...lanes.values()].flatMap((l) => (l.waiting ? [l.waiting] : []));
      stop();
      rest.forEach(send);
    },
    stop,
  };
}
