import { candidateExpired, CANDIDATE_EXPIRE_DAYS, isLaunchedBy, isQuietStatus, isReturnOn, isReturnTime, STATE_NOTE_MAX, type CandidateSource, type SessionCandidateDto, type SessionStateDto, type SessionStatus, type StateSetBy, type WakeOn } from '@agent-hangar/shared';
import type { Db } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import { stampFacts } from './stateFacts.ts';
import { markSeen } from '../live/unread.ts';
import { MessageError, msg, type Message } from '../i18n/message.ts';
import { readWakeOn, wakeOnJson } from '../event/validate.ts';

/**
 * セッションの状態の移り方。設計は docs/superpowers/specs/2026-10-01-session-status-design.md の「状態の移り方」。
 * 書き手は MCP（提案と、会話で選んだもの）、HTTP（画面）、索引（新しい発言で外すときだけ）、自動の Done（sessions/autoDone.ts）である。
 * 変更のたびの session.upsert は、ここでも呼び手でもなく、配る層（events/publisher.ts）が配る。
 * ここの書き込みは upsertShared を通るので、行の変化の口（db/notify.ts）へ自動で知らされる。
 */

/** 状態の入力の誤り。message はトーストにそのまま出せる日本語の一文である。 */
export class StateInputError extends MessageError {
  constructor(text: Message | string) {
    super(text);
    this.name = 'StateInputError';
  }
}

type StateRow = {
  session_id: string;
  status: SessionStatus | null; note: string | null; return_on: string | null; return_time: string | null; set_by: StateSetBy | null; set_at: number | null;
  candidate_status: 'paused' | 'done' | null; candidate_note: string | null; candidate_return_on: string | null; candidate_return_time: string | null; candidate_source: CandidateSource | null; candidate_at: number | null;
  /**
   * Paused の提案に添えた起動する条件（版 55、WakeOn の JSON）。
   * 提案と一緒に消える。
   */
  candidate_wake_on: string | null;
  rejected_at: number | null;
  /** 利用者が移した先（版 25）。null なら cwd からの自動の振り分けに従う。状態の書き込みでは触らない（sessions/move.ts）。 */
  project_id: string | null;
  /** 削除の印（版 25）。null なら生きている。 */
  trashed_at: number | null;
  /** 明示の復元の時刻（版 27）。印はこれが印より新しいときだけ外れる（sync/apply.ts）。 */
  restored_at: number | null;
  /** ピン留めした時刻（版 43）。null なら留めていない。状態の書き込みでは触らない（setSessionPinned）。 */
  pinned_at: number | null;
  /** ミュートした時刻（版 67）。null ならミュートしていない。状態の書き込みでは触らない（setSessionMuted）。 */
  muted_at: number | null;
  /** 完了までスヌーズした時刻（版 75）。null ならスヌーズしていない。状態の書き込みでは触らない（setSessionSnoozed）。 */
  snoozed_at: number | null;
  updated_at: number; deleted_at: number | null; origin_device: string;
};
/** DTO に写すのに要る列。db/queries.ts の左結合の行も、この形に詰め直して渡す。 */
export type StateCols = Pick<StateRow, 'status' | 'note' | 'return_on' | 'return_time' | 'set_by' | 'set_at' | 'candidate_status' | 'candidate_note' | 'candidate_return_on' | 'candidate_return_time' | 'candidate_source' | 'candidate_at'> & { candidate_wake_on?: string | null };

const NO_CANDIDATE = { candidate_status: null, candidate_note: null, candidate_return_on: null, candidate_return_time: null, candidate_source: null, candidate_at: null, candidate_wake_on: null } as const;
const NO_STATUS = { status: null, note: null, return_on: null, return_time: null, set_by: null, set_at: null } as const;
const CLEARED = { ...NO_STATUS, ...NO_CANDIDATE, rejected_at: null } as const;

