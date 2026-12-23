// Turns Claude's streamed text into pieces fit to be read aloud, and pulls out the <task> hand-overs.
import type { SpeechChunker } from '../contracts';

const MIN_CHARS = 60;
const MAX_CHARS = 1000;
const MAX_WAIT_MS = 700;

// ---- one sentence, cleaned for speech ----

/** Removes a match but keeps the punctuation that ended the sentence around it. */
const dropKeepingEnd = (m: string): string => /[.,!?;:…]*$/.exec(m)![0];

/** Markdown, code marks, links and paths out; plain words stay. */
export function speakable(raw: string): string {
  const text = raw
    .replace(/^\s*(?:[-*_]\s*){3,}$/gm, '')                                    // horizontal rule
    .replace(/^\s*\|?[\s:|-]*-{3}[\s:|-]*$/gm, '')                             // table separator
    .replace(/^\s*(?:>\s*)*(?:#{1,6}\s+|[-*+•]\s+(?:\[[ xX]\]\s+)?)?/gm, '')   // quote, heading, bullet, checkbox
    .replace(/^\s*(?:\*\*)?\d+[.)]\s+(?=[^\p{Ll}\s])/gmu, '')                  // "1. Item", but not "22. grudnia"
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')                                      // image
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')                                   // link: its text stays
    .replace(/<?\b(?:[a-z][a-z\d+.-]*:\/\/|www\.)[^\s<>)\]]+>?/gi, dropKeepingEnd)
    .replace(/`([^`\s]*[/\\][^`\s]*)`/g, '')                                   // a path in code marks
    .replace(/<\/?[a-z][^<>]*>/gi, '')
    .replace(/(?<![\p{L}\p{N}/.])(?:~|\.{1,2})?\/[\w.@~-][^\s,;:()"'”»`*]*/gu, dropKeepingEnd)   // absolute, home or dotted path
    .replace(/\b[a-z]:\\[^\s,;()"'”»`*]+/gi, dropKeepingEnd)
    .replace(/(?<![\p{L}\p{N}])[\w.@-]+(?:\/[\w.@-]+)*\/[\w.@-]*\.[a-z]\w{0,7}\b/giu, '')         // src/file.ts; not 24/7 or i/lub
    .replace(/(?<![\p{L}\p{N}*])(\*{1,3}|~~)(?=\S)(.+?)(?<=\S)\1(?![\p{L}\p{N}*])/gu, '$2')
    .replace(/(?<![\p{L}\p{N}_])(_{1,2})(?=\S)(.+?)(?<=\S)\1(?![\p{L}\p{N}_])/gu, '$2')
    .replace(/`|\*{2,}|~~|^\s*\*(?=\S)|(?<=\S)\*\s*$/g, '')
    .replace(/^\s*\||\|\s*$/gm, '').replace(/\s*\|\s*/g, ', ')                 // table cells
    .replace(/\(\s*\)|\[\s*\]|„\s*”|"\s*"/g, '')
    .replace(/\s+/g, ' ')
    .replace(/ ([.,!?;:…]+)(?= |$)/g, '$1')
    .trim();
  return /[\p{L}\p{N}]/u.test(text) ? text : '';
}

// ---- sentence boundaries ----

/** Never end a sentence, whatever follows. */
const ABBREVIATIONS = new Set(['np', 'tzn', 'tzw', 'tj', 'm.in', 'ul', 'al', 'św', 'dr', 'prof', 'mgr', 'inż', 'ks', 'gen', 'hab', 'e.g', 'i.e', 'mr', 'mrs', 'ms', 'vs']);
/** Do not end a sentence when a number follows: "ok. 15 minut", but "Ok. Zrobię to." */
const BEFORE_NUMBER = new Set(['ok', 'nr', 'no', 'godz', 'str', 'tel', 'art', 'ust', 'pkt', 'poz', 'min', 'max', 'maks']);

function endsSentence(before: string, mark: string, next: string): boolean {
  if (/[!?]/.test(mark)) return true;
  if (/\p{Ll}/u.test(next)) return false;                                      // "22. grudnia", "itd. oraz", "no… dobrze"
  if (mark !== '.') return true;
  if (/^[\s*#>•-]*\d+$/.test(before)) return false;                            // the number of a list item
  const word = /[\p{L}\p{N}.]*$/u.exec(before)![0];
  if (/^\p{Lu}$/u.test(word)) return false;                                    // an initial: "J. Kowalski"
  const w = word.toLowerCase();
  return !ABBREVIATIONS.has(w) && !(/\d/.test(next) && BEFORE_NUMBER.has(w));
}

/** Cuts complete sentences off the front. The rest stays: a boundary is only certain once the next word has begun. */
function takeSentences(text: string): [string[], string] {
  const out: string[] = [];
  let from = 0;
  for (const m of text.matchAll(/([.!?…]+)["'”’»)\]*_`]*(\s+)(?=\S)|\n+/g)) {
    const end = m.index + m[0].length;
    const isEnd = m[1] === undefined || m[2].includes('\n') || endsSentence(text.slice(from, m.index), m[1], text[end]);
    if (!isEnd) continue;
    out.push(text.slice(from, end));
    from = end;
  }
  return [out, text.slice(from)];
}

/** Pieces of at most `max` characters, cut after a comma if there is a late one, otherwise at a space. */
function split(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const head = rest.slice(0, max);
    const comma = head.lastIndexOf(', ') + 1;
    const cut = comma > max / 2 ? comma : rest.slice(0, max + 1).lastIndexOf(' ');
    const at = cut > 0 ? cut : max;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}

// ---- hand-overs ----

const BLOCK = /<task(?=[\s>])[\s\S]*?<\/task\s*>/i;
const OPEN = /<task(?=[\s>])/i;
const PARTIAL_OPEN = /<(?:t(?:a(?:s(?:k)?)?)?)?$/i;

function parseTask(block: string): { title: string; brief: string } | null {
  // Quoted ">" is allowed in the title; a title with broken quotes falls back to the first ">".
  const open = (/^<task(?:\s+[\w-]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*>/i.exec(block) ?? /^<task[^>]*>/i.exec(block))?.[0];
  if (!open) return null;
  const brief = block.slice(open.length).replace(/<\/task\s*>$/i, '').trim();
  const t = /title\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(open);
  const title = (t?.[1] ?? t?.[2] ?? '').trim() || brief.split(/\s+/).slice(0, 8).join(' ');
  return brief ? { title, brief } : null;
}

/** Text up to `hold`, and the part that may still turn into something not to be spoken. */
const splitAt = (text: string, hold: number): [string, string] => (hold < 0 ? [text, ''] : [text.slice(0, hold), text.slice(hold)]);

export function createSpeechChunker(o: { maxChars?: number; minChars?: number; now?: () => number } = {}): SpeechChunker {
  const { maxChars = MAX_CHARS, minChars = MIN_CHARS, now = Date.now } = o;
  const tasks: { title: string; brief: string }[] = [];
  let raw = '';          // may hold an unfinished <task>
  let prose = '';        // tasks removed; may hold an unfinished code fence
  let open = '';         // the sentence being written
  let pending = '';      // clean sentences waiting to be long enough
  let lastAt = -Infinity;

  function run(ended: boolean): string[] {
    const out: string[] = [];
    const release = (): void => { if (pending) { out.push(pending); pending = ''; lastAt = now(); } };

    for (let m = BLOCK.exec(raw); m; m = BLOCK.exec(raw)) {
      const task = parseTask(m[0]);
      if (task) tasks.push(task);
      raw = `${raw.slice(0, m.index)}\n${raw.slice(m.index + m[0].length)}`;
    }
    const unclosed = raw.search(OPEN);
    let [spoken, held] = splitAt(raw, unclosed >= 0 || ended ? unclosed : raw.search(PARTIAL_OPEN));
    raw = held;
    // The sentence before a hand-over is finished: speak it while the brief is still being written.
    if (unclosed >= 0 && spoken) spoken += '\n';

    prose = (prose + spoken).replace(/```[\s\S]*?```/g, '\n');
    const fence = prose.indexOf('```');
    const [text, code] = splitAt(prose, fence >= 0 || ended ? fence : prose.search(/`{1,2}$/));
    prose = code;
    if (ended) { raw = ''; prose = ''; }   // an unfinished task or code block is neither spoken nor started

    let [sentences, rest] = takeSentences(open + text);
    const space = rest.lastIndexOf(' ');
    if (ended) { sentences.push(rest); rest = ''; }
    else if (rest.length > maxChars && space > 0) { sentences.push(rest.slice(0, space)); rest = rest.slice(space); }
    open = rest;

    for (const sentence of sentences) {
      let clean = speakable(sentence);
      if (!clean) continue;
      if (/\n/.test(sentence) && /[\p{L}\p{N})”"]$/u.test(clean)) clean += '.';   // a heading or list item has no full stop
      for (const piece of split(clean, maxChars)) {
        if (pending && pending.length + 1 + piece.length > maxChars) release();
        pending = pending ? `${pending} ${piece}` : piece;
        if (pending.length >= minChars || now() - lastAt >= MAX_WAIT_MS) release();
      }
    }
    if (ended || now() - lastAt >= MAX_WAIT_MS) release();
    return out;
  }

  return {
    push(delta) { raw += delta; return run(false); },
    flush: () => run(true),
    tasks,
  };
}
