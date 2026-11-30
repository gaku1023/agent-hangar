import { spawnParentOf, type LiveStatus, type StopReason } from '@agent-hangar/shared';

/**
 * MCP の create_session で起動したセッションを、起動元の下に入れ子で並べるためのツール（サイドバーの実行中と一覧が使う）。
 * 起動元は SessionDto.spawnedBy で、古いサーバは返さないので undefined は null と読む。
 */

/** 起動元ごとの開閉を覚える鍵。サイドバーのグループの折りたたみ（state.sidebarFolded）に同居させるので、プロジェクトの id とぶつからない前置きを付ける。 */
export const spawnFoldKey = (id: string): string => `spawn:${id}`;

/**
 * ミュートの子の開閉を覚える鍵。既定は閉じているので、ふつうの入れ子（spawnFoldKey）とは逆に、開いた起動元だけをこの鍵で state.sidebarFolded に残す。
 * 開く操作は sidebar.fold の open: false（鍵を足す）、閉じる操作は open: true（鍵を外す）になる（mutedFoldAction）。
 */
export const spawnMutedKey = (id: string): string => `spawn-muted:${id}`;

/** ミュートの子を開く（show が真）・閉じる操作。鍵の持ち方が spawnFoldKey と逆なので、open を反転させて渡す。 */
export const mutedFoldAction = (id: string, show: boolean) => ({ type: 'sidebar.fold' as const, key: spawnMutedKey(id), open: !show });

/** 折りたたんだ起動元の行に並べる、子孫ごとの小さな状態の丸。 */
export type NestDot = { live: LiveStatus | null; aside: boolean; reason: StopReason | null };

// 入れ子にするときの起動元（spawnParentOf）は、サーバの一覧の形の検索と同じものを使う（shared の sessionList.ts）。
export { spawnParentOf };

/**
 * ids を深さ優先の入れ子の並びにする。起動元が ids の中に無いものは根（深さ 0）で、兄弟は ids の順を保つ。
 * 起動元をたどって輪になるものは、先に出てきた方を根として切る。深さに上限は無い。
 */
export function nestOrder(ids: string[], parentOf: (id: string) => string | null): { id: string; depth: number }[] {
  const set = new Set(ids);
  const kids = new Map<string, string[]>();
  const hasParent = new Set<string>();
  for (const id of ids) {
    const p = parentOf(id);
    if (p === null || p === id || !set.has(p)) continue;
    hasParent.add(id);
    kids.set(p, [...kids.get(p) ?? [], id]);
  }
  const out: { id: string; depth: number }[] = [];
  const seen = new Set<string>();
  const walk = (id: string, depth: number) => {
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ id, depth });
    for (const k of kids.get(id) ?? []) walk(k, depth + 1);
  };
  for (const id of ids) if (!hasParent.has(id)) walk(id, 0);
  for (const id of ids) walk(id, 0);
  return out;
}

/** nestOrder の並びで、i 番目の行の子孫（直後の、より深い行）の添字の範囲の終わり（含まない）。 */
export function descendantsEnd(order: { depth: number }[], i: number): number {
  let j = i + 1;
  while (j < order.length && order[j]!.depth > order[i]!.depth) j++;
  return j;
}
