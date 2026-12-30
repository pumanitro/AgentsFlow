// One live conversation: what is said goes into the ledger, a delegation turns
// the newest part of it into a request to Claude, and the answer goes back to
// the voice model sentence by sentence.

import type { FeedItem, LiveSessionStatus, LiveVoiceEvent, LiveVoiceState } from '../../../../shared/mobile';
import { HttpError } from '../../server';
import type { BrainEvent, BrainTurn, FrontendEvent, LiveVoiceDeps, SpeechChunker } from '../contracts';
import type { BrainLease } from './brains';
import type { Meter } from './budget';
import { createCaptions } from './captions';
import { createHistory, type Carry, type Task } from './carry';
import { isHush, isHushAlone, isListeningSound, isOnlyHush, isStop, isUnfinished } from './intent';
import { createLedger, renderRequest, type LedgerEntry } from './ledger';
import { liveCode, liveCodeOf, type ProviderLink } from './provider';
import { later, message, settledWithin, type Timer } from './timing';

/** What the voice company may know about a tool call: the kind of work, never the command, path or search text. */
const ACTIVITY: Record<string, string> = {
  Bash: 'running a check on the Mac', Read: 'reading a file', Grep: 'searching files', Glob: 'searching files',
  WebSearch: 'searching the web', WebFetch: 'reading a web page', Skill: 'using a skill', Task: 'working through it', Agent: 'working through it',
};
const activity = (tool: string): string => (Object.hasOwn(ACTIVITY, tool) ? ACTIVITY[tool] : 'looking it up');

const NOTE_EVERY_MS = 4_000;
const REASON_MAX = 200;
const NEEDS_MAX = 300;
const TYPED_NOTE_MAX = 900;         // the voice service takes short appends; the brain always gets the full text
const TASKS_IN_REQUEST = 5;
const OUTBOX_RETRY_MS = 250;
const CLOSE_REPLY_MS = 16_000;
/** A request that waits for the one before it is asked after this long in any case. */
const QUEUE_MAX_MS = 30_000;

// The user has the floor. The voice model is asked to respect that, but text handed to it is spoken when it likes,
// so nothing is handed over while the user talks. Claude rarely answers within a second, so this costs no time.
/** Quiet after the user's last word before an answer may be spoken. */
const FLOOR_MS = 1_000;
/** The same after "mhm": they are only listening. */
const FLOOR_LISTENING_MS = 500;
/** The same, and for asking Claude, when the user stopped in the middle of a sentence. */
const FLOOR_UNFINISHED_MS = 3_000;
/** A request is asked after this long even when the words never stop (a television, a long story). */
const SETTLE_MAX_MS = 15_000;
/** After "stop" nothing is said by itself for this long, unless the user asks something. */
const HUSH_MS = 8_000;
/** "Stop" may be the first half of a longer word that is still arriving. */
const HUSH_WORD_MS = 300;
/** "Wystarczy" may be the beginning of a sentence. */
const HUSH_ALONE_MS = 700;
/** Words closer together than this belong to one stretch of speech. */
const BREATH_MS = 1_200;

/** One line of the timing log. `answer` and `request` are filled only when the owner switched text logging on. */
export interface TurnRecord {
  sessionId: string; turn: number; outcome: 'done' | 'failed' | 'interrupted';
  delegationToAskMs: number; firstTextMs: number | null; firstSayMs: number | null; doneMs: number; chars: number;
  request: string; answer: string;
}
type Ended = { usageSec: number | null; costUsd: number | null };
interface Turn {
  delegationId: string; at: number; live: boolean; settle: Timer | null;
  handle: BrainTurn | null; number: number; askedAt: number | null; chunker: SpeechChunker;
  heard: boolean;                                // its words have stopped arriving
  waits: boolean;                                // the voice model knows that the sentence is not finished
  entries: LedgerEntry[]; working: boolean;     // what was asked, and whether Claude has begun to answer or to look something up
  asks: boolean;                                 // its last words so far are a question to the user
  gotText: boolean; firstTextAt: number | null; firstSayAt: number | null; lastNoteAt: number; request: string; answer: string;
}
interface Outgoing { kind: 'say' | 'note'; text: string; delegationId: string | null; turn: Turn | null }

const clip = (s: string, max: number): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

export const outcomeLine = (item: FeedItem): string =>
  clip([item.spoken, item.needs && `It needs a decision: ${clip(item.needs, NEEDS_MAX)}`].filter(Boolean).join(' '), 1_000);

