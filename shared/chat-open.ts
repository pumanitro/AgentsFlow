/**
 * Renderer → main performance reports: how long a chat took to open, how much
 * memory the page's JS holds, and UI-thread tasks long enough to be felt.
 * Main logs them (electron/renderer-perf.ts). Nothing here touches Electron or
 * the DOM, so both sides and the tests can import it.
 */
export const PERF_IPC = {
  chatOpen: 'perf:chatOpen',
  rendererHeap: 'perf:rendererHeap',
  rendererStall: 'perf:rendererStall',
} as const;

/** How long the renderer waits for a freshly attached chat's first output before reporting without it. */
export const FIRST_DATA_WAIT_MS = 10_000;

/** One finished chat open, measured in the renderer. Durations are whole milliseconds. */
export interface ChatOpenReport {
  conversationId: string;
  importMs: number;            // loading the xterm modules
  attachMs: number;            // the term:attach round trip to main
  replayBytes: number;         // length of the replay string main returned (0 = none)
  replayChunks: number;        // term.write calls the replay was split into
  replayMs: number;            // first replay slice written → last slice parsed (0 = no replay)
  firstDataMs: number | null;  // attach resolved → first live PTY output; null = none within FIRST_DATA_WAIT_MS
  totalMs: number;             // terminal effect start → replay parsed (attach resolved when no replay)
}

/** performance.now() readings taken along one chat open. */
export interface ChatOpenMarks {
  start: number;
  imported: number;
  attachStart: number;
  attachEnd: number;
  replayStart: number | null;
  replayEnd: number | null;
  firstData: number | null;
}

export function chatOpenReport(conversationId: string, m: ChatOpenMarks, replayBytes: number, replayChunks: number): ChatOpenReport {
  const span = (from: number, to: number) => Math.max(0, Math.round(to - from));
  const replayed = m.replayStart !== null && m.replayEnd !== null;
  return {
    conversationId,
    importMs: span(m.start, m.imported),
    attachMs: span(m.attachStart, m.attachEnd),
    replayBytes,
    replayChunks,
    replayMs: replayed ? span(m.replayStart as number, m.replayEnd as number) : 0,
    firstDataMs: m.firstData === null ? null : span(m.attachEnd, m.firstData),
    totalMs: span(m.start, replayed ? (m.replayEnd as number) : m.attachEnd),
  };
}

/** The page's JS memory, sampled in the preload. Megabytes. */
export interface RendererHeapSample {
  usedMB: number;          // V8 heap in use
  totalMB: number;         // V8 heap reserved
  blinkMB: number | null;  // Blink (DOM) allocations; null when unavailable
}

/** A renderer UI-thread task long enough to be felt as a freeze. */
export interface RendererStallReport {
  ms: number;
  route: string;   // location.pathname when it happened, e.g. "/session/"
}
