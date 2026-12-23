#!/usr/bin/env node
'use strict';
// The isolated Peers Flow instance of the phone run: own userData, ports, pid file and log; compiled into .dist-scoped/e2e.
// The offscreen wrapper, the seeding and the scratch peers come from scripts/mobile-e2e. The live app is never touched.
//   node launch.cjs seed | start [--no-key] | stop | kill
// `stop` quits the app (SIGTERM, then SIGKILL after 15 s) and its Codex servers; `kill` acts out a crash (SIGKILL at once).
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const C = require('../../mobile-e2e/config');
const ROOT = path.join(C.PF_REPO, '.dist-scoped/e2e');
// PF_DIST_ROOT from the environment is ignored on purpose: mobile-e2e/env.sh sets it to the live app's dist/.
Object.assign(C, {
  PF_PORT: Number(process.env.PF_PORT || 47842), PF_SIDE: Number(process.env.PF_SIDE || 47852),
  PF_DIST_ROOT: path.join(ROOT, 'dist'), PF_USERDATA: path.join(ROOT, 'userdata'),
  PF_PIDFILE: path.join(ROOT, 'app.pid'), PF_LOG: path.join(ROOT, 'app.log'),
});
const LIVE_BASE_URL = process.env.PEERSFLOW_LIVE_BASE_URL || 'http://127.0.0.1:47890';
const ELECTRON = path.join(C.PF_REPO, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
const WRAPPER = path.join(C.PF_E2E, 'wrapper.js');
const READY_MS = 180_000;   // generous: the machine is often heavily loaded

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** The recorded pid, only while it really is this instance. */
function running() {
  let pid;
  try { pid = Number(fs.readFileSync(C.PF_PIDFILE, 'utf8')); } catch { return null; }
  if (!(pid > 1) || !alive(pid)) return null;
  const command = execFileSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  if (!command.includes(WRAPPER)) throw new Error(`pid ${pid} is not the isolated instance; not touching it`);
  return pid;
}

/** The Codex servers of this instance. They run detached and outlive it; the live app's has another socket path. */
function codexServers() {
  const socket = ` app-server --listen unix://${C.PF_USERDATA}/`;
  const codex = /^\s*\d+ (\S*node )?\S*\/codex(\.js)? app-server /;   // not a shell that only mentions the path
  return execFileSync('/bin/ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n')
    .filter((line) => codex.test(line) && line.includes(socket)).map((line) => parseInt(line, 10));
}

async function stopCodexServers() {
  const pids = codexServers();
  const send = (signal) => { for (const pid of codexServers()) try { process.kill(pid, signal); } catch { /* gone already */ } };
  if (!pids.length) return;
  send('SIGTERM');
  for (let i = 0; i < 25 && codexServers().length; i++) await sleep(200);
  send('SIGKILL');
  console.log(`stopped its Codex servers (${pids.join(' ')})`);
}

function cleanEnv(withKey) {
  // Nothing of the calling chat or of the live app may reach the isolated instance.
  const drop = /^(CLAUDE|AI_AGENT|PEERSFLOW_|AGENTSFLOW_|OPENAI_|ANTHROPIC_|npm_|ELECTRON_|INIT_CWD|NODE_ENV|NODE_OPTIONS|TERM_PROGRAM)/;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !drop.test(k)));
  const rest = (env.PATH || '').split(':').filter((p) => p && !p.includes('node_modules/.bin'));
  return {
    ...env,
    PATH: [path.join(os.homedir(), '.local/bin'), path.dirname(process.execPath), ...rest].join(':'),
    NODE_ENV: 'production', PF_DIST_ROOT: C.PF_DIST_ROOT, PF_SIDE_PORT: String(C.PF_SIDE), AGENTSFLOW_USER_DATA: C.PF_USERDATA,
    PEERSFLOW_HOOKGUARDS: '0', PEERSFLOW_WISPR_LEARNER: '0',
    PEERSFLOW_MOBILE_DEV: '1', PEERSFLOW_MOBILE_PORT: String(C.PF_PORT), PEERSFLOW_LIVE_BASE_URL: LIVE_BASE_URL,
    ...(withKey ? { PEERSFLOW_MOBILE_STT_KEY: 'sk-standin' } : {}),
  };
}

const portBusy = (port) => new Promise((resolve) => {
  const s = net.connect({ host: '127.0.0.1', port });
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('error', () => resolve(false));
});

const ok = (method, url) => new Promise((resolve) => {
  const req = http.request(url, { method, timeout: 5000 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
  req.on('timeout', () => req.destroy());
  req.on('error', () => resolve(false));
  req.end();
});

async function start(withKey) {
  if (running()) throw new Error('already running');
  for (const port of [C.PF_PORT, C.PF_SIDE]) if (await portBusy(port)) throw new Error(`port ${port} is in use by something else`);
  const out = fs.openSync(C.PF_LOG, 'a');
  fs.writeSync(out, `\n===== launch ${new Date().toISOString()} key=${withKey} =====\n`);
  const child = spawn(ELECTRON, [WRAPPER], { detached: true, stdio: ['ignore', out, out], env: cleanEnv(withKey), cwd: ROOT });
  child.unref();
  fs.writeFileSync(C.PF_PIDFILE, String(child.pid));
  const from = Date.now();
  while (Date.now() - from < READY_MS) {
    if (await ok('GET', `http://127.0.0.1:${C.PF_SIDE}/info`) && await ok('POST', `http://127.0.0.1:${C.PF_PORT}/api/v1/dev/pair-code`)) {
      console.log(`isolated instance ready: pid ${child.pid}, ${Date.now() - from} ms`);
      return;
    }
    if (!alive(child.pid)) break;
    await sleep(500);
  }
  throw new Error(`the isolated instance did not come up, see ${C.PF_LOG}`);
}

async function stop(crash) {
  const pid = running();
  if (pid) {
    process.kill(pid, crash ? 'SIGKILL' : 'SIGTERM');
    for (let i = 0; i < 75 && alive(pid); i++) await sleep(200);
    if (alive(pid)) { console.log('still running after 15 s: SIGKILL'); process.kill(pid, 'SIGKILL'); await sleep(500); }
  }
  fs.rmSync(C.PF_PIDFILE, { force: true });
  if (!crash) await stopCodexServers();
  console.log(pid ? `isolated instance ${pid} ${crash ? 'killed' : 'stopped'}` : 'isolated instance was not running');
}

const [command, option] = process.argv.slice(2);
const run = {
  seed: async () => {   // always from scratch
    if (running()) throw new Error('still running');
    fs.rmSync(path.join(ROOT, 'userdata'), { recursive: true, force: true });
    fs.mkdirSync(ROOT, { recursive: true });
    require('../../mobile-e2e/seed-store.js'); },
  start: () => start(option !== '--no-key'), stop: () => stop(false), kill: () => stop(true),
}[command];
if (!run) { console.error('usage: launch.cjs seed | start [--no-key] | stop | kill'); process.exit(2); }
run().catch((e) => { console.error(`launch.cjs ${command}: ${e.message}`); process.exit(1); });
