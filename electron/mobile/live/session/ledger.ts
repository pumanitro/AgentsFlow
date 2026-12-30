// What was said since the last request to the brain. The voice model's
// delegation event carries no text, so this is the only record of the request.

export type Speaker = 'user' | 'assistant' | 'typed';
export interface LedgerEntry { speaker: Speaker; text: string; startMs: number | null; endMs: number | null; at: number }
/** `entries`: the raw pieces, for `restore`. */
export interface LedgerSlice { user: string; typed: string[]; assistant: string; entries: LedgerEntry[] }

export interface Ledger {
  add(e: LedgerEntry): void;
  /** Arrival time of the newest user speech delta, or null. */
  lastUserAt(): number | null;
  /** What the user has said since the previous take. Takes nothing. */
  userWords(): string;
  /** Everything since the previous take, and starts the next slice. */
  take(): LedgerSlice;
  /** Puts entries of an earlier slice back in front: their request was never answered. */
  restore(earlier: LedgerEntry[]): void;
  /** What no request has carried yet. */
  pending(): LedgerEntry[];
}

/** A pause shorter than this inside one speaker's words is not a word boundary, also when the other one talked over it. */
const SAME_BREATH_MS = 300;

export function createLedger(): Ledger {
  let entries: LedgerEntry[] = [];
  let userAt: number | null = null;

  /** Deltas of one stretch of speech join as they came. A change of speaker is a word boundary, unless both talk at once. */
  const joined = (speaker: Speaker): string => {
    let out = '';
    let previous: LedgerEntry | null = null;
    let own: LedgerEntry | null = null;
    for (const e of entries) {
      if (e.speaker === speaker) {
        const goesOn = own?.endMs != null && e.startMs !== null && e.startMs > (own.startMs ?? e.startMs) && e.startMs - own.endMs <= SAME_BREATH_MS;
        out += (previous && previous.speaker !== speaker && !goesOn ? ' ' : '') + e.text;
        own = e;
      }
      previous = e;
    }
    return out.replace(/\s+/g, ' ').trim();
  };

  /** The voice model is often in the middle of a word when a request is taken; that word belongs to the next one. */
  const splitWord = (): LedgerEntry | null => {
    let at = entries.length - 1;
    while (at >= 0 && entries[at].speaker !== 'assistant') at--;
    const word = at < 0 ? undefined : /[\p{L}\p{N}]+$/u.exec(entries[at].text)?.[0];
    if (!word) return null;
    const last = entries[at];
    entries = entries.map((e, i) => (i === at ? { ...last, text: last.text.slice(0, -word.length) } : e));
    return { ...last, text: word };
  };

  return {
    add(e) { entries.push(e); if (e.speaker === 'user') userAt = e.at; },
    lastUserAt: () => userAt,
    userWords: () => joined('user'),
    take() {
      const rest = splitWord();
      const slice = { user: joined('user'), typed: entries.filter((e) => e.speaker === 'typed').map((e) => e.text), assistant: joined('assistant'), entries };
      entries = rest ? [rest] : [];
      return slice;
    },
    restore(earlier) { entries = [...earlier, ...entries]; },
    pending: () => entries,
  };
}

export interface TaskLine { title: string; outcome: string | null }

/** The request as the brain sees it. Lines in brackets come from the app, not the user. */
export function renderRequest(o: { turn: number; slice: LedgerSlice; interrupted: boolean; link?: 'reconnected' | 'new call' | null; tasks: TaskLine[] }): string {
  const { user, typed, assistant } = o.slice;
  const lines = [`[voice turn ${o.turn}]`];
  if (o.link === 'new call') lines.push('This is a new call soon after the last one. Words left unanswered at the end of that call, if any, come first.');
  if (o.link === 'reconnected') lines.push('The voice link had dropped and is back. This is the same conversation; go on where it stopped.');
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
