// Every `security` call goes through here. Two properties the callers rely on:
//
//   • "the item is not there" and "the keychain did not answer" are different
//     results. Treating a 5 s timeout as "no credentials" is how a busy Mac used
//     to look like a signed-out one.
//   • no failure can carry a secret. Node puts the full argv, which on a write
//     includes the value, into `err.message` and `err.cmd`; those errors were
//     logged. The runner therefore never hands out the Error, only its parts.

import { execFile } from 'child_process';
import { redactSecrets } from './redact';

export type KeychainFailure = 'timeout' | 'locked' | 'error';
export interface SecurityResult { code: number | null; killed: boolean; stdout: string; stderr: string }
/** Never rejects, so argv (which carries the secret on writes) never travels in an Error. */
export type SecurityRunner = (args: readonly string[], timeoutMs: number) => Promise<SecurityResult>;

const SECURITY_BIN = '/usr/bin/security';
const MAX_BUFFER = 4 * 1024 * 1024;
const READ_TIMEOUT_MS = 5000;
const WRITE_TIMEOUT_MS = 8000;
const DELETE_TIMEOUT_MS = 5000;
const DETAIL_MAX = 200;
/** errSecItemNotFound, as `security` reports it. The only exit code that means "missing". */
const EXIT_NOT_FOUND = 44;

export const realSecurityRunner: SecurityRunner = (args, timeoutMs) =>
  new Promise((resolve) => {
    // For a process that never ran or was cut off, `code` is a name such as
    // ENOENT or ERR_CHILD_PROCESS_STDIO_MAXBUFFER. The name is safe to report;
    // the message is not.
    const notRun = (err: unknown): string => `security could not run (${String((err as { code?: unknown })?.code ?? 'unknown')})`;
    try {
      execFile(SECURITY_BIN, [...args], { timeout: timeoutMs, maxBuffer: MAX_BUFFER }, (err, stdout, stderr) => {
        if (!err) {
          resolve({ code: 0, killed: false, stdout, stderr });
          return;
        }
        const code = typeof err.code === 'number' ? err.code : null;
        const killed = err.killed === true;
        resolve({ code, killed, stdout, stderr: stderr || (code === null && !killed ? notRun(err) : '') });
      });
    } catch (err) {
      // execFile throws synchronously on an argument it cannot pass (a NUL byte),
      // with that argument quoted in the message.
      resolve({ code: null, killed: false, stdout: '', stderr: notRun(err) });
    }
  });

let runner: SecurityRunner = realSecurityRunner;
/** Tests only; null restores the real runner. */
export function __setSecurityRunnerForTests(next: SecurityRunner | null): void {
  runner = next ?? realSecurityRunner;
}

export class KeychainError extends Error {
  readonly op: 'read' | 'write' | 'delete';
  readonly kind: KeychainFailure | 'corrupt';
  /** The keychain not answering says nothing about the account; rotation.ts duck-types this. */
  readonly transient = true as const;

  constructor(op: 'read' | 'write' | 'delete', kind: KeychainFailure | 'corrupt', detail: string) {
    super(`keychain ${op} failed (${kind}): ${detail}`);
    this.name = 'KeychainError';
    this.op = op;
    this.kind = kind;
  }
}

export type KeychainRead =
  | { state: 'found'; value: string }
  | { state: 'missing' }
  | { state: 'unreadable'; kind: KeychainFailure; detail: string };
export type KeychainJsonRead =
  | { state: 'found'; json: Record<string, unknown> }
  | { state: 'missing' }
  | { state: 'unreadable'; kind: KeychainFailure | 'corrupt'; detail: string };
export interface KeychainQuery { service: string; account?: string; timeoutMs?: number }

export function classifySecurityResult(r: SecurityResult, timeoutMs: number):
  | { ok: true }
  | { ok: false; missing: true }
  | { ok: false; missing: false; kind: KeychainFailure; detail: string } {
  if (r.code === 0) return { ok: true };
  if (r.code === EXIT_NOT_FOUND) return { ok: false, missing: true };
  if (r.killed) return { ok: false, missing: false, kind: 'timeout', detail: `no answer within ${timeoutMs} ms` };
  // Redact before cutting: a token cut in half may no longer look like one.
  const detail = redactSecrets(r.stderr.trim() || `security exited with ${r.code ?? 'no code'}`).slice(0, DETAIL_MAX);
  const kind = /interaction is not allowed|locked/i.test(r.stderr) ? 'locked' : 'error';
  return { ok: false, missing: false, kind, detail };
}

/** `security -w` prints a secret with non-ASCII bytes as bare hex. Null unless `text` is even-length hex. */
export function decodeSecurityHex(text: string): string | null {
  if (text.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(text)) return null;
  return Buffer.from(text, 'hex').toString('utf8');
}

/** The raw text as `security` printed it: a non-ASCII secret comes back as hex. */
export async function readKeychainItem(q: KeychainQuery): Promise<KeychainRead> {
  const timeoutMs = q.timeoutMs ?? READ_TIMEOUT_MS;
  const accountArgs = q.account === undefined ? [] : ['-a', q.account];
  const r = await runner(['find-generic-password', ...accountArgs, '-s', q.service, '-w'], timeoutMs);
  const c = classifySecurityResult(r, timeoutMs);
  if (c.ok) {
    const value = r.stdout.replace(/\n$/, '');
    return value === '' ? { state: 'missing' } : { state: 'found', value };
  }
  if (c.missing) return { state: 'missing' };
  return { state: 'unreadable', kind: c.kind, detail: c.detail };
}

function parseObject(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    // Dropped on purpose: JSON.parse quotes the start of its input in the message.
    return null;
  }
}

export async function readKeychainJson(q: KeychainQuery): Promise<KeychainJsonRead> {
  const r = await readKeychainItem(q);
  if (r.state !== 'found') return r;
  const json = parseObject(r.value) ?? parseObject(decodeSecurityHex(r.value));
  if (json) return { state: 'found', json };
  return { state: 'unreadable', kind: 'corrupt', detail: `the stored value is not a JSON object (${r.value.length} characters)` };
}

export async function writeKeychainItem(q: { service: string; account: string; value: string; timeoutMs?: number }): Promise<void> {
  const timeoutMs = q.timeoutMs ?? WRITE_TIMEOUT_MS;
  const r = await runner(['add-generic-password', '-U', '-a', q.account, '-s', q.service, '-w', q.value], timeoutMs);
  // `security` does not echo its arguments today; if it ever does, the value still stays here.
  const stderr = q.value ? r.stderr.split(q.value).join('<redacted>') : r.stderr;
  const c = classifySecurityResult({ ...r, stderr }, timeoutMs);
  if (c.ok) return;
  if (c.missing) throw new KeychainError('write', 'error', `security exited with ${EXIT_NOT_FOUND}`);
  throw new KeychainError('write', c.kind, c.detail);
}

export async function deleteKeychainItem(q: { service: string; account: string; timeoutMs?: number }): Promise<'deleted' | 'missing'> {
  const timeoutMs = q.timeoutMs ?? DELETE_TIMEOUT_MS;
  const r = await runner(['delete-generic-password', '-a', q.account, '-s', q.service], timeoutMs);
  const c = classifySecurityResult(r, timeoutMs);
  if (c.ok) return 'deleted';
  if (c.missing) return 'missing';
  throw new KeychainError('delete', c.kind, c.detail);
}
