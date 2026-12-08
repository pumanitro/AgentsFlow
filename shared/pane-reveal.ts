// Tracks whether the file pane has been shown for the current conversation, so
// the heavy editor is built only after the user actually looked at it, and
// stays built afterwards (no reload flicker when toggling chat <-> file).
export interface PaneReveal { convId: string | null; fileShown: boolean }

export const PANE_REVEAL_INITIAL: PaneReveal = { convId: null, fileShown: false };

export function nextPaneReveal(prev: PaneReveal, convId: string | null, rightPane: 'chat' | 'file'): PaneReveal {
  if (prev.convId !== convId) return { convId, fileShown: rightPane === 'file' };
  if (rightPane === 'file' && !prev.fileShown) return { convId, fileShown: true };
  // Same object back so React skips the re-render.
  return prev;
}

export function fileEditorMounted(reveal: PaneReveal, convId: string | null, rightPane: 'chat' | 'file'): boolean {
  return rightPane === 'file' || (reveal.convId === convId && reveal.fileShown);
}
