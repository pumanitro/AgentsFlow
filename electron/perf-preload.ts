/**
 * Preload-side sender of renderer performance reports. Preload code runs in
 * the page, so nothing here may ever throw: a perf report is never worth
 * breaking the window. No Electron import; the preload passes in ipcRenderer
 * and process.
 */
import { PERF_IPC, type ChatOpenReport, type RendererHeapSample, type RendererStallReport } from '../shared/chat-open';

export interface IpcSendLike { send(channel: string, ...args: unknown[]): void }
export interface RendererProcessLike {
  getHeapStatistics?: () => { usedHeapSize: number; totalHeapSize: number };
  getBlinkMemoryInfo?: () => { allocated: number; total: number };
}

export const HEAP_PING_MS = 60_000;

const kbToMB = (kb: number) => Math.round(kb / 1024);

export function sampleHeap(proc: RendererProcessLike): RendererHeapSample | null {
  try {
    if (typeof proc.getHeapStatistics !== 'function') return null;
    const h = proc.getHeapStatistics();
    let blinkMB: number | null = null;
    try {
      const b = proc.getBlinkMemoryInfo?.();
      if (b && typeof b.allocated === 'number') blinkMB = kbToMB(b.allocated);
    } catch { blinkMB = null; }
    return { usedMB: kbToMB(h.usedHeapSize), totalMB: kbToMB(h.totalHeapSize), blinkMB };
  } catch {
    return null;
  }
}

export interface RendererPerfApi {
  reportChatOpen(report: ChatOpenReport): void;
  reportRendererStall(report: RendererStallReport): void;
  startHeapPings(intervalMs?: number): () => void;
}

export function makeRendererPerfApi(ipc: IpcSendLike, proc: RendererProcessLike): RendererPerfApi {
  const ping = () => {
    try {
      const s = sampleHeap(proc);
      if (s) ipc.send(PERF_IPC.rendererHeap, s);
    } catch { /* never break the page over a heap ping */ }
  };
  return {
    reportChatOpen(report) {
      try { ipc.send(PERF_IPC.chatOpen, report); } catch { /* swallowed: preload must not throw */ }
    },
    reportRendererStall(report) {
      try { ipc.send(PERF_IPC.rendererStall, report); } catch { /* swallowed: preload must not throw */ }
    },
    startHeapPings(intervalMs = HEAP_PING_MS) {
      try {
        ping();
        const t = setInterval(ping, intervalMs);
        // A heap ping alone must never keep the process alive.
        (t as { unref?: () => void }).unref?.();
        return () => { try { clearInterval(t); } catch { /* ignore */ } };
      } catch {
        return () => {};
      }
    },
  };
}
