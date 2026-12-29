// Long-lived token vault against a real keychain.
//
// Safe to run: every item lives under a self-test service
// (`__setServiceForTests`), so the app's real tokens are never read or
// written. The values stored here are dummies, not credentials.

import { strict as assert } from 'node:assert';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import { __setSecurityRunnerForTests, KeychainError, realSecurityRunner } from './keychain';
import type { SecurityResult } from './keychain';
import {
  __setLoadRetryDelaysForTests,
  __setServiceForTests,
  __setTokenForTests,
  clearTokenRejected,
  forgetToken,
  hasToken,
  loadTokenCache,
  markTokenRejected,
  onTokensChanged,
  rejectedTokens,
  storeToken,
  tokenFor,
  tokenLoadPending,
  tokenRejectedReason,
} from './long-lived-token';

const TEST_SERVICE = 'Peers Flow-longlived-token-selftest';

const KILLED: SecurityResult = { code: null, killed: true, stdout: '', stderr: '' };
const NOT_FOUND: SecurityResult = { code: 44, killed: false, stdout: '', stderr: '' };
const found = (value: string): SecurityResult => ({ code: 0, killed: false, stdout: `${value}\n`, stderr: '' });
const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** The module's retry timers are unref'd, so the wait itself keeps the process alive. */
async function waitFor(cond: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > until) assert.fail(`timed out waiting for: ${what}`);
    await sleep(5);
  }
}

