// One warm Claude process per voice peer, shared by the sessions on that peer:
// they continue the same Claude session, which two processes must not write at once.

import type { LogFn } from '../../types';
import type { BrainTurn, LiveVoiceDeps, VoiceBrain } from '../contracts';
import { later, message, settledWithin, type Timer } from './timing';

const CANCEL_GRACE_MS = 2_000;

export interface BrainLease {
  brain(): VoiceBrain;
  /** Interrupts a turn. If it is still running 2 s later its process is stopped, and the next request gets a new one. */
  cancel(turn: BrainTurn): void;
  /** Resolves when no interrupted turn, nor its dying process, is in the way of the next request. */
  ready(): Promise<void>;
  release(): void;
}
export interface BrainPool { lease(peer: { id: string; path: string }): BrainLease; stop(): Promise<void> }

export function createBrainPool(o: { createBrain: LiveVoiceDeps['createBrain']; lingerMs: number; log: LogFn }): BrainPool {
  interface Slot { brain: VoiceBrain | null; lastSessionId?: string; leases: number; linger: Timer | null; cancelling: Promise<unknown> | null }
  const slots = new Map<string, Slot>();

  const stopBrain = async (slot: Slot, brain: VoiceBrain): Promise<void> => {
    if (slot.brain === brain) { slot.brain = null; slot.lastSessionId = brain.sessionId ?? undefined; }
    try { await brain.stop(); } catch (e) { o.log('live.brain', { ok: false, event: 'stop', error: message(e) }); }
  };

  return {
    lease(peer) {
      const slot: Slot = slots.get(peer.path) ?? { brain: null, leases: 0, linger: null, cancelling: null };
      slots.set(peer.path, slot);
      if (slot.linger) { clearTimeout(slot.linger); slot.linger = null; }
      slot.leases++;
      let released = false;
      return {
        brain: () => (slot.brain ??= o.createBrain({ cwd: peer.path, ...(slot.lastSessionId ? { resumeSessionId: slot.lastSessionId } : {}) })),
        cancel(turn) {
          const brain = slot.brain;
          try { turn.cancel(); } catch (e) { o.log('live.brain', { ok: false, event: 'cancel', error: message(e) }); }
          const wait: Promise<unknown> = Promise.all([slot.cancelling, settledWithin(turn.done, CANCEL_GRACE_MS).then((settled) => {
            if (settled || !brain) return undefined;
            o.log('live.brain', { ok: true, event: 'stop', reason: 'cancel not answered' });
            return stopBrain(slot, brain);
          })]).then(() => { if (slot.cancelling === wait) slot.cancelling = null; });
          slot.cancelling = wait;
        },
        async ready() { while (slot.cancelling) await slot.cancelling; },
        release() {
          if (released) return;
          released = true;
          if (--slot.leases > 0) return;
          // Kept warm for a quick call back. After that the slot goes, so the next call decides afresh which Claude session to use.
          slot.linger = later(o.lingerMs, () => {
            slots.delete(peer.path);
            if (slot.brain) void stopBrain(slot, slot.brain);
          });
        },
      };
    },
    async stop() {
      const all = [...slots.values()];
      slots.clear();
      await Promise.all(all.map((s) => {
        if (s.linger) clearTimeout(s.linger);
        return s.brain ? stopBrain(s, s.brain) : undefined;
      }));
    },
  };
}
