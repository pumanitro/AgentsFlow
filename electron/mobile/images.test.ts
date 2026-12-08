import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { composeWithImages, parseImages, saveImages } from './images';

const png = Buffer.from('89504e470d0a1a0a0000', 'hex').toString('base64');

test('saves under pasted-images/<date>, same paths on retry', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-img-'));
    const imgs = parseImages([{ mime: 'image/png', data: png }]);
    const a = saveImages(dir, 'c1', imgs, new Date(2026, 10, 22));
    const b = saveImages(dir, 'c1', imgs, new Date(2026, 10, 22));
    assert.deepEqual(a, b);
    assert.ok(a[0].includes(path.join('pasted-images', '2026-11-22')));
    assert.equal(fs.readFileSync(a[0]).toString('base64'), png);
  });
test('rejects bad mime and too many', () => {
    assert.throws(() => parseImages([{ mime: 'text/plain', data: 'x' }]));
    assert.throws(() => parseImages(Array(7).fill({ mime: 'image/png', data: png })));
  });
test('writes the desktop footer', () => {
    assert.equal(composeWithImages('look', ['/p/a.jpg']),
      '[Image #1] look\n\nI attached one image; [Image #1] marks where it belongs in the text above. The image is available at this absolute path:\n[Image #1] /p/a.jpg');
    assert.equal(composeWithImages('', ['/a', '/b']).split('\n')[0], '[Image #1] [Image #2]');
    assert.equal(composeWithImages('x', []), 'x');
  });
