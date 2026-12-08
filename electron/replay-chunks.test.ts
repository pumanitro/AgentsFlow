import test from 'node:test';
import assert from 'node:assert/strict';
import { splitReplay, REPLAY_CHUNK_CHARS } from '../shared/replay-chunks';

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

const sample = (n: number) => {
  const parts = ['zażółć gęślą jaźń ', '🚀', '\x1b[31mred\x1b[0m ', '\x1b[2K\x1b[1A', 'łódź 😀 ', '\r\n'];
  let s = '';
  for (let i = 0; s.length < n; i++) s += parts[i % parts.length];
  return s;
};

test('empty replay gives no slices', () => {
  assert.deepEqual(splitReplay(''), []);
});

test('a replay shorter than one slice stays whole', () => {
  assert.deepEqual(splitReplay('hello ł 🚀'), ['hello ł 🚀']);
});

test('slices join back exactly and respect the size', () => {
  const text = sample(50_000);
  for (const size of [2, 3, 7, 64, 1000, 4096, REPLAY_CHUNK_CHARS]) {
    const slices = splitReplay(text, size);
    assert.equal(slices.join(''), text);
    for (const s of slices) {
      assert.ok(s.length >= 1 && s.length <= size, `size ${size} got ${s.length}`);
    }
  }
});

test('a slice never ends between the two halves of an emoji', () => {
  const text = 'a' + '🚀'.repeat(500);
  for (const size of [2, 3, 4, 5, 10, 11]) {
    const slices = splitReplay(text, size);
    assert.equal(slices.join(''), text);
    for (let i = 0; i < slices.length - 1; i++) {
      const last = slices[i].charCodeAt(slices[i].length - 1);
      const next = slices[i + 1].charCodeAt(0);
      assert.ok(!(isHigh(last) && isLow(next)), `size ${size} split a pair at slice ${i}`);
    }
  }
});

test('an invalid size falls back to the default', () => {
  const text = sample(REPLAY_CHUNK_CHARS * 2 + 10);
  const expected = splitReplay(text, REPLAY_CHUNK_CHARS);
  for (const bad of [NaN, Infinity, -5, 0, 1]) {
    assert.deepEqual(splitReplay(text, bad), expected);
  }
});

test('xterm ends in the same state for one write and sliced writes', async () => {
  // Minimal browser globals so xterm loads in plain Node; nothing is rendered.
  const g = globalThis as any;
  g.self = g; g.window = g;
  g.document = { createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {}, setAttribute() {}, addEventListener() {}, getContext: () => null }), addEventListener() {}, removeEventListener() {} };
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { Terminal } = require('xterm');

  let data = '';
  for (let i = 0; data.length < 200_000; i++) {
    data += `\x1b[3${i % 8}mline ${i} zażółć 🚀\x1b[0m `;
    data += '\x1b]8;;https://example.com\x07link\x1b]8;;\x07\r\n';
    if (i % 7 === 0) data += 'spinner…\x1b[2K\x1b[1A\r\n';
  }

  const make = () => new Terminal({ cols: 181, rows: 85, scrollback: 10000, allowProposedApi: true });
  const a = make();
  const b = make();
  await new Promise<void>((res) => a.write(data, () => res()));
  const slices = splitReplay(data, 1000);
  assert.ok(slices.length > 100);
  await new Promise<void>((res) => slices.forEach((s, i) => b.write(s, i === slices.length - 1 ? () => res() : undefined)));

  const ba = a.buffer.active, bb = b.buffer.active;
  assert.equal(bb.length, ba.length);
  for (let y = 0; y < ba.length; y++) {
    assert.equal(bb.getLine(y)?.translateToString(true), ba.getLine(y)?.translateToString(true), `line ${y}`);
  }
  assert.equal(bb.cursorX, ba.cursorX);
  assert.equal(bb.cursorY, ba.cursorY);
  assert.equal(bb.baseY, ba.baseY);
  a.dispose(); b.dispose();
});
