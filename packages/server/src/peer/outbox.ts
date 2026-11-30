import {
  E2eOpenError, openPeerAnswer, openPeerResult, PEER_OUTBOX_LIMIT, PeerUnknownEpochError,
  type LiveSessionDto, type PeerKeyring, type PeerLaunchApi, type PeerLaunchRefusal, type PeerLaunchResult, type PeerRoute,
} from '@agent-hangar/shared';
import type { Db } from '../db/open.ts';
import { defaultLanguage, type GetLanguage } from '../i18n/language.ts';
import { acceptsResultFrom, closeSpawn, recordSpawn } from '../sessions/spawns.ts';
import { removePeerLaunchApprovals } from '../sessions/launchApprovals.ts';
import type { Timers } from '../sync/engine.ts';
import { PEER_QUEUE_EXPIRE_MS, PEER_QUEUE_POLL_MS } from './chat/queue.ts';
import { expiredText, goneNotice, heldNotice, PEER_TEXT_MAX, refusalText, resultText, screenExpiredText, screenRefusalText, screenStartedText, stopReasonText } from './text.ts';

/**
 * 呼ぶ側（T7）。別の PC へ置いた頼みの答えと結果を受け取り、呼び出し元の会話へ送り込む。
 *
 * 取り方は 2 つで、どちらも同じ道（sync）を通る。
 * - 常時接続（`{t:'peer', kind:'answer'|'result'}`）で通知を受けたら、すぐ sync を呼ぶ。
 * - 常時接続が切れていても、tick が 30 秒ごとに sync と flush を回す。
 * 取得の口は PeerLaunchApi の形で受け取る。クラウドでも、SSH のトンネルでも、同じ記録（peer_outbox の received_seq）で二重に入れない。
 *
 * 流れは、答え（started なら結び付きを残す、断りと期限切れは文にする）、結果（開いて、受けてよいものだけを保留に積む）、
 * 送り込み（flush）の順である。送り込みは、呼び出し元の状態で分ける（D14）。
 * - 消されている：入力にせず、利用者への通知だけを出す。
 * - ターンの最中（作業中）と、確認（許可、AskUserQuestion などの質問）が出ている間：保留する。止まって確認が閉じたら渡す。
 * - 止められている（実行中の一覧に居ない）：保留したまま、未読と通知で 1 度だけ知らせる。再開して入力を待つようになったら渡す。
 * - 入力を待っている：画面を読み、確認が無く入力欄が空なら、保留している分を 1 通にまとめて入れる。
 *
 * 確認の間に打つと、確認の「その他」の自由入力に入り、利用者の答えの代わりに確定してしまう（v0.20.0-rc で 3 回起きた）。
 * 登録の状態は遅れることがあるので、打つ直前に画面も読む（screenReady）。
 * 画面の都合で打てない知らせは捨てずに保留し続け、打てるようになったら渡す。
 * 画面で止めている間は短い間隔で読み直し、PEER_DELIVERY_NOTICE_MS たっても打てなければ、「質問に答えるか入力欄を空にすると渡す」と 1 度だけ利用者に知らせ、以後は 30 秒ごとの取得と登録の変化で見直す。
 * 数えるのは、登録では入力を待っているのに画面で止めている間だけで、作業中、確認の間、止められている間は数えない（peer/chat/queue.ts の PeerQueue と同じ考え方）。
 * 保留は呼び出し元ごとに PEER_DELIVERY_MAX_PER_CALLER 件までで、超えた古いものは、外したと利用者に知らせてから保留から外し、ログに 1 行ずつ残す。
 * 画面を読んでから打つまでの間（capture と inject の間）に人が打ち始める余地は残る。仕様として受け入れる（PeerQueue も同じ）。
 *
 * 頼みの記録（peer_outbox.state）は requested から started を経て done へ、または refused、expired へ、一方向にだけ進む。
 * 期限と掃除は tick ごとの sweep が受け持つ（peer/approvals.ts の承認待ちと同じ形）。
 * - requested のまま PEER_REQUEST_ANSWER_MS を過ぎた頼みは expired にし、呼び出し元に返す。
 * - started のまま結び付きが消えた頼み（子が消された、切り離した）は done にする。呼び出し元が消えたときは最初の報告を待ち、PEER_OUTBOX_KEEP_MS を過ぎたら done にする。
 * - 終わった頼みの記録と渡し終えた保留は PEER_OUTBOX_KEEP_MS の後に消す。渡せないまま過ぎた保留も、ログに残して外す。
 */

