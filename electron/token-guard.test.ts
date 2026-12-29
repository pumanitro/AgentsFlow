import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  ALIVE_TTL_MS, CONFIRM_DELAY_MS, RECHECK_DELAYS_MS, createTokenGuard, verdictFromResponse,
  type ProbeResponse, type TokenVerdict,
} from './token-guard';

// Synthetic, shaped like the real thing so a leak check means something.
const TOKEN_A = 'sk-ant-oat01-' + 'Ab3_'.repeat(24);
const TOKEN_B = 'sk-ant-oat01-' + 'Zx9-'.repeat(24);
const UNIFIED = { 'anthropic-ratelimit-unified-status': 'rejected' };

type Step = number | ProbeResponse | Error;

/** A guard on a fake clock whose probe plays `steps` in order, repeating the last one. */
function rig(steps: Step[]) {
  const s = {
    t: Date.parse('2026-12-29T10:00:00.000Z'),
    steps: [...steps],
    probed: [] as string[],
    slept: [] as number[],
    logs: [] as Array<{ msg: string; fields: Record<string, unknown> }>,
  };
  const guard = createTokenGuard({
    probe: async (token) => {
      s.probed.push(token);
      const step = s.steps.length > 1 ? s.steps.shift()! : s.steps[0];
      if (step instanceof Error) throw step;
      return typeof step === 'number' ? { status: step, headers: {} } : step;
    },
    now: () => s.t,
    sleep: async (ms) => { s.slept.push(ms); },
    log: (msg, fields) => { s.logs.push({ msg, fields }); },
  });
  return { s, guard };
}

test('verdictFromResponse: verdict table', () => {
  const rows: Array<[string, ProbeResponse, TokenVerdict]> = [
    ['200', { status: 200, headers: {} }, 'alive'],
    ['204', { status: 204, headers: {} }, 'alive'],
    ['401', { status: 401, headers: {} }, 'dead'],
    ['401 with unified headers', { status: 401, headers: UNIFIED }, 'dead'],
    ['403', { status: 403, headers: {} }, 'unknown'],
    ['429 with unified headers', { status: 429, headers: UNIFIED }, 'alive'],
    ['429 with unified headers, other case', { status: 429, headers: { 'Anthropic-RateLimit-Unified-7d-Status': 'rejected' } }, 'alive'],
    ['429 with only an undefined unified header', { status: 429, headers: { 'anthropic-ratelimit-unified-status': undefined } }, 'unknown'],
    ['429 without unified headers', { status: 429, headers: { 'retry-after': '5' } }, 'unknown'],
    ['500', { status: 500, headers: {} }, 'unknown'],
    ['0', { status: 0, headers: {} }, 'unknown'],
  ];
  for (const [name, res, want] of rows) assert.equal(verdictFromResponse(res), want, name);
});

test('verify: 401 then 401 is dead, with exactly 2 probes and one 3,000 ms sleep', async () => {
  const { s, guard } = rig([401, 401]);
  assert.equal(await guard.verify('a', TOKEN_A), 'dead');
  assert.deepEqual(s.probed, [TOKEN_A, TOKEN_A]);
  assert.deepEqual(s.slept, [3_000]);
  assert.equal(CONFIRM_DELAY_MS, 3_000);
});

test('verify: 401 then 200 is alive', async () => {
  const { s, guard } = rig([401, 200]);
  assert.equal(await guard.verify('a', TOKEN_A), 'alive');
  assert.equal(s.probed.length, 2);
});

test('verify: 401 then a network error is unknown', async () => {
  const { guard } = rig([401, new Error('socket hang up')]);
  assert.equal(await guard.verify('a', TOKEN_A), 'unknown');
});

test('verify: a network error is unknown, after one probe', async () => {
  const { s, guard } = rig([new Error('ENOTFOUND')]);
  assert.equal(await guard.verify('a', TOKEN_A), 'unknown');
  assert.equal(s.probed.length, 1);
  assert.deepEqual(s.slept, []);
});

