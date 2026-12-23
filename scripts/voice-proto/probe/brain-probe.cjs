#!/usr/bin/env node
'use strict';
/**
 * Measures a headless `claude -p` stream-json process as the voice brain.
 *
 *   node scripts/voice-proto/probe/brain-probe.cjs             boots + 12 turns
 *   node scripts/voice-proto/probe/brain-probe.cjs --boot-only free, no model turn
 *
 * Every user message goes through Brain.send(), which refuses the 13th.
 * Boot is measured with the `initialize` control request: it costs no turn, and
 * `system:init` is not printed until the first user message.
 */
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLAUDE = process.env.PROBE_CLAUDE_BIN || path.join(os.homedir(), '.local/bin/claude');
const LISA = '/Users/iij/Desktop/LISA';
const SCRATCH = '/Users/iij/.claude/jobs/106e55f3/tmp/pf-scratch-peer';
const EVIDENCE = process.env.PROBE_EVIDENCE_DIR
  || '/Users/iij/.claude/plan-and-execute/AgentsFlow-voice-prototype/evidence';
const PROMPT = 'Odpowiedz jednym zdaniem: ile to jest dwa plus dwa?';
const SYSTEM = 'Your text is read aloud by a speech model. Reply in the language of the user, in plain short sentences, without markdown.';
const MAX_TURNS = 12;
const BOOT_REPS = 3;
const WARM_LIMIT_MS = 2000;
const TURN_TIMEOUT_MS = 90_000;

// Ordered least to most capable; `turns` is how many of the 12 each one gets.
const CONFIGS = [
  { model: 'haiku', config: 'full MCP', args: [], turns: 0 },
  { model: 'haiku', config: 'strict MCP', args: ['--strict-mcp-config'], turns: 2 },
  { model: 'haiku', config: 'strict MCP, effort low', args: ['--strict-mcp-config', '--effort', 'low'], turns: 0 },
  { model: 'sonnet', config: 'full MCP', args: [], turns: 1 },
  { model: 'sonnet', config: 'strict MCP, effort low', args: ['--strict-mcp-config', '--effort', 'low'], turns: 2, effort: 'low' },
  { model: 'sonnet', config: 'strict MCP', args: ['--strict-mcp-config'], turns: 2 },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
let turnsUsed = 0;

/** The app's environment, not this chat's: drop everything a parent Claude session exports. */
function cleanEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(CLAUDE|PEERSFLOW_)/.test(k)) env[k] = v;
  return env;
}

class Brain {
  constructor(cwd, model, args) {
    this.t0 = Date.now();
    this.events = [];
    this.waiters = [];
    this.stderr = '';
    this.child = spawn(CLAUDE, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--include-partial-messages', '--model', model, '--permission-mode', 'bypassPermissions',
      '--append-system-prompt', SYSTEM, ...args], { cwd, env: cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        let ev;
        try { ev = JSON.parse(buf.slice(0, i)); } catch { continue; }
        this.push({ at: Date.now(), ev });
      }
    });
    this.child.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-2000); });
    this.child.stdin.on('error', () => {});
    this.exited = new Promise((resolve) => {
      this.child.on('error', (e) => { this.push({ at: Date.now(), ev: { type: 'exit', error: e.message } }); resolve({ error: e.message }); });
      this.child.on('exit', (code, signal) => { this.push({ at: Date.now(), ev: { type: 'exit', code, signal } }); resolve({ code, signal, at: Date.now() }); });
    });
  }

  push(rec) {
    this.events.push(rec);
    this.waiters = this.waiters.filter((w) => !w(rec));
  }

  /** First event at index >= from that matches; rejects on process exit or timeout. */
  wait(match, from = 0, ms = TURN_TIMEOUT_MS) {
    const hit = this.events.slice(from).find((r) => match(r.ev));
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error('timeout')); }, ms);
      this.waiters.push((r) => {
        if (match(r.ev)) { clearTimeout(timer); resolve(r); return true; }
        if (r.ev.type === 'exit') { clearTimeout(timer); reject(new Error(`exited ${JSON.stringify(r.ev)} ${this.stderr.slice(-300)}`)); return true; }
        return false;
      });
    });
  }

  write(obj) { this.child.stdin.write(`${JSON.stringify(obj)}\n`); return Date.now(); }

  async control(subtype) {
    const id = `probe-${subtype}`;
    const from = this.events.length;
    const sentAt = this.write({ type: 'control_request', request_id: id, request: { subtype } });
    const r = await this.wait((e) => e.type === 'control_response' && e.response?.request_id === id, from, 30_000);
    return { ms: r.at - sentAt, sinceSpawn: r.at - this.t0, response: r.ev.response };
  }

  send(text) {
    if (turnsUsed >= MAX_TURNS) throw new Error(`turn budget of ${MAX_TURNS} used`);
    turnsUsed += 1;
    const from = this.events.length;
    return { from, sentAt: this.write({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) };
  }

  async turn(text) {
    const { from, sentAt } = this.send(text);
    const done = await this.wait(isResult, from);
    const evs = this.events.slice(from);
    const at = (m) => { const r = evs.find((x) => m(x.ev)); return r ? r.at - sentAt : null; };
    return {
      initMs: at(isInit), firstTextMs: at(isText), doneMs: done.at - sentAt,
      firstDelta: evs.map((r) => r.ev.event?.delta?.type).find(Boolean) ?? null,
      ttftMs: done.ev.ttft_ms ?? null, subtype: done.ev.subtype, isError: !!done.ev.is_error,
      result: String(done.ev.result ?? ''), model: evs.find((r) => isInit(r.ev))?.ev.model ?? null,
      tools: evs.find((r) => isInit(r.ev))?.ev.tools?.length ?? null,
    };
  }

  /** EOF, then SIGTERM, then SIGKILL; only ever our own child. */
  async stop() {
    this.child.stdin.end();
    const t1 = setTimeout(() => this.child.kill('SIGTERM'), 5000);
    const t2 = setTimeout(() => this.child.kill('SIGKILL'), 9000);
    await this.exited;
    clearTimeout(t1); clearTimeout(t2);
  }
}

