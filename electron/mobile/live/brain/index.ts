// The warm headless Claude process behind live voice: one conversation, one turn at a time.
import { randomUUID } from 'crypto';
import type { BrainEvent, BrainTurn, VoiceBrain, VoiceBrainOptions } from '../contracts';
import { SessionMissing, startClaude, TIMINGS, type ClaudeProcess, type Timings } from './process';
import { controlRequest, failureReason, refuseKeySource, toolSummary, userMessage, type ClaudeEvent } from './protocol';

export { VOICE_BRAIN_PROMPT } from './prompt';
export { createSpeechChunker } from './speakable';

const STOPPED = 'The voice session has ended.';
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

interface Turn {
  id: string; request: string; onEvent: (e: BrainEvent) => void; settle: (r: { text: string; isError: boolean }) => void;
  over: boolean;                       // settled: nothing more is forwarded
  proc: ClaudeProcess | null;          // set once the request was written
  sentAt: number; firstTextMs: number | null; text: string; blockHasText: boolean;
  tool: { name: string; json: string; reported: boolean } | null;
  errorCode?: unknown; resetsAt?: number;
  interruptId: string | null; awaiting: Set<'result' | 'interrupt'>;
}

export function createVoiceBrain(o: VoiceBrainOptions, timings: Timings = TIMINGS): VoiceBrain {
  let session = { id: o.resumeSessionId ?? '', resume: !!o.resumeSessionId };   // resume: Claude has this session on disk
  let knownId: string | null = null;
  let live: ClaudeProcess | null = null;
  let starting: Promise<{ proc: ClaudeProcess; bootMs: number }> | null = null;  // kept while that process lives
  let closing: Promise<void> = Promise.resolve();                                // the previous process, on its way out
  let bootMs = 0;
  let idle: NodeJS.Timeout | undefined;
  let active: Turn | null = null;
  let queue: Turn[] = [];
  let stopping: Promise<void> | null = null;

  // ---- process ----

  async function boot(): Promise<{ proc: ClaudeProcess; bootMs: number }> {
    if (stopping) throw new Error(STOPPED);
    if (!session.resume) session = { id: randomUUID(), resume: false };
    const { resume } = session;
    let up = false;
    clearTimeout(idle);
    const proc = startClaude(o, session, timings, (e) => onClaude(proc, e));
    live = proc;
    void proc.gone.then(({ code }) => {
      o.log('live.brain.exit', { code });
      if (live === proc) {
        live = null;
        if (up) starting = null;       // a failed boot is cleared by start() itself
      }
      if (active?.proc !== proc) return;
      fail(active, 'Claude stopped unexpectedly.');
      next(active);
    });
    ({ bootMs } = await proc.ready);
    up = true;
    knownId = session.id;
    o.log('live.brain.boot', { bootMs, resume });
    armIdle();
    return { proc, bootMs };
  }

  function start(): Promise<{ proc: ClaudeProcess; bootMs: number }> {
    return starting ??= (async () => {
      await closing;
      try {
        return await boot();
      } catch (e) {
        if (!(e instanceof SessionMissing)) throw e;
        o.log('live.brain.fresh', { reason: 'session missing' });
        session.resume = false;
        return await boot();
      }
    })().catch((e) => {
      starting = null;
      if (live) closing = live.gone.then(() => {});
      o.log('live.brain.boot', { ok: false, error: message(e) });
      throw e;
    });
  }

  /** Lets go of the current process at once; the next one waits until it has exited. */
  function release(): void {
    const proc = live;
    live = null;
    starting = null;
    clearTimeout(idle);
    if (proc) closing = proc.end();
  }

  /** Kills a process that must not be used again; its turn ends when it is gone. */
  function discard(proc: ClaudeProcess): void {
    if (live === proc) { live = null; starting = null; }
    closing = proc.gone.then(() => {});
    proc.terminate();
  }

  function armIdle(): void {
    clearTimeout(idle);
    if (!live || active || queue.length) return;
    idle = setTimeout(() => { o.log('live.brain.idle'); release(); }, o.idleExitMs);
    idle.unref();
  }

  // ---- turns ----

  async function pump(): Promise<void> {
    if (active || !queue.length) return;
    const turn = active = queue.shift()!;
    clearTimeout(idle);
    try {
      const { proc } = await start();
      if (!turn.over) {
        if (live !== proc) throw new Error('Claude stopped unexpectedly.');
        turn.proc = proc;
        turn.sentAt = Date.now();
        turn.awaiting.add('result');
        proc.send(userMessage(turn.request));
        return;                        // continues in onClaude or when the process is gone
      }
    } catch (e) { fail(turn, message(e)); }
    next(turn);
  }

  function next(turn: Turn): void {
    if (active !== turn) return;
    active = null;
    if (queue.length) void pump(); else armIdle();
  }

  function emit(turn: Turn, e: BrainEvent): void {
    if (turn.over) return;
    try { turn.onEvent(e); } catch (err) { o.log('live.brain.listener', { event: e.type, error: message(err) }); }
  }

  function settle(turn: Turn, isError: boolean): void {
    if (turn.over) return;
    turn.over = true;
    turn.settle({ text: turn.text.trim(), isError });
  }

  function fail(turn: Turn, error: string): void {
    if (!turn.over) o.log('live.brain.turn', { ok: false, error });
    emit(turn, { type: 'failed', error });
    settle(turn, true);
  }

  function cancel(turn: Turn): void {
    if (turn.over) return;
    settle(turn, false);
    queue = queue.filter((t) => t !== turn);
    const { proc } = turn;
    if (!proc) return;                 // never reached Claude
    // The next request waits for both answers, so a late interrupt cannot hit it.
    turn.interruptId = randomUUID();
    turn.awaiting.add('interrupt');
    proc.send(controlRequest(turn.interruptId, 'interrupt'));
    const timer = setTimeout(() => {
      if (active !== turn) return;
      o.log('live.brain.interrupt', { ok: false, error: 'timeout' });
      discard(proc);                   // the session is resumed by the next turn
    }, timings.interruptMs);
    timer.unref();
  }

  function answered(turn: Turn, what: 'result' | 'interrupt'): void {
    turn.awaiting.delete(what);
    if (!turn.awaiting.size) next(turn);
  }

  // ---- what Claude says ----

  function onClaude(proc: ClaudeProcess, e: ClaudeEvent): void {
    const turn = active;
    if (!turn || turn.proc !== proc) return;
    switch (e.type) {
      case 'system': {
        if (e.subtype !== 'init') return;
        const refused = refuseKeySource(e.apiKeySource);
        if (refused) { fail(turn, refused); discard(proc); return; }
        if (e.session_id) session = { id: e.session_id, resume: true };
        knownId = session.id;
        emit(turn, { type: 'ready', sessionId: session.id, model: e.model ?? o.model, bootMs });
        return;
      }
      case 'stream_event': if (!e.parent_tool_use_id) onStream(turn, e.event); return;   // a sub-agent's words are not the answer
      case 'assistant': if (e.error && !e.parent_tool_use_id) turn.errorCode = e.error; return;
      case 'rate_limit_event': if (e.rate_limit_info?.status === 'rejected') { turn.errorCode = 'rate_limit'; turn.resetsAt = e.rate_limit_info.resetsAt; } return;
      case 'control_response': if (turn.interruptId && e.response?.request_id === turn.interruptId) answered(turn, 'interrupt'); return;
      case 'result': onResult(turn, e); answered(turn, 'result');
    }
  }

  function onStream(turn: Turn, s: ClaudeEvent['event']): void {
    switch (s?.type) {
      case 'content_block_start':
        turn.blockHasText = false;
        turn.tool = s.content_block?.type === 'tool_use' ? { name: s.content_block.name ?? 'Tool', json: '', reported: false } : null;
        return;
      case 'content_block_delta':
        if (s.delta?.type === 'text_delta' && s.delta.text) {
          turn.firstTextMs ??= Date.now() - turn.sentAt;
          turn.blockHasText = true;
          say(turn, s.delta.text);
        } else if (s.delta?.type === 'input_json_delta' && turn.tool && !turn.tool.reported) {
          turn.tool.json += s.delta.partial_json ?? '';
          reportTool(turn, toolSummary(turn.tool.name, turn.tool.json));
        }
        return;
      case 'content_block_stop':
        // Ends the sentence now, not when text resumes after a slow tool.
        if (turn.blockHasText) say(turn, '\n\n');
        if (turn.tool) reportTool(turn, turn.tool.name);
        turn.blockHasText = false;
        turn.tool = null;
    }
  }

  function say(turn: Turn, delta: string): void {
    if (turn.over) return;
    turn.text += delta;
    emit(turn, { type: 'text', delta });
  }

  function reportTool(turn: Turn, summary: string | null): void {
    if (!turn.tool || turn.tool.reported || !summary) return;
    turn.tool.reported = true;
    emit(turn, { type: 'tool', name: turn.tool.name, summary });
  }

  function onResult(turn: Turn, e: ClaudeEvent): void {
    if (turn.over) return;
    if (e.is_error || e.subtype !== 'success') {
      const text = [e.result, ...(Array.isArray(e.errors) ? e.errors : [])].filter((x) => typeof x === 'string').join(' ');
      fail(turn, failureReason({ code: turn.errorCode, text, resetsAt: turn.resetsAt }));
      return;
    }
    if (!turn.text && typeof e.result === 'string' && e.result) say(turn, e.result);
    const durationMs = Date.now() - turn.sentAt;
    const { firstTextMs } = turn;
    const text = turn.text.trim();
    o.log('live.brain.turn', { ok: true, durationMs, firstTextMs, chars: text.length });
    emit(turn, { type: 'done', text, durationMs, firstTextMs, isError: false });
    settle(turn, false);
  }

  return {
    async warm() {
      const r = await start();
      return { sessionId: session.id, bootMs: r.bootMs };
    },
    ask(request, onEvent): BrainTurn {
      let resolve!: Turn['settle'];
      const done = new Promise<{ text: string; isError: boolean }>((r) => { resolve = r; });
      const turn: Turn = {
        id: randomUUID(), request, onEvent, settle: resolve, over: false, proc: null, sentAt: 0, firstTextMs: null, text: '',
        blockHasText: false, tool: null, interruptId: null, awaiting: new Set(),
      };
      queue.push(turn);
      void pump();                     // after stop(), start() refuses and the turn fails
      return { id: turn.id, done, cancel: () => cancel(turn) };
    },
    stop() {
      return stopping ??= (async () => {
        for (const turn of [...(active ? [active] : []), ...queue]) settle(turn, false);
        queue = [];
        release();                     // ends stdin before stop() returns: the app may quit without waiting
        await closing;
      })();
    },
    get sessionId() { return knownId; },
  };
}
