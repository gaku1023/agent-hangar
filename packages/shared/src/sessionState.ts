import type { WakeOn } from './eventTrigger.ts';
/**
 * セッションの状態（Active・Paused・Done・Archived）と Claude の提案。
 * 設計は docs/superpowers/specs/2026-10-01-session-status-design.md と 2026-10-02-unmarked-to-active-design.md。サーバと UI が同じ型と日付の数え方を使う。
 * Active（既定）は status の null で表し、値としては持たない。動いているかどうかは状態ではなく動きである。
 * 戻る時点は、日付（returnOn）と、任意の時刻（returnTime、HH:MM）で持つ。どちらもローカルの暦と時計で読む。時刻が無ければ「その日のうち」である。
 */
export type SessionStatus = 'paused' | 'done' | 'archived';
/** 誰が付けたか。user は hangar の画面で選んだもの、conversation は会話の中で利用者が選んだもの、import は導入時の一括。 */
export type StateSetBy = 'user' | 'conversation' | 'import';
/** 提案の出どころ。会話の中、事後の要約。exit は取りやめた claude.zsh の問いの名残で、いまは書き手がいない（v14 を切るときに CHECK ごと落とす）。 */
export type CandidateSource = 'in_session' | 'exit' | 'post_hoc';
/**
 * wakeOn は、Paused の提案に添えた起動する条件（#563）。
 * 無ければ持たない。
 */
/**
 * リマインダーの時刻が来たときの動き（2026-12-01 の利用者の決定）。
 * resume は、時刻が来たら hangar が「今すぐ試す」と同じ再開を自動で行う。notify は、行を出すだけで会話は止めたままにする（これまでの動き）。
 * Paused の状態と提案だけが持つ。ほかの状態では項目ごと無く、この項目を知らない古いサーバも返さない（undefined）ので、読む側は notify として読む。
 */
export type OnReminder = 'resume' | 'notify';
export function isOnReminder(v: unknown): v is OnReminder {
  return v === 'resume' || v === 'notify';
}
export type SessionCandidateDto = { status: 'paused' | 'done'; note: string | null; returnOn: string | null; returnTime: string | null; source: CandidateSource; at: number; wakeOn?: WakeOn; /** Paused の提案だけが持つ。 */ onReminder?: OnReminder | null };
export type SessionStateDto = { status: SessionStatus | null; note: string | null; returnOn: string | null; returnTime: string | null; setBy: StateSetBy | null; setAt: number | null; candidate: SessionCandidateDto | null; /** Paused のときだけ持つ。それ以外は項目ごと無い。 */ onReminder?: OnReminder | null };
/** 理由と根拠の上限。字数は文字単位（Array.from）で数える。 */
export const STATE_NOTE_MAX = 200;
/**
 * 提案を放っておける日数だった値（2026-10-13 の決定、知らせの 9d）。
 * サーバの期限での確定と破棄は 2026-11-30 に廃止し、提案は会話が止まったときに 1 回だけ精算する（server の sessions/autoDone.ts）。
 * 画面の「確認待ち」の表示（candidateDaysLeft）がまだ使うので残す。その表示を外したら、これも消す。
 */
export const CANDIDATE_EXPIRE_DAYS = 7;
const CANDIDATE_EXPIRE_MS = CANDIDATE_EXPIRE_DAYS * 86_400_000;

/**
 * Done の提案が自動で確定するまでの残りの日数（切り上げ、0 以上、CANDIDATE_EXPIRE_DAYS 以下）。
 * 画面の now は 30 秒ごとにしか進まない（Root の useNow）ので、到着したばかりの提案では at より手前のことがある。
 * そのまま切り上げると「あと 8 日」になるので、期限の日数で抑える。
 */
