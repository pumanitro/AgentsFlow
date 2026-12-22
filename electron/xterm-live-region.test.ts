import test from 'node:test';
import assert from 'node:assert/strict';
import { capLiveRegion, LIVE_REGION_MAX_CHARS } from '../shared/xterm-live-region';

// Written like xterm 5.3's AccessibilityManager: private methods on the prototype,
// collecting until 21 line feeds have gone by.
class FakeManager {
  text = '';
  lineFeeds = 0;
  clears = 0;
  _handleChar(char: string): void {
    if (this.lineFeeds >= 21) return;
    this.text += char;
    if (char === '\n') this.lineFeeds++;
  }
  _clearLiveRegion(): void {
    this.text = '';
    this.lineFeeds = 0;
    this.clears++;
  }
}

const feed = (m: FakeManager, text: string) => { for (const c of text) m._handleChar(c); };

test('refuses, and leaves alone, anything that is not the manager it knows', () => {
  const noop = () => {};
  assert.equal(capLiveRegion(undefined), false);
  assert.equal(capLiveRegion(null), false);
  assert.equal(capLiveRegion({}), false);
  const noClear = { _handleChar: noop };
  const noHandle = { _clearLiveRegion: noop };
  const wrongType = { _handleChar: noop, _clearLiveRegion: 'x' };
  for (const m of [noClear, noHandle, wrongType]) {
    const before = { ...m };
    assert.equal(capLiveRegion(m), false);
    assert.deepEqual(m, before);
  }
});

test('passes exactly maxChars characters, then drops the rest', () => {
  const m = new FakeManager();
  assert.equal(capLiveRegion(m, 5), true);
  feed(m, 'abcdefgh');
  assert.equal(m.text, 'abcde');
});

test('a clear still reaches xterm and starts the count again', () => {
  const m = new FakeManager();
  capLiveRegion(m, 3);
  feed(m, 'abcdef');
  m._clearLiveRegion();
  assert.equal(m.clears, 1);
  assert.equal(m.text, '');
  feed(m, 'uvwxyz');
  assert.equal(m.text, 'uvw');
});

test('a second call reports success and wraps nothing', () => {
  const m = new FakeManager();
  assert.equal(capLiveRegion(m, 4), true);
  const { _handleChar, _clearLiveRegion } = m;
  assert.equal(capLiveRegion(m, 2), true);
  assert.equal(m._handleChar, _handleChar);
  assert.equal(m._clearLiveRegion, _clearLiveRegion);
  feed(m, 'abcdef');
  assert.equal(m.text, 'abcd');
});

test('the originals run with the manager as `this`, however they are called', () => {
  const seen: unknown[] = [];
  const m = {
    _handleChar(this: unknown, _char: string) { seen.push(this); },
    _clearLiveRegion(this: unknown) { seen.push(this); },
  };
  capLiveRegion(m);
  const { _handleChar, _clearLiveRegion } = m;
  _handleChar('a');
  _clearLiveRegion();
  assert.equal(seen.length, 2);
  assert.ok(seen.every((t) => t === m));
});

test('a million characters without a line feed stay at the limit', () => {
  const plain = new FakeManager();
  const m = new FakeManager();
  capLiveRegion(m);
  for (let i = 0; i < 1_000_000; i++) { plain._handleChar('x'); m._handleChar('x'); }
  assert.equal(plain.text.length, 1_000_000);
  assert.equal(m.text.length, LIVE_REGION_MAX_CHARS);
});

test('ordinary output with line feeds is collected as before', () => {
  const plain = new FakeManager();
  const m = new FakeManager();
  capLiveRegion(m);
  const output = Array.from({ length: 40 }, (_, i) => `line ${i} of some output\n`).join('');
  feed(plain, output);
  feed(m, output);
  assert.equal(m.text, plain.text);
  assert.equal(m.lineFeeds, 21);
});
