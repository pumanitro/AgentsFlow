#!/usr/bin/env node
'use strict';
/**
 * The Mac side of live voice, end to end: real gateway + stand-in GPT-Live + REAL Claude.
 *
 *   node scripts/voice-proto/e2e-desktop/run.cjs                all scenarios, 12 Claude turns
 *   node scripts/voice-proto/e2e-desktop/run.cjs --only 3,4     some scenarios
 *   node scripts/voice-proto/e2e-desktop/run.cjs --fake-claude  checks this script itself, no Claude turn
 *   --no-build   reuse .dist-scoped/WP-22
 *
 * Claude is observed, not altered: spawn is wrapped only to copy the lines that go in and out,
 * and to refuse a 17th user message.
 */
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../..');
const OUT = process.env.E2E_OUT || path.join(ROOT, '.dist-scoped/WP-22');   // E2E_OUT with --no-build: check another build
const MOBILE = path.join(OUT, 'electron/mobile');
const PEER = process.env.E2E_PEER_DIR || '/Users/iij/.claude/jobs/106e55f3/tmp/pf-scratch-peer';
const EVIDENCE = process.env.E2E_EVIDENCE_DIR || '/Users/iij/.claude/plan-and-execute/AgentsFlow-voice-prototype/evidence';
const FAKE_PORT = Number(process.env.E2E_FAKE_PORT || 47890);
const KEY = 'sk-standin';
const MAX_TURNS = 16;
const TURN_MS = 90_000;
const SILENCE_S = 10;
const SLOW_S = 15;

const arg = (name) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const has = (name) => process.argv.includes(name);
const FAKE = has('--fake-claude');
const only = arg('--only')?.split(',').map(Number);
const wanted = (n) => !only || only.includes(n);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const load = () => os.loadavg().map((x) => Math.round(x));
const words = (s) => s.replace(/\s+/g, ' ').trim();

async function until(what, test, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await test();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(25);
  }
}

// ---- Claude, observed ----

const claude = { turns: 0, children: [], lines: [] };   // lines: { at, dir: 'in'|'out', e }
const realSpawn = childProcess.spawn;
childProcess.spawn = (bin, args, options) => {
  if (!Array.isArray(args) || !args.includes('--append-system-prompt')) return realSpawn(bin, args, options);
  const child = FAKE ? require(path.join(MOBILE, 'live/brain/fake-claude.js')).fakeClaude(fakeScript()).spawn(bin, args, options) : realSpawn(bin, args, options);
  claude.children.push({ child, gone: new Promise((r) => child.once('close', r)), exited: false });
  const entry = claude.children.at(-1);
  void entry.gone.then(() => { entry.exited = true; });
  const write = child.stdin.write.bind(child.stdin);
  child.stdin.write = (data, ...rest) => {
    const e = JSON.parse(String(data));
    if (e.type === 'user' && ++claude.turns > MAX_TURNS) throw new Error('Claude turn budget used up');
    claude.lines.push({ at: Date.now(), dir: 'in', e });
    return write(data, ...rest);
  };
  let rest = '';
  child.stdout.on('data', (d) => {
    const parts = (rest + d).split('\n');
    rest = parts.pop();
    for (const line of parts) try { claude.lines.push({ at: Date.now(), dir: 'out', e: JSON.parse(line) }); } catch { /* not JSON */ }
  });
  return child;
};
const since = (at, dir, test) => claude.lines.filter((l) => l.at >= at && l.dir === dir && test(l.e));
const requestText = (e) => e.message.content[0].text;
const isInterrupt = (e) => e.type === 'control_request' && e.request.subtype === 'interrupt';
const toolsUsed = (at) => since(at, 'out', (e) => e.type === 'assistant')
  .flatMap(({ e }) => e.message.content.filter((c) => c.type === 'tool_use').map((c) => c.name));

/** For --fake-claude only. */
function fakeScript() {
  return {
    onUser(t, c) {
      if (/slow-check/.test(t)) {
        const input = JSON.stringify({ command: 'slow-check.sh' });
        c.tool('Bash', input);
        c.print({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'slow-check.sh' } }] } });
        fs.writeFileSync(path.join(slowDir, 'started'), '999999');
      } else if (/raport/.test(t)) c.answer('Przekazuję to jako osobne zadanie. <task title="Przegląd">Przejrzyj projekt Peers Flow i napisz raport o trzech najwolniejszych miejscach.</task>');
      else if (/histori/.test(t)) {
        let n = 0;
        const timer = setInterval(() => { if (c.exited || n++ > 30) clearInterval(timer); else c.text(`To jest długie zdanie numer ${n} w opowiadaniu o latarniku i morzu, które wciąż trwa. `); }, 150);
        c.stopStory = () => clearInterval(timer);
      } else if (/capital/.test(t)) c.answer('The capital of Australia is Canberra.');
      else c.answer('To jest pięćdziesiąt sześć, a po środzie jest czwartek, i luty ma dwadzieścia dziewięć dni.');
    },
    onInterrupt(c) { c.stopStory?.(); c.interrupted(); },
  };
}

