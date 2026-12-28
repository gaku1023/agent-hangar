import { isBranchTitle, isParked, limitReset, PRIMARY_ACCOUNT_ID, utteranceHead } from '@agent-hangar/shared';
import type { CandidateSource, DeviceDto, InterruptCause, LimitKind, LiveAsideDto, LiveSessionDto, LiveStatus, StopReason, SessionLimitDto, SessionOverlapDto, ProjectDto, SessionDto, SessionLockDto, SessionStatsDto, SessionStatus, SessionSummaryDto, StateSetBy } from '@agent-hangar/shared';
import { isStrictlyUnder } from '../platform/paths.ts';
import { parseStartTime as parseProcStart } from '../platform/proc.ts';
import { sameFolderPairs } from '../projects/registry.ts';
import { scratchPlacesOf } from '../projects/scratch.ts';
import { toStateDto } from '../sessions/states.ts';
import { peerSeenAt, peerStale, readPeers, type PeerBook } from '../sync/peers.ts';
import { unreadOf } from '../live/unread.ts';
import type { Db } from './open.ts';
import { wokeSince } from '../sessions/wake.ts';

/** sessions に要約と統計と本文の有無を左結合した 1 行。 */
type SessionRow = {
  id: string;
  provider: 'claude-code';
  provider_session_id: string;
  project_id: string | null;
  cwd: string;
  first_prompt: string | null;
  ai_title: string | null;
  // 索引が本文から取得した題名（Claude Code の側で付けた名前）。
  custom_title: string | null;
  started_at: number | null;
  last_activity_at: number | null;
  /** 画面に出す最後の動き。共有の last_activity_at と、この PC の統計の last_ts（間引かない値）の新しい方。 */
  activity_at: number | null;
  // session_notes の左結合。hangar で付けた名前と、メモ。行が無ければどちらも null。
  sn_name: string | null;
  has_transcript: number;
  has_local: number;
  project_is_scratch: number | null;
  scratch_root: string | null;
  sum_title: string | null;
  sum_one: string | null;
  sum_body: string | null;
  sum_state: SessionSummaryDto['state'] | null;
  sum_next: string | null;
  sum_source: SessionSummaryDto['source'] | null;
  sum_source_id: string | null;
  sum_model: string | null;
  sum_turns: number | null;
  sum_updated: number | null;
  st_turns: number | null;
  /** 最後の入力・返答の時刻（session_stats.last_turn_ts）。 */
  st_last_turn: number | null;
  st_model: string | null;
  st_effort: string | null;
  st_files: number | null;
  st_pr: string | null;
  st_in: number | null;
  st_out: number | null;
  ls_model: string | null;
  ls_effort: string | null;
  ls_used: number | null;
  ls_size: number | null;
  ls_cost: number | null;
  /** 記録から出した文脈の量とそのモデル（session_stats.context_tokens、context_model）。 */
  st_ctx: number | null;
  st_ctx_model: string | null;
  a_tool: string | null;
  a_summary: string | null;
  a_question: string | null;
  // session_limits の左結合。使用制限で止まっていなければ null。
  lim_kind: LimitKind | null;
  lim_resets_at: number | null;
  lim_auto: number | null;
  lim_auto_sent_at: number | null;
  lim_auto_failed_at: number | null;
  local_mtime: number | null;
  // session_states の左結合。ss_id が null なら行が無い（Active）。
  ss_id: string | null;
  ss_status: SessionStatus | null;
  ss_note: string | null;
  ss_return_on: string | null;
  ss_return_time: string | null;
  ss_set_by: StateSetBy | null;
  ss_set_at: number | null;
  ss_c_status: 'paused' | 'done' | null;
  ss_c_note: string | null;
  ss_c_return_on: string | null;
  ss_c_return_time: string | null;
  ss_c_source: CandidateSource | null;
  ss_c_at: number | null;
  ss_c_wake_on: string | null;
  ss_on_reminder: string | null;
  ss_c_on_reminder: string | null;
  // 最後に起動した run の終わり方と終わった時刻。run が無いか、まだ動いていれば null。
  last_end_reason: string | null;
  last_ended_at: number | null;
  // 最後に起動した run の PC。run が無ければ null。
  last_device: string | null;
  // 最後の run をこの PC が中断として記録していれば、その原因（interrupted_runs の cause）。
  last_interrupt_cause: InterruptCause | null;
  // 同じファイルの編集のコピー（session_overlaps の payload）。無ければ null。
  overlap_payload: string | null;
  ss_pinned_at: number | null;
  ss_muted_at: number | null;
  ss_snoozed_at: number | null;
  ss_hidden_at: number | null;
  unread_count: number | null;
  unread_text: string | null;
  unread_at: number | null;
  /** 未読を数えた PC（版 67）。この PC でなければ、ほかの PC の会話の未読である。 */
  unread_device: string | null;
  /** MCP の create_session で起動した会話の起動元（session_spawns）。無ければ null。 */
  spawned_by: string | null;
  sp_parent_dev: string | null; sp_child_dev: string | null; sp_relay: string | null; sp_parent_name: string | null; sp_child_name: string | null;
  /** この PC がスマホの依頼で起動した会話なら、その依頼の権限モード（既定は空）。それ以外は null。 */
  ml_mode: string | null;
  /** 非対話の会話（isHeadlessSql）なら 1。 */
  headless: number;
};

/**
 * 非対話の会話（claude -p などのバッチ）かを言う SQL の条件。alias は sessions の別名である。
 * 索引が本文の entrypoint から付けた印（session_stats.headless、indexer/headless.ts）が 1 で、hangar の run が 1 つも付いていない会話を指す。
 * hangar で起動したか再開した会話は、本文が sdk の入口でも隠さない。
 * 一覧・未読・サイドバー・「最近」（listSessions の既定）はこれを外す。件数の集計も `not ${isHeadlessSql('s')}` を足せば同じ数え方になる。
 */
