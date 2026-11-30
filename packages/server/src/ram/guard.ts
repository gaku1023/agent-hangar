import type { RamLimitRefusal } from '@agent-hangar/shared';
import { pickEvictions } from './evictions.ts';
import type { RamPort } from './link.ts';

/**
 * 翻訳のサーバを起動する前の関門（docs/design.md「RAM」）。
 * 上限があれば、起動直後の大きさ（needBytes）が収まるよう、使用中でない hangar のものを古い順に止めて null を返す。
 * 足りなければ何も止めず、断りの型を返す。上限なし、または測れないときは null（何もしない）。
 */
export function ramGuard(port: () => RamPort | null, needBytes: number): () => Promise<RamLimitRefusal | null> {
  return async () => {
    const p = port();
    if (!p) return null;
    const snap = await p.snapshot().catch(() => null);
    if (!snap || snap.limitBytes === null) return null;
    const refusal = (totalBytes: number): RamLimitRefusal => ({ code: 'ram-limit', limitBytes: snap.limitBytes!, totalBytes, needBytes });
    const pick = pickEvictions(snap.items, { limitBytes: snap.limitBytes, needBytes });
    if ('refuse' in pick) return refusal(pick.refuse.totalBytes);
    const total = snap.items.reduce((n, i) => n + i.bytes, 0);
    for (const it of pick.evict) {
      if (!(await p.stop(it.id)).ok) return refusal(total);
    }
    return null;
  };
}
