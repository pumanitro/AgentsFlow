import { strict as assert } from 'node:assert';
import { after, before, describe, test } from 'node:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { maskTokensInBuffer, redactSecrets, scrubFileInPlace } from './redact';

// Synthetic.
const TOKEN = 'sk-ant-oat01-' + 'Ab3_'.repeat(24);
const MASK = '<REDACTED-TOKEN>'.padEnd(TOKEN.length, '*');

describe('redactSecrets', () => {
  const cases: Array<[string, string, string]> = [
    ['a bare token', `Bearer ${TOKEN}, next`, 'Bearer <REDACTED-TOKEN>, next'],
    ['two tokens', `${TOKEN} ${TOKEN}`, '<REDACTED-TOKEN> <REDACTED-TOKEN>'],
    ['every named key',
      ['accessToken', 'refreshToken', 'access_token', 'refresh_token', 'id_token', 'client_secret', 'apiKey', 'api_key', 'password']
        .map((k) => `"${k}":"v-${k}"`).join(','),
      ['accessToken', 'refreshToken', 'access_token', 'refresh_token', 'id_token', 'client_secret', 'apiKey', 'api_key', 'password']
        .map((k) => `"${k}":"<redacted>"`).join(',')],
    ['spaces around the colon', '{ "password" : "a b" }', '{ "password" : "<redacted>" }'],
    ['an escaped quote inside the value', '{"password":"a\\"b","n":1}', '{"password":"<redacted>","n":1}'],
    ['JSON inside a JSON string', '{"body":"{\\"apiKey\\":\\"abc\\",\\"n\\":1}"}', '{"body":"{\\"apiKey\\":\\"<redacted>\\",\\"n\\":1}"}'],
    ['a value cut off before its closing quote', '{"refreshToken":"abc', '{"refreshToken":"<redacted>'],
  ];
  for (const [name, input, want] of cases) {
    test(`${name}, and a second pass changes nothing`, () => {
      assert.equal(redactSecrets(input), want);
      assert.equal(redactSecrets(want), want);
    });
  }

  test('ordinary text is returned unchanged', () => {
    for (const s of ['', 'usage 42% — zażółć', 'sk-ant-short', '{"passwordHint":"x","tokens":12}', 'the password: none', '"accessToken":null']) {
      assert.equal(redactSecrets(s), s);
    }
  });
});

test('maskTokensInBuffer reports byte offsets when multi-byte characters come first', () => {
  const head = 'zażółć — × 🙂 ';
  const buf = Buffer.from(`${head}${TOKEN} — ż`);
  const size = buf.length;
  assert.deepEqual(maskTokensInBuffer(buf), [{ start: Buffer.byteLength(head), length: TOKEN.length }]);
  assert.equal(buf.length, size);
  assert.equal(buf.toString(), `${head}${MASK} — ż`);
  assert.deepEqual(maskTokensInBuffer(buf), []);
});

describe('scrubFileInPlace', () => {
  let dir = '';
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsflow-redact-')); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('scrubFileInPlace keeps length and inode and loses no appended line', () => {
    const file = path.join(dir, 'main.log');
    fs.writeFileSync(file, `zażółć\n-w {"accessToken":"${TOKEN}"}\nplain\n${TOKEN}\n`);
    const before = fs.statSync(file);

    // The app appends while the scrub runs: slip one line in right after the
    // open, which is the window a truncate or a rename would lose.
    const cjs = require('fs') as typeof fs;
    const realOpen = cjs.openSync;
    let opened = 0;
    cjs.openSync = ((...a: Parameters<typeof fs.openSync>) => {
      const fd = realOpen(...a);
      if (a[0] === file && opened++ === 0) {
        const other = realOpen(file, 'a');
        fs.writeSync(other, 'appended\n');
        fs.closeSync(other);
      }
      return fd;
    }) as typeof fs.openSync;
    let count: number;
    try {
      count = scrubFileInPlace(file);
    } finally {
      cjs.openSync = realOpen;
    }

    assert.equal(count, 2);
    assert.equal(opened, 1);
    const now = fs.statSync(file);
    assert.equal(now.ino, before.ino);
    assert.equal(now.size, before.size + 'appended\n'.length);
    assert.equal(fs.readFileSync(file, 'utf8'), `zażółć\n-w {"accessToken":"${MASK}"}\nplain\n${MASK}\nappended\n`);
    assert.equal(scrubFileInPlace(file), 0);
    assert.deepEqual(fs.readdirSync(dir), ['main.log']);
  });

  test('a missing file is 0', () => assert.equal(scrubFileInPlace(path.join(dir, 'nope.log')), 0));
});