/** 行の無いセッションの状態（Active）。 */
export const NO_STATE: SessionStateDto = { status: null, note: null, returnOn: null, returnTime: null, setBy: null, setAt: null, candidate: null };

/**
 * 読むときに見える提案。状態が付いていれば、提案は無いものとして読む（同期の競り合いで両方が揃った行は、状態を正とする。書き直しはしない）。
 * 提案の有無を見る箇所はすべてこれを通す。場所ごとに判定が違うと、画面に出る提案と確定できる提案がずれる。
 */
function visibleCandidate(r: StateCols): SessionCandidateDto | null {
  if (r.status !== null || r.candidate_at === null || r.candidate_status === null || r.candidate_source === null) return null;
  const wakeOn = readWakeOn(r.candidate_wake_on ?? null, r.candidate_at);
  return { status: r.candidate_status, note: r.candidate_note, returnOn: r.candidate_return_on, returnTime: r.candidate_return_time ?? null, source: r.candidate_source, at: r.candidate_at, ...(wakeOn && r.candidate_status === 'paused' ? { wakeOn } : {}) };
}

/** 行の列を DTO に写す。rejected_at は載せない（判定はサーバの中だけで行う）。 */
export function toStateDto(r: StateCols): SessionStateDto {
  return { status: r.status, note: r.note, returnOn: r.return_on, returnTime: r.return_time ?? null, setBy: r.set_by, setAt: r.set_at, candidate: visibleCandidate(r) };
}

const liveRow = (db: Db, id: string) => db.prepare('select * from session_states where session_id = ? and deleted_at is null').get(id) as StateRow | undefined;

/**
 * 今の行（無ければ空の行）に差分を重ねて書く。updated_at と origin_device は upsertShared が補う。
 * 差分が触れた事実の時刻（版 62）は at にする。
 * at は updated_at に使う時刻で、省けば今の時刻である（upsertShared の at）。
 */
function write(db: Db, deviceId: string, sessionId: string, patch: Partial<StateRow>, at = Date.now()): SessionStateDto {
  const cur = db.prepare('select * from session_states where session_id = ?').get(sessionId) as StateRow | undefined;
  const base = cur ?? { session_id: sessionId, ...CLEARED };
  // 触れた事実の時刻も書く。同期の取り込みは事実ごとに新しい方を採る（sessions/stateFacts.ts）。
  upsertShared(db, 'session_states', { ...base, ...patch, ...stampFacts(patch, at), session_id: sessionId, deleted_at: null }, deviceId, 'session_id', at);
  return toStateDto(liveRow(db, sessionId)!);
}

/**
 * 理由と根拠を整える。1 行の欄で見せるので、改行を含む空白の並びは 1 つの空白にたたむ。
 * 字数は文字単位で数える（UTF-16 の長さで数えると、絵文字 100 字で上限に当たる）。
 */
function noteOf(v: string | null | undefined, required: boolean): string | null {
  const s = (v ?? '').replace(/\s*[\r\n]+\s*/g, ' ').trim();
  if (!s) {
    if (required) throw new StateInputError(msg('session.status.noteEmpty'));
    return null;
  }
  if (Array.from(s).length > STATE_NOTE_MAX) throw new StateInputError(msg('session.status.noteTooLong', { max: STATE_NOTE_MAX }));
  return s;
}

/**
 * 戻る日。Paused だけが持ち、ほかの状態では渡されても捨てる（捨てる前に形は検査する）。
 * Paused でも任意で、省けば null（日付なし。ホームの「今日」には出ず、一覧の Paused で見る）である（2026-10-13）。
 */
function returnOnOf(status: SessionStatus, v: string | null | undefined): string | null {
  const given = v !== null && v !== undefined && v !== '';
  if (given && !isReturnOn(v)) throw new StateInputError(msg('session.status.returnOnInvalid'));
  return status === 'paused' && given ? v : null;
}

