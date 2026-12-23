// Opening a GPT-Live session: one POST that trades the phone's WebRTC offer for
// an answer. Never retried, because a second POST could open a second billed session.

import type { LogFn } from '../../types';
import { FrontendError, type VoiceFrontendSessionConfig } from '../contracts';

const CREATE_TIMEOUT_MS = 20_000;
// Documented limits for startup history: 128 messages and 8,192 tokens in all.
const HISTORY_MAX_MESSAGES = 100;
const HISTORY_MAX_CHARS = 16_000;

const NO_CREDIT_CODES = new Set(['insufficient_quota', 'credit_balance_exhausted']);

/** The vendor's `error` object → our code. Missing credit is recognised by `code` alone: its type and status vary. */
export function errorCode(error: unknown): string {
  const e = (error ?? {}) as { code?: unknown; type?: unknown };
  const code = [e.code, e.type].find((v): v is string => typeof v === 'string' && /^[\w.-]{1,64}$/.test(v)) ?? 'unknown';
  return NO_CREDIT_CODES.has(code) ? 'no_credits' : code;
}

/** Carries status and code only: the vendor's own text can quote the request or part of the key. */
export function httpError(status: number, body: string): FrontendError {
  let error: unknown;
  try { error = JSON.parse(body)?.error; } catch { /* not JSON */ }
  const code = errorCode(error);
  return new FrontendError(status, code, `GPT-Live refused: HTTP ${status} ${code}`);
}

type Message = { type: 'message'; role: 'developer' | 'user' | 'assistant'; content: { type: 'input_text' | 'output_text'; text: string }[] };

function startupInput(cfg: VoiceFrontendSessionConfig): Message[] {
  const history: Message[] = [];
  let chars = 0;
  for (const h of (cfg.history ?? []).slice(-HISTORY_MAX_MESSAGES).reverse()) {   // newest first, so the oldest is what gets cut
    chars += h.text.length;
    if (chars > HISTORY_MAX_CHARS) break;
    history.unshift({ type: 'message', role: h.role, content: [{ type: h.role === 'user' ? 'input_text' : 'output_text', text: h.text }] });
  }
  if (cfg.greeting) history.push({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: cfg.greeting }] });
  return history;
}

export function createBody(model: string, offerSdp: string, cfg: VoiceFrontendSessionConfig): Record<string, unknown> {
  const input = startupInput(cfg);
  return {
    session: {
      model,
      instructions: cfg.instructions,
      audio: { output: { voice: cfg.voice } },   // no `format`: WebRTC negotiates it
      speech_eagerness: cfg.speechEagerness,
      delegation: { type: 'client', acknowledgement_delay_ms: cfg.acknowledgementDelayMs },
      ...(input.length ? { input } : {}),
      store: false,
      ...(cfg.standby ? { wake_policy: { type: 'speech', vad_threshold: cfg.standby.vadThreshold }, idle_timeout_s: cfg.standby.idleTimeoutS } : {}),
    },
    transport: { type: 'webrtc', sdp: offerSdp },
  };
}

export async function createSession(o: {
  baseUrl: string; key: string; model: string; offerSdp: string; cfg: VoiceFrontendSessionConfig; fetchImpl: typeof fetch; log: LogFn;
}): Promise<{ providerSessionId: string; answerSdp: string }> {
  const t0 = Date.now();
  try {
    let status: number;
    let text: string;
    try {
      const res = await o.fetchImpl(`${o.baseUrl}/v1/live/sessions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${o.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(createBody(o.model, o.offerSdp, o.cfg)),
        redirect: 'error',   // following one would send the POST twice
        signal: AbortSignal.timeout(CREATE_TIMEOUT_MS),
      });
      status = res.status;
      text = await res.text();
    } catch (e) {
      const code = (e as Error)?.name === 'TimeoutError' ? 'timeout' : 'network';
      throw new FrontendError(0, code, `GPT-Live not reached: ${code}`);
    }
    if (status < 200 || status > 299) throw httpError(status, text);
    let body: { session?: { id?: unknown }; transport?: { sdp?: unknown } } | null = null;
    try { body = JSON.parse(text); } catch { /* handled below */ }
    const id = body?.session?.id;
    const sdp = body?.transport?.sdp;
    if (typeof id !== 'string' || !id || typeof sdp !== 'string' || !sdp) throw new FrontendError(status, 'bad_response', 'GPT-Live answered without a session id or SDP');
    o.log('live.provider.create', { ok: true, status, ms: Date.now() - t0 });
    return { providerSessionId: id, answerSdp: sdp };
  } catch (e) {
    const { status, code } = e as FrontendError;
    o.log('live.provider.create', { ok: false, status, code, ms: Date.now() - t0 });
    throw e;
  }
}
