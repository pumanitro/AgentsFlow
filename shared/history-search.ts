// Matching for the History search field on the home screen: words in any order
// plus dates in the forms people actually type ("11 dec", "December 11th",
// "2026-12-11", "yesterday"). Pure on purpose: no DOM, no React, no Node APIs,
// so the rules can be unit-tested away from the component.

/** One history row, prepared once for matching. */
export interface HistoryDoc {
  text: string; // foldText() of the row's searchable parts joined with "\n"
  days: number[]; // LOCAL calendar days as y*10000 + m*100 + d (started, finished); never 0 or NaN
}

export interface DateTerm {
  month: number; // 1-12
  day?: number; // 1-31; absent = whole month
  year?: number; // absent = any year
  raw: string; // folded query fragment it came from: "11 december", "dec", "yesterday"
  // NOT global (a `g` regex keeps state between calls). Only for day+month terms
  // typed as a date: finds that date written in folded text.
  textRe?: RegExp;
}

export interface HistoryQuery {
  words: string[][]; // one entry per required word: [typed form, ...variants]
  dates: DateTerm[];
  empty: boolean; // true = nothing to filter by
}

const MONTHS = [
  'jan(?:uary)?', 'feb(?:ruary)?', 'mar(?:ch)?', 'apr(?:il)?', 'may', 'june?', 'july?', 'aug(?:ust)?',
  'sep(?:t(?:ember)?)?', 'oct(?:ober)?', 'nov(?:ember)?', 'dec(?:ember)?',
];
const MONTH = `(${MONTHS.join('|')})`;

// Small words of a spoken sentence ("council deliveries from 11 December").
// Requiring them would hide the very rows the sentence describes.
const FILLER = new Set(
  'a an and the of from on in at to for by with about chat chats conversation conversations'.split(' '),
);

const NON_ASCII = /[^\x00-\x7f]/;

function foldUnit(ch: string): string {
  if (ch === 'ł' || ch === 'Ł') return 'l'; // a letter of its own in Unicode, so NFD leaves it alone
  const nfd = ch.normalize('NFD');
  // Only strip real accents. Other scripts (Hangul) decompose into letters,
  // and keeping just the first of those would make different words equal.
  const base = nfd.length > 1 && /^\p{M}+$/u.test(nfd.slice(1)) ? nfd[0] : ch;
  const low = base.toLowerCase();
  return low.length === 1 ? low : ch;
}

/** Lower-case and accent-free, with the SAME LENGTH as the input, so an offset
 * found in the folded text is also the offset in the original. */
export function foldText(s: string): string {
  if (!NON_ASCII.test(s)) return s.toLowerCase();
  let out = '';
  for (let i = 0; i < s.length; i++) out += s.charCodeAt(i) < 128 ? s[i] : foldUnit(s[i]);
  const low = out.toLowerCase();
  return low.length === s.length ? low : out;
}

/** The local calendar day of an epoch-ms time, 0 when there is no valid time. */
export function dayKey(ts: number): number {
  if (!ts) return 0;
  const d = new Date(ts);
  return (d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate()) || 0;
}

/** The word itself plus its singular/plural twin: "deliveries" also finds "delivery". */
export function wordVariants(word: string): string[] {
  const out = [word];
  if (word.length < 4) return out;
  if (word.endsWith('ies')) {
    out.push(`${word.slice(0, -3)}y`);
  } else if (word.endsWith('s') && !/(?:ss|us|is)$/.test(word)) {
    out.push(word.slice(0, -1));
    if (/(?:ch|sh|x|z)es$/.test(word)) out.push(word.slice(0, -2));
  } else if (/[^aeiou]y$/.test(word)) {
    out.push(`${word.slice(0, -1)}ies`);
  }
  return out;
}

export function buildHistoryDoc(
  parts: ReadonlyArray<string | null | undefined>,
  timestamps: ReadonlyArray<number | null | undefined>,
): HistoryDoc {
  return {
    // NFC first: a name copied from a macOS path carries its accents as separate characters.
    text: foldText(parts.map((p) => p || '').join('\n').normalize('NFC')),
    days: timestamps.map((t) => dayKey(t || 0)).filter((k) => k > 0),
  };
}

// Every way a given day is written in titles and summaries.
function dateTextRe(month: number, day: number, year?: number): RegExp {
  const mon = `(?:${MONTHS[month - 1]})`;
  const tail = year ? `(?:,?\\s+${year}(?!\\d))` : '';
  const alts = [
    `(?<!\\d)${year ?? '\\d{4}'}[-/.]0?${month}[-/.]0?${day}(?!\\d)`, // 2026-12-11
    `(?<![\\d:.])0?${day}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${mon}(?![a-z])${tail}`, // 11 Dec, 11th of December
    `(?<![a-z])${mon}\\.?\\s+0?${day}(?:st|nd|rd|th)?(?![\\d:])${tail}`, // Dec 11; not the time in "Dec 05:00"
  ];
  if (!year) {
    // 12-11, zero-padded only: anything looser collides with ranges and versions.
    const pad = (n: number) => String(n).padStart(2, '0');
    alts.push(`(?<![\\d\\-/.])${pad(month)}-${pad(day)}(?![\\d\\-/.:])`);
  }
  return new RegExp(alts.join('|'));
}