/**
 * 戻る時刻（HH:MM、ローカルの時刻）。Paused だけが持ち、省けば null（その日のうち）。ほかの状態では渡されても捨てる（捨てる前に形は検査する）。
 * 過去かどうかはここでは見ない。時刻を過ぎた提案を画面で確定でき、同期で到着した行も弾かないようにするためで、過去を断るのは MCP の入口だけである。
 */
function returnTimeOf(status: SessionStatus, v: string | null | undefined): string | null {
  const given = v !== null && v !== undefined && v !== '';
  if (given && !isReturnTime(v)) throw new StateInputError(msg('session.status.returnTimeInvalid', { value: v }));
  return status === 'paused' && given ? v : null;
}

/**
 * 状態の入力の検査と整形を、書く前に 1 か所で済ませる。誤りは StateInputError にする。
 * 提案と MCP の確定は根拠を必須にする（requireNote）。画面の手動の確定は根拠なしでよい。
 */
export function validateStateInput(status: SessionStatus, o: { note?: string | null; returnOn?: string | null; returnTime?: string | null; requireNote: boolean }): { note: string | null; returnOn: string | null; returnTime: string | null } {
  const note = noteOf(o.note, o.requireNote);
  // 時刻の形を先に見る。時刻だけが誤っているときに、日の誤りとして返さない。
  const returnTime = returnTimeOf(status, o.returnTime);
  const returnOn = returnOnOf(status, o.returnOn);
  // 時刻だけでは戻る時点にならない。日付なしの Paused に時刻を黙って捨てると、渡した側は時刻に知らせが来ると思ったままになる。
  if (returnTime !== null && returnOn === null) throw new StateInputError(msg('session.status.returnTimeNeedsDate'));
  return { note, returnOn, returnTime };
}

/** 今の状態。行が無いか論理削除されていれば null（Active）。 */
export function getSessionState(db: Db, sessionId: string): SessionStateDto | null {
  const r = liveRow(db, sessionId);
  return r ? toStateDto(r) : null;
}

/**
 * 状態を書く（会話で選ぶ・手で選ぶ・Active に戻す）。提案は消す。
 * Active に戻しても rejected_at は残す。却下は、そのセッションに新しい発言があるまで効く。
 * 検査はすべて書く前に済ませ、誤りは StateInputError にして何も書かない。
 */
export function setSessionState(db: Db, deviceId: string, sessionId: string, o: { status: SessionStatus | null; note?: string | null; returnOn?: string | null; returnTime?: string | null; setBy: 'user' | 'conversation'; requireNote?: boolean; now?: number }): SessionStateDto {
  const now = o.now ?? Date.now();
  if (o.status === null) return write(db, deviceId, sessionId, { ...NO_STATUS, set_by: o.setBy, set_at: now, ...NO_CANDIDATE });
  const { note, returnOn, returnTime } = validateStateInput(o.status, { note: o.note, returnOn: o.returnOn, returnTime: o.returnTime, requireNote: o.requireNote ?? false });
  const state = write(db, deviceId, sessionId, { status: o.status, note, return_on: returnOn, return_time: returnTime, set_by: o.setBy, set_at: now, ...NO_CANDIDATE });
  settleUnread(db, sessionId, o.status);
  return state;
}

/**
 * 知らせを止める状態（Done、Archived、Paused）にしたら、残っていた未読を消す。
 * その会話はサイドバーから消えるので、残すとホームの未読のバナーから開くまで消せない（2026-10-31）。
 * ここはローカルで付けたときだけ通る。消した未読は同期で到着するので、ほかの PC でも消える（版 67）。
 */
function settleUnread(db: Db, sessionId: string, status: SessionStatus): void {
  if (isQuietStatus(status)) markSeen(db, sessionId);
}

/**
 * 利用者が移した先を書く（sessions/move.ts）。null は移した印を外し、cwd からの自動の振り分けに戻す。
 * 状態と提案の列はそのまま残す。行が無ければ、状態の無い（Active の）行を作る。
 */
