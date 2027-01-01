import type { Db } from '../db/open.ts';
import { peerRunAlive } from '../runs/queries.ts';

/**
 * 止まったセッションを自動で Done にする（2026-10-11 の利用者の決定）。
 * Active を「続きがあるもの」に保つためで、誰も片付けないセッションが Active に溜まるのを止める。
 *
 * 対象は、この端末で動いたもので、状態が無く、止まっているもののうち、次のどちらかに当たるもの。
 * - 使い捨て（disposable）：hangar の run が一度も無く、3 ターン以下。claude -p や試験、外のターミナルの短い問い。
 * - 要約が完了（summary）：会話の中か事後の要約の進捗が「完了」か「中止」。土台の要約は止まっていれば「完了」と書くので数えない。
 * - 長く動いていない（idle）：最後に動いてから設定の日数（autoDoneIdleDays）たったもの。ターン数や要約に関係しない（2026-10-15 の利用者の決定）。
 *   外で起動した長い会話は要約が回らないと上の 2 つに当たらず、hangar を入れる前の履歴も Active のまま残るためである。
 * - 止めた（stopped）：最後の run が killed（hangar・統括・MCP の停止）か exited（ターミナルでの終了）で終わったもの。ターン数や要約に関係しない（2026-11-30 の利用者の決定）。
 *   戻るつもりなら Paused を付けるので、付けずに止めた会話は戻らないとみなす。直近 30 日の実測で、止めてから 3 日以内に戻ったのは killed で 8%、exited で 4% だった。
 *   要約を切っている PC では、hangar で起動した会話が要約の条件に当たらず、日数がたつまで Active に残っていたためである。
 *   アカウントの切り替えで止めた run（held）は除く。止めてすぐ再開するもので、利用者が止めたものではないためである。
 * 除くのは、Paused の提案があるもの（利用者に聞いている最中）、却下したもの、「Active に戻す」の後に動きが無いもの。
 * 最後の run が lost（PC の再起動や異常で切れた）か taken_over（ほかの PC へ移った）の会話は、使い捨てと要約では Done にしない（2026-11-30 の利用者の決定）。
 * 止まり方が中断なので、要約が完了でも続きがあるかもしれないためである。長く動いていないものは、中断でも日数で Done にする。中断の会話が Active に残り続けないためである。
 * 最後の run が終わっていないまま、その run の PC が古くなった（スリープ、通信の途絶）会話も、中断と同じに扱う（2027-01-01）。
 * 止まったのではなく、様子が分からないだけである。要約は再開する前に書いたものかもしれず、PC が戻れば会話は続く。
 *
 * 同じ見回りで、止まった会話の提案を 1 回だけ精算する（settleCandidates、2026-11-30 の利用者の決定）。
 * 他の端末のセッションはその端末に任せる。どの端末の run も生きていないことも見る。他の端末の run は、その端末が古ければ生きているとみなさない（aliveRunForSession と同じ、#553）。ただし、上のとおり日数でだけ Done にする。
 * 書いた後に resume して発言すれば、今までどおり状態は外れる（states.ts の stateClears）。
 */

/** 使い捨てとみなすターン数の上限。 */
export const DISPOSABLE_MAX_TURNS = 3;
/** 続けて対象だったものだけを Done にする間。再起動や「hangar に移動」で一瞬止まって見えるものを検出しない。 */
export const AUTO_DONE_SETTLE_MS = 60_000;
/** 見回りの間隔。 */
export const AUTO_DONE_POLL_MS = 15_000;

export type AutoDoneReason = 'disposable' | 'summary' | 'stopped' | 'idle' | 'settle';

const DAY_MS = 24 * 60 * 60 * 1000;
export type AutoDoneCandidate = { id: string; reason: AutoDoneReason };

type Row = { id: string; p: string; last: number | null; had_run: number; alive_run: number; turns: number; sum_source: string | null; sum_state: string | null; last_end: string | null; last_run: string | null };

/** 最後の run（どの PC のものも含む）の終わり方。動いている間と run が無いときは null。 */
const LAST_END_SQL = `(select r.end_reason from runs r where r.session_id = s.id and r.deleted_at is null order by r.started_at desc, r.id desc limit 1)`;
/** 最後の run の id。アカウントの切り替えで止めた run（held）かどうかを見る。 */
const LAST_RUN_SQL = `(select r.id from runs r where r.session_id = s.id and r.deleted_at is null order by r.started_at desc, r.id desc limit 1)`;
/** 中断の終わり方。この終わり方の会話は、使い捨てと要約では Done にせず、精算もしない。 */
const INTERRUPTED: ReadonlySet<string> = new Set(['lost', 'taken_over']);
/** 利用者（か統括・MCP）が止めた終わり方。この終わり方の会話は、Paused の提案が無ければ Done にする。 */
const STOPPED: ReadonlySet<string> = new Set(['killed', 'exited']);