// ---- the stand-in, the gateway and a phone ----

let fake;
const control = async (method, route, body, session) => {
  const res = await fetch(`${fake.baseUrl}/__fake/${route}${session ? `?session=${session}` : ''}`, { method, body: body && JSON.stringify(body) });
  const json = await res.json();
  if (!res.ok) throw new Error(`stand-in ${route}: ${JSON.stringify(json)}`);
  return json;
};
const standIn = () => control('GET', 'log');

const logs = [];        // every line the gateways log
const spawned = [];     // voice-task chats the gateway asked the app for

async function startGateway({ key = KEY, env = {} } = {}) {
  const { startMobileGateway } = require(path.join(MOBILE, 'index.js'));
  const { agentEnvironment } = require(path.join(OUT, 'electron/cli-environment.js'));
  const { withUtf8Locale } = require(path.join(OUT, 'electron/locale.js'));
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-e2e-desktop-'));
  const dirs = [{ id: 'lisa', path: PEER, displayName: 'LISA', addedAt: new Date().toISOString() }];
  const gw = await startMobileGateway({
    userDataDir, projectsRoot: userDataDir, jobsRoot: userDataDir, port: 0, devMode: true, appVersion: 'e2e',
    env: { HOME: os.homedir(), PEERSFLOW_LIVE_BASE_URL: fake.baseUrl, ...(key ? { PEERSFLOW_MOBILE_STT_KEY: key } : {}), ...env },
    store: { getDirectories: () => dirs, getConversations: () => [], getConversation: () => null, getPinnedOrder: () => [] },
    liveRows: () => [], readJobState: () => null, jobStateMtimeMs: () => 0, findTranscript: () => null,
    sendToSession: async () => ({ ok: false, error: 'fake' }), stopAgent: async () => {}, setPinned: () => {},
    spawn: async (req) => { spawned.push({ at: Date.now(), ...req }); return { conversationId: `e2e-task-${spawned.length}` }; },
    notifications: null, bus: new EventEmitter(), exec: async () => ({ code: 1, stdout: '', stderr: 'fake exec' }),
    log: (msg, data) => logs.push({ at: Date.now(), msg, ...data }),
    // As in electron/main.ts.
    voice: { claudeBin: process.env.CLAUDE_BIN || 'claude', brainEnv: () => withUtf8Locale(agentEnvironment()) },
  });
  if (gw.port === 47820) throw new Error('refusing to run on the live port');
  return { gw, async stop() { await gw.stop(); fs.rmSync(userDataDir, { recursive: true, force: true }); } };
}

async function pairPhone(gw) {
  const { WebSocket } = require(require.resolve('ws', { paths: [ROOT] }));
  const base = `http://127.0.0.1:${gw.port}/api/v1`;
  const offer = await (await fetch(`${base}/dev/pair-code`, { method: 'POST' })).json();
  const pair = await (await fetch(`${base}/pair`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: offer.code, deviceName: 'e2e-desktop' }),
  })).json();
  if (!pair.token) throw new Error('pairing failed');
  const headers = { authorization: `Bearer ${pair.token}`, 'content-type': 'application/json' };
  const phone = {
    token: pair.token, deviceId: gw.status().devices[0].id, events: [], socketClosed: null, session: null, provider: null,
    async api(method, route, body) {
      const res = await fetch(base + route, { method, headers, body: body && JSON.stringify(body) });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    async open(language, source = 'e2e') {
      const r = await phone.api('POST', '/voice/live/sessions', { sdp: 'v=0\r\n', clientId: `c${Date.now()}`, source, language });
      if (r.status !== 200 && r.status !== 201) throw new Error(`create: ${r.status} ${JSON.stringify(r.body)}`);
      phone.session = r.body.id;
      phone.provider = (await standIn()).creates.at(-1).sessionId;
      await until('the session to be ready', () => phone.live().some((e) => e.kind === 'state' && e.state === 'ready'));
    },
    live: () => phone.events.filter((e) => e.type === 'voice.live' && e.sessionId === phone.session).map((e) => ({ at: e.receivedAt, ...e.event })),
    close: () => phone.ws.close(),
  };
  phone.ws = new WebSocket(`ws://127.0.0.1:${gw.port}/api/v1/events`, { headers });
  phone.ws.on('open', () => phone.ws.send(JSON.stringify({ type: 'hello', lastSeq: 0 })));
  phone.ws.on('message', (d) => phone.events.push({ receivedAt: Date.now(), ...JSON.parse(d) }));
  phone.ws.on('close', (code) => { phone.socketClosed = { at: Date.now(), code }; });
  phone.ws.on('error', () => {});
  await until('the events socket', () => phone.events.some((e) => e.type === 'welcome'));
  return phone;
}