/** 取得の間隔。常時接続が無くても、頼みと結果はこの間隔で到着する。 */
export const PEER_TICK_MS = 30_000;
/** 呼び出し元の取得で、起点から戻して読み直す長さ。読み直しは冪等で、時計の食い違いと取りこぼしを埋める。 */
export const PEER_OUTBOX_OVERLAP_MS = 5_000;
/** 1 回の取得で outbox を続けて読む回数の上限。 */
const OUTBOX_PAGES = 10;
/** 1 件の頼みで、1 回の取得に続けて読む結果のページの上限。 */
const RESULT_PAGES = 50;
const CURSOR_KEY = 'peerOutboxSince';
/** 入力を待っている呼び出し元に、画面の都合（打ちかけ、登録に出ない確認）で打てないまま、この長さがたったら利用者に知らせる。 */
export const PEER_DELIVERY_NOTICE_MS = PEER_QUEUE_EXPIRE_MS;
/** 呼び出し元 1 つに保留できる知らせの件数。超えた古いものは、利用者への知らせに替えて保留から外す。 */
export const PEER_DELIVERY_MAX_PER_CALLER = 50;
/** 画面の都合で打てなかったとき、読み直すまでの間隔。 */
export const PEER_DELIVERY_RECHECK_MS = PEER_QUEUE_POLL_MS;
/**
 * 受け取られた頼みの答えを待てる長さ。過ぎたら expired として呼び出し元に返す。
 * Worker は受け取られない頼みだけを期限切れにするので、受け取ったまま答えない接続先（落ちた、古い版）を待ち続けないためである。
 * 期限は置いた時刻から決まるので、再起動をまたいでも同じである。
 */
export const PEER_REQUEST_ANSWER_MS = 24 * 60 * 60_000;
/** 終わった頼みの記録と、渡し終えた保留を残す長さ。Worker の行の保持（7 日）に揃える。渡せないまま過ぎた保留も外す。 */
export const PEER_OUTBOX_KEEP_MS = 7 * 24 * 60 * 60_000;
/** 保留から外した知らせをログに残すときの長さ。 */
const DROP_LOG_CHARS = 300;

/** 画面から人が頼んだ起動の呼び出し元。会話が無いので空で、答えは画面の通知カードで知らせ、結び付きも結果の保留も作らない。 */
export const SCREEN_CALLER = '';

/** ミュートの子が止まったときの、親への知らせ（enqueueSilent）の request_id の頭。この行は利用者へ知らせず、親が実行中でなければ捨てる。 */
const SILENT_PREFIX = 'silent:';
const isSilent = (d: { request_id: string }): boolean => d.request_id.startsWith(SILENT_PREFIX);
/** 任意の文（enqueueText）の request_id の頭。頼みの記録（peer_outbox）は無く、場面ごとの知らせの文は積むときに決めてある。 */
const TEXT_PREFIX = 'text:';
const isText = (d: { request_id: string }): boolean => d.request_id.startsWith(TEXT_PREFIX);

export type PeerRequestState = 'requested' | 'started' | 'refused' | 'expired' | 'done';

/** 頼みの種類。launch は起動、send と stop は起動した会話への入力と停止（D16）。 */
export type PeerRequestOp = 'launch' | 'send' | 'stop' | 'wake' | 'login' | 'login-code' | 'login-cancel';

export type PeerRequestRow = {
  op: PeerRequestOp;
  request_id: string; to_device: string; caller_session_id: string; state: PeerRequestState;
  child_session_id: string | null; title: string | null; reason: string | null;
  received_seq: number; seen_seq: number; created_at: number; updated_at: number;
  /** 頼みを置いたときに決めた経路。いまは cloud だけ（列は SSH の予備の経路があった名残）。 */
  via: 'cloud';
};

/**
 * 頼みを置いたら、ローカルに記録する（T8 の create_session が、POST /launches の後に呼ぶ）。
 * 記録が無い頼みの答えと結果は読まない。同じ ID なら何もしない。
 */
export function recordPeerRequest(db: Db, o: { requestId: string; to: string; callerSessionId: string; now: number; op?: PeerRequestOp; childSessionId?: string }): void {
  // send と stop は、対象の会話（他の PC で起動した子）の ID も残す。結果は最初の launch の request_id の下に到着するので、ここには答えだけが来る。
  db.prepare('insert into peer_outbox (request_id, to_device, caller_session_id, op, child_session_id, created_at, updated_at, via) values (?, ?, ?, ?, ?, ?, ?, ?) on conflict(request_id) do nothing')
    .run(o.requestId, o.to, o.callerSessionId, o.op ?? 'launch', o.childSessionId ?? null, o.now, o.now, 'cloud');
}

export function getPeerRequest(db: Db, requestId: string): PeerRequestRow | null {
  return (db.prepare('select * from peer_outbox where request_id = ?').get(requestId) as PeerRequestRow | undefined) ?? null;
}

