// The live voice conversation, assembled: settings, the voice vendor's adapter,
// the Claude brain, the session manager and its routes. Nothing here may stop
// the gateway from starting: when live voice is off, or a part cannot be built,
// the same routes answer "disabled" and the rest of the phone API is untouched.

import * as fs from 'fs';
import * as path from 'path';
import type { FeedItem, LiveVoiceConfig, ServerEvent } from '../../../shared/mobile';
import { hasVoiceTaskSkill, VOICE_TASK_INLINE } from '../api';
import { HttpError } from '../server';
import type { ApiContext, GatewayServer } from '../types';
import { brainEnvironment } from './brain-env';
import { createSpeechChunker, createVoiceBrain, VOICE_BRAIN_PROMPT } from './brain';
import type { LiveForcedEnd, LiveVoiceDeps, LiveVoiceManager, LiveVoiceSettings, VoiceBrain } from './contracts';
import { createOpenAiLiveFrontend } from './openai';
import { createLiveVoiceManager } from './session';
import { registerLiveRoutes } from './session/routes';
import { readLiveSettings } from './settings';

const BRAIN_REUSE_MS = 12 * 60 * 60_000;
const STOP_WAIT_MS = 8_000;             // the brain's own stop escalates to SIGKILL at 5 s
const TITLE_MAX = 80;

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ---- live voice switched off ----

function disabledManager(s: LiveVoiceSettings): LiveVoiceManager {
  const off = async (): Promise<never> => { throw new HttpError(503, 'unavailable', 'live:disabled'); };
  return {
    config: (): LiveVoiceConfig => ({
      available: false, reason: 'disabled', provider: 'openai-gpt-live', model: s.model, voice: s.voice, brainModel: s.brainModel,
      transport: 'webrtc', dataChannelLabel: 'oai-events', maxSessionSec: s.maxSessionSec, silenceCloseSec: s.silenceCloseSec,
    }),
    create: off, close: off, typed: off, status: () => null,
    closeDevice: async () => 0, closeAll: async () => 0, onOutcome: () => {}, stop: async () => {},
  };
}

function registerDisabledRoutes(server: GatewayServer, manager: LiveVoiceManager): void {
  const off = (): never => { throw new HttpError(503, 'unavailable', 'live:disabled'); };
  server.addRoute('GET', '/voice/live/config', 'view', () => manager.config());
  server.addRoute('POST', '/voice/live/sessions', 'talk', off);
  server.addRoute('GET', '/voice/live/sessions/:id', 'view', off);
  server.addRoute('POST', '/voice/live/sessions/:id/text', 'talk', off);
  server.addRoute('POST', '/voice/live/sessions/:id/close', 'talk', off);
}

// ---- the brain's Claude session, remembered per peer folder ----

export interface BrainMemory { get(cwd: string): string | undefined; remember(cwd: string, sessionId: string): void; forget(cwd: string, sessionId: string): void }

/** A session id is handed out for 12 h after it was first seen, so one Claude session never grows for days. */
export function createBrainMemory(file: string, now: () => number): BrainMemory {
  type Entry = { sessionId: string; startedAt: number };
  const read = (): Record<string, Entry> => {
    try {
      const brains = JSON.parse(fs.readFileSync(file, 'utf8'))?.brains;
      return brains && typeof brains === 'object' && !Array.isArray(brains) ? brains : {};
    } catch { return {}; }
  };
  const fresh = (e: Entry | undefined): boolean => !!e && typeof e.sessionId === 'string' && !!e.sessionId
    && typeof e.startedAt === 'number' && now() - e.startedAt < BRAIN_REUSE_MS;
  const write = (all: Record<string, Entry>): void => {
    const brains = Object.fromEntries(Object.entries(all).filter(([, e]) => fresh(e)));
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, brains }), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
    }
  };
  return {
    get(cwd) { const e = read()[cwd]; return fresh(e) ? e.sessionId : undefined; },
    remember(cwd, sessionId) {
      const all = read();
      if (all[cwd]?.sessionId === sessionId) return;
      write({ ...all, [cwd]: { sessionId, startedAt: now() } });
    },
    forget(cwd, sessionId) {
      const all = read();
      if (all[cwd]?.sessionId !== sessionId) return;
      delete all[cwd];
      write(all);
    },
  };
}

/** Records the session a brain runs on. A resumed session that never comes up is forgotten, so the next brain starts clean. */
export function withBrainMemory(brain: VoiceBrain, memory: BrainMemory, cwd: string, resumed: string | undefined): VoiceBrain {
  let up = false;
  const ready = (sessionId: string): void => { up = true; memory.remember(cwd, sessionId); };
  const failed = (): void => { if (!up && resumed) memory.forget(cwd, resumed); };
  return {
    async warm() {
      try {
        const r = await brain.warm();
        ready(r.sessionId);
        return r;
      } catch (e) { failed(); throw e; }
    },
    ask: (text, onEvent) => brain.ask(text, (e) => {
      if (e.type === 'ready') ready(e.sessionId);
      else if (e.type === 'failed') failed();
      onEvent(e);
    }),
    stop: () => brain.stop(),
    get sessionId() { return brain.sessionId; },
  };
}

