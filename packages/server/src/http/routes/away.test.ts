import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_DEFER_ASK } from '@agent-hangar/shared';
import { AwayState } from '../../asks/away.ts';
import { HookDecisions } from '../../sessions/hookDecisions.ts';
import { createApp } from '../app.ts';
import { H, testDeps, type TestWorld } from '../testing.ts';

let t: TestWorld;
let app: ReturnType<typeof createApp>;
const req = (method: string, body?: unknown) => app.request('/api/away', { method, headers: { ...H, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

beforeEach(async () => {
  const away = new AwayState({ decisions: new HookDecisions(), isViewing: () => false, setting: () => DEFAULT_DEFER_ASK, timers: false });
  t = await testDeps({ away });
  app = createApp(t.deps);
});
afterEach(() => { t.dispose(); });

describe('/api/away', () => {
  it('状態を読み、手で点けて消せる', async () => {
    expect(await (await req('GET')).json()).toMatchObject({ on: false, by: null, deferAt: null });
    const on = await (await req('POST', { on: true })).json();
    expect(on).toMatchObject({ on: true, by: 'manual' });
    expect(await (await req('GET')).json()).toMatchObject({ on: true });
    expect(await (await req('POST', { on: false })).json()).toMatchObject({ on: false });
  });
  it('POST /api/away/back は点いていれば消し、状態を返す（点いていなくても 200）', async () => {
    await req('POST', { on: true });
    const r = await app.request('/api/away/back', { method: 'POST', headers: H });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ on: false, by: null });
    expect(await (await req('GET')).json()).toMatchObject({ on: false });
    expect((await app.request('/api/away/back', { method: 'POST', headers: H })).status).toBe(200);
  });
  it('形の違う本文は 400', async () => {
    for (const b of [{}, { on: 'yes' }, []]) expect((await req('POST', b)).status).toBe(400);
  });
});
