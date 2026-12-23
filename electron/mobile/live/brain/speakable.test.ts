import test from 'node:test';
import assert from 'node:assert/strict';
import { createSpeechChunker, speakable } from './speakable';

/** Sentences as cut, one per chunk: every sentence is "long enough" and the clock never matters. */
const sentences = (text: string, step = 3): string[] => {
  const c = createSpeechChunker({ minChars: 1, now: () => 0 });
  const out: string[] = [];
  for (let i = 0; i < text.length; i += step) out.push(...c.push(text.slice(i, i + step)));
  return [...out, ...c.flush()];
};

test('Polish and English sentence boundaries', () => {
  const cases: [string, string[]][] = [
    ['Masz dwa spotkania. Pierwsze o 9.30, drugie później! Coś jeszcze?', ['Masz dwa spotkania.', 'Pierwsze o 9.30, drugie później!', 'Coś jeszcze?']],
    ['Spotkanie jest 22. grudnia przy ul. Długiej, np. o 15. Świetnie.', ['Spotkanie jest 22. grudnia przy ul. Długiej, np. o 15.', 'Świetnie.']],
    ['Zadzwoń do dr. Nowaka i prof. Żaka. Ósma pasuje.', ['Zadzwoń do dr. Nowaka i prof. Żaka.', 'Ósma pasuje.']],
    ['Kupiłem mleko, chleb itd. Potem wróciłem. To zajmie ok. 15 minut.', ['Kupiłem mleko, chleb itd.', 'Potem wróciłem.', 'To zajmie ok. 15 minut.']],
    ['Ok. Zrobię to. Autorem jest J. Kowalski, tzn. Jan.', ['Ok.', 'Zrobię to.', 'Autorem jest J. Kowalski, tzn. Jan.']],
    ['No… dobrze. „Tak.” Potem cisza… Koniec', ['No… dobrze.', '„Tak.”', 'Potem cisza…', 'Koniec']],
    ['Dr. Smith is in, e.g. on Mondays. He leaves at 5 p.m. Bye.', ['Dr. Smith is in, e.g. on Mondays.', 'He leaves at 5 p.m.', 'Bye.']],
    ['W 2026. roku. W 2025 było lepiej. 15 stopni.', ['W 2026. roku.', 'W 2025 było lepiej.', '15 stopni.']],
  ];
  for (const [text, want] of cases) for (const step of [1, 3, 1000]) assert.deepEqual(sentences(text, step), want);
});

test('markdown, code, links and paths are not spoken; ordinary slashes, stars and names are', () => {
  const cases: [string, string][] = [
    ['## **Plan** na *dziś*', 'Plan na dziś'],
    ['- [x] kup `mleko`', 'kup mleko'],
    ['1. Kup mleko', 'Kup mleko'],
    ['22. grudnia', '22. grudnia'],
    ['Zobacz [stronę banku](https://bank.pl/a?b=c) dziś.', 'Zobacz stronę banku dziś.'],
    ['Adres to https://example.com/x/y.', 'Adres to.'],
    ['Adres (www.example.com) jest nowy.', 'Adres jest nowy.'],
    ['Plik /Users/ja/notatki.txt jest gotowy.', 'Plik jest gotowy.'],
    ['Zmiana w ~/a/b.md, ./c/d i electron/mobile/live/index.ts.', 'Zmiana w, i.'],
    ['Folder `electron/mobile` jest pusty.', 'Folder jest pusty.'],
    ['Działa 24/7, 100 km/h, i/lub TCP/IP, 22/12/2026.', 'Działa 24/7, 100 km/h, i/lub TCP/IP, 22/12/2026.'],
    ['Wynik 2 * 3 * 4 oraz snake_case i a < b.', 'Wynik 2 * 3 * 4 oraz snake_case i a < b.'],
    ['> cytat <b>ważny</b>', 'cytat ważny'],
    ['| Ania | 3 |', 'Ania, 3'],
    ['|---|:-:|', ''],
    ['---', ''],
  ];
  for (const [raw, want] of cases) assert.equal(speakable(raw), want, raw);
});