function keychainUsable(): boolean {
  if (process.platform !== 'darwin') return false;
  try {
    execFileSync('security', ['-h'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('long-lived token vault (keychain)', { skip: keychainUsable() ? false : 'needs macOS `security`' }, () => {
  const idA = `selftest-${randomBytes(4).toString('hex')}`;
  const idB = `selftest-${randomBytes(4).toString('hex')}`;
  const tokenA = `dummy-a-${randomBytes(8).toString('hex')}`;

  const drop = (id: string) => {
    try {
      execFileSync('security', ['delete-generic-password', '-a', id, '-s', TEST_SERVICE], { stdio: 'ignore' });
    } catch { /* already gone */ }
  };

  before(() => __setServiceForTests(TEST_SERVICE));

  after(() => {
    drop(idA);
    drop(idB);
    __setServiceForTests(null);
  });

  test('storeToken makes hasToken/tokenFor see it', async () => {
    assert.equal(hasToken(idA), false);
    await storeToken(idA, tokenA);
    assert.equal(hasToken(idA), true);
    assert.equal(tokenFor(idA), tokenA);
    assert.equal(hasToken(null), false);
    assert.equal(tokenFor(undefined), undefined);
  });

  test('a cold loadTokenCache reads stored items and tolerates missing ones', async () => {
    __setServiceForTests(TEST_SERVICE); // empties the cache
    assert.equal(hasToken(idA), false);
    await loadTokenCache([{ id: idA }, { id: idB }]);
    assert.equal(tokenFor(idA), tokenA);
    assert.equal(hasToken(idB), false);
  });

  test('markTokenRejected hides the token; storeToken clears the verdict', async () => {
    __setTokenForTests(idA, undefined);
    assert.equal(hasToken(idA), false);
    __setTokenForTests(idA, tokenA);
    assert.equal(hasToken(idA), true);
    markTokenRejected(idA, 'cleared by CLI');
    assert.equal(hasToken(idA), false);
    assert.equal(tokenFor(idA), undefined);
    assert.equal(tokenRejectedReason(idA), 'cleared by CLI');
    await storeToken(idA, tokenA);
    assert.equal(tokenRejectedReason(idA), undefined);
    assert.equal(hasToken(idA), true);
    assert.equal(tokenFor(idA), tokenA);
  });

  test('__setTokenForTests seeds the cache without the keychain', () => {
    __setTokenForTests(idB, 'seeded');
    assert.equal(tokenFor(idB), 'seeded');
    __setTokenForTests(idB, undefined);
    assert.equal(hasToken(idB), false);
  });

  test('a keychain timeout at load means "not loaded yet", and the token comes back without a restart', async () => {
    let fired = 0;
    const off = onTokensChanged(() => { fired += 1; });
    try {
      await storeToken(idA, tokenA);
      __setServiceForTests(TEST_SERVICE);
      __setSecurityRunnerForTests((args, ms) =>
        args[0] === 'find-generic-password' && args.includes(TEST_SERVICE) ? Promise.resolve(KILLED) : realSecurityRunner(args, ms));
      await loadTokenCache([{ id: idA }]);
      assert.equal(tokenLoadPending(idA), true, 'a timeout is not "no token"');
      assert.equal(hasToken(idA), false);
      assert.equal(fired, 0);

      __setSecurityRunnerForTests(null);
      __setLoadRetryDelaysForTests([10]);
      await waitFor(() => hasToken(idA), 'the retry to load the token');
      assert.equal(tokenFor(idA), tokenA);
      assert.equal(tokenLoadPending(idA), false);
      await sleep(50);
      assert.equal(fired, 1);
    } finally {
      off();
      __setSecurityRunnerForTests(null);
      __setLoadRetryDelaysForTests(null);
    }
  });

  test('forgetToken removes it from cache and keychain', async () => {
    await forgetToken(idA);
    assert.equal(hasToken(idA), false);
    __setServiceForTests(TEST_SERVICE);
    await loadTokenCache([{ id: idA }]);
    assert.equal(hasToken(idA), false);
    await forgetToken(idA); // second forget is a no-op, not a throw
  });
});

describe('long-lived token cache (injected keychain)', () => {
  const secret = 'sk-ant-oat01-' + 'Ab3_'.repeat(24);

  beforeEach(() => __setServiceForTests(TEST_SERVICE));

  afterEach(() => {
    __setSecurityRunnerForTests(null);
    __setLoadRetryDelaysForTests(null);
    __setServiceForTests(null);
  });

  test('a timeout on a reload keeps the token already in memory', async () => {
    __setTokenForTests('acc', secret);
    __setSecurityRunnerForTests(async () => KILLED);
    await loadTokenCache([{ id: 'acc' }]);
    assert.equal(tokenFor('acc'), secret);
    assert.equal(tokenLoadPending('acc'), true);
    __setServiceForTests(TEST_SERVICE);
    assert.equal(tokenLoadPending('acc'), false);
  });

  test('retries go on until the keychain answers, also when the answer is "no token"', async () => {
    let reads = 0;
    let fired = 0;
    const off = onTokensChanged(() => { fired += 1; });
    __setSecurityRunnerForTests(async () => (++reads < 4 ? KILLED : NOT_FOUND));
    __setLoadRetryDelaysForTests([1, 2]);
    try {
      await loadTokenCache([{ id: 'acc' }]);
      assert.equal(tokenLoadPending('acc'), true);
      await waitFor(() => !tokenLoadPending('acc'), 'the keychain to answer');
      assert.equal(hasToken('acc'), false);
      await sleep(30);
      assert.equal(reads, 4);
      assert.equal(fired, 1);
    } finally {
      off();
    }
  });

  test('a slow read never overwrites a token stored, or brings back one forgotten, meanwhile', async () => {
    let answer: (r: SecurityResult) => void = () => {};
    __setSecurityRunnerForTests((args) =>
      args[0] === 'find-generic-password'
        ? new Promise<SecurityResult>((resolve) => { answer = resolve; })
        : Promise.resolve({ code: 0, killed: false, stdout: '', stderr: '' }));
    let load = loadTokenCache([{ id: 'acc' }]);
    await storeToken('acc', secret);
    answer(NOT_FOUND);
    await load;
    assert.equal(tokenFor('acc'), secret);

    load = loadTokenCache([{ id: 'acc' }]);
    await forgetToken('acc');
    answer(found(secret));
    await load;
    assert.equal(hasToken('acc'), false);
  });

  test('a failing storeToken rejects without the token, and leaves the cache alone', async () => {
    __setSecurityRunnerForTests(async () => KILLED);
    await assert.rejects(storeToken('acc', secret), (err: unknown) => {
      assert.ok(err instanceof KeychainError);
      assert.equal(err.kind, 'timeout');
      assert.equal(`${err.message}\n${err.stack}`.includes(secret), false, 'the error carries the token');
      return true;
    });
    assert.equal(hasToken('acc'), false);
  });

  test('storeToken settles a pending load; forgetToken swallows a keychain that does not answer', async () => {
    __setSecurityRunnerForTests(async (args) => (args[0] === 'add-generic-password' ? found('') : KILLED));
    await loadTokenCache([{ id: 'acc' }]);
    assert.equal(tokenLoadPending('acc'), true);
    await storeToken('acc', secret);
    assert.equal(tokenLoadPending('acc'), false);
    await forgetToken('acc');
    assert.equal(hasToken('acc'), false);
  });

  test('rejectedTokens lists the refused tokens; clearTokenRejected brings one back', () => {
    let fired = 0;
    const off = onTokensChanged(() => { fired += 1; });
    __setTokenForTests('acc', secret);
    __setTokenForTests('fine', 'other');
    markTokenRejected('acc', '401');
    markTokenRejected('no-token', '401');
    assert.deepEqual(rejectedTokens(), [{ accountId: 'acc', token: secret }]);
    assert.equal(tokenFor('acc'), undefined);

    assert.equal(clearTokenRejected('acc', 'answered again'), true);
    assert.equal(tokenFor('acc'), secret);
    assert.deepEqual(rejectedTokens(), []);
    assert.equal(fired, 1);
    assert.equal(clearTokenRejected('acc', 'again'), false);
    off();
    markTokenRejected('acc', '401');
    clearTokenRejected('acc', 'unsubscribed');
    assert.equal(fired, 1);
  });
});