/** The user speaks and the voice model delegates. */
async function say(phone, userText) {
  const at = Date.now();
  const { delegationId } = await control('POST', 'say', { userText }, phone.provider);
  return { at, id: delegationId };
}
const brainEvents = (phone, id) => phone.live().filter((e) => e.kind === 'brain' && e.delegationId === id);
const commandsOf = async (type, test = () => true) => (await standIn()).commands
  .filter((c) => c.command.type === type && test(c.command)).map((c) => ({ at: Date.parse(c.at), sessionId: c.sessionId, ...c.command }));
const spokenFor = (id) => commandsOf('session.commentary.append', (c) => c.delegation_id === id);

const latency = [];
/** Waits for the end of a turn and collects what was said and how long it took. */
async function finish(phone, d, label) {
  const end = await until('the end of the turn', () => brainEvents(phone, d.id).find((e) => e.phase === 'done' || e.phase === 'failed'), TURN_MS);
  await sleep(200);
  const said = await spokenFor(d.id);
  const row = logs.filter((l) => l.msg === 'live.turn' && l.sessionId === phone.session && l.at >= d.at && l.outcome !== 'interrupted').at(-1) ?? {};
  const own = logs.filter((l) => l.msg === 'live.brain.turn' && l.at >= d.at).at(-1) ?? {};
  latency.push({
    turn: label, outcome: row.outcome ?? end.phase, delegationToAskMs: row.delegationToAskMs ?? null, firstTextMs: row.firstTextMs ?? null,
    firstSayMs: row.firstSayMs ?? null, firstSayOnWireMs: said[0] ? said[0].at - d.at : null, doneMs: row.doneMs ?? null,
    claudeFirstTextMs: own.firstTextMs ?? null, tools: toolsUsed(d.at), load1: load()[0],
  });
  return { end, said, text: said.map((s) => s.content).join(' ') };
}

// ---- checks ----

const results = [];
async function scenario(n, title, run) {
  if (!wanted(n)) return;
  const s = { n, title, load: load(), checks: [], seen: {} };
  results.push(s);
  const check = (name, ok, detail) => { s.checks.push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) }); };
  const from = claude.turns;
  try { await run(check, s.seen); } catch (e) { check('ran to the end', false, e.message); }
  s.claudeTurns = claude.turns - from;
  s.pass = s.checks.length > 0 && s.checks.every((c) => c.ok);
  console.log(`${s.pass ? 'PASS' : 'FAIL'}  ${n} · ${title}`);
  for (const c of s.checks) if (!c.ok || has('--verbose')) console.log(`      ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}${c.detail === undefined ? '' : `: ${JSON.stringify(c.detail)}`}`);
}

