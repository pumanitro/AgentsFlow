import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  buildHistoryDoc,
  dayKey,
  foldText,
  highlightRanges,
  matchesHistoryDoc,
  parseHistoryQuery,
  wordVariants,
} from '../shared/history-search';

// Local times throughout, so the suite passes in any timezone.
const dec = (day: number, h = 12, m = 0) => new Date(2026, 11, day, h, m).getTime();
const NOW = dec(22, 18, 0);

// Rows modelled on real history titles.
const ROWS = {
  A: buildHistoryDoc(['Council deliveries · 11 Dec 07:00', 'stopped', 'atlas', 'routine'], [dec(11, 7), dec(11, 10, 31)]),
  B: buildHistoryDoc(['Quick wins · game council · 2026-12-11 · run qw1211\n\n/bulk-delivery quick-wins c', 'stopped'], [dec(11, 7, 2), null]),
  C: buildHistoryDoc(['Full backlog · council lanes · 2026-12-11 · run lb1211\n\n/bulk-delivery full-back', 'stopped'], [dec(11, 7, 4), null]),
  D: buildHistoryDoc(['Council day · 11 Dec 05:00', 'both council reports served; deliveries routine running'], [dec(11, 5), dec(11, 20)]),
  E: buildHistoryDoc(['Council watchdog · 11 Dec 06:30', 'stopped'], [dec(11, 6, 30), dec(11, 9)]),
  F: buildHistoryDoc(['Council deliveries · 5 Dec 11:48', '4 council approval pages built'], [dec(5, 11, 48), dec(7)]),
  G: buildHistoryDoc(['Reddit daily · 11 Dec 01:00', 'Reddit ban retro report delivered'], [dec(11, 1), dec(17)]),
  H: buildHistoryDoc(['Council day · 16 Dec 05:00', '12-11 council gate closed; 4 approval pages unanswered'], [dec(16, 5), dec(17)]),
  I: buildHistoryDoc(['Council day · 9 Dec 05:00', 'both 2026-12-09 council reports ready; four deliveries running'], [dec(9, 5), dec(22, 9)]),
  J: buildHistoryDoc(['Deploy + test + simulations runs', 'task'], [dec(3), dec(3, 15)]),
  K: buildHistoryDoc(['Machine Off Diagnosis', 'mac studio offline 1 day', undefined, 'AgentsFlow'], [dec(7), dec(7, 15)]),
  L: buildHistoryDoc(['Przypomnienie zadań · 1 Dec 10:00', '8 zadań gotowe'], [dec(1, 10), dec(2)]),
};
const ALL = Object.keys(ROWS).join('');
const find = (query: string, now = NOW) => {
  const q = parseHistoryQuery(query, now);
  return Object.entries(ROWS).filter(([, doc]) => matchesHistoryDoc(doc, q)).map(([id]) => id).join('');
};
const marked = (text: string, query: string) =>
  highlightRanges(text, parseHistoryQuery(query, NOW)).map(([s, e]) => text.slice(s, e));

describe('history search: words and dates together', () => {
  it('finds the same chats however the sentence is put', () => {
    assert.equal(find('council deliveries from 11 December'), 'ABCD');
    assert.equal(find('11 dec council delivery'), 'ABCD');
    assert.equal(find('December 11th, 2026 council deliveries'), 'ABCD');
  });

  it('counts a date written in the summary, also as 12-11', () => {
    assert.equal(find('council 11 dec'), 'ABCDEH');
  });

  it('matches the day a chat started and the day it finished', () => {
    assert.equal(find('council 9 dec'), 'I');
    assert.equal(find('council 22 dec'), 'I');
    assert.equal(find('council 10 dec'), '');
  });
});

describe('history search: dates', () => {
  it('does not read the time in "Dec 05:00" as the 5th', () => {
    assert.equal(find('5 dec'), 'F');
  });

  it('takes an ISO date and respects its year', () => {
    assert.equal(find('2026-12-11'), 'ABCDEG');
    assert.equal(find('2026/12/11'), 'ABCDEG');
    assert.equal(find('2025-12-11'), '');
    assert.equal(find('11 dec 2025'), '');
  });

  it('takes a month alone', () => {
    assert.equal(find('dec'), ALL);
    assert.equal(find('december 2026'), ALL);
    assert.equal(find('nov'), '');
  });

  it('leaves an impossible day as a word', () => {
    const q = parseHistoryQuery('45 dec', NOW);
    assert.deepEqual(q.words, [['45']]);
    assert.deepEqual(q.dates.map((d) => [d.month, d.day, d.raw]), [[12, undefined, 'dec']]);
    assert.equal(find('45 dec'), '');
    assert.deepEqual(parseHistoryQuery('2026-13-01', NOW).dates, []);
  });

  it('resolves today and yesterday against the given now', () => {
    assert.equal(find('today'), 'I');
    assert.equal(find('yesterday'), '');
    assert.equal(find('yesterday', dec(12, 0, 5)), 'ABCDEG');
    const [d] = parseHistoryQuery('yesterday', new Date(2027, 0, 1, 0, 5).getTime()).dates;
    assert.deepEqual([d.year, d.month, d.day], [2026, 12, 31]);
  });

  it('keys days by local calendar date', () => {
    assert.equal(dayKey(new Date(2026, 11, 11, 0, 1).getTime()), 20261211);
    assert.equal(dayKey(new Date(2026, 11, 11, 23, 59).getTime()), 20261211);
    assert.equal(dayKey(0), 0);
    assert.equal(dayKey(NaN), 0);
    assert.deepEqual(buildHistoryDoc(['x'], [null, undefined, NaN, 0]).days, []);
  });
});