test('a list is read as sentences and a code fence is skipped, however the text is split', () => {
  const text = 'Oto lista:\n- mleko\n- chleb\n\n```ts\nconst a = "Sekret. Tak.";\n```\nTo wszystko.';
  for (const step of [1, 2, 5, 1000]) assert.equal(sentences(text, step).join(' '), 'Oto lista: mleko. chleb. To wszystko.');
});

test('a <task> is collected and never spoken, at every split point', () => {
  const text = 'Zajmę się tym. <task title="Raport > Q4">Zrób raport. Użyj `a<b`.\n```\nkod\n```</task> Dam znać.';
  for (let cut = 0; cut <= text.length; cut += 1) {
    const c = createSpeechChunker({ minChars: 1, now: () => 0 });
    const said = [...c.push(text.slice(0, cut)), ...c.push(text.slice(cut)), ...c.flush()];
    assert.deepEqual(said, ['Zajmę się tym.', 'Dam znać.'], `cut at ${cut}`);
    assert.deepEqual(c.tasks, [{ title: 'Raport > Q4', brief: 'Zrób raport. Użyj `a<b`.\n```\nkod\n```' }]);
  }
});

test('task edge cases: two tasks, no title, broken quotes, empty, inside a fence, never closed', () => {
  const run = (text: string) => { const c = createSpeechChunker(); return { said: [...c.push(text), ...c.flush()].join(' '), tasks: c.tasks }; };
  assert.deepEqual(run('<task title="A">x</task><task title=\'B\'>y</task>'), { said: '', tasks: [{ title: 'A', brief: 'x' }, { title: 'B', brief: 'y' }] });
  assert.deepEqual(run('<task>Sprawdź pocztę</task>').tasks, [{ title: 'Sprawdź pocztę', brief: 'Sprawdź pocztę' }]);
  assert.deepEqual(run('<task title="A>brief</task>').tasks, [{ title: 'brief', brief: 'brief' }]);
  assert.deepEqual(run('Tak. <task title="A"> </task>'), { said: 'Tak.', tasks: [] });
  assert.deepEqual(run('```\n<task title="A">x</task>\n```'), { said: '', tasks: [{ title: 'A', brief: 'x' }] });
  assert.deepEqual(run('Zrobię to. <task title="A">usuń wszystko oprócz'), { said: 'Zrobię to.', tasks: [] });
});

test('the sentence before a hand-over is spoken while the brief is still being written', () => {
  const c = createSpeechChunker();
  assert.deepEqual(c.push('Zajmę się tym. <task title="A">dłu'), ['Zajmę się tym.']);
});

test('pacing: the first sentence at once, then about 60 characters or 700 ms', () => {
  let t = 1000;
  const c = createSpeechChunker({ now: () => t });
  assert.deepEqual(c.push('Tak. Masz czas. '), ['Tak.']);
  assert.deepEqual(c.push('Jutro też. '), []);
  t += 699;
  assert.deepEqual(c.push('A'), []);
  t += 1;
  assert.deepEqual(c.push(' '), ['Masz czas. Jutro też.']);
  const long = 'To zdanie ma na pewno więcej niż sześćdziesiąt znaków, więc idzie od razu.';
  assert.deepEqual(c.push(`${long.slice(0)} Nie`), [`A ${long}`]);
  assert.deepEqual(c.flush(), ['Nie']);
  assert.deepEqual(c.flush(), []);
});

test('no chunk is longer than 1000 characters and no word is lost', () => {
  const words = Array.from({ length: 900 }, (_, i) => `słowo${i}${i % 40 === 39 ? ',' : ''}`).join(' ');
  for (const text of [words, `${words}. Koniec.`, 'x'.repeat(2500)]) {
    const c = createSpeechChunker({ now: () => 0 });
    const out: string[] = [];
    for (let i = 0; i < text.length; i += 7) out.push(...c.push(text.slice(i, i + 7)));
    out.push(...c.flush());
    assert.ok(out.every((s) => s.length <= 1000), String(out.map((s) => s.length)));
    assert.equal(out.join(' ').replace(/\s/g, ''), text.replace(/\s/g, ''));
  }
});