/**
 * 状態の無い、この端末のセッションを、止まっているかどうかの材料と一緒に引く。
 * 左結合の列は行が無いと null なので、比べる式は ifnull で包む（null との比較は偽にも真にもならず、行ごと落ちる）。
 */
function activeRows(db: Db, deviceId: string): Row[] {
  return db.prepare(`
    select s.id, s.provider_session_id p, s.last_activity_at last,
      exists(select 1 from runs r where r.session_id = s.id and r.deleted_at is null) had_run,
      exists(select 1 from runs r where r.session_id = s.id and r.deleted_at is null and r.ended_at is null and r.device_id = ?) alive_run,
      ifnull(ss.turns, 0) turns, sm.source sum_source, sm.state sum_state, ${LAST_END_SQL} last_end, ${LAST_RUN_SQL} last_run
    from sessions s
    left join session_states st on st.session_id = s.id and st.deleted_at is null
    left join session_stats ss on ss.session_id = s.id
    left join session_summaries sm on sm.session_id = s.id and sm.deleted_at is null
    where s.deleted_at is null and s.home_device = ?
      and st.status is null and st.rejected_at is null
      and not (ifnull(st.candidate_status, '') = 'paused' and st.candidate_at is not null)
      and not (st.set_at is not null and st.set_at >= ifnull(s.last_activity_at, 0))
  `).all(deviceId, deviceId) as Row[];
}

const stopped = (db: Db, deviceId: string, now: number, r: Row, liveProviderIds: ReadonlySet<string>): boolean =>
  r.alive_run === 0 && !liveProviderIds.has(r.p) && !peerRunAlive(db, r.id, deviceId, now);
const realSummary = (r: Row): boolean => r.sum_source === 'in_session' || r.sum_source === 'post_hoc';

/**
 * いま自動で Done にしてよいセッション。要約を待っているもの（pending）は、要約が書かれてから見る。
 * idleDays は長く動いていないとみなす日数で、0 なら長さでは Done にしない。最後に動いた時刻が分からないものは長さでは数えない。
 * held はアカウントの切り替えで止めた run の id で、最後の run がそれに当たる会話は、どの理由でも Done にしない。
 * 切り替えの再開に失敗しても、利用者は続けるつもりだったためである。その後に別の run が始まれば、最後の run が変わるので外れる。
 */
export function autoDoneCandidates(db: Db, deviceId: string, o: { liveProviderIds: ReadonlySet<string>; pending: ReadonlySet<string>; now: number; idleDays: number; held?: ReadonlySet<string> }): AutoDoneCandidate[] {
  const out: AutoDoneCandidate[] = [];
  for (const r of activeRows(db, deviceId)) {
    if ((r.last_run !== null && o.held?.has(r.last_run)) || !stopped(db, deviceId, o.now, r, o.liveProviderIds) || o.pending.has(r.id)) continue;
    // 最後の run が終わっていないのにここへ来るのは、その run の PC が古いときだけである（stopped が、この PC の run と新しい PC の run を除いている）。
    const unknown = r.last_run !== null && r.last_end === null;
    const interrupted = unknown || (r.last_end !== null && INTERRUPTED.has(r.last_end));
    if (interrupted) {
      if (o.idleDays > 0 && r.last !== null && o.now - r.last >= o.idleDays * DAY_MS) out.push({ id: r.id, reason: 'idle' });
      continue;
    }
    if (r.had_run === 0 && r.turns <= DISPOSABLE_MAX_TURNS) out.push({ id: r.id, reason: 'disposable' });
    else if (realSummary(r) && (r.sum_state === 'done' || r.sum_state === 'abandoned')) out.push({ id: r.id, reason: 'summary' });
    else if (r.last_end !== null && STOPPED.has(r.last_end)) out.push({ id: r.id, reason: 'stopped' });
    else if (o.idleDays > 0 && r.last !== null && o.now - r.last >= o.idleDays * DAY_MS) out.push({ id: r.id, reason: 'idle' });
  }
  return out;
}

/**
 * いま精算してよい提案のある会話（2026-11-30 の利用者の決定）。精算そのものは states.ts の settleCandidate が行う。
 * 対象は、この PC が持つ会話で、ステータスが無く、提案があり、最後の run が exited か killed で終わって止まっているもの。
 * 止まっているかは自動の Done と同じに見る（この PC の生きた run、登録、ほかの PC の生きた run）。
 * lost と taken_over は中断なので精算しない。parked はステータスを付けて止めたもので、提案は残っていない。
 * 提案のあとに利用者の発言（主線の user のイベント）があるものも精算しない。発言は人のいない起動の提案を消さない（states.ts の clearOnNewPrompt）ので、ここで見る。
 * run の無い会話（外部ターミナルで起動したもの）は、止まり方が分からないので精算しない。
 */