// What the scratch folder's CLAUDE.md asks for in writing, and what no listener should hear.
const FILLER = /nothing left to do|test done|spoken|nic (już |więcej )*(nie )*(zostało|do zrobienia)|zadanie (zostało )?(ukończone|zakończone)/i;
const UNSPEAKABLE = /[<>`#*]|https?:|\/(Users|private|var|tmp)\/|\[voice turn|\[tasks\]/i;
const isPolish = (t) => /[ąćęłńóśźż]/i.test(t) || /\b(jest|to|nie|dni|ma|po)\b/i.test(t);
const isEnglish = (t) => /\b(the|is|are|and|of|it)\b/i.test(t) && !/[ąćęłńśźż]/i.test(t);
function checkSpeech(check, seen, r, language) {
  seen.spoken = r.said.map((s) => s.content);
  check('the turn ended well', r.end.phase === 'done', r.end.phase === 'done' ? undefined : r.end);
  check('an answer was sent to be spoken', r.said.length > 0);
  check(`it is in ${language}`, (language === 'Polish' ? isPolish : isEnglish)(r.text), r.text);
  check('no filler from the folder\'s written-format rules', !FILLER.test(r.text), r.text);
  check('nothing unspeakable (markup, paths, app blocks)', !UNSPEAKABLE.test(r.text), r.text);
}

let slowDir;

async function mainSession() {
  const g = await startGateway();
  try {
    const phone = await pairPhone(g.gw);
    await phone.open('pl');

    await scenario(1, 'Polish question', async (check, seen) => {
      const d = await say(phone, 'Ile to jest siedem razy osiem?');
      const r = await finish(phone, d, '1 Polish, first turn');
      checkSpeech(check, seen, r, 'Polish');
      check('the answer is right', /56|pięćdziesiąt sześć/i.test(r.text), r.text);
      const captions = phone.live().filter((e) => e.kind === 'caption');
      check('the phone got captions of both sides', ['user', 'assistant'].every((w) => captions.some((c) => c.speaker === w)));
      const request = since(d.at, 'in', (e) => e.type === 'user')[0];
      check('Claude was sent the whole sentence', requestText(request.e).includes('"Ile to jest siedem razy osiem?"'), requestText(request.e));
      const init = since(d.at, 'out', (e) => e.type === 'system' && e.subtype === 'init')[0]?.e;
      seen.model = init?.model;
      check('subscription login, no API key', init?.apiKeySource === 'none', init?.apiKeySource);
    });

    await scenario(2, 'English question', async (check, seen) => {
      const d = await say(phone, 'What is the capital of Australia?');
      const r = await finish(phone, d, '2 English');
      checkSpeech(check, seen, r, 'English');
      check('the answer is right', /canberra/i.test(r.text), r.text);
    });

    await scenario(3, 'long job becomes a <task>, marker never spoken', async (check, seen) => {
      const before = spawned.length;
      const filesBefore = fs.readdirSync(PEER).join();
      const d = await say(phone, 'Przejrzyj cały projekt Peers Flow, znajdź trzy najwolniejsze miejsca w kodzie i napisz mi z tego raport w pliku. Ma być gotowy na jutro rano.');
      const r = await finish(phone, d, '3 long job');
      checkSpeech(check, seen, r, 'Polish');
      const raw = since(d.at, 'out', (e) => e.type === 'result').at(-1)?.e.result ?? '';
      seen.claudeText = raw;
      seen.tools = toolsUsed(d.at);
      check('Claude wrote a closed <task> marker', /<task[\s\S]*<\/task>/i.test(raw));
      await until('the task to be started', () => spawned.length > before, 5_000).catch(() => {});
      const jobs = spawned.slice(before);
      check('exactly one chat was started', jobs.length === 1, jobs.length);
      if (jobs[0]) {
        const { prompt, title, chatKind, contract, dir } = jobs[0];
        seen.task = { title, prompt, chatKind, contract };
        check('it is an until-done voice task in the LISA folder', /^\/voice-task /.test(prompt) && /\n\nspokenAt: \d{4}-/.test(prompt) && chatKind === 'voice' && contract === 'until-done' && dir.path === PEER);
        check('the brief names the project', /peers ?flow/i.test(prompt));
        const brief = words(prompt.replace(/^\/voice-task /, '').replace(/\n\nspokenAt:[\s\S]*$/, ''));
        const said = words((await commandsOf('session.commentary.append')).map((c) => c.content).join(' '));
        const leaks = [];
        for (let i = 0; i + 40 <= brief.length; i += 20) if (said.includes(brief.slice(i, i + 40))) leaks.push(brief.slice(i, i + 40));
        check('no marker and no part of the brief was spoken', !/<\/?task|title=/i.test(said) && !leaks.length, leaks);
        await until('the phone to hear about the task', () => brainEvents(phone, d.id).some((e) => e.phase === 'task' && e.conversationId), 5_000).then(() => check('the phone was told', true), (e) => check('the phone was told', false, e.message));
        check('the voice model was told quietly', (await commandsOf('session.thinking.append', (c) => /is now running/.test(c.content))).length === 1);
      }
      check('no file was written in the folder', fs.readdirSync(PEER).join() === filesBefore);
    });

    await scenario(4, 'a second request interrupts a running tool', async (check, seen) => {
      const script = path.join(slowDir, 'slow-check.sh');
      const mark = (name) => path.join(slowDir, name);
      fs.writeFileSync(script, `#!/bin/sh\necho $$ > "${mark('started')}"\nsleep ${SLOW_S}\ntouch "${mark('finished')}"\necho "Wynik: 1842"\n`, { mode: 0o755 });
      const first = await say(phone, `Uruchom w Bashu skrypt ${script} i powiedz mi, jaki wynik wypisał. Trwa piętnaście sekund i niczego nie zmienia.`);
      await until('the tool to run', () => fs.existsSync(mark('started')) || brainEvents(phone, first.id).some((e) => e.phase === 'done' || e.phase === 'failed'), TURN_MS);
      const running = fs.existsSync(mark('started'));
      check('the first request really was running a tool', running, running ? undefined : (await spokenFor(first.id)).map((s) => s.content));
      if (!running) return;
      await sleep(1_500);
      const pid = Number(fs.readFileSync(mark('started'), 'utf8'));
      seen.spokenBeforeInterrupt = (await spokenFor(first.id)).map((s) => s.content);
      seen.notes = (await commandsOf('session.thinking.append', (c) => c.delegation_id === first.id)).map((s) => s.content);
      check('the tool was still running when interrupted', !fs.existsSync(mark('finished')));

      const second = await say(phone, 'Stop, już nieważne. Powiedz mi tylko, jaki dzień tygodnia jest po środzie?');
      const interruptTimes = () => {
        const sent = since(second.at, 'in', isInterrupt)[0];
        const ack = sent && since(sent.at, 'out', (e) => e.type === 'control_response' && e.response.request_id === sent.e.request_id)[0];
        const result = sent && since(sent.at, 'out', (e) => e.type === 'result')[0];
        return {
          sentMs: sent ? sent.at - second.at : null, ackMs: ack ? ack.at - sent.at : null, resultMs: result ? result.at - sent.at : null,
          result: result && { subtype: result.e.subtype, terminal_reason: result.e.terminal_reason, is_error: result.e.is_error },
        };
      };
      const r = await finish(phone, second, '4 after an interrupt');
      seen.interrupt = interruptTimes();
      checkSpeech(check, seen, r, 'Polish');
      check('the answer is to the second request', /czwart/i.test(r.text), r.text);
      check('Claude answered the interrupt while the tool ran', seen.interrupt.ackMs !== null && seen.interrupt.ackMs < 3_000, seen.interrupt);
      check('the first turn is logged as interrupted', logs.some((l) => l.msg === 'live.turn' && l.outcome === 'interrupted' && l.at >= second.at));
      check('the same Claude process went on', !logs.some((l) => l.msg === 'live.brain.interrupt' && l.at >= second.at) && !logs.some((l) => l.msg === 'live.brain.exit' && l.at >= second.at));
      const late = (await spokenFor(first.id)).filter((c) => c.at > second.at + 100);
      check('nothing more of the first answer was spoken', late.length === 0, late.map((c) => c.content));
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch { /* gone */ }
      check('the tool\'s process is gone', !alive);
      seen.checkLater = { started: fs.statSync(mark('started')).mtimeMs };
    });

    await scenario(5, 'typed input', async (check, seen) => {
      const text = 'Ile dni ma luty w roku przestępnym?';
      const at = Date.now();
      const res = await phone.api('POST', `/voice/live/sessions/${phone.session}/text`, { text, clientId: 'typed-1' });
      check('the route accepted it', res.status === 200 && res.body?.ok === true, res);
      const note = (await commandsOf('session.thinking.append', (c) => c.content.includes(text)))[0];
      check('the voice model was asked to answer it', note?.delegation_id === null && /Reply aloud now/.test(note.content), note?.content);
      // The real voice model then delegates; the stand-in has to be told to.
      const id = `del_typed_${at}`;
      const d = { at: Date.now(), id };
      await control('POST', 'emit', { type: 'session.delegation.created', offset_ms: 0, delegation: { id, type: 'delegation', target: 'client' } }, phone.provider);
      const r = await finish(phone, d, '5 typed');
      checkSpeech(check, seen, r, 'Polish');
      check('the answer is right', /29|dwadzieścia dziewięć/i.test(r.text), r.text);
      const request = requestText(since(d.at, 'in', (e) => e.type === 'user')[0].e);
      seen.request = request;
      check('Claude was told it was typed', request.includes(`User typed: "${text}"`));
    });

    await scenario(8, 'revoked while Claude is answering', async (check, seen) => {
      const d = await say(phone, 'Opowiedz mi od razu, z głowy, długą historię o latarniku. Co najmniej dwadzieścia pełnych zdań.');
      await until('the first spoken sentence', async () => (await spokenFor(d.id)).length > 0 || brainEvents(phone, d.id).some((e) => e.phase === 'failed'), TURN_MS);
      const resultsBefore = since(d.at, 'out', (e) => e.type === 'result').length;
      const revokedAt = Date.now();
      g.gw.revokeDevice(phone.deviceId);
      check('Claude was still answering at the revoke', resultsBefore === 0 && since(d.at, 'out', (e) => e.type === 'stream_event').length > 0);
      const ended = await until('the stand-in to see the close', async () => (await standIn()).sessions.find((s) => s.id === phone.provider && s.closeReason), 5_000).catch(() => null);
      check('the stand-in received the session close', ended?.closeReason === 'close_requested', ended);
      const closeCommand = (await commandsOf('session.close')).find((c) => c.sessionId === phone.provider);
      seen.closeCommandMs = closeCommand ? closeCommand.at - revokedAt : null;
      const stopped = await until('Claude to stop', () => since(revokedAt, 'out', (e) => e.type === 'result')[0], 8_000).catch(() => null);
      seen.claudeStoppedMs = stopped ? stopped.at - revokedAt : null;
      check('Claude\'s turn was cut short', stopped?.e.terminal_reason === 'aborted_streaming' || stopped?.e.subtype === 'error_during_execution', stopped?.e.subtype);
      await sleep(4_000);
      const all = (await standIn()).commands.filter((c) => c.sessionId === phone.provider);
      const after = all.filter((c) => Date.parse(c.at) >= revokedAt).map((c) => ({ ms: Date.parse(c.at) - revokedAt, type: c.command.type }));
      seen.commandsAfterRevoke = after;
      check('no spoken command after the revoke', !after.some((c) => c.type !== 'session.close'), after);
      const events = phone.live();
      const closed = events.filter((e) => e.kind === 'closed');
      check('the phone got one "closed", reason revoked, and nothing after it', closed.length === 1 && closed[0].reason === 'revoked' && events.at(-1).kind === 'closed', events.slice(-3));
      check('its socket was closed', phone.socketClosed !== null, phone.socketClosed);
      check('its token no longer works', (await phone.api('GET', '/voice/live/config')).status === 401);
    });

    // Scenario 4 again: had the tool survived the interrupt, its last line would have run by now.
    const s4 = results.find((s) => s.n === 4);
    if (s4?.seen.checkLater) {
      await sleep(Math.max(0, s4.seen.checkLater.started + SLOW_S * 1000 + 2_000 - Date.now()));
      const survived = fs.existsSync(path.join(slowDir, 'finished'));
      delete s4.seen.checkLater;
      s4.checks.push({ name: 'the interrupted tool never finished', ok: !survived });
      if (survived) { s4.pass = false; console.log('FAIL  4 · (late check) the interrupted tool ran to its end'); }
    }
    const secret = JSON.stringify(logs);
    results.secrets = !secret.includes(phone.token) && !secret.includes(KEY);
    results.transcripts = !/latarnik|Australia|siedem razy|przestępnym/i.test(secret);
    phone.close();
  } finally { await g.stop(); }
}

