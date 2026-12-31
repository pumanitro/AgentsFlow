import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { registerAppRoutes } from './app-update';
import { HttpError } from './server';
import type { ApiContext, RawResponse, RouteHandler, RouteScope } from './types';

const NOTHING = { available: false, versionCode: 0, versionName: '', sizeBytes: 0, sha256: '', builtAt: '' };
const DAY = 24 * 60 * 60_000;
const BUILT = '2026-12-28T10:00:00.000Z';

const tmpDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-app-'));
const readLink = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'link.json'), 'utf8'));

function publish(dir: string, over: Record<string, unknown> = {}, apk = 'APK-BYTES'): void {
  fs.writeFileSync(path.join(dir, 'peersflow.apk'), apk);
  fs.writeFileSync(path.join(dir, 'release.json'), JSON.stringify({ versionCode: 12, versionName: '0.4.0', sizeBytes: apk.length, sha256: 'aa', builtAt: BUILT, ...over }));
}

function setup(dir: string | undefined, pairUrl: () => string = () => 'https://phone.example') {
  const clock = { now: Date.parse('2026-12-28T12:00:00Z') };
  const routes = new Map<string, { scope: RouteScope; handler: RouteHandler }>();
  const logs: string[] = [];
  registerAppRoutes({
    deps: { appReleaseDir: dir, now: () => clock.now, log: (m: string, d?: unknown) => { logs.push(`${m} ${JSON.stringify(d ?? {})}`); } },
    server: { addRoute: (m: string, p: string, scope: RouteScope, handler: RouteHandler) => { routes.set(`${m} ${p}`, { scope, handler }); } },
    pairUrl,
  } as unknown as ApiContext);
  const call = async (key: string, params: Record<string, string> = {}): Promise<any> => {
    const r = routes.get(key);
    if (!r) throw new Error(`no route ${key}`);
    return r.handler({ device: null, params, query: new URLSearchParams(), body: {}, ip: '127.0.0.1', devMode: false, headers: {} });
  };
  return {
    clock, routes, logs,
    latest: () => call('GET /app/latest'),
    ticket: async (): Promise<{ url: string; expiresAt: string; ticket: string }> => { const t = await call('POST /app/ticket'); return { ...t, ticket: t.url.split('/').pop() }; },
    download: (ticket: string): Promise<RawResponse> => call('GET /app/download/:ticket', { ticket }),
  };
}

const notFound = (message?: RegExp) => (e: unknown): boolean =>
  e instanceof HttpError && e.status === 404 && e.code === 'not_found' && (!message || message.test(e.message));

test('scopes: release info and ticket need a paired phone, the download only the ticket', () => {
  const t = setup(tmpDir());
  assert.deepEqual([...t.routes].map(([k, r]) => [k, r.scope]).sort(), [
    ['GET /app/download/:ticket', 'none'], ['GET /app/latest', 'view'], ['POST /app/ticket', 'view'],
  ]);
});

