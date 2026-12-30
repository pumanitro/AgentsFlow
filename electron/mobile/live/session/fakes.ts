// Hand-written stand-ins for the live session tests: voice service, brain, chunker, clock. Used by tests only.

import { mock } from 'node:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { LiveVoiceEvent } from '../../../../shared/mobile';
import type { BrainEvent, BrainTurn, FrontendConnection, FrontendEvent, LiveVoiceDeps, LiveVoiceSettings, SpeechChunker, VoiceBrain, VoiceFrontendSessionConfig } from '../contracts';
import { createLiveVoiceManager } from './index';

export const START = new Date(2026, 11, 22, 12, 0, 0).getTime();

/** Lets every promise that can move, move. Timers stay put. */
export const settle = async (): Promise<void> => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
export async function advance(ms: number, step = 50): Promise<void> {
  await settle();
  for (let left = ms; left > 0; left -= step) { mock.timers.tick(Math.min(step, left)); await settle(); }
}
export function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

/** One paid session at the fake voice service. */
export class FakeCall {
  commands: string[] = [];             // 'say:<id>:<text>' | 'note:<id>:<text>' | 'instruct:<text>' | 'close', in order
  attached = true;
  attaches: number[] = [];
  closeResult: { usageSeconds: number | null; reason: string } = { usageSeconds: 60, reason: 'close_requested' };
  closeGate: Promise<unknown> | null = null;
  appendError: Error | null = null;
  emit: (e: FrontendEvent) => void = () => { throw new Error('not attached'); };
  private n = 0;
  constructor(readonly id: string) {}

  user(delta: string, startMs = 0): void { this.emit({ type: 'user.transcript', delta, startMs, endMs: startMs + 100, eventId: `e${++this.n}` }); }
  lisa(delta: string, startMs = 0): void { this.emit({ type: 'assistant.transcript', delta, startMs, endMs: startMs + 100, eventId: `e${++this.n}` }); }
  delegate(delegationId: string): void { this.emit({ type: 'delegation', delegationId, offsetMs: 0, eventId: `e${++this.n}` }); }
  said(): string[] { return this.commands.filter((c) => c.startsWith('say:')); }
  notes(): string[] { return this.commands.filter((c) => c.startsWith('note:')); }
  closes(): number { return this.commands.filter((c) => c === 'close').length; }

  connection(): FrontendConnection {
    const call = this;
    const append = (kind: string) => async (text: string, id: string | null): Promise<void> => {
      call.commands.push(`${kind}:${id}:${text}`);
      if (call.appendError) throw call.appendError;
    };
    return {
      say: append('say'), note: append('note'), instruct: async (text) => { call.commands.push(`instruct:${text}`); }, setMicMuted: async () => {},
      async close() {
        call.commands.push('close');
        if (call.closeGate) await call.closeGate;
        call.emit({ type: 'closed', reason: call.closeResult.reason, usageSeconds: call.closeResult.usageSeconds });
        return call.closeResult;
      },
      get attached() { return call.attached; },
    };
  }
}

export class FakeTurn implements BrainTurn {
  readonly id = 'turn';
  cancelled = 0;
  private readonly d = deferred<{ text: string; isError: boolean }>();
  readonly done = this.d.promise;
  constructor(readonly text: string, readonly emit: (e: BrainEvent) => void, readonly stubborn: boolean) {}
  cancel(): void { this.cancelled++; if (!this.stubborn) this.d.resolve({ text: '', isError: false }); }
  say(delta: string): void { this.emit({ type: 'text', delta }); }
  tool(summary: string): void { this.emit({ type: 'tool', name: 'Bash', summary }); }
  finish(text = ''): void { this.emit({ type: 'done', text, durationMs: 1, firstTextMs: 1, isError: false }); this.d.resolve({ text, isError: false }); }
  fail(error: string): void { this.emit({ type: 'failed', error }); this.d.resolve({ text: '', isError: true }); }
  settleSilently(text: string, isError: boolean): void { this.d.resolve({ text, isError }); }
}

export class FakeBrain implements VoiceBrain {
  turns: FakeTurn[] = [];
  warmed = 0;
  stops = 0;
  sessionId: string | null = null;
  stubborn = false;                    // cancel() is never answered
  warmError: Error | null = null;
  constructor(readonly opts: { cwd: string; resumeSessionId?: string }) {}
  async warm(): Promise<{ sessionId: string; bootMs: number }> {
    this.warmed++;
    if (this.warmError) throw this.warmError;
    this.sessionId = 'claude-1';
    return { sessionId: 'claude-1', bootMs: 1 };
  }
  ask(text: string, onEvent: (e: BrainEvent) => void): FakeTurn { const t = new FakeTurn(text, onEvent, this.stubborn); this.turns.push(t); return t; }
  async stop(): Promise<void> { this.stops++; }
}

