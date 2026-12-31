/**
 * Starting a forked chat without a terminal. On the desktop a copy's session is
 * created when the chat is first opened; the phone has no terminal, so there the
 * copy's first message starts it with `claude --bg --resume <source> --fork-session`.
 *
 * Dependency-free on purpose (no `electron`), like fork-conversation.ts.
 */
import type { Conversation } from '../shared/types';

export interface ForkBackgroundOpts {
  sourceSessionId: string;
  cwd: string;
  prompt: string;
  mcpConfigPath?: string;
  appendSystemPrompt?: string;
  model?: string;
  peerDir?: string;
}

export interface ForkBackgroundDeps {
  /** Persists AND broadcasts. */
  updateConversation: (id: string, patch: Partial<Conversation>) => void;
  /** claude-cli.forkBackground */
  dispatch: (o: ForkBackgroundOpts) => Promise<{ daemonShort: string | null; raw: string; code: number | null }>;
  /** claude-cli.resolveSessionByDaemonShort(short, 10000) */
  resolveSession: (daemonShort: string) => Promise<{ sessionId: string } | null>;
  peerAwareness: (conv: Conversation) => { mcpConfigPath?: string; appendSystemPrompt?: string };
  ensureTrusted: (cwd: string) => Promise<void>;
  /** syncWatchers + refreshNow */
  onStarted: () => void;
  log?: (message: string, detail: Record<string, unknown>) => void;
}

/**
 * The argv of claude-cli.forkBackground. The prompt must stay the final
 * positional argument. No `--session-id`: the CLI ignores it together with
 * `--bg`, which is why the copy's real session id is resolved after the start.
 */
export function forkBackgroundArgs(opts: ForkBackgroundOpts): string[] {
  const args = ['--bg', '--resume', opts.sourceSessionId, '--fork-session', '--permission-mode', 'bypassPermissions'];
  if (opts.model) args.push('--model', opts.model);
  if (opts.mcpConfigPath) args.push('--mcp-config', opts.mcpConfigPath);
  if (opts.appendSystemPrompt) args.push('--append-system-prompt', opts.appendSystemPrompt);
  args.push(opts.prompt);
  return args;
}

/**
 * Start a copy that has never run, with `prompt` as its first own turn. The
 * row's pre-assigned session id is replaced by the one the CLI really used.
 * Rejects with a sentence the phone can show; the row is then left as it was,
 * so the copy stays pending and the next message tries again.
 */
export async function startForkInBackground(conv: Conversation, prompt: string, deps: ForkBackgroundDeps): Promise<{ sessionId: string; daemonShort: string }> {
  if (!conv.forkFromSessionId) throw new Error('This chat is not a copy of another chat');
  if (conv.provider === 'codex') throw new Error('Codex copies cannot be started in the background');
  if (conv.host) throw new Error('Copies on a remote computer cannot be started in the background');

  const cwd = conv.directoryPath;
  // Best effort: an untrusted folder makes the CLI refuse, and its own words are the better error.
  try { await deps.ensureTrusted(cwd); } catch { /* ignored */ }

  const r = await deps.dispatch({
    sourceSessionId: conv.forkFromSessionId, cwd, prompt, ...deps.peerAwareness(conv), model: conv.model, peerDir: cwd,
  });
  if (!r.daemonShort) {
    throw new Error(r.raw.split('\n').map((l) => l.trim()).find(Boolean) ?? `claude exited ${r.code}`);
  }
  const daemonShort = r.daemonShort;
  const resolved = await deps.resolveSession(daemonShort);
  if (!resolved) {
    deps.log?.('forked session started but was not found', { conversationId: conv.id, daemonShort });
    throw new Error('The copy started but its session could not be found');
  }
  const { sessionId } = resolved;
  deps.updateConversation(conv.id, { sessionId, daemonShort, state: 'starting', status: '', description: 'starting…', lastPrompt: prompt,
    ...(conv.model ? { model: conv.model } : {}) });   // the row may not carry it yet: see fork-routes.ts
  deps.onStarted();
  deps.log?.('started forked session in background', { conversationId: conv.id, fromSession: conv.forkFromSessionId, sessionId, daemonShort });
  return { sessionId, daemonShort };
}