test('nothing published: zeros, no ticket, no download, no link file', async () => {
  const dir = tmpDir();
  for (const t of [setup(undefined), setup(dir)]) {
    assert.deepEqual(await t.latest(), NOTHING);
    await assert.rejects(t.ticket(), notFound(/^No phone app is published on the Mac yet$/));
    await assert.rejects(t.download('0'.repeat(32)), notFound());
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('published: the release is read from release.json on every call', async () => {
  const dir = tmpDir();
  publish(dir);
  const t = setup(dir);
  assert.deepEqual(await t.latest(), { available: true, versionCode: 12, versionName: '0.4.0', sizeBytes: 9, sha256: 'aa', builtAt: BUILT });
  publish(dir, { versionCode: 13, versionName: '0.5.0' });
  assert.equal((await t.latest()).versionCode, 13);
});

test('not available: wrong size, no apk, broken json, a versionCode that is not a positive integer', async () => {
  const cases: ((dir: string) => void)[] = [
    (d) => publish(d, { sizeBytes: 10 }),
    (d) => fs.writeFileSync(path.join(d, 'release.json'), JSON.stringify({ versionCode: 12, versionName: 'x', sizeBytes: 9, sha256: '', builtAt: '' })),
    (d) => { publish(d); fs.writeFileSync(path.join(d, 'release.json'), '{"versionCode":'); },
    (d) => { publish(d); fs.writeFileSync(path.join(d, 'release.json'), 'null'); },
    ...[0, -1, 1.5, '12', null].map((versionCode) => (d: string) => publish(d, { versionCode })),
  ];
  for (const [i, make] of cases.entries()) {
    const dir = tmpDir();
    make(dir);
    const t = setup(dir);
    assert.deepEqual(await t.latest(), NOTHING, `case ${i}`);
    await assert.rejects(t.ticket(), notFound(), `case ${i}`);
    assert.ok(!fs.existsSync(path.join(dir, 'link.json')), `case ${i}`);
  }
});

test('link.json is written at registration and matches the ticket route', async () => {
  const dir = tmpDir();
  publish(dir);
  const t = setup(dir);
  const link = readLink(dir);
  assert.match(link.ticket, /^[0-9a-f]{32}$/);
  assert.deepEqual(link, {
    ticket: link.ticket, expiresAt: new Date(t.clock.now + 7 * DAY).toISOString(), versionCode: 12,
    url: `https://phone.example/api/v1/app/download/${link.ticket}`,
  });
  const out = await t.ticket();
  assert.deepEqual([out.url, out.expiresAt], [link.url, link.expiresAt]);
  assert.equal(fs.statSync(path.join(dir, 'link.json')).mode & 0o077, 0, 'readable by the owner only');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['link.json', 'peersflow.apk', 'release.json'], 'no temp file left');
});

test('a good ticket downloads the apk, a wrong one does not', async () => {
  const dir = tmpDir();
  publish(dir);
  const t = setup(dir);
  const { ticket } = await t.ticket();
  assert.deepEqual(await t.download(ticket), {
    raw: true, status: 200, file: path.join(dir, 'peersflow.apk'),
    headers: { 'content-type': 'application/vnd.android.package-archive', 'content-length': '9', 'content-disposition': 'attachment; filename="peersflow-0.4.0.apk"' },
  });
  for (const bad of ['', 'x', '0'.repeat(32), ticket.slice(1), ticket + '0', 'é'.repeat(32)]) await assert.rejects(t.download(bad), notFound());
});

test('a version name cannot break out of the download header', async () => {
  const dir = tmpDir();
  publish(dir, { versionName: '1"\r\nx: y/é' });
  const t = setup(dir);
  const r = await t.download((await t.ticket()).ticket);
  assert.match(r.headers['content-disposition'], /^attachment; filename="peersflow-[\w.+-]+\.apk"$/);
});

test('a ticket lives 7 days, then a new one replaces it', async () => {
  const dir = tmpDir();
  publish(dir);
  const t = setup(dir);
  const first = await t.ticket();
  t.clock.now += 7 * DAY - 1;
  assert.equal((await t.ticket()).ticket, first.ticket);
  await t.download(first.ticket);
  t.clock.now += 1;
  await assert.rejects(t.download(first.ticket), notFound());
  const second = await t.ticket();
  assert.notEqual(second.ticket, first.ticket);
  assert.equal(readLink(dir).ticket, second.ticket);
});

test('a new versionCode or sha256 rotates the ticket and link.json', async () => {
  const dir = tmpDir();
  publish(dir);
  const t = setup(dir);
  const a = await t.ticket();
  publish(dir, { sha256: 'bb' });
  const b = await t.ticket();
  assert.notEqual(b.ticket, a.ticket);
  await assert.rejects(t.download(a.ticket), notFound());
  publish(dir, { sha256: 'bb', versionCode: 13 });
  await t.latest();
  const link = readLink(dir);
  assert.notEqual(link.ticket, b.ticket);
  assert.equal(link.versionCode, 13);
});

test('a release published while the app runs gets its link.json without any request', (ctx) => {
  ctx.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const dir = tmpDir();
  setup(dir);
  publish(dir);
  ctx.mock.timers.tick(60_000);
  assert.equal(readLink(dir).versionCode, 12);
});

test('an address not known yet at registration (dev mode, before listen) is retried', (ctx) => {
  ctx.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const dir = tmpDir();
  publish(dir);
  let port = 0;
  setup(dir, () => { if (!port) throw new ReferenceError('actualPort'); return `http://10.0.2.2:${port}`; });
  assert.ok(!fs.existsSync(path.join(dir, 'link.json')));
  port = 4711;
  ctx.mock.timers.tick(1_000);
  assert.match(readLink(dir).url, /^http:\/\/10\.0\.2\.2:4711\/api\/v1\/app\/download\//);
});

test('a missing or unwritable folder is logged once and never throws', async () => {
  const gone = setup(path.join(tmpDir(), 'nope'));
  await gone.latest();
  await gone.latest();
  assert.equal(gone.logs.length, 1);

  const dir = tmpDir();
  publish(dir);
  fs.chmodSync(dir, 0o500);
  try {
    const t = setup(dir);
    await t.latest();
    const { ticket } = await t.ticket();
    assert.equal((await t.download(ticket)).status, 200);
    assert.equal(t.logs.filter((l) => /link/.test(l)).length, 1);
  } finally { fs.chmodSync(dir, 0o700); }
});

test('no log line carries the ticket', async () => {
  const dir = tmpDir();
  publish(dir);
  const t = setup(dir);
  const { ticket } = await t.ticket();
  await t.download(ticket);
  await t.download('feedface').catch(() => undefined);
  assert.ok(!t.logs.join('\n').includes(ticket) && !t.logs.join('\n').includes('feedface'));
});
