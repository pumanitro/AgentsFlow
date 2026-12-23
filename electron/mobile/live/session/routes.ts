// The five /voice/live routes.

import { HttpError } from '../../server';
import type { GatewayServer, LogFn, RouteCtx } from '../../types';
import type { LiveVoiceManager } from '../contracts';

const MAX_SDP = 200_000;
const MAX_ID = 200;
const MAX_TEXT = 8_000;
const MAX_REASON = 60;
const LANGUAGES = ['pl', 'en', 'auto'] as const;
const REMEMBERED = 200;

const bad = (msg: string): HttpError => new HttpError(400, 'bad_request', msg);

function str(v: unknown, name: string, max: number): string {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw bad(`${name} must be a string of 1-${max} characters`);
  return v;
}
const optional = (v: unknown, name: string, max: number): string | undefined => (v === undefined || v === null || v === '' ? undefined : str(v, name, max));

function bodyOf(ctx: RouteCtx): Record<string, unknown> {
  const b = ctx.body;
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw bad('request body must be a JSON object');
  return b as Record<string, unknown>;
}
function deviceOf(ctx: RouteCtx): string {
  if (!ctx.device) throw new HttpError(401, 'unauthorized', 'not paired');
  return ctx.device.id;
}

export function registerLiveRoutes(server: GatewayServer, manager: LiveVoiceManager, log: LogFn): void {
  /** Typed lines already passed on: a phone that lost the reply sends the same line again. */
  const passedOn = new Map<string, Promise<{ ok: true }>>();

  server.addRoute('GET', '/voice/live/config', 'view', () => manager.config());

  server.addRoute('POST', '/voice/live/sessions', 'talk', (ctx) => {
    const b = bodyOf(ctx);
    const language = b.language ?? 'auto';
    if (!LANGUAGES.includes(language as (typeof LANGUAGES)[number])) throw bad(`language must be one of ${LANGUAGES.join(', ')}`);
    return manager.create(deviceOf(ctx), {
      sdp: str(b.sdp, 'sdp', MAX_SDP), clientId: str(b.clientId, 'clientId', MAX_ID), source: optional(b.source, 'source', MAX_ID) ?? 'unknown',
      peerId: optional(b.peerId, 'peerId', MAX_ID), language: language as (typeof LANGUAGES)[number],
    });
  });

  server.addRoute('GET', '/voice/live/sessions/:id', 'view', (ctx) => {
    const status = manager.status(deviceOf(ctx), ctx.params.id);
    if (!status) throw new HttpError(404, 'not_found', 'no such live session');
    return status;
  });

  server.addRoute('POST', '/voice/live/sessions/:id/text', 'talk', (ctx) => {
    const b = bodyOf(ctx);
    const deviceId = deviceOf(ctx);
    const text = str(b.text, 'text', MAX_TEXT).trim();
    const key = JSON.stringify([deviceId, ctx.params.id, str(b.clientId, 'clientId', MAX_ID)]);
    const before = passedOn.get(key);
    if (before) return before;
    const sent = manager.typed(deviceId, ctx.params.id, text);
    passedOn.set(key, sent);
    if (passedOn.size > REMEMBERED) passedOn.delete(passedOn.keys().next().value!);
    sent.then(
      () => log('live.text', { sessionId: ctx.params.id, ok: true, chars: text.length }),
      () => { passedOn.delete(key); },       // not delivered: the same line may be tried again
    );
    return sent;
  });

  server.addRoute('POST', '/voice/live/sessions/:id/close', 'talk', (ctx) =>
    manager.close(deviceOf(ctx), ctx.params.id, optional(bodyOf(ctx).reason, 'reason', MAX_REASON) ?? 'user'));
}
