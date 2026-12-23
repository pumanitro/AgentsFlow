/** App-level variables that must not reach the voice brain. */
const SCRUBBED = /^(ANTHROPIC_|CLAUDE|PEERSFLOW_|OPENAI_)/;
/** The config folder decides which login is used; the brain must use the same one as every other chat. */
const KEPT = new Set(['CLAUDE_CONFIG_DIR']);

/**
 * Environment for the headless `claude -p` behind live voice. It must run on the
 * owner's Claude subscription, so API keys, token overrides and provider switches
 * are dropped, together with the identity of whatever session started the app.
 */
export function brainEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => KEPT.has(k) || !SCRUBBED.test(k)));
}
