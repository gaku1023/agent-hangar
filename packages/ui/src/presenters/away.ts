import { deferAskOf } from '@agent-hangar/shared';
import type { Store } from '../store/store.ts';

/**
 * ヘッダーの「任せる」ボタンに渡すもの。on は点灯中（押された状態、紫）。
 * ring は答え待ちで時計が進んでいる間だけ持つ。total は満ちるまでの長さ、elapsed は今までの分（どちらもミリ秒）で、輪は線形に満ちる。
 * key は時計の予定の時刻で、変わったら輪を最初から描き直す。
 */
export type AwayProps = { on: boolean; ring: { key: number; total: number; elapsed: number } | null };

/** 状態がまだ読めていない間と、設定の「あとで決める」が切の間は null（ボタンを出さない）。 */
export function presentAway(store: Store, now: number): AwayProps | null {
  const away = store.away;
  const setting = deferAskOf(store.settings?.deferAsk);
  if (away === null || !setting.enabled) return null;
  if (away.on || away.deferAt === null || setting.minutes === 0) return { on: away.on, ring: null };
  const total = setting.minutes * 60_000;
  const elapsed = Math.min(total, Math.max(0, total - (away.deferAt - now)));
  return { on: false, ring: { key: away.deferAt, total, elapsed } };
}
