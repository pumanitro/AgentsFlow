// The lines exchanged with `claude -p --input-format stream-json`, and what they mean in plain words.
import type { VoiceBrainOptions } from '../contracts';

/** One stdout line. Only the fields the brain reads are named; unknown events pass through untouched. */
export interface ClaudeEvent {
  type?: string; subtype?: string; session_id?: string; model?: string; apiKeySource?: string;
  parent_tool_use_id?: string | null; error?: unknown;
  event?: {
    type?: string; index?: number;
    content_block?: { type?: string; name?: string };
    delta?: { type?: string; text?: string; partial_json?: string };
  };
  response?: { subtype?: string; request_id?: string; response?: { account?: ClaudeAccount } };
  rate_limit_info?: { status?: string; resetsAt?: number };
  is_error?: boolean; result?: unknown; errors?: unknown;
}
export interface ClaudeAccount { apiKeySource?: string; tokenSource?: string; apiProvider?: string; subscriptionType?: string }

export function claudeArgs(o: Pick<VoiceBrainOptions, 'model' | 'effort' | 'systemPrompt'>, session: { id: string; resume: boolean }): string[] {
  return [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--model', o.model, '--permission-mode', 'bypassPermissions', '--strict-mcp-config', '--append-system-prompt', o.systemPrompt,
    session.resume ? '--resume' : '--session-id', session.id,
    ...(o.effort ? ['--effort', o.effort] : []),
  ];
}

export const userMessage = (text: string): object => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
export const controlRequest = (id: string, subtype: 'initialize' | 'interrupt'): object => ({ type: 'control_request', request_id: id, request: { subtype } });

/** Splits a stdout stream into events. Not `readline`: it also breaks lines at U+2028, which JSON may contain. */
export function createEventReader(onEvent: (e: ClaudeEvent) => void): (data: string) => void {
  let partial: string[] = [];
  return (data) => {
    const lines = data.split('\n');
    partial.push(lines[0]);
    if (lines.length === 1) return;
    lines[0] = partial.join('');
    partial = [lines.pop()!];
    for (const line of lines) {
      let e: unknown;
      try { e = JSON.parse(line); } catch { continue; }
      if (e && typeof e === 'object') onEvent(e as ClaudeEvent);
    }
  };
}

// ---- subscription only ----

const PAID = 'Voice is set to use the Claude subscription only, but Claude reported a different way of paying';

/** `initialize` names the login before any model call. Returns the reason to refuse it, or null for a subscription login. */
export function refuseAccount(a: ClaudeAccount | undefined): string | null {
  if (a?.apiKeySource && a.apiKeySource !== 'none') return `${PAID} (API key).`;
  if (/^(ANTHROPIC_|apiKeyHelper)/.test(a?.tokenSource ?? '')) return `${PAID} (custom token).`;
  if (a?.apiProvider && a.apiProvider !== 'firstParty') return `${PAID} (another provider).`;
  return null;
}

/** Second guard, on `system:init`: a subscription login reports exactly "none". */
export const refuseKeySource = (source: unknown): string | null => (source === 'none' ? null : `${PAID} (API key).`);

// ---- tool summaries ----

const TELLING = ['command', 'file_path', 'notebook_path', 'pattern', 'query', 'url', 'skill', 'description', 'prompt'];
const SUMMARY_MAX = 120;

/** One line about a tool call from its (possibly unfinished) input JSON; null while no telling field is complete. */
export function toolSummary(name: string, inputJson: string): string | null {
  for (const key of TELLING) {
    const m = new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(inputJson);
    if (!m) continue;
    let value: string;
    try { value = JSON.parse(m[1]); } catch { continue; }
    const line = `${name}: ${value.replace(/\s+/g, ' ').trim()}`;
    return line.length > SUMMARY_MAX ? `${line.slice(0, SUMMARY_MAX - 1).trimEnd()}…` : line;
  }
  return null;
}

// ---- failures in plain words ----

const REASONS: [RegExp, string][] = [
  [/rate_limit|usage limit|session limit|weekly limit|hit your .*limit/i, 'The Claude usage limit is reached.'],
  [/authentication|oauth|log ?in|invalid api key|401/i, 'Claude is not logged in on the Mac.'],
  [/billing|credit balance/i, 'Claude refused the request because of a billing problem.'],
  [/overloaded|server_error|50[0-9]|529/i, 'Claude is overloaded right now.'],
  [/prompt is too long|context/i, 'The voice conversation got too long for Claude.'],
  [/connection|network|fetch failed|ENOTFOUND|ECONN|timed? ?out/i, 'The Mac could not reach Claude.'],
];

/** A short reason for a failed turn. Claude's own text is only classified, never repeated: it can hold private content. */
export function failureReason(details: { code?: unknown; text?: unknown; resetsAt?: number }): string {
  if (details.resetsAt) {
    const at = new Date(details.resetsAt * 1000);
    const time = `${at.getHours()}:${String(at.getMinutes()).padStart(2, '0')}`;
    const far = at.getTime() - Date.now() > 20 * 60 * 60_000;
    return `The Claude usage limit is reached. It resets ${far ? `on ${at.toLocaleDateString('en-US', { weekday: 'long' })} ` : ''}at ${time}.`;
  }
  for (const source of [details.code, details.text]) {
    if (typeof source !== 'string') continue;
    const hit = REASONS.find(([re]) => re.test(source));
    if (hit) return hit[1];
  }
  return 'Claude stopped with an error.';
}
