// What the meter reader makes of a keychain that has no credentials to give.
//
// Injected `security` runner only, and never a credential in an answer: with
// one, the reader would go on to open a socket.

import { strict as assert } from 'node:assert';
import { after, afterEach, before, test } from 'node:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { __setSecurityRunnerForTests } from './keychain';
import type { SecurityResult } from './keychain';
import { getUsage, getUsageForService, resetUsageCache } from './usage';

const KILLED: SecurityResult = { code: null, killed: true, stdout: '', stderr: '' };
const NOT_FOUND: SecurityResult = { code: 44, killed: false, stdout: '', stderr: '' };
const SERVICE = 'Peers Flow-usage-selftest';

function answerWith(result: SecurityResult): { calls: string[][] } {
  const seen = { calls: [] as string[][] };
  __setSecurityRunnerForTests(async (args) => {
    seen.calls.push([...args]);
    return result;
  });
  return seen;
}

// The main slot also looks for ~/.claude/.credentials.json; an empty home keeps
// a real one out of the test.
const realHome = process.env.HOME;
let home = '';
before(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-keychain-'));
  process.env.HOME = home;
});
after(() => {
  if (realHome === undefined) delete process.env.HOME;
  else process.env.HOME = realHome;
  fs.rmdirSync(home);
});
afterEach(() => {
  __setSecurityRunnerForTests(null);
  resetUsageCache();
});

const opts = { skip: process.platform === 'darwin' ? false : 'the keychain is read on macOS only' };

test('a killed read is a network failure, not a signed-out account, and the next call reads again', opts, async () => {
  const seen = answerWith(KILLED);
  const first = await getUsageForService(SERVICE);
  assert.equal(first.ok, false);
  assert.equal(!first.ok && first.reason, 'network');
  assert.match(first.ok ? '' : first.error, /^Keychain did not answer \(/);
  await getUsageForService(SERVICE);
  assert.equal(seen.calls.length, 2, 'the failure must not be cached');
  assert.deepEqual(seen.calls[0], ['find-generic-password', '-s', SERVICE, '-w']);
});

test('exit 44 is no-auth, and is cached', opts, async () => {
  const seen = answerWith(NOT_FOUND);
  const first = await getUsageForService(SERVICE);
  assert.equal(!first.ok && first.reason, 'no-auth');
  await getUsageForService(SERVICE);
  assert.equal(seen.calls.length, 1);
});

test('the main slot tells the two apart as well', opts, async () => {
  assert.equal(os.homedir(), home);
  answerWith(KILLED);
  const killed = await getUsage();
  assert.equal(!killed.ok && killed.reason, 'network');
  answerWith(NOT_FOUND);
  const missing = await getUsage();
  assert.equal(!missing.ok && missing.reason, 'no-auth');
});
