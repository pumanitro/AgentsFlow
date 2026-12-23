// A local stand-in for GPT-Live, for tests and end-to-end runs. It speaks the
// documented protocol (create + /attach), says nothing by itself, and is steered
// through /__fake/* routes. Anything the documentation does not list is refused,
// so drift in the adapter shows up here instead of on a paid session.
//
//   node fake-server.js --port 47890 [--answerer http://127.0.0.1:47891/answer]
//
// An answerer receives POST {"type":"offer","sdp":"…"} and returns {"sdp":"…"}.

import { randomUUID } from 'crypto';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { WebSocketServer, type WebSocket } from 'ws';

const REPLAY_MS = 3000;
const USAGE_EVERY_MS = 5000;
const CONTENT_MAX_CHARS = 2000;           // roughly 500 tokens
const BODY_MAX = 1_000_000;

type Json = Record<string, any>;
interface Failures { create?: { status: number; code: string; type?: string } | null; attach503?: number; ackOff?: boolean }
interface Session {
  id: string; startedAt: number; config: Json; sockets: Set<WebSocket>; attaches: number; closeReason: string | null;
  delegations: Set<string>; recent: { at: number; frame: string }[]; usage: NodeJS.Timeout;
}
export interface FakeLive { port: number; baseUrl: string; close(): Promise<void> }

const DEFAULT_ANSWER = 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=fake-live\r\nt=0 0\r\n';

const SESSION_FIELDS = new Set(['model', 'instructions', 'audio', 'speech_eagerness', 'delegation', 'input', 'store', 'wake_policy', 'idle_timeout_s']);

class Refused extends Error { constructor(public status: number, public code: string, message: string, public param?: string, public type = 'invalid_request_error') { super(message); } }

function checkCreate(body: Json): void {
  const s = body.session;
  if (!s || typeof s !== 'object') throw new Refused(400, 'missing_required_parameter', 'session is required', 'session');
  if (!s.model) throw new Refused(400, 'missing_required_parameter', 'session.model is required', 'session.model');
  for (const k of Object.keys(s)) if (!SESSION_FIELDS.has(k)) throw new Refused(400, 'unknown_parameter', `Unknown parameter: 'session.${k}'.`, `session.${k}`);
  if (s.audio?.format) throw new Refused(400, 'invalid_value', 'WebRTC negotiates the audio format', 'session.audio.format');
  if (s.delegation?.type !== 'client') throw new Refused(400, 'invalid_value', 'the stand-in supports client delegation only', 'session.delegation.type');
  for (const m of s.input ?? []) {
    const part = m.role === 'assistant' ? /^(input|output)_text$/ : /^input_text$/;
    if (!['developer', 'user', 'assistant'].includes(m.role) || m.content?.length !== 1 || !part.test(m.content[0].type)) throw new Refused(400, 'invalid_value', 'bad startup message', 'session.input');
  }
  if (s.idle_timeout_s !== undefined && !(s.idle_timeout_s >= 5 && s.idle_timeout_s <= 60)) throw new Refused(400, 'invalid_value', '5 to 60', 'session.idle_timeout_s');
  if (body.transport?.type !== 'webrtc' || !body.transport.sdp) throw new Refused(400, 'invalid_value', 'a WebRTC offer is required', 'transport');
}

