// What was said since the last request to the brain. The voice model's
// delegation event carries no text, so this is the only record of the request.

export type Speaker = 'user' | 'assistant' | 'typed';
export interface LedgerEntry { speaker: Speaker; text: string; startMs: number | null; endMs: number | null; at: number }
export interface LedgerSlice { user: string; typed: string[]; assistant: string }

export interface Ledger {
  add(e: LedgerEntry): void;
  /** Arrival time of the newest user speech delta, or null. */
  lastUserAt(): number | null;
  /** Everything since the previous take, and starts the next slice. */
  take(): LedgerSlice;
}

export function createLedger(): Ledger {
  let entries: LedgerEntry[] = [];
  let userAt: number | null = null;

  /** Deltas of one stretch of speech join as they came; a change of speaker in between is a word boundary. */
  const joined = (speaker: Speaker): string => {
    let out = '';
    let previous: Speaker | null = null;
    for (const e of entries) {
      if (e.speaker === speaker) out += (previous !== null && previous !== speaker ? ' ' : '') + e.text;
      previous = e.speaker;
    }
    return out.replace(/\s+/g, ' ').trim();
  };

  return {
    add(e) { entries.push(e); if (e.speaker === 'user') userAt = e.at; },
    lastUserAt: () => userAt,
    take() {
      const slice = { user: joined('user'), typed: entries.filter((e) => e.speaker === 'typed').map((e) => e.text), assistant: joined('assistant') };
      entries = [];
      return slice;
    },
  };
}

export interface TaskLine { title: string; outcome: string | null }

/** The request as the brain sees it. Lines in brackets come from the app, not the user. */
export function renderRequest(o: { turn: number; slice: LedgerSlice; interrupted: boolean; tasks: TaskLine[] }): string {
  const { user, typed, assistant } = o.slice;
  const lines = [`[voice turn ${o.turn}]`];
  if (o.interrupted) lines.push('The user interrupted your previous answer; it was cut off.');
  if (user || !typed.length) lines.push(`User said (speech-to-text, may contain errors): "${user}"`);
  if (!user && !typed.length) lines.push('No transcript arrived. Ask the user to repeat.');
  for (const t of typed) lines.push(`User typed: "${t}"`);
  if (assistant) lines.push(`Assistant already said aloud: "${assistant}"`);
  if (o.tasks.length) {
    lines.push('[tasks]');
    for (const t of o.tasks) lines.push(`- "${t.title}": ${t.outcome === null ? 'still running' : `finished: ${t.outcome}`}`);
  }
  return lines.join('\n');
}