export class LiveSession {
  private state: LiveVoiceState = 'connecting';
  private open = true;
  private closedSent = false;
  private closing: Promise<Ended> | null = null;
  private readonly ledger = createLedger();
  private readonly captions = createCaptions((c) => this.send(c));
  private readonly history: ReturnType<typeof createHistory>;
  private turn: Turn | null = null;
  private next: Turn | null = null;            // asked when `turn` has ended
  private turnCount = 0;
  private interrupted = false;
  private link: 'reconnected' | 'new call' | null;      // told to Claude once, when this session continues another
  private readonly tasks: Task[] = [];
  private readonly earlierTasks: number;       // the first ones, from the session before: they do not keep this one open
  private spawning = 0;
  private outbox: Outgoing[] = [];
  private outboxTimer: Timer | null = null;
  private breath = '';                         // what the user has said in this stretch of speech
  private hushed = false;                      // "stop" in this stretch has been acted on
  private hushTimer: Timer | null = null;
  private quietUntil = 0;
  private activeAt: number;
  private silenceTimer: Timer | null = null;
  private maxTimer: Timer | null = null;

  constructor(private readonly o: {
    id: string; deviceId: string; peerId: string; startedAt: number; deps: LiveVoiceDeps; lease: BrainLease; link: ProviderLink; meter: Meter;
    /** What the previous session on this phone left, and whether this one only replaces a dropped link. */
    before?: Carry | null; reconnect?: boolean;
    onTurn: (r: TurnRecord) => void; onGone: (left: Carry) => void; onClosed: () => void;
  }) {
    this.activeAt = o.startedAt;
    this.history = createHistory(o.before?.history);
    this.link = !o.before ? null : o.reconnect ? 'reconnected' : 'new call';
    this.earlierTasks = o.before?.tasks.length ?? 0;
    if (o.before) {
      this.turnCount = o.before.turns;
      this.ledger.restore(o.before.pending);
      this.tasks.push(...o.before.tasks);
    }
  }

  get id(): string { return this.o.id; }
  get deviceId(): string { return this.o.deviceId; }
  /** Settles when the provider confirmed the close, or it was given up. */
  get providerEnded(): Promise<void> { return this.o.link.ended; }

  /** Connects to the running voice session and warms the brain, side by side. The caller does not wait for either. */
  start(): void {
    const { settings } = this.o.deps;
    this.maxTimer = later(settings.maxSessionSec * 1000, () => { void this.close('max_duration'); });
    this.armSilence();
    this.o.link.attach().then(() => { if (this.open) { this.ready(); this.pump(); } }, (e) => this.fail(liveCodeOf(e)));
    const from = this.now();
    this.o.lease.ready().then(async () => { if (this.open) await this.o.lease.brain().warm(); }).then(
      () => this.log('live.warm', { ok: true, ms: this.now() - from }),
      (e) => this.log('live.warm', { ok: false, ms: this.now() - from, error: message(e) }),   // the first request says it aloud
    );
  }

  status(): LiveSessionStatus {
    return {
      id: this.id, state: this.state, startedAt: new Date(this.o.startedAt).toISOString(), usageSec: this.o.meter.known().usageSec,
      brainBusy: !!this.turn, tasks: this.tasks.map(({ conversationId, title }) => ({ conversationId, title })),
    };
  }

  // ---- from the voice model ----

  onEvent(e: FrontendEvent): void {
    if (!this.open) return;
    switch (e.type) {
      case 'started': this.ready(); break;
      case 'user.transcript':
      case 'assistant.transcript': {
        const speaker = e.type === 'user.transcript' ? 'user' : 'assistant';
        this.touch();
        if (speaker === 'user') this.hear(e.delta);
        this.ledger.add({ speaker, text: e.delta, startMs: e.startMs, endMs: e.endMs, at: this.now() });
        this.history.add(speaker, e.delta);
        this.captions.push({ speaker, delta: e.delta, startMs: e.startMs, endMs: e.endMs });
        break;
      }
      case 'delegation': this.onDelegation(e.delegationId); break;
      case 'usage': this.o.meter.update(e); break;
      case 'error':
        this.log('live.error', { code: e.code, fatal: e.fatal });
        if (e.fatal) this.fail(liveCode(0, e.code));
        break;
      case 'closed': this.cut(e.reason); break;     // the meter already holds the final figure, if there is one
      case 'paused':
      case 'resumed': this.log('live.standby', { paused: e.type === 'paused' }); break;
    }
  }

