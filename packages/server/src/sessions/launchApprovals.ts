import { createHash, randomUUID } from 'node:crypto';
import { isAgentKind, type AgentKind, type LaunchApprovalDto, type LaunchedBy, type LaunchPrepAsk } from '@agent-hangar/shared';
import { touchRow } from '../db/notify.ts';
import type { Db } from '../db/open.ts';
import { sessionTitleOf } from '../mobile/feed.ts';

/**
 * MCP の create_session が準備の問い（LaunchPrepAsk）で止まったとき、利用者が答えるまで起動を保留する（#882）。
 * ローカルだけの表（launch_approvals）で、同期しない。形は削除の承認待ち（sessions/deleteApprovals.ts）にそろえる。
 * 保存するのは MCP の引数と呼び出し元で、答えを受けたら、それに答え（prepChoice）を添えて起動し直す（mcp/launchApprovalTools.ts）。
 *
 * 状態は pending（答え待ち）と launching（答えを受けて起動中）の 2 つである。起動が済むか失敗したら行を消す。
 * 同じ呼び出し元の同じ引数は、答えを待つ間も起動中も、1 行にまとめる。
 * LAUNCH_APPROVAL_TTL_MS を過ぎた行は掃除し、呼び出し元に期限切れを知らせる（呼ぶ側の仕事）。
 */

/** 答えを待てる長さ。過ぎた行は破棄する。 */
export const LAUNCH_APPROVAL_TTL_MS = 24 * 3_600_000;
/** 期限切れを掃除する間隔。 */
export const LAUNCH_APPROVAL_SWEEP_MS = 10 * 60_000;
/** 送った側の写しが起動中のまま待てる長さ。起動先が答えを取りに来ないと、答えは捨てられて写しは戻らないので、過ぎたら答え待ちに戻す。 */
export const LAUNCH_MIRROR_LAUNCHING_MS = 3 * 60_000;
/** 答えを待つ依頼の上限。超える依頼は積まない（通知カードが埋まらないように）。 */
export const LAUNCH_PENDING_MAX = 20;

export type LaunchApprovalRow = {
  id: string; fromSessionId: string | null; launchedBy: LaunchedBy | null; args: Record<string, unknown>; agent: AgentKind; model: string | null;
  ask: LaunchPrepAsk; state: 'pending' | 'launching'; requestedAt: number; deviceId: string | null; peerRequestId: string | null;
};
/** 答えの結果。launched は起動した（別の PC の写しでは、起動先へ答えを送った）、asked は別の問いが出た、missing は答え待ちの行が無い。 */
export type LaunchAnswerOutcome = 'launched' | 'asked' | 'failed' | 'cancelled' | 'missing';
export type LaunchRequestOutcome = { outcome: 'pending'; id: string; created: boolean } | { outcome: 'too_many' };

type Raw = { id: string; from_session_id: string | null; launched_by: string | null; args: string; args_key: string; agent: string; model: string | null; ask: string; state: 'pending' | 'launching'; requested_at: number; device_id: string | null; peer_request_id: string | null };

/** キーの順に依らない JSON。同じ引数を同じ文字列にする。 */
const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
};
/** 同じ呼び出し元の同じ引数をまとめる鍵。起動先の PC も含める。 */
const keyOf = (args: Record<string, unknown>, deviceId: string | null): string => createHash('sha256').update(canonical({ args, deviceId })).digest('hex');

const rowOf = (r: Raw): LaunchApprovalRow => ({
  id: r.id, fromSessionId: r.from_session_id, launchedBy: r.launched_by === 'schedule' || r.launched_by === 'session' ? r.launched_by : null,
  args: JSON.parse(r.args) as Record<string, unknown>, agent: isAgentKind(r.agent) ? r.agent : 'opencode', model: r.model,
  ask: JSON.parse(r.ask) as LaunchPrepAsk, state: r.state, requestedAt: r.requested_at, deviceId: r.device_id, peerRequestId: r.peer_request_id,
});

const TITLE_MAX = 80;
const clipTitle = (s: string): string => {
  const cs = [...s.replace(/\s+/g, ' ').trim()];
  return cs.length > TITLE_MAX ? `${cs.slice(0, TITLE_MAX - 1).join('')}…` : cs.join('');
};

/** 依頼を保留する。同じ呼び出し元の同じ引数の行があれば増やさない（起動中の行にもまとめる）。 */
export function requestLaunchApproval(db: Db, o: { fromSessionId: string | null; launchedBy: LaunchedBy | null; args: Record<string, unknown>; ask: LaunchPrepAsk; now: number; deviceId?: string | null; peerRequestId?: string | null }): LaunchRequestOutcome {
  const deviceId = o.deviceId ?? null;
  const key = keyOf(o.args, deviceId);
  const cur = db.prepare('select id from launch_approvals where args_key = ? and from_session_id is ?').get(key, o.fromSessionId) as { id: string } | undefined;
  if (cur) return { outcome: 'pending', id: cur.id, created: false };
  const open = (db.prepare('select count(*) c from launch_approvals').get() as { c: number }).c;
  if (open >= LAUNCH_PENDING_MAX) return { outcome: 'too_many' };
  const id = randomUUID();
  const agent = isAgentKind(o.args.agent) ? o.args.agent : 'claude-code';
  const model = typeof o.args.model === 'string' && o.args.model !== '' ? o.args.model : null;
  db.prepare("insert into launch_approvals (id, from_session_id, launched_by, args, args_key, agent, model, ask, state, requested_at, device_id, peer_request_id) values (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)")
    .run(id, o.fromSessionId, o.launchedBy, JSON.stringify(o.args), key, agent, model, JSON.stringify(o.ask), o.now, deviceId, o.peerRequestId ?? null);
  touchRow(db, 'launch_approvals', id);
  return { outcome: 'pending', id, created: true };
}

