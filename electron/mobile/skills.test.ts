import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SlashCommand, TrackedDirectory } from '../../shared/types';
import { createSkillsCache, MAX_SKILLS, MAX_SKILL_DESCRIPTION, SKILLS_CACHE_MS, toSkillSummaries } from './skills';

const cmd = (name: string, p: Partial<SlashCommand> = {}): SlashCommand =>
  ({ name, invocation: `/${name}`, description: `d ${name}`, scope: 'user', kind: 'skill', source: `/s/${name}`, ...p });
const dir = (id: string): TrackedDirectory => ({ id, path: `/p/${id}`, displayName: id, addedAt: '' });

test('order: project first, then user, by name inside each', () => {
  const out = toSkillSummaries([cmd('b'), cmd('z', { scope: 'project' }), cmd('a'), cmd('c', { scope: 'project' })]);
  assert.deepEqual(out.map((s) => `${s.scope}:${s.name}`), ['project:c', 'project:z', 'user:a', 'user:b']);
});

test('dedupe: one entry per name, project wins either way round', () => {
  const a = toSkillSummaries([cmd('x', { description: 'user one' }), cmd('x', { scope: 'project', description: 'proj one' })]);
  const b = toSkillSummaries([cmd('x', { scope: 'project', description: 'proj one' }), cmd('x', { description: 'user one' })]);
  for (const out of [a, b]) { assert.equal(out.length, 1); assert.equal(out[0].description, 'proj one'); assert.equal(out[0].scope, 'project'); }
});

test('description collapsed to one line and cut with an ellipsis', () => {
  const [s] = toSkillSummaries([cmd('x', { description: '  line one\n\n  line   two ' })]);
  assert.equal(s.description, 'line one line two');
  const [l] = toSkillSummaries([cmd('y', { description: 'w'.repeat(500) })]);
  assert.equal(l.description.length, MAX_SKILL_DESCRIPTION);
  assert.ok(l.description.endsWith('…'));
  const [e] = toSkillSummaries([cmd('z', { description: 'w'.repeat(MAX_SKILL_DESCRIPTION) })]);
  assert.equal(e.description, 'w'.repeat(MAX_SKILL_DESCRIPTION));
});

test('never returns source or contract', () => {
  const [s] = toSkillSummaries([cmd('x', { contract: 'once' } as Partial<SlashCommand>)]);
  assert.deepEqual(Object.keys(s).sort(), ['description', 'invocation', 'kind', 'name', 'scope']);
});

test('capped at MAX_SKILLS', () => {
  const many = Array.from({ length: MAX_SKILLS + 50 }, (_, i) => cmd(`s${String(i).padStart(4, '0')}`));
  assert.equal(toSkillSummaries(many).length, MAX_SKILLS);
});

test('cache: hit inside the ttl, refetch after, per peer', async () => {
  let t = 0; let calls = 0;
  const c = createSkillsCache({ list: async (d) => { calls++; return [cmd(`${d.id}${calls}`)]; }, now: () => t });
  assert.equal((await c.get(dir('a')))[0].name, 'a1');
  t = SKILLS_CACHE_MS - 1;
  assert.equal((await c.get(dir('a')))[0].name, 'a1');
  assert.equal(calls, 1);
  assert.equal((await c.get(dir('b')))[0].name, 'b2');
  t = SKILLS_CACHE_MS + 1;
  assert.equal((await c.get(dir('a')))[0].name, 'a3');
  assert.equal(calls, 3);
});

test('cache: a rejected list is not cached', async () => {
  let fail = true; let calls = 0;
  const c = createSkillsCache({ list: async () => { calls++; if (fail) throw new Error('x'); return [cmd('ok')]; }, now: () => 0 });
  await assert.rejects(c.get(dir('a')));
  fail = false;
  assert.equal((await c.get(dir('a')))[0].name, 'ok');
  assert.equal(calls, 2);
});
