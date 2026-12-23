import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BrainEvent, BrainTurn, VoiceBrain, VoiceBrainOptions } from '../contracts';
import { brainEnvironment } from '../brain-env';
import { createSpeechChunker, createVoiceBrain, VOICE_BRAIN_PROMPT } from './index';
import { fakeClaude, type FakeScript } from './fake-claude';
import { TIMINGS, type Timings } from './process';
import { createEventReader, failureReason, toolSummary, type ClaudeEvent } from './protocol';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FAST: Timings = { bootMs: 1500, interruptMs: 100, termMs: 200, killMs: 400 };

function setup(scripts: FakeScript[] = [{}], over: Partial<VoiceBrainOptions> = {}) {
  const fake = fakeClaude(...scripts);
  const logs: [string, Record<string, unknown> | undefined][] = [];
  const brain = createVoiceBrain({
    claudeBin: 'claude', cwd: '/peer', model: 'sonnet', effort: null, env: { PATH: '/bin' }, systemPrompt: 'PROMPT', idleExitMs: 60_000,
    log: (m, d) => logs.push([m, d]), spawn: fake.spawn, ...over,
  }, FAST);
  return { brain, children: fake.children, logs };
}

async function ask(brain: VoiceBrain, text: string): Promise<{ events: BrainEvent[]; text: string; isError: boolean }> {
  const events: BrainEvent[] = [];
  const r = await brain.ask(text, (e) => events.push(e)).done;
  return { events, ...r };
}
const reason = (events: BrainEvent[]) => events.flatMap((e) => (e.type === 'failed' ? [e.error] : []));

