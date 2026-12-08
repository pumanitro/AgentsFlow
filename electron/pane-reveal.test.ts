import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PANE_REVEAL_INITIAL, fileEditorMounted, nextPaneReveal } from '../shared/pane-reveal';

test('editor waits until the file pane is shown, then stays', () => {
  let r = nextPaneReveal(PANE_REVEAL_INITIAL, 'a', 'chat');
  assert.equal(fileEditorMounted(r, 'a', 'chat'), false);
  r = nextPaneReveal(r, 'a', 'file');
  assert.equal(fileEditorMounted(r, 'a', 'file'), true);
  r = nextPaneReveal(r, 'a', 'chat');
  assert.equal(fileEditorMounted(r, 'a', 'chat'), true);
  r = nextPaneReveal(r, 'b', 'chat');
  assert.equal(fileEditorMounted(r, 'b', 'chat'), false);
});

test('entering a chat with the file pane selected mounts the editor', () => {
  const r = nextPaneReveal(PANE_REVEAL_INITIAL, 'a', 'file');
  assert.equal(fileEditorMounted(r, 'a', 'file'), true);
  assert.equal(fileEditorMounted(r, 'a', 'chat'), true);
});

test('returns the same object when nothing changed', () => {
  const r = nextPaneReveal(PANE_REVEAL_INITIAL, 'a', 'file');
  assert.equal(nextPaneReveal(r, 'a', 'file'), r);
  assert.equal(nextPaneReveal(r, 'a', 'chat'), r);
  const c = nextPaneReveal(PANE_REVEAL_INITIAL, 'b', 'chat');
  assert.equal(nextPaneReveal(c, 'b', 'chat'), c);
});
