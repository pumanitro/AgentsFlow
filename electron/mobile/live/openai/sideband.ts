// The Mac's own socket into a running GPT-Live session ("sideband"): events come
// in, spoken results and notes go out. It outlives network drops. Every attach
// replays the last 3 seconds, so events are de-duplicated by event_id.

import { randomUUID } from 'crypto';
import type { RawData, WebSocket } from 'ws';
import type { LogFn } from '../../types';
import { FrontendError, type FrontendConnection, type FrontendEvent } from '../contracts';
import { errorCode, httpError } from './rest';

export const MAX_TEXT_CHARS = 1200;     // the documented limit is 500 tokens; Polish needs about one per 2.5 characters

export const TIMING = {
  handshakeMs: 10_000,
  ackMs: 5_000,
  closeMs: 15_000,
  attachBackoffMs: [300, 600, 1200],
  // About 30 s in all. A connection that held for `stableMs` starts the count again.
  reconnectBackoffMs: [0, 300, 600, 1200, 2400, 5000, 5000, 5000, 5000, 5000],
  stableMs: 10_000,
  pingMs: 10_000,
};

const SEEN_MAX = 2000;
const FATAL_CODES = new Set(['no_credits', 'invalid_api_key', 'invalid_model']);
const AUDIO_FRAME = /"type"\s*:\s*"session\.(?:input_audio\.append|output_audio\.delta)"/;
const EDGE = 256;

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
const retryable = (e: FrontendError): boolean => e.status === 0 || e.status === 429 || e.status >= 500;

