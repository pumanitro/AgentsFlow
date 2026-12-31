// Tells a message a person wrote from one a machine wrote into the chat.
//
// Claude Code stores both as "user" turns: other agents reporting in, idle
// pings, background-task notices, compaction summaries, local command output.
// fixtures/machine-messages.json is the contract, shared with the Android tests.
import type { MachineInfo, MachineType } from '../../shared/mobile';
import { noticeText, readableUserText, TAG } from './transcript-tailer';

export type Classified = { kind: 'human'; text: string } | { kind: 'machine'; items: MachineInfo[] } | { kind: 'drop' };

export const MACHINE_SUMMARY_MAX = 140;
export const MACHINE_BODY_MAX = 6000;

const ENVELOPE = 'Another Claude session sent a message:';
// The fixed advice to the model that follows the blocks.
const TRAILERS = ['\n\nThis came from another Claude session', '\n\nThat "other Claude session"'];

/** Cuts to `max` characters including the ellipsis, never through a surrogate pair. */
function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

// Decoded in one pass, so `&amp;lt;` becomes `&lt;` and not `<`. Machine texts only: what a person typed stays.
const ENTITIES: Record<string, string> = { lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", amp: '&' };
const decode = (s: string): string => s.replace(/&(lt|gt|quot|#39|apos|amp);/g, (_m, name: string) => ENTITIES[name]);

const flat = (s: string): string => s.replace(/[*`#]/g, '').replace(/\s+/g, ' ').trim();
const summarise = (s: string): string => cut(flat(s), MACHINE_SUMMARY_MAX);
const firstParagraph = (s: string): string => s.trim().split(/\n\s*\n/)[0];
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const machine = (...items: MachineInfo[]): Classified => ({ kind: 'machine', items });

function item(type: MachineType, summary: string, from?: string, body?: string): MachineInfo {
  const o: MachineInfo = { type, summary };
  if (from) o.from = from;
  if (body && flat(body) !== summary) o.body = cut(body, MACHINE_BODY_MAX);
  return o;
}

function typedJson(body: string): (Record<string, unknown> & { type: string }) | null {
  if (!body.startsWith('{')) return null;
  try {
    const j = JSON.parse(body);
    return typeof j.type === 'string' ? j : null;
  } catch { return null; }
}

/** One <teammate-message|agent-message|cross-session-message ATTRS>BODY</…> block. */
function blockItem(type: MachineType, attrText: string, rawBody: string): MachineInfo {
  const attrs = new Map(Array.from(attrText.matchAll(/([\w-]+)="([^"]*)"/g), (m) => [m[1], m[2]] as const));
  const from = attrs.get('teammate_id') || attrs.get('from-name') || attrs.get('from');
  const given = decode(attrs.get('summary') ?? '');
  const raw = rawBody.trim();
  const j = typedJson(raw);
  const body = decode(raw);
  if (!j) return item(type, summarise(given || firstParagraph(body)) || 'sent a message', from, body);
  if (j.type === 'idle_notification') {
    const text = decode(str(j.result) || str(j.failureReason));
    const summary = given || decode(str(j.summary)) || summarise(firstParagraph(text)) || 'is idle';
    return item('idle', summarise(j.idleReason === 'failed' ? `failed: ${summary}` : summary), from, text);
  }
  const text = decode(str(j.content) || str(j.reason) || str(j.feedback));
  return item(type, summarise(given || summarise(firstParagraph(text)) || j.type.replace(/_/g, ' ')), from, text);
}

function envelopeItems(afterHead: string): MachineInfo[] {
  let rest = afterHead;
  for (const trailer of TRAILERS) {
    const k = rest.indexOf(trailer);
    if (k >= 0) rest = rest.slice(0, k);
  }
  const blocks = Array.from(
    rest.matchAll(/<(teammate-message|agent-message|cross-session-message)\b([^>]*)>([\s\S]*?)<\/\1>/g),
    (m) => blockItem(m[1] === 'cross-session-message' ? 'peer' : 'teammate', m[2], m[3]),
  );
  if (blocks.length > 0) return blocks;
  const text = decode(rest.trim());
  return [item('teammate', summarise(firstParagraph(text)) || 'Message from another agent', undefined, text)];
}

export function classifyUserText(raw: string, meta?: { compact?: boolean }): Classified {
  const t = raw.replace(/\r\n/g, '\n')
    .replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/g, '').trim();
  if (!t) return { kind: 'drop' };
  if (t.startsWith('<observed_from_primary_session') || t.startsWith('<local-command-caveat')) return { kind: 'drop' };
  if (meta?.compact || t.startsWith('This session is being continued from a previous conversation')
    || t.startsWith('<artifact-content-authored-by-others')) {
    return machine(item('compact', 'Earlier messages were summarised to save space'));
  }
  if (t.startsWith('[Request interrupted by user')) return machine(item('interrupt', 'You stopped the agent'));
  if (t.startsWith(ENVELOPE)) return machine(...envelopeItems(t.slice(ENVELOPE.length)));

  const notice = noticeText(t);
  if (notice) return machine(item('task', decode(notice), undefined, decode(TAG(t, 'result'))));

  const bare = /^<(cross-session-message|agent-message)\b([^>]*)>([\s\S]*?)(?:<\/\1>|$)/.exec(t);
  if (bare) return machine(blockItem('peer', bare[2], bare[3]));

  if (t.startsWith('<bash-input>')) {
    const out = [TAG(t, 'bash-stdout'), TAG(t, 'bash-stderr')].filter(Boolean).join('\n');
    return machine(item('command', summarise(decode(`! ${TAG(t, 'bash-input')}`)), undefined, decode(out)));
  }
  if (/^<(?:bash|local-command)-(?:stdout|stderr)>/.test(t)) {
    const out = Array.from(t.matchAll(/<((?:bash|local-command)-(?:stdout|stderr))>([\s\S]*?)<\/\1>/g), (m) => m[2].trim())
      .filter(Boolean).join('\n');
    return out ? machine(item('command', 'Command output', undefined, decode(out))) : { kind: 'drop' };
  }

  const text = readableUserText(
    t.replace(/<pasted_content\b[^>]*>([\s\S]*?)<\/pasted_content>/g, (_m, inner: string) => inner.trim()),
  ).trim();
  return text ? { kind: 'human', text } : { kind: 'drop' };
}
