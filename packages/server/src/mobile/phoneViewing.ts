import { PEER_CHAT_WAIT_MAX_MS } from '@agent-hangar/shared';
import type { Timers } from '../sync/engine.ts';

/**
 * スマホがいま開いている会話（2026-12-08）。
 *
 * スマホの会話のページは、画面が見えている間だけ tail の頼み（phone-chat の枠）を出し続ける。
 * 答えが返るとすぐ次の tail を出し、ページを離れるか画面が裏に回ると出さなくなる（mobile の ChatScreen.tsx の監視）。
 * そこで、tail の頼みを受けてから答えるまでの間を「開いている」と数える。
 * 答えた後は数えない。開いていれば次の tail がすぐ到着し、また数えられる。
 *
 * スマホが離れたときの tail は、PC には打ち切りが分からず、会話が動くか待ちの上限が来るまで残る。
 * 受けてから PEER_CHAT_WAIT_MAX_MS と余裕を過ぎたものは数えない。
 * このため has が真でも、もう見ていないことがある。スマホへの通知は has が真のときに捨てず、whenGone で保留して、tail が切れたら判定し直す（mobile/publisher.ts）。
 *
 * 見るのはスマホへの通知だけで、未読の数や OS の通知（live/viewing.ts）には混ぜない。
 */
export const PHONE_VIEWING_SLACK_MS = 5_000;
/** tail が答えてから、次の tail を待つ猶予。見ているページは答えを受けるとすぐ次を出す。 */
export const PHONE_VIEWING_GRACE_MS = 3_000;
/** 受けた tail を数える上限。 */
const OPEN_LIMIT_MS = PEER_CHAT_WAIT_MAX_MS + PHONE_VIEWING_SLACK_MS;

type TimerFns = Pick<Timers, 'setTimeout' | 'clearTimeout'>;

export class PhoneViewing {
  private seq = 0;
  private readonly open = new Map<number, { sessionId: string; at: number }>();
  /** whenGone の待ち手と、判定し直す時計（会話ごと）。 */
  private readonly waiters = new Map<string, { cbs: (() => void)[]; timer: ReturnType<typeof setTimeout> | null }>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly timers: TimerFns = { setTimeout, clearTimeout } as TimerFns,
  ) {}

  /** tail の頼みを受けた。戻り値を答えたとき（失敗したときも）に呼ぶ。 */
  begin(sessionId: string): () => void {
    const id = ++this.seq;
    this.prune();
    this.open.set(id, { sessionId, at: this.now() });
    return () => {
      this.open.delete(id);
      if (this.waiters.has(sessionId)) this.recheck(sessionId, PHONE_VIEWING_GRACE_MS);
    };
  }

  /** スマホがいまその会話を開いているか（tail が残っている。もう見ていないこともある）。 */
  has(sessionId: string): boolean {
    this.prune();
    for (const v of this.open.values()) if (v.sessionId === sessionId) return true;
    return false;
  }

  /**
   * その会話の tail が PHONE_VIEWING_GRACE_MS 途切れたら cb を 1 回呼ぶ。
   * 答えない tail が残っても、数える上限を過ぎたら呼ぶ。投げない。
   */
  whenGone(sessionId: string, cb: () => void): void {
    const w = this.waiters.get(sessionId) ?? { cbs: [], timer: null };
    w.cbs.push(cb);
    this.waiters.set(sessionId, w);
    if (!w.timer) this.recheck(sessionId, this.has(sessionId) ? this.untilExpiry(sessionId) : PHONE_VIEWING_GRACE_MS);
  }

  /** いちばん新しい tail が数える上限を過ぎるまでの時間。 */
  private untilExpiry(sessionId: string): number {
    let last = 0;
    for (const v of this.open.values()) if (v.sessionId === sessionId) last = Math.max(last, v.at);
    return Math.max(0, last + OPEN_LIMIT_MS - this.now()) + PHONE_VIEWING_GRACE_MS;
  }

  private recheck(sessionId: string, ms: number): void {
    const w = this.waiters.get(sessionId);
    if (!w) return;
    if (w.timer) this.timers.clearTimeout(w.timer);
    w.timer = this.timers.setTimeout(() => {
      w.timer = null;
      if (this.has(sessionId)) {
        // まだ tail がある（見ている）。答えたら begin の戻り値が呼び直す。答えないまま残れば上限で見直す。
        this.recheck(sessionId, this.untilExpiry(sessionId));
        return;
      }
      this.waiters.delete(sessionId);
      for (const cb of w.cbs) {
        try { cb(); } catch (e) { console.error('[mobile] a phone viewing waiter failed', e instanceof Error ? e.constructor.name : typeof e); }
      }
    }, ms);
    (w.timer as { unref?: () => void } | null)?.unref?.();
  }

  private prune(): void {
    const limit = this.now() - OPEN_LIMIT_MS;
    for (const [k, v] of this.open) if (v.at < limit) this.open.delete(k);
  }
}
