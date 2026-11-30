import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RamItem, RamSnapshot } from '@agent-hangar/shared';
import { RAM_WATCH_POLL_MS, RamWatch } from './watch.ts';

const GB = 1024 ** 3;
const item = (id: string, gb: number, o: Partial<RamItem> = {}): RamItem => ({ id, kind: 'voice', name: id, source: 's', bytes: gb * GB, owned: true, busy: false, lastUsedAt: 1, ...o });

function make(limitGb: number | null, items: RamItem[]) {
  const stopped: string[] = [];
  const snap = vi.fn(async (): Promise<RamSnapshot> => ({ physicalBytes: 32 * GB, limitBytes: limitGb === null ? null : limitGb * GB, items, at: 0 }));
  const stop = vi.fn(async (id: string) => { stopped.push(id); return { ok: true as const }; });
  return { watch: new RamWatch({ service: { snapshot: snap, stop } }), stopped, snap };
}

afterEach(() => { vi.useRealTimers(); });

describe('RamWatch', () => {
  it('上限を超えていれば、使用中でない hangar のものを古い順に、収まるまで止める', async () => {
    const { watch, stopped } = make(10, [item('a', 4, { lastUsedAt: 300 }), item('b', 4, { lastUsedAt: 100 }), item('c', 4, { lastUsedAt: 200, busy: true }), item('x', 2, { owned: false, lastUsedAt: 1 })]);
    await watch.tick();
    // 合計 14 > 10。b を止めて 10 で収まる。
    expect(stopped).toEqual(['b']);
  });

  it('全部止めても収まらないときは、止められる分だけ止める', async () => {
    const { watch, stopped } = make(5, [item('a', 4, { lastUsedAt: 300 }), item('b', 4, { lastUsedAt: 100 }), item('x', 8, { owned: false })]);
    await watch.tick();
    expect(stopped).toEqual(['b', 'a']);
  });

  it('上限なし、または収まっていれば何もしない', async () => {
    const none = make(null, [item('a', 30)]);
    await none.watch.tick();
    expect(none.stopped).toEqual([]);
    const fits = make(10, [item('a', 4)]);
    await fits.watch.tick();
    expect(fits.stopped).toEqual([]);
  });

  it('30 秒ごとに見回り、stop で止まる', async () => {
    vi.useFakeTimers();
    const { watch, snap } = make(1, [item('a', 4)]);
    expect(RAM_WATCH_POLL_MS).toBe(30_000);
    watch.start();
    await vi.advanceTimersByTimeAsync(RAM_WATCH_POLL_MS);
    expect(snap).toHaveBeenCalledTimes(1);
    watch.stop();
    await vi.advanceTimersByTimeAsync(RAM_WATCH_POLL_MS * 2);
    expect(snap).toHaveBeenCalledTimes(1);
  });

  it('測れなくても投げず、次の見回りに回す', async () => {
    const { watch, snap } = make(1, []);
    snap.mockRejectedValueOnce(new Error('boom'));
    await expect(watch.tick()).resolves.toBeUndefined();
  });
});
