// The registry is what every peer-aware session is told about its peers, so a
// wrong line here sends an agent looking for a path on the wrong machine.
// These tests pin the remote-peer rendering and prove a remote dir is described
// purely from its cache: the local path used below EXISTS and holds a skill, and
// the remote description must ignore both.

import { strict as assert } from 'node:assert';
import { after, describe, test } from 'node:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildPeerInfo,
  buildRegistry,
  chatKindFromEnv,
  clampDelegateTimeout,
  delegationRunningNote,
  renderBootstrapPrompt,
  renderRegistryMarkdown,
  resolveChatKind,
  TOOL_DEFS,
  toolDefsFor,
  type SelfInfo,
} from './registry';
import type { RemotePeerCache, RemotePeerSpec, TrackedDirectory } from '../shared/types';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-registry-'));
fs.mkdirSync(path.join(tmp, '.claude', 'skills', 'x'), { recursive: true });
fs.writeFileSync(path.join(tmp, '.claude', 'skills', 'x', 'SKILL.md'), '---\ndescription: local skill x\n---\n');
fs.writeFileSync(path.join(tmp, 'CLAUDE.md'), '# local\n');
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const spec: RemotePeerSpec = {
  host: 'studio.example',
  user: 'patryk',
  sshArgs: [],
  claudeBin: 'claude',
  nodeBin: 'node',
  extraPath: [],
  permissionMode: 'bypassPermissions',
};

function cache(over: Partial<RemotePeerCache> = {}): RemotePeerCache {
  return {
    refreshedAt: '2026-10-09T00:00:00.000Z',
    exists: true,
    hasClaudeMd: false,
    hasAgentsMd: true,
    hasProjectMcp: true,
    hasCodexConfig: false,
    skills: [{ name: 'remote-skill', description: 'on the studio', kind: 'skill' }],
    hostname: 'Theos-Mac-Studio',
    home: '/Users/patryk',
    claudeVersion: '2.1.295',
    nodeVersion: 'v26.0.0',
    ...over,
  };
}

const localDir: TrackedDirectory = { id: 'L', path: tmp, displayName: 'local-peer', addedAt: '2026-10-09T00:00:00.000Z' };
// Same path as the local dir on purpose: a remote dir must never be stat-ed here.
const remoteNoCache: TrackedDirectory = { id: 'R0', path: tmp, displayName: 'studio-new', addedAt: '2026-10-09T00:00:00.000Z', remote: spec };
const remoteCached: TrackedDirectory = { ...remoteNoCache, id: 'R1', displayName: 'studio', remoteCache: cache() };

describe('buildPeerInfo — remote peers', () => {
  test('without a cache: missing, no skills, hostname falls back to the ssh host', () => {
    const p = buildPeerInfo(remoteNoCache);
    assert.equal(p.exists, false);
    assert.deepEqual(p.skills, []);
    assert.equal(p.hasClaudeMd, false, 'local CLAUDE.md at the same path must not leak in');
    assert.deepEqual(p.remote, { hostKey: 'patryk@studio.example', hostname: 'studio.example' });
  });

  test('with a cache: every flag and skill comes from the cache', () => {
    const p = buildPeerInfo(remoteCached);
    assert.equal(p.exists, true);
    assert.equal(p.hasClaudeMd, false);
    assert.equal(p.hasAgentsMd, true);
    assert.equal(p.hasProjectMcp, true);
    assert.equal(p.hasCodexConfig, false);
    assert.deepEqual(p.skills.map((s) => s.name), ['remote-skill']);
    assert.deepEqual(p.remote, { hostKey: 'patryk@studio.example', hostname: 'Theos-Mac-Studio' });
  });

  test('cached skills are capped like local ones', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ name: `s${i}`, description: '', kind: 'skill' as const }));
    const p = buildPeerInfo({ ...remoteCached, remoteCache: cache({ skills: many }) });
    assert.equal(p.skills.length, 24);
  });
});

describe('buildPeerInfo — local peers unchanged', () => {
  test('reads the local filesystem and has no remote field', () => {
    const p = buildPeerInfo(localDir);
    assert.equal(p.exists, true);
    assert.equal(p.hasClaudeMd, true);
    assert.deepEqual(p.skills, [{ name: 'x', description: 'local skill x', kind: 'skill' }]);
    assert.equal(p.remote, undefined);
  });
});