  // ---- whose turn it is to speak ----

  /** Call before the words go into the ledger: it knows when the last ones came. */
  private hear(delta: string): void {
    if (this.now() - (this.ledger.lastUserAt() ?? -Infinity) > BREATH_MS) { this.breath = ''; this.hushed = false; }
    this.breath += delta;
    if (this.hushTimer) clearTimeout(this.hushTimer);
    this.hushTimer = null;
    if (this.hushed || !(isHush(this.breath) || isHushAlone(this.breath))) return;
    if (isHush(this.breath) && /[^\p{L}\p{N}]$/u.test(this.breath)) this.hush();
    else this.hushTimer = later(isHush(this.breath) ? HUSH_WORD_MS : HUSH_ALONE_MS, () => { this.hushTimer = null; this.hush(); });
  }

  /**
   * "Stop": the answer ends here. The voice model does not report a plain "stop", so without this the sentences Claude
   * still has to say would follow it. Results of long tasks are kept; they come later.
   */
  private hush(): void {
    if (!this.open) return;
    this.hushed = true;
    this.quietUntil = this.now() + HUSH_MS;
    const before = this.outbox.length;
    this.outbox = this.outbox.filter((x) => x.kind !== 'say' || x.delegationId === null);
    if (this.outbox.length < before) this.interrupted = true;
    if (this.turn && this.turn.askedAt !== null) {
      this.dropTurn(this.turn);
      this.interrupted = true;
      this.promote();
      this.ready();
    }
    const conn = this.o.link.connection();
    if (conn?.attached) conn.instruct('The user said stop. Stop speaking now. Do not confirm it and say nothing more until the user speaks again.').catch((e) => this.log('live.append', { kind: 'hush', ok: false, error: message(e) }));
    this.log('live.hush', {});
  }

  /** How long an answer still has to wait for the user to finish, in ms. */
  private floorTaken(): number {
    const quiet = isListeningSound(this.breath) ? FLOOR_LISTENING_MS : isUnfinished(this.breath) ? FLOOR_UNFINISHED_MS : FLOOR_MS;
    return Math.max((this.ledger.lastUserAt() ?? -Infinity) + quiet, this.quietUntil) - this.now();
  }

  // ---- a request to the brain ----

  private onDelegation(delegationId: string): void {
    const at = this.now();
    this.touch();
    // Not asked yet: its words are still in the ledger, so this request carries them too.
    if (this.next) this.dropTurn(this.next);
    if (this.turn && this.turn.askedAt === null) this.dropTurn(this.turn);
    const turn: Turn = {
      delegationId, at, live: true, settle: null, handle: null, number: 0, askedAt: null, chunker: this.o.deps.createChunker(), heard: false, waits: false, entries: [], working: false, asks: false,
      gotText: false, firstTextAt: null, firstSayAt: null, lastNoteAt: -Infinity, request: '', answer: '',
    };
    if (this.turn) this.next = turn; else { this.turn = turn; this.sendBrain(turn, 'started'); }
    this.setState('working');
    this.settle(turn);
  }

  /**
   * Ask once the user has finished: the transcript can trail the delegation event, and the voice model can report a
   * request while the user is still in the middle of a sentence.
   */
  private settle(turn: Turn): void {
    const ms = this.o.deps.settings.settleMs;
    const unfinished = isUnfinished(this.breath) && this.ledger.userWords() !== '';
    const last = Math.max(turn.at, this.ledger.lastUserAt() ?? 0);
    const due = (quiet: number): number => Math.min(last + quiet, turn.at + SETTLE_MAX_MS) - this.now();
    if (due(ms) > 0) { turn.settle = later(due(ms), () => this.settle(turn)); return; }
    if (unfinished && due(FLOOR_UNFINISHED_MS) > 0) {
      if (!turn.waits) {       // also takes back the acknowledgement the voice service would speak by itself
        turn.waits = true;
        this.put({ kind: 'note', text: 'The user is in the middle of a sentence. Say nothing and let them finish.', delegationId: turn.delegationId, turn });
      }
      turn.settle = later(Math.min(ms, due(FLOOR_UNFINISHED_MS)), () => this.settle(turn));
      return;
    }
    turn.settle = null;
    turn.heard = true;
    if (isOnlyHush(this.ledger.userWords())) {      // `hush` has done the work
      this.dropTurn(turn);
      this.sendBrain(turn, 'done');
      this.ready();
      return;
    }
    if (turn === this.next) this.whileBusy(turn, this.turn!); else void this.ask(turn);
  }

