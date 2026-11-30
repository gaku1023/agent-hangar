import { describe, expect, it, vi } from 'vitest';
import type { RamItem } from '@agent-hangar/shared';
import { RamService, type RamServiceDeps } from './service.ts';

const GB = 1024 ** 3;
const item = (id: string, o: Partial<RamItem> = {}): RamItem => ({ id, kind: 'voice', name: id, source: 's', bytes: GB, owned: true, busy: false, lastUsedAt: 1, ...o });

function make(items: RamItem[], over: Partial<RamServiceDeps> = {}) {
  let list = items;
  const stopped: string[] = [];
  const deps: RamServiceDeps = {
    collect: async () => list,
    physicalBytes: () => 32 * GB,
    limitBytes: () => 8 * GB,
    now: () => 99,
    stoppers: {
      translate: async () => { stopped.push('translate'); list = list.filter((i) => i.id !== 'translate'); },
      voice: async () => { stopped.push('voice'); list = list.filter((i) => i.id !== 'voice'); },
      lmstudio: async (instanceId) => { stopped.push(`lmstudio:${instanceId}`); list = list.filter((i) => i.id !== `lmstudio:${instanceId}`); },
    },
    ...over,
  };
  return { svc: new RamService(deps), stopped };
}

describe('RamService', () => {
  it('snapshot は物理メモリ・上限・項目・時刻を返す', async () => {
    const { svc } = make([item('voice')]);
    expect(await svc.snapshot()).toEqual({ physicalBytes: 32 * GB, limitBytes: 8 * GB, items: [item('voice')], at: 99 });
  });

  it('owned で使用中でないものを止め、止めた後の snapshot を返す', async () => {
    const { svc, stopped } = make([item('voice'), item('translate', { kind: 'translate' })]);
    const r = await svc.stop('voice');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.snapshot.items.map((i) => i.id)).toEqual(['translate']);
    expect(stopped).toEqual(['voice']);
  });

  it('LM Studio は instance の ID を渡して外す', async () => {
    const { svc, stopped } = make([item('lmstudio:abc', { kind: 'lmstudio' })]);
    expect((await svc.stop('lmstudio:abc')).ok).toBe(true);
    expect(stopped).toEqual(['lmstudio:abc']);
  });

  it('使用中と owned でないものは conflict で、止めない', async () => {
    const { svc, stopped } = make([item('voice', { busy: true }), item('engine:voicevox', { kind: 'engine', owned: false })]);
    expect(await svc.stop('voice')).toEqual({ ok: false, reason: 'conflict' });
    expect(await svc.stop('engine:voicevox')).toEqual({ ok: false, reason: 'conflict' });
    expect(stopped).toEqual([]);
  });

  it('知らない id は missing', async () => {
    const { svc } = make([]);
    expect(await svc.stop('nope')).toEqual({ ok: false, reason: 'missing' });
  });

  it('止める口が使えなかった（false を返した）ときは conflict', async () => {
    const stop = vi.fn(async () => false as const);
    const { svc } = make([item('translate', { kind: 'translate' })], { stoppers: { translate: stop, voice: async () => undefined, lmstudio: async () => undefined } });
    expect(await svc.stop('translate')).toEqual({ ok: false, reason: 'conflict' });
    expect(stop).toHaveBeenCalled();
  });
});
