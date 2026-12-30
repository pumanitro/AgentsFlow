// The user has the floor: what the Mac does while they speak, pause in the middle of a sentence, or say "stop".
// The first case is the call of 30 December 2026, 14:16, when LISA talked into "the second thing is that…".

import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { advance, rig } from './fakes';

afterEach(() => mock.timers.reset());

async function answering() {
  const r = rig();
  const s = await r.start();
  s.call.user('Przeczytaj listę.');
  s.call.delegate('d1');
  await advance(1_500);
  return { r, s, first: s.brain.turns[0] };
}

test('a sentence that breaks off is not a request yet: Claude gets it whole', async () => {
  const r = rig();
  const s = await r.start();
  s.call.user('Wyślij to do osobnego agenta. I druga kwestia jest taka, że');
  s.call.delegate('d1');
  await advance(2_000);
  assert.equal(s.brain.turns.length, 0, 'the user is in the middle of a sentence');
  assert.match(s.call.notes()[0] ?? '', /^note:d1:.*middle of a sentence/);
  s.call.user(' kabelek z czujnikiem trzeba docisnąć.');
  await advance(400);
  assert.equal(s.brain.turns.length, 1);
  assert.match(s.brain.turns[0].text, /taka, że kabelek z czujnikiem trzeba docisnąć\."$/);
});

test('a sentence that is never finished is asked all the same', async () => {
  const r = rig();
  const s = await r.start();
  s.call.user('Sprawdź serwer i');
  s.call.delegate('d1');
  await advance(2_900);
  assert.equal(s.brain.turns.length, 0);
  await advance(200);
  assert.equal(s.brain.turns.length, 1);
});

test('an answer that is ready while the user speaks waits until they are quiet', async () => {
  const { s, first } = await answering();
  s.call.user('Trzecia kwestia');
  first.say('Pierwsza to karta.');
  assert.deepEqual(s.call.said(), []);
  for (let i = 0; i < 5; i++) { await advance(700); s.call.user(' i jeszcze'); }
  first.say('Druga to kabel.');
  assert.deepEqual(s.call.said(), [], 'still speaking');
  s.call.user(' to.');
  await advance(900);
  assert.deepEqual(s.call.said(), []);
  await advance(400);
  assert.deepEqual(s.call.said(), ['say:d1:Pierwsza to karta.', 'say:d1:Druga to kabel.'], 'nothing lost, order kept');
});

test('a pause in the middle of a sentence holds the answer longer', async () => {
  const { s, first } = await answering();
  s.call.user('Trzecia kwestia jest taka, że...');
  first.say('Pierwsza to karta.');
  await advance(2_500);
  assert.deepEqual(s.call.said(), []);
  await advance(800);
  assert.deepEqual(s.call.said(), ['say:d1:Pierwsza to karta.']);
});

test('"stop" ends the answer at once, without waiting for a delegation', async () => {
  for (const word of ['Stop.', 'Przestań', 'Cicho', 'No stop, wystarczy', 'Wystarczy.']) {
    const { r, s, first } = await answering();
    first.say('Pierwsza to karta.');
    await advance(500);
    s.call.user(word);
    first.say('Druga to kabel.');
    await advance(750);
    assert.equal(first.cancelled, 1, word);
    assert.equal(s.call.commands.filter((c) => c.startsWith('instruct:')).length, 1, word);
    first.say('Trzecia to worek.');
    first.finish();
    await advance(5_000);
    assert.deepEqual(s.call.said(), ['say:d1:Pierwsza to karta.'], word);
    assert.equal(r.manager.status('phone', s.id)?.state, 'ready', word);
  }
});

test('"stop" also silences an answer Claude has already finished', async () => {
  const { s, first } = await answering();
  s.call.user('no');
  first.say('Pierwsza to karta.');
  first.finish();
  s.call.user('. Stop!');
  await advance(5_000);
  assert.deepEqual(s.call.said(), []);
});

test('the word "stop" that comes in pieces counts; "stopniowo" and a stop inside a sentence do not', async () => {
  const pieces = await answering();
  pieces.first.say('Pierwsza.');
  pieces.s.call.user('Prze'); pieces.s.call.user('stań');
  await advance(500);
  assert.equal(pieces.first.cancelled, 1);
  for (const said of [['Stop', 'niowo to zróbmy.'], ['Autobus ma tam jeden stop.'], ['Wystarczy', ', że sprawdzisz serwer.']]) {
    const a = await answering();
    a.first.say('Pierwsza.');
    for (const d of said) a.s.call.user(d);
    await advance(1_000);
    assert.equal(a.first.cancelled, 0, said.join(''));
  }
});

test('"stop" leaves a job that already runs on its own alone', async () => {
  const { r, s, first } = await answering();
  first.say('Zlecam.<task:raport:zrób raport>');
  first.finish();
  await advance(100);
  s.call.user('Stop.');
  await advance(500);
  assert.equal(r.manager.status('phone', s.id)?.tasks.length, 1);
});