export function setSessionPlacement(db: Db, deviceId: string, sessionId: string, projectId: string | null): void {
  write(db, deviceId, sessionId, { project_id: projectId });
}

/**
 * 削除の印を書く（sessions/trash.ts）。null は印を外す（ゴミ箱から戻した復元）。
 * 印を外すときは restored_at に今の時刻を書く。印は明示の復元でしか外れず、ほかの PC はこの時刻が印より新しいときだけ印を外す（sync/apply.ts）。
 * 状態、提案、移した先の列はそのまま残す。戻したときに、消す前の状態のまま戻るためである。
 *
 * 行の updated_at は、今と、ローカルの行の updated_at より 1 だけ後の、遅い方にする。
 * ローカルの行は時計の進んだほかの PC が書いたことがある。クラウドは行ごとの後勝ち（packages/cloud/src/changes.ts）なので、今の時刻で書くと印や復元がその行に負ける。
 */
export function setSessionPinned(db: Db, deviceId: string, sessionId: string, pinned: boolean, now = Date.now()): void {
  const cur = db.prepare('select pinned_at, updated_at from session_states where session_id = ?').get(sessionId) as Pick<StateRow, 'updated_at'> & { pinned_at: number | null } | undefined;
  // 押し直しでは書かない。留めた時刻は並びの順なので、変えると行が動く。
  if ((cur?.pinned_at ?? null) !== null === pinned) return;
  write(db, deviceId, sessionId, { pinned_at: pinned ? now : null }, Math.max(now, (cur?.updated_at ?? 0) + 1));
}

/**
 * ミュート（静かな会話、2026-11-21）を書く。ミュートした会話は未読・OS・スマホの知らせを出さず（live/unread.ts の入口の守り）、サイドバーに載らない。
 * プロジェクトの一覧、検索、get_transcript には残る。押し直しでは書かない。ミュートしたら残っていた未読を消す（settleUnread と同じ理由）。
 * 行の updated_at の決め方はピン留めと同じ（setSessionPinned）。
 */
export function setSessionMuted(db: Db, deviceId: string, sessionId: string, muted: boolean, now = Date.now()): void {
  const cur = db.prepare('select muted_at, updated_at from session_states where session_id = ?').get(sessionId) as Pick<StateRow, 'updated_at' | 'muted_at'> | undefined;
  if ((cur?.muted_at ?? null) !== null === muted) return;
  write(db, deviceId, sessionId, { muted_at: muted ? now : null }, Math.max(now, (cur?.updated_at ?? 0) + 1));
  if (muted) markSeen(db, sessionId);
}

/** ミュートした会話か。行が無ければ false。 */
export function isSessionMuted(db: Db, sessionId: string): boolean {
  const r = db.prepare('select muted_at from session_states where session_id = ? and deleted_at is null').get(sessionId) as { muted_at: number | null } | undefined;
  return (r?.muted_at ?? null) !== null;
}

/**
 * 完了までスヌーズ（2026-11-30）を書く。スヌーズ中の会話は、ミュートと同じく未読・OS・スマホの知らせを出さず（live/unread.ts の入口の守り）、サイドバーに載らない。
 * ミュートとの違いは戻ることである。ターンが本体の作業中か裏だけから、入力待ちか休みに移ったとき、live/snoozeWake.ts が印を消して未読を 1 つ積む。
 * 押し直しでは書かない。スヌーズしたら残っていた未読を消す（setSessionMuted と同じ理由）。行の updated_at の決め方もミュートと同じ。
 */
export function setSessionSnoozed(db: Db, deviceId: string, sessionId: string, snoozed: boolean, now = Date.now()): void {
  const cur = db.prepare('select snoozed_at, updated_at from session_states where session_id = ?').get(sessionId) as Pick<StateRow, 'updated_at' | 'snoozed_at'> | undefined;
  if ((cur?.snoozed_at ?? null) !== null === snoozed) return;
  write(db, deviceId, sessionId, { snoozed_at: snoozed ? now : null }, Math.max(now, (cur?.updated_at ?? 0) + 1));
  if (snoozed) markSeen(db, sessionId);
}

