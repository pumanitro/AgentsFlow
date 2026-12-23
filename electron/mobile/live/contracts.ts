// Internal seams of the live voice conversation (contract C4). Each part under
// live/ has one owner and builds against these types only.

import type { FeedItem, LiveSessionCreateRequest, LiveSessionCreateResponse, LiveSessionStatus, LiveVoiceConfig, LiveVoiceEvent } from '../../../shared/mobile';
import type { LogFn } from '../types';

export class FrontendError extends Error { constructor(public status: number, public code: string, message: string) { super(message); this.name = 'FrontendError'; } }
export interface VoiceFrontendSessionConfig {
  instructions: string; voice: string; speechEagerness: 'low' | 'medium' | 'high';
  greeting?: string; history?: { role: 'user' | 'assistant'; text: string }[];
  acknowledgementDelayMs: number; standby: { idleTimeoutS: number; vadThreshold: number } | null;
}
export type FrontendEvent =
  | { type: 'started' }
  | { type: 'user.transcript'; delta: string; startMs: number; endMs: number; eventId: string }
  | { type: 'assistant.transcript'; delta: string; startMs: number; endMs: number; eventId: string }
  | { type: 'delegation'; delegationId: string; offsetMs: number; eventId: string }
  | { type: 'usage'; seconds: number; activeSeconds?: number; pausedSeconds?: number; contextRatio?: number }
  | { type: 'paused' } | { type: 'resumed' }
  | { type: 'error'; code: string; message: string; clientEventId?: string; fatal: boolean }
  | { type: 'closed'; reason: string; usageSeconds: number | null };
export interface FrontendConnection {
  say(text: string, delegationId: string | null): Promise<void>;     // spoken result; resolves on its ack, rejects on error or 5 s
  note(text: string, delegationId: string | null): Promise<void>;    // quiet context or progress
  instruct(text: string): Promise<void>;                             // trusted instruction, may interrupt speech
  setMicMuted(muted: boolean): Promise<void>;
  close(): Promise<{ usageSeconds: number | null; reason: string }>; // session.close, waits <= 15 s for session.closed
  readonly attached: boolean;
}
export interface VoiceFrontend {
  readonly id: 'openai-gpt-live'; readonly model: string;
  available(): { ok: true } | { ok: false; reason: 'no_key' };
  create(offerSdp: string, cfg: VoiceFrontendSessionConfig): Promise<{ providerSessionId: string; answerSdp: string }>;   // throws FrontendError
  attach(providerSessionId: string, onEvent: (e: FrontendEvent) => void): Promise<FrontendConnection>;                   // reconnects itself, dedupes by eventId
}

export type BrainEvent =
  | { type: 'ready'; sessionId: string; model: string; bootMs: number }
  | { type: 'text'; delta: string }
  | { type: 'tool'; name: string; summary: string }                  // e.g. "Bash: git status", <= 120 chars
  | { type: 'done'; text: string; durationMs: number; firstTextMs: number | null; isError: boolean }
  | { type: 'failed'; error: string };
export interface BrainTurn { readonly id: string; cancel(): void; readonly done: Promise<{ text: string; isError: boolean }> }
export interface VoiceBrain {
  warm(): Promise<{ sessionId: string; bootMs: number }>;            // idempotent; resolves at the first system:init
  ask(text: string, onEvent: (e: BrainEvent) => void): BrainTurn;    // one user turn; a turn started while another runs waits for it
  stop(): Promise<void>;
  readonly sessionId: string | null;
}
export interface VoiceBrainOptions {
  claudeBin: string; cwd: string; model: string; effort: string | null; env: NodeJS.ProcessEnv; systemPrompt: string;
  resumeSessionId?: string; idleExitMs: number; log: LogFn; spawn?: typeof import('child_process').spawn;
}
export interface SpeechChunker { push(delta: string): string[]; flush(): string[]; readonly tasks: { title: string; brief: string }[] }

export interface LiveVoiceSettings {
  enabled: boolean; baseUrl: string; model: string; voice: string; brainModel: string; brainEffort: string | null;
  silenceCloseSec: number; maxSessionSec: number; dailyBudgetUsd: number; standby: boolean; settleMs: number;
  brainIdleExitMs: number; usdPerActiveMin: number; usdPerStandbyMin: number; logText: boolean;
}
export interface LiveVoiceDeps {
  frontend: VoiceFrontend;
  createBrain(o: { cwd: string; resumeSessionId?: string }): VoiceBrain;
  createChunker(): SpeechChunker;
  spawnTask(req: { peerId: string; title: string; brief: string }): Promise<{ conversationId: string }>;
  send(deviceId: string, sessionId: string, ev: LiveVoiceEvent): void;
  voicePeer(peerId?: string): { id: string; path: string; name: string } | null;
  userDataDir: string; settings: LiveVoiceSettings; now(): number; log: LogFn;
}
/** Why the Mac ended a session the phone did not ask to end. */
export type LiveForcedEnd = 'revoked' | 'paused' | 'scope';

export interface LiveVoiceManager {
  config(): LiveVoiceConfig;
  create(deviceId: string, req: LiveSessionCreateRequest): Promise<LiveSessionCreateResponse>;
  close(deviceId: string, sessionId: string, reason: string): Promise<{ ok: true; usageSec: number | null; costUsd: number | null }>;
  typed(deviceId: string, sessionId: string, text: string): Promise<{ ok: true }>;
  status(deviceId: string, sessionId: string): LiveSessionStatus | null;
  /** End every session of one device now. Never rejects. Everything on the Mac side is cut before the first await;
   *  resolves with the number of sessions ended once each provider close has settled or 3 s passed. */
  closeDevice(deviceId: string, reason: LiveForcedEnd): Promise<number>;
  /** End every session now. Same guarantees. The manager stays usable afterwards, unlike stop(). */
  closeAll(reason: LiveForcedEnd): Promise<number>;
  onOutcome(item: FeedItem): void;
  stop(): Promise<void>;
}