export function isHeadlessSql(alias: string): string {
  return `(exists(select 1 from session_stats hst where hst.session_id = ${alias}.id and hst.headless = 1) and not exists(select 1 from runs hr where hr.session_id = ${alias}.id))`;
}

const SESSION_SELECT = `
select s.*, (exists(select 1 from transcript_files t where t.session_id = s.id and t.agent_id is null)
    or exists(select 1 from agent_events ae where ae.session_id = s.id and ae.agent_key = '')) has_transcript,
  case when st.last_ts is not null and (s.last_activity_at is null or st.last_ts > s.last_activity_at) then st.last_ts else s.last_activity_at end activity_at,
  (exists(select 1 from transcript_files t where t.session_id = s.id and t.agent_id is null and t.device_id is null)
    or (exists(select 1 from agent_events ae where ae.session_id = s.id and ae.agent_key = '')
      and exists(select 1 from event_index ei where ei.session_id = s.id and ifnull(ei.parent_agent, '') = '' and ei.seq = 0 and (ei.path_id = (select p.id from event_paths p where p.path = s.provider || ':' || s.provider_session_id) or ei.file_path_ref = s.provider || ':' || s.provider_session_id)))) has_local,
  (select max(t.mtime) from transcript_files t where t.session_id = s.id and t.agent_id is null and t.device_id is null) local_mtime,
  p.is_scratch project_is_scratch,
  (select r.path from project_roots r join projects sp on sp.id = r.project_id where r.device_id = s.home_device and sp.is_scratch = 1 and sp.deleted_at is null and r.deleted_at is null order by r.updated_at desc limit 1) scratch_root,
  m.title sum_title, m.one_liner sum_one, m.body sum_body, m.state sum_state, m.next_steps sum_next, m.source sum_source, m.source_id sum_source_id, m.source_model sum_model, m.based_on_turns sum_turns, m.updated_at sum_updated,
  st.turns st_turns, st.last_turn_ts st_last_turn, st.model st_model, st.effort st_effort, st.files_changed st_files, st.pr_url st_pr, st.input_tokens st_in, st.output_tokens st_out, st.context_tokens st_ctx, st.context_model st_ctx_model,
  ls.model ls_model, ls.effort ls_effort, ls.context_used ls_used, ls.context_size ls_size, ls.cost_usd ls_cost, a.tool a_tool, a.summary a_summary, a.question a_question,
  lim.kind lim_kind, lim.resets_at lim_resets_at, lim.auto lim_auto, lim.auto_sent_at lim_auto_sent_at, lim.auto_failed_at lim_auto_failed_at,
  sn.name sn_name,
  ss.session_id ss_id, ss.status ss_status, ss.note ss_note, ss.return_on ss_return_on, ss.return_time ss_return_time, ss.set_by ss_set_by, ss.set_at ss_set_at,
  ss.candidate_status ss_c_status, ss.candidate_note ss_c_note, ss.candidate_return_on ss_c_return_on, ss.candidate_return_time ss_c_return_time, ss.candidate_source ss_c_source, ss.candidate_at ss_c_at, ss.candidate_wake_on ss_c_wake_on, ss.on_reminder ss_on_reminder, ss.candidate_on_reminder ss_c_on_reminder,
  (select r.end_reason from runs r where r.session_id = s.id and r.deleted_at is null order by r.started_at desc limit 1) last_end_reason,
  (select r.ended_at from runs r where r.session_id = s.id and r.deleted_at is null order by r.started_at desc limit 1) last_ended_at,
  (select r.device_id from runs r where r.session_id = s.id and r.deleted_at is null order by r.started_at desc, r.id desc limit 1) last_device,
  (select i.cause from interrupted_runs i where i.run_id = (select r.id from runs r where r.session_id = s.id and r.deleted_at is null order by r.started_at desc limit 1)) last_interrupt_cause,
  ov.payload overlap_payload,
  ss.pinned_at ss_pinned_at, ss.muted_at ss_muted_at, ss.snoozed_at ss_snoozed_at, ss.hidden_at ss_hidden_at,ss.unread_count unread_count, ss.unread_text unread_text, ss.unread_at unread_at, ss.unread_device unread_device,
  sp.parent_id spawned_by, sp.parent_device_id sp_parent_dev, sp.child_device_id sp_child_dev, sp.relay sp_relay,
  (select d.name from devices d where d.id = sp.parent_device_id) sp_parent_name, (select d.name from devices d where d.id = sp.child_device_id) sp_child_name,
  (select ifnull(ml.permission_mode, '') from mobile_launches ml where ml.session_id = s.id order by ml.handled_at limit 1) ml_mode,
  ${isHeadlessSql('s')} headless
from sessions s
left join projects p on p.id = s.project_id
left join session_summaries m on m.session_id = s.id and m.deleted_at is null
left join session_stats st on st.session_id = s.id
left join session_live_stats ls on ls.provider_session_id = s.provider_session_id
left join session_activity a on a.session_id = s.id
left join session_limits lim on lim.session_id = s.id
left join session_states ss on ss.session_id = s.id and ss.deleted_at is null
left join session_notes sn on sn.session_id = s.id and sn.deleted_at is null
left join session_overlaps ov on ov.session_id = s.id
left join session_spawns sp on sp.session_id = s.id and sp.deleted_at is null
where s.deleted_at is null`;

/**
 * 表示名を決める。
 * 実行中の Claude Code が持つ利用者の名前、本文から取得した題名（custom_title）、hangar で付けた名前（name）、ai_title、最初の発言の先頭 40 字の順に採る。
 *
 * 本文の題名を hangar の名前より先に採るのは、2 つが同じ列（sessions.name）にあった頃と同じ見え方にするためである。
 * その頃は後から書いた方が残り、hangar が名前を書くのは起動のときだけだったので、本文に題名が現れれば必ずそれが残った。
 */