async function silenceSession() {
  const g = await startGateway({ env: { PEERSFLOW_LIVE_SILENCE_CLOSE_S: String(SILENCE_S) } });
  try {
    await scenario(6, `closes after ${SILENCE_S} s of silence`, async (check, seen) => {
      const phone = await pairPhone(g.gw);
      await phone.open('pl');
      await sleep(3_000);
      const { delegationId } = await control('POST', 'say', { userText: 'Dziękuję.', delegate: false }, phone.provider);
      const spokeAt = Date.now();
      check('nothing was delegated', delegationId === null);
      const closed = await until('the close', () => phone.live().find((e) => e.kind === 'closed'), (SILENCE_S + 8) * 1000);
      seen.closedAfterMs = closed.at - spokeAt;
      check('reason is silence', closed.reason === 'silence', closed);
      check('timed from the last word, not from the start', Math.abs(seen.closedAfterMs - SILENCE_S * 1000) < 2_000, seen.closedAfterMs);
      const s = (await standIn()).sessions.find((x) => x.id === phone.provider);
      check('the stand-in received the session close', s.closeReason === 'close_requested', s);
      check('the phone got a usage figure', typeof closed.usageSec === 'number' && typeof closed.costUsd === 'number', closed);
      check('the session is gone', (await phone.api('GET', `/voice/live/sessions/${phone.session}`)).status === 404);
      phone.close();
    });
  } finally { await g.stop(); }
}

