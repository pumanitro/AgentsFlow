import { strict as assert } from 'node:assert';
import { after, afterEach, describe, test } from 'node:test';
import { execFile } from 'child_process';
import {
  KeychainError, __setSecurityRunnerForTests, classifySecurityResult, decodeSecurityHex, deleteKeychainItem,
  readKeychainItem, readKeychainJson, realSecurityRunner, writeKeychainItem,
} from './keychain';
import type { SecurityResult } from './keychain';

// Synthetic. The real-keychain cases use an account and services no app reads.
const TOKEN = 'sk-ant-oat01-' + 'Ab3_'.repeat(24);
const ACCOUNT = 'agentsflow-selftest';
const SERVICE = 'Peers Flow-keychain-selftest';
const HEX = '7b226b223a227a61c5bcc3b3c582c48720e2809420c397227d';

const result = (r: Partial<SecurityResult>): SecurityResult => ({ code: 0, killed: false, stdout: '', stderr: '', ...r });
const answer = (r: Partial<SecurityResult>) => {
  const calls: Array<{ args: readonly string[]; timeoutMs: number }> = [];
  __setSecurityRunnerForTests(async (args, timeoutMs) => {
    calls.push({ args, timeoutMs });
    return result(r);
  });
  return calls;
};

afterEach(() => __setSecurityRunnerForTests(null));