const isInit = (e) => e.type === 'system' && e.subtype === 'init';
const isText = (e) => e.type === 'stream_event' && e.event?.type === 'content_block_delta' && e.event.delta?.type === 'text_delta';
const isResult = (e) => e.type === 'result';

async function measure(cfg) {
  const row = { ...cfg, bootMs: [], turnsData: [] };
  for (let i = 0; i < BOOT_REPS; i += 1) {
    const b = new Brain(LISA, cfg.model, ['--no-session-persistence', ...cfg.args]);
    try {
      const init = await b.control('initialize');
      row.bootMs.push(init.sinceSpawn);
      row.initBeforeSend ||= b.events.some((r) => isInit(r.ev));
      if (i === BOOT_REPS - 1 && !process.argv.includes('--boot-only')) {
        for (let t = 0; t < cfg.turns; t += 1) row.turnsData.push(await b.turn(PROMPT));
      }
    } catch (e) { row.error = e.message; } finally { await b.stop(); }
  }
  return row;
}

async function behaviours() {
  const out = {};
  const sessionId = randomUUID();
  const args = ['--strict-mcp-config'];
  const long = 'Write a story of about 400 words about a lighthouse. Use no tools.';
  const b = new Brain(SCRATCH, 'haiku', ['--session-id', sessionId, ...args]);
  try {
    await b.control('initialize');

    // 1. A second stdin line while a turn runs.
    const a = b.send('Write the numbers from one to eighty in words, comma separated. End with the word ALPHA. Use no tools.');
    await b.wait(isText, a.from);
    const second = b.send('Reply with exactly one word: BRAVO');
    const r1 = await b.wait(isResult, a.from);
    const r2 = await b.wait(isResult, b.events.indexOf(r1) + 1, 30_000).catch((e) => ({ err: e.message }));
    out.secondLine = {
      firstResultHas: tag(r1.ev), secondResultHas: r2.err ? `none (${r2.err})` : tag(r2.ev),
      firstDoneAfterSecondSendMs: r1.at - second.sentAt, secondDoneAfterFirstMs: r2.err ? null : r2.at - r1.at,
    };

    // 2. Interrupt mid-turn. The turn after it (3) shows whether the process survived.
    const c = b.send(long);
    await b.wait(isText, c.from);
    await sleep(300);
    const asked = Date.now();
    const intr = await b.control('interrupt').catch((e) => ({ err: e.message }));
    const cr = await b.wait(isResult, c.from);
    const lastText = b.events.slice(c.from).filter((r) => isText(r.ev)).pop();
    out.interrupt = {
      response: intr.err ?? intr.response.subtype, error: intr.response?.error ?? null, responseMs: intr.ms ?? null,
      resultMs: cr.at - asked, lastTextMs: lastText.at - asked, resultSubtype: cr.ev.subtype, isError: cr.ev.is_error,
      terminalReason: cr.ev.terminal_reason ?? null, processAlive: b.child.exitCode === null,
    };

    // 3. SIGTERM mid-turn, then --resume.
    const d = b.send(`Remember this codeword: BURSZTYN. Now: ${long}`);
    const dText = await b.wait(isText, d.from);
    out.interrupt.nextTurnFirstTextMs = dText.at - d.sentAt;
    await sleep(300);
    const killAt = Date.now();
    b.child.kill('SIGTERM');
    const ex = await b.exited;
    out.sigterm = { exit: { code: ex.code, signal: ex.signal }, exitMs: ex.at - killAt, resultEmitted: b.events.slice(d.from).some((r) => isResult(r.ev)) };
  } catch (e) { out.error = e.message; } finally { await b.stop(); }

  const r = new Brain(SCRATCH, 'haiku', ['--resume', sessionId, ...args]);
  try {
    const boot = await r.control('initialize');
    const quiet = r.events.length;
    await sleep(1500);
    const ranAlone = r.events.slice(quiet).some((x) => isText(x.ev) || isResult(x.ev));
    const t = await r.turn('Which codeword did I give you? Reply with that one word only.');
    out.resume = { bootMs: boot.sinceSpawn, continuedOldTurnByItself: ranAlone, firstTextMs: t.firstTextMs, doneMs: t.doneMs, remembered: /BURSZTYN/i.test(t.result), subtype: t.subtype };
  } catch (e) { out.resume = { error: e.message }; } finally { await r.stop(); }
  return out;
}