async function noKeySession() {
  const g = await startGateway({ key: null });
  try {
    await scenario(7, 'no speech key', async (check, seen) => {
      const phone = await pairPhone(g.gw);
      const creates = (await standIn()).creates.length;
      const config = await phone.api('GET', '/voice/live/config');
      check('config says why it is off', config.body.available === false && config.body.reason === 'no_key', config.body);
      const r = await phone.api('POST', '/voice/live/sessions', { sdp: 'v=0\r\n', clientId: 'c', source: 'e2e' });
      seen.reply = r;
      check('create is refused with 503 live:no_key', r.status === 503 && JSON.stringify(r.body).includes('"live:no_key'), r);
      check('the voice service was not contacted', (await standIn()).creates.length === creates);
      phone.close();
    });
  } finally { await g.stop(); }
}

// ---- the conversation must not break: 30 December 2026 ----

/** The user keeps talking while Claude looks something up. */
async function dictationSession() {
  const g = await startGateway();
  try {
    const phone = await pairPhone(g.gw);
    await phone.open('pl');
    const script = path.join(slowDir, 'list-check.sh');
    const mark = (name) => path.join(slowDir, name);
    fs.writeFileSync(script, `#!/bin/sh\ntouch "${mark('list-started')}"\nsleep 6\ntouch "${mark('list-finished')}"\necho "Na liście ACI brakuje: worek antystatyczny"\n`, { mode: 0o755 });

    await scenario(9, 'the user talks on while a lookup runs: the lookup is finished and spoken', async (check, seen) => {
      const first = await say(phone, `Uruchom w Bashu skrypt ${script} i powiedz mi, czego brakuje na liście. Trwa sześć sekund i niczego nie zmienia.`);
      await until('the lookup to run', () => fs.existsSync(mark('list-started')), TURN_MS);
      await sleep(1_000);
      const aha = await say(phone, 'Aha, dobra.');
      await sleep(1_000);
      const second = await say(phone, 'Ty przygotowuj w międzyczasie, a ja będę dyktował: mam kartę graficzną i śrubokręty.');
      await until('the answer to the dictation', () => brainEvents(phone, second.id).find((e) => e.phase === 'done' || e.phase === 'failed'), TURN_MS);
      await sleep(300);
      const firstSaid = (await spokenFor(first.id)).map((s) => s.content).join(' ');
      const secondSaid = (await spokenFor(second.id)).map((s) => s.content).join(' ');
      const requests = since(first.at, 'in', (e) => e.type === 'user').map(({ e }) => requestText(e));
      Object.assign(seen, { firstSaid, secondSaid, requests, ahaId: aha.id });
      check('the lookup ran to its end', fs.existsSync(mark('list-finished')));
      check('Claude was never told to stop', since(first.at, 'in', isInterrupt).length === 0, since(first.at, 'in', isInterrupt).length);
      check('its result was spoken', /antystatyczn/i.test(firstSaid), firstSaid);
      check('"Aha, dobra" did not become a request of its own', (await spokenFor(aha.id)).length === 0 && requests.length === 2, requests.length);
      check('the dictated words reached Claude', /kartę graficzną i śrubokręty/.test(requests.at(-1)), requests.at(-1));
      check('and were answered', secondSaid.length > 0, secondSaid);
    });

    await scenario(10, 'the voice link drops and comes back: the same conversation goes on', async (check, seen) => {
      const fact = await say(phone, 'Zapamiętaj na czas tej rozmowy: mój serwer nazywa się Zefir. Potwierdź jednym zdaniem.');
      await finish(phone, fact, '10 before the drop');
      await control('POST', 'say', { userText: 'I mam jeszcze cztery wiatraki.', delegate: false }, phone.provider);
      await sleep(200);
      const turnsBefore = logs.filter((l) => l.msg === 'live.turn' && l.sessionId === phone.session).length;
      await control('POST', 'close', { reason: 'connection_lost' }, phone.provider);
      await until('the end of the old session', () => phone.live().some((e) => e.kind === 'closed'));
      await phone.open('pl', 'reconnect');
      const created = (await standIn()).creates.at(-1).body.session;
      const history = (created.input ?? []).filter((m) => m.role !== 'developer').map((m) => `${m.role}: ${m.content[0].text}`);
      const opening = (created.input ?? []).filter((m) => m.role === 'developer').map((m) => m.content[0].text).join(' ');
      const d = await say(phone, 'Jak nazywa się mój serwer i co przed chwilą dodałem do listy?');
      const r = await finish(phone, d, '10 after the drop');
      const request = requestText(since(d.at, 'in', (e) => e.type === 'user')[0].e);
      Object.assign(seen, { turnsBefore, history, opening, request, answer: r.text });
      check('the voice model gets what was said before', history.some((h) => /Zefir/.test(h)) && history.some((h) => /wiatraki/.test(h)), history);
      check('it does not greet the user again', !/^Greet the user now/.test(opening), opening);
      check('words said just before the drop reach Claude', /cztery wiatraki/.test(request), request);
      check('the turn number goes on', Number(/voice turn (\d+)/.exec(request)?.[1]) > 1, request.split('\n')[0]);
      check('the answer knows both', /Zefir/i.test(r.text) && /wiatrak/i.test(r.text), r.text);
    });
    phone.close();
  } finally { await g.stop(); }
}

