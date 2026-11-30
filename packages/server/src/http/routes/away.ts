import type { Hono } from 'hono';
import { translatorOf } from '../../i18n/message.ts';
import type { AppDeps, LanguageDeps } from '../deps.ts';
import { BODY_LIMITS, readJson, tooLargeResult } from './common.ts';

/**
 * 「任せる」（利用者が離れていて答えがない状態。asks/away.ts）の経路。
 * - GET  /api/away    いまの状態（AwayDto）。
 * - POST /api/away    { on: boolean } で手で点け消す。enabled が false のときは点かず、状態をそのまま返す。
 * - POST /api/away/back  本文なし。「戻ってきた」（点いていれば消し、数えた分も捨てる）。画面の入力全般で呼ばれる。
 * 点いた、消えたことは WebSocket の away.changed で流れる。
 */
export type AwayRouteDeps = Pick<AppDeps, 'away'> & LanguageDeps;

export function awayRoutes(api: Hono, deps: AwayRouteDeps): void {
  const away = deps.away;
  if (!away) return;
  const tr = translatorOf(deps.language);
  api.get('/away', (c) => c.json(away.current()));
  api.post('/away', async (c) => {
    const b = await readJson(c, BODY_LIMITS.default);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.default, tr);
    const on = (b.value as { on?: unknown } | null | undefined)?.on;
    if (typeof on !== 'boolean') return c.json({ error: tr('http.request.badShape') }, 400);
    return c.json(away.set(on));
  });
  // 画面の入力全般が「戻ってきた」の印（点いていれば消す）。点いていなくても 200 で、いまの状態を返す。
  api.post('/away/back', (c) => {
    away.back();
    return c.json(away.current());
  });
}