describe('renderBootstrapPrompt', () => {
  const reg = buildRegistry([localDir, remoteCached]);

  test('remote peer line names the host; local line has no host', () => {
    const out = renderBootstrapPrompt(reg);
    assert.ok(
      out.includes(`- **studio** — \`${tmp}\` on Theos-Mac-Studio (remote peer, ssh \`patryk@studio.example\`) · exposes: remote-skill · has its own MCP connections`),
      out,
    );
    assert.ok(out.includes(`- **local-peer** — \`${tmp}\` · exposes: x\n`), out);
  });

  test('without self there is no "Where you are running" section', () => {
    assert.ok(!renderBootstrapPrompt(reg).includes('## Where you are running'));
  });

  test('with self the section is present, before "How to collaborate"', () => {
    const self: SelfInfo = { hostKey: 'patryk@studio.example', hostname: 'Theos-Mac-Studio', dir: '/Users/patryk/pf-peer', displayName: 'studio' };
    const out = renderBootstrapPrompt(reg, self);
    const where = out.indexOf('## Where you are running');
    const how = out.indexOf('## How to collaborate');
    assert.ok(where > 0 && where < how, 'section must precede How to collaborate');
    assert.ok(
      out.includes(
        'You are running on **Theos-Mac-Studio** (ssh `patryk@studio.example`), inside the remote peer **studio** at `/Users/patryk/pf-peer`. Your working tree, your `~/.claude` skills and every path you print are on THAT machine.',
      ),
    );
    assert.ok(out.includes('Call `mcp__peersflow__whoami` for your exact ids'));
  });
});

describe('renderRegistryMarkdown', () => {
  test('remote peers carry a host line; local peers do not', () => {
    const out = renderRegistryMarkdown(buildRegistry([localDir, remoteCached]));
    assert.ok(out.includes('- host: Theos-Mac-Studio (remote peer, ssh `patryk@studio.example`)'), out);
    assert.equal(out.split('- host:').length - 1, 1);
  });
});

// Only a routine's chat may ring the bell. A casual chat must neither see the
// notify tool nor be told to use it — it is told to answer in the chat instead.
describe('chat kind: routine-only notify', () => {
  test('a casual chat gets every tool but notify, in order; a routine chat gets them all', () => {
    assert.deepEqual(
      toolDefsFor('chat').map((t) => t.name),
      TOOL_DEFS.map((t) => t.name).filter((n) => n !== 'notify'),
    );
    assert.deepEqual(toolDefsFor('routine'), TOOL_DEFS);
  });

  test('the bootstrap prompt tells a casual chat it has no notifications', () => {
    const reg = buildRegistry([]);
    const casual = renderBootstrapPrompt(reg);
    assert.ok(casual.includes('## This is a casual chat — no notifications'), casual);
    assert.ok(!casual.includes('Telling the user something'));
    const routine = renderBootstrapPrompt(reg, undefined, 'routine');
    assert.ok(routine.includes('Telling the user something'), routine);
    assert.ok(routine.includes('started by a **routine**'));
    assert.ok(!routine.includes('## This is a casual chat — no notifications'));
  });

  test('resolveChatKind: the row wins; a legacy row is a routine chat when a run points at it', () => {
    assert.equal(resolveChatKind(undefined, false), 'chat');
    assert.equal(resolveChatKind(undefined, true), 'routine');
    assert.equal(resolveChatKind({ chatKind: 'chat' }, true), 'chat');
    assert.equal(resolveChatKind({ chatKind: 'routine' }, false), 'routine');
  });

  test('a voice chat (spoken on the phone) is not a routine: no notify, casual prompt', () => {
    assert.ok(!toolDefsFor('voice').some((t) => t.name === 'notify'));
    const voice = renderBootstrapPrompt(buildRegistry([]), undefined, 'voice');
    assert.ok(voice.includes('## This is a casual chat — no notifications'), voice);
    assert.ok(!voice.includes('Telling the user something'));
  });

  test('chatKindFromEnv fails closed', () => {
    assert.equal(chatKindFromEnv({}), 'chat');
    assert.equal(chatKindFromEnv({ PEERSFLOW_CHAT_KIND: 'routine' }), 'routine');
    assert.equal(chatKindFromEnv({ PEERSFLOW_CHAT_KIND: 'bogus' }), 'chat');
  });
});

