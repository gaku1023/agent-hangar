import type { Timers } from '../sync/engine.ts';
import { parseLoginSuccess } from '../provider/claude-code/screen/loginCode.ts';

/** ログイン成功の画面が出ていないか、画面を読む間隔。 */
export const LOGIN_SUCCESS_EVERY_MS = 1_500;

/**
 * hangar が動かす claude の画面を読み、ログイン成功の画面（Press Enter to continue）が出たら onSuccess を 1 回呼ぶ。
 * claude はこの画面で Enter を待ち、その間は入力待ち（other）で止まり、起動の prompt も予約の送信も流れない。
 * active が真の間（入力待ちで、待ちの種類が other）だけ画面を読む。同じ画面には 1 回しか呼ばず、画面が変わるか active が偽になったらまた呼べる。
 * 読めなかった回は、投げずに次を待つ。遅い読みの上に次の読みを重ねない。返す関数で止める。何度呼んでもよい。
 */
export function watchLoginSuccess(o: { capture: () => string | Promise<string>; active: () => boolean; onSuccess: () => void; timers: Pick<Timers, 'setInterval' | 'clearInterval'>; everyMs?: number }): () => void {
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  let reading = false;
  let fired = false;
  const stop = (): void => {
    stopped = true;
    if (timer !== null) o.timers.clearInterval(timer);
    timer = null;
  };
  const seen = (screen: string): void => {
    if (stopped) return;
    if (!parseLoginSuccess(screen)) { fired = false; return; }
    if (fired) return;
    fired = true;
    o.onSuccess();
  };
  timer = o.timers.setInterval(() => {
    if (reading || stopped) return;
    if (!o.active()) { fired = false; return; }
    let screen: string | Promise<string>;
    try { screen = o.capture(); } catch { return; }
    if (typeof screen === 'string') { seen(screen); return; }
    reading = true;
    void screen.then(seen, () => {}).finally(() => { reading = false; });
  }, o.everyMs ?? LOGIN_SUCCESS_EVERY_MS);
  timer.unref?.();
  return stop;
}
