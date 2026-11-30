import os from 'node:os';
import type { Hono } from 'hono';
import type { RamSnapshot } from '@agent-hangar/shared';
import { translatorOf } from '../../i18n/message.ts';
import type { AppDeps, LanguageDeps } from '../deps.ts';
import { BODY_LIMITS, readJson, tooLargeResult } from './common.ts';

export type RamRouteDeps = Pick<AppDeps, 'ram'> & LanguageDeps;

/**
 * RAM の使用量の口（docs/design.md「RAM」）。
 * GET /ram は RamSnapshot。POST /ram/stop { id } は、hangar が起動した使用中でないものを止め、止めた後の RamSnapshot を返す。失敗の本文は { code: 'conflict' | 'missing' } で、文は画面が持つ。
 * 使用中か hangar のものでない id は 409、知らない id は 404。測る部品が組まれていなければ、GET は空の一覧を返す。
 */
export function ramRoutes(api: Hono, deps: RamRouteDeps): void {
  const tr = translatorOf(deps.language);
  api.get('/ram', async (c) => {
    const snap: RamSnapshot = deps.ram ? await deps.ram.snapshot() : { physicalBytes: os.totalmem(), limitBytes: null, items: [], at: Date.now() };
    return c.json(snap);
  });
  api.post('/ram/stop', async (c) => {
    const b = await readJson(c, BODY_LIMITS.memo);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.memo, tr);
    const id = (b.value as { id?: unknown } | undefined)?.id;
    if (typeof id !== 'string' || id === '') return c.json({ error: tr('common.field.mustBeString', { field: 'id' }) }, 400);
    if (!deps.ram) return c.json({ code: 'missing' }, 404);
    const r = await deps.ram.stop(id);
    if (r.ok) return c.json(r.snapshot);
    return c.json({ code: r.reason }, r.reason === 'missing' ? 404 : 409);
  });
}
