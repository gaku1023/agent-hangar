import { PEER_CHAT_WAIT_MAX_MS } from '@agent-hangar/shared';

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
 * スマホへの通知は、知らせの発生から少し待って（未読は publisher.ts の UNREAD_COALESCE_MS、入力待ちは素の書き込みの後）判定するので、
 * 会話が動いて離れたページの tail が答えた後は、次の tail が来ず、開いていないと分かる。
 *
 * 見るのはスマホへの通知だけで、未読の数や OS の通知（live/viewing.ts）には混ぜない。
 */
export const PHONE_VIEWING_SLACK_MS = 5_000;

export class PhoneViewing {
  private seq = 0;
  private readonly open = new Map<number, { sessionId: string; at: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  /** tail の頼みを受けた。戻り値を答えたとき（失敗したときも）に呼ぶ。 */
  begin(sessionId: string): () => void {
    const id = ++this.seq;
    this.prune();
    this.open.set(id, { sessionId, at: this.now() });
    return () => { this.open.delete(id); };
  }

  /** スマホがいまその会話を開いているか。 */
  has(sessionId: string): boolean {
    this.prune();
    for (const v of this.open.values()) if (v.sessionId === sessionId) return true;
    return false;
  }

  private prune(): void {
    const limit = this.now() - (PEER_CHAT_WAIT_MAX_MS + PHONE_VIEWING_SLACK_MS);
    for (const [k, v] of this.open) if (v.at < limit) this.open.delete(k);
  }
}
