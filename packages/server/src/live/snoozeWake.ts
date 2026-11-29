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
 */
export type SnoozeWakeDeps = {
  db: Db;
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

  constructor(private readonly deps: SnoozeWakeDeps) {}

  /** 登録が変わったときに呼ぶ。 */
  check(): void {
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
    // run が居なくなった会話は、戻さずに忘れる。
    for (const id of [...this.seen.keys()]) if (!present.has(id)) this.seen.delete(id);
  }

  private sessionIdOf(l: LiveSessionDto): string | null {
    const r = this.deps.db.prepare('select id from sessions where provider = ? and provider_session_id = ?').get(l.agent ?? 'claude-code', l.sessionId) as { id: string } | undefined;
    return r?.id ?? null;
  }
}
