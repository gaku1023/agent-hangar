import { APP_NOTICE_ID, limitKindText, notifyRulesOf, limitReset, limitResetGrace, newId, permissionNoticeText, quietLive, resetAtText, stopReasonOf, type LimitKind, type LiveSessionDto, type OsNoticeDto, type OsNoticeFeedDto, type SessionDto, type Translate } from '@agent-hangar/shared';
import { touchRow } from '../db/notify.ts';
import type { Db } from '../db/open.ts';
import { getSession } from '../db/queries.ts';
import type { GetLanguage } from '../i18n/language.ts';
import { translatorOf } from '../i18n/message.ts';
import { onAppNotice } from '../live/appNotice.ts';
import { onUnreadReady } from '../live/unread.ts';
import { Pacer } from '../platform/pacer.ts';

/**
 * デスクトップ通知のきっかけをサーバに置く（2026-10-12、0.5.0）。
 *
 * これまではページ（UI の mediator/live.ts の liveStep）が入力待ちの出入りを見て、Rust 側の notify_waiting を呼んでいた。
 * 0.3.0-rc.4 の VM の確かめで、Hangar を別のアプリの裏に置いたまま問いを約 7 秒おきに出すと、4 分のあいだページが入力待ちの出入りに反応せず、通知が 3 回出なかった。
 * 前に出すと追いついたので、背面の WebView の JS が止まっていたとみる（macOS の backgroundThrottling を throttle にしても、ウィンドウが隠れると WebKit はページを止めうる）。
 * そこで、通知にする出来事はサーバが決めて並べ（OsNoticeFeed）、Rust 側が `GET /api/notify/feed` で読みに来て OS へ渡す。
 * サーバも Rust 側も背面で止まらないので、ページが止まっていても、入力待ちになったら通知が 1 回出る。
 * ページは、デスクトップでは入力待ちの通知を呼ばない（呼ぶと 2 回出る）。ブラウザでは今までどおりページが出す。
 */

/** 並べておく件数の上限。Rust 側は 1 秒もかけずに読み終えるので、少しあれば足りる。 */
const FEED_MAX = 100;

/** 通知の並び。サーバの起動ごとに boot を変える。 */
export class OsNoticeFeed {
  readonly boot = newId();
  private seq = 0;
  private items: OsNoticeDto[] = [];
  private waiters = new Set<() => void>();
  private closed = false;

  constructor(private readonly max = FEED_MAX) {}

  /** 待っている読み手を全部返す。サーバを閉じるときに呼ぶ。開いたままの要求が、待ち受けを閉じるのを遅らせないためである。 */
  close(): void {
    this.closed = true;
    for (const w of [...this.waiters]) w();
  }

  push(n: Omit<OsNoticeDto, 'seq'>): void {
    this.seq += 1;
    this.items.push({ ...n, seq: this.seq });
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max);
    for (const w of [...this.waiters]) w();
  }

  /**
   * after より後の通知。boot が違う（サーバが再起動された）か、after が今の番号の外なら、今の番号だけを返す。
   * Rust 側は返った seq を覚えて、次からその続きを読む。起動の前に並んだものは出さない。
   */
  read(after: number, boot: string | null): OsNoticeFeedDto {
    if (boot !== this.boot || after < 0 || after > this.seq) return { boot: this.boot, seq: this.seq, items: [] };
    return { boot: this.boot, seq: this.seq, items: this.items.filter((i) => i.seq > after) };
  }

  /** read と同じだが、続きがまだ無ければ、到着するか ms が過ぎるまで待つ（長いポーリング）。 */
  async wait(after: number, boot: string | null, ms: number): Promise<OsNoticeFeedDto> {
    const first = this.read(after, boot);
    if (this.closed || ms <= 0 || first.items.length > 0 || boot !== this.boot || after < 0 || after > this.seq) return first;
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      this.waiters.add(done);
    });
    return this.read(after, boot);
  }
}

