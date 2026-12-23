import test from 'node:test';
import assert from 'node:assert/strict';
import { brainEnvironment } from './brain-env';

test('the brain never inherits an API key, a token override or another session identity', () => {
  const out = brainEnvironment({
    PATH: '/usr/bin', LANG: 'en_US.UTF-8', CLAUDE_CONFIG_DIR: '/x',
    ANTHROPIC_API_KEY: 'a', ANTHROPIC_AUTH_TOKEN: 'b', ANTHROPIC_BASE_URL: 'c', CLAUDE_CODE_OAUTH_TOKEN: 'd',
    CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_SESSION_ID: 'e', CLAUDECODE: '1', PEERSFLOW_MOBILE_STT_KEY: 'f', OPENAI_API_KEY: 'g',
  });
  assert.deepEqual(out, { PATH: '/usr/bin', LANG: 'en_US.UTF-8', CLAUDE_CONFIG_DIR: '/x' });
});
