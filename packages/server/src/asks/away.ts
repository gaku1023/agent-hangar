import { type AwayDto, type DeferAskSetting } from '@agent-hangar/shared';
import { isPresent as realIsPresent } from '../live/presence.ts';
import { isViewing as realIsViewing, onLocalViewingChange } from '../live/viewing.ts';
import type { HookDecisions } from '../sessions/hookDecisions.ts';

/**
 * 利用者が離れていて答えがないときの「任せる」（away）と、その時計（設計の DeferClock）。
 *
 * 答え待ちの質問（AskUserQuestion の hook の待ち）が 1 件でもあり、だれもその会話を見ていない状態が minutes 続くと点く。
 * 時間は質問ごとに数えず、最初の 1 件から 1 本の時計で数える。見ている間は止め、離れたら残りから数える。
 * この PC の前にいる（live/presence.ts。最後のキーやマウスの入力から 2 分未満）間は数えず、数えた分も捨てる。離れてから minutes で点く。
 * 点いたら、開いている質問は推奨の案で仮に進め（defer）、開いている許可は今は実行しないで返す（hold）。
 * 点いている間に開いた待ちも、すぐ同じに決める。
 * 消えるのは「戻ってきた」とき（back。この PC の画面からの答え、会話への送信）と、API での切りである。
 * 消えたあとは、次の待ちからまた数える。ウィンドウが前に来ただけでは消さない。
 *
 * この PC だけの一時の事実で、同期せず、DB にも載せない。時刻とタイマーは注入できる。
 */

export type AwayDecisions = Pick<HookDecisions, 'openAsks' | 'decideId' | 'onChange'>;

export type AwayDeps = {
  decisions: AwayDecisions;
  /** どちらかの PC で、その会話を前に出して見ているか。既定は live/viewing.ts。 */
  isViewing?: (sessionId: string, now: number) => boolean;
  /** 利用者がこの PC の前にいるか。既定は live/presence.ts。 */
  isPresent?: (now: number) => boolean;
  setting: () => DeferAskSetting;
  now?: () => number;
  /** 状態が変わったときに配る（hub の away.changed）。 */
  broadcast?: (away: AwayDto) => void;
  /** false なら 1 秒ごとの見張りを持たない（試験は evaluate を直接呼ぶ）。既定は true。 */
  timers?: boolean;
  /** この PC で点灯・消灯が変わったときに呼ぶ（at は変わった時刻）。2 台共有の書き込み（live/awayShare.ts）が使う。applyRemote では呼ばない。 */
  onToggle?: (on: boolean, at: number) => void;
  /** 「任せる」で質問を推奨の案で仮に進めた（defer を決めた）ときに呼ぶ。仮に進めた質問の記録（asks/held.ts）が使う。 */
  onHeld?: (h: { id: string; sessionId: string; toolInput: unknown; at: number }) => void;
};

const TICK_MS = 1000;
const QUESTION = 'AskUserQuestion';

export class AwayState {
  private on = false;
  private since: number | null = null;
  private by: 'timeout' | 'manual' | null = null;
  private counting = false;
  private elapsed = 0;
  private lastAt: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastSent = '';
  private changed = 0;
  private silent = false;
  private unsub: (() => void) | null = null;
  private readonly now: () => number;
  private readonly isViewing: (sessionId: string, now: number) => boolean;
  private readonly isPresent: (now: number) => boolean;

  constructor(private readonly d: AwayDeps) {
    this.now = d.now ?? Date.now;
    this.isViewing = d.isViewing ?? ((id, now) => realIsViewing(id, now));
    this.isPresent = d.isPresent ?? ((now) => realIsPresent(now));
    this.lastAt = this.now();
  }

  /** 待ちの開閉と、この PC の画面の見え方の変化を聞いて数え直す。 */
  start(): void {
    if (this.unsub) return;
    const offViewing = onLocalViewingChange(() => this.evaluate());
    const offChange = this.d.decisions.onChange(() => this.evaluate());
    this.unsub = () => { offViewing(); offChange(); };
  }

  stop(): void {
    this.unsub?.();
    this.unsub = null;
    this.stopTimer();
  }

  /** いまの状態。読む前に時計を進める。 */
  current(): AwayDto {
    this.evaluate();
    return this.dto(this.now());
  }

  private dto(now: number): AwayDto {
    const ms = this.d.setting().minutes * 60_000;
    return { on: this.on, since: this.since, by: this.by, deferAt: this.counting && !this.on && ms > 0 ? now + Math.max(0, ms - this.elapsed) : null };
  }