export function candidateDaysLeft(at: number, now: number): number {
  return Math.min(CANDIDATE_EXPIRE_DAYS, Math.max(0, Math.ceil((at + CANDIDATE_EXPIRE_MS - now) / 86_400_000)));
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;
const pad = (n: number) => String(n).padStart(2, '0');

/** YYYY-MM-DD を UTC の 0 時の時刻にする。形が違えば NaN。 */
function utcOf(date: string): number {
  const m = DATE_RE.exec(date);
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : Number.NaN;
}
const fmtUtc = (t: number): string => {
  const d = new Date(t);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
};

/** YYYY-MM-DD の形で、暦に実在する日なら true。2 月 30 日のように繰り上がる日は断る。 */
export function isReturnOn(s: string): boolean {
  const t = utcOf(s);
  return Number.isFinite(t) && fmtUtc(t) === s;
}

/** ローカルの暦の日付（YYYY-MM-DD）。 */
export function localDate(now: number): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** YYYY-MM-DD に n 日足した日付。日付どうしの計算なので UTC の 0 時に置いて足し、夏時間の 1 時間に引きずられない。 */
export function addDays(date: string, n: number): string {
  const t = utcOf(date);
  if (!Number.isFinite(t)) throw new Error(`日付の形が違います: ${date}`);
  return fmtUtc(t + n * DAY_MS);
}

/** 戻る日が今日か過ぎていれば、過ぎた日数（今日なら 0）。先なら null。形の違う日付も null にする。 */
export function overdueDays(returnOn: string, now: number): number | null {
  const t = utcOf(returnOn);
  if (!Number.isFinite(t)) return null;
  const days = Math.round((utcOf(localDate(now)) - t) / DAY_MS);
  return days >= 0 ? days : null;
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** HH:MM の形で、00:00〜23:59 なら true。 */
export function isReturnTime(s: string): boolean {
  return TIME_RE.test(s);
}

/** ローカルの時刻（HH:MM）。 */
export function localTime(now: number): string {
  const d = new Date(now);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 戻る日と時刻を、ローカルの時刻として読んだ時点。どちらかの形が違えば NaN。 */
export function returnAtMs(returnOn: string, returnTime: string): number {
  const t = TIME_RE.exec(returnTime);
  if (!t || !isReturnOn(returnOn)) return Number.NaN;
  const [y, m, d] = returnOn.split('-').map(Number);
  return new Date(y!, m! - 1, d!, Number(t[1]), Number(t[2])).getTime();
}

/** 戻る時点を、ローカルのオフセット付きで書く（2026-10-05T13:30+09:00）。どのゾーンで読んだかを相手に残す。形が違えば null。 */
export function returnAtIso(returnOn: string, returnTime: string): string | null {
  const ms = returnAtMs(returnOn, returnTime);
  if (!Number.isFinite(ms)) return null;
  const off = -new Date(ms).getTimezoneOffset();
  const abs = Math.abs(off);
  return `${returnOn}T${returnTime}${off < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** 当日の戻る時刻を過ぎてからの分（切り捨て）。時刻が無い、まだ過ぎていない、日が今日でないときは null。 */
export function returnPastMinutes(returnOn: string, returnTime: string | null, now: number): number | null {
  if (returnTime === null || !isReturnTime(returnTime) || overdueDays(returnOn, now) !== 0) return null;
  const at = returnAtMs(returnOn, returnTime);
  return now >= at ? Math.floor((now - at) / 60_000) : null;
}

/**
 * 戻る時点を過ぎたか。日が過ぎていれば true。当日は、時刻が無ければ朝から true（その日のうち）、時刻があればその時刻から true。
 * 形の違う日付は false にする（overdueDays と同じ）。形の違う時刻は無いものとして読む。
 */
export function returnDue(returnOn: string, returnTime: string | null, now: number): boolean {
  const days = overdueDays(returnOn, now);
  if (days === null) return false;
  if (days > 0 || returnTime === null || !isReturnTime(returnTime)) return true;
  return now >= returnAtMs(returnOn, returnTime);
}

/**
 * 長く動いていない会話を自動で Done にする日数の選択肢（設定の autoDoneIdleDays、2026-10-15 の利用者の決定）。0 はしない。
 * 既定は 7 日。週末をはさんだ作業は残し、hangar を入れる前の履歴や放ったままの会話は 1 週間で Active から外す。
 */
export const AUTO_DONE_IDLE_DAYS = [3, 7, 14, 30, 0] as const;
export type AutoDoneIdleDays = (typeof AUTO_DONE_IDLE_DAYS)[number];
export const DEFAULT_AUTO_DONE_IDLE_DAYS: AutoDoneIdleDays = 7;

export function isAutoDoneIdleDays(v: unknown): v is AutoDoneIdleDays {
  return typeof v === 'number' && (AUTO_DONE_IDLE_DAYS as readonly number[]).includes(v);
}