  /**
   * The user spoke while Claude was busy. Talking on is not a wish to stop: people think aloud, dictate and say "mhm".
   * So running work goes on and the new words come after it; only a plain "stop" ends it.
   */
  private whileBusy(turn: Turn, busy: Turn): void {
    const said = this.ledger.userWords();
    if (isStop(said)) {
      this.dropTurn(busy);
      this.interrupted = true;
      this.promote();
    } else if (isListeningSound(said) && !busy.asks) {      // after a question "tak" is an answer
      this.dropTurn(turn);
      this.put({ kind: 'note', text: 'The user is only listening along. The answer to the earlier request is still coming; say nothing now.', delegationId: turn.delegationId, turn: null });
    } else if (!busy.working) {
      // Nothing has come of it yet, so nothing is lost: one request with everything the user said.
      this.ledger.restore(busy.entries);
      this.dropTurn(busy);
      this.promote();
    } else {
      this.put({ kind: 'note', text: 'The earlier request is still being worked on and its answer comes first. This one is next.', delegationId: turn.delegationId, turn });
      turn.settle = later(QUEUE_MAX_MS, () => { if (this.turn) this.dropTurn(this.turn); this.interrupted = true; this.promote(); });
    }
  }

  /** The waiting request takes its turn. While its words are still coming in, `settle` asks it. */
  private promote(): void {
    const turn = this.next;
    if (!turn || !this.open) return;
    if (turn.heard && turn.settle) { clearTimeout(turn.settle); turn.settle = null; }
    this.next = null;
    this.turn = turn;
    this.sendBrain(turn, 'started');
    this.setState('working');
    if (turn.heard) void this.ask(turn);
  }

  private async ask(turn: Turn): Promise<void> {
    await this.o.lease.ready();
    if (!turn.live) return;
    turn.askedAt = this.now();
    this.quietUntil = 0;
    turn.number = ++this.turnCount;
    const slice = this.ledger.take();
    turn.entries = slice.entries;
    turn.request = renderRequest({ turn: turn.number, slice, interrupted: this.interrupted, link: this.link, tasks: this.tasks.slice(-TASKS_IN_REQUEST) });
    this.interrupted = false;
    this.link = null;
    try {
      turn.handle = this.o.lease.brain().ask(turn.request, (e) => this.onBrain(turn, e));
    } catch (e) { this.failTurn(turn, message(e)); return; }
    // Backstop: a turn that ends without a `done` or `failed` event must not leave the caller waiting.
    const ended = (text: string, isError: boolean): void => {
      if (turn.live) later(1_000, () => this.onBrain(turn, { type: 'done', text, isError, durationMs: 0, firstTextMs: null }));
    };
    turn.handle.done.then((r) => ended(r.text, r.isError), (e) => ended(message(e), true));
  }

  private onBrain(turn: Turn, e: BrainEvent): void {
    if (!turn.live) return;
    switch (e.type) {
      case 'text':
        turn.gotText = turn.working = true;
        if (e.delta.trim()) turn.asks = e.delta.trimEnd().endsWith('?');
        turn.firstTextAt ??= this.now();
        this.speak(turn, turn.chunker.push(e.delta));
        break;
      case 'tool':
        turn.working = true;
        this.speak(turn, turn.chunker.flush());   // "let me check" is worth hearing now, not after the tool
        if (this.now() - turn.lastNoteAt < NOTE_EVERY_MS) break;
        turn.lastNoteAt = this.now();
        this.put({ kind: 'note', text: `Working: ${activity(e.name)}`, delegationId: turn.delegationId, turn });
        this.sendBrain(turn, 'progress', { text: e.summary });
        break;
      case 'failed': this.failTurn(turn, e.error); break;
      case 'done':
        if (e.isError) { this.failTurn(turn, e.text); break; }
        if (!turn.gotText && e.text) this.speak(turn, turn.chunker.push(e.text));
        this.speak(turn, turn.chunker.flush());
        if (!turn.answer && !turn.chunker.tasks.length) { this.failTurn(turn, 'no answer came back'); break; }
        this.sendBrain(turn, 'done');
        this.endTurn(turn, 'done');
        void this.startTasks(turn, [...turn.chunker.tasks]);
        break;
      case 'ready': break;
    }
  }

