// Slash commands + skills of one peer, shaped for the phone's composer:
// ordered, deduplicated, one-line descriptions, capped, cached per peer.
// Pure; no electron import.
import type { SlashCommand, TrackedDirectory } from '../../shared/types';
import type { SkillSummary } from '../../shared/mobile';

export const SKILLS_CACHE_MS = 60_000;
export const MAX_SKILLS = 300;
export const MAX_SKILL_DESCRIPTION = 160;

function oneLine(s: unknown): string {
  const t = typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '';
  return t.length > MAX_SKILL_DESCRIPTION ? `${t.slice(0, MAX_SKILL_DESCRIPTION - 1).trimEnd()}…` : t;
}

export function toSkillSummaries(cmds: SlashCommand[]): SkillSummary[] {
  const byName = new Map<string, SkillSummary>();
  for (const c of cmds) {
    if (!c || typeof c.name !== 'string' || !c.name) continue;
    const scope: 'project' | 'user' = c.scope === 'project' ? 'project' : 'user';
    const prev = byName.get(c.name);
    if (prev && !(prev.scope === 'user' && scope === 'project')) continue;
    byName.set(c.name, {
      name: c.name,
      invocation: typeof c.invocation === 'string' && c.invocation ? c.invocation : `/${c.name}`,
      description: oneLine(c.description),
      kind: c.kind === 'command' ? 'command' : 'skill',
      scope,
    });
  }
  const rank = (s: SkillSummary): number => (s.scope === 'project' ? 0 : 1);
  return [...byName.values()]
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
    .slice(0, MAX_SKILLS);
}

export function createSkillsCache(o: { list: (dir: TrackedDirectory) => Promise<SlashCommand[]>; now: () => number; ttlMs?: number }):
  { get(dir: TrackedDirectory): Promise<SkillSummary[]> } {
  const ttl = o.ttlMs ?? SKILLS_CACHE_MS;
  const cache = new Map<string, { at: number; skills: SkillSummary[] }>();
  return {
    async get(dir) {
      const hit = cache.get(dir.id);
      if (hit && o.now() - hit.at < ttl) return hit.skills;
      const skills = toSkillSummaries(await o.list(dir));   // a rejection propagates, nothing cached
      cache.set(dir.id, { at: o.now(), skills });
      return skills;
    },
  };
}
