import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { LimitResumeBatchDto } from '@agent-hangar/shared';
import { limitResumeRoutes } from './limitResumes.ts';

describe('POST /limit-resumes/:id/dismiss', () => {
  it('束を閉じる。無い束は断らずに ok: false を返す', async () => {
    let list: LimitResumeBatchDto[] = [{ id: 'b1', kind: 'five_hour', resetsAt: 1, at: 2, sessions: [{ id: 's1', name: 'x' }] }];
    const api = new Hono();
    limitResumeRoutes(api, { limitResumes: { batches: () => list, dismiss: (id) => { const n = list.length; list = list.filter((b) => b.id !== id); return list.length !== n; } } });
    expect(await (await api.request('/limit-resumes/b1/dismiss', { method: 'POST' })).json()).toEqual({ ok: true });
    expect(list).toEqual([]);
    expect(await (await api.request('/limit-resumes/b1/dismiss', { method: 'POST' })).json()).toEqual({ ok: false });
  });

  it('束の持ち主が無ければ経路を持たない', async () => {
    const api = new Hono();
    limitResumeRoutes(api, {});
    expect((await api.request('/limit-resumes/b1/dismiss', { method: 'POST' })).status).toBe(404);
  });
});
