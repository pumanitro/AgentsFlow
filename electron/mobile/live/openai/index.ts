// GPT-Live behind the VoiceFrontend seam (contract C4). The key stays on this
// Mac; the phone only exchanges a WebRTC offer and answer through the gateway.

import { WebSocket } from 'ws';
import type { LogFn } from '../../types';
import { FrontendError, type VoiceFrontend } from '../contracts';
import { createSession } from './rest';
import { attachSideband } from './sideband';

export { buildSessionConfig } from './prompt';

export function createOpenAiLiveFrontend(o: {
  apiKey: () => string | null; baseUrl: string; model: string; log: LogFn;
  fetchImpl?: typeof fetch; WebSocketImpl?: typeof import('ws').WebSocket;
}): VoiceFrontend {
  const baseUrl = o.baseUrl.replace(/\/+$/, '');
  const key = (): string | null => o.apiKey()?.trim() || null;
  const need = (): string => {
    const k = key();
    if (!k) throw new FrontendError(0, 'no_key', 'no OpenAI key set');
    return k;
  };
  return {
    id: 'openai-gpt-live',
    model: o.model,
    available: () => (key() ? { ok: true } : { ok: false, reason: 'no_key' }),
    create: async (offerSdp, cfg) => createSession({ baseUrl, key: need(), model: o.model, offerSdp, cfg, fetchImpl: o.fetchImpl ?? fetch, log: o.log }),
    attach: async (sessionId, onEvent) => attachSideband({ baseUrl, key: need(), sessionId, onEvent, log: o.log, WebSocketImpl: o.WebSocketImpl ?? WebSocket }),
  };
}
