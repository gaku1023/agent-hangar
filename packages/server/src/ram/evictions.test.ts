import { describe, expect, it } from 'vitest';
import type { RamItem } from '@agent-hangar/shared';
import { pickEvictions, pickEvictionsBestEffort } from './evictions.ts';

const GB = 1024 ** 3;
const item = (id: string, gb: number, o: Partial<RamItem> = {}): RamItem => ({ id, kind: 'lmstudio', name: id, source: 's', bytes: gb * GB, owned: true, busy: false, lastUsedAt: 1000, ...o });

describe('pickEvictions', () => {
  it('既に収まっていれば何も外さない', () => {
    expect(pickEvictions([item('a', 4)], { limitBytes: 10 * GB, needBytes: 5 * GB })).toEqual({ evict: [] });
  });

  it('最後に使ったのが古い順に、足りるまで選ぶ', () => {
    const a = item('a', 4, { lastUsedAt: 300 });
    const b = item('b', 4, { lastUsedAt: 100 });
    const c = item('c', 4, { lastUsedAt: 200 });
    // 合計 12 + 6 = 18 > 14。b を外すと 14 で収まる。
    expect(pickEvictions([a, b, c], { limitBytes: 14 * GB, needBytes: 6 * GB })).toEqual({ evict: [b] });
    expect(pickEvictions([a, b, c], { limitBytes: 10 * GB, needBytes: 6 * GB })).toEqual({ evict: [b, c] });
  });

  it('lastUsedAt が null は最も古い扱い', () => {
    const a = item('a', 4, { lastUsedAt: 5 });
    const n = item('n', 4, { lastUsedAt: null });
    expect(pickEvictions([a, n], { limitBytes: 8 * GB, needBytes: 4 * GB })).toEqual({ evict: [n] });
  });

  it('使用中と、hangar のものでないものは選ばない', () => {
    const busy = item('busy', 4, { busy: true, lastUsedAt: 1 });
    const ext = item('ext', 4, { owned: false, lastUsedAt: 2 });
    const ok = item('ok', 4, { lastUsedAt: 3 });
    expect(pickEvictions([busy, ext, ok], { limitBytes: 12 * GB, needBytes: 4 * GB })).toEqual({ evict: [ok] });
  });

  it('全部選んでも足りなければ、何も外さず断る', () => {
    const a = item('a', 4);
    const ext = item('ext', 8, { owned: false });
    expect(pickEvictions([a, ext], { limitBytes: 10 * GB, needBytes: 4 * GB })).toEqual({ refuse: { totalBytes: 12 * GB } });
  });
});

describe('pickEvictionsBestEffort', () => {
  it('収まっていれば空。超えていれば、使用中と外のものを除き、古い順に収まるまで選ぶ', () => {
    const a = item('a', 4, { lastUsedAt: 300 });
    const b = item('b', 4, { lastUsedAt: 100 });
    const c = item('c', 4, { lastUsedAt: 200, busy: true });
    const d = item('d', 4, { lastUsedAt: 1, owned: false });
    expect(pickEvictionsBestEffort([a, b], 10 * GB)).toEqual([]);
    expect(pickEvictionsBestEffort([a, b, c, d], 14 * GB)).toEqual([b]);
  });

  it('全部止めても収まらなければ、止められる分だけ全部選ぶ', () => {
    const a = item('a', 4, { lastUsedAt: 300 });
    const b = item('b', 4, { lastUsedAt: 100 });
    const d = item('d', 8, { lastUsedAt: 1, owned: false });
    expect(pickEvictionsBestEffort([a, b, d], 6 * GB)).toEqual([b, a]);
  });
});
