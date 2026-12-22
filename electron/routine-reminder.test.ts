import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { isReminder, isReminderChat } from '../shared/routines';

describe('isReminder', () => {
  it('reads the routine name, in Polish and English', () => {
    assert.ok(isReminder('Solam PME2 – przypomnienie (dokumenty)', 'x'));
    assert.ok(isReminder('Reminder: CPU + memory load test', 'x'));
  });
  it('reads the opening of the prompt when the name does not say so', () => {
    assert.ok(isReminder('Grzywna — sprawdź wezwanie', 'PRZYPOMNIENIE dla Patryka (sprawa …)'));
    assert.ok(isReminder('4090: back to Vast?', 'Reminder for the owner (reply short).'));
  });
  it('ignores ordinary routines, even ones that remind as a later step', () => {
    assert.ok(!isReminder('YouTube morning read', '/youtube-routine read — Unattended run'));
    assert.ok(!isReminder('Ergova: przelew 6', `One-time routine. ${'x'.repeat(200)} Remind him of the e-mail`));
  });
  it('applies to routine chats only', () => {
    const c = { title: 'Przypomnienie: mata · 6 Dec 09:00', intent: 'x' };
    assert.ok(isReminderChat({ ...c, chatKind: 'routine' }));
    assert.ok(!isReminderChat({ ...c, chatKind: 'chat' }));
  });
});
