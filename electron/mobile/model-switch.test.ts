import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { modelCommandLanded, switchSessionModel } from './model-switch';

function tmpSettings(obj: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-switch-'));
  const f = path.join(dir, 'settings.json');
  fs.writeFileSync(f, JSON.stringify(obj, null, 2) + '\n');
  return f;
}
const read = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8'));
// Fake clock: every sleep advances time; `onPoll` lets the "CLI" write mid-wait.
function clock(onSleep?: (n: number) => void) {
  let t = 0; let n = 0;
  return { now: () => t, sleep: async (ms: number) => { t += ms; n++; onSleep?.(n); } };
}

test('types /model <alias> and restores the saved default the CLI overwrote', async () => {
  const f = tmpSettings({ env: { A: '1' }, model: 'fable', hooks: { x: [1, 2] } });
  const sent: string[] = [];
  const c = clock((n) => { if (n === 3) fs.writeFileSync(f, JSON.stringify({ ...read(f), model: 'sonnet' }, null, 2)); });
  const r = await switchSessionModel({ alias: 'sonnet', settingsPath: f, ...c, send: async (t) => { sent.push(t); return { ok: true, via: 'headless' }; } });
  assert.equal(await r.restore, 'restored');
  assert.deepEqual(sent, ['/model sonnet']);
  assert.deepEqual(read(f), { env: { A: '1' }, model: 'fable', hooks: { x: [1, 2] } });
  assert.match(fs.readFileSync(f, 'utf8'), /^\{\n  "env"/);
});

test('restores absence: deletes the key the CLI added', async () => {
  const f = tmpSettings({ theme: 'dark' });
  const sent: string[] = [];
  const c = clock((n) => { if (n === 1) fs.writeFileSync(f, JSON.stringify({ theme: 'dark', model: 'opus' })); });
  const r = await switchSessionModel({ alias: '', settingsPath: f, ...c, send: async (t) => { sent.push(t); return { ok: true, via: 'headless' }; } });
  assert.equal(await r.restore, 'restored');
  assert.deepEqual(sent, ['/model default']);
  assert.deepEqual(read(f), { theme: 'dark' });
});

test('gives up after the timeout without writing when nothing changed', async () => {
  const f = tmpSettings({ model: 'haiku', other: true });
  const raw = fs.readFileSync(f, 'utf8');
  const mtime = fs.statSync(f).mtimeMs;
  const c = clock();
  const r = await switchSessionModel({ alias: 'haiku', settingsPath: f, timeoutMs: 15_000, ...c, send: async () => ({ ok: true, via: 'open-chat' }) });
  assert.equal(await r.restore, 'unchanged');
  assert.ok(c.now() >= 15_000);
  assert.equal(fs.readFileSync(f, 'utf8'), raw);
  assert.equal(fs.statSync(f).mtimeMs, mtime);
});

test('a failed send rejects and never touches an unchanged file', async () => {
  const f = tmpSettings({ model: 'fable' });
  const raw = fs.readFileSync(f, 'utf8');
  await assert.rejects(switchSessionModel({ alias: 'opus', settingsPath: f, ...clock(), send: async () => ({ ok: false, error: 'not running' }) }), /not running/);
  assert.equal(fs.readFileSync(f, 'utf8'), raw);
});

test('a save made WHILE the command is being typed is restored too', async () => {
  const f = tmpSettings({ model: 'fable' });
  const c = clock();
  const r = await switchSessionModel({ alias: 'sonnet', settingsPath: f, ...c, send: async () => {
    fs.writeFileSync(f, JSON.stringify({ model: 'sonnet' }));
    await c.sleep(100); await c.sleep(100);
    return { ok: true, via: 'headless' };
  } });
  assert.equal(await r.restore, 'restored');
  assert.deepEqual(read(f), { model: 'fable' });
});

test('modelCommandLanded finds the /model local-command line after the offset only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-switch-t-'));
  const t = path.join(dir, 't.jsonl');
  const line = (args: string) => JSON.stringify({ type: 'user', message: { content: `<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>${args}</command-args>` } }) + '\n';
  fs.writeFileSync(t, line('sonnet'));
  const from = fs.statSync(t).size;
  assert.equal(modelCommandLanded(t, from, 'sonnet'), false);
  fs.appendFileSync(t, line('opus'));
  assert.equal(modelCommandLanded(t, from, 'sonnet'), false);
  assert.equal(modelCommandLanded(t, from, 'opus'), true);
  assert.equal(modelCommandLanded(path.join(dir, 'missing'), 0, 'opus'), false);
});

test('waits out a half-written file and restores once it parses', async () => {
  const f = tmpSettings({ model: 'fable', k: 1 });
  const c = clock((n) => {
    if (n === 1) fs.writeFileSync(f, '{"model": "son');
    if (n === 2) fs.writeFileSync(f, JSON.stringify({ model: 'sonnet', k: 1 }));
  });
  const r = await switchSessionModel({ alias: 'sonnet', settingsPath: f, ...c, send: async () => ({ ok: true, via: 'headless' }) });
  assert.equal(await r.restore, 'restored');
  assert.deepEqual(read(f), { model: 'fable', k: 1 });
});