export async function startFakeLive(o: { port: number; answerSdp?: (offer: string) => Promise<string> }): Promise<FakeLive> {
  const sessions = new Map<string, Session>();
  const creates: Json[] = [];
  const commands: Json[] = [];
  let failures: Failures = {};

  const clock = (s: Session): number => Date.now() - s.startedAt;
  const usage = (s: Session): Json => ({ seconds: Math.round(clock(s) / 1000) });
  const isAudio = (type: unknown): boolean => type === 'session.output_audio.delta' || type === 'session.input_audio.append';

  /** Sends to every attached socket and keeps it for the 3 s replay. */
  function emit(s: Session, event: Json): Json {
    const ev = isAudio(event.type) || event.event_id ? event : { ...event, event_id: `evt_${randomUUID()}` };
    if (ev.type === 'session.delegation.created' && ev.delegation?.id) s.delegations.add(ev.delegation.id);
    const frame = JSON.stringify(ev);
    s.recent = s.recent.filter((r) => Date.now() - r.at < REPLAY_MS);
    s.recent.push({ at: Date.now(), frame });
    for (const ws of s.sockets) ws.send(frame);
    return ev;
  }

  function transcript(s: Session, who: 'input' | 'output', text: string): void {
    const start = clock(s);
    emit(s, { type: `session.${who}_transcript.delta`, delta: text, start_ms: start, end_ms: start + text.length * 60 });
  }

  function endSession(s: Session, reason: string, clientEventId?: string): void {
    if (s.closeReason) return;
    s.closeReason = reason;
    clearInterval(s.usage);
    emit(s, { type: 'session.closed', reason, usage: usage(s), session: { id: s.id, ...s.config }, ...(clientEventId ? { client_event_id: clientEventId } : {}) });
    for (const ws of s.sockets) ws.close(1000);
  }

  function onCommand(s: Session, cmd: Json): void {
    commands.push({ at: new Date().toISOString(), sessionId: s.id, command: cmd });
    if (failures.ackOff && cmd.type !== 'session.close') return;
    const reject = (code: string, message: string): void => { emit(s, { type: 'error', error: { type: 'invalid_request_error', code, message, client_event_id: cmd.event_id } }); };
    const ack = (type: string, extra: Json = {}): void => { emit(s, { type, client_event_id: cmd.event_id, ...extra }); };
    switch (cmd.type) {
      case 'session.commentary.append':
      case 'session.thinking.append':
      case 'session.instructions.append': {
        if (cmd.delegation_id === undefined) return reject('missing_required_parameter', 'delegation_id is required');
        if (cmd.delegation_id !== null && !s.delegations.has(cmd.delegation_id)) return reject('invalid_value', 'unknown delegation_id');
        if (typeof cmd.content !== 'string' || !cmd.content || cmd.content.length > CONTENT_MAX_CHARS) return reject('invalid_value', 'content is empty or over 500 tokens');
        const at = clock(s);
        ack(`${cmd.type}ed`, { start_ms: at, end_ms: at });
        if (cmd.type === 'session.commentary.append') transcript(s, 'output', cmd.content);
        return;
      }
      case 'session.input_audio.mute': return ack('session.input_audio.muted');
      case 'session.input_audio.unmute': return ack('session.input_audio.unmuted');
      case 'session.close': return endSession(s, 'close_requested', cmd.event_id);
      default: return reject('unknown_event_type', 'not supported by the stand-in');
    }
  }

  async function create(body: Json): Promise<Json> {
    const entry: Json = { at: new Date().toISOString(), sessionId: null, status: 201, body };
    creates.push(entry);
    try {
      if (failures.create) throw new Refused(failures.create.status, failures.create.code, 'forced by /__fake/fail', undefined, failures.create.type);
      checkCreate(body);
      let sdp: string;
      try { sdp = o.answerSdp ? await o.answerSdp(body.transport.sdp) : DEFAULT_ANSWER; } catch (e) { throw new Refused(502, 'answerer_failed', (e as Error).message, undefined, 'server_error'); }
      const s: Session = {
        id: `live_${randomUUID().replace(/-/g, '')}`, startedAt: Date.now(), config: body.session, sockets: new Set(), attaches: 0, closeReason: null,
        delegations: new Set(), recent: [], usage: setInterval(() => { emit(s, { type: 'session.usage.updated', usage: usage(s) }); }, USAGE_EVERY_MS),
      };
      s.usage.unref();
      sessions.set(s.id, s);
      entry.sessionId = s.id;
      emit(s, { type: 'session.started', session: { id: s.id, status: 'active', expires_at: Math.floor(Date.now() / 1000) + 3600, ...s.config } });
      return { session: { id: s.id }, transport: { type: 'webrtc', sdp } };
    } catch (e) { entry.status = (e as Refused).status ?? 500; throw e; }
  }

  /** `?session=<id>`, otherwise the newest open session. */
  function target(url: URL): Session {
    const id = url.searchParams.get('session');
    const s = id ? sessions.get(id) : [...sessions.values()].filter((x) => !x.closeReason).pop();
    if (!s || s.closeReason) throw new Refused(404, 'no_open_session', 'no open session');
    return s;
  }

  function control(method: string, url: URL, body: Json): Json {
    switch (`${method} ${url.pathname}`) {
      case 'GET /__fake/log':
        return {
          creates, commands,
          sessions: [...sessions.values()].map((s) => ({ id: s.id, open: !s.closeReason, closeReason: s.closeReason, attached: s.sockets.size, attaches: s.attaches, usageSec: usage(s).seconds })),
        };
      case 'POST /__fake/emit': {
        if (typeof body.type !== 'string') throw new Refused(400, 'invalid_value', 'the body is one raw server event with a type');
        const s = target(url);
        return { ok: true, sessionId: s.id, event: emit(s, body) };
      }
      case 'POST /__fake/say': {
        if (typeof body.userText !== 'string' || !body.userText) throw new Refused(400, 'invalid_value', 'userText is required');
        const s = target(url);
        for (const word of body.userText.match(/\s*\S+/g) ?? []) transcript(s, 'input', word);
        if (body.delegate === false) return { ok: true, sessionId: s.id, delegationId: null };
        const id = `del_${randomUUID().slice(0, 8)}`;
        emit(s, { type: 'session.delegation.created', offset_ms: clock(s), delegation: { id, type: 'delegation', target: 'client' } });
        return { ok: true, sessionId: s.id, delegationId: id };
      }
      case 'POST /__fake/close': {
        const s = target(url);
        endSession(s, body.reason ?? 'remote_hangup');
        return { ok: true, sessionId: s.id };
      }
      case 'POST /__fake/drop': {
        const s = target(url);
        for (const ws of s.sockets) ws.terminate();
        return { ok: true, sessionId: s.id };
      }
      case 'POST /__fake/fail': failures = body; return { ok: true, failures };
      default: throw new Refused(404, 'not_found', 'no such route');
    }
  }

  async function readJson(req: http.IncomingMessage): Promise<Json> {
    const parts: Buffer[] = [];
    let size = 0;
    for await (const c of req) { size += c.length; if (size > BODY_MAX) throw new Refused(413, 'too_large', 'body too large'); parts.push(c as Buffer); }
    if (!size) return {};
    try {
      const v = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (v && typeof v === 'object') return v;
    } catch { /* below */ }
    throw new Refused(400, 'invalid_json', 'the body is not a JSON object');
  }

  const authorised = (req: http.IncomingMessage): boolean => /^Bearer \S+$/.test(req.headers.authorization ?? '');
  const errorBody = (e: Refused): string => JSON.stringify({ error: { type: e.type, code: e.code, message: e.message, param: e.param ?? null } });

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://fake');
      const reply = (status: number, text: string): void => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(text); };
      try {
        const body = await readJson(req);
        if (url.pathname.startsWith('/__fake/')) return reply(200, JSON.stringify(control(req.method ?? '', url, body)));
        if (!authorised(req)) throw new Refused(401, 'invalid_api_key', 'no key');
        if (req.method === 'POST' && url.pathname === '/v1/live/sessions') return reply(201, JSON.stringify(await create(body)));
        throw new Refused(404, 'not_found', 'no such route');
      } catch (e) {
        const r = e instanceof Refused ? e : new Refused(500, 'fake_server_error', (e as Error).message, undefined, 'server_error');
        reply(r.status, errorBody(r));
      }
    })();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const refuse = (e: Refused): void => {
      const body = errorBody(e);
      socket.end(`HTTP/1.1 ${e.status} ${http.STATUS_CODES[e.status]}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    };
    socket.on('error', () => {});
    const id = /^\/v1\/live\/sessions\/([^/?]+)\/attach$/.exec(req.url ?? '')?.[1];
    if (!authorised(req)) return refuse(new Refused(401, 'invalid_api_key', 'no key'));
    if (failures.attach503) { failures.attach503 -= 1; return refuse(new Refused(503, 'service_unavailable', 'forced by /__fake/fail', undefined, 'server_error')); }
    const s = id ? sessions.get(decodeURIComponent(id)) : undefined;
    if (!s || s.closeReason) return refuse(new Refused(404, 'session_not_found', 'no such session'));
    wss.handleUpgrade(req, socket, head, (ws) => {
      s.attaches += 1;
      for (const r of s.recent) if (Date.now() - r.at < REPLAY_MS) ws.send(r.frame);
      s.sockets.add(ws);
      ws.on('close', () => s.sockets.delete(ws));
      ws.on('error', () => {});
      ws.on('message', (raw) => {
        let cmd: Json;
        try { cmd = JSON.parse(raw.toString()); } catch { emit(s, { type: 'error', error: { type: 'invalid_request_error', code: 'invalid_json', message: 'not JSON' } }); return; }
        onCommand(s, cmd);
      });
    });
  });

  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(o.port, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      for (const s of sessions.values()) clearInterval(s.usage);
      for (const ws of wss.clients) ws.terminate();
      server.closeAllConnections();
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    },
  };
}

function httpAnswerer(url: string): (offer: string) => Promise<string> {
  return async (sdp) => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'offer', sdp }), signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`answerer: HTTP ${res.status}`);
    const answer = ((await res.json()) as Json).sdp;
    if (typeof answer !== 'string' || !answer) throw new Error('answerer: no sdp in the reply');
    return answer;
  };
}

if (require.main === module) {
  const arg = (name: string): string | undefined => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
  const answerer = arg('--answerer');
  startFakeLive({ port: Number(arg('--port') ?? 47890), answerSdp: answerer ? httpAnswerer(answerer) : undefined }).then(
    (f) => console.log(`fake GPT-Live listening on ${f.baseUrl}`),
    (e) => { console.error(`fake GPT-Live failed: ${(e as Error).message}`); process.exit(1); },
  );
}
