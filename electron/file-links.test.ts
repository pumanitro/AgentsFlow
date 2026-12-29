import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { planFileLink } from './file-links';

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'file-links-')));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const make = (name: string) => { const p = path.join(dir, name); fs.writeFileSync(p, 'x'); return p; };
const href = (p: string) => pathToFileURL(p).href;

test('a local web page opens, with its #section and ?query kept', () => {
  const url = href(make('wynik żółty.html'));
  assert.deepEqual(planFileLink(url), { action: 'open', url });
  assert.deepEqual(planFileLink(`${url}?a=1#part-2`), { action: 'open', url: `${url}?a=1#part-2` });
});

test('an absolute path and this Mac as the host open too', () => {
  const p = make('page.html');
  assert.deepEqual(planFileLink(p), { action: 'open', url: href(p) });
  assert.deepEqual(planFileLink(`file://My-Mac.local${p}`, 'my-mac.local'), { action: 'open', url: href(p) });
});

test('folders, scripts and other files are shown in Finder, never launched', () => {
  assert.deepEqual(planFileLink(href(dir)), { action: 'reveal', path: dir });
  for (const name of ['run.command', 'notes.md', 'tool']) {
    const p = make(name);
    assert.deepEqual(planFileLink(href(p)), { action: 'reveal', path: p });
  }
  const app = path.join(dir, 'Fake.html');
  fs.mkdirSync(app);
  assert.deepEqual(planFileLink(href(app)), { action: 'reveal', path: app });
});

test('a page name that points at a script is not opened', () => {
  const link = path.join(dir, 'looks-fine.html');
  fs.symlinkSync(make('evil.command'), link);
  assert.deepEqual(planFileLink(href(link)), { action: 'reveal', path: link });
});

test('a missing file is reported, and anything else is refused', () => {
  const gone = path.join(dir, 'gone.html');
  assert.deepEqual(planFileLink(href(gone)), { action: 'missing', path: gone });
  for (const bad of ['https://example.com/', 'javascript:alert(1)', 'file://other-host/etc/a.html', 'file:///%E0%A4%A.html', 'page.html', '']) {
    assert.deepEqual(planFileLink(bad, 'my-mac'), { action: 'invalid' });
  }
});