export type PeerOutboxDeps = {
  db: Db;
  /** この PC の ID（頼んだ側）。 */
  deviceId: string;
  /** 取得の口。クラウドに入っていなければ null（取得は何もしない）。 */
  api: () => PeerLaunchApi | null;
  /** 封を開く鍵の束。読めなければ null。 */
  ring: () => PeerKeyring | null;
  /** いまの実行中の一覧（agent/liveHub.ts の LiveHub.current）。 */
  live: () => LiveSessionDto[];
  /**
   * 呼び出し元の会話へ、1 つの入力として貼り、Enter で確定する。配信できなければ false を返すか投げる（保留したまま次に渡す）。
   * 貼る前に noteTurnStart を残すのは、この口の側である（mcp/screenTools.ts の sendToSessionTool と同じ）。
   */
  inject: (sessionId: string, text: string) => Promise<boolean>;
  /**
   * 呼び出し元の画面が、知らせを打ってよい状態か（確認が出ていない、かつ入力欄が空。peer/chat/inputBox.ts の inputReadyFromCapture）。
   * 読めなければ false を返すか投げる（打たずに保留する）。inject の直前に呼ぶ。渡さなければ画面は読まず、登録の状態だけで決める。
   */
  screenReady?: (sessionId: string) => Promise<boolean>;
  /**
   * 利用者への知らせ。sessionId があれば、その会話の未読と OS・スマホの通知（ターンの終わりを待たない ask）にする。
   * null なら、会話が消えているので、OS とスマホの通知だけにする。そのとき anchorSessionId は、通知が開く先（起動した会話）で、無ければ null である。
   */
  notify: (sessionId: string | null, text: string, anchorSessionId?: string | null) => void;
  /** 画面から人が頼んだ起動（SCREEN_CALLER）の答えを、画面の通知カードで知らせる。渡さなければ知らせない。 */
  toast?: (level: 'info' | 'error', message: string) => void;
  /** PC の名前。分からなければ null で、ID をそのまま出す。既定は devices 表。 */
  deviceName?: (deviceId: string) => string | null;
  language?: GetLanguage;
  now?: () => number;
  timers?: Timers;
  intervalMs?: number;
  /** 画面の都合で打てなかったときの読み直しの間隔。既定は PEER_DELIVERY_RECHECK_MS。 */
  recheckMs?: number;
  /** 画面の都合で打てないまま、利用者に知らせるまでの長さ。既定は PEER_DELIVERY_NOTICE_MS。 */
  noticeMs?: number;
};

type Delivery = { id: number; request_id: string; seq: number; caller_session_id: string; text: string; notice_held: string; notice_gone: string; notified: number; created_at: number };

