import { returnDue } from '@agent-hangar/shared';
import type { NoticeEvent } from '../events/publisher.ts';
import type { Db } from '../db/open.ts';
import type { GetLanguage } from '../i18n/language.ts';
import { errorText, translatorOf } from '../i18n/message.ts';
import { getSessionState } from './states.ts';
import { wakePaused } from './wakePaused.ts';

/**
 * Paused のリマインダーの時刻が来たとき、会話を自動で再開する見回り（2026-12-01、docs/design.md「Paused の自動再開」）。
 * on_reminder が resume の Paused だけが対象で、notify は今までどおり行を出すだけである。
 * 再開は「今すぐ試す」（/sessions/:id/try-now）と同じ wakePaused と、同じ文で行う。
 *
 * 2 台の PC が同じ session_states を同期で持つので、どちらの見回りも同じ会話を見つける。二重に動かさないため、動かす PC を 1 台に決める。
 * 動かすのは、その会話の最後の run の PC（無ければ会話の持ち主の home_device）が、この PC のときだけである（isMine）。
 * 手元の画面から try-now を押したときは、別の PC へ頼んで失敗したら手元で再開する（peer/screenWake.ts）が、ここでは頼まない。
 * 持ち主の PC の見回りが、同期で受け取った同じ行を見て自分で動かすからである。持ち主の PC が止まっていたら、戻って同期し直したときに動く（期限は付けない）。
 *
 * busy（動いていて渡せない）は印を付けず、次の見回りでやり直す。
 * 失敗（渡すのが投げた）は Paused のまま残し、同じ戻る時点（set_at と日付と時刻）では繰り返さない。
 * 失敗の印はメモリに置く。DB に書くと同期の行を増やし、2 台へ配ってしまうためである。
 * hangar を起動し直せば 1 度だけ試し直す。利用者が Paused を付け直したか、時刻を変えたときは key が変わるので、すぐ試す。
 * 失敗した Paused は今までどおり「今日のリマインダー」の行に出るので、利用者は手で再開できる。
 */

/** 見回りの間隔。 */
export const REMINDER_WAKE_TICK_MS = 30_000;

export type ReminderWakeDeps = {
  db: Db;
  deviceId: string;
  language: GetLanguage;
  now?: () => number;
  /** 会話へ文を渡す。止まっている会話は、渡す前に再起動する。動いていて渡せなければ 'busy'。「今すぐ試す」と同じ口である。 */
  deliver(sessionId: string, text: string): Promise<{ sessionId: string } | 'busy'>;
  /** 画面へ配る。 */
  broadcast(ev: NoticeEvent): void;
};

type Row = { session_id: string };

export class ReminderWake {
  private running = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** 失敗した会話の、失敗した戻る時点の key。同じ key の間は試さない。 */
  private failed = new Map<string, string>();

  constructor(private readonly deps: ReminderWakeDeps) {}

  /** 起動直後に 1 回、その後は REMINDER_WAKE_TICK_MS ごとに見回る。 */
  start(): void {
    if (this.timer) return;
    const run = (): void => { void this.tick().catch((e: unknown) => { console.error('[reminder-wake]', e instanceof Error ? e.message : e); }); };
    this.timer = setInterval(run, REMINDER_WAKE_TICK_MS);
    this.timer.unref?.();
    run();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * 動かす PC がこの PC か。最後の run の PC、無ければ会話の持ち主の PC。どちらも分からなければ動かさない。
   * 別の PC で「今すぐ試す」を押した直後は、run の PC が同期で変わるまでの短い間、2 台が同じ会話を動かすことがある。この時間帯の二重は許容する（2026-12-01）。
   */
  private isMine(sessionId: string): boolean {
    const run = this.deps.db.prepare('select device_id from runs where session_id = ? and deleted_at is null order by started_at desc, id desc limit 1').get(sessionId) as { device_id: string } | undefined;
    if (run) return run.device_id === this.deps.deviceId;
    const s = this.deps.db.prepare('select home_device from sessions where id = ? and deleted_at is null').get(sessionId) as { home_device: string | null } | undefined;
    return s?.home_device === this.deps.deviceId;
  }

  /** 1 巡。前の巡が終わっていなければ何もしない。 */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const { db, deviceId } = this.deps;
      const now = (this.deps.now ?? Date.now)();
      const rows = db.prepare(`
        select st.session_id from session_states st
        join sessions s on s.id = st.session_id and s.deleted_at is null
        where st.deleted_at is null and st.trashed_at is null and st.status = 'paused' and st.on_reminder = 'resume'
          and st.return_on is not null and st.return_time is not null
        order by st.return_on, st.return_time, st.session_id
      `).all() as Row[];
      const tr = translatorOf(this.deps.language);
      for (const { session_id: id } of rows) {
        const state = getSessionState(db, id);
        if (state?.status !== 'paused' || state.onReminder !== 'resume' || state.returnOn === null || state.returnTime === null) continue;
        if (!returnDue(state.returnOn, state.returnTime, now) || !this.isMine(id)) continue;
        const key = `${state.setAt ?? 0}|${state.returnOn}|${state.returnTime}`;
        if (this.failed.get(id) === key) continue;
        try {
          const got = await wakePaused({ db, deviceId, deliver: this.deps.deliver }, id, (s) => (s.note ? tr('home.tryNow.prompt', { note: s.note }) : tr('home.tryNow.promptNoReason')));
          if (got === 'woken') {
            this.failed.delete(id);
            this.deps.broadcast({ type: 'reminder.resumed', sessionId: id, ok: true });
          }
          // busy は次の見回りでやり直す。not_paused は、渡す前に状態が変わったので何もしない。
        } catch (e) {
          this.failed.set(id, key);
          this.deps.broadcast({ type: 'reminder.resumed', sessionId: id, ok: false, error: errorText(this.deps.language(), e) });
        }
      }
      for (const id of [...this.failed.keys()]) if (!rows.some((r) => r.session_id === id)) this.failed.delete(id);
    } finally {
      this.running = false;
    }
  }
}
