import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readLiveSettings } from './settings';

test('an empty environment gives the documented defaults', () => {
  assert.deepEqual(readLiveSettings({}), {
    enabled: true, baseUrl: 'https://api.openai.com', model: 'gpt-live-1.2', voice: 'marin', brainModel: 'sonnet', brainEffort: null,
    silenceCloseSec: 120, maxSessionSec: 1800, dailyBudgetUsd: 5, standby: false, settleMs: 300,
    brainIdleExitMs: 600_000, usdPerActiveMin: 0.05, usdPerStandbyMin: 0.02, logText: false,
  });
});

test('every variable is read', () => {
  const s = readLiveSettings({
    PEERSFLOW_LIVE: '0', PEERSFLOW_LIVE_BASE_URL: 'http://127.0.0.1:47890/', PEERSFLOW_LIVE_MODEL: 'm', PEERSFLOW_LIVE_VOICE: 'v',
    PEERSFLOW_LIVE_BRAIN_MODEL: 'haiku', PEERSFLOW_LIVE_BRAIN_EFFORT: 'low', PEERSFLOW_LIVE_SILENCE_CLOSE_S: '10',
    PEERSFLOW_LIVE_MAX_SESSION_S: '60', PEERSFLOW_LIVE_DAILY_USD: '0', PEERSFLOW_LIVE_STANDBY: '1', PEERSFLOW_LIVE_SETTLE_MS: '0',
    PEERSFLOW_LIVE_LOG_TEXT: '1',
  });
  assert.deepEqual(
    [s.enabled, s.baseUrl, s.model, s.voice, s.brainModel, s.brainEffort, s.silenceCloseSec, s.maxSessionSec, s.dailyBudgetUsd, s.standby, s.settleMs, s.logText],
    [false, 'http://127.0.0.1:47890', 'm', 'v', 'haiku', 'low', 10, 60, 0, true, 0, true],
  );
});

test('numbers are clamped to their range; blanks and junk fall back', () => {
  const at = (v: string) => readLiveSettings({ PEERSFLOW_LIVE_SILENCE_CLOSE_S: v, PEERSFLOW_LIVE_MAX_SESSION_S: v });
  assert.deepEqual([at('1').silenceCloseSec, at('1').maxSessionSec], [10, 60]);
  assert.deepEqual([at('99999').silenceCloseSec, at('99999').maxSessionSec], [900, 7200]);
  for (const v of ['', ' ', 'abc']) assert.deepEqual([at(v).silenceCloseSec, at(v).maxSessionSec], [120, 1800]);
});

test('the key is never pointed at a plain-http address off this Mac', () => {
  for (const v of ['http://example.com', 'ftp://127.0.0.1', 'nonsense']) {
    assert.equal(readLiveSettings({ PEERSFLOW_LIVE_BASE_URL: v }).baseUrl, 'https://api.openai.com');
  }
});