test('warm() boots once without a model turn, with the contract command line', async () => {
  const { brain, children } = setup([{}], { effort: 'low' });
  assert.equal(brain.sessionId, null);
  const [a, b] = await Promise.all([brain.warm(), brain.warm()]);
  assert.deepEqual(a, b);
  assert.deepEqual(await brain.warm(), a);
  assert.equal(children.length, 1);
  assert.equal(brain.sessionId, a.sessionId);
  assert.deepEqual(children[0].requests, []);
  assert.deepEqual(children[0].args, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--model', 'sonnet', '--permission-mode', 'bypassPermissions', '--strict-mcp-config', '--append-system-prompt', 'PROMPT', '--session-id', a.sessionId, '--effort', 'low']);
  assert.equal(children[0].options.cwd, '/peer');
  assert.deepEqual(children[0].options.env, { PATH: '/bin', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' });
  await brain.stop();
});

test('several turns run in order on one process, each with its own events', async () => {
  const { brain, children, logs } = setup([{ onUser: (t, c) => { setTimeout(() => c.answer(`re: ${t}`), 5); } }]);
  const [one, two] = await Promise.all([ask(brain, 'raz'), ask(brain, 'dwa')]);
  const three = await ask(brain, 'trzy');
  assert.deepEqual([one.text, two.text, three.text], ['re: raz', 're: dwa', 're: trzy']);
  assert.deepEqual(one.events.map((e) => e.type), ['ready', 'text', 'text', 'done']);
  assert.equal(children.length, 1);
  assert.ok(!JSON.stringify(logs).includes('raz'), 'logs must not hold what was said');
  await brain.stop();
});

test('tools are reported once with a summary, text around them stays apart, a sub-agent is not quoted', async () => {
  const { brain } = setup([{ onUser: (_t, c) => {
    c.stream({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hm' } });
    c.print({ type: 'something_new' });
    c.stdout.write('not json\n');
    c.text('Spraw', 'dzam.');
    c.tool('Bash', '{"comm', 'and": "git   status\\n', '-s"', ', "description": "x"}');
    c.stream({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'SUB' } }, 'toolu_1');
    c.tool('Odd', '{}');
    c.text('Czysto.');
    c.result({ result: 'Czysto.' });
  } }]);
  const { events, text } = await ask(brain, 'x');
  assert.deepEqual(events.filter((e) => e.type === 'tool'), [{ type: 'tool', name: 'Bash', summary: 'Bash: git status -s' }, { type: 'tool', name: 'Odd', summary: 'Odd' }]);
  assert.equal(text, 'Sprawdzam.\n\nCzysto.');
  const chunker = createSpeechChunker({ minChars: 1 });
  const beforeTool = events.slice(0, events.findIndex((e) => e.type === 'tool')).flatMap((e) => (e.type === 'text' ? chunker.push(e.delta) : []));
  assert.deepEqual(beforeTool, ['Sprawdzam.']);
  await brain.stop();
});

test('after the process dies the turn fails once and the next one resumes the session', async () => {
  const { brain, children } = setup([{ onUser: (t, c) => { if (t === 'die') { c.text('Już'); c.exit(1); } else c.answer('ok'); } }]);
  const first = await ask(brain, 'hej');
  const died = await ask(brain, 'die');
  assert.deepEqual(reason(died.events), ['Claude stopped unexpectedly.']);
  assert.deepEqual([died.isError, died.text], [true, 'Już']);
  assert.equal((await ask(brain, 'dalej')).text, 'ok');
  assert.equal(children.length, 2);
  assert.equal(children[1].args[children[1].args.indexOf('--resume') + 1], children[0].sessionId);
  assert.ok(!children[1].args.includes('--session-id'));
  assert.equal(first.isError, false);
  await brain.stop();
});

test('a remembered session Claude does not know is replaced by a fresh one', async () => {
  const { brain, children } = setup([{ dieAtStart: 'No conversation found with session ID: old' }, {}], { resumeSessionId: 'old' });
  const { sessionId } = await brain.warm();
  assert.notEqual(sessionId, 'old');
  assert.ok(children[0].args.includes('--resume') && children[1].args.includes('--session-id'));
  assert.equal((await ask(brain, 'x')).text, 'ok');
  await brain.stop();
});

test('warm() rejects when Claude dies, hangs or cannot be found, and can be tried again', async () => {
  const dead = setup([{ dieAtStart: 'boom' }, {}], { resumeSessionId: 'keep' });
  await assert.rejects(dead.brain.warm(), /stopped while starting/);
  assert.equal((await dead.brain.warm()).sessionId, 'keep');
  await dead.brain.stop();

  const hung = setup([{ silent: true }]);
  await assert.rejects(hung.brain.warm(), /did not start in time/);
  assert.deepEqual(hung.children[0].signals, ['SIGTERM']);
  await hung.brain.stop();

  const missing = setup([{}], { claudeBin: '/nonexistent/claude', cwd: os.tmpdir(), spawn });
  await assert.rejects(missing.brain.warm(), /could not be started/);
  const r = await ask(missing.brain, 'x');
  assert.deepEqual(r.events, [{ type: 'failed', error: 'Claude could not be started on the Mac.' }]);
  await missing.brain.stop();
});

test('anything but a subscription login is refused, before a model call when the login says so', async () => {
  for (const account of [{ apiKeySource: 'ANTHROPIC_API_KEY' }, { tokenSource: 'ANTHROPIC_AUTH_TOKEN' }, { apiProvider: 'bedrock' }]) {
    const { brain, children } = setup([{ account }]);
    await assert.rejects(brain.warm(), /subscription only/);
    assert.match(reason((await ask(brain, 'x')).events)[0], /subscription only/);
    assert.ok(children.every((c) => !c.requests.length && c.signals.includes('SIGTERM')));
    await brain.stop();
  }
  const { brain, children } = setup([{ apiKeySource: 'ANTHROPIC_API_KEY', onUser: () => {} }, {}]);
  const r = await ask(brain, 'x');
  assert.deepEqual(r.events.map((e) => e.type), ['failed']);
  assert.match(reason(r.events)[0], /subscription only.*API key/);
  assert.deepEqual(children[0].signals, ['SIGTERM']);
  assert.equal((await ask(brain, 'y')).text, 'ok');
  await brain.stop();
});

test('failed turns carry a short reason and never Claude\'s own text', async () => {
  const at = new Date(); at.setHours(at.getHours() + 1, 5, 0, 0);
  const cases: [FakeScript['onUser'], RegExp][] = [
    [(_t, c) => { c.print({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: at.getTime() / 1000 } }); c.result({ is_error: true, result: 'limit' }); }, new RegExp(`usage limit is reached\\. It resets at ${at.getHours()}:05\\.$`)],
    [(_t, c) => { c.print({ type: 'assistant', error: 'rate_limit' }); c.result({ is_error: true }); }, /usage limit is reached\.$/],
    [(_t, c) => { c.print({ type: 'assistant', error: 'authentication_failed' }); c.result({ is_error: true }); }, /not logged in/],
    [(_t, c) => c.result({ is_error: true, result: 'API Error: 529 overloaded SECRET' }), /overloaded right now\.$/],
    [(_t, c) => c.result({ subtype: 'error_max_turns', is_error: false, errors: ['SECRET'] }), /^Claude stopped with an error\.$/],
  ];
  for (const [onUser, want] of cases) {
    const { brain, children } = setup([{ onUser }]);
    const r = await ask(brain, 'x');
    assert.deepEqual(r.events.map((e) => e.type), ['ready', 'failed']);
    assert.match(reason(r.events)[0], want);
    await ask(brain, 'y');
    assert.equal(children.length, 1);
    await brain.stop();
  }
  assert.match(failureReason({ resetsAt: Date.now() / 1000 + 3 * 86400 }), /It resets on \w+day at/);
  const { brain } = setup([{ onUser: (_t, c) => { c.print({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning' } }); c.answer('ok'); } }]);
  assert.equal((await ask(brain, 'x')).isError, false);
  await brain.stop();
});

test('cancel() silences the turn, is not a failure, and the next request runs on the same process', async () => {
  let interrupts = 0;
  const { brain, children } = setup([{
    onUser: (t, c) => (t === 'long' ? c.text('Dawno temu') : c.answer(t)),
    onInterrupt: (c) => { interrupts += 1; c.text('late'); setTimeout(() => c.interrupted(), 5); },
  }]);
  const events: BrainEvent[] = [];
  let long!: BrainTurn;
  await new Promise<void>((started) => { long = brain.ask('long', (e) => { events.push(e); if (e.type === 'text') started(); }); });
  long.cancel(); long.cancel();
  const seen = events.length;
  assert.deepEqual(await long.done, { text: 'Dawno temu', isError: false });
  assert.equal((await ask(brain, 'next')).text, 'next');
  assert.equal(events.length, seen);
  assert.equal(interrupts, 1);
  assert.equal(children.length, 1);
  long.cancel();
  await brain.stop();
});

test('a request cancelled before Claude saw it is never sent', async () => {
  const { brain, children } = setup();
  const booting = brain.ask('a', () => assert.fail('cancelled'));
  const queued = brain.ask('b', () => assert.fail('cancelled'));
  booting.cancel(); queued.cancel();
  assert.equal((await ask(brain, 'c')).text, 'ok');
  assert.deepEqual(children[0].requests, ['c']);
  await brain.stop();
});

test('an interrupt Claude ignores ends the process; the next request resumes the session', async () => {
  const { brain, children } = setup([{ onUser: (t, c) => { if (t !== 'stuck') c.answer(t); }, onInterrupt: () => {} }]);
  const stuck = brain.ask('stuck', () => {});
  while (!children[0]?.requests.length) await sleep(5);
  stuck.cancel();
  assert.equal((await ask(brain, 'next')).text, 'next');
  assert.equal(children.length, 2);
  assert.ok(children[1].args.includes('--resume'));
  await brain.stop();
});

test('an idle brain exits by itself and comes back with --resume', async () => {
  const { brain, children } = setup([{}], { idleExitMs: 30 });
  await ask(brain, 'x');
  while (!children[0].exited) await sleep(10);
  assert.deepEqual([children[0].exited, children[0].signals], [true, []]);
  assert.equal((await ask(brain, 'y')).text, 'ok');
  assert.ok(children[1].args.includes('--resume'));
  await brain.stop();
});

test('stop() ends stdin at once, then escalates, settles every turn and refuses new ones', async () => {
  for (const [stubborn, signals] of [[undefined, []], ['eof', ['SIGTERM']], ['term', ['SIGTERM', 'SIGKILL']]] as const) {
    const { brain, children } = setup([{ stubborn, onUser: () => {} }]);
    const running = ask(brain, 'a'); const queued = ask(brain, 'b');
    while (!children[0]?.requests.length) await sleep(5);
    const stopped = brain.stop();
    assert.ok(children[0].stdin.writableEnded);
    await stopped;
    assert.ok(children[0].exited);
    assert.deepEqual(children[0].signals, signals);
    assert.deepEqual([(await running).isError, (await queued).isError], [false, false]);
    await assert.rejects(brain.warm(), /has ended/);
    assert.deepEqual((await ask(brain, 'c')).events, [{ type: 'failed', error: 'The voice session has ended.' }]);
    assert.equal(children.length, 1);
  }
  const booting = setup([{ silent: true, stubborn: 'eof' }]);
  const warm = assert.rejects(booting.brain.warm(), /starting/);
  while (!booting.children.length) await sleep(5);
  await Promise.all([warm, booting.brain.stop()]);
  assert.ok(booting.children[0].exited);
});

test('stop() leaves no real child behind, even one that ignores EOF and SIGTERM', async () => {
  const script = `process.on('SIGTERM',()=>{});process.stdin.once('data',()=>console.log(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:'initialize'}})));setInterval(()=>{},1000)`;
  let pid = 0;
  const real = ((_bin: string, _args: string[], opts: object) => { const c = spawn(process.execPath, ['-e', script], opts); pid = c.pid!; return c; }) as unknown as typeof spawn;
  const brain = createVoiceBrain({ claudeBin: 'x', cwd: os.tmpdir(), model: 'm', effort: null, env: {}, systemPrompt: '', idleExitMs: 60_000, log: () => {}, spawn: real }, { ...FAST, bootMs: 20_000 });
  await brain.warm();
  process.kill(pid, 0);
  await brain.stop();
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('protocol: lines split anywhere, U+2028 inside a line, long summaries', () => {
  const got: ClaudeEvent[] = [];
  const read = createEventReader((e) => got.push(e));
  for (const ch of '{"type":"a","result":"x\u2028y"}\n\n{"type":"b"}\n{"type":"c"') read(ch);
  assert.deepEqual(got, [{ type: 'a', result: 'x\u2028y' }, { type: 'b' }]);
  assert.equal(toolSummary('Bash', '{"command": "unfinished'), null);
  assert.equal(toolSummary('Read', '{"file_path":"/a \\"b\\".txt"}'), 'Read: /a "b".txt');
  assert.equal(toolSummary('Bash', JSON.stringify({ command: 'x'.repeat(500) }))!.length, 120);
});

test('the prompt covers what the contract asks for', () => {
  for (const re of [/read(s your text)? aloud/, /speech recognition/, /Polish or English/, /first sentence is the answer/, /three short sentences/, /No markdown/, /20 seconds/, /<task title="short title">self-contained brief<\/task>/, /tool confirmed/, /\[voice turn 7\]/, /\[tasks\]/]) assert.match(VOICE_BRAIN_PROMPT, re);
});

// Two turns on the owner's subscription: PEERSFLOW_BRAIN_REAL=1 PEERSFLOW_BRAIN_CWD=<scratch folder>
test('real Claude: two turns on one process', { skip: process.env.PEERSFLOW_BRAIN_REAL !== '1' }, async (t) => {
  const cwd = process.env.PEERSFLOW_BRAIN_CWD!;
  assert.ok(fs.existsSync(cwd));
  let pid = 0;
  const sources: unknown[] = [];
  const watched = ((bin: string, args: string[], opts: object) => {
    const c = spawn(bin, args, opts as { stdio: 'pipe' }); pid = c.pid!;
    c.stdout.setEncoding('utf8').on('data', createEventReader((e) => { if (e.subtype === 'init') sources.push(e.apiKeySource); }));
    return c;
  }) as unknown as typeof spawn;
  const brain = createVoiceBrain({
    claudeBin: path.join(os.homedir(), '.local/bin/claude'), cwd, model: 'haiku', effort: null, env: brainEnvironment(process.env),
    systemPrompt: VOICE_BRAIN_PROMPT, idleExitMs: 60_000, log: (m, d) => t.diagnostic(`${m} ${JSON.stringify(d ?? {})}`), spawn: watched,
  }, TIMINGS);
  try {
    const { bootMs } = await brain.warm();
    const one = await ask(brain, '[voice turn 1]\nUser said (speech-to-text, may contain errors): "Zapamiętaj hasło bursztyn. Ile to jest dwa plus dwa?"');
    const two = await ask(brain, '[voice turn 2]\nUser said (speech-to-text, may contain errors): "Jakie hasło ci podałem?"');
    t.diagnostic(`apiKeySource ${JSON.stringify(sources)} bootMs ${bootMs}`);
    for (const r of [one, two]) {
      assert.deepEqual(reason(r.events), []);
      const chunker = createSpeechChunker();
      const said = [...chunker.push(r.text), ...chunker.flush()];
      const done = r.events.find((e) => e.type === 'done');
      t.diagnostic(`firstTextMs ${done?.type === 'done' && done.firstTextMs} durationMs ${done?.type === 'done' && done.durationMs} spoken ${JSON.stringify(said)}`);
    }
    assert.match(one.text, /cztery|4/i);
    assert.match(two.text, /bursztyn/i);
  } finally { await brain.stop(); }
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});