function table(rows) {
  const cols = [['turn', 'turn'], ['ask', 'delegationToAskMs'], ['first text', 'firstTextMs'], ['first spoken', 'firstSayMs'], ['spoken on wire', 'firstSayOnWireMs'], ['done', 'doneMs'], ['Claude first text', 'claudeFirstTextMs'], ['load', 'load1'], ['tools', 'tools']];
  const cells = [cols.map(([h]) => h), ...rows.map((r) => cols.map(([, k]) => (Array.isArray(r[k]) ? r[k].join(' ') || '-' : String(r[k] ?? '-'))))];
  const w = cols.map((_, i) => Math.max(...cells.map((c) => c[i].length)));
  return cells.map((c) => c.map((x, i) => x.padEnd(w[i])).join(' | ')).join('\n');
}

async function main() {
  const started = new Date();
  const loadStart = load();
  if (!has('--no-build')) {
    const r = childProcess.spawnSync('npx', ['tsc', '-p', 'electron/tsconfig.json', '--outDir', OUT], { cwd: ROOT, encoding: 'utf8' });
    if (r.status !== 0) console.log(`tsc reported errors (files are still written):\n${r.stdout.slice(0, 1500)}`);
  }
  slowDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-e2e-slow-'));
  fake = await require(path.join(MOBILE, 'live/openai/fake-server.js')).startFakeLive({ port: FAKE_PORT });
  try {
    if ([1, 2, 3, 4, 5, 8].some(wanted)) await mainSession();
    if ([9, 10].some(wanted)) await dictationSession();
    if (wanted(6)) await silenceSession();
    if (wanted(7)) await noKeySession();
  } finally {
    await fake.close();
    fs.rmSync(slowDir, { recursive: true, force: true });
  }
  await Promise.race([Promise.all(claude.children.map((c) => c.gone)), sleep(8_000)]);
  const overall = [
    { name: 'no Claude process left behind', ok: claude.children.every((c) => c.exited) },
    ...(results.secrets === undefined ? [] : [{ name: 'no key or token in the gateway log', ok: results.secrets }, { name: 'no transcript text in the gateway log', ok: results.transcripts }]),
  ];
  for (const c of overall) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}`);
  console.log(`\nTimings in ms, counted from the delegation event. Measured under load (1/5/15 min: ${loadStart.join('/')} at start, ${load().join('/')} at end, ${os.cpus().length} cores).`);
  console.log(table(latency));
  const boots = logs.filter((l) => l.msg === 'live.brain.boot').map(({ bootMs, resume }) => ({ bootMs, resume }));
  console.log(`Claude: ${FAKE ? 'FAKE' : 'real'}, ${claude.turns} turns, boots ${boots.map((b) => `${b.bootMs} ms`).join(', ') || 'none'}`);
  const pass = results.length > 0 && results.every((r) => r.pass) && overall.every((c) => c.ok);
  const partial = FAKE || only;
  const file = path.join(partial ? os.tmpdir() : EVIDENCE, 'desktop-e2e.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({
    at: started.toISOString(), claude: FAKE ? 'fake' : 'real', pass, load: { start: loadStart, end: load(), cores: os.cpus().length, note: 'measured on a busy machine' },
    claudeTurns: claude.turns, boots, latencyMs: latency, scenarios: results, overall,
    gatewayLog: logs.filter((l) => l.msg.startsWith('live.')).map(({ at, ...l }) => ({ atMs: at - started.getTime(), ...l })),
  }, null, 2)}\n`);
  console.log(`${pass ? 'PASS' : 'FAIL'}  evidence: ${file}`);
  return pass;
}

main().then((ok) => process.exit(ok ? 0 : 1), (e) => { console.error(e); process.exit(1); });