const tag = (e) => `${/ALPHA/.test(e.result) ? 'ALPHA ' : ''}${/BRAVO/.test(e.result) ? 'BRAVO ' : ''}(${e.subtype})`;

/** Most capable model whose warm first text is under the limit; default effort beats `low` within a model. */
function recommend(rows) {
  for (const model of ['sonnet', 'haiku']) {
    for (const row of rows.filter((x) => x.model === model && x.turnsData.length > 1).sort((x, y) => (x.effort ? 1 : 0) - (y.effort ? 1 : 0))) {
      const warm = row.turnsData[1];
      if (!warm.isError && warm.firstTextMs !== null && warm.firstTextMs < WARM_LIMIT_MS) return { model, effort: row.effort ?? null, warmMs: warm.firstTextMs };
    }
  }
  return null;
}

(async () => {
  const rows = [];
  for (const cfg of CONFIGS) rows.push(await measure(cfg));
  const pad = (s, n) => String(s ?? '-').padEnd(n);
  const cols = [['model', 7], ['config', 24], ['boot ms (median of 3)', 23], ['init after send', 16], ['1st text T1', 12], ['1st text T2', 12], ['done T2', 8]];
  console.log(cols.map(([n, w]) => pad(n, w)).join('| '));
  console.log(cols.map(([, w]) => '-'.repeat(w)).join('|-'));
  for (const r of rows) {
    const [t1, t2] = r.turnsData;
    console.log([r.model, r.config, r.bootMs.length ? `${median(r.bootMs)} (${r.bootMs.join(', ')})` : null, t1?.initMs, t1?.firstTextMs, t2?.firstTextMs, t2?.doneMs]
      .map((v, i) => pad(v, cols[i][1])).join('| ') + (r.error ? `  ERROR ${r.error}` : ''));
  }
  console.log(`system:init seen before any user message: ${rows.some((r) => r.initBeforeSend) ? 'yes' : 'no'}`);
  if (process.argv.includes('--boot-only')) return;

  const behaviour = await behaviours();
  for (const [k, v] of Object.entries(behaviour)) console.log(`${k}: ${JSON.stringify(v)}`);
  const rec = recommend(rows);
  console.log(`user messages sent: ${turnsUsed}/${MAX_TURNS}`);
  console.log(rec
    ? `RECOMMENDED PEERSFLOW_LIVE_BRAIN_MODEL=${rec.model} PEERSFLOW_LIVE_BRAIN_EFFORT=${rec.effort ?? '(unset)'} (warm first text ${rec.warmMs} ms, limit ${WARM_LIMIT_MS})`
    : 'RECOMMENDED none: no measured configuration is under the limit');
  fs.mkdirSync(EVIDENCE, { recursive: true });
  fs.writeFileSync(path.join(EVIDENCE, 'brain-probe.json'), JSON.stringify({ at: new Date().toISOString(), rows, behaviour, recommended: rec, turnsUsed }, null, 2));
  if (!rec || behaviour.error || rows.some((r) => r.error)) process.exitCode = 1;
})().catch((e) => { console.error('probe failed:', e.message); process.exitCode = 1; });
