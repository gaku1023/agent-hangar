import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RamSnapshot } from '@agent-hangar/shared';
import { createApp } from '../app.ts';
import { H, testDeps, type TestWorld } from '../testing.ts';

// RAM の口（GET /api/ram、POST /api/ram/stop）の試験。

let t: TestWorld;
const snap: RamSnapshot = { physicalBytes: 32, limitBytes: null, items: [], at: 1 };
const post = (app: ReturnType<typeof createApp>, body: unknown) => app.request('/api/ram/stop', { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(body) });

beforeEach(async () => { t = await testDeps(); });
afterEach(() => { t.dispose(); });

describe('GET /api/ram', () => {
  it('スナップショットを返す', async () => {
    const app = createApp({ ...t.deps, ram: { snapshot: async () => snap, stop: vi.fn() } });
    const r = await app.request('/api/ram', { headers: H });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(snap);
  });

  it('認証が無ければ 401', async () => {
    const app = createApp({ ...t.deps, ram: { snapshot: async () => snap, stop: vi.fn() } });
    expect((await app.request('/api/ram')).status).toBe(401);
  });
});

describe('POST /api/ram/stop', () => {
  it('止めて、止めた後のスナップショットを返す', async () => {
    const stop = vi.fn(async () => ({ ok: true as const, snapshot: snap }));
    const r = await post(createApp({ ...t.deps, ram: { snapshot: async () => snap, stop } }), { id: 'voice' });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(snap);
    expect(stop).toHaveBeenCalledWith('voice');
  });

  it('使用中か owned でないものは 409', async () => {
    const r = await post(createApp({ ...t.deps, ram: { snapshot: async () => snap, stop: async () => ({ ok: false as const, reason: 'conflict' as const }) } }), { id: 'voice' });
    expect(r.status).toBe(409);
  });

  it('知らない id は 404', async () => {
    const r = await post(createApp({ ...t.deps, ram: { snapshot: async () => snap, stop: async () => ({ ok: false as const, reason: 'missing' as const }) } }), { id: 'x' });
    expect(r.status).toBe(404);
  });

  it('id が文字でなければ 400', async () => {
    const r = await post(createApp({ ...t.deps, ram: { snapshot: async () => snap, stop: vi.fn() } }), { id: 3 });
    expect(r.status).toBe(400);
  });
});
