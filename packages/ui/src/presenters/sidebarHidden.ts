import { spawnParentOf, type SessionDto } from '@agent-hangar/shared';

/**
 * サイドバーの「非表示」の欄を開いている印の鍵。サイドバーの折りたたみ（state.sidebarFolded）に同居させる。
 * 既定は畳むので、グループとは逆に、開いているときだけ鍵を残す（spawnMutedKey と同じ持ち方）。
 */
export const HIDDEN_OPEN_KEY = 'hidden:open';

/** 欄を開く（show が真）・畳む操作。鍵の持ち方がグループと逆なので、open を反転させて渡す。 */
export const hiddenOpenAction = (show: boolean) => ({ type: 'sidebar.fold' as const, key: HIDDEN_OPEN_KEY, open: !show });

/**
 * ピン留めと非表示は排他で、両方の印が立っているとき（同期の競合）は時刻の新しい方を勝たせる。
 * 同時刻はピン留めを勝たせる。
 */
export function isPinnedMark(s: Pick<SessionDto, 'pinnedAt' | 'hiddenAt'>): boolean {
  const pin = s.pinnedAt ?? null;
  const hid = s.hiddenAt ?? null;
  return pin !== null && (hid === null || pin >= hid);
}

/** 非表示の印が自分に付いているか（ピン留めに負けていないもの）。子の導出（hiddenOwnerOf）の元になる。 */
export function isHiddenMark(s: Pick<SessionDto, 'pinnedAt' | 'hiddenAt'>): boolean {
  return (s.hiddenAt ?? null) !== null && !isPinnedMark(s);
}

/**
 * 非表示になっている会話について、印を持つ最も近い祖先（自分を含む）の id。非表示でなければ null。
 * 印は親だけにあり、子孫はここで導出する。ピン留めの会話で止める（留めた子は欄に入らず、その子孫も上の非表示を受けない）。
 */
export function hiddenOwnerOf(sessions: Record<string, SessionDto>, id: string): string | null {
  const seen = new Set<string>();
  for (let cur: string | null = id; cur !== null && !seen.has(cur); cur = spawnParentOf(sessions, cur)) {
    seen.add(cur);
    const s: SessionDto | undefined = sessions[cur];
    if (!s) return null;
    if (isPinnedMark(s)) return null;
    if (isHiddenMark(s)) return cur;
  }
  return null;
}
