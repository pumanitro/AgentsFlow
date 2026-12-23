#!/usr/bin/env node
'use strict';
/**
 * Short real GPT-Live session over the primary WebSocket, with synthetic speech.
 *
 *   node scripts/voice-proto/probe/live-probe.cjs
 *
 * Prints a PASS table, or `BLOCKED insufficient_quota` (exit 0) when the account
 * has no credit. The key is read from the file below and never printed.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const KEY_FILE = '/Users/iij/Desktop/LISA/.env.local';
const EVIDENCE = process.env.PROBE_EVIDENCE_DIR
  || '/Users/iij/.claude/plan-and-execute/AgentsFlow-voice-prototype/evidence';
const MODEL = 'gpt-live-1.2';
const BUDGET_SEC = 600; // hard stop, about $0.50 at $0.05/min; a normal run needs about 90 s
const RATE = 24000;
const CHUNK_MS = 40;
const CHUNK_BYTES = (RATE * 2 * CHUNK_MS) / 1000;

// A loopback stand-in for testing this script; it never receives the real key.
const FAKE = process.env.PROBE_LIVE_BASE || '';
if (FAKE && !/^http:\/\/127\.0\.0\.1:\d+$/.test(FAKE)) throw new Error('PROBE_LIVE_BASE must be http://127.0.0.1:<port>');
const HTTP_BASE = FAKE || 'https://api.openai.com';
const WS_BASE = HTTP_BASE.replace(/^http/, 'ws');

const INSTRUCTIONS = `You are LISA, the voice of the user's personal assistant. You are only the ears and the mouth: a backend agent (Claude, on the user's Mac) does all thinking and all work.
Speak Polish by default. If the user speaks English, answer in English.
Speak naturally and briefly, at a calm pace.

Backchannel policy: Use sparse backchannels.

Interruption policy: Stop speaking the moment the user starts talking.

Delegation policy:
Backend tools:
- Claude on the Mac: answers anything about the user's files, projects, calendar or accounts.

Delegate to the backend when:
- The user asks or tells you anything beyond a greeting, thanks, "repeat that" or "stop".

Do not delegate when:
- The user greets you or thanks you.

Delegate to the backend before giving any answer that depends on facts or work. Do not guess the result while waiting.
When the backend returns a result, say it faithfully in the user's language and add nothing.`;

const ROUNDS = [
  { lang: 'pl', voice: 'Zosia', text: 'Sprawdź proszę w moim kalendarzu, o której mam jutro spotkanie z księgową.', reply: 'Jutro o czternastej trzydzieści masz spotkanie z księgową, w biurze przy ulicy Długiej.', heard: /kalendarz|spotkani|księgow/i, spoken: /czternast|trzydzie|14|księgow|spotkani/i },
  { lang: 'en', voice: 'Samantha', text: 'Please check my project notes and tell me which task I should finish first today.', reply: 'Finish the insurance form first, it is due today at five.', heard: /project|notes|task/i, spoken: /insurance|form|five/i },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** `insufficient_quota`, `credit_balance_exhausted` and friends, wherever the API puts them. */
const noCredit = (e) => /insufficient_quota|credit_balance_exhausted/.test(`${e?.code ?? ''} ${e?.type ?? ''}`);

function readKey() {
  if (FAKE) return 'sk-standin';
  const m = /^\s*(?:export\s+)?OPENAI_API_KEY\s*=\s*(.*)$/m.exec(fs.readFileSync(KEY_FILE, 'utf8'));
  const key = m?.[1].trim().replace(/^(['"])(.*)\1$/, '$2');
  if (!key) throw new Error('OPENAI_API_KEY not found in the key file');
  return key;
}

function speech(tmp, round) {
  const aiff = path.join(tmp, `${round.lang}.aiff`);
  const wav = path.join(tmp, `${round.lang}.wav`);
  execFileSync('say', ['-v', round.voice, '-o', aiff, round.text]);
  execFileSync('afconvert', ['-f', 'WAVE', '-d', `LEI16@${RATE}`, '-c', '1', aiff, wav]);
  const b = fs.readFileSync(wav);
  for (let p = 12; p + 8 <= b.length;) { // walk RIFF chunks: afconvert may add filler before `data`
    const size = b.readUInt32LE(p + 4);
    if (b.toString('latin1', p, p + 4) === 'data') return b.subarray(p + 8, p + 8 + size);
    p += 8 + size + (size % 2);
  }
  throw new Error('no data chunk in the converted clip');
}

function writeWav(file, pcm) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 2, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, pcm]));
}