export type StopNoticeDeps = {
  db: Db;
  deviceId: string;
  /** いまの実行中の一覧（agent/liveHub.ts の LiveHub.current、許可の中身を足したもの）。 */
  live: () => LiveSessionDto[];
  language: GetLanguage;
  feed: Pick<OsNoticeFeed, 'push'>;
  /** いまの設定。知らせ方の決まり（whileFocused と merge）を notifyRulesOf で読む。省けば既定。 */
  settings?: () => Parameters<typeof notifyRulesOf>[0];
  /** Claude のセッションの id から、使用量を数えるアカウントの id（usage/accountOf.ts）。 */
  accountOf: (providerSessionId: string) => string;
  now?: () => number;
  /** 許可待ちになってから、許可の中身（hook）を待つ長さ。 */
  permissionWaitMs?: number;
  /** 問いの文の無いまま知らせてから、問いの文を待つ長さ。Rust 側の預け（notify::hold の 2 秒）より長くする。 */
  bareSettleMs?: number;
  /**
   * その会話の許可待ちの知らせを、統括が保留しているか（orchestrator/feed.ts の held、15 秒の猶予）。
   * 真の間は知らせず、知らせる前のまま残す。猶予の間に待ちが消えれば知らせない。省けば保留しない。
   */
  held?: (sessionId: string) => boolean;
  /**
   * 使用制限のリセットの後の自動の続き（sessions/limitResume.ts、設定の limitAutoResume）が入りか。
   * 真の間は、Active の Claude Code の会話のリセット済みを知らせない。自動の続きが送り、送れなかったときはそちらが知らせる。省けば切。
   */
  autoResume?: () => boolean;
};

/**
 * hook と登録のどちらが先に到着するかは決まらない。hook を持つ run では、ふつう 0.5 秒の読み直しの間に到着する。
 * 待つのは中身の無い許可待ちだけで、その分だけ通知が遅れる（hook を持たない外部ターミナルの run）。
 */
export const PERMISSION_WAIT_MS = 800;
const BARE_SETTLE_MS = 5000;

/**
 * merge（返答と入力待ちを 1 通にまとめる）で、notify_user の OS の通知の後に来る入力待ちを同じ 1 通とみなす長さ。
 * notify_user の done と ask は、ターンを抜けるまで保留（live/unreadHold.ts）、抜けた登録の変わり目で積む。
 * 入力待ちの監視（watchWaiting）は同じ変わり目の後に回るので、ふつうは同じ瞬間に並ぶ。
 * progress のように保留せずに積んだものの後で入力待ちになる場合のために、幅を残す。
 * 長すぎると、続けて別の用事で入力待ちになったものを落とす。10 秒に置く。
 */
export const MERGE_WINDOW_MS = 10_000;

/**
 * 入力待ちの 1 回。new は知らせる前、bare は問いの文の無いまま知らせて問いの文を待っている、done は知らせ終えた。
 * 入力待ちを抜けたら消す。
 */
type Episode = { since: number; phase: 'new' | 'bare' | 'done' };

type LimitRow = { session_id: string; provider_session_id: string; kind: LimitKind; resets_at: number; auto: number; hit_at: number };

/** 使用制限の覚えを捨てるまでの長さ。リセットから 1 日経ったものは、もう同じ時刻では当たらない。 */
const LIMIT_KEY_TTL_MS = 86_400_000;
/**
 * 使用制限とリセット済みを知らせるのは、その出来事がこの長さの内に起きたときだけにする。
 * 初めての索引や索引の作り直しでは、昔の行が起動の後に現れる。それを今の出来事として知らせないためである。
 */
const LIMIT_FRESH_MS = 10 * 60_000;

