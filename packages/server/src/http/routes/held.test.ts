import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HeldAskDto } from '@agent-hangar/shared';
import { createApp } from '../app.ts';
import { H, testDeps, type TestWorld } from '../testing.ts';

let t: TestWorld;
let app: ReturnType<typeof createApp>;
let calls: string[];
const dto: HeldAskDto = { id: 'h1', sessionId: 's1', deviceId: 'd', questions: [{ question: 'q', header: null, options: [{ label: 'A', description: null }, { label: 'B', description: null }], chosen: 'A' }], context: null, by: 'away', at: 1 };
const req = (method: string, path: string, body?: unknown) => app.request(`/api/held${path}`, { method, headers: { ...H, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

beforeEach(async () => {
  calls = [];
  const held = {
    list: () => [dto],
    record: () => null,
    keep: (id: string) => { calls.push(`keep:${id}`); return id === 'h1'; },
    change: async (id: string, answers: string[]) => {
      calls.push(`change:${id}:${answers.join(',')}`);
      if (id !== 'h1') return { ok: false as const, reason: 'unknown' as const };
      if (answers[0] === 'Z') return { ok: false as const, reason: 'bad-answers' as const };
      if (answers[0] === 'X') return { ok: false as const, reason: 'send-failed' as const, detail: 'offline' };
      return { ok: true as const };
    },
  };
  t = await testDeps({ held });
  app = createApp(t.deps);
});
afterEach(() => { t.dispose(); });

describe('/api/held', () => {
  it('GET は全件を返す', async () => {
    expect(await (await req('GET', '')).json()).toEqual([dto]);
  });
  it('keep は行を消して 200、無い id は 404', async () => {
    expect(await (await req('POST', '/h1', { action: 'keep' })).json()).toEqual({ ok: true });
    expect((await req('POST', '/zz', { action: 'keep' })).status).toBe(404);
    expect(calls).toEqual(['keep:h1', 'keep:zz']);
  });
  it('change は答えを渡し、断りを状態に写す（無い 404、答えの形 400、送れない 502）', async () => {
    expect(await (await req('POST', '/h1', { action: 'change', answers: ['B'] })).json()).toEqual({ ok: true });
    expect((await req('POST', '/zz', { action: 'change', answers: ['B'] })).status).toBe(404);
    expect((await req('POST', '/h1', { action: 'change', answers: ['Z'] })).status).toBe(400);
    const r = await req('POST', '/h1', { action: 'change', answers: ['X'] });
    expect(r.status).toBe(502);
    expect(await r.json()).toMatchObject({ error: 'send-failed', detail: 'offline' });
  });
  it('形の違う本文は 400', async () => {
    for (const b of [{}, { action: 'drop' }, { action: 'change' }, { action: 'change', answers: [1] }, []]) expect([b, (await req('POST', '/h1', b)).status]).toEqual([b, 400]);
    expect(calls).toEqual([]);
  });
});