// ---- long work: a normal /voice-task chat ----

export function createTaskSpawner(ctx: ApiContext): LiveVoiceDeps['spawnTask'] {
  const { deps } = ctx;
  return async ({ peerId, title, brief }) => {
    const dir = deps.store.getDirectories().find((d) => d.id === peerId);
    if (!dir) throw new Error('no such peer');
    const task = brief.trim();
    const at = new Date(deps.now ? deps.now() : Date.now()).toISOString();
    const prompt = hasVoiceTaskSkill(dir.path, deps.env)
      ? `/voice-task ${task}\n\nspokenAt: ${at}`
      : `${VOICE_TASK_INLINE}\n\nTask (spoken on the phone at ${at}): ${task}`;
    try {
      const { conversationId } = await deps.spawn({ dir, prompt, title: (title.trim() || task).slice(0, TITLE_MAX), chatKind: 'voice', contract: 'until-done' });
      ctx.noteSent(conversationId, prompt, 'voice');
      deps.log('live.spawn', { peerId, conversationId, ok: true });
      return { conversationId };
    } catch (e) {
      deps.log('live.spawn', { peerId, ok: false, error: message(e) });
      throw e;
    }
  };
}

// ---- assembly ----

export function createLiveVoice(o: { ctx: ApiContext; sendToDevice: (deviceId: string, ev: ServerEvent) => void }): {
  manager: LiveVoiceManager; onOutcome(item: FeedItem): void;
  closeDevice(deviceId: string, reason: LiveForcedEnd): void;   // fire and forget; never throws
  closeAll(reason: LiveForcedEnd): void;                        // fire and forget; never throws
  stop(): Promise<void>;
} {
  const { ctx } = o;
  const { deps } = ctx;
  const { log, voice } = deps;
  const settings = readLiveSettings(deps.env);
  const now = (): number => (deps.now ? deps.now() : Date.now());

  const build = (claude: NonNullable<typeof voice>): LiveVoiceManager => {
    createSpeechChunker();   // built per session later: a part that cannot be built must show now, not mid-call
    const memory = createBrainMemory(path.join(deps.userDataDir, 'mobile-live-brain.json'), now);
    const manager = createLiveVoiceManager({
      frontend: createOpenAiLiveFrontend({ apiKey: ctx.sttKey, baseUrl: settings.baseUrl, model: settings.model, log }),
      createBrain: ({ cwd, resumeSessionId }) => {
        const resume = resumeSessionId ?? memory.get(cwd);
        const brain = createVoiceBrain({
          claudeBin: claude.claudeBin, cwd, model: settings.brainModel, effort: settings.brainEffort, env: brainEnvironment(claude.brainEnv()),
          systemPrompt: VOICE_BRAIN_PROMPT, resumeSessionId: resume, idleExitMs: settings.brainIdleExitMs, log,
        });
        return withBrainMemory(brain, memory, cwd, resume);
      },
      createChunker: () => createSpeechChunker(),
      spawnTask: createTaskSpawner(ctx),
      send: (deviceId, sessionId, event) => o.sendToDevice(deviceId, { type: 'voice.live', sessionId, at: new Date(now()).toISOString(), event }),
      voicePeer: (peerId) => {
        const dir = deps.store.getDirectories().find((d) => (peerId ? d.id === peerId : d.displayName.toLowerCase() === 'lisa'));
        // The brain runs on this Mac: a peer on a remote host has no local folder to run in.
        return dir && !dir.remote ? { id: dir.id, path: dir.path, name: dir.displayName } : null;
      },
      userDataDir: deps.userDataDir, settings, now, log,
    });
    registerLiveRoutes(ctx.server, manager, log);
    return manager;
  };

  let manager: LiveVoiceManager | null = null;
  if (voice && settings.enabled) {
    try { manager = build(voice); } catch (e) { log('live voice off', { error: message(e) }); }
  }
  if (!manager) {
    manager = disabledManager(settings);
    registerDisabledRoutes(ctx.server, manager);
  }
  const active = manager;
  const forceClose = (deviceId: string, reason: LiveForcedEnd, run: () => Promise<number>): void => {
    const failed = (e: unknown): void => log('live.close', { deviceId, reason, ok: false, error: message(e) });
    try {
      run().then((n) => { if (n) log('live.close', { deviceId, reason, sessions: n, ok: true }); }).catch(failed);
    } catch (e) { failed(e); }
  };

  return {
    manager: active,
    onOutcome(item) {
      try { active.onOutcome(item); } catch (e) { log('live.outcome', { conversationId: item.conversationId, ok: false, error: message(e) }); }
    },
    closeDevice(deviceId, reason) { forceClose(deviceId, reason, () => active.closeDevice(deviceId, reason)); },
    closeAll(reason) { forceClose('all', reason, () => active.closeAll(reason)); },
    async stop() {
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((resolve) => { timer = setTimeout(() => { log('live.stop', { ok: false, error: 'timeout' }); resolve(); }, STOP_WAIT_MS); });
      try { await Promise.race([active.stop(), limit]); } catch (e) { log('live.stop', { ok: false, error: message(e) }); } finally { clearTimeout(timer); }
    },
  };
}
