import type { Hono } from 'hono';
import type { HeldResolveBody } from '@agent-hangar/shared';
import { translatorOf } from '../../i18n/message.ts';
import type { AppDeps, LanguageDeps } from '../deps.ts';
import { BODY_LIMITS, readJson, tooLargeResult } from './common.ts';

/**
 * 仮に進めた質問（asks/held.ts）の経路。
 * - GET  /api/held        全件（HeldAskDto の配列。Done・削除済みの会話の分は除く）。
 * - POST /api/held/:id    HeldResolveBody。keep は行を消す。change は変えた答えを会話へ送り、送れたら行を消す。
 *   応答は { ok: true }。無い id は 404、答えの形が合わなければ 400、会話へ送れなければ 502（{ error: 'send-failed', detail }）。
 * 変化は WebSocket の held.changed で流れる。
 */
export type HeldRouteDeps = Pick<AppDeps, 'held'> & LanguageDeps;

function bodyOf(v: unknown): HeldResolveBody | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as { action?: unknown; answers?: unknown };
  if (o.action === 'keep') return { action: 'keep' };
  if (o.action === 'change' && Array.isArray(o.answers) && o.answers.length > 0 && o.answers.length <= 20 && o.answers.every((a) => typeof a === 'string' && a.length <= 500)) return { action: 'change', answers: o.answers as string[] };
  return null;
}

export function heldRoutes(api: Hono, deps: HeldRouteDeps): void {
  const held = deps.held;
  if (!held) return;
  const tr = translatorOf(deps.language);
  api.get('/held', (c) => c.json(held.list()));
  api.post('/held/:id', async (c) => {
    const got = await readJson(c, BODY_LIMITS.default);
    if (got.tooLarge) return tooLargeResult(c, BODY_LIMITS.default, tr);
    const body = bodyOf(got.value);
    if (!body) return c.json({ error: tr('http.request.badShape') }, 400);
    const id = c.req.param('id');
    if (body.action === 'keep') return held.keep(id) ? c.json({ ok: true }) : c.json({ error: 'unknown' }, 404);
    const r = await held.change(id, body.answers);
    if (r.ok) return c.json({ ok: true });
    if (r.reason === 'unknown') return c.json({ error: 'unknown' }, 404);
    if (r.reason === 'bad-answers') return c.json({ error: 'bad-answers' }, 400);
    return c.json({ error: 'send-failed', ...(r.detail ? { detail: r.detail } : {}) }, 502);
  });
}
