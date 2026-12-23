// One headless Claude child on pipes: boot, lines in and out, and an end that never leaves it behind.
import { spawn as nodeSpawn } from 'child_process';
import type { VoiceBrainOptions } from '../contracts';
import { claudeArgs, controlRequest, createEventReader, refuseAccount, type ClaudeEvent } from './protocol';

export interface Timings { bootMs: number; interruptMs: number; termMs: number; killMs: number }
export const TIMINGS: Timings = { bootMs: 30_000, interruptMs: 3_000, termMs: 2_000, killMs: 5_000 };
/** How long buffered output may still arrive after the child itself has exited. */
const DRAIN_MS = 500;

/** `--resume` named a session Claude has no record of, e.g. a call that was opened and closed without a question. */
export class SessionMissing extends Error { constructor() { super('No such Claude session.'); this.name = 'SessionMissing'; } }

export interface ClaudeProcess {
  readonly ready: Promise<{ bootMs: number }>;                 // booted on a subscription login, no model call made
  readonly gone: Promise<{ code: number | null }>;             // exited and output drained; never rejects
  send(line: object): void;
  end(): Promise<void>;                                        // stdin EOF, then SIGTERM, then SIGKILL
  terminate(): void;                                           // SIGTERM now, then SIGKILL
}

export function startClaude(o: VoiceBrainOptions, session: { id: string; resume: boolean }, t: Timings, onEvent: (e: ClaudeEvent) => void): ClaudeProcess {
  const startedAt = Date.now();
  const child = (o.spawn ?? nodeSpawn)(o.claudeBin, claudeArgs(o, session), {
    cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'],
    // Without this Claude may start turns of its own when a background command finishes, and leave that command behind.
    env: { ...o.env, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' },
  });
  let isGone = false;
  let spawnFailed = false;
  let stderr = '';
  const timers: NodeJS.Timeout[] = [];
  const after = (ms: number, fn: () => void): void => { if (!isGone) timers.push(setTimeout(fn, ms)); };
  const kill = (signal: NodeJS.Signals): void => { if (!isGone) child.kill(signal); };

  const gone = new Promise<{ code: number | null }>((resolve) => {
    const finish = (code: number | null): void => {
      if (isGone) return;
      isGone = true;
      timers.forEach(clearTimeout);
      resolve({ code });
    };
    child.on('error', () => { if (child.pid === undefined) { spawnFailed = true; finish(null); } });
    child.on('close', finish);
    child.on('exit', (code) => after(DRAIN_MS, () => finish(code)));
  });

  const send = (line: object): void => { if (child.stdin.writable) child.stdin.write(`${JSON.stringify(line)}\n`); };
  const terminate = (): void => { kill('SIGTERM'); after(t.killMs - t.termMs, () => kill('SIGKILL')); };

  const ready = new Promise<{ bootMs: number }>((resolve, reject) => {
    const fail = (e: Error): void => { reject(e); terminate(); };
    const bootTimer = setTimeout(() => fail(new Error('Claude did not start in time.')), t.bootMs);
    timers.push(bootTimer);
    void gone.then(() => {
      if (spawnFailed) reject(new Error('Claude could not be started on the Mac.'));
      else if (session.resume && /No conversation found/i.test(stderr)) reject(new SessionMissing());
      else reject(new Error('Claude stopped while starting.'));
    });
    const read = createEventReader((e) => {
      if (e.type === 'control_response' && e.response?.request_id === 'initialize') {
        clearTimeout(bootTimer);
        if (e.response.subtype !== 'success') { fail(new Error('Claude did not start correctly.')); return; }
        const refused = refuseAccount(e.response.response?.account);
        if (refused) { fail(new Error(refused)); return; }
        resolve({ bootMs: Date.now() - startedAt });
      } else onEvent(e);
    });
    child.stdout.setEncoding('utf8').on('data', read);
  });
  ready.catch(() => { /* reported by whoever awaits it */ });

  child.stderr.setEncoding('utf8').on('data', (d: string) => { stderr = (stderr + d).slice(-4000); });
  child.stdin.on('error', () => { /* the child is gone; `gone` reports it */ });
  send(controlRequest('initialize', 'initialize'));

  return {
    ready, gone, send, terminate,
    async end() {
      child.stdin.end();
      after(t.termMs, () => kill('SIGTERM'));
      after(t.killMs, () => kill('SIGKILL'));
      await gone;
    },
  };
}
