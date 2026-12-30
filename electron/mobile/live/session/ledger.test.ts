import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isHush, isHushAlone, isListeningSound, isOnlyHush, isStop, isUnfinished } from './intent';
import { createLedger, type Speaker } from './ledger';

const say = (l: ReturnType<typeof createLedger>, speaker: Speaker, text: string, startMs: number | null = null, endMs: number | null = null): void =>
  l.add({ speaker, text, startMs, endMs, at: 0 });

test('a word both speakers talk over stays one word; a new remark is a new word', () => {
  const l = createLedger();
  say(l, 'assistant', 'Kabel zasil', 0, 500);
  say(l, 'user', 'kar', 400, 600);
  say(l, 'assistant', 'ający. ', 510, 800);
  say(l, 'user', 'tę', 610, 700);
  say(l, 'assistant', 'Dalej.', 900, 1_000);
  say(l, 'user', 'mam', 5_000, 5_200);
  assert.deepEqual([l.userWords(), l.take().assistant], ['kartę mam', 'Kabel zasilający. Dalej.']);
});

test('a request taken in the middle of a word: the word goes whole into the next one', () => {
  const l = createLedger();
  say(l, 'user', 'mam kartę', 0, 400);
  say(l, 'assistant', 'Jas', 500, 600);
  const first = l.take();
  assert.deepEqual([first.user, first.assistant], ['mam kartę', '']);
  say(l, 'assistant', 'ne, dopisuję.', 610, 900);
  assert.equal(l.take().assistant, 'Jasne, dopisuję.');
});

test('restore puts unanswered words back in front', () => {
  const l = createLedger();
  say(l, 'user', 'jeden ');
  const { entries } = l.take();
  say(l, 'user', 'dwa');
  l.restore(entries);
  assert.equal(l.take().user, 'jeden dwa');
});

test('listening sounds and stop words', () => {
  for (const s of ['Aha', 'mhm.', 'No dobra, okej', 'Tak, tak.', 'yeah, right']) assert.equal(isListeningSound(s), true, s);
  for (const s of ['', 'Dobra, mam kartę', 'tak, wyślij', 'nie']) assert.equal(isListeningSound(s), false, s);
  for (const s of ['Stop, już nieważne.', 'Przestań', 'no nieważne', 'nie szukaj tego', 'never mind']) assert.equal(isStop(s), true, s);
  for (const s of ['Nie, bo ja znam liczby', 'Jedziemy po prostu na ten przystanek stop', 'czekaj, mam jeszcze kabel', '']) assert.equal(isStop(s), false, s);
});

test('a sentence that breaks off is told from a finished one', () => {
  for (const s of ['I druga kwestia jest taka, że', 'Trzecia kwestia jest taka, że... Yyy...', 'mam kartę, kabel i', 'mam kartę,', 'the second thing is that', 'A druga kwestia jest taka', 'yyy'])
    assert.equal(isUnfinished(s), true, s);
  for (const s of ['Zrób to', 'Wyślij to.', 'jaka jest pogoda', 'Tak', 'Czy to działa?', 'Zapisz i już.', '']) assert.equal(isUnfinished(s), false, s);
});

test('a word that asks for silence is told from the same word in a story', () => {
  for (const s of ['Stop', 'No stop, wystarczy', 'Dobra, przestań już', 'Kabelek z czujnikiem. Stop!', 'cicho', 'Stop, stop, stop']) assert.equal(isHush(s), true, s);
  for (const s of ['Autobus ma tam jeden stop', 'Stopniowo to zróbmy', 'Wystarczy, że sprawdzisz serwer', 'Aha, dobra', '']) assert.equal(isHush(s), false, s);
  for (const s of ['Wystarczy.', 'Dobra, wystarczy', 'Cisza!']) assert.equal(isHushAlone(s), true, s);
  for (const s of ['Wystarczy,', 'Wystarczy, że sprawdzisz serwer', 'To mi wystarczy']) assert.equal(isHushAlone(s), false, s);
  assert.deepEqual(['Stop.', 'No przestań już', 'Stop, ile jest zdjęć'].map(isOnlyHush), [true, true, false]);
});