/** Reflected audio is most of the traffic. The type sits at one end of the frame, so the sound itself is never read. */
export function isReflectedAudio(frame: Buffer): boolean {
  return AUDIO_FRAME.test(frame.toString('latin1', 0, EDGE))
    || (frame.length > EDGE && AUDIO_FRAME.test(frame.toString('latin1', frame.length - EDGE)));
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const optNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

type Wire = any;   // vendor JSON, read defensively

/** One vendor event → ours; null for the kinds nobody needs (acks are handled before this). */
export function normalise(ev: Wire): FrontendEvent | null {
  switch (ev.type) {
    case 'session.started': return { type: 'started' };
    case 'session.input_transcript.delta':
    case 'session.output_transcript.delta':
      return {
        type: ev.type === 'session.input_transcript.delta' ? 'user.transcript' : 'assistant.transcript',
        delta: String(ev.delta ?? ''), startMs: num(ev.start_ms), endMs: num(ev.end_ms), eventId: String(ev.event_id ?? ''),
      };
    case 'session.delegation.created':
      if (typeof ev.delegation?.id !== 'string' || (ev.delegation.target ?? 'client') !== 'client') return null;
      return { type: 'delegation', delegationId: ev.delegation.id, offsetMs: num(ev.offset_ms), eventId: String(ev.event_id ?? '') };
    case 'session.usage.updated':
      return {
        type: 'usage', seconds: num(ev.usage?.seconds), activeSeconds: optNum(ev.usage?.active_seconds),
        pausedSeconds: optNum(ev.usage?.paused_seconds), contextRatio: optNum(ev.context_window?.usage_ratio),
      };
    case 'session.paused': return { type: 'paused' };
    case 'session.resumed': return { type: 'resumed' };
    case 'error': {
      const code = errorCode(ev.error);
      return {
        type: 'error', code, message: String(ev.error?.message ?? '').replace(/sk-[\w*-]+/g, 'sk-…'),
        clientEventId: ev.error?.client_event_id ?? ev.client_event_id ?? undefined, fatal: FATAL_CODES.has(code),
      };
    }
    default: return null;
  }
}

interface Pending { frame: string; ackType: string; sent: boolean; timer: NodeJS.Timeout; resolve(): void; reject(e: Error): void }

export async function attachSideband(o: {
  baseUrl: string; key: string; sessionId: string; onEvent: (e: FrontendEvent) => void; log: LogFn;
  WebSocketImpl: typeof WebSocket; timing?: Partial<typeof TIMING>;
}): Promise<FrontendConnection> {
  const t = { ...TIMING, ...o.timing };
  const url = `${o.baseUrl.replace(/^http/, 'ws')}/v1/live/sessions/${encodeURIComponent(o.sessionId)}/attach`;

  let ws: WebSocket | null = null;        // the open socket, null while disconnected
  let openedAt = 0;
  let heard = true;                       // anything received since the last ping
  let started = false;
  let failures = 0;
  let usageSeconds: number | null = null;
  let closing: Promise<{ usageSeconds: number | null; reason: string }> | null = null;
  let ended: { usageSeconds: number | null; reason: string } | null = null;
  let onEnded: (r: { usageSeconds: number | null; reason: string }) => void = () => {};
  const seen = new Set<string>();
  const pending = new Map<string, Pending>();

  const emit = (e: FrontendEvent): void => {
    try { o.onEvent(e); } catch (err) { o.log('live.provider.listener', { event: e.type, error: (err as Error)?.name ?? 'error' }); }
  };

  /** The one end of the connection, whatever caused it. */
  function end(reason: string): void {
    if (ended) return;
    ended = { usageSeconds, reason };
    clearInterval(pinger);
    const sock = ws;
    ws = null;
    sock?.terminate();
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new FrontendError(0, 'closed', 'GPT-Live session is over')); }
    pending.clear();
    o.log('live.provider.closed', { reason, usageSeconds });
    emit({ type: 'closed', reason, usageSeconds });
    onEnded(ended);
  }

  function receive(raw: RawData): void {
    heard = true;
    const frame = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
    if (isReflectedAudio(frame)) return;
    let ev: Wire;
    try { ev = JSON.parse(frame.toString('utf8')); } catch { o.log('live.provider.badFrame', { bytes: frame.length }); return; }
    if (!ev || typeof ev.type !== 'string') return;
    if (typeof ev.event_id === 'string') {
      if (seen.has(ev.event_id)) return;
      seen.add(ev.event_id);
      if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value as string);
    }

    const commandId = ev.error?.client_event_id ?? ev.client_event_id;
    const command = typeof commandId === 'string' ? pending.get(commandId) : undefined;
    if (command && (ev.type === command.ackType || ev.type === 'error')) {
      pending.delete(commandId);
      clearTimeout(command.timer);
      if (ev.type === 'error') command.reject(new FrontendError(0, errorCode(ev.error), `GPT-Live rejected a command: ${errorCode(ev.error)}`));
      else command.resolve();
    }

    if (typeof ev.usage?.seconds === 'number') usageSeconds = ev.usage.seconds;
    if (ev.type === 'session.closed') return end(typeof ev.reason === 'string' ? ev.reason : 'unknown');

    const out = normalise(ev);
    if (!out) return;
    if (out.type === 'started') {
      if (started) return;
      started = true;
    } else if (!started && out.type !== 'error') {
      started = true;                     // attached more than 3 s after the start: session.started was not replayed
      emit({ type: 'started' });
    }
    if (out.type === 'error') o.log('live.provider.error', { code: out.code, fatal: out.fatal });
    emit(out);
  }

  const closeFrame = (): string => JSON.stringify({ type: 'session.close', event_id: `evt_${randomUUID()}` });

  function connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      let opened = false;
      const sock = new o.WebSocketImpl(url, { headers: { Authorization: `Bearer ${o.key}` }, handshakeTimeout: t.handshakeMs });
      sock.on('open', () => {
        opened = true;
        if (ended) { sock.terminate(); return resolve(); }
        ws = sock;
        openedAt = Date.now();
        heard = true;
        // What was asked for while disconnected goes out now. A command already sent is not repeated
        // (it could be spoken twice): its ack is in the replay, or it times out. Closing twice is harmless.
        if (closing) sock.send(closeFrame());
        else for (const p of pending.values()) if (!p.sent) { p.sent = true; sock.send(p.frame); }
        resolve();
      });
      sock.on('message', (raw) => { if (ws === sock) receive(raw); });
      sock.on('pong', () => { heard = true; });
      sock.on('unexpected-response', (_req, res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d: string) => { if (body.length < 10_000) body += d; });
        res.on('close', () => { reject(httpError(res.statusCode ?? 0, body)); sock.terminate(); });   // also when the body is cut short
      });
      const lost = (): void => {
        if (!opened) return reject(new FrontendError(0, 'network', 'GPT-Live socket not reached'));
        if (ws !== sock) return;
        ws = null;
        if (!ended) void reconnect();
      };
      sock.on('error', lost);
      sock.on('close', lost);
    });
  }

  async function reconnect(): Promise<void> {
    if (Date.now() - openedAt >= t.stableMs) failures = 0;
    const t0 = Date.now();
    while (failures < t.reconnectBackoffMs.length) {
      await sleep(t.reconnectBackoffMs[failures++]);
      if (ended) return;
      try {
        await connect();
        o.log('live.provider.reconnect', { ok: true, attempts: failures, ms: Date.now() - t0 });
        return;
      } catch (e) {
        const err = e as FrontendError;
        o.log('live.provider.reconnect', { ok: false, status: err.status, code: err.code });
        if (!retryable(err)) break;       // for example 404: the session no longer exists
      }
    }
    end('connection_lost');
  }

  // A Mac that slept or changed network keeps a dead socket that looks open.
  const pinger = setInterval(() => {
    if (!ws) return;
    if (!heard) return ws.terminate();    // 'close' follows and starts the reconnect
    heard = false;
    ws.ping();
  }, t.pingMs);
  pinger.unref();

  const t0 = Date.now();
  for (let attempt = 0; ; attempt++) {
    try { await connect(); break; } catch (e) {
      const err = e as FrontendError;
      if (retryable(err) && attempt < t.attachBackoffMs.length) { await sleep(t.attachBackoffMs[attempt]); continue; }
      clearInterval(pinger);
      o.log('live.provider.attach', { ok: false, status: err.status, code: err.code, attempts: attempt + 1 });
      throw err;
    }
  }
  o.log('live.provider.attach', { ok: true, ms: Date.now() - t0 });

  function command(type: string, ackType: string, fields: Record<string, unknown> = {}): Promise<void> {
    if (ended || closing) return Promise.reject(new FrontendError(0, 'closed', 'GPT-Live session is over'));
    const id = `evt_${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const p: Pending = {
        frame: JSON.stringify({ type, event_id: id, ...fields }), ackType, sent: false, resolve, reject,
        timer: setTimeout(() => { pending.delete(id); reject(new FrontendError(0, 'timeout', 'GPT-Live did not confirm the command')); }, t.ackMs),
      };
      pending.set(id, p);
      if (ws) { p.sent = true; ws.send(p.frame); }
    });
  }

  function append(kind: 'commentary' | 'thinking' | 'instructions', text: string, delegationId: string | null): Promise<void> {
    if (!text.trim()) return Promise.reject(new FrontendError(0, 'empty', 'nothing to send'));
    if (text.length > MAX_TEXT_CHARS) return Promise.reject(new FrontendError(0, 'too_long', `text over ${MAX_TEXT_CHARS} characters`));
    return command(`session.${kind}.append`, `session.${kind}.appended`, { delegation_id: delegationId, content: text });
  }

  return {
    say: (text, delegationId) => append('commentary', text, delegationId),
    note: (text, delegationId) => append('thinking', text, delegationId),
    instruct: (text) => append('instructions', text, null),
    setMicMuted: (muted) => (muted
      ? command('session.input_audio.mute', 'session.input_audio.muted')
      : command('session.input_audio.unmute', 'session.input_audio.unmuted')),
    close() {
      if (ended) return Promise.resolve(ended);
      closing ??= new Promise((resolve) => {
        const timer = setTimeout(() => end('close_timeout'), t.closeMs);
        onEnded = (r) => { clearTimeout(timer); resolve(r); };
        ws?.send(closeFrame());           // while disconnected, connect() sends it
      });
      return closing;
    },
    get attached() { return ws !== null; },
  };
}
