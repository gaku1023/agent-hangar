/**
 * スヌーズから戻った会話の id。前の描画でスヌーズ中で、今はそうでないもの。
 * 前の描画が無いとき（最初の描画）は戻りに数えない。サイドバーはこれで、戻った行を 1 度だけ光らせる。
 */
export function returnedFromSnooze(prev: readonly string[] | null, now: readonly string[]): string[] {
  if (prev === null) return [];
  const on = new Set(now);
  return prev.filter((id) => !on.has(id));
}