export class PeerOutbox {
  private readonly language: GetLanguage;
  private readonly now: () => number;
  private readonly timers: Timers;
  private chain: Promise<void> = Promise.resolve();
  private queuedSync: Promise<void> | null = null;
  /** 呼び出し元ごとの、入力を待っているのに画面の都合で打てなくなった時刻。打てたか、ほかの状態になれば消す。メモリだけに持つ。 */
  private readonly blockedSince = new Map<string, number>();
  /** 画面の都合で打てなかったときの、読み直しの時計。 */
  private recheck: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: PeerOutboxDeps) {
    this.language = deps.language ?? defaultLanguage;
    this.now = deps.now ?? Date.now;
    this.timers = deps.timers ?? { setTimeout, clearTimeout, setInterval, clearInterval };
  }

  /** 30 秒ごとの取得を始める。戻り値を呼ぶと止める。 */
  start(): () => void {
    const h = this.timers.setInterval(() => { void this.tick(); }, this.deps.intervalMs ?? PEER_TICK_MS);
    return () => {
      this.timers.clearInterval(h);
      if (this.recheck !== null) this.timers.clearTimeout(this.recheck);
      this.recheck = null;
    };
  }

  /** 取得と送り込みを 1 回。どの道も投げない。 */
  async tick(): Promise<void> {
    await this.serial(async () => { this.sweep(); });
    await this.sync();
    await this.flush();
  }

  /**
   * 常時接続で通知を受けたときと、tick から呼ぶ。答えと結果を取って保留に積み、渡せるものを渡す。
   * 待っている取得があれば、それに相乗りする（続けて通知されても 1 回分で済む）。投げない。
   */
  sync(): Promise<void> {
    if (this.queuedSync) return this.queuedSync;
    const p = this.serial(async () => {
      this.queuedSync = null;
      try { await this.syncOnce(); } catch (e) { console.error('[peer] could not read the outbox', e instanceof Error ? e.constructor.name : typeof e); }
      await this.flushOnce();
    });
    this.queuedSync = p;
    return p;
  }

  /** 保留している入力を、呼び出し元の状態に合わせて渡す。実行中の一覧が変わったときにも呼ぶ。投げない。 */
  flush(): Promise<void> {
    return this.serial(() => this.flushOnce());
  }

  private serial(fn: () => Promise<void>): Promise<void> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  // ---- 期限と掃除 ----

  /** 答えの期限を過ぎた頼み、結び付きが消えた頼み、古い記録と保留を片付ける。投げない。 */
  private sweep(): void {
    const db = this.deps.db;
    const now = this.now();
    const cutoff = now - PEER_OUTBOX_KEEP_MS;
    try {
      const late = db.prepare("select * from peer_outbox where state = 'requested' and created_at < ?").all(now - PEER_REQUEST_ANSWER_MS) as PeerRequestRow[];
      for (const row of late) this.refuse(row, 'expired', undefined, true);
      const loose = db.prepare(`select request_id, caller_session_id, updated_at from peer_outbox o where state = 'started'
        and not exists (select 1 from session_spawns sp where sp.session_id = o.child_session_id and sp.deleted_at is null and sp.relay = 'on')`).all() as { request_id: string; caller_session_id: string; updated_at: number }[];
      const finish = db.prepare("update peer_outbox set state = 'done', updated_at = ? where request_id = ? and state = 'started'");
      for (const r of loose) {
        if (this.callerState(r.caller_session_id) === 'gone' && r.updated_at >= cutoff) continue;
        finish.run(now, r.request_id);
      }
      const stale = db.prepare('select id, request_id, seq, caller_session_id, text from peer_deliveries where delivered_at is null and created_at < ?').all(cutoff) as Pick<Delivery, 'id' | 'request_id' | 'seq' | 'caller_session_id' | 'text'>[];
      for (const d of stale) {
        const head = [...d.text.replace(/\s+/g, ' ')].slice(0, DROP_LOG_CHARS).join('');
        console.warn(`[peer] held notice expired before it could be injected, session ${d.caller_session_id}, request ${d.request_id} seq ${d.seq}: ${head}`);
      }
      db.prepare('delete from peer_deliveries where (delivered_at is null and created_at < ?) or delivered_at < ?').run(cutoff, cutoff);
      db.prepare(`delete from peer_outbox where state in ('done', 'refused', 'expired') and updated_at < ?
        and not exists (select 1 from peer_deliveries d where d.request_id = peer_outbox.request_id and d.delivered_at is null)`).run(cutoff);
    } catch (e) {
      console.error('[peer] could not sweep the outbox', e instanceof Error ? e.constructor.name : typeof e);
    }
  }

  // ---- 取得 ----

  private cursor(key: string): number {
    const r = this.deps.db.prepare('select value from sync_state where key = ?').get(key) as { value: string } | undefined;
    const n = r ? Number(r.value) : 0;
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  private setCursor(key: string, n: number): void {
    this.deps.db.prepare('insert into sync_state (key, value) values (?, ?) on conflict(key) do update set value = excluded.value').run(key, String(n));
  }

  private async syncOnce(): Promise<void> {
    const api = this.deps.api();
    const ring = this.deps.ring();
    if (api && ring) await this.syncVia(api, ring, CURSOR_KEY, 'cloud');
  }

  private async syncVia(api: PeerLaunchApi, ring: PeerKeyring, cursorKey: string, via: 'cloud'): Promise<void> {
    const db = this.deps.db;
    let since = Math.max(0, this.cursor(cursorKey) - PEER_OUTBOX_OVERLAP_MS);
    let next = this.cursor(cursorKey);
    let clean = true;
    for (let page = 0; page < OUTBOX_PAGES; page++) {
      const res = await api.outbox(since);
      for (const l of res.launches) {
        const row = getPeerRequest(db, l.id);
        // 頼みごとに経路は決まっている。ほかの経路の頼みは、この口からは読まない。
        if (!row || row.via !== via) continue;
        if (l.resultSeq > row.seen_seq) db.prepare('update peer_outbox set seen_seq = ? where request_id = ?').run(l.resultSeq, l.id);
        if (row.state !== 'requested') continue;
        if (l.status === 'expired') this.refuse(row, 'expired', undefined, true);
        else if ((l.status === 'started' || l.status === 'failed') && l.sealedAnswer) {
          if (!(await this.takeAnswer(ring, row, l.sealedAnswer))) clean = false;
        }
      }
      const full = res.launches.length >= PEER_OUTBOX_LIMIT;
      next = full ? Math.max(next, res.launches[res.launches.length - 1]!.updatedAt) : Math.max(next, res.now);
      if (!full) break;
      since = next;
    }
    // 取りこぼしを残さないため、読めないものがあった回は起点を進めない（次の回で読み直す）。
    if (clean) this.setCursor(cursorKey, next);
    const rows = db.prepare("select * from peer_outbox where state = 'started' and seen_seq > received_seq and via = ?").all(via) as PeerRequestRow[];
    for (const row of rows) await this.fetchResults(api, ring, row);
  }

  /** 答えを開いて、started なら結び付きを残し、断りなら文にする。世代の鍵が足りずに開けなければ false（起点を進めずに、あとで読み直す）。 */
  private async takeAnswer(ring: PeerKeyring, row: PeerRequestRow, sealed: string): Promise<boolean> {
    const db = this.deps.db;
    let ans;
    try {
      ans = await openPeerAnswer(ring, this.routeOf(row), sealed);
    } catch (e) {
      if (e instanceof PeerUnknownEpochError) return false;
      if (!(e instanceof E2eOpenError)) throw e;
      this.refuse(row, 'bad-payload');
      return true;
    }
    if (!ans.ok) {
      this.refuse(row, ans.reason, ans.detail);
      return true;
    }
    this.clearPrepAsk(row);
    // send と stop の答えは、受け取られたというだけで、結び付きも保留も作らない。
    if (row.op !== 'launch') {
      db.prepare("update peer_outbox set state = 'done', title = ?, updated_at = ? where request_id = ?").run(ans.title, this.now(), row.request_id);
      return true;
    }
    // 画面から人が頼んだ起動は、起きたと知らせて終わる（結び付きも結果の保留も作らない。接続先の会話は、同期でサイドバーに出る）。
    if (row.caller_session_id === SCREEN_CALLER) {
      db.prepare("update peer_outbox set state = 'done', child_session_id = ?, title = ?, updated_at = ? where request_id = ?").run(ans.sessionId, ans.title, this.now(), row.request_id);
      this.safeToast('info', screenStartedText(this.language(), { device: this.nameOf(row.to_device), title: ans.title }));
      return true;
    }
    db.prepare("update peer_outbox set state = 'started', child_session_id = ?, title = ?, updated_at = ? where request_id = ?").run(ans.sessionId, ans.title, this.now(), row.request_id);
    // 呼び出し元がもう消えていれば、結び付きは作らない（他の PC の側は、結果の行が受け取られないまま切れる）。
    if (this.callerState(row.caller_session_id) !== 'gone') {
      recordSpawn(db, this.deps.deviceId, ans.sessionId, row.caller_session_id, this.now(), { childDeviceId: row.to_device });
    }
    return true;
  }

  /** 起動先の準備の問いの写し（#882、peer/launchInbox.ts の prepAsk）を消す。元の頼みに答えが付いたか、終わったためである。 */
  private clearPrepAsk(row: PeerRequestRow): void {
    if (row.op !== 'launch') return;
    try { removePeerLaunchApprovals(this.deps.db, row.request_id, row.to_device); } catch (e) { console.error('[peer] could not clear a launch question', e instanceof Error ? e.constructor.name : typeof e); }
  }

  private refuse(row: PeerRequestRow, reason: PeerLaunchRefusal, detail?: string, expired = false): void {
    this.clearPrepAsk(row);
    const lang = this.language();
    const device = this.nameOf(row.to_device);
    // 画面から人が頼んだ起動の断りは、入力にせず画面の通知カードで知らせる。
    if (row.caller_session_id === SCREEN_CALLER) {
      if (!this.settle(row, expired ? 'expired' : 'refused', expired ? 'expired' : reason)) return;
      // wake（今すぐ試す）の断りは通知カードにしない。呼ぶ側（peer/screenWake.ts）が、断りを見てローカルで再開する。
      if (row.op === 'wake') return;
      // 別の PC のアカウントのログインの断りも通知カードにしない。呼ぶ側（peer/screenLogin.ts）が、設定の行の下に出す。
      if (row.op === 'login' || row.op === 'login-code' || row.op === 'login-cancel') return;
      this.safeToast('error', expired ? screenExpiredText(lang, { device }) : screenRefusalText(lang, { device, reason, op: row.op, ...(detail ? { detail } : {}) }));
      return;
    }
    const text = expired ? expiredText(lang, { device }) : refusalText(lang, { device, reason, op: row.op, ...(detail ? { detail } : {}) });
    if (!this.settle(row, expired ? 'expired' : 'refused', expired ? 'expired' : reason)) return;
    this.enqueue(row, 0, text, heldNotice(lang, { device, title: null }), text);
  }

  /** requested の頼みを断りで終える。ほかの状態に進んでいれば何もせず false。 */
  private settle(row: PeerRequestRow, state: 'refused' | 'expired', reason: string): boolean {
    return this.deps.db.prepare("update peer_outbox set state = ?, reason = ?, updated_at = ? where request_id = ? and state = 'requested'").run(state, reason, this.now(), row.request_id).changes > 0;
  }

  private async fetchResults(api: PeerLaunchApi, ring: PeerKeyring, row: PeerRequestRow): Promise<void> {
    const db = this.deps.db;
    let after = row.received_seq;
    for (let page = 0; page < RESULT_PAGES; page++) {
      const res = await api.results(row.request_id, after);
      for (const item of [...res.results].sort((x, y) => x.seq - y.seq)) {
        // 口が after を無視して古い行を返し直しても、受け取り済みの連番は入れない。
        if (item.seq <= after) continue;
        const cur = getPeerRequest(db, row.request_id)!;
        if (!(await this.takeResult(ring, cur, item.seq, item.sealed))) return;
        after = item.seq;
      }
      if (!res.more || res.results.length === 0) return;
    }
  }

  /**
   * 結果 1 件を開いて、受けてよければ保留に積み、連番を進める。世代の鍵が足りずに開けなければ false（進めない）。
   * 開けない封、答えと違う会話の結果、結び付きが切れた後の結果は、捨てて連番だけ進める。
   */
  private async takeResult(ring: PeerKeyring, row: PeerRequestRow, seq: number, sealed: string): Promise<boolean> {
    const db = this.deps.db;
    let res: PeerLaunchResult;
    try {
      res = await openPeerResult(ring, this.routeOf(row), seq, sealed);
    } catch (e) {
      if (e instanceof PeerUnknownEpochError) return false;
      if (!(e instanceof E2eOpenError)) throw e;
      db.prepare('update peer_outbox set received_seq = ? where request_id = ?').run(seq, row.request_id);
      return true;
    }
    const child = row.child_session_id;
    // 呼び出し元が消されると、会話を消す側が結び付きも切る。それでも利用者へは、最初の報告だけ通知で知らせる（D14）。
    const gone = this.callerState(row.caller_session_id) === 'gone';
    const accept = row.state === 'started' && child !== null && res.sessionId === child && (gone || acceptsResultFrom(db, this.deps.deviceId, child, row.to_device));
    db.transaction(() => {
      if (accept && gone) db.prepare("update peer_outbox set state = 'done' where request_id = ?").run(row.request_id);
      if (accept) {
        const lang = this.language();
        const device = this.nameOf(row.to_device);
        this.enqueue(row, seq, resultText(lang, { device, result: res }), heldNotice(lang, { device, title: res.title }), goneNotice(lang, { device, title: res.title, reason: stopReasonText(lang, res.reason) }));
        // 「終わった」は 1 度だけ。結び付きを切り、以後の結果は acceptsResultFrom が断る。
        if (res.reason === 'ended') {
          closeSpawn(db, this.deps.deviceId, child, this.now());
          db.prepare("update peer_outbox set state = 'done' where request_id = ?").run(row.request_id);
        }
      }
      db.prepare('update peer_outbox set received_seq = max(received_seq, ?), updated_at = ? where request_id = ?').run(seq, this.now(), row.request_id);
    })();
    return true;
  }

  private routeOf(row: PeerRequestRow): PeerRoute {
    return { requestId: row.request_id, from: this.deps.deviceId, to: row.to_device };
  }

  private nameOf(deviceId: string): string {
    if (this.deps.deviceName) return this.deps.deviceName(deviceId) ?? deviceId;
    const r = this.deps.db.prepare('select name from devices where id = ?').get(deviceId) as { name: string | null } | undefined;
    return r?.name ?? deviceId;
  }

  /**
   * ミュートの子が許可か質問で止まったことを、同じ PC の親の会話へ入力として知らせる（保留に積み、親が入力を待つときに渡す）。
   * 他の PC の子の結果と同じ渡し方（画面の確認が出ている間は打たない、親が忙しければ待つ）に乗せるが、利用者への知らせは出さず、親が止まれば捨てる。
   * 呼び手が、親が実行中であることを確かめてから呼ぶ。投げない。
   */
  enqueueSilent(callerSessionId: string, childSessionId: string, text: string): void {
    const requestId = SILENT_PREFIX + childSessionId;
    try {
      const cur = this.deps.db.prepare('select coalesce(max(seq), 0) + 1 as seq from peer_deliveries where request_id = ?').get(requestId) as { seq: number };
      this.deps.db.prepare("insert into peer_deliveries (request_id, seq, caller_session_id, text, notice_held, notice_gone, created_at) values (?, ?, ?, ?, '', '', ?)")
        .run(requestId, cur.seq, callerSessionId, text, this.now());
    } catch (e) {
      console.error('[peer] could not queue the silent child notice', e instanceof Error ? e.constructor.name : typeof e);
      return;
    }
    void this.flush().catch(() => {});
  }

  /**
   * 任意の文を、同じ PC の呼び出し元の会話へ入力として送る（起動の承認待ちの結果、sessions/launchApprovals.ts）。
   * 渡し方は他の PC の結果と同じである（作業中と確認の間は待つ、止まっていれば保留する）。
   * 止まっているときは notice.held を、消えているときは notice.gone を、1 度だけ利用者に知らせる。key は文のまとまりの名前で、同じ key の文は順に渡す。投げない。
   */
  enqueueText(callerSessionId: string, key: string, text: string, notice: { held: string; gone: string }): void {
    const requestId = TEXT_PREFIX + key;
    try {
      const cur = this.deps.db.prepare('select coalesce(max(seq), 0) + 1 as seq from peer_deliveries where request_id = ?').get(requestId) as { seq: number };
      this.deps.db.prepare('insert into peer_deliveries (request_id, seq, caller_session_id, text, notice_held, notice_gone, created_at) values (?, ?, ?, ?, ?, ?, ?)')
        .run(requestId, cur.seq, callerSessionId, text.slice(0, PEER_TEXT_MAX), notice.held, notice.gone, this.now());
    } catch (e) {
      console.error('[peer] could not queue the text', e instanceof Error ? e.constructor.name : typeof e);
      return;
    }
    void this.flush().catch(() => {});
  }

  private enqueue(row: PeerRequestRow, seq: number, text: string, held: string, gone: string): void {
    this.deps.db.prepare('insert into peer_deliveries (request_id, seq, caller_session_id, text, notice_held, notice_gone, created_at) values (?, ?, ?, ?, ?, ?, ?) on conflict(request_id, seq) do nothing')
      .run(row.request_id, seq, row.caller_session_id, text, held, gone, this.now());
  }

  // ---- 送り込み ----

  /**
   * 呼び出し元の会話の状態。gone は消されている、running はターンの途中か確認が出ている、stopped は実行中の一覧に居ない、ready は入力を待っている。
   * 確認は、許可に限らず質問（AskUserQuestion）も名前の無いものも、登録の waiting をすべて running に数える。
   * notify_user の保留（live/unreadHold.ts の turnRunning）は質問を返答の終わりとみなすが、入力を打つこちらは確認の間は打てないので、見方を分ける。
   */
  private callerState(sessionId: string): 'gone' | 'running' | 'stopped' | 'ready' {
    const r = this.deps.db.prepare('select provider, provider_session_id, deleted_at from sessions where id = ?').get(sessionId) as { provider: string; provider_session_id: string; deleted_at: number | null } | undefined;
    if (!r || r.deleted_at !== null) return 'gone';
    const l = this.deps.live().find((x) => x.sessionId === r.provider_session_id && (x.agent ?? 'claude-code') === r.provider);
    if (!l) return 'stopped';
    return l.status === 'idle' ? 'ready' : 'running';
  }

  /** 画面が打ってよい状態か。口が無ければ見ない（true）。読めなければ false（打たずに保留する）。 */
  private async screenOk(caller: string): Promise<boolean> {
    if (!this.deps.screenReady) return true;
    try {
      return (await this.deps.screenReady(caller)) === true;
    } catch (e) {
      console.warn('[peer] could not read the caller screen; holding the notice', e instanceof Error ? e.constructor.name : typeof e);
      return false;
    }
  }

  /**
   * 保留している知らせを、利用者に 1 度だけ知らせる（未読と OS・スマホの通知）。知らせ済みの行には何もしない。
   * stopped は積んだときの文（再開で渡す）、blocked は確認か打ちかけで止めて長引いたときの文にする。
   */
  private noteHeld(caller: string, d: Delivery, scene: 'stopped' | 'blocked'): void {
    if (d.notified || isSilent(d)) return;
    this.deps.db.prepare('update peer_deliveries set notified = 1 where id = ?').run(d.id);
    d.notified = 1;
    this.safeNotify(caller, scene === 'stopped' ? d.notice_held : this.sceneNotice(d, scene));
  }

  /**
   * 積んだ後の場面の文。報告（seq が 1 以上）は頼みの記録の会話の名前で、起動の答え（seq 0）は名前なしで書く。
   * 名前は答えのときのもので、報告の時点の名前とは違うことがある。
   */
  private sceneNotice(d: Delivery, scene: 'blocked' | 'dropped'): string {
    if (isText(d)) return d.notice_held;
    const r = this.deps.db.prepare('select to_device, title, child_session_id from peer_outbox where request_id = ?').get(d.request_id) as { to_device: string; title: string | null; child_session_id: string | null } | undefined;
    const device = r ? this.nameOf(r.to_device) : '?';
    const title = d.seq > 0 ? (r?.title ?? r?.child_session_id ?? null) : null;
    return heldNotice(this.language(), { device, title, scene });
  }

  /** 上限を超えた古い知らせを、外したと利用者に知らせてから保留から外す。外した知らせは、ログに 1 行ずつ残す。 */
  private overflow(caller: string, rows: Delivery[]): void {
    const done = this.deps.db.prepare('update peer_deliveries set delivered_at = ? where id = ?');
    for (const d of rows) {
      if (!isSilent(d)) this.safeNotify(caller, this.sceneNotice(d, 'dropped'));
      done.run(this.now(), d.id);
      const head = [...d.text.replace(/\s+/g, ' ')].slice(0, DROP_LOG_CHARS).join('');
      console.warn(`[peer] held notices over the limit; notified the user instead of injecting, session ${d.caller_session_id}, request ${d.request_id} seq ${d.seq}: ${head}`);
    }
  }

  /** 画面の都合で打てなかったので、少し後に読み直す。1 本だけ持つ。 */
  private scheduleRecheck(): void {
    if (this.recheck !== null) return;
    const h = this.timers.setTimeout(() => {
      this.recheck = null;
      this.flush().catch(() => {});
    }, this.deps.recheckMs ?? PEER_DELIVERY_RECHECK_MS);
    (h as { unref?: () => void } | undefined)?.unref?.();
    this.recheck = h;
  }

  private async flushOnce(): Promise<void> {
    const db = this.deps.db;
    const open = db.prepare('select id, request_id, seq, caller_session_id, text, notice_held, notice_gone, notified, created_at from peer_deliveries where delivered_at is null order by id').all() as Delivery[];
    if (open.length === 0) return;
    const by = new Map<string, Delivery[]>();
    for (const d of open) by.set(d.caller_session_id, [...(by.get(d.caller_session_id) ?? []), d]);
    const done = db.prepare('update peer_deliveries set delivered_at = ? where id = ?');
    for (const [caller, all] of by) {
      const state = this.callerState(caller);
      if (state !== 'ready') this.blockedSince.delete(caller);
      let rows = all;
      if (state !== 'gone' && rows.length > PEER_DELIVERY_MAX_PER_CALLER) {
        this.overflow(caller, rows.slice(0, rows.length - PEER_DELIVERY_MAX_PER_CALLER));
        rows = rows.slice(rows.length - PEER_DELIVERY_MAX_PER_CALLER);
      }
      if (state === 'gone' || state === 'stopped') {
        // ミュートの子の知らせは、親が実行中でなければ溜めずに捨てる（利用者へも出さない）。
        for (const d of rows.filter(isSilent)) done.run(this.now(), d.id);
        rows = rows.filter((d) => !isSilent(d));
      }
      if (state === 'gone') {
        for (const d of rows) {
          done.run(this.now(), d.id);
          this.safeNotify(null, d.notice_gone, this.anchorOf(d.request_id));
        }
      } else if (state === 'stopped') {
        for (const d of rows) this.noteHeld(caller, d, 'stopped');
      } else if (state === 'ready') {
        // 確認が出ているか打ちかけがあれば打たない。捨てずに保留、登録では入力を待っている間だけ数えて、長引いたら利用者に 1 度だけ知らせる。
        if (!(await this.screenOk(caller))) {
          const now = this.now();
          const since = this.blockedSince.get(caller) ?? now;
          this.blockedSince.set(caller, since);
          const noticeMs = this.deps.noticeMs ?? PEER_DELIVERY_NOTICE_MS;
          for (const d of rows) if (now - Math.max(since, d.created_at) >= noticeMs) this.noteHeld(caller, d, 'blocked');
          // 知らせ終えたら短い間隔の読み直しはやめ、30 秒ごとの取得と登録の変化に任せる（打ちかけのまま離席した画面を読み続けない）。
          if (now - since < noticeMs) this.scheduleRecheck();
          continue;
        }
        this.blockedSince.delete(caller);
        // 1 通に収まる分だけまとめる。残りは次の入力待ちで渡す。
        const batch: Delivery[] = [];
        let len = 0;
        for (const d of rows) {
          if (batch.length > 0 && len + d.text.length + 2 > PEER_TEXT_MAX) break;
          batch.push(d);
          len += d.text.length + 2;
        }
        let ok = false;
        try { ok = await this.deps.inject(caller, batch.map((d) => d.text).join('\n\n')); } catch (e) { console.error('[peer] could not inject the report', e instanceof Error ? e.constructor.name : typeof e); }
        if (ok) for (const d of batch) done.run(this.now(), d.id);
      }
    }
  }

  /** 呼び出し元が消えているときの通知が開く先。頼みで起動した会話が、この PC にまだあれば、その ID。 */
  private anchorOf(requestId: string): string | null {
    const r = this.deps.db.prepare('select s.id from peer_outbox o join sessions s on s.id = o.child_session_id and s.deleted_at is null where o.request_id = ?').get(requestId) as { id: string } | undefined;
    return r?.id ?? null;
  }

  private safeToast(level: 'info' | 'error', message: string): void {
    try { this.deps.toast?.(level, message); } catch (e) { console.error('[peer] could not show the answer', e instanceof Error ? e.constructor.name : typeof e); }
  }

  private safeNotify(sessionId: string | null, text: string, anchor: string | null = null): void {
    try { this.deps.notify(sessionId, text, anchor); } catch (e) { console.error('[peer] could not notify', e instanceof Error ? e.constructor.name : typeof e); }
  }
}