export function settleCandidates(db: Db, deviceId: string, o: { liveProviderIds: ReadonlySet<string>; now: number }): AutoDoneCandidate[] {
  const rows = db.prepare(`
    select s.id, s.provider_session_id p from sessions s
    join session_states st on st.session_id = s.id and st.deleted_at is null
    where s.deleted_at is null and s.home_device = ?
      and st.status is null and st.candidate_at is not null and st.candidate_status is not null and st.candidate_source is not null
      and ${LAST_END_SQL} in ('exited', 'killed')
      and not exists(select 1 from runs r where r.session_id = s.id and r.deleted_at is null and r.ended_at is null and r.device_id = ?)
      and not exists(select 1 from event_index e where e.session_id = s.id and e.parent_agent is null and e.kind = 'user' and e.ts > st.candidate_at)
  `).all(deviceId, deviceId) as { id: string; p: string }[];
  return rows
    .filter((r) => !o.liveProviderIds.has(r.p) && !peerRunAlive(db, r.id, deviceId, o.now))
    .map((r) => ({ id: r.id, reason: 'settle' as const }));
}

/**
 * 事後要約を回すべきセッション。hangar の外で起動した 4 ターン以上のもので、要約が土台のまま止まったもの。
 * hangar の run は終わったときに要約が回るが、外のものは画面で開くまで回らず、「要約が完了」に当たらないまま残るためである。
 * since より後に最後に動いたものに限る。入れたばかりの利用者の過去の全履歴に要約を回して、使用量を食わないようにする。
 */
export function summaryCandidates(db: Db, deviceId: string, o: { liveProviderIds: ReadonlySet<string>; since: number }): string[] {
  const recent = new Set((db.prepare('select id from sessions where home_device = ? and ifnull(last_activity_at, 0) >= ?').all(deviceId, o.since) as { id: string }[]).map((r) => r.id));
  return activeRows(db, deviceId)
    .filter((r) => recent.has(r.id) && stopped(db, deviceId, Date.now(), r, o.liveProviderIds) && r.had_run === 0 && r.turns > DISPOSABLE_MAX_TURNS && !realSummary(r))
    .map((r) => r.id);
}

export type AutoDoneWatchDeps = {
  /** いま対象のセッション（autoDoneCandidates）。 */
  candidates: () => AutoDoneCandidate[];
  /** Done にする。書いたら true（states.ts の markAutoDone）。 */
  mark: (sessionId: string) => boolean;
  /** 事後要約を回すべきセッション（summaryCandidates）。精算の見回りでは省く。 */
  toSummarize?: () => string[];
  /** 要約の待ち行列へ入れる。 */
  enqueue?: (sessionId: string) => void;
  now?: () => number;
  settleMs?: number;
  log?: (message: string) => void;
  /**
   * 設定のスイッチ（settings の autoDone）。偽の間は候補も引かず、Done にせず、事後要約も入れない。
   * 事後要約はここでは Done にする材料として回しているので、切っている間に使用量を食わないよう一緒に止める。
   * 省けば常に入り。
   */
  enabled?: () => boolean;
};

/**
 * 止まったセッションを Done にする監視。ParkWatch と同じく、続けて対象だったものだけを扱う。
 * 精算（settleCandidates と settleCandidate）も、同じ落ち着きの間で、この監視をもう 1 つ作って回す（boot/summary.ts）。
 * 事後要約の待ち行列へは、同じセッションを 1 回だけ入れる。要約器が使えないときに、見回りのたびに入れ直さないためである。
 */
export class AutoDoneWatch {
  /** 対象として最初に見た時刻。対象から外れたら消す。 */
  private seen = new Map<string, number>();
  private enqueued = new Set<string>();

  constructor(private readonly deps: AutoDoneWatchDeps) {}

  /** 1 回見回る。Done にしたセッションの id を返す。 */
  tick(): string[] {
    // 切っている間は数えを捨てる。入れ直したときに、切る前から対象だったものをすぐ Done にしない。
    if (this.deps.enabled && !this.deps.enabled()) { this.seen.clear(); return []; }
    const now = this.deps.now?.() ?? Date.now();
    const settle = this.deps.settleMs ?? AUTO_DONE_SETTLE_MS;
    for (const id of this.deps.toSummarize?.() ?? []) {
      if (this.enqueued.has(id)) continue;
      this.enqueued.add(id);
      this.deps.enqueue?.(id);
    }
    const ids = new Set(this.deps.candidates().map((c) => c.id));
    for (const id of this.seen.keys()) if (!ids.has(id)) this.seen.delete(id);
    const marked: string[] = [];
    for (const id of ids) {
      const since = this.seen.get(id);
      if (since === undefined) { this.seen.set(id, now); continue; }
      if (now - since < settle) continue;
      this.seen.delete(id);
      try {
        if (this.deps.mark(id)) marked.push(id);
      } catch (e) {
        (this.deps.log ?? console.error)(`[auto-done] Done にできませんでした: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return marked;
  }
}