const monthOf = (word: string): number => MONTHS.findIndex((m) => new RegExp(`^(?:${m})$`).test(word)) + 1;
const num = (s: string | undefined): number | undefined => (s ? Number(s) : undefined);

type DateParts = Pick<DateTerm, 'month' | 'day' | 'year'>;

// Tried in this order; each hit is cut out of the query before the next form runs.
const DATE_FORMS: Array<{ re: RegExp; read: (m: RegExpExecArray) => DateParts }> = [
  {
    re: /(?<!\d)(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/g,
    read: (m) => ({ year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) }),
  },
  {
    re: new RegExp(`(?<![\\d:.])(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}(?![a-z])(?:,?\\s+(\\d{4})(?!\\d))?`, 'g'),
    read: (m) => ({ day: Number(m[1]), month: monthOf(m[2]), year: num(m[3]) }),
  },
  {
    re: new RegExp(`(?<![a-z])${MONTH}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?![\\d:])(?:,?\\s+(\\d{4})(?!\\d))?`, 'g'),
    read: (m) => ({ month: monthOf(m[1]), day: Number(m[2]), year: num(m[3]) }),
  },
  {
    re: new RegExp(`(?<![a-z0-9])${MONTH}(?![a-z0-9])(?:\\s+(\\d{4})(?!\\d))?`, 'g'),
    read: (m) => ({ month: monthOf(m[1]), year: num(m[2]) }),
  },
];

const isRealDate = (d: DateParts) =>
  d.month >= 1 && d.month <= 12 && (d.day === undefined || (d.day >= 1 && d.day <= 31));

export function parseHistoryQuery(raw: string, now: number = Date.now()): HistoryQuery {
  let rest = foldText(raw.normalize('NFC'));
  const dates: DateTerm[] = [];

  for (const { re, read } of DATE_FORMS) {
    re.lastIndex = 0;
    for (let m = re.exec(rest); m; m = re.exec(rest)) {
      const d = read(m);
      if (!isRealDate(d)) continue; // "45 dec": leave the text for the later forms and the words
      dates.push({ ...d, raw: m[0].trim(), textRe: d.day ? dateTextRe(d.month, d.day, d.year) : undefined });
      rest = `${rest.slice(0, m.index)} ${rest.slice(m.index + m[0].length)}`;
      re.lastIndex = m.index;
    }
  }

  for (const [word, daysAgo] of [['today', 0], ['yesterday', 1]] as const) {
    const m = new RegExp(`(?<![a-z0-9])${word}(?![a-z0-9])`).exec(rest);
    if (!m) continue;
    const d = new Date(now);
    d.setDate(d.getDate() - daysAgo); // calendar step, so a clock change cannot skip a day
    dates.push({ year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), raw: word });
    rest = `${rest.slice(0, m.index)} ${rest.slice(m.index + word.length)}`;
  }

  let words = rest
    .split(/\s+/)
    .map((w) => w.replace(/^["'“”‘’(),;!?]+|["'“”‘’(),;!?.]+$/g, ''))
    .filter(Boolean);
  // A query of fillers alone stays literal: "in" is on the way to "influence".
  if (dates.length > 0 || words.some((w) => !FILLER.has(w))) words = words.filter((w) => !FILLER.has(w));

  return { words: words.map(wordVariants), dates, empty: words.length === 0 && dates.length === 0 };
}

function matchesDate(doc: HistoryDoc, d: DateTerm): boolean {
  const onDay = doc.days.some(
    (k) =>
      Math.floor(k / 100) % 100 === d.month &&
      (d.day === undefined || k % 100 === d.day) &&
      (d.year === undefined || Math.floor(k / 10000) === d.year),
  );
  return onDay || (d.textRe ? d.textRe.test(doc.text) : doc.text.includes(d.raw));
}

/** Every word and every date must hit; order never matters. */
export function matchesHistoryDoc(doc: HistoryDoc, q: HistoryQuery): boolean {
  return (
    q.words.every((variants) => variants.some((v) => doc.text.includes(v))) &&
    q.dates.every((d) => matchesDate(doc, d))
  );
}

/** [start, end) offsets into the ORIGINAL text; sorted, overlaps merged. */
export function highlightRanges(text: string, q: HistoryQuery): Array<[number, number]> {
  if (q.empty || !text) return [];
  const folded = foldText(text);
  const hits: Array<[number, number]> = [];
  const addAll = (needle: string) => {
    for (let i = folded.indexOf(needle); i >= 0; i = folded.indexOf(needle, i + needle.length)) {
      hits.push([i, i + needle.length]);
    }
  };
  q.words.forEach((variants) => variants.forEach(addAll));
  for (const d of q.dates) {
    if (!d.textRe) addAll(d.raw);
    else for (const m of folded.matchAll(new RegExp(d.textRe.source, 'g'))) hits.push([m.index!, m.index! + m[0].length]);
  }
  hits.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of hits) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}