export function displayName(
  s: { custom_title: string | null; name: string | null; ai_title: string | null; first_prompt: string | null },
  live: LiveSessionDto | undefined,
): string | null {
  // 別のアカウントへ写した会話には「… (Branch)」が自動で付く。索引が本文の題名として採らなかったものは、ここでも採らない。
  if (live?.nameSource === 'user' && live.name && !(isBranchTitle(live.name) && live.name !== s.custom_title)) return live.name;
  if (s.custom_title) return s.custom_title;
  if (s.name) return s.name;
  if (s.ai_title) return s.ai_title;
  if (s.first_prompt) return [...utteranceHead(s.first_prompt)].slice(0, 40).join('');
  return null;
}

/**
 * next_steps は JSON の文字列配列として保存されている。
 * 壊れていたら空にする。
 */
function parseNextSteps(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

let contextSizeHook: ((model: string) => number | null) | null = null;
/** モデルのコンテキストウィンドウを引く口を、全ての一覧と取得に効く形でつなぐ（起動時に 1 回。opencode のモデルの一覧から引く）。 */
export function setContextSizeHook(fn: ((model: string) => number | null) | null): void { contextSizeHook = fn; }

/**
 * そのモデルについて statusline が最後に送ったコンテキストウィンドウの大きさ。Claude のモデル名は `[1m]` のような接尾辞が付くことがあるので、前方一致も見る。
 * 止まった会話は statusline が到着しないので、同じモデルの別の会話の値でコンテキストウィンドウを出す。
 */
function lastWindowOf(db: Db, model: string): number | null {
  const row = db.prepare('select context_size s from session_live_stats where (model = ? or model like ?) and context_size is not null order by updated_at desc limit 1').get(model, `${model}[%`) as { s: number } | undefined;
  return row?.s ?? null;
}

/** コンテキスト使用率。分母が無いか 0 なら null。 */
export function contextPercent(used: number | null, size: number | null): number | null {
  if (used === null || size === null || size <= 0) return null;
  return Math.round((used / size) * 1000) / 10;
}

/** spawnedBy は、その会話を起動元に持つ子だけに絞る（session_spawns の消していない行）。 */
/**
 * includeHeadless を立てると、非対話の会話（isHeadlessSql）も返す。既定では外す（一覧・未読・サイドバー・「最近」に出さない）。
 * ids で名指ししたときは、立てなくても返す。
 */
export type SessionQueryOptions = {
  projectId?: string; ids?: string[]; deviceId?: string; spawnedBy?: string; now?: () => number; includeHeadless?: boolean;
  /** 非対話の会話（isHeadlessSql）だけを返す。limit と offset でページに分ける（何千件にもなるため）。 */
  onlyHeadless?: boolean; limit?: number; offset?: number;
  /** モデルのコンテキストウィンドウを引く口。statusline がコンテキストウィンドウを送っていない会話の contextSize の最後の頼みで、無ければ setContextSizeHook の口を使う。 */
  contextSizeOf?: (model: string) => number | null;
};

/** 非対話の会話（isHeadlessSql）の数。projectId があればそのプロジェクトの分。削除済みは数えない。 */
export function countHeadless(db: Db, projectId?: string): number {
  const row = db.prepare(`select count(*) n from sessions s where s.deleted_at is null and ${isHeadlessSql('s')}${projectId ? ' and s.project_id = ?' : ''}`).get(...(projectId ? [projectId] : [])) as { n: number };
  return row.n;
}

type LockRow = { session_id: string; run_id: string; device_id: string; device_name: string | null; heartbeat_at: number; live_status: LiveStatus | null; live_reason: StopReason | null; live_aside: string | null; live_at: number | null; started_at: number };
/** 一覧が組むロックと、その run の始まり。始まりは区切りの判定（parked）にだけ使い、DTO には載せない。 */
type LockEntry = { dto: SessionLockDto; startedAt: number };

const LOCK_SELECT = `
    select r.session_id, r.id run_id, r.device_id, d.name device_name, r.heartbeat_at, r.live_status, r.live_reason, r.live_aside, r.live_at, r.started_at
    from runs r left join devices d on d.id = r.device_id and d.deleted_at is null
    where r.ended_at is null and r.deleted_at is null and r.device_id <> ?`;

/** 行をロックにする。lockMap と sessionLock が同じ読み方をする。 */
function toLock(r: LockRow, peers: PeerBook | null, now: number): SessionLockDto {
  return {
    deviceId: r.device_id,
    deviceName: r.device_name ?? r.device_id,
    runId: r.run_id,
    heartbeatAt: peerSeenAt(peers, r.device_id) ?? r.heartbeat_at,
    stale: peerStale(peers, r.device_id, now),
    live: r.live_status,
    liveAt: r.live_at,
    reason: r.live_reason,
    aside: asideOfRow(r.live_aside),
  };
}

/** run の行の live_aside（JSON）を読む。読めない値と形の違うものは、印が無いものとする。 */
function asideOfRow(v: string | null): LiveAsideDto | null {
  if (!v) return null;
  try {
    const o = JSON.parse(v) as unknown;
    if (!o || typeof o !== 'object') return null;
    const { shell, agents } = o as Record<string, unknown>;
    if (typeof shell !== 'boolean' || typeof agents !== 'number' || !Number.isFinite(agents)) return null;
    return { shell, agents };
  } catch { return null; }
}

/**
 * 他端末で生きている run を、セッションごとに 1 つ取得する。
 * 自端末の run は「実行中」として live に出るので、ロックには含めない。
 * 生死は、その run の PC を Worker が最後に見た時刻で決める（pull の応答の peers、sync/peers.ts、同期の版 6）。
 * 年齢が PEER_STALE_MS を超えた PC、peers に居ない PC、まだ peers を受け取っていないときは、ロックのまま stale を立てて「応答がありません」と見せる。
 * heartbeatAt はその PC の最終接続（この PC の時計）で、知らなければ run の行の heartbeat_at（起動か生き返った時刻）を見せる。
 */
function lockMap(db: Db, selfDeviceId: string | undefined, now: number): Map<string, LockEntry> {
  const out = new Map<string, LockEntry>();
  if (!selfDeviceId) return out;
  const rows = db.prepare(`${LOCK_SELECT} order by r.started_at, r.id`).all(selfDeviceId) as LockRow[];
  if (rows.length === 0) return out;
  const peers = readPeers(db);
  // 起動の昇順なので、同じセッションでは後から起きた行が残る。
  for (const r of rows) out.set(r.session_id, { dto: toLock(r, peers, now), startedAt: r.started_at });
  return out;
}

/** ほかの PC で動いている会話の全部とそのロック（lockMap と同じ規則）。統括が別の PC の待ちを探すのに使う。 */
export function remoteLocks(db: Db, selfDeviceId: string, now: number): { sessionId: string; lock: SessionLockDto }[] {
  return [...lockMap(db, selfDeviceId, now)].map(([sessionId, e]) => ({ sessionId, lock: e.dto }));
}

/** 1 つのセッションのロック。lockMap と同じ規則（ほかの PC の生きた run のうち最後に起きた 1 件）。無ければ null。 */
export function sessionLock(db: Db, selfDeviceId: string, sessionId: string, now: number): SessionLockDto | null {
  const r = db.prepare(`${LOCK_SELECT} and r.session_id = ? order by r.started_at desc, r.id desc limit 1`).get(selfDeviceId, sessionId) as LockRow | undefined;
  return r ? toLock(r, readPeers(db), now) : null;
}

/**
 * ほかの PC にこの PC より新しい続きがあるセッション（SessionDto.newerElsewhere、A → B → A）。
 * 最後の run（started_at の降順、同じなら id の降順）がほかの PC のもので、この PC にダウンロードしたほかの PC の主線のコピーのどれかが、この PC の主線より大きいもの。
 * 大きさだけで決める。先頭部分か枝分かれかは、確認の 1 枚を出すときに本文を読んで決める（sync/copy.ts の compareForResume）。
 * 会話が別の ID の本文へ移った後（indexer/continuedIn.ts）は、Claude の今の ID の本文だけを比べる。この PC に移る前の本文しか無ければ、続きはほかの PC にある。
 * PC を渡さなければ空にする。
 */
function newerElsewhereSet(db: Db, selfDeviceId: string | undefined): Set<string> {
  if (!selfDeviceId) return new Set();
  const rows = db.prepare(`
    select l.session_id from (
      select r.session_id, r.device_id, row_number() over (partition by r.session_id order by r.started_at desc, r.id desc) n
      from runs r where r.deleted_at is null
    ) l join sessions s on s.id = l.session_id
    where l.n = 1 and l.device_id <> ?
      and (select max(t.size) from transcript_files t where t.session_id = l.session_id and t.agent_id is null and t.device_id is not null and t.device_id <> ?
          and (s.provider <> 'claude-code' or instr(t.path, s.provider_session_id) > 0))
        > (select max(case when s.provider <> 'claude-code' or instr(t.path, s.provider_session_id) > 0 then t.size else 0 end)
          from transcript_files t where t.session_id = l.session_id and t.agent_id is null and t.device_id is null)`)
    .all(selfDeviceId, selfDeviceId) as { session_id: string }[];
  return new Set(rows.map((r) => r.session_id));
}

/**
 * ほかの PC に引き継がれた、この PC の会話（SessionDto.takenOver）。
 * この PC の最後の run（started_at の降順、同じなら id の降順）が taken_over で終わっているものだけ。この PC で後から run を起動できば、最後の run が替わって消える。
 * PC の名前は、その run を指す takeovers の from_device、無ければその後に始まったほかの PC の run の PC。devices に行が無ければ ID をそのまま使う。どちらの手がかりも無ければ載せない。
 * PC を渡さなければ空にする。一覧の 1 回の問い合わせで引く（会話ごとには引かない）。
 */
function takenOverMap(db: Db, selfDeviceId: string | undefined): Map<string, { deviceName: string; at: number }> {
  const out = new Map<string, { deviceName: string; at: number }>();
  if (!selfDeviceId) return out;
  const rows = db.prepare(`
    select x.session_id, x.at, x.dev, d.name
    from (
      select l.session_id, ifnull(l.ended_at, l.started_at) at,
        coalesce(
          (select t.from_device from takeovers t where t.run_id = l.id and t.deleted_at is null order by t.requested_at desc limit 1),
          (select r2.device_id from runs r2 where r2.session_id = l.session_id and r2.deleted_at is null and r2.device_id <> ? and r2.started_at > l.started_at order by r2.started_at, r2.id limit 1)
        ) dev
      from (
        select r.*, row_number() over (partition by r.session_id order by r.started_at desc, r.id desc) n
        from runs r where r.deleted_at is null and r.device_id = ?
      ) l
      where l.n = 1 and l.end_reason = 'taken_over'
    ) x left join devices d on d.id = x.dev and d.deleted_at is null
    where x.dev is not null`).all(selfDeviceId, selfDeviceId) as { session_id: string; at: number; dev: string; name: string | null }[];
  for (const r of rows) out.set(r.session_id, { deviceName: r.name ?? r.dev, at: r.at });
  return out;
}

/**
 * いま動いている claude のプロセスが、いつ起動したか（epoch のミリ秒）。分からなければ null。
 * Claude の登録の procStart を先に見て、無ければ hangar の生きた run の始まりを使う。
 * run は claude より先に始まるので、run の始まりで代えても「印より後に起動した」の判定は変わらない。
 */
export function processStartedAt(live: { procStart?: string } | undefined, aliveRunStartedAt: number | null): number | null {
  const t = live?.procStart ? parseProcStart(live.procStart) : null;
  return t ?? aliveRunStartedAt;
}

/**
 * ほかの PC のロックだけがある会話に、その run の始まりより後で Done か Archived を付けたか（isParked）。
 * 動きは到着したもの（lock.live）を使い、まだ到着していなければ休みとみなす。作業中と入力待ちはこの PC と同じく外さない。
 */
function remoteParked(r: SessionRow, lock: LockEntry | undefined): boolean {
  return lock !== undefined && isParked({ status: r.ss_status, setBy: r.ss_set_by, setAt: r.ss_set_at, live: lock.dto.live ?? 'idle', aside: (lock.dto.aside ?? null) !== null, processStartedAt: lock.startedAt });
}

/**
 * 生きた run の始まり（セッションごとに最新のもの）。
 * deviceId を渡せば、この端末の run だけを見る。動いているプロセスはこの端末のものなので、他の端末に残った行と比べない。
 */
function aliveRunStarts(db: Db, deviceId: string | undefined): Map<string, number> {
  const rows = db.prepare(`select session_id, max(started_at) t from runs where ended_at is null and deleted_at is null${deviceId ? ' and device_id = ?' : ''} group by session_id`)
    .all(...(deviceId ? [deviceId] : [])) as { session_id: string; t: number }[];
  return new Map(rows.map((r) => [r.session_id, r.t]));
}

/**
 * 使用制限の行を DTO にする。実行中のときだけ載せる。終わった run の使用制限は意味を持たない（実行中から外れたときに消す）。
 * reset は、リセットの時刻から猶予を過ぎても続きが始まっていないこと。時刻で変わるので、読むたびに now で決める。
 * 猶予を過ぎたときに配り直すのは、知らせの監視（sessions/stopNotices.ts）である。
 */
function limitOf(r: SessionRow, live: LiveSessionDto | undefined, now: number): SessionLimitDto | null {
  if (!live || r.lim_kind === null || r.lim_resets_at === null) return null;
  return { kind: r.lim_kind, resetsAt: r.lim_resets_at, auto: r.lim_auto === 1, reset: limitReset(r.lim_resets_at, now, r.lim_auto === 1), autoSentAt: r.lim_auto_sent_at, autoFailed: r.lim_auto_failed_at !== null };
}

function toSessionDto(db: Db, r: SessionRow, liveMap: Map<string, LiveSessionDto>, locks: Map<string, LockEntry>, runStarts: Map<string, number>, now: number, parking: boolean, newer: Set<string>, taken: Map<string, { deviceName: string; at: number }>, self?: string, contextSizeOf?: (model: string) => number | null): SessionDto {
  const live = liveMap.get(r.provider_session_id);
  const limit = limitOf(r, live, now);
  const summary: SessionSummaryDto | null = r.sum_title !== null
    ? {
        title: r.sum_title,
        oneLiner: r.sum_one ?? '',
        body: r.sum_body ?? '',
        state: r.sum_state ?? 'done',
        nextSteps: parseNextSteps(r.sum_next),
        source: r.sum_source ?? 'baseline',
        sourceId: r.sum_source_id,
        sourceModel: r.sum_model,
        basedOnTurns: r.sum_turns ?? 0,
        updatedAt: r.sum_updated ?? 0,
      }
    : null;
  // 文脈の量：statusline の値、無ければ記録から出した値。コンテキストウィンドウ：statusline の値、無ければ同じモデルで statusline が最後に送った値、無ければモデルの一覧から引く値。
  const ctxUsed = r.ls_used ?? r.st_ctx;
  const ctxModel = r.ls_model ?? r.st_ctx_model ?? r.st_model;
  const ctxSize = r.ls_size ?? (ctxModel === null ? null : lastWindowOf(db, ctxModel) ?? contextSizeOf?.(ctxModel) ?? contextSizeHook?.(ctxModel) ?? null);
  // statusline の値を優先し、無いときだけ索引の値を使う。
  const stats: SessionStatsDto = {
    turns: r.st_turns ?? 0,
    model: r.ls_model ?? r.st_model,
    effort: r.ls_effort ?? r.st_effort,
    filesChanged: r.st_files ?? 0,
    prUrl: r.st_pr,
    inputTokens: r.st_in ?? 0,
    outputTokens: r.st_out ?? 0,
    contextPercent: contextPercent(ctxUsed, ctxSize),
    costUsd: r.ls_cost,
    contextTokens: ctxUsed,
    contextSize: ctxSize,
  };
  // クイックセッションのディレクトリの下で始まり、なお別のプロジェクトに属しているセッションを昇格の対象として印す。
  // cwd はそのセッションを持つ端末のパスなので、ルートも同じ端末のものだけを見る。
  // クイックセッションの起動は必ず <root>/<yyyymmdd-HHmmss> に入るので、ルート自身は下に含めない。
  // 場所が quick-sessions なら、同じ hangar のホームの前のディレクトリ（scratch）の下も含める（projects/scratch.ts の scratchPlacesOf）。
  // projects/scratch.ts の isUnderScratch と同じ判定である。
  const underScratch = r.scratch_root !== null && scratchPlacesOf(r.scratch_root).some((root) => isStrictlyUnder(r.cwd, root));
  return {
    id: r.id,
    provider: r.provider,
    providerSessionId: r.provider_session_id,
    projectId: r.project_id,
    name: displayName({ custom_title: r.custom_title, name: r.sn_name, ai_title: r.ai_title, first_prompt: r.first_prompt }, live),
    cwd: r.cwd,
    fromScratch: underScratch && r.project_is_scratch !== 1,
    firstPrompt: r.first_prompt === null ? null : utteranceHead(r.first_prompt),
    aiTitle: r.ai_title,
    startedAt: r.started_at,
    lastActivityAt: r.activity_at,
    lastTurnAt: r.st_last_turn,
    hasTranscript: r.has_transcript === 1,
    live: live?.status ?? null,
    liveAside: live?.aside ?? null,
    liveNoTurn: live?.noTurn === true,
    summary,
    stats,
    lock: locks.get(r.id)?.dto ?? null,
    // 本文はあるがこの PC の主線が無いとき、閲覧の前に本文をダウンロードする必要がある。
    remoteOnly: r.has_transcript === 1 && r.has_local === 0,
    // 保持期間の期限を UI が数えるための、この PC の本文の更新時刻。Claude Code もこれで古さを測るとみなす。
    transcriptMtime: r.local_mtime,
    // セッションの状態と提案。行が無ければ Active の null。rejected_at は載せない（toStateDto）。
    state: r.ss_id === null ? null : toStateDto({
      status: r.ss_status, note: r.ss_note, return_on: r.ss_return_on, return_time: r.ss_return_time, set_by: r.ss_set_by, set_at: r.ss_set_at,
      candidate_status: r.ss_c_status, candidate_note: r.ss_c_note, candidate_return_on: r.ss_c_return_on, candidate_return_time: r.ss_c_return_time, candidate_source: r.ss_c_source, candidate_at: r.ss_c_at, candidate_wake_on: r.ss_c_wake_on, on_reminder: r.ss_on_reminder, candidate_on_reminder: r.ss_c_on_reminder,
    }),
    // 使用制限でリセットを待っている間は、区切りを付けていても止めない（自動の続きの予約が消える）。
    // 自動の停止を切っている間は偽（setParkingSwitch）。
    // ほかの PC でだけ動いている会話（この PC の登録が無く、ロックだけがある）は、その run の始まりより後に印を付けたら、
    // 向こうの PC が止めるのを待たずに parked にする。向こうの監視（ParkWatch）は休みが 10 秒続いてから止める。
    parked: parking && (live
      ? isParked({ status: r.ss_status, setBy: r.ss_set_by, setAt: r.ss_set_at, live: live.status, aside: live.aside !== undefined, processStartedAt: processStartedAt(live, runStarts.get(r.id) ?? null), limited: limit !== null && !limit.reset })
      : remoteParked(r, locks.get(r.id))),
    // 止めた後に起動した run があれば、last_end_reason はその run のもの（動いている間は null）になるので偽に戻る。
    // 止めた後に付け直した印でも偽にする。その印のために止めたのではない。
    // 状態を付けた後に休みから動き出したか（sessions/wake.ts）。状態の無いものは偽。
    woke: r.ss_status !== null && wokeSince(db, r.id, r.ss_set_at),
    stoppedByStatus: r.ss_status !== null && r.last_end_reason === 'parked' && r.last_ended_at !== null && r.ss_set_at !== null && r.last_ended_at >= r.ss_set_at,
    // 最後に呼んだツールと待っている問いは、実行中のときだけ載せる。終わったセッションの古い呼び出しは出さず、null にする。
    activity: live && r.a_tool !== null ? { tool: r.a_tool, summary: r.a_summary ?? '', question: r.a_question } : null,
    // 何を待っているかと、求めている許可の中身。実行中の一覧のコピー（LiveHub の足し付けで許可の中身を足したもの）である。
    waitingFor: live?.waitingFor ?? null,
    permission: live?.permission ?? null,
    limit,
    // 中断の印。利用者がステータスを付けたら出さない（過去のセッションに散らばらないように）。後から起動した run があれば、最後の run はそちらなので出ない。
    interrupted: r.ss_status === null && r.last_end_reason === 'lost' && r.last_ended_at !== null ? { at: r.last_ended_at, cause: r.last_interrupt_cause } : null,
    // 同じファイルの編集は、実行中の間だけの警告である。終わった後に古いコピーが残っていても出さない。
    overlap: live ? overlapOf(r.overlap_payload) : null,
    unread: unreadOf(r, self),
    pinnedAt: r.ss_pinned_at,
    mutedAt: r.ss_muted_at,
    snoozedAt: r.ss_snoozed_at,
    hiddenAt: r.ss_hidden_at,
    spawnedBy: r.spawned_by,
    spawnPeer: spawnPeerOf(r, self),
    // 最後の run がほかの PC のときだけ、その PC。この PC を渡さなければ比べられないので null。
    lastDevice: self && r.last_device !== null && r.last_device !== self ? r.last_device : null,
    // 統括の系譜の会話にだけ付ける。ほかは鍵ごと送らない。
    ...(isOrchestratorId(db, r.id) ? { role: 'orchestrator' as const } : {}),
    // 非対話の会話（isHeadlessSql）にだけ付ける。ほかは鍵ごと送らない。
    ...(r.headless === 1 ? { headless: true as const } : {}),
    // ほかの PC の続きの方が新しい（A → B → A）。この PC に本文が無いものは remoteOnly の側で扱う。
    newerElsewhere: r.has_local === 1 && newer.has(r.id),
    takenOver: taken.get(r.id) ?? null,
    // スマホの依頼で起動した会話（試作 F1）。印は起動した PC の mobile_launches にだけある。
    fromPhone: r.ml_mode === null ? null : { bypass: r.ml_mode === 'bypassPermissions' },
  };
}

/**
 * 別の PC にまたがる起動元の結び付きの印（SessionDto.spawnPeer）。self はこの PC の ID で、渡さなければ印は付けない。
 * PC の ID が無い行（版 47 より前）は、この PC の中の結び付きとして読む。
 */
function spawnPeerOf(r: SessionRow, self: string | undefined): SessionDto['spawnPeer'] {
  if (!self || r.spawned_by === null) return null;
  const parentDev = r.sp_parent_dev ?? self;
  const childDev = r.sp_child_dev ?? self;
  if (parentDev === self && childDev === self) return null;
  return {
    parent: parentDev === self ? null : r.sp_parent_name ?? parentDev,
    child: childDev === self ? null : r.sp_child_name ?? childDev,
    closed: r.sp_relay === 'off',
  };
}

/** session_overlaps の payload を読む。壊れていれば null。 */
function overlapOf(payload: string | null): SessionOverlapDto | null {
  if (!payload) return null;
  try {
    const v = JSON.parse(payload) as SessionOverlapDto | null;
    return v && Array.isArray(v.with) && Array.isArray(v.files) && v.files.length > 0 ? v : null;
  } catch { return null; }
}

/** live レジストリを provider のセッション UUID で引けるようにする。 */
const liveMapOf = (live: LiveSessionDto[]) => new Map(live.map((l) => [l.sessionId, l]));

/**
 * 自動の停止の入り切り（設定の autoPark）を、DB ごとに持つ。起動の組み立て（boot/runs.ts）が設定を読む関数を渡す。
 * 切っている間は parked を偽にする。止めないので、休みのまま残る Done と Archived を実行中として見せるためである。
 * 呼び手ごとに引数で渡すと、セッションを組む全ての経路（一覧、配信、MCP）に通す必要があるので、DB に結ぶ。渡していない DB は常に入り。
 */
const parkingSwitches = new WeakMap<Db, () => boolean>();
export function setParkingSwitch(db: Db, on: () => boolean): void { parkingSwitches.set(db, on); }
const parkingOn = (db: Db): boolean => parkingSwitches.get(db)?.() ?? true;

/**
 * 統括の系譜の会話の id（設定の orchestrator.sessionId と history、shared の orchestratorLineage）。role は DB の列を持たず、ここから導く。
 * 前の統括の会話にも付けるのは、サイドバーに出さないためである（パネルの固定の行は今の 1 本だけで、設定の sessionId から引く）。
 * ほかの PC が宿主の統括の系譜も合わせる（起動の組み立て boot/delivery.ts が orchestrator/peerLineage.ts の orchestratorIdsSource を渡す）。
 * セッションを組む全ての経路（一覧、配信、MCP）に通すため、parkingSwitches と同じく DB に結ぶ。渡していない DB には role を付けない。
 */
const orchestratorSources = new WeakMap<Db, () => string | null | readonly string[]>();
export function setOrchestratorSource(db: Db, ids: () => string | null | readonly string[]): void { orchestratorSources.set(db, ids); }
/** 統括の系譜（この PC とほかの PC）の会話か。一覧の DTO の role と、MCP の orchestrator の印が同じ判定を使う。 */
export const isOrchestratorId = (db: Db, id: string): boolean => {
  const v = orchestratorSources.get(db)?.() ?? null;
  return v === null ? false : typeof v === 'string' ? v === id : v.includes(id);
};

/**
 * セッション一覧。
 * 最後の動き（activity_at）の降順で、null は末尾に置く。
 * 最後の動きは、共有の last_activity_at とこの PC の統計（session_stats.last_ts）の新しい方である。
 * 共有の値は 5 分未満の進みを間引く（indexer/write.ts の ACTIVITY_SHARE_MS）ので、この PC の本文がある会話は統計の方が新しい。
 */
export function listSessions(db: Db, live: LiveSessionDto[], opts: SessionQueryOptions = {}): SessionDto[] {
  const where: string[] = [];
  const args: unknown[] = [];
  if (opts.projectId) {
    where.push('s.project_id = ?');
    args.push(opts.projectId);
  }
  if (opts.ids) {
    if (opts.ids.length === 0) return [];
    where.push(`s.id in (${opts.ids.map(() => '?').join(',')})`);
    args.push(...opts.ids);
  }
  if (opts.spawnedBy) {
    where.push('sp.parent_id = ?');
    args.push(opts.spawnedBy);
  }
  if (opts.onlyHeadless) where.push(isHeadlessSql('s'));
  else if (!opts.includeHeadless && !opts.ids && !opts.spawnedBy) where.push(`not ${isHeadlessSql('s')}`);
  const paging = opts.limit !== undefined ? ' limit ? offset ?' : '';
  if (opts.limit !== undefined) args.push(opts.limit, opts.offset ?? 0);
  const sql = `${SESSION_SELECT}${where.length ? ' and ' + where.join(' and ') : ''} order by activity_at desc nulls last, s.started_at desc nulls last, s.id${paging}`;
  const rows = db.prepare(sql).all(...args) as SessionRow[];
  const lm = liveMapOf(live);
  const now = opts.now ? opts.now() : Date.now();
  const locks = lockMap(db, opts.deviceId, now);
  const runStarts = aliveRunStarts(db, opts.deviceId);
  const parking = parkingOn(db);
  const newer = newerElsewhereSet(db, opts.deviceId);
  const taken = takenOverMap(db, opts.deviceId);
  return rows.map((r) => toSessionDto(db, r, lm, locks, runStarts, now, parking, newer, taken, opts.deviceId, opts.contextSizeOf));
}

export function getSession(db: Db, live: LiveSessionDto[], id: string, opts: { deviceId?: string; now?: () => number; contextSizeOf?: (model: string) => number | null } = {}): SessionDto | null {
  const r = db.prepare(`${SESSION_SELECT} and s.id = ?`).get(id) as SessionRow | undefined;
  if (!r) return null;
  const now = opts.now ? opts.now() : Date.now();
  return toSessionDto(db, r, liveMapOf(live), lockMap(db, opts.deviceId, now), aliveRunStarts(db, opts.deviceId), now, parkingOn(db), newerElsewhereSet(db, opts.deviceId), takenOverMap(db, opts.deviceId), opts.deviceId, opts.contextSizeOf);
}

/** Settings の端末一覧。最終確認の新しい順で、自端末に印を付ける。 */
export function listDevices(db: Db, selfId: string): DeviceDto[] {
  const rows = db.prepare('select id, name, platform, last_seen_at, shell_hook from devices where deleted_at is null order by last_seen_at desc nulls last, name')
    .all() as { id: string; name: string; platform: string; last_seen_at: number | null; shell_hook: string | null }[];
  const shell = (v: string | null): DeviceDto['shell'] => (v === 'on' || v === 'off' || v === 'unsupported' ? v : null);
  return rows.map((r) => ({ id: r.id, name: r.name, platform: r.platform, lastSeenAt: r.last_seen_at, self: r.id === selfId, shell: shell(r.shell_hook) }));
}

/** projects にこの端末の project_roots と最終活動を左結合した 1 行。 */
type ProjectRow = {
  id: string;
  name: string;
  status: ProjectDto['status'];
  is_scratch: number;
  updated_at: number;
  path: string | null;
  resolved: number | null;
  last_activity_at: number | null;
  open_todos: number;
};

// open_todos（未完の数）には、利用者がまだ受け入れていない Claude の提案（suggested_at が null でない行）を数えない。
const PROJECT_SELECT = `
select p.id, p.name, p.status, p.is_scratch, p.updated_at, r.path, r.resolved,
  (select max(s.last_activity_at) from sessions s where s.project_id = p.id and s.deleted_at is null) last_activity_at,
  (select count(*) from todos t where t.project_id = p.id and t.done = 0 and t.suggested_at is null and t.deleted_at is null) open_todos
from projects p
left join project_roots r on r.project_id = p.id and r.device_id = ? and r.deleted_at is null
where p.deleted_at is null`;

/**
 * この PC で場所が無いものの内訳（ProjectUnresolvedDto）。場所があるものとクイックセッションは null。
 * この PC のルートの行があって未解決なら missing（前のパスはその行のパス）。
 * この PC に行が無ければ elsewhere で、前のパスと PC の名前は、ほかの PC の行のうちいちばん新しく書かれたものから取る。
 * 列は足さず、project_roots と devices の今の行から組む。
 */
function unresolvedOf(r: ProjectRow, db: Db): ProjectDto['unresolved'] {
  if (r.is_scratch === 1) return null;
  if (r.resolved === 1) return null;
  if (r.resolved === 0) return { kind: 'missing', previousPath: r.path, deviceName: null };
  const other = db.prepare(`select r.path, d.name from project_roots r left join devices d on d.id = r.device_id and d.deleted_at is null
    where r.project_id = ? and r.deleted_at is null order by r.updated_at desc limit 1`).get(r.id) as { path: string; name: string | null } | undefined;
  return { kind: 'elsewhere', previousPath: other?.path ?? null, deviceName: other?.name ?? null };
}

function toProjectDto(r: ProjectRow, db: Db, liveIds: Set<string>, sameFolder: Map<string, { projectId: string; name: string }>): ProjectDto {
  const psids = (db.prepare('select provider_session_id p from sessions where project_id = ? and deleted_at is null').all(r.id) as { p: string }[]).map((x) => x.p);
  return {
    id: r.id,
    name: r.name,
    status: r.status,
    isScratch: r.is_scratch === 1,
    path: r.path,
    resolved: r.resolved === 1,
    lastActivityAt: r.last_activity_at,
    runningCount: psids.filter((p) => liveIds.has(p)).length,
    openTodoCount: r.open_todos,
    updatedAt: r.updated_at,
    unresolved: unresolvedOf(r, db),
    sameFolder: sameFolder.get(r.id) ?? null,
  };
}

/**
 * プロジェクト一覧。
 * 最終活動の降順で、null は末尾に置き、同順位は名前順。
 */
export function listProjects(db: Db, deviceId: string, live: LiveSessionDto[]): ProjectDto[] {
  const rows = db.prepare(`${PROJECT_SELECT} order by last_activity_at desc nulls last, p.name`).all(deviceId) as ProjectRow[];
  const liveIds = new Set(live.map((l) => l.sessionId));
  const sameFolder = sameFolderPairs(db, deviceId);
  return rows.map((r) => toProjectDto(r, db, liveIds, sameFolder));
}

export function getProject(db: Db, deviceId: string, live: LiveSessionDto[], id: string): ProjectDto | null {
  const r = db.prepare(`${PROJECT_SELECT} and p.id = ?`).get(deviceId, id) as ProjectRow | undefined;
  return r ? toProjectDto(r, db, new Set(live.map((l) => l.sessionId)), sameFolderPairs(db, deviceId)) : null;
}

/** run の起動の値（launch_params）に記録したアカウントの id。記録の無い run（最初のアカウント）は null。 */
export const accountIn = (launchParams: string | null): string | null => {
  if (!launchParams) return null;
  try {
    const a = (JSON.parse(launchParams) as { account?: unknown } | null)?.account;
    return typeof a === 'string' && a ? a : null;
  } catch { return null; }
};

/**
 * そのセッションを最後に動かしたアカウント。run が無い、またはアカウントを記録する前の run なら null。
 * deviceId を渡すと、その PC の run だけから引く。アカウントの id と名前は PC ごとの設定なので、ほかの PC の run のアカウントをこの PC で引かない（A → B → A）。
 */
export function accountOfSession(db: Db, sessionId: string, deviceId?: string): string | null {
  const r = (deviceId
    ? db.prepare('select launch_params from runs where session_id = ? and device_id = ? and deleted_at is null order by started_at desc, id desc limit 1').get(sessionId, deviceId)
    : db.prepare('select launch_params from runs where session_id = ? and deleted_at is null order by started_at desc, id desc limit 1').get(sessionId)) as { launch_params: string | null } | undefined;
  return accountIn(r?.launch_params ?? null);
}

/**
 * 最初のアカウント以外で最後に動かしたセッションの一覧（セッションの id → アカウントの id）。run は 1 回だけ読み、セッションごとの最後の run を JS で選ぶ。
 * deviceId を渡すと、その PC の run だけを見る（accountOfSession と同じ）。
 */
export function sessionAccounts(db: Db, deviceId?: string): Record<string, string> {
  const rows = (deviceId
    ? db.prepare('select session_id, launch_params from runs where deleted_at is null and device_id = ? order by started_at, id').all(deviceId)
    : db.prepare('select session_id, launch_params from runs where deleted_at is null order by started_at, id').all()) as { session_id: string; launch_params: string | null }[];
  const last = new Map<string, string | null>();
  for (const r of rows) last.set(r.session_id, r.launch_params);
  const out: Record<string, string> = {};
  for (const [sid, params] of last) {
    const a = accountIn(params);
    if (a && a !== PRIMARY_ACCOUNT_ID) out[sid] = a;
  }
  return out;
}
