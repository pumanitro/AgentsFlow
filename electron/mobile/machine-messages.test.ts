import { strict as assert } from 'node:assert';
import { describe, test } from 'node:test';
import * as fs from 'fs';
import * as path from 'path';
import { classifyUserText, MACHINE_BODY_MAX, MACHINE_SUMMARY_MAX, type Classified } from './machine-messages';

const FIXTURE = path.resolve(__dirname, '../../../../electron/mobile/fixtures/machine-messages.json');
const CASES = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as
  { name: string; input: string; meta?: { compact?: boolean }; expect: Classified }[];

/** Drops `undefined` fields, as the wire does. */
const plain = (c: Classified): unknown => JSON.parse(JSON.stringify(c));

describe('classifyUserText: the shared fixture', () => {
  test('has all 29 cases', () => assert.equal(CASES.length, 29));
  for (const c of CASES) {
    test(c.name, () => assert.deepEqual(plain(classifyUserText(c.input, c.meta)), c.expect));
  }
});

describe('classifyUserText: beyond the fixture', () => {
  const only = (raw: string) => {
    const c = classifyUserText(raw);
    assert.equal(c.kind, 'machine');
    assert.ok(c.kind === 'machine' && c.items.length === 1);
    return c.items[0];
  };

  test('Windows line endings', () => {
    assert.deepEqual(plain(classifyUserText('Another Claude session sent a message:\r\n<teammate-message teammate_id="a">\r\nhi\r\n\r\nmore\r\n</teammate-message>')),
      { kind: 'machine', items: [{ type: 'teammate', from: 'a', summary: 'hi', body: 'hi\n\nmore' }] });
  });
  test('a long body is cut to the limit and never through an emoji', () => {
    const long = only(`<agent-message from="a">${'x'.repeat(MACHINE_BODY_MAX + 1)}</agent-message>`);
    assert.equal(long.body?.length, MACHINE_BODY_MAX);
    assert.ok(long.body?.endsWith('x…'));
    assert.equal(long.summary.length, MACHINE_SUMMARY_MAX);
    const emoji = only(`<agent-message from="a">${'x'.repeat(MACHINE_SUMMARY_MAX - 2)}\u{1F600}yy</agent-message>`);
    assert.equal(emoji.summary, 'x'.repeat(MACHINE_SUMMARY_MAX - 2) + '…');
  });
  test('entities are decoded before the cut, so none is cut in half', () => {
    const long = only(`<agent-message from="a">${'x'.repeat(MACHINE_BODY_MAX - 4)}&amp;yyyyy</agent-message>`);
    assert.equal(long.body, 'x'.repeat(MACHINE_BODY_MAX - 4) + '&yy…');
    const emoji = only(`<agent-message from="a">${'x'.repeat(MACHINE_BODY_MAX - 2)}\u{1F600}yy</agent-message>`);
    assert.equal(emoji.body, 'x'.repeat(MACHINE_BODY_MAX - 2) + '…');
  });
  test('broken JSON, or JSON without a type, is shown as plain text', () => {
    assert.equal(only('<agent-message from="a">{"type":"idle</agent-message>').summary, '{"type":"idle');
    assert.equal(only('<agent-message from="a">{"n":1}</agent-message>').summary, '{"n":1}');
  });
  test('machine markup in the middle of a sentence stays human', () => {
    const text = 'what does <task-notification> mean?';
    assert.deepEqual(classifyUserText(text), { kind: 'human', text });
  });
});
