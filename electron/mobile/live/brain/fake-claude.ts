// A scripted stand-in for the Claude CLI, for tests: it prints the same lines, from memory.
import { EventEmitter } from 'events';
import { PassThrough, Writable } from 'stream';
import type { spawn } from 'child_process';

type Json = Record<string, any>;

export interface FakeScript {
  /** Called for every user message; the default answers "ok". */
  onUser?(text: string, claude: FakeClaude): void;
  /** Called for an interrupt; the default ends the turn the way Claude does. */
  onInterrupt?(claude: FakeClaude): void;
  account?: Json;
  apiKeySource?: string;
  /** Exit at once with this message on stderr, as for an unknown `--resume` id. */
  dieAtStart?: string;
  /** Never answer `initialize`. */
  silent?: boolean;
  /** Ignore stdin EOF, or EOF and SIGTERM. */
  stubborn?: 'eof' | 'term';
}

export class FakeClaude extends EventEmitter {
  readonly pid = 4242;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: Writable;
  readonly signals: string[] = [];
  readonly requests: string[] = [];
  readonly sessionId: string;
  inputEnded = false;
  exited = false;
  private lastInterrupt = '';

  constructor(readonly args: string[], readonly options: Json, private script: FakeScript) {
    super();
    this.sessionId = args[Math.max(args.indexOf('--session-id'), args.indexOf('--resume')) + 1];
    this.stdin = new Writable({
      write: (chunk, _enc, done) => { for (const line of String(chunk).split('\n')) if (line) setImmediate(() => this.receive(JSON.parse(line))); done(); },
      final: (done) => { this.inputEnded = true; if (!script.stubborn) this.exit(0); done(); },
    });
    if (script.dieAtStart) setImmediate(() => { this.stderr.write(script.dieAtStart); this.exit(1); });
  }

  private receive(m: Json): void {
    if (this.exited) return;
    if (m.type === 'user') {
      const text = m.message.content[0].text;
      this.requests.push(text);
      this.print({ type: 'system', subtype: 'init', session_id: this.sessionId, model: 'claude-fake', apiKeySource: this.script.apiKeySource ?? 'none' });
      if (this.script.onUser) this.script.onUser(text, this); else this.answer('ok');
    } else if (m.request.subtype === 'interrupt') {
      this.lastInterrupt = m.request_id;
      if (this.script.onInterrupt) this.script.onInterrupt(this); else this.interrupted();
    } else if (!this.script.silent && !this.script.dieAtStart) {
      this.print({ type: 'system', subtype: 'hook_started' });
      this.print({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { account: this.script.account ?? { apiProvider: 'firstParty', subscriptionType: 'Claude Max' } } } });
    }
  }

  print(o: Json): void { this.stdout.write(`${JSON.stringify(o)}\n`); }
  stream(event: Json, parent: string | null = null): void { this.print({ type: 'stream_event', event, parent_tool_use_id: parent }); }

  /** One text block, delta by delta. */
  text(...deltas: string[]): void {
    this.stream({ type: 'content_block_start', content_block: { type: 'text', text: '' } });
    for (const text of deltas) this.stream({ type: 'content_block_delta', delta: { type: 'text_delta', text } });
    this.stream({ type: 'content_block_stop' });
  }

  /** A tool call whose input JSON arrives in the given parts. */
  tool(name: string, ...parts: string[]): void {
    this.stream({ type: 'content_block_start', content_block: { type: 'tool_use', name, input: {} } });
    for (const partial_json of parts) this.stream({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json } });
    this.stream({ type: 'content_block_stop' });
  }

  result(o: Json = {}): void { this.print({ type: 'result', subtype: 'success', is_error: false, result: '', session_id: this.sessionId, ...o }); }
  answer(text: string): void { this.text(text); this.result({ result: text }); }

  interrupted(): void {
    this.result({ subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming' });
    this.print({ type: 'control_response', response: { subtype: 'success', request_id: this.lastInterrupt } });
  }

  kill(signal = 'SIGTERM'): boolean {
    this.signals.push(signal);
    if (signal === 'SIGKILL' || this.script.stubborn !== 'term') this.exit(signal === 'SIGKILL' ? null : 143);
    return true;
  }

  exit(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    setImmediate(() => { this.stdout.end(); this.stderr.end(); this.emit('exit', code); setImmediate(() => this.emit('close', code)); });
  }
}

/** `spawn` for `VoiceBrainOptions`; the nth process follows the nth script, the last one repeats. */
export function fakeClaude(...scripts: FakeScript[]): { spawn: typeof spawn; children: FakeClaude[] } {
  const children: FakeClaude[] = [];
  const start = (_bin: string, args: string[], options: Json): FakeClaude => {
    const child = new FakeClaude(args, options, scripts[Math.min(children.length, scripts.length - 1)] ?? {});
    children.push(child);
    return child;
  };
  return { spawn: start as unknown as typeof spawn, children };
}