  /** この PC の点灯・消灯が最後に変わった時刻（ほかの PC の変化を当てるかの比べに使う）。 */
  changedAt(): number {
    return this.changed;
  }

  /** ほかの PC の点灯・消灯を当てる。この PC の最後の変化より新しいときだけ。点灯は enabled のときだけで、onToggle は呼ばない（書き戻さない）。 */
  applyRemote(on: boolean, at: number): void {
    if (at <= this.changed) return;
    this.silent = true;
    try {
      if (on) {
        if (this.d.setting().enabled && !this.on) this.turnOn('manual');
      } else if (this.on) {
        this.turnOff();
        this.elapsed = 0;
        this.counting = false;
        this.lastAt = this.now();
      }
    } finally { this.silent = false; }
    this.changed = at;
    this.evaluate();
  }

  /** 手で点け消す。enabled が false のときは点けない。 */
  set(on: boolean): AwayDto {
    if (on) {
      if (this.d.setting().enabled && !this.on) this.turnOn('manual');
    } else this.turnOff();
    this.evaluate();
    return this.dto(this.now());
  }

  /** 「戻ってきた」。点いていれば消し、数えた分も捨てる（次の待ちからまた数える）。 */
  back(): void {
    this.turnOff();
    this.elapsed = 0;
    this.counting = false;
    this.lastAt = this.now();
    this.evaluate();
  }

  private turnOn(by: 'timeout' | 'manual'): void {
    this.on = true;
    this.by = by;
    this.since = this.now();
    this.counting = false;
    this.elapsed = 0;
    this.toggled(true);
  }

  private turnOff(): void {
    const was = this.on;
    this.on = false;
    this.by = null;
    this.since = null;
    if (was) this.toggled(false);
  }

  private toggled(on: boolean): void {
    const at = this.now();
    this.changed = at;
    if (this.silent) return;
    try { this.d.onToggle?.(on, at); } catch (e) { console.error('[away] onToggle failed', e instanceof Error ? e.constructor.name : typeof e); }
  }

  /** 開いている待ちを全部決める。質問は defer、許可は hold。 */
  private decideAll(): void {
    for (const e of this.d.decisions.openAsks()) {
      const ok = this.d.decisions.decideId(e.id, { kind: e.tool === QUESTION ? 'defer' : 'hold' });
      if (ok && e.tool === QUESTION) {
        try { this.d.onHeld?.({ id: e.id, sessionId: e.sessionId, toolInput: e.toolInput, at: this.now() }); } catch (err) { console.error('[away] onHeld failed', err instanceof Error ? err.constructor.name : typeof err); }
      }
    }
  }

  /** 時計を進め、条件が揃えば点け、点いていれば開いている待ちを決める。待ちの開閉、見え方の変化、1 秒ごとに呼ばれる。 */
  evaluate(): void {
    const now = this.now();
    const setting = this.d.setting();
    if (!setting.enabled) {
      this.turnOff();
      this.counting = false;
      this.elapsed = 0;
    } else if (this.on) {
      this.decideAll();
    } else {
      const questions = this.d.decisions.openAsks().filter((e) => e.tool === QUESTION);
      const present = this.isPresent(now);
      const counting = !present && questions.some((e) => !this.isViewing(e.sessionId, now));
      // 前の確かめから今までずっと数えていた間だけ足す（見始めた、見終わったの間は、粗い確かめで過大に数えない）。
      if (this.counting && counting) this.elapsed += now - this.lastAt;
      if (questions.length === 0 || present) this.elapsed = 0;
      this.counting = counting;
      if (this.counting && setting.minutes > 0 && this.elapsed >= setting.minutes * 60_000) {
        this.turnOn('timeout');
        this.decideAll();
      }
    }
    this.lastAt = now;
    this.syncTimer();
    this.emit(now);
  }

  private syncTimer(): void {
    const need = this.d.timers !== false && !this.on && this.d.setting().enabled && this.d.decisions.openAsks().some((e) => e.tool === QUESTION);
    if (need && !this.timer) {
      this.timer = setInterval(() => this.evaluate(), TICK_MS);
      this.timer.unref?.();
    } else if (!need) this.stopTimer();
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** on、点けた理由、数えているか、が変わったときだけ配る（deferAt は 1 秒ごとに動くので比べない）。 */
  private emit(now: number): void {
    const dto = this.dto(now);
    const key = `${dto.on}|${dto.by}|${dto.since}|${this.counting}`;
    if (key === this.lastSent) return;
    this.lastSent = key;
    this.d.broadcast?.(dto);
  }
}

