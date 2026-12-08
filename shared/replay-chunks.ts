/**
 * Splits a chat's saved output ("replay") into slices for separate term.write
 * calls. xterm parses one write call without yielding, so one 4 MB write froze
 * the window; between calls it yields to the page. Pure string code, no DOM.
 */
export const REPLAY_CHUNK_CHARS = 64 * 1024;

export function splitReplay(replay: string, chunkChars: number = REPLAY_CHUNK_CHARS): string[] {
  if (!replay) return [];
  const size = Number.isFinite(chunkChars) && chunkChars >= 2 ? Math.floor(chunkChars) : REPLAY_CHUNK_CHARS;
  const out: string[] = [];
  let i = 0;
  while (i < replay.length) {
    let end = Math.min(i + size, replay.length);
    // Never split an emoji's two UTF-16 halves across writes.
    if (end < replay.length) {
      const c = replay.charCodeAt(end - 1);
      const n = replay.charCodeAt(end);
      if (c >= 0xd800 && c <= 0xdbff && n >= 0xdc00 && n <= 0xdfff) end -= 1;
    }
    out.push(replay.slice(i, end));
    i = end;
  }
  return out;
}