/**
 * 通知にする出来事を監視する。登録が変わったときと、短い周期で tick を呼ぶ。
 * - 入力待ちになった：1 回だけ知らせる。問いの文があればそれを、無ければ印（bare）を付けて代わりの文を出し、問いの文が到着したらもう 1 回知らせる（Rust 側が 1 回にまとめる）。
 * - 許可待ちになった：Rust 側に保留させず（bare を付けず）、許可の中身（ツールと命令）で知らせる。
 * - 使用制限に当たった：アカウントとリセットの時刻ごとに 1 通。同じアカウントの会話はまとめて止まるからである。
 * - リセットから猶予を過ぎても続かない：SessionDto の limit.reset が変わるので行を配り直し、Active のものはリセット済みとして知らせる。
 * 最初の tick は、そのとき既にある入力待ちと使用制限を覚えるだけで知らせない。サーバを再起動する前に知らせ終えているからである。
 * Done、Archived、Paused にしたものは、付けた後に動き出すまで、入力待ちでも知らせない（shared の quietLive）。
 */
export class StopNoticeWatch {
  private episodes = new Map<string, Episode>();
  private limitKeys = new Map<string, number>();
  private resetKeys = new Map<string, number>();
  /** 会話ごとの、notify_user の OS の通知を積んだ時刻（merge の判定）。 */
  private unreadAt = new Map<string, number>();
  private primed = false;
  private readonly tr: Translate;

  constructor(private readonly deps: StopNoticeDeps) {
    this.tr = translatorOf(deps.language);
  }

  /**
   * 知らせる前の入力待ち（許可の中身を待っている）か、問いの文を待っている入力待ちがあるか。
   * これがある間だけ、短い周期で見る（paceNotices）。
   */
  pending(): boolean {
    for (const ep of this.episodes.values()) if (ep.phase !== 'done') return true;
    return false;
  }

  /**
   * notify_user の知らせを購読し、出し先に os があるものを OS の通知の並びへ積む（kind unread）。
   * 聞くのはターンの終わりまで保留した後の知らせ（live/unreadHold.ts の UnreadHold が流す onUnreadReady）である。
   * 入力待ちとは別の kind なので、Rust 側は別の枠に入れ、同じ会話の入力待ちの通知を置き換えない。戻り値を呼ぶと外す。
   */
  subscribeUnread(): () => void {
    return onUnreadReady((sessionId, text, _count, sent) => {
      if (!sent.includes('os')) return;
      const now = this.deps.now?.() ?? Date.now();
      const s = this.session(this.deps.live(), sessionId, now);
      if (!s) return;
      const rules = notifyRulesOf(this.deps.settings?.() ?? {});
      this.unreadAt.set(s.id, now);
      // evenInFront は、ウィンドウが前でも出す印。知らない古い Rust 側は読み捨てるので、付けても壊れない。
      this.deps.feed.push({ kind: 'unread', sessionId: s.id, title: this.titleOf(s), body: text, bare: false, evenInFront: rules.whileFocused });
    });
  }

  /**
   * セッションに紐づかない知らせ（live/appNotice.ts の notifyApp）のうち、出し先に os があるものを OS の通知の並びへ積む。
   * kind は unread で、sessionId は APP_NOTICE_ID である。押したときに開くのは、今の Rust 側ではアプリの前面までである。戻り値を呼ぶと外す。
   */
  subscribeAppNotice(): () => void {
    return onAppNotice((n) => {
      if (!n.sent.includes('os')) return;
      const rules = notifyRulesOf(this.deps.settings?.() ?? {});
      this.deps.feed.push({ kind: 'unread', sessionId: APP_NOTICE_ID, title: this.tr('sync.configNotice.title'), body: n.text, bare: false, evenInFront: rules.whileFocused });
    });
  }

  tick(): void {
    const now = this.deps.now?.() ?? Date.now();
    const live = this.deps.live();
    const primed = this.primed;
    this.primed = true;
    this.watchWaiting(live, now, primed);
    this.watchLimits(live, now, primed);
  }

  /** 実行中の一覧の 1 行の会話の id。agent の無い行は Claude である。 */
  private idOf(l: Pick<LiveSessionDto, 'sessionId' | 'agent'>): string | null {
    const r = this.deps.db.prepare('select id from sessions where provider = ? and provider_session_id = ? and deleted_at is null').get(l.agent ?? 'claude-code', l.sessionId) as { id: string } | undefined;
    return r?.id ?? null;
  }

