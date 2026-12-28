import type { Timers } from '../sync/engine.ts';
import type { PaneKey } from '../tmux/pane.ts';
import { parseSessionOwner, type SessionOwnerScreen } from '../provider/claude-code/screen/sessionOwner.ts';

/** 会話の持ち主の問いが出ていないか、画面を読む間隔。 */
export const SESSION_OWNER_EVERY_MS = 1_000;
/** 問いが出ないまま、または写した後の新しい ID が見えないまま、何回読んだら諦めるか（既定で 90 秒）。 */
export const SESSION_OWNER_GIVE_UP_TICKS = 90;
/** 同じ問いに答えた後、画面が変わらないまま何回読んだら、キーが届かなかったと見て答え直すか。 */
export const SESSION_OWNER_RETRY_TICKS = 5;
/** 利用者が答えて問いが閉じた後、新しい ID を何回待つか。過ぎたら同じ ID のまま続いたと見て止まる（後の /clear を写しと取り違えない）。 */
export const SESSION_OWNER_SETTLE_TICKS = 10;

/**
 * アカウントを切り替えて再開した claude の画面を読み、会話の持ち主の問い（provider/claude-code/screen/sessionOwner.ts）に答える。
 * 切り替えは利用者が hangar の確認で選んだ操作なので、ここでは同じ ID のまま続ける選択肢を、無ければ写して続ける選択肢を選ぶ。
 * 写して続けると会話は新しい ID の本文で続く。movedTo がその ID（claude の登録の sessionId が元と変わったもの）を返したら、onMoved を 1 回呼んで止まる。
 * 同じ ID のまま続けたときは onMoved を呼ばず、問いが出なくなってから諦めの回数で止まる。
 * answer が false なら（ふつうの再開）、キーを送らない。利用者が自分で答えるのを待ち、問いが閉じて ID が変わったときだけ onMoved を呼ぶ。問いが出ている間は諦めの回数に数えない。
 * 読めなかった回は、投げずに次を待つ。返す関数で止める。何度呼んでもよい。
 */
export function watchSessionOwner(o: {
  capture: () => string | Promise<string>;
  keys: (keys: PaneKey[]) => void;
  movedTo: () => string | null;
  onMoved: (to: string) => void;
  /** 問いに答えるか。既定は true。 */
  answer?: boolean;
  timers: Pick<Timers, 'setInterval' | 'clearInterval'>;
  everyMs?: number;
  giveUpTicks?: number;
  retryTicks?: number;
}): () => void {
  const giveUp = o.giveUpTicks ?? SESSION_OWNER_GIVE_UP_TICKS;
  const retry = o.retryTicks ?? SESSION_OWNER_RETRY_TICKS;
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  let reading = false;
  let ticks = 0;
  let copied = false;
  /** 利用者が答えるとき（answer が false）に、問いが閉じてから読んだ回数。 */
  let closed = 0;
  /** 最後に答えた問いと、その後に同じ問いを見た回数。 */
  let last: { stage: SessionOwnerScreen['stage']; seen: number } | null = null;
  const stop = (): void => {
    stopped = true;
    if (timer !== null) o.timers.clearInterval(timer);
    timer = null;
  };
  const answer = (s: SessionOwnerScreen): void => {
    const step: PaneKey = s.target > s.cursor ? 'down' : 'up';
    o.keys([...Array<PaneKey>(Math.abs(s.target - s.cursor)).fill(step), 'enter']);
    last = { stage: s.stage, seen: 0 };
    // 写す選択肢を選んだら、写したと見る（2.1.340 以降の本体は確かめの段を出さずにすぐ写す）。同じ ID のまま続ける選択肢なら外す。
    // 付け替えるのは、claude の登録の ID が実際に変わったのが見えてからである（movedTo）。
    copied = s.copies;
  };
  const seen = (screen: string): void => {
    if (stopped) return;
    const s = parseSessionOwner(screen);
    if (o.answer === false) {
      if (s) { copied = true; closed = 0; ticks = 0; } else if (copied && ++closed >= SESSION_OWNER_SETTLE_TICKS) stop();
      return;
    }
    if (!s) { last = null; return; }
    if (last && last.stage === s.stage && ++last.seen < retry) return;
    answer(s);
  };
  timer = o.timers.setInterval(() => {
    if (reading || stopped) return;
    if (++ticks >= giveUp) { stop(); return; }
    if (copied) {
      const to = o.movedTo();
      if (to !== null) { stop(); o.onMoved(to); return; }
    }
    let screen: string | Promise<string>;
    try { screen = o.capture(); } catch { return; }
    if (typeof screen === 'string') { seen(screen); return; }
    reading = true;
    void screen.then(seen, () => {}).finally(() => { reading = false; });
  }, o.everyMs ?? SESSION_OWNER_EVERY_MS);
  timer.unref?.();
  return stop;
}