/** Resolves { ws } when open, or { status, error } when the server refuses the upgrade. */
function dial(url, key) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${key}` }, handshakeTimeout: 15_000 });
    ws.on('open', () => { ws.pause(); resolve({ ws }); }); // paused until the caller listens: the server may send at once
    ws.on('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        let error = null;
        try { error = JSON.parse(body).error; } catch { /* not JSON */ }
        resolve({ status: res.statusCode, error });
        ws.terminate();
      });
    });
    ws.on('error', (e) => resolve({ status: 0, error: { code: e.code || 'socket_error' } }));
  });
}

class Live {
  constructor(ws) {
    this.ws = ws;
    this.events = []; // { at, ev } without audio payloads
    this.audio = [];
    this.queue = Buffer.alloc(0);
    this.clipEndAt = null;
    this.seq = 0;
    this.usageSec = null;
    this.gone = false;
    ws.on('message', (raw) => {
      const ev = JSON.parse(raw.toString());
      if (ev.type === 'session.output_audio.delta') { this.audio.push(Buffer.from(ev.delta, 'base64')); return; }
      if (ev.usage?.seconds !== undefined) this.usageSec = ev.usage.seconds;
      this.events.push({ at: Date.now(), ev });
    });
    ws.on('close', () => { this.gone = true; });
    ws.resume();
  }

  send(type, fields = {}) {
    const event_id = `probe_${++this.seq}`;
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type, event_id, ...fields }));
    return event_id;
  }

  /** Real-time microphone: the queued clip, otherwise silence. */
  startMic() {
    const t0 = Date.now();
    let sent = 0;
    this.mic = setInterval(() => {
      while (sent * CHUNK_MS <= Date.now() - t0) {
        const chunk = Buffer.alloc(CHUNK_BYTES);
        if (this.queue.length) {
          this.queue.copy(chunk);
          this.queue = this.queue.subarray(CHUNK_BYTES);
          if (!this.queue.length) this.clipEndAt = Date.now();
        }
        this.send('session.input_audio.append', { audio: chunk.toString('base64') });
        sent += 1;
      }
    }, 10);
  }

  async until(fn, ms) {
    for (const end = Date.now() + ms; Date.now() < end && !this.gone; await sleep(10)) { const v = fn(); if (v) return v; }
    return fn() || null;
  }

  find(type, from, pred = () => true) { return this.events.slice(from).find((r) => r.ev.type === type && pred(r.ev)); }
  text(kind, from) { return this.events.slice(from).filter((r) => r.ev.type === `session.${kind}_transcript.delta`).map((r) => r.ev.delta).join(''); }

  /** Waits until the assistant has produced no transcript for quietMs. */
  async quiet(from, quietMs, ms) {
    await this.until(() => {
      const last = this.events.slice(from).filter((r) => r.ev.type === 'session.output_transcript.delta').pop();
      return last && Date.now() - last.at > quietMs;
    }, ms);
  }

  /** Always sends session.close and waits for the final usage. */
  async close() {
    clearInterval(this.mic);
    if (!this.gone) {
      const from = this.events.length;
      this.send('session.close');
      this.closed = await this.until(() => this.find('session.closed', from), 15_000);
    }
    this.closed ??= this.find('session.closed', 0) ?? null;
    this.ws.terminate();
  }
}

async function runRound(live, round, clip) {
  const from = live.events.length;
  live.clipEndAt = null;
  live.queue = clip;
  const del = await live.until(() => live.find('session.delegation.created', from), (clip.length / RATE / 2) * 1000 + 20_000);
  const r = { lang: round.lang, delegated: !!del };
  if (del) {
    await sleep(1500); // collect user deltas that arrive after the delegation: this sizes settleMs
    const user = live.events.slice(from).filter((x) => x.ev.type === 'session.input_transcript.delta');
    const before = user.filter((x) => x.at <= del.at).pop();
    const after = user.filter((x) => x.at > del.at);
    Object.assign(r, {
      lastUserDeltaToDelegationMs: before ? del.at - before.at : null,
      userDeltasAfterDelegation: after.length,
      latestUserDeltaAfterDelegationMs: after.length ? after.at(-1).at - del.at : 0,
      clipEndToDelegationMs: live.clipEndAt ? del.at - live.clipEndAt : null,
      saidBeforeResult: live.text('output', from),
    });
    const mark = live.events.length;
    live.audio = [];
    const askedAt = Date.now();
    const id = live.send('session.commentary.append', { delegation_id: del.ev.delegation.id, content: round.reply });
    const ack = await live.until(() => live.find('session.commentary.appended', mark, (e) => e.client_event_id === id)
      || live.find('error', mark), 10_000);
    r.appendAck = ack ? ack.ev.type : 'none';
    r.appendAckMs = ack ? ack.at - askedAt : null;
    await live.quiet(mark, 2500, 20_000);
    const first = live.find('session.output_transcript.delta', mark);
    r.appendToFirstSpokenTextMs = first ? first.at - askedAt : null;
    r.spoken = live.text('output', mark);
    const pcm = Buffer.concat(live.audio);
    r.spokenAudioSec = +(pcm.length / RATE / 2).toFixed(1);
    if (pcm.length) { r.wav = path.join(EVIDENCE, `live-reply-${round.lang}.wav`); writeWav(r.wav, pcm); }
  }
  r.heard = live.text('input', from);
  r.pass = { heard: round.heard.test(r.heard), delegated: r.delegated, spoken: round.spoken.test(r.spoken ?? '') };
  return r;
}

async function tryAttach(id, key) {
  const c = await dial(`${WS_BASE}/v1/live/sessions/${encodeURIComponent(id)}/attach`, key);
  if (!c.ws) return `refused ${c.status} ${c.error?.code ?? c.error?.type ?? ''}`.trim();
  const types = new Set();
  let code = null;
  c.ws.on('message', (raw) => { try { const e = JSON.parse(raw.toString()); types.add(e.type === 'error' ? `error:${e.error?.code}` : e.type); } catch { /* ignore */ } });
  c.ws.on('close', (x) => { code = x; });
  c.ws.resume();
  await sleep(3000);
  const res = code === null ? 'accepted' : `closed by server, code ${code}`;
  c.ws.terminate();
  return `${res}; events: ${[...types].join(', ') || 'none'}`;
}

function blocked() { console.log('BLOCKED insufficient_quota'); }

(async () => {
  const key = readKey();
  const m = await fetch(`${HTTP_BASE}/v1/models/${MODEL}`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
  const body = await m.json().catch(() => ({}));
  console.log(`model check: HTTP ${m.status} ${body.id ?? body.error?.code ?? ''}`);
  if (!m.ok) { if (noCredit(body.error)) return blocked(); throw new Error('model not available to this key'); }

  fs.mkdirSync(EVIDENCE, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-probe-'));
  const clips = ROUNDS.map((r) => speech(tmp, r)); // before connecting, so no paid second is spent on it

  const conn = await dial(`${WS_BASE}/v1/live/sessions`, key);
  if (!conn.ws) {
    console.log(`connect: HTTP ${conn.status} ${conn.error?.type ?? ''} ${conn.error?.code ?? ''}`);
    if (noCredit(conn.error)) return blocked();
    throw new Error('session socket refused');
  }
  const live = new Live(conn.ws);
  const budget = setTimeout(() => { console.log('session budget reached, closing'); live.close(); }, (BUDGET_SEC - 20) * 1000);
  const onSignal = () => { live.close().finally(() => process.exit(1)); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const report = { at: new Date().toISOString(), rounds: [] };
  let refused = null;
  try {
    live.send('session.start', { session: { model: MODEL, instructions: INSTRUCTIONS, audio: { format: { type: 'audio/pcm', rate: RATE }, output: { voice: 'marin' } }, speech_eagerness: 'medium', delegation: { type: 'client', acknowledgement_delay_ms: 0 }, store: false } });
    const first = await live.until(() => live.find('session.started', 0) || live.find('error', 0) || live.find('session.closed', 0), 20_000);
    if (first?.ev.type !== 'session.started') {
      refused = first?.ev.error ?? { code: first ? first.ev.type : 'no_session_started' };
    } else {
      live.startMic();
      await sleep(1000);
      report.rounds.push(await runRound(live, ROUNDS[0], clips[0]));
      report.attach = await tryAttach(first.ev.session.id, key);
      report.rounds.push(await runRound(live, ROUNDS[1], clips[1]));
    }
  } finally {
    await live.close();
    clearTimeout(budget);
  }
  report.usageSec = live.usageSec;
  report.closeReason = live.closed?.ev.reason ?? null;
  report.errors = live.events.filter((r) => r.ev.type === 'error').map((r) => r.ev.error?.code ?? r.ev.error?.type);
  if (refused) {
    console.log(`session.start refused: ${refused.type ?? ''} ${refused.code ?? ''}`);
    if (noCredit(refused)) return blocked();
    throw new Error('session did not start');
  }

  fs.writeFileSync(path.join(EVIDENCE, 'live-probe.json'), JSON.stringify(report, null, 2));
  const lines = [['session started', true, MODEL]];
  for (const r of report.rounds) {
    lines.push([`${r.lang}: request transcribed`, r.pass.heard, r.heard]);
    lines.push([`${r.lang}: delegated`, r.pass.delegated, `last user delta -> delegation ${r.lastUserDeltaToDelegationMs} ms; ${r.userDeltasAfterDelegation} deltas after it, latest +${r.latestUserDeltaAfterDelegationMs} ms; clip end -> delegation ${r.clipEndToDelegationMs} ms`]);
    lines.push([`${r.lang}: result spoken`, r.pass.spoken, `${r.spoken ?? ''} [ack ${r.appendAck} ${r.appendAckMs} ms, first text ${r.appendToFirstSpokenTextMs} ms, ${r.spokenAudioSec} s, ${r.wav ?? 'no audio'}]`]);
  }
  lines.push(['clean close', live.closed !== null, `reason ${report.closeReason}, usage ${report.usageSec} s, about $${(((report.usageSec ?? 0) / 60) * 0.05).toFixed(3)}`]);
  for (const [name, ok, detail] of lines) console.log(`${ok ? 'PASS' : 'FAIL'} | ${name.padEnd(24)} | ${detail}`);
  console.log(`INFO | second socket (/attach)  | ${report.attach}`);
  console.log(`INFO | error events             | ${report.errors.join(', ') || 'none'}`);
  if (lines.some(([, ok]) => !ok)) process.exitCode = 1;
})().catch((e) => { console.error(`probe failed: ${e.message}`); process.exitCode = 1; });