/** Speaks each delta that ends with a full stop; keeps the rest for flush. `<task:title:brief>` is a hand-over. */
export function fakeChunker(): SpeechChunker {
  const tasks: { title: string; brief: string }[] = [];
  let rest = '';
  return {
    tasks,
    push(delta) {
      rest += delta.replace(/<task:([^:]*):([^>]*)>/g, (_m, title: string, brief: string) => { tasks.push({ title, brief }); return ''; });
      if (!rest.endsWith('.')) return [];
      const out = [rest.trim()];
      rest = '';
      return out;
    },
    flush() { const out = rest.trim() ? [rest.trim()] : []; rest = ''; return out; },
  };
}

const SETTINGS: LiveVoiceSettings = {
  enabled: true, baseUrl: 'http://127.0.0.1:1', model: 'gpt-live-1.2', voice: 'marin', brainModel: 'sonnet', brainEffort: null,
  silenceCloseSec: 120, maxSessionSec: 1800, dailyBudgetUsd: 5, standby: false, settleMs: 300,
  brainIdleExitMs: 600_000, usdPerActiveMin: 0.05, usdPerStandbyMin: 0.02, logText: false,
};

export interface Sent { deviceId: string; sessionId: string; ev: LiveVoiceEvent }

/** A manager on fakes. Call inside a test: it switches that test to the fake clock. */
export function rig(over: Partial<LiveVoiceSettings> = {}, userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-session-'))) {
  mock.timers.reset();
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  const calls: FakeCall[] = [];
  const brains: FakeBrain[] = [];
  const sent: Sent[] = [];
  const spawned: { peerId: string; title: string; brief: string }[] = [];
  const logs: { msg: string; data?: Record<string, unknown> }[] = [];
  const configs: VoiceFrontendSessionConfig[] = [];
  const asked: { reconnect: boolean; history: unknown }[] = [];   // what each session was opened with
  const knobs = {
    hasKey: true,
    createGate: null as Promise<unknown> | null,
    createError: null as unknown,
    onAttach: null as ((call: FakeCall) => Promise<unknown> | void) | null,
    onBrain: null as ((b: FakeBrain) => void) | null,
    spawn: async (): Promise<{ conversationId: string }> => ({ conversationId: `conv-${spawned.length}` }),
    chunker: fakeChunker,
  };
  const deps: LiveVoiceDeps = {
    frontend: {
      id: 'openai-gpt-live', model: 'gpt-live-1.2',
      available: () => (knobs.hasKey ? { ok: true } : { ok: false, reason: 'no_key' }),
      async create(_sdp, cfg) {
        configs.push(cfg);
        if (knobs.createGate) await knobs.createGate;
        if (knobs.createError) throw knobs.createError;
        const call = new FakeCall(`live_${calls.length + 1}`);
        calls.push(call);
        return { providerSessionId: call.id, answerSdp: `answer-${call.id}` };
      },
      async attach(id, onEvent) {
        const call = calls.find((c) => c.id === id)!;
        call.attaches.push(Date.now());
        await knobs.onAttach?.(call);
        call.emit = onEvent;
        return call.connection();
      },
    },
    createBrain: (o) => { const b = new FakeBrain(o); knobs.onBrain?.(b); brains.push(b); return b; },
    createChunker: () => knobs.chunker(),
    async spawnTask(req) { spawned.push(req); return knobs.spawn(); },
    send: (deviceId, sessionId, ev) => { sent.push({ deviceId, sessionId, ev }); },
    voicePeer: (id) => (id === undefined || id === 'lisa' ? { id: 'lisa', path: '/peers/lisa', name: 'LISA' } : null),
    userDataDir, settings: { ...SETTINGS, ...over }, now: () => Date.now(), log: (msg, data) => { logs.push({ msg, data }); },
  };
  const manager = createLiveVoiceManager(deps, {
    buildSessionConfig: (o) => (asked.push({ reconnect: !!o.reconnect, history: o.history }), { instructions: `lang:${o.language}`, voice: o.voice, speechEagerness: 'medium', acknowledgementDelayMs: 0, standby: null }),
  });
  const request = { sdp: 'v=0 offer', clientId: 'c1', source: 'test' };
  return {
    asked, manager, calls, brains, sent, spawned, logs, configs, knobs, deps, userDataDir, request,
    /** A connected session: its id, the voice service's side and the brain. */
    async start(deviceId = 'phone') {
      const res = await manager.create(deviceId, request);
      await settle();
      return { id: res.id, res, call: calls[calls.length - 1], brain: brains[brains.length - 1] };
    },
    events: (sessionId: string): LiveVoiceEvent[] => sent.filter((s) => s.sessionId === sessionId).map((s) => s.ev),
    of<K extends LiveVoiceEvent['kind']>(sessionId: string, kind: K): Extract<LiveVoiceEvent, { kind: K }>[] {
      return this.events(sessionId).filter((e): e is Extract<LiveVoiceEvent, { kind: K }> => e.kind === kind);
    },
    usageFile: (): { date: string; usd: number } => JSON.parse(fs.readFileSync(path.join(userDataDir, 'mobile-live-usage.json'), 'utf8')),
    turnLog: (): Record<string, unknown>[] => fs.readFileSync(path.join(userDataDir, 'mobile-live-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
  };
}