  private speak(turn: Turn, chunks: string[]): void {
    for (const text of chunks) {
      if (!text.trim()) continue;
      turn.firstSayAt ??= this.now();
      turn.answer += (turn.answer ? ' ' : '') + text;
      this.put({ kind: 'say', text, delegationId: turn.delegationId, turn });
      this.sendBrain(turn, 'answer', { text });
    }
  }

  private failTurn(turn: Turn, error: string): void {
    const text = `That did not work: ${clip(error, REASON_MAX).replace(/[.\s]+$/, '') || 'unknown error'}.`;
    this.put({ kind: 'say', text, delegationId: turn.delegationId, turn: null });
    this.sendBrain(turn, 'failed', { text });
    this.endTurn(turn, 'failed');
  }

  private endTurn(turn: Turn, outcome: 'done' | 'failed'): void {
    turn.live = false;
    if (this.turn === turn) this.turn = null;
    this.touch();
    this.promote();
    this.ready();
    this.record(turn, outcome);
  }

  /** Stops an unfinished turn: nothing more of it is spoken and its long-work markers are never read. */
  private dropTurn(turn: Turn): void {
    turn.live = false;
    if (this.turn === turn) this.turn = null;
    if (this.next === turn) this.next = null;
    if (turn.settle) clearTimeout(turn.settle);
    this.outbox = this.outbox.filter((x) => x.turn !== turn);
    if (turn.handle) this.o.lease.cancel(turn.handle);
    if (turn.askedAt === null) return;      // never sent: its words are still in the ledger for the next request
    this.sendBrain(turn, 'done');
    this.record(turn, 'interrupted');
  }

  private record(turn: Turn, outcome: TurnRecord['outcome']): void {
    const since = (t: number | null): number | null => (t === null ? null : t - turn.at);
    this.o.onTurn({
      sessionId: this.id, turn: turn.number, outcome, delegationToAskMs: since(turn.askedAt) ?? 0, firstTextMs: since(turn.firstTextAt),
      firstSayMs: since(turn.firstSayAt), doneMs: this.now() - turn.at, chars: turn.answer.length, request: turn.request, answer: turn.answer,
    });
  }

  // ---- long work ----

  private async startTasks(turn: Turn, tasks: { title: string; brief: string }[]): Promise<void> {
    for (const { title, brief } of tasks) {
      if (!this.open) return;
      const name = clip(title, 80);
      this.spawning++;
      try {
        const { conversationId } = await this.o.deps.spawnTask({ peerId: this.o.peerId, title, brief });
        this.tasks.push({ conversationId, title: name, outcome: null });
        this.put({ kind: 'note', text: `The task "${name}" is now running on the Mac. Its result will be announced in this conversation when it is ready.`, delegationId: turn.delegationId, turn: null });
        this.sendBrain(turn, 'task', { text: name, conversationId });
      } catch (e) {
        this.log('live.task', { ok: false, error: message(e) });
        this.put({ kind: 'say', text: `The task "${name}" could not be started: ${clip(message(e), REASON_MAX)}.`, delegationId: turn.delegationId, turn: null });
      } finally {
        this.spawning--;
        this.touch();
      }
    }
  }

  onOutcome(item: FeedItem): void {
    const task = this.tasks.find((t) => t.conversationId === item.conversationId);
    if (!task || !this.open) return;
    task.outcome = outcomeLine(item);
    this.touch();
    this.put({ kind: 'say', text: `The task "${task.title}" has a result: ${task.outcome}`, delegationId: null, turn: null });
  }

  async typed(text: string): Promise<{ ok: true }> {
    if (!this.open) throw new HttpError(404, 'not_found', 'this live session is closing');
    this.touch();
    this.quietUntil = 0;
    this.ledger.add({ speaker: 'typed', text, startMs: null, endMs: null, at: this.now() });
    this.history.add('typed', text);
    const note = `The caller typed "${clip(text, TYPED_NOTE_MAX)}". Reply aloud now.`;
    const conn = this.o.link.connection();
    if (!conn?.attached || this.outbox.length) { this.put({ kind: 'note', text: note, delegationId: null, turn: null }); return { ok: true }; }
    try { await conn.note(note, null); } catch (e) {
      this.log('live.append', { kind: 'typed', ok: false, error: message(e) });
      throw new HttpError(503, 'unavailable', liveCode(0, 'append_failed'));
    }
    return { ok: true };
  }

  // ---- to the voice model: in order, held back while its socket is down and, if it is to be spoken, while the user speaks ----

