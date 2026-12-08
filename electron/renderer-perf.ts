/**
 * Main-side intake of renderer performance reports. The main process cannot
 * see inside the window's renderer, so the preload sends these numbers over
 * IPC; this module checks them (they come from another process) and turns them
 * into log lines and perf records. No Electron import, so it is unit-testable.
 */
import * as perf from './perf';
import type { ChatOpenReport, RendererHeapSample, RendererStallReport } from '../shared/chat-open';

export interface ProcMetricLike { pid: number; type: string; memory?: { workingSetSize?: number } }
export interface RendererPids { page?: number | null; devtools?: number | null }
export interface RendererMemStats { pageRssMB: number | null; devtoolsRssMB: number | null; otherRendererRssMB: number }

const kbToMB = (kb: number) => Math.round(kb / 1024);

export function rendererMemStats(metrics: ProcMetricLike[], pids: RendererPids): RendererMemStats {
  let page: number | null = null;
  let devtools: number | null = null;
  let other = 0;
  for (const m of metrics) {
    // Only 'Tab' processes are renderers; Browser/GPU/Utility are not the page.
    if (m.type !== 'Tab') continue;
    const kb = m.memory?.workingSetSize ?? 0;
    if (pids.page != null && m.pid === pids.page) page = kbToMB(kb);
    else if (pids.devtools != null && m.pid === pids.devtools) devtools = kbToMB(kb);
    else other += kb;
  }
  return { pageRssMB: page, devtoolsRssMB: devtools, otherRendererRssMB: kbToMB(other) };
}

export const HEAP_SAMPLE_MAX_AGE_MS = 180_000;

const MAX_DURATION = 600_000;
const MAX_MB = 65_536;

function isPlain(raw: unknown): raw is Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const proto = Object.getPrototypeOf(raw);
  return proto === Object.prototype || proto === null;
}

// Returns undefined when the value is not a finite number, so callers can reject.
function num(v: unknown, max: number): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  return Math.min(max, Math.max(0, Math.round(v)));
}
// null stays null; anything else must be a finite number.
function numOrNull(v: unknown, max: number): number | null | undefined {
  return v === null ? null : num(v, max);
}

export function sanitizeChatOpenReport(raw: unknown): ChatOpenReport | null {
  if (!isPlain(raw)) return null;
  const id = raw.conversationId;
  if (typeof id !== 'string' || id.length === 0 || id.length > 100) return null;
  const importMs = num(raw.importMs, MAX_DURATION);
  const attachMs = num(raw.attachMs, MAX_DURATION);
  const replayBytes = num(raw.replayBytes, 67_108_864);
  const replayChunks = num(raw.replayChunks, 100_000);
  const replayMs = num(raw.replayMs, MAX_DURATION);
  const firstDataMs = numOrNull(raw.firstDataMs, MAX_DURATION);
  const totalMs = num(raw.totalMs, MAX_DURATION);
  if (importMs === undefined || attachMs === undefined || replayBytes === undefined || replayChunks === undefined
    || replayMs === undefined || firstDataMs === undefined || totalMs === undefined) return null;
  return { conversationId: id, importMs, attachMs, replayBytes, replayChunks, replayMs, firstDataMs, totalMs };
}

export function sanitizeHeapSample(raw: unknown): RendererHeapSample | null {
  if (!isPlain(raw)) return null;
  const usedMB = num(raw.usedMB, MAX_MB);
  const totalMB = num(raw.totalMB, MAX_MB);
  const blinkMB = numOrNull(raw.blinkMB, MAX_MB);
  if (usedMB === undefined || totalMB === undefined || blinkMB === undefined) return null;
  return { usedMB, totalMB, blinkMB };
}

export function sanitizeStallReport(raw: unknown): RendererStallReport | null {
  if (!isPlain(raw)) return null;
  const ms = num(raw.ms, MAX_DURATION);
  if (ms === undefined) return null;
  const route = typeof raw.route === 'string' ? raw.route.slice(0, 80) : '?';
  return { ms, route };
}

export function noteChatOpen(raw: unknown, peerOf?: (conversationId: string) => string | undefined): ChatOpenReport | null {
  const report = sanitizeChatOpenReport(raw);
  if (!report) return null;
  let peer: string | undefined;
  // Peer lookup is attribution only; a failure there must not lose the measurement.
  try { peer = peerOf?.(report.conversationId); } catch { peer = undefined; }
  console.log('[agentsflow][perf] chat-open', { ...report, ...(peer ? { peer } : {}), pageHeapMB: rendererHeapStats().pageHeapMB });
  perf.record('chat:open', report.totalMs, peer);
  if (report.replayBytes > 0) perf.record('chat:replay', report.replayMs, peer);
  if (report.firstDataMs !== null) perf.record('chat:firstData', report.firstDataMs, peer);
  return report;
}

let lastHeap: { sample: RendererHeapSample; at: number } | null = null;

export function noteRendererHeap(raw: unknown, now: number = Date.now()): void {
  const sample = sanitizeHeapSample(raw);
  if (sample) lastHeap = { sample, at: now };
}

export function noteRendererStall(raw: unknown): RendererStallReport | null {
  const r = sanitizeStallReport(raw);
  if (!r) return null;
  perf.record('renderer:longtask', r.ms, r.route);
  return r;
}

export function rendererHeapStats(now: number = Date.now()): { pageHeapMB: number | null; pageBlinkMB: number | null } {
  // A stale sample would describe a page that may since have grown or been reloaded.
  if (!lastHeap || now - lastHeap.at > HEAP_SAMPLE_MAX_AGE_MS) return { pageHeapMB: null, pageBlinkMB: null };
  return { pageHeapMB: lastHeap.sample.usedMB, pageBlinkMB: lastHeap.sample.blinkMB };
}

export function resetRendererPerfForTest(): void {
  lastHeap = null;
}