  private session(live: LiveSessionDto[], id: string, now: number): SessionDto | null {
    return getSession(this.deps.db, live, id, { deviceId: this.deps.deviceId, now: () => now });
  }

  private titleOf(s: SessionDto): string {
    return s.name ?? this.tr('common.label.noName');
  }

  private watchWaiting(live: LiveSessionDto[], now: number, primed: boolean): void {
    const waiting = new Set<string>();
    const permissionWait = this.deps.permissionWaitMs ?? PERMISSION_WAIT_MS;
    const settle = this.deps.bareSettleMs ?? BARE_SETTLE_MS;
    for (const l of live) {
      if (l.status !== 'waiting') continue;
      waiting.add(l.sessionId);
      let ep = this.episodes.get(l.sessionId);
      if (!ep) {
        ep = { since: now, phase: primed ? 'new' : 'done' };
        this.episodes.set(l.sessionId, ep);
      }
      if (ep.phase === 'done') continue;
      const id = this.idOf(l);
      const s = id ? this.session(live, id, now) : null;
      // ミュートした会話（静かな会話）とスヌーズ中の会話は、入力待ちも許可待ちも知らせない。
      if (!s || (s.mutedAt ?? null) !== null || (s.snoozedAt ?? null) !== null || quietLive(s.live, s.state?.status, s.woke) !== 'waiting') { ep.phase = 'done'; continue; }
      const question = s.activity?.question ?? null;
      const push = (body: string, bare: boolean) => this.deps.feed.push({ kind: 'waiting', sessionId: s.id, title: this.titleOf(s), body, bare });
      if (ep.phase === 'bare') {
        if (question) { push(question, false); ep.phase = 'done'; } else if (now - ep.since >= settle) ep.phase = 'done';
        continue;
      }
      if (stopReasonOf(s) === 'permission') {
        if (this.heldNow(s.id)) continue;
        if (!s.permission && now - ep.since < permissionWait) continue;
        push(permissionNoticeText(this.tr, s.permission ?? null), false);
        ep.phase = 'done';
        continue;
      }
      // merge：同じ会話の notify_user の OS の通知の直後なら、本文の方が中身があるので、入力待ちの通知は積まない。
      // done と ask の保留は、登録の変わり目でこの監視より先に出す（boot/runs.ts の並び）ので、ここで重なりが分かる。
      if (this.merged(s.id, now)) { ep.phase = 'done'; continue; }
      if (question) { push(question, false); ep.phase = 'done'; } else { push(this.tr('home.card.noQuestion'), true); ep.phase = 'bare'; }
    }
    for (const id of [...this.episodes.keys()]) if (!waiting.has(id)) this.episodes.delete(id);
  }

  /** 統括が保留しているか。読めなければ保留しない（知らせる側に倒す）。 */
  private heldNow(sessionId: string): boolean {
    try { return this.deps.held?.(sessionId) === true; } catch { return false; }
  }

  private merged(sessionId: string, now: number): boolean {
    for (const [id, at] of this.unreadAt) if (now - at > MERGE_WINDOW_MS) this.unreadAt.delete(id);
    const at = this.unreadAt.get(sessionId);
    return at !== undefined && now - at <= MERGE_WINDOW_MS && notifyRulesOf(this.deps.settings?.() ?? {}).merge;
  }

