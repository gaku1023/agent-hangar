import { describe, expect, it } from 'vitest';
import type { RamItem } from '@agent-hangar/shared';
import { ramGuard } from './guard.ts';

const GB = 1024 ** 3;
const item = (id: string, gb: number, o: Partial<RamItem> = {}): RamItem => ({ id, kind: 'voice', name: id, source: 's', bytes: gb * GB, owned: true, busy: false, lastUsedAt: 1, ...o });

function port(limitGb: number | null, items: RamItem[]) {
  const stopped: string[] = [];
  return { stopped, port: () => ({ snapshot: async () => ({ physicalBytes: 32 * GB, limitBytes: limitGb === null ? null : limitGb * GB, items, at: 0 }), stop: async (id: string) => { stopped.push(id); return { ok: true }; } }) };
}

describe('ramGuard', () => {
  it('上限なしなら何もしない', async () => {
    const p = port(null, [item('a', 30)]);
    expect(await ramGuard(p.port, 3 * GB)()).toBeNull();
    expect(p.stopped).toEqual([]);
  });

  it('収まるよう、使用中でない hangar のものを古い順に止める', async () => {
    const p = port(10, [item('a', 4, { lastUsedAt: 300 }), item('b', 4, { lastUsedAt: 100 }), item('c', 1, { owned: false })]);
    // 9 + 3 = 12 > 10。b を止めて 8 で収まる。
    expect(await ramGuard(p.port, 3 * GB)()).toBeNull();
    expect(p.stopped).toEqual(['b']);
  });

  it('止めても収まらなければ、何も止めず断りの型を返す', async () => {
    const p = port(5, [item('a', 2), item('x', 3, { owned: false })]);
    expect(await ramGuard(p.port, 3 * GB)()).toEqual({ code: 'ram-limit', limitBytes: 5 * GB, totalBytes: 5 * GB, needBytes: 3 * GB });
    expect(p.stopped).toEqual([]);
  });
});
