import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { LAUNCH_WINDOW_MS, isLaunching } from './derive-state';

// 2026-12-31: a routine's launch took longer than the app's limit on a busy Mac,
// so the app killed it, showed "claude exited with code -1" and never tried again.
// These run the real launcher against a stand-in `claude` whose nth launch
// follows the nth word of FAKE_PLAN:
//   ok    = start the session and answer
//   hang  = never answer, start nothing
//   ghost = start the session, then never answer
//   fail  = refuse with a message
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-launch-'));
const bin = path.join(tmp, 'claude');
fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('fs'), path = require('path');
const calls = path.join(process.env.HOME, 'calls');
fs.appendFileSync(calls, 'x');
const n = fs.readFileSync(calls, 'utf8').length;
const step = process.env.FAKE_PLAN.split(' ')[n - 1] || 'ok';
const short = 'abcdef0' + n;
if (step === 'fail') { console.error('Workspace not trusted'); process.exit(1); }
if (step !== 'hang') {
  const dir = path.join(process.env.HOME, '.claude', 'jobs', short);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ daemonShort: short, respawnFlags: process.argv.slice(3, -1) }));
}
if (step === 'ok') console.log('backgrounded · ' + short); else setInterval(() => {}, 1000);
`, { mode: 0o755 });

const realHome = process.env.HOME;
process.env.CLAUDE_BIN = bin;
process.env.AGENTSFLOW_LAUNCH_TIMEOUT_MS = '1500';
process.env.AGENTSFLOW_LAUNCH_LOOKUP_MS = '600';

let home = '';
beforeEach(() => { home = fs.mkdtempSync(path.join(tmp, 'home-')); process.env.HOME = home; });
after(() => { process.env.HOME = realHome; fs.rmSync(tmp, { recursive: true, force: true }); });

const launches = () => fs.readFileSync(path.join(home, 'calls'), 'utf8').length;
async function launch(plan: string, mcpConfigPath: string | undefined = '/configs/conv-1.json') {
  process.env.FAKE_PLAN = plan;
  const cli = await import('./claude-cli');
  return cli.dispatchBackground({ cwd: tmp, prompt: 'p', mcpConfigPath });
}

test('a launch that hangs is tried once more', async () => {
  const r = await launch('hang ok');
  assert.equal(r.daemonShort, 'abcdef02');
  assert.equal(launches(), 2);
});

test('a launch that started its session before the limit is adopted, never run twice', async () => {
  const r = await launch('ghost ok');
  assert.equal(r.daemonShort, 'abcdef01');
  assert.equal(launches(), 1);
});

test('two hanging launches give up and say the launch timed out', async () => {
  const r = await launch('hang hang');
  assert.equal(r.daemonShort, null);
  assert.match(r.raw, /^Launch timed out: claude did not start within \d+ s \(tried twice\)/);
  assert.equal(launches(), 2);
});

test('without a config path a started session cannot be recognised, so nothing is retried', async () => {
  const r = await launch('hang ok', '');
  assert.equal(r.daemonShort, null);
  assert.match(r.raw, /^Launch timed out/);
  assert.equal(launches(), 1);
});

test('a refusal is reported in the CLI\'s own words and not retried', async () => {
  const r = await launch('fail ok');
  assert.equal(r.daemonShort, null);
  assert.match(r.raw, /Workspace not trusted/);
  assert.equal(launches(), 1);
});

test('a normal launch runs once', async () => {
  const r = await launch('ok');
  assert.equal(r.daemonShort, 'abcdef01');
  assert.equal(launches(), 1);
});

test('a chat counts as launching only while it has no session, and not forever', () => {
  const now = Date.now();
  const c = { state: 'starting', sessionId: '', daemonShort: '', createdAt: new Date(now - 60_000).toISOString() };
  assert.equal(isLaunching(c, now), true);
  assert.equal(isLaunching({ ...c, sessionId: 'abc' }, now), false);
  assert.equal(isLaunching({ ...c, state: 'error' }, now), false);
  assert.equal(isLaunching(c, now + LAUNCH_WINDOW_MS), false);   // the app quit mid-launch: let it settle
});