describe('classifySecurityResult', () => {
  const kindOf = (r: Partial<SecurityResult>): string => {
    const c = classifySecurityResult(result(r), 5000);
    return c.ok ? 'ok' : c.missing ? 'missing' : c.kind;
  };
  const table: Array<[string, Partial<SecurityResult>, string]> = [
    ['exit 0', { code: 0 }, 'ok'],
    ['exit 44', { code: 44, stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.' }, 'missing'],
    ['killed', { code: null, killed: true }, 'timeout'],
    ['interaction not allowed', { code: 36, stderr: 'security: SecKeychainItemCopyContent: User interaction is not allowed.' }, 'locked'],
    ['locked keychain', { code: 152, stderr: 'The keychain is LOCKED.' }, 'locked'],
    ['any other exit', { code: 1, stderr: 'boom' }, 'error'],
    ['never ran', { code: null, stderr: 'security could not run (ENOENT)' }, 'error'],
  ];
  for (const [name, r, want] of table) test(`${name} is ${want}`, () => assert.equal(kindOf(r), want));

  test('detail is redacted before it is cut to 200 characters', () => {
    const c = classifySecurityResult(result({ code: 1, stderr: 'x'.repeat(180) + ' ' + TOKEN }), 5000);
    assert.ok(!c.ok && !c.missing);
    assert.ok(c.detail.length <= 200);
    assert.ok(!c.detail.includes('sk-ant-'));
  });

  test('a failure without stderr still says something', () => {
    const c = classifySecurityResult(result({ code: 7 }), 5000);
    assert.ok(!c.ok && !c.missing);
    assert.match(c.detail, /7/);
  });
});

test('decodeSecurityHex accepts even-length hex only', () => {
  assert.equal(decodeSecurityHex(HEX), '{"k":"zażółć — ×"}');
  assert.equal(decodeSecurityHex(HEX.slice(1)), null);
  assert.equal(decodeSecurityHex('{"k":1}x'), null);
  assert.equal(decodeSecurityHex(''), null);
});

describe('reads', () => {
  test('argv and timeouts', async () => {
    const calls = answer({ stdout: 'v\n' });
    await readKeychainItem({ service: 'S', account: 'A' });
    await readKeychainItem({ service: 'S', timeoutMs: 10 });
    assert.deepEqual(calls, [
      { args: ['find-generic-password', '-a', 'A', '-s', 'S', '-w'], timeoutMs: 5000 },
      { args: ['find-generic-password', '-s', 'S', '-w'], timeoutMs: 10 },
    ]);
  });

  test('exactly one trailing newline is dropped and hex stays raw', async () => {
    answer({ stdout: ' v \n\n' });
    assert.deepEqual(await readKeychainItem({ service: 'S' }), { state: 'found', value: ' v \n' });
    answer({ stdout: HEX + '\n' });
    assert.deepEqual(await readKeychainItem({ service: 'S' }), { state: 'found', value: HEX });
  });

  test('an empty value and exit 44 are missing', async () => {
    answer({ stdout: '\n' });
    assert.deepEqual(await readKeychainItem({ service: 'S' }), { state: 'missing' });
    answer({ code: 44 });
    assert.deepEqual(await readKeychainJson({ service: 'S' }), { state: 'missing' });
  });

  test('a timeout is unreadable, not missing', async () => {
    answer({ code: null, killed: true });
    for (const r of [await readKeychainItem({ service: 'S' }), await readKeychainJson({ service: 'S' })]) {
      assert.equal(r.state, 'unreadable');
      assert.equal(r.state === 'unreadable' && r.kind, 'timeout');
    }
  });

  test('JSON is read plain or hex-encoded', async () => {
    answer({ stdout: '{"k":1}\n' });
    assert.deepEqual(await readKeychainJson({ service: 'S' }), { state: 'found', json: { k: 1 } });
    answer({ stdout: HEX + '\n' });
    assert.deepEqual(await readKeychainJson({ service: 'S' }), { state: 'found', json: { k: 'zażółć — ×' } });
  });

  test('a value that is not a JSON object is corrupt, and is not quoted', async () => {
    for (const stdout of [`{"accessToken":"${TOKEN}"`, 'hunter2-secret', '[1]', 'null', '12', 'ff00']) {
      answer({ stdout: stdout + '\n' });
      const r = await readKeychainJson({ service: 'S' });
      assert.equal(r.state, 'unreadable', `state for a ${stdout.length}-character value`);
      assert.ok(r.state === 'unreadable' && r.kind === 'corrupt');
      assert.ok(!/sk-ant|hunter2|accessToken/.test(r.detail));
    }
  });
});

describe('writes and deletes', () => {
  test('argv and timeouts', async () => {
    const calls = answer({});
    await writeKeychainItem({ service: 'S', account: 'A', value: 'V' });
    assert.equal(await deleteKeychainItem({ service: 'S', account: 'A' }), 'deleted');
    assert.deepEqual(calls, [
      { args: ['add-generic-password', '-U', '-a', 'A', '-s', 'S', '-w', 'V'], timeoutMs: 8000 },
      { args: ['delete-generic-password', '-a', 'A', '-s', 'S'], timeoutMs: 5000 },
    ]);
    answer({ code: 44 });
    assert.equal(await deleteKeychainItem({ service: 'S', account: 'A' }), 'missing');
  });

  test('failures are transient KeychainErrors', async () => {
    answer({ code: null, killed: true });
    await assert.rejects(deleteKeychainItem({ service: 'S', account: 'A' }), (e: unknown) => {
      assert.ok(e instanceof KeychainError);
      assert.deepEqual([e.op, e.kind, e.transient], ['delete', 'timeout', true]);
      assert.equal(e.message, 'keychain delete failed (timeout): no answer within 5000 ms');
      return true;
    });
    answer({ code: 44 });
    await assert.rejects(writeKeychainItem({ service: 'S', account: 'A', value: 'V' }), KeychainError);
  });

  test('a value echoed on stderr is removed even when it does not look like a token', async () => {
    answer({ code: 1, stderr: 'bad argument: hunter2-secret' });
    await assert.rejects(writeKeychainItem({ service: 'S', account: 'A', value: 'hunter2-secret' }), (e: unknown) => {
      assert.ok(e instanceof KeychainError && !String(e.stack).includes('hunter2'));
      return true;
    });
  });
});

describe('real /usr/bin/security', { skip: process.platform === 'darwin' ? false : 'needs macOS `security`' }, () => {
  after(async () => {
    await deleteKeychainItem({ service: SERVICE, account: ACCOUNT });
  });

  const value = JSON.stringify({ claudeAiOauth: { accessToken: TOKEN } });
  const assertClean = (e: unknown): true => {
    const text = `${(e as Error).message}\n${(e as Error).stack}\n${JSON.stringify(e)}`;
    // Booleans, so a failure here cannot print the text it is about.
    assert.equal(text.includes(TOKEN), false, 'the error carries the secret');
    assert.equal(text.includes('add-generic-password'), false, 'the error carries argv');
    return true;
  };

  test('control: a plain execFile failure does carry the secret', async () => {
    const err = await new Promise<Error | null>((resolve) => {
      execFile('/usr/bin/security', ['add-generic-password', '-U', '-a', ACCOUNT, '-s', SERVICE, '-w', value], { timeout: 1 }, (e) => resolve(e));
    });
    assert.ok(err?.message.includes(TOKEN));
  });

  test('a failed keychain write never carries the secret', async () => {
    // 1 ms is less than a process start, so this is the real timeout path.
    await assert.rejects(writeKeychainItem({ service: SERVICE, account: ACCOUNT, value, timeoutMs: 1 }), assertClean);
    // A NUL byte makes execFile throw synchronously, quoting the argument.
    await assert.rejects(writeKeychainItem({ service: SERVICE, account: ACCOUNT, value: value + '\0' }), assertClean);
  });

  test('the runner resolves with killed set on a timeout', async () => {
    const r = await realSecurityRunner(['find-generic-password', '-a', ACCOUNT, '-s', SERVICE, '-w'], 1);
    assert.deepEqual([r.code, r.killed], [null, true]);
  });

  test('round trip, ASCII and non-ASCII', async () => {
    const q = { service: SERVICE, account: ACCOUNT };
    for (const json of [{ k: 'plain' }, { k: 'zażółć — ×' }]) {
      await writeKeychainItem({ ...q, value: JSON.stringify(json) });
      assert.deepEqual(await readKeychainJson(q), { state: 'found', json });
    }
    assert.equal(await deleteKeychainItem(q), 'deleted');
    assert.deepEqual(await readKeychainJson(q), { state: 'missing' });
    assert.equal(await deleteKeychainItem(q), 'missing');
  });
});