describe('history search: words', () => {
  it('matches inside words, and singular and plural alike', () => {
    assert.equal(find('deliver'), 'ABCDFGI');
    assert.equal(find('deliveries'), find('delivery'));
    assert.equal(find('deliveries'), 'ABCDFI');
  });

  it('covers peer name, kind label, tasks and accents', () => {
    assert.equal(find('agentsflow'), 'K');
    assert.equal(find('routine'), 'AD');
    assert.equal(find('tasks'), 'J');
    assert.equal(find('zadan'), 'L');
    assert.equal(find('ZADAŃ'), 'L');
    assert.equal(find('zadań'.normalize('NFD')), 'L');
  });

  it('drops filler words unless they are the whole query', () => {
    assert.deepEqual(parseHistoryQuery('the council', NOW), parseHistoryQuery('council', NOW));
    assert.deepEqual(parseHistoryQuery('from', NOW).words, [['from']]);
  });

  it('treats a blank query as no filter', () => {
    for (const q of ['', '   ', '\n\t']) {
      assert.equal(parseHistoryQuery(q, NOW).empty, true);
      assert.equal(find(q), ALL);
    }
  });

  it('knows the regular plural forms', () => {
    assert.deepEqual(wordVariants('deliveries'), ['deliveries', 'delivery']);
    assert.deepEqual(wordVariants('delivery'), ['delivery', 'deliveries']);
    assert.deepEqual(wordVariants('tasks'), ['tasks', 'task']);
    assert.deepEqual(wordVariants('batches'), ['batches', 'batche', 'batch']);
    for (const w of ['day', 'process', 'status', 'analysis', 'dec', 'relay']) {
      assert.deepEqual(wordVariants(w), [w]);
    }
  });

  it('folds case and accents without changing the length', () => {
    for (const s of ['Zażółć GĘŚLĄ jaźń', 'İstanbul · ŁÓDŹ', '한국어 test', 'emoji 🎨 Ünï', 'plain ASCII']) {
      assert.equal(foldText(s).length, s.length, s);
    }
    assert.equal(foldText('Zażółć GĘŚLĄ jaźń'), 'zazolc gesla jazn');
    assert.notEqual(foldText('한'), foldText('하'));
  });
});

describe('highlightRanges', () => {
  it('marks words, variants and written dates on the original text', () => {
    assert.deepEqual(marked('Council deliveries · 11 Dec 07:00', 'council delivery from december 11'), ['Council', 'deliveries', '11 Dec']);
    assert.deepEqual(marked('game council · 2026-12-11 · /bulk-delivery', '11 dec deliveries'), ['2026-12-11', 'delivery']);
    assert.deepEqual(marked('8 zadań · ŁÓDŹ', 'lodz zadan'), ['zadań', 'ŁÓDŹ']);
  });

  it('returns sorted, merged offsets', () => {
    assert.deepEqual(highlightRanges('abcdef abc', parseHistoryQuery('cde abc', NOW)), [[0, 5], [7, 10]]);
  });

  it('marks nothing for an empty query', () => {
    assert.deepEqual(highlightRanges('Council', parseHistoryQuery('  ', NOW)), []);
  });

  it('gives the same answer when the query is reused', () => {
    const q = parseHistoryQuery('11 dec', NOW);
    for (let i = 0; i < 3; i++) {
      assert.equal(matchesHistoryDoc(ROWS.H, q), true);
      assert.deepEqual(highlightRanges('x 11 Dec', q), [[2, 8]]);
    }
  });
});

describe('history search: speed', () => {
  it('filters 5,000 rows by 20 queries in under 2 seconds', () => {
    const docs = Array.from({ length: 5000 }, (_, i) =>
      buildHistoryDoc([`Council run ${i} · ${(i % 28) + 1} Nov 07:00`, 'summary words '.repeat(20), 'peer'], [dec((i % 28) + 1)]));
    const queries = ['council 11 dec', '2026-12-11', 'december', 'deliveries', 'nov 5 2026'];
    const t0 = performance.now();
    for (let n = 0; n < 20; n++) {
      const q = parseHistoryQuery(queries[n % queries.length], NOW);
      docs.filter((d) => matchesHistoryDoc(d, q));
    }
    const ms = performance.now() - t0;
    assert.ok(ms < 2000, `took ${Math.round(ms)} ms`);
  });
});
