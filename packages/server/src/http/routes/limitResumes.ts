import type { Hono } from 'hono';
import type { AppDeps } from '../deps.ts';

export type LimitResumeRouteDeps = Pick<AppDeps, 'limitResumes'>;

/**
 * 使用制限のリセットの後に自動で続きを送った会話の束（sessions/limitResume.ts）を閉じる。
 * 右下の知らせの × が呼ぶ。閉じたら全部の画面へ `limitResume.update` を配り直す（束の持ち主が配る）。
 * 別の画面が先に閉じていても断らない（ok が偽になるだけ）。
 */
export function limitResumeRoutes(api: Hono, deps: LimitResumeRouteDeps): void {
  const store = deps.limitResumes;
  if (!store) return;
  api.post('/limit-resumes/:id/dismiss', (c) => c.json({ ok: store.dismiss(c.req.param('id')) }));
}