/** スヌーズ中の会話か。行が無ければ false。 */
export function isSessionSnoozed(db: Db, sessionId: string): boolean {
  const r = db.prepare('select snoozed_at from session_states where session_id = ? and deleted_at is null').get(sessionId) as { snoozed_at: number | null } | undefined;
  return (r?.snoozed_at ?? null) !== null;
}

/** 知らせを出さない会話か。ミュートかスヌーズのどちらか。 */
export function isSessionSilenced(db: Db, sessionId: string): boolean {
  return isSessionMuted(db, sessionId) || isSessionSnoozed(db, sessionId);
}

export function setSessionTrashed(db: Db, deviceId: string, sessionId: string, at: number | null, now = Date.now()): void {
  const cur = db.prepare('select trashed_at, restored_at, updated_at from session_states where session_id = ?').get(sessionId) as Pick<StateRow, 'trashed_at' | 'restored_at' | 'updated_at'> | undefined;
  const rowAt = Math.max(now, (cur?.updated_at ?? 0) + 1);
  if (at !== null) {
    // 印は前の復元より後にする。取り込み（sync/apply.ts）は、restored_at 以下の印を古い印として外すからである。
    write(db, deviceId, sessionId, { trashed_at: Math.max(at, (cur?.restored_at ?? 0) + 1) }, rowAt);
    return;
  }
  // 印の時刻は消した PC の時計なので、この PC の今より先のことがある。復元の時刻は必ず印より後にする。
  write(db, deviceId, sessionId, { trashed_at: null, restored_at: Math.max(now, (cur?.trashed_at ?? 0) + 1) }, rowAt);
}

/**
 * 止まったセッションを自動で Done にする（sessions/autoDone.ts）。書いたら true。
 * 利用者が決めたものではないので set_by は import にする。新しい値を足すと、上げていない PC が同期で受け取った行を CHECK で弾くためである。
 * 書く直前に読み直し、状態が付いた、Paused の提案が出た、却下されたものは書かない。対象を引いてから書くまでの間に、利用者が触ったときのためである。
 */
export function markAutoDone(db: Db, deviceId: string, sessionId: string, now = Date.now()): boolean {
  const cur = liveRow(db, sessionId);
  if (cur && (cur.status !== null || cur.rejected_at !== null || visibleCandidate(cur)?.status === 'paused')) return false;
  write(db, deviceId, sessionId, { status: 'done', note: null, return_on: null, return_time: null, set_by: 'import', set_at: now, ...NO_CANDIDATE });
  return true;
}

/**
 * 放っておかれた提案を片付ける（2026-10-13 の決定、知らせの 9d）。
 * 提案から CANDIDATE_EXPIRE_DAYS 日たった Done の提案は、提案の理由のまま Done にする。利用者が決めたものではないので set_by は import にする（自動の Done と同じ印）。
 * 同じだけたった Paused の提案は、戻る日の当てが外れているので消し、却下と同じく rejected_at を刻む（新しい発言までは出し直さない）。
 * 対象は、この端末が持つ（home_device）セッションだけである。他の端末のものは、その端末に任せる（自動の Done と同じ）。
 * 状態が付いていて見えない提案は触らない。
 */