export function getLaunchApproval(db: Db, id: string): LaunchApprovalRow | undefined {
  const r = db.prepare('select * from launch_approvals where id = ?').get(id) as Raw | undefined;
  return r ? rowOf(r) : undefined;
}

/** 画面とスマホへ出す一覧。古い順に並べる。 */
export function listLaunchApprovals(db: Db): LaunchApprovalDto[] {
  const rows = db.prepare('select * from launch_approvals order by requested_at, id').all() as Raw[];
  return rows.map((raw) => {
    const r = rowOf(raw);
    const from = r.fromSessionId ? sessionTitleOf(db, r.fromSessionId) : null;
    const device = r.deviceId ? ((db.prepare('select name from devices where id = ? and deleted_at is null').get(r.deviceId) as { name: string | null } | undefined)?.name ?? r.deviceId) : null;
    return { id: r.id, from: from === null ? null : clipTitle(from), fromSessionId: r.fromSessionId, device, agent: r.agent, model: r.model, ask: r.ask, requestedAt: r.requestedAt, state: r.state };
  });
}

/** 答えを受けて起動中にする。答え待ちの行だけを受ける（同時に 2 回答えても 1 回だけ起動する）。 */
export function markLaunching(db: Db, id: string, now = Date.now()): boolean {
  const r = db.prepare("update launch_approvals set state = 'launching', launching_at = ? where id = ? and state = 'pending'").run(now, id);
  if (r.changes === 0) return false;
  touchRow(db, 'launch_approvals', id);
  return true;
}

/** 起動し直して別の問いが出たので、問いを新しくして答え待ちに戻す。 */
export function replaceLaunchApprovalAsk(db: Db, id: string, ask: LaunchPrepAsk): boolean {
  const r = db.prepare("update launch_approvals set ask = ?, state = 'pending', launching_at = null where id = ?").run(JSON.stringify(ask), id);
  if (r.changes === 0) return false;
  touchRow(db, 'launch_approvals', id);
  return true;
}

/** 起動中の行を答え待ちに戻して返す（touch 付き）。 */
function revertToPending(db: Db, rows: Raw[]): LaunchApprovalRow[] {
  for (const r of rows) {
    db.prepare("update launch_approvals set state = 'pending', launching_at = null where id = ?").run(r.id);
    touchRow(db, 'launch_approvals', r.id);
  }
  return rows.map((r) => ({ ...rowOf(r), state: 'pending' as const }));
}

/**
 * サーバの起動時の回復。起動中のまま残った行（答えを受けた後にアプリが止まった）を全部答え待ちに戻して返す。
 * 起動先の行の問いの送り直しは、呼ぶ側の仕事（mcp/launchApprovalTools.ts の recoverLaunchApprovals）。
 */
export function recoverLaunchingApprovals(db: Db): LaunchApprovalRow[] {
  return revertToPending(db, db.prepare("select * from launch_approvals where state = 'launching'").all() as Raw[]);
}

/**
 * 送った側の写しが、起動中になって LAUNCH_MIRROR_LAUNCHING_MS を過ぎても元の頼みに答えが付かず、問いの差し替えも無いときは、答え待ちに戻して再び答えられるようにする。
 * 答えが付いた写しは peer/outbox.ts が消し、問いが替われば replaceLaunchApprovalAsk が戻すので、残るのは答えが捨てられた写しだけである。
 */
export function revertStaleMirrorLaunching(db: Db, now: number): LaunchApprovalRow[] {
  return revertToPending(db, db.prepare("select * from launch_approvals where state = 'launching' and device_id is not null and peer_request_id is not null and coalesce(launching_at, requested_at) <= ?").all(now - LAUNCH_MIRROR_LAUNCHING_MS) as Raw[]);
}

export function removeLaunchApproval(db: Db, id: string): void {
  const r = db.prepare('delete from launch_approvals where id = ?').run(id);
  if (r.changes > 0) touchRow(db, 'launch_approvals', id);
}

/** 期限を過ぎた行を消して返す。呼ぶ側が、呼び出し元に期限切れを知らせる。 */
export function expireLaunchApprovals(db: Db, now: number): LaunchApprovalRow[] {
  const rows = (db.prepare('select * from launch_approvals where requested_at <= ?').all(now - LAUNCH_APPROVAL_TTL_MS) as Raw[]).map(rowOf);
  for (const r of rows) removeLaunchApproval(db, r.id);
  return rows;
}

/**
 * 別の PC を指定した起動の承認待ち（#882）を、元の起動の頼みの ID で引く。
 * deviceId が null なら、頼まれた側（起動先）の行。PC の ID なら、頼んだ側の写しで、その PC が起動先である。
 */
export function findPeerLaunchApproval(db: Db, peerRequestId: string, deviceId: string | null): LaunchApprovalRow | undefined {
  const r = db.prepare('select * from launch_approvals where peer_request_id = ? and device_id is ?').get(peerRequestId, deviceId) as Raw | undefined;
  return r ? rowOf(r) : undefined;
}

/** 元の起動の頼みが答えを得たか終わったので、頼んだ側の写しを消す。 */
export function removePeerLaunchApprovals(db: Db, peerRequestId: string, deviceId: string): void {
  const ids = db.prepare('select id from launch_approvals where peer_request_id = ? and device_id = ?').all(peerRequestId, deviceId) as { id: string }[];
  for (const { id } of ids) removeLaunchApproval(db, id);
}