describe('connect_session tool', () => {
  test('is listed for both chat kinds and requires peer / sessionId / title', () => {
    for (const kind of ['chat', 'routine'] as const) {
      const def = toolDefsFor(kind).find((t) => t.name === 'connect_session');
      assert.ok(def, `connect_session missing for ${kind}`);
      assert.deepEqual((def!.inputSchema as unknown as { required?: readonly string[] }).required, ['peer', 'sessionId', 'title']);
    }
    const names = TOOL_DEFS.map((t) => t.name);
    assert.equal(names.indexOf('connect_session'), names.indexOf('remove_peer') + 1);
  });
});

describe('fork_conversation tool', () => {
  test('is listed for every chat kind, right after connect_session, with no required argument', () => {
    for (const kind of ['chat', 'routine', 'voice'] as const) {
      const def = toolDefsFor(kind).find((t) => t.name === 'fork_conversation');
      assert.ok(def, `fork_conversation missing for ${kind}`);
      const schema = def!.inputSchema as unknown as { required?: readonly string[]; additionalProperties: boolean; properties: Record<string, { type: string; description: string }> };
      // No id means "fork the chat that is calling", so nothing is required.
      assert.equal(schema.required, undefined);
      assert.equal(schema.additionalProperties, false);
      assert.deepEqual(Object.keys(schema.properties), ['conversationId', 'sessionId', 'focus']);
      assert.equal(schema.properties.conversationId.type, 'string');
      assert.equal(schema.properties.sessionId.type, 'string');
      assert.equal(schema.properties.focus.type, 'boolean');
      assert.match(schema.properties.focus.description, /Default false/);
    }
    const names = TOOL_DEFS.map((t) => t.name);
    assert.equal(names.indexOf('fork_conversation'), names.indexOf('connect_session') + 1);
  });

  test('its description says it works in the background and not on remote peers', () => {
    const def = TOOL_DEFS.find((t) => t.name === 'fork_conversation')!;
    assert.match(def.description, /BACKGROUND/);
    assert.match(def.description, /`focus: true` only when the user asked/);
    assert.match(def.description, /remote peer cannot be forked/);
    assert.match(def.description, /For a Claude chat, calling it again within 30 seconds returns the same un-opened fork/);
    assert.equal(def.usage, 'fork_conversation({ conversationId? | sessionId?, focus? })');
  });

  test('the bootstrap prompt of every chat kind names the tool', () => {
    for (const kind of ['chat', 'routine', 'voice'] as const) {
      const out = renderBootstrapPrompt(buildRegistry([]), undefined, kind);
      assert.match(out, /call `mcp__peersflow__fork_conversation` with its `conversationId` or `sessionId`; with neither it forks this chat\./, kind);
      assert.match(out, /pass `focus: true` only when the user asked to see it now/, kind);
    }
  });
});

describe('delegate wait limit', () => {
  test('honours the caller up to 6 hours, defaults to 5 minutes', () => {
    assert.equal(clampDelegateTimeout(14_400_000), 14_400_000); // 4 h, once cut to 30 min
    assert.equal(clampDelegateTimeout(999_999_999), 6 * 60 * 60 * 1000);
    for (const bad of [undefined, null, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, '60000']) assert.equal(clampDelegateTimeout(bad), 5 * 60 * 1000);
  });

  test('the "still running" note names the tool and the conversation to collect', () => {
    const note = delegationRunningNote('conv-7');
    assert.match(note, /STILL RUNNING/);
    assert.match(note, /delegation_status\(\{ conversationId: "conv-7" \}\)/);
  });

  test('delegation_status is listed for every chat and the bootstrap prompt explains "running"', () => {
    assert.ok(toolDefsFor('chat').some((t) => t.name === 'delegation_status'));
    assert.match(renderBootstrapPrompt(buildRegistry([])), /status "running"[^\n]*mcp__peersflow__delegation_status/);
  });
});
