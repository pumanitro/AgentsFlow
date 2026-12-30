// The live session manager: who may start a conversation, which sessions are
// open for which device, and how all of them are ended at once.

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { LiveVoiceConfig } from '../../../../shared/mobile';
import { HttpError } from '../../server';
import type { LiveVoiceDeps, LiveVoiceManager } from '../contracts';
import { buildSessionConfig } from '../openai';
import { createBrainPool } from './brains';
import { createDailyBudget, createMeter } from './budget';
import { CARRY_MS, type Carry } from './carry';
import { createProviderLink, liveCodeOf, type ProviderLink } from './provider';
import { LiveSession, outcomeLine, type TurnRecord } from './session';
import { message, settledWithin } from './timing';

const FORCED_WAIT_MS = 3_000;
const STOP_WAIT_MS = 6_000;
/** The `source` a phone sends when it only replaces a voice link that dropped. */
const RECONNECT = 'reconnect';

const unavailable = (error: string): HttpError => new HttpError(503, 'unavailable', error);
const noSession = (): HttpError => new HttpError(404, 'not_found', 'no such live session');

/** `parts` exists for tests: the session settings text belongs to the voice adapter. */
export function createLiveVoiceManager(d: LiveVoiceDeps, parts: { buildSessionConfig: typeof buildSessionConfig } = { buildSessionConfig }): LiveVoiceManager {
  const { settings, log, now } = d;
  const sessions = new Map<string, LiveSession>();
  const links = new Set<ProviderLink>();                                 // every paid session not yet confirmed closed
  const starting = new Set<{ deviceId: string; cut: string | null }>();  // creates waiting for the provider
  const budget = createDailyBudget({ file: path.join(d.userDataDir, 'mobile-live-usage.json'), limitUsd: settings.dailyBudgetUsd, now, log });
  const brains = createBrainPool({ createBrain: d.createBrain, lingerMs: settings.brainIdleExitMs, log });
  const turnLog = path.join(d.userDataDir, 'mobile-live-log.jsonl');
  const carried = new Map<string, Carry>();                              // per phone and peer: what the last session left
  let stopped = false;

  const writeTurn = ({ request, answer, ...timing }: TurnRecord): void => {
    log('live.turn', { ...timing });
    try {
      const line = { at: new Date(now()).toISOString(), ...timing, ...(settings.logText ? { request, answer } : {}) };
      fs.appendFileSync(turnLog, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    } catch (e) { log('live.turn', { ok: false, error: message(e) }); }
  };

  const reasonOff = (): LiveVoiceConfig['reason'] => {
    if (stopped || !settings.enabled) return 'disabled';
    const key = d.frontend.available();
    if (!key.ok) return key.reason;
    return budget.exhausted() ? 'budget' : undefined;
  };

  const find = (deviceId: string, sessionId: string): LiveSession | null => {
    const s = sessions.get(sessionId);
    return s && s.deviceId === deviceId ? s : null;
  };

  /** Synchronous part of every forced end. Resolves with the count once the provider closes settled, or after `waitMs`. */
  const cutAll = (reason: string, waitMs: number, deviceId?: string): Promise<number> => {
    const mine = (x: { deviceId: string }): boolean => deviceId === undefined || x.deviceId === deviceId;
    for (const s of starting) if (mine(s)) s.cut ??= reason;
    let count = 0;
    const waiting: Promise<void>[] = [];
    for (const s of [...sessions.values()].filter(mine)) {
      try {
        if (!s.cut(reason)) continue;
        count++;
        waiting.push(s.providerEnded);
      } catch (e) { log('live.close', { sessionId: s.id, reason, ok: false, error: message(e) }); }
    }
    return waiting.length ? settledWithin(Promise.all(waiting), waitMs).then(() => count) : Promise.resolve(0);
  };

  return {
    config() {
      const reason = reasonOff();
      return {
        available: !reason, ...(reason ? { reason } : {}), provider: d.frontend.id, model: d.frontend.model, voice: settings.voice,
        brainModel: settings.brainModel, transport: 'webrtc', dataChannelLabel: 'oai-events',
        maxSessionSec: settings.maxSessionSec, silenceCloseSec: settings.silenceCloseSec,
      };
    },

    async create(deviceId, req) {
      if (!req.sdp?.trim()) throw new HttpError(400, 'bad_request', 'sdp must not be empty');
      const off = reasonOff();
      if (off) throw unavailable(`live:${off}`);
      const peer = d.voicePeer(req.peerId);
      if (!peer) throw req.peerId ? new HttpError(404, 'not_found', 'no such voice peer') : unavailable('live:disabled:no_voice_peer');

      // One conversation per device: the newest wins, also over one that is still being created.
      for (const s of starting) if (s.deviceId === deviceId) s.cut ??= 'replaced';
      for (const s of [...sessions.values()]) if (s.deviceId === deviceId) void s.close('replaced');

      const carryKey = JSON.stringify([deviceId, peer.id]);
      const kept = carried.get(carryKey);
      const before = kept && now() - kept.at < CARRY_MS ? kept : null;
      const reconnect = req.source === RECONNECT && !!before;

      const mine = { deviceId, cut: null as string | null };
      starting.add(mine);
      const from = now();
      let made: { providerSessionId: string; answerSdp: string };
      try {
        const cfg = parts.buildSessionConfig({ language: req.language ?? 'auto', voice: settings.voice, standby: settings.standby, history: before?.history, reconnect });
        made = await d.frontend.create(req.sdp, cfg);
      } catch (e) {
        const code = mine.cut ? `live:closed:${mine.cut}` : liveCodeOf(e);
        log('live.create', { deviceId, ok: false, code, ms: now() - from });
        throw unavailable(code);
      } finally { starting.delete(mine); }

      const id = randomUUID();
      const startedAt = now();
      const meter = createMeter({ sessionId: id, startedAt, maxSec: settings.maxSessionSec, rates: settings, budget, now });
      let session: LiveSession | null = null;
      const link = createProviderLink({
        frontend: d.frontend, providerSessionId: made.providerSessionId, startedAt, maxSessionSec: settings.maxSessionSec, meter, now, log,
        ids: { sessionId: id, deviceId }, onEvent: (e) => session?.onEvent(e),
      });
      links.add(link);
      void link.ended.then(() => links.delete(link));

      if (mine.cut) {
        // The device lost its right to talk while the provider was answering: the phone never gets the answer.
        void link.end(mine.cut);
        log('live.create', { deviceId, sessionId: id, ok: false, code: `live:closed:${mine.cut}`, ms: startedAt - from });
        throw unavailable(`live:closed:${mine.cut}`);
      }

      session = new LiveSession({
        id, deviceId, peerId: peer.id, startedAt, deps: d, lease: brains.lease(peer), link, meter, onTurn: writeTurn, before, reconnect,
        onGone: (left) => { carried.set(carryKey, left); }, onClosed: () => sessions.delete(id),
      });
      sessions.set(id, session);
      session.start();
      log('live.create', { deviceId, sessionId: id, ok: true, source: req.source, continues: !!before, ms: startedAt - from });
      return { id, sdp: made.answerSdp, provider: d.frontend.id, dataChannelLabel: 'oai-events' };
    },

    async close(deviceId, sessionId, reason) {
      const s = find(deviceId, sessionId);
      if (!s) {
        log('live.close.late', { deviceId, sessionId, reason });   // the phone's reason still tells why a call broke
        throw noSession();
      }
      return { ok: true, ...await s.close(reason) };
    },

    async typed(deviceId, sessionId, text) {
      const s = find(deviceId, sessionId);
      if (!s) throw noSession();
      return s.typed(text);
    },

    status: (deviceId, sessionId) => find(deviceId, sessionId)?.status() ?? null,
    closeDevice: (deviceId, reason) => cutAll(reason, FORCED_WAIT_MS, deviceId),
    closeAll: (reason) => cutAll(reason, FORCED_WAIT_MS),
    onOutcome(item) {
      for (const s of sessions.values()) s.onOutcome(item);
      for (const c of carried.values()) for (const t of c.tasks) if (t.conversationId === item.conversationId) t.outcome ??= outcomeLine(item);
    },

    async stop() {
      stopped = true;
      void cutAll('stopped', 0);                   // close commands leave now: app quit does not wait for this function
      const quiet = brains.stop();
      await settledWithin(Promise.all([quiet, ...[...links].map((l) => l.ended)]), STOP_WAIT_MS);
    },
  };
}
