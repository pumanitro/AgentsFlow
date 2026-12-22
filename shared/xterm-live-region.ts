// xterm 5.3's screen-reader mode collects every printed character in a hidden
// "live region" and only stops after 21 line feeds. A full-screen program such
// as Claude Code moves the cursor instead of sending line feeds, so the text
// grows without end and the browser lays all of it out again on every update,
// which freezes the window. This puts a character limit on that collection.

/** About what xterm itself keeps for output that does have line feeds. */
export const LIVE_REGION_MAX_CHARS = 4000;

/** The two private members of xterm 5.3's AccessibilityManager this module wraps. */
export interface LiveRegionInternals {
  _handleChar: (char: string) => void;
  _clearLiveRegion: () => void;
}

const capped = new WeakSet<object>();

/**
 * Wraps `manager` so at most `maxChars` characters are collected between two clears.
 * Returns false and changes nothing when `manager` lacks either member as a function.
 * A second call on the same manager returns true and wraps nothing again.
 */
export function capLiveRegion(manager: unknown, maxChars: number = LIVE_REGION_MAX_CHARS): boolean {
  if (typeof manager !== 'object' || manager === null) return false;
  if (capped.has(manager)) return true;
  const m = manager as LiveRegionInternals;
  const handleChar = m._handleChar;
  const clearLiveRegion = m._clearLiveRegion;
  if (typeof handleChar !== 'function' || typeof clearLiveRegion !== 'function') return false;

  let collected = 0;
  m._handleChar = (char) => {
    if (collected >= maxChars) return;
    collected += char.length;
    handleChar.call(m, char);
  };
  // xterm clears on every key press and on blur, so collecting starts afresh there.
  m._clearLiveRegion = () => {
    collected = 0;
    clearLiveRegion.call(m);
  };
  capped.add(manager);
  return true;
}
