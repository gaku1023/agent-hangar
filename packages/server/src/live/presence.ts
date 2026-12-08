/**
 * 利用者がこの PC の前にいるか（2026-12-08）。
 *
 * 判定の材料は OS の操作の無い時間（最後のキーやマウスの入力からの時間）である。
 * デスクトップの Rust 側が、通知の並びを読むたび（GET /api/notify/feed、25 秒に 1 回ほど）に `idle`（ミリ秒）を添えて知らせる。
 * Windows は GetLastInputInfo、macOS は CGEventSourceSecondsSinceLastEventType で読む。
 *
 * 在席の間は、スマホへの通知を送らない（mobile/publisher.ts の present）。
 * hangar のウィンドウが背面なら OS の通知が出て、前面なら画面で見えるので、通知は PC の側に任せる。
 * 見るのはこの PC だけである。各 PC の OS の通知は自分の会話の分しか出さないので、別の PC の前にいても、この PC の会話はスマホへ送る。
 *
 * 知らせが無い（ブラウザだけの使い方、Linux の常駐、古いデスクトップ）か、PRESENCE_REPORT_TTL_MS 途切れた（アプリを閉じた、PC が眠った）ときは、在席としない。
 * 「任せる」（asks/away.ts）の「戻ってきた」とは別の判定で、スマホの操作では在席にならない。
 * この PC だけの一時の事実で、同期せず、DB にも載せない。
 */

/** 最後の入力からこれ未満なら在席とみなす。 */
export const PRESENT_IDLE_MS = 120_000;
/** 知らせがこれだけ途切れたら、判定しない（在席としない）。Rust 側の読み直しの間隔（最長 35 秒）に余裕を足す。 */
export const PRESENCE_REPORT_TTL_MS = 60_000;

let lastInputAt: number | null = null;
let reportedAt: number | null = null;
/** 最後に在席と判定したか。離席に変わったことを 1 回だけ知らせるために持つ。 */
let wasPresent = false;
let leaveTimer: ReturnType<typeof setTimeout> | null = null;
const leaveListeners = new Set<() => void>();

/** OS の操作の無い時間（ミリ秒、0 以上の整数）を記録する。形の違う値は捨てる。最後の入力の時刻は後ろへ戻さない。 */
export function notePresence(idleMs: number, now = Date.now()): void {
  if (!Number.isSafeInteger(idleMs) || idleMs < 0) return;
  const input = now - idleMs;
  lastInputAt = lastInputAt === null ? input : Math.max(lastInputAt, input);
  reportedAt = now;
  settle(now);
}

/**
 * 在席から離席に変わったことの購読（2 分の境を過ぎた、知らせが 60 秒途切れた）。戻り値を呼ぶと外す。
 * スマホへの通知の書き手が、在席の間に保留した通知を送るのに使う（mobile/publisher.ts の presenceLeft）。
 */
export function onPresenceLeft(cb: () => void): () => void {
  leaveListeners.add(cb);
  return () => { leaveListeners.delete(cb); };
}

/** 今の判定に合わせ、離席に変わったら知らせ、在席なら離席になる時刻に見直しを予約する。 */
function settle(now: number): void {
  if (leaveTimer) clearTimeout(leaveTimer);
  leaveTimer = null;
  if (isPresent(now)) {
    wasPresent = true;
    const until = Math.min((lastInputAt ?? now) + PRESENT_IDLE_MS, (reportedAt ?? now) + PRESENCE_REPORT_TTL_MS) - now;
    leaveTimer = setTimeout(() => settle(Date.now()), Math.max(0, until));
    (leaveTimer as { unref?: () => void }).unref?.();
    return;
  }
  if (!wasPresent) return;
  wasPresent = false;
  for (const cb of leaveListeners) {
    try { cb(); } catch (e) { console.error('[presence] a listener failed', e instanceof Error ? e.constructor.name : typeof e); }
  }
}

/** 利用者がいまこの PC の前にいるか。 */
export function isPresent(now = Date.now()): boolean {
  if (lastInputAt === null || reportedAt === null) return false;
  if (now - reportedAt >= PRESENCE_REPORT_TTL_MS) return false;
  return now - lastInputAt < PRESENT_IDLE_MS;
}

/** 試験のために覚えを消す。 */
export function resetPresence(): void {
  lastInputAt = null;
  reportedAt = null;
  wasPresent = false;
  if (leaveTimer) clearTimeout(leaveTimer);
  leaveTimer = null;
  leaveListeners.clear();
}
