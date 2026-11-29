import { turnPhaseOf, type LiveSessionDto, type TurnPhase } from '@agent-hangar/shared';
import type { Db } from '../db/open.ts';

/**
 * 完了までスヌーズの戻る判定（2026-11-30）。
 *
 * スヌーズ中の会話は、ターンの段階（shared の turnPhaseOf）が本体の作業中（running）か裏だけ（aside）から、入力待ち（waiting）か休み（idle）へ移ったときに戻る。
 * 質問と許可待ちは waiting なので、その時点で戻る。裏の作業が残ったまま終えたターンは aside なので戻らない。
 * Codex と opencode は aside にならないので、次のターンの終わりで戻る。休みの会話をスヌーズしたときは、次に動いて終わったときに戻る。
 *
 * 戻るとき、スヌーズの印を先に消し（同期の事実として 2 台に伝わる）、未読を 1 つ積む。
 * 印を消すのが先なのは、積む道が live/unread.ts の入口の守り（addUnread と noteUnread）で止まらないようにするためである。
 * そのため boot/runs.ts は、これを UnreadHold と NotifyFallback より前に呼ぶ。
 *
 * 未読を積む道は、直前の段階で分ける（普段の +1 と二重にしない）。
 * - running から移ったとき：ターンの終わりの普段の +1（live/notifyFallback.ts、保留した notify_user）が、印の消えた後に積む。ここでは積まない。
 *   許可待ちへ移ったときも、普段は未読を積まないので、積まない（入力待ちの OS の通知は sessions/stopNotices.ts が出す）。
 * - aside から移ったとき：普段の +1 は作業中を抜けた時点（aside へ移ったとき）に済んでいて、印に止められて 0 だった。ここで 1 つ積む（give）。
 * 判定するのは、ローカルに run がある会話（登録に居る会話）だけである。ほかの PC の会話は、その PC が判定して、消した印が同期で届く。
 *
 * スヌーズ中に run が居なくなった会話（停止、異常終了）は、戻さずに印だけを消す（未読は付けない）。休みや入力待ちで終わった会話に印が残り続けないようにするためである。
 * 居なくなったと見るのは、この PC の登録で見ていた会話だけである。
 * サーバが落ちている間に終わった会話のために、最初の check（最初の登録の読み込みの後）で 1 回だけ、掃除（sweepStale）を行う。
 * 掃除の対象は、この PC が最後に動かした会話（runs の最後の 1 件がこの PC のもの）で、いま登録に居ない、スヌーズ中のものである。ほかの PC の会話は消さない。
 */
export type SnoozeWakeDeps = {
  db: Db;
  /** この PC の ID。掃除で、最後に動かした PC がこの PC かを見る。 */
  deviceId: string;
  /** いまの実行中の一覧（agent/liveHub.ts の LiveHub.current）。 */
  live: () => LiveSessionDto[];
  /** スヌーズの印を消す。同期の事実として書く（sessions/states.ts の setSessionSnoozed）。 */
  unsnooze: (sessionId: string) => void;
  /** スヌーズ中かどうか。 */
  isSnoozed: (sessionId: string) => boolean;
  /** 未読を 1 つ積み、決まりどおり OS とスマホへ流す。question は入力待ちへ移ったこと（NotifyFallback.giveNow）。 */
  give: (sessionId: string, question: boolean) => void;
};

type Seen = { working: boolean; phase: TurnPhase };

export class SnoozeWake {
  private readonly seen = new Map<string, Seen>();

  private swept = false;

  constructor(private readonly deps: SnoozeWakeDeps) {}

  /** 登録が変わったときに呼ぶ。最初の 1 回では、起動直後の掃除も行う。 */
  check(): void {
    this.sweepStale();
    const present = new Set<string>();
    for (const l of this.deps.live()) {
      const id = this.sessionIdOf(l);
      if (!id) continue;
      present.add(id);
      const phase = turnPhaseOf(l);
      const st = this.seen.get(id) ?? { working: false, phase: 'none' as TurnPhase };
      this.seen.set(id, st);
      const prev = st.phase;
      st.phase = phase;
      if (phase === 'running' || phase === 'aside') { st.working = true; continue; }
      if (phase !== 'idle' && phase !== 'waiting') { st.working = false; continue; }
      if (!st.working) continue;
      st.working = false;
      if (!this.deps.isSnoozed(id)) continue;
      this.deps.unsnooze(id);
      if (prev === 'aside') this.deps.give(id, phase === 'waiting');
    }
    // run が居なくなった会話は、スヌーズ中なら印だけを消す（戻さないので未読は付けない）。
    for (const id of [...this.seen.keys()]) {
      if (present.has(id)) continue;
      this.seen.delete(id);
      if (this.deps.isSnoozed(id)) this.deps.unsnooze(id);
    }
  }

  /**
   * 起動直後の掃除。1 回だけ行い、2 回目からは何もしない。
   * 登録の一覧がまだ埋まっていない間に呼ぶと、動いている会話の印を誤って消す。そのため check の最初の呼び出し（最初の読み込みの後）からだけ呼ぶ。
   */
  sweepStale(): void {
    if (this.swept) return;
    this.swept = true;
    const rows = this.deps.db.prepare(`
      select s.id, s.provider, s.provider_session_id psid
      from session_states st join sessions s on s.id = st.session_id
      where st.snoozed_at is not null and st.deleted_at is null
        and (select r.device_id from runs r where r.session_id = s.id and r.deleted_at is null order by r.started_at desc, r.id desc limit 1) = ?`)
      .all(this.deps.deviceId) as { id: string; provider: string; psid: string }[];
    if (rows.length === 0) return;
    const alive = new Set(this.deps.live().map((l) => `${l.agent ?? 'claude-code'}:${l.sessionId}`));
    for (const r of rows) if (!alive.has(`${r.provider}:${r.psid}`)) this.deps.unsnooze(r.id);
  }

  private sessionIdOf(l: LiveSessionDto): string | null {
    const r = this.deps.db.prepare('select id from sessions where provider = ? and provider_session_id = ?').get(l.agent ?? 'claude-code', l.sessionId) as { id: string } | undefined;
    return r?.id ?? null;
  }
}
