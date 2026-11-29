import type { Hono } from 'hono';
import type { ArtifactDto } from '@agent-hangar/shared';
import { addManualArtifact, ArtifactConflictError, ArtifactInputError, getArtifact, listArtifacts } from '../../artifacts/queries.ts';
import { errorText, translatorOf } from '../../i18n/message.ts';
import type { AppDeps, LanguageDeps } from '../deps.ts';
import { BODY_LIMITS, editorOptsOf, externalOf, projectOf, readJson, tooLargeResult } from './common.ts';

/** アーティファクトの経路が使う依存。 */
export type ArtifactRouteDeps = Pick<AppDeps, 'db' | 'deviceId' | 'live' | 'external' | 'token'> & LanguageDeps;

/** アーティファクトの経路。一覧、URL の追加、ブラウザとエディタで開く、を持つ。 */
export function artifactRoutes(api: Hono, deps: ArtifactRouteDeps): void {
  const language = deps.language;
  const tr = translatorOf(deps.language);
  const { db, deviceId } = deps;
  const requireProject = projectOf(deps);
  const external = externalOf(deps);

  // アーティファクト。索引化が検出するほかに、手で URL を足せる。
  api.get('/artifacts', (c) => c.json(listArtifacts(db, { projectId: c.req.query('projectId') || undefined, sessionId: c.req.query('sessionId') || undefined })));
  api.post('/projects/:id/artifacts', async (c) => {
    const id = c.req.param('id');
    if (!requireProject(id)) return c.json({ error: tr('project.error.notFound') }, 404);
    const b = await readJson(c, BODY_LIMITS.url);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.url, tr);
    const body = (b.value ?? {}) as { url?: unknown };
    if (typeof body.url !== 'string') return c.json({ error: tr('common.field.required', { field: 'url' }) }, 400);
    let a: ArtifactDto;
    // 入力の誤りは 400、別のプロジェクトに付いている URL は 409 にする。DB の失敗などは呼び手の直しようが無いので 500 で返す。
    try {
      a = addManualArtifact(db, deviceId, id, body.url);
    } catch (e) {
      if (e instanceof ArtifactInputError) return c.json({ error: errorText(language(), e) }, 400);
      if (e instanceof ArtifactConflictError) return c.json({ error: errorText(language(), e) }, 409);
      return c.json({ error: tr('artifact.error.addFailed') }, 500);
    }
    return c.json(a, 201);
  });
  api.post('/artifacts/:id/open', (c) => {
    const a = getArtifact(db, c.req.param('id'));
    if (!a) return c.json({ error: tr('artifact.error.notFound') }, 404);
    return external(c, () => deps.external.openUrl(a.url), true);
  });
  api.post('/artifacts/:id/open-editor', async (c) => {
    const a = getArtifact(db, c.req.param('id'));
    if (!a) return c.json({ error: tr('artifact.error.notFound') }, 404);
    if (!a.filePath || !a.fileExists) return c.json({ error: tr('common.file.sourceMissing') }, 404);
    const b = await readJson(c, BODY_LIMITS.default);
    if (b.tooLarge) return tooLargeResult(c, BODY_LIMITS.default, tr);
    const opts = editorOptsOf(b.value, false);
    if (opts === null) return c.json({ error: tr('session.file.badOptions') }, 400);
    return external(c, () => deps.external.openEditor({ target: a.filePath!, ...opts }), true);
  });
}