  private put(x: Outgoing): void {
    if (!this.open) return;
    this.outbox.push(x);
    this.pump();
  }

  private pump(): void {
    const conn = this.o.link.connection();
    if (conn?.attached) {
      const held = this.floorTaken() > 0 ? this.outbox.filter((x) => x.kind === 'say') : [];
      const ready = this.outbox.filter((x) => !held.includes(x));
      this.outbox = held;
      for (const { kind, text, delegationId } of ready) {
        // Not awaited: the socket keeps the order, and waiting for each reply would only delay the speech.
        (async () => conn[kind](text, delegationId))().catch((e) => this.log('live.append', { kind, ok: false, error: message(e) }));
      }
    }
    if (!this.outbox.length || this.outboxTimer) return;
    this.outboxTimer = later(OUTBOX_RETRY_MS, () => { this.outboxTimer = null; this.pump(); });
  }

  // ---- the end ----

  /** Ends the session and waits for the provider's final figure. */
  close(reason: string): Promise<Ended> {
    if (this.closing) return this.closing;
    if (!this.open) return Promise.resolve(this.o.meter.known());
    this.captions.flush();
    this.shut();
    this.setState('closing');
    this.closing = settledWithin(this.o.link.end(reason), CLOSE_REPLY_MS).then(() => {
      this.sendClosed(reason);
      return this.o.meter.known();
    });
    return this.closing;
  }

  /** Ends the session now: everything on this side has stopped when this returns. False when it had already ended. */
  cut(reason: string): boolean {
    if (this.closedSent) return false;
    this.shut();
    this.sendClosed(reason);
    void this.o.link.end(reason);
    return true;
  }

  /** The voice session is unusable. The phone hears it now, not after the provider confirmed: it has to hang up its own side. */
  private fail(code: string): void {
    if (!this.open) return;
    this.log('live.failed', { code });
    this.setState('error', code);
    this.cut(code);
  }

  private shut(): void {
    if (!this.open) return;
    this.open = false;
    for (const t of [this.silenceTimer, this.maxTimer, this.outboxTimer, this.hushTimer]) if (t) clearTimeout(t);
    this.captions.stop();
    this.outbox = [];
    if (this.next) this.dropTurn(this.next);
    if (this.turn) {
      this.ledger.restore(this.turn.entries);      // asked, never answered: the next session asks again
      this.dropTurn(this.turn);
    }
    this.o.lease.release();
    this.o.onGone({ at: this.now(), turns: this.turnCount, history: this.history.lines(), pending: this.ledger.pending(), tasks: this.tasks });
  }

  private sendClosed(reason: string): void {
    if (this.closedSent) return;
    this.send({ kind: 'closed', reason, ...this.o.meter.known() });
    this.closedSent = true;
    this.state = 'closed';
    this.o.onClosed();
  }

  // ---- silence ----

  private touch(): void { this.activeAt = this.now(); }

  private armSilence(): void {
    const limit = this.o.deps.settings.silenceCloseSec * 1000;
    const check = (): void => {
      if (this.turn || this.spawning || this.tasks.some((t, i) => i >= this.earlierTasks && t.outcome === null)) this.touch();
      const left = this.activeAt + limit - this.now();
      if (left <= 0) void this.close('silence');
      else this.silenceTimer = later(left, check);
    };
    this.silenceTimer = later(limit, check);
  }

  // ---- small things ----

  private now(): number { return this.o.deps.now(); }
  private log(msg: string, data: Record<string, unknown>): void { this.o.deps.log(msg, { sessionId: this.id, ...data }); }

  private ready(): void { if (this.open) this.setState(this.turn ? 'working' : 'ready'); }

  private setState(state: LiveVoiceState, detail?: string): void {
    if (this.state === state) return;
    this.state = state;
    this.send({ kind: 'state', state, ...(detail ? { detail } : {}) });
  }

  private sendBrain(turn: Turn, phase: Extract<LiveVoiceEvent, { kind: 'brain' }>['phase'], more: { text?: string; conversationId?: string } = {}): void {
    if (this.open) this.send({ kind: 'brain', phase, delegationId: turn.delegationId, elapsedMs: this.now() - turn.at, ...more });
  }

  private send(ev: LiveVoiceEvent): void {
    if (this.closedSent) return;
    try { this.o.deps.send(this.deviceId, this.id, ev); } catch (e) { this.log('live.send', { ok: false, error: message(e) }); }
  }
}