export function expireCandidates(db: Db, deviceId: string, now = Date.now()): { confirmed: string[]; dropped: string[] } {
  const rows = db.prepare(`
    select st.* from session_states st
    join sessions s on s.id = st.session_id and s.deleted_at is null and s.home_device = ?
    where st.deleted_at is null and st.status is null and st.candidate_at is not null and st.candidate_at <= ?
    order by st.candidate_at, st.session_id
  `).all(deviceId, now - CANDIDATE_EXPIRE_DAYS * 86_400_000) as StateRow[];
  const confirmed: string[] = [];
  const dropped: string[] = [];
  for (const r of rows) {
    const cand = visibleCandidate(r);
    if (!cand || !candidateExpired(cand.at, now)) continue;
    if (cand.status === 'done') {
      write(db, deviceId, r.session_id, { status: 'done', note: cand.note, return_on: null, return_time: null, set_by: 'import', set_at: now, ...NO_CANDIDATE });
      confirmed.push(r.session_id);
    } else {
      write(db, deviceId, r.session_id, { ...NO_CANDIDATE, rejected_at: now });
      dropped.push(r.session_id);
    }
  }
  return { confirmed, dropped };
}

export type ProposeStateOutcome = 'proposed' | 'set' | 'rejected_before' | 'already_set';

/**
 * 提案する。状態にはしない（状態にするのは利用者か、会話で利用者が選んだときだけ）。
 * 状態が付いていれば、同じでも違っても書かずに already_set を返す。読むときに状態を正とするので、書いても見えない提案になる。
 * 却下されていれば rejected_before を返す。提案があるところへの提案は上書きする（新しい発言の時点で前の提案は消えているので、残るのは同じターンの出し直しだけである）。
 */
export function proposeSessionState(db: Db, deviceId: string, sessionId: string, o: { status: 'paused' | 'done'; note: string; returnOn: string | null; returnTime?: string | null; source: CandidateSource; wakeOn?: WakeOn | null; now?: number }): { state: SessionStateDto; outcome: Exclude<ProposeStateOutcome, 'set'> } {
  const { note, returnOn, returnTime } = validateStateInput(o.status, { note: o.note, returnOn: o.returnOn, returnTime: o.returnTime, requireNote: true });
  const cur = liveRow(db, sessionId);
  if (cur && cur.status !== null) return { state: toStateDto(cur), outcome: 'already_set' };
  if (cur && cur.rejected_at !== null) return { state: toStateDto(cur), outcome: 'rejected_before' };
  const at = o.now ?? Date.now();
  const state = write(db, deviceId, sessionId, { candidate_status: o.status, candidate_note: note, candidate_return_on: returnOn, candidate_return_time: returnTime, candidate_source: o.source, candidate_at: at, candidate_wake_on: o.status === 'paused' && o.wakeOn ? wakeOnJson(o.wakeOn, at) : null });
  return { state, outcome: 'proposed' };
}

/**
 * 提案を確定する。提案の中身を状態にコピー、set_by を user にする。
 * 日を変えたときだけ returnOn を渡す。Done の提案では戻る日を持たないので捨てる。
 * 日を変えたら、時刻は一緒に渡されたものにする（渡されなければ時刻なし）。前の日の時刻を新しい日へ持ち越さない。
 */
export function confirmSessionState(db: Db, deviceId: string, sessionId: string, o: { returnOn?: string; returnTime?: string; now?: number } = {}): { state: SessionStateDto; result: 'confirmed' | 'not_candidate' } {
  const cur = liveRow(db, sessionId);
  const cand = cur ? visibleCandidate(cur) : null;
  if (!cur || !cand) return { state: cur ? toStateDto(cur) : NO_STATE, result: 'not_candidate' };
  const status = cand.status;
  const returnTime = returnTimeOf(status, o.returnOn !== undefined ? o.returnTime : cand.returnTime);
  const returnOn = returnOnOf(status, o.returnOn ?? cand.returnOn);
  const state = write(db, deviceId, sessionId, { status, note: cand.note, return_on: returnOn, return_time: returnTime, set_by: 'user', set_at: o.now ?? Date.now(), ...NO_CANDIDATE });
  settleUnread(db, sessionId, status);
  return { state, result: 'confirmed' };
}