test('verify: never throws, even when the probe throws synchronously, sleep rejects or log throws', async () => {
  const syncThrow = createTokenGuard({ probe: () => { throw new Error('sync'); } });
  assert.equal(await syncThrow.verify('a', TOKEN_A), 'unknown');
  const badSleep = createTokenGuard({
    probe: async () => ({ status: 401, headers: {} }),
    sleep: async () => { throw new Error('sleep'); },
  });
  assert.equal(await badSleep.verify('a', TOKEN_A), 'unknown');
  const badLog = createTokenGuard({
    probe: async () => ({ status: 200, headers: {} }),
    log: () => { throw new Error('log'); },
  });
  assert.equal(await badLog.verify('a', TOKEN_A), 'alive');
});

test('verify: alive is cached for the TTL, per account and per token', async () => {
  const { s, guard } = rig([200]);
  await guard.verify('a', TOKEN_A);
  s.t += ALIVE_TTL_MS - 1;
  assert.equal(await guard.verify('a', TOKEN_A), 'alive');
  assert.equal(s.probed.length, 1, 'within the TTL: cached');
  await guard.verify('a', TOKEN_B);
  assert.equal(s.probed.length, 2, 'a different token probes again');
  await guard.verify('b', TOKEN_A);
  assert.equal(s.probed.length, 3, 'a different account probes again');
  s.t += 1;
  await guard.verify('a', TOKEN_A);
  assert.equal(s.probed.length, 4, 'TTL over: probes again');
});

test('verify: dead and unknown are not cached', async () => {
  const dead = rig([401, 401, 200]);
  assert.equal(await dead.guard.verify('a', TOKEN_A), 'dead');
  assert.equal(await dead.guard.verify('a', TOKEN_A), 'alive');
  const unknown = rig([500, 200]);
  assert.equal(await unknown.guard.verify('a', TOKEN_A), 'unknown');
  assert.equal(await unknown.guard.verify('a', TOKEN_A), 'alive');
});

test('verify: concurrent calls for the same pair share one flight', async () => {
  const { s, guard } = rig([200]);
  const got = await Promise.all([
    guard.verify('a', TOKEN_A), guard.verify('a', TOKEN_A), guard.verify('a', TOKEN_B),
  ]);
  assert.deepEqual(got, ['alive', 'alive', 'alive']);
  assert.deepEqual(s.probed, [TOKEN_A, TOKEN_B]);
});

test('forget: drops the cached verdict of that account only', async () => {
  const { s, guard } = rig([200]);
  await guard.verify('a', TOKEN_A);
  await guard.verify('b', TOKEN_B);
  guard.forget('a');
  await guard.verify('b', TOKEN_B);
  assert.equal(s.probed.length, 2);
  await guard.verify('a', TOKEN_A);
  assert.equal(s.probed.length, 3);
});

test('recheckRejected: a rejected token that answers 200 is returned as alive', async () => {
  const { s, guard } = rig([200]);
  const list = [{ accountId: 'a', token: TOKEN_A }];
  assert.deepEqual(await guard.recheckRejected(list), []);
  s.t += RECHECK_DELAYS_MS[0];
  assert.deepEqual(await guard.recheckRejected(list), ['a']);
});

test('recheckRejected: not due means no probe', async () => {
  const { s, guard } = rig([200]);
  const list = [{ accountId: 'a', token: TOKEN_A }];
  await guard.recheckRejected(list);
  s.t += RECHECK_DELAYS_MS[0] - 1;
  assert.deepEqual(await guard.recheckRejected(list), []);
  assert.equal(s.probed.length, 0);
});

test('recheckRejected: the delay ladder is 1, 5, 15, 30, 30 minutes', async () => {
  const { s, guard } = rig([500]);
  const list = [{ accountId: 'a', token: TOKEN_A }];
  const start = s.t;
  const probedAtMin: number[] = [];
  for (let min = 0; min <= 81; min++) {
    s.t = start + min * 60_000;
    const before = s.probed.length;
    assert.deepEqual(await guard.recheckRejected(list), []);
    if (s.probed.length > before) probedAtMin.push(min);
  }
  assert.deepEqual(probedAtMin, [1, 6, 21, 51, 81]);
});

