import type { RamItem } from '@agent-hangar/shared';

/** 止めてよいもの（hangar のもので使用中でない）を、最後に使ったのが古い順（null は最古、同じなら元の並び）に並べる。 */
function stoppableOldestFirst(items: RamItem[]): RamItem[] {
  return items
    .filter((i) => i.owned && !i.busy)
    .map((i, order) => ({ i, order }))
    .sort((a, b) => (a.i.lastUsedAt ?? -Infinity) === (b.i.lastUsedAt ?? -Infinity) ? a.order - b.order : (a.i.lastUsedAt ?? -Infinity) < (b.i.lastUsedAt ?? -Infinity) ? -1 : 1)
    .map((x) => x.i);
}

/**
 * 新しく needBytes を載せるために、hangar のもののうち使用中でないものを、最後に使ったのが古い順（null は最古）に選ぶ（docs/design.md「RAM」）。
 * 合計に needBytes を足して上限以下になった所で止める。全部選んでも足りなければ、何も外さず断る。
 */
export function pickEvictions(items: RamItem[], opts: { limitBytes: number; needBytes: number }): { evict: RamItem[] } | { refuse: { totalBytes: number } } {
  const totalBytes = items.reduce((n, i) => n + i.bytes, 0);
  let sum = totalBytes + opts.needBytes;
  if (sum <= opts.limitBytes) return { evict: [] };
  const evict: RamItem[] = [];
  for (const c of stoppableOldestFirst(items)) {
    evict.push(c);
    sum -= c.bytes;
    if (sum <= opts.limitBytes) return { evict };
  }
  return { refuse: { totalBytes } };
}

/**
 * 動作中に上限を超えているとき、止められるもの（hangar のもので使用中でない）を古い順に、収まるか尽きるまで選ぶ。
 * 全部止めても収まらないときも、止められる分は全部選ぶ（pickEvictions と違い、断らない）。
 */
export function pickEvictionsBestEffort(items: RamItem[], limitBytes: number): RamItem[] {
  let sum = items.reduce((n, i) => n + i.bytes, 0);
  const evict: RamItem[] = [];
  if (sum <= limitBytes) return evict;
  for (const c of stoppableOldestFirst(items)) {
    evict.push(c);
    sum -= c.bytes;
    if (sum <= limitBytes) break;
  }
  return evict;
}
