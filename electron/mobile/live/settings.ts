import type { LiveVoiceSettings } from './contracts';

// Live voice settings: environment only in this prototype. The key is not here;
// it is the gateway's existing speech key (ApiContext.sttKey).

const DEFAULT_BASE_URL = 'https://api.openai.com';

const text = (v: string | undefined, fallback: string): string => v?.trim() || fallback;

/** A number inside [min, max]; blank or not a number ⇒ the default. */
function num(v: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(v?.trim() || NaN);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

/** The API key travels to this address, so plain http is accepted for this Mac only (the stand-in server). */
function baseUrl(v: string | undefined): string {
  try {
    const u = new URL(text(v, DEFAULT_BASE_URL));
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
    if (u.protocol === 'https:' || (u.protocol === 'http:' && local)) return (u.origin + u.pathname).replace(/\/+$/, '');
  } catch { /* not a URL */ }
  return DEFAULT_BASE_URL;
}

export function readLiveSettings(env: NodeJS.ProcessEnv): LiveVoiceSettings {
  return {
    enabled: env.PEERSFLOW_LIVE?.trim() !== '0',
    baseUrl: baseUrl(env.PEERSFLOW_LIVE_BASE_URL),
    model: text(env.PEERSFLOW_LIVE_MODEL, 'gpt-live-1.2'),
    voice: text(env.PEERSFLOW_LIVE_VOICE, 'marin'),
    brainModel: text(env.PEERSFLOW_LIVE_BRAIN_MODEL, 'sonnet'),
    brainEffort: env.PEERSFLOW_LIVE_BRAIN_EFFORT?.trim() || null,
    silenceCloseSec: num(env.PEERSFLOW_LIVE_SILENCE_CLOSE_S, 120, 10, 900),
    maxSessionSec: num(env.PEERSFLOW_LIVE_MAX_SESSION_S, 1800, 60, 7200),
    dailyBudgetUsd: num(env.PEERSFLOW_LIVE_DAILY_USD, 5, 0, 1000),
    standby: env.PEERSFLOW_LIVE_STANDBY?.trim() === '1',
    settleMs: num(env.PEERSFLOW_LIVE_SETTLE_MS, 300, 0, 5000),
    brainIdleExitMs: 10 * 60_000,
    usdPerActiveMin: 0.05,
    usdPerStandbyMin: 0.02,
    logText: env.PEERSFLOW_LIVE_LOG_TEXT?.trim() === '1',
  };
}