test('recheckRejected: overlapping calls check a due entry once', async () => {
  const { s, guard } = rig([500]);
  const list = [{ accountId: 'a', token: TOKEN_A }];
  await guard.recheckRejected(list);
  s.t += RECHECK_DELAYS_MS[0];
  await Promise.all([guard.recheckRejected(list), guard.recheckRejected(list)]);
  assert.equal(s.probed.length, 1);
  s.t += RECHECK_DELAYS_MS[1] - 1;
  await guard.recheckRejected(list);
  assert.equal(s.probed.length, 1, 'the overlap advanced the ladder by one step only');
  s.t += 1;
  await guard.recheckRejected(list);
  assert.equal(s.probed.length, 2);
});

test('recheckRejected: an id no longer listed, or forgotten, starts over', async () => {
  for (const drop of ['unlisted', 'forget'] as const) {
    const { s, guard } = rig([500]);
    const list = [{ accountId: 'a', token: TOKEN_A }];
    await guard.recheckRejected(list);
    s.t += RECHECK_DELAYS_MS[0];
    await guard.recheckRejected(list);
    assert.equal(s.probed.length, 1, drop);
    if (drop === 'unlisted') await guard.recheckRejected([]);
    else guard.forget('a');
    s.t += RECHECK_DELAYS_MS[1];
    await guard.recheckRejected(list); // first seen again: only starts the clock
    assert.equal(s.probed.length, 1, drop);
    s.t += RECHECK_DELAYS_MS[0];
    await guard.recheckRejected(list);
    assert.equal(s.probed.length, 2, drop);
  }
});

test('recheckRejected: an alive verdict cached before the rejection does not clear it', async () => {
  const { s, guard } = rig([200, 401, 401, 200]);
  const list = [{ accountId: 'a', token: TOKEN_A }];
  assert.equal(await guard.verify('a', TOKEN_A), 'alive');
  await guard.recheckRejected(list);
  s.t += RECHECK_DELAYS_MS[0]; // still well inside ALIVE_TTL_MS
  assert.deepEqual(await guard.recheckRejected(list), []);
  assert.equal(s.probed.length, 3);
});

test('recheckRejected: a token rejected again after coming back starts at the short delay', async () => {
  const { s, guard } = rig([500, 200, 500]);
  const list = [{ accountId: 'a', token: TOKEN_A }];
  await guard.recheckRejected(list);
  s.t += RECHECK_DELAYS_MS[0];
  await guard.recheckRejected(list);
  s.t += RECHECK_DELAYS_MS[1];
  assert.deepEqual(await guard.recheckRejected(list), ['a']);
  // Rejected again an hour later, with no empty-list call in between.
  s.t += 60 * 60_000;
  await guard.recheckRejected(list);
  assert.equal(s.probed.length, 2, 'first seen again: only starts the clock');
  s.t += RECHECK_DELAYS_MS[0];
  await guard.recheckRejected(list);
  assert.equal(s.probed.length, 3);
});

test('recheckRejected: one failing probe does not hide another account that came back', async () => {
  let t = 0;
  const guard = createTokenGuard({
    probe: async (token) => {
      if (token === TOKEN_A) throw new Error('boom');
      return { status: 200, headers: {} };
    },
    now: () => t,
  });
  const list = [{ accountId: 'a', token: TOKEN_A }, { accountId: 'b', token: TOKEN_B }];
  await guard.recheckRejected(list);
  t += RECHECK_DELAYS_MS[0];
  assert.deepEqual(await guard.recheckRejected(list), ['b']);
});

test('log: account id, HTTP status and verdict only, never a token', async () => {
  // The rejection text carries the token on purpose: error text must not be logged.
  const { s, guard } = rig([200, 401, 401, new Error(`bad header ${TOKEN_A}`), 500]);
  for (let i = 0; i < 4; i++) {
    await guard.verify('a', TOKEN_A);
    guard.forget('a');
  }
  assert.deepEqual(s.logs.map((l) => l.fields), [
    { accountId: 'a', status: 200, verdict: 'alive' },
    { accountId: 'a', status: 401, verdict: 'dead' },
    { accountId: 'a', status: 0, verdict: 'unknown' },
    { accountId: 'a', status: 500, verdict: 'unknown' },
  ]);
  const text = JSON.stringify(s.logs);
  assert.equal(text.includes('sk-ant-'), false, 'a token reached the log');
});