/** 提案を却下する。提案を消して rejected_at に今の時刻を刻む。 */
export function rejectSessionState(db: Db, deviceId: string, sessionId: string, now = Date.now()): { state: SessionStateDto; result: 'rejected' | 'not_candidate' } {
  const cur = liveRow(db, sessionId);
  if (!cur || !visibleCandidate(cur)) return { state: cur ? toStateDto(cur) : NO_STATE, result: 'not_candidate' };
  return { state: write(db, deviceId, sessionId, { ...NO_CANDIDATE, rejected_at: now }), result: 'rejected' };
}

/**
 * 状態（status・note・return_on・return_time・set_by・set_at）を外すか。resume した後の発言だけで外す。
 * 発言が set_at より後で、かつ、その発言を出したプロセスが set_at より後に起動したものであるときに限る。
 * 同じプロセスの続きの発言では外さない。会話で Paused を選んだ直後の一言で外れてしまう。
 * 起動時刻が取れないときも外さない。利用者の目に見えない所で消えるより、残る方が害が小さい。
 * 起動時刻は引くのに手間がかかるので、発言が set_at より後のときだけ引く。
 */
function stateClears(cur: StateRow, promptTs: number, processStartOf: () => number | null): boolean {
  if (cur.status === null) return false;
  const setAt = cur.set_at ?? 0;
  if (promptTs <= setAt) return false;
  const started = processStartOf();
  return started !== null && started > setAt;
}

/**
 * 提案を出した時に動いていた run が、人のいない起動（予定や出来事、別の会話。launch_params の launchedBy）だったか。
 * そうした run の区切りの提案は、人が見る前に出たものなので、あとから来た人の一言で消すと、人は一度も見られない（2026-11-21、予定から起動した会話で Done の提案が消えた）。
 * 見るのは提案の時刻までに始まった最後の run で、そのあと人が再開した run の提案は今までどおり消す。読めない指定は人の起動とみなす。
 */
function candidateFromUnattendedRun(db: Db, sessionId: string, candidateAt: number): boolean {
  const r = db.prepare('select launch_params from runs where session_id = ? and deleted_at is null and started_at <= ? order by started_at desc, id desc limit 1').get(sessionId, candidateAt) as { launch_params: string | null } | undefined;
  try {
    return isLaunchedBy((JSON.parse(r?.launch_params ?? 'null') as { launchedBy?: unknown } | null)?.launchedBy);
  } catch {
    return false;
  }
}

/**
 * 利用者の新しい発言（promptTs）で、古くなったものを外す。何か外したら true を返す。
 * 状態は resume した後の発言だけで外す（stateClears）。
 * 提案と却下の印は、発言がそれぞれの時刻より後なら外す。会話を続けたら前の提案は古く、却下の後に続けたらまた提案を出してよい。
 * ただし、人のいない起動の run で出した提案は、発言では外さない（candidateFromUnattendedRun）。次の提案か、人の判断（選ぶ・却下）で置き換わる。
 * 状態が無いときの set_at（Active に戻した時刻）は比べない。
 * 外すものが何も無ければ書かない。発言は数が多いので、毎回書くと D1 の無料枠を食う。
 */
export function clearOnNewPrompt(db: Db, deviceId: string, sessionId: string, promptTs: number, processStartOf: () => number | null): boolean {
  const cur = liveRow(db, sessionId);
  if (!cur) return false;
  const patch: Partial<StateRow> = {};
  if (stateClears(cur, promptTs, processStartOf)) Object.assign(patch, NO_STATUS);
  if (cur.candidate_at !== null && promptTs > cur.candidate_at && !candidateFromUnattendedRun(db, sessionId, cur.candidate_at)) Object.assign(patch, NO_CANDIDATE);
  if (cur.rejected_at !== null && promptTs > cur.rejected_at) patch.rejected_at = null;
  if (Object.keys(patch).length === 0) return false;
  write(db, deviceId, sessionId, patch);
  return true;
}