  private watchLimits(live: LiveSessionDto[], now: number, primed: boolean): void {
    for (const m of [this.limitKeys, this.resetKeys]) for (const [k, at] of m) if (now - at > LIMIT_KEY_TTL_MS) m.delete(k);
    const liveOf = new Map(live.map((l) => [l.sessionId, l]));
    const rows = this.deps.db.prepare(`select l.session_id, s.provider_session_id, l.kind, l.resets_at, l.auto, l.hit_at from session_limits l
      join sessions s on s.id = l.session_id and s.deleted_at is null order by l.hit_at, l.session_id`).all() as LimitRow[];
    const hits = new Map<string, LimitRow[]>();
    for (const r of rows) {
      const l = liveOf.get(r.provider_session_id);
      if (!l) continue;
      const key = `${this.deps.accountOf(r.provider_session_id)}|${r.resets_at}`;
      if (!this.limitKeys.has(key)) hits.set(key, [...(hits.get(key) ?? []), r]);
      const resetKey = `${r.session_id}|${r.resets_at}`;
      if (!limitReset(r.resets_at, now, r.auto === 1) || this.resetKeys.has(resetKey)) continue;
      this.resetKeys.set(resetKey, r.resets_at);
      if (!primed) continue;
      // 猶予を過ぎたので、limit.reset を真にして配り直す（要対応に上がる）。
      touchRow(this.deps.db, 'sessions', r.session_id);
      if (l.status !== 'idle' || now - (r.resets_at + limitResetGrace(r.auto === 1)) > LIMIT_FRESH_MS) continue;
      const s = this.session(live, r.session_id, now);
      // 区切りを付けたものは、この後に自動の停止が止める。知らせるのは Active のものだけである。
      if (s && s.state?.status == null && !(this.deps.autoResume?.() === true && s.provider === 'claude-code')) this.deps.feed.push({ kind: 'waiting', sessionId: s.id, title: this.titleOf(s), body: this.tr('stop.notify.reset'), bare: false });
    }
    for (const [key, rs] of hits) {
      this.limitKeys.set(key, rs[0]!.resets_at);
      if (!primed || rs.every((r) => now - r.hit_at > LIMIT_FRESH_MS)) continue;
      const sessions = rs.map((r) => this.session(live, r.session_id, now)).filter((s): s is SessionDto => s !== null && s.state?.status !== 'done' && s.state?.status !== 'archived');
      const first = sessions[0];
      if (!first) continue;
      const r = rs[0]!;
      const time = resetAtText(this.tr, r.resets_at, now);
      const title = r.kind === 'other' ? this.tr('stop.state.limit') : this.tr('stop.notify.limitTitle', { kind: limitKindText(this.tr, r.kind) });
      const body = sessions.length === 1 ? this.tr('stop.notify.limitOne', { name: this.titleOf(first), time }) : this.tr('stop.notify.limitMany', { n: sessions.length, time });
      this.deps.feed.push({ kind: 'limit', sessionId: first.id, title, body, bare: false });
    }
  }
}

/** 待っているもの（StopNoticeWatch.pending）がある間の、知らせの監視の間隔。 */
export const NOTICE_POLL_MS = 500;
/**
 * 待っているものが無い間の間隔。
 * この周期が検出するのは、使用制限の行が索引から受信したことと、リセットの時刻を過ぎたことだけである。どちらも数秒の遅れは差し支えない。
 * 入力待ちになったことは、登録が変わったとき（onLiveChange）にその場で見る。
 */
export const NOTICE_IDLE_MS = 5000;

/**
 * 知らせの監視（StopNoticeWatch）の回し方（2026-10-14、0.6.1）。
 * 0.6.0 までは 500 ミリ秒ごとに見ていて、待機中も使用制限の表を毎回読んでいた。
 * 待っているものがある間だけ NOTICE_POLL_MS ごとに見て、無い間は NOTICE_IDLE_MS ごとに見る。
 * 登録が変わったら onLiveChange でその場で見て、待つものができたら次の回を短い周期に繰り上げる。
 * tick が投げても周期は止めない。
 */
export function paceNotices(watch: Pick<StopNoticeWatch, 'tick' | 'pending'>, o: { onError?: (e: unknown) => void } = {}): { start(): void; stop(): void; onLiveChange(): void } {
  const onError = o.onError ?? ((e: unknown) => console.error('[notify]', e instanceof Error ? e.message : e));
  const tick = (): void => { try { watch.tick(); } catch (e) { onError(e); } };
  const pacer = new Pacer({ run: tick, fastMs: NOTICE_POLL_MS, slowMs: NOTICE_IDLE_MS, fast: () => watch.pending(), onError });
  return {
    start: () => pacer.start(),
    stop: () => pacer.stop(),
    onLiveChange: () => { tick(); pacer.kick(); },
  };
}
