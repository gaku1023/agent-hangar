import type { RamItem } from '@agent-hangar/shared';

/**
 * 新しく needBytes を載せるために、hangar のもののうち使用中でないものを、最後に使ったのが古い順（null は最古）に選ぶ（docs/design.md「RAM」）。
 * 合計に needBytes を足して上限以下になった所で止める。全部選んでも足りなければ、何も外さず断る。
 */
export function pickEvictions(items: RamItem[], opts: { limitBytes: number; needBytes: number }): { evict: RamItem[] } | { refuse: { totalBytes: number } } {
  const totalBytes = items.reduce((n, i) => n + i.bytes, 0);
  let sum = totalBytes + opts.needBytes;
  if (sum <= opts.limitBytes) return { evict: [] };
  const candidates = items
    .filter((i) => i.owned && !i.busy)
    .map((i, order) => ({ i, order }))
    .sort((a, b) => (a.i.lastUsedAt ?? -Infinity) === (b.i.lastUsedAt ?? -Infinity) ? a.order - b.order : (a.i.lastUsedAt ?? -Infinity) < (b.i.lastUsedAt ?? -Infinity) ? -1 : 1)
    .map((x) => x.i);
  const evict: RamItem[] = [];
  for (const c of candidates) {
    evict.push(c);
    sum -= c.bytes;
    if (sum <= opts.limitBytes) return { evict };
  }
  return { refuse: { totalBytes } };
}
