import {
  appendPaths,
  clampText,
  E2eOpenError,
  isEffort,
  isMobileMode,
  isPeerLaunchPermission,
  isModelName,
  LAUNCH_PREP_ASK_CODE,
  prepChoiceOf,
  type LaunchApprovalAnswer,
  type LaunchPrepAsk,
  type LaunchPrepChoice,
  MOBILE_IMAGE_MAX_BYTES,
  MOBILE_LAUNCH_ID_MAX,
  MOBILE_PROMPT_MAX,
  openPeerChatBlob,
  openPeerLaunch,
  PEER_CHAT_BLOB_MAX_BYTES,
  PEER_LAUNCH_TTL_MS,
  PeerUnknownEpochError,
  peerSealEpoch,
  sealPeerAnswer,
  type LaunchParams,
  type MobileImageRef,
  type PeerKeyring,
  type PeerLaunchAnswer,
  type PeerLaunchApi,
  type PeerLaunchIncoming,
  type PeerLaunchRefusal,
  type PeerLaunchRequest,
  type PeerRoute,
} from '@agent-hangar/shared';
import type { Db } from '../db/open.ts';
import { displayName } from '../db/queries.ts';
import type { LaunchResult } from '../runs/manager.ts';
import { getSpawn, isSpawnedFromOtherDevice, recordSpawn } from '../sessions/spawns.ts';
import { RunError } from '../runs/errors.ts';
import { findPeerLaunchApproval, getLaunchApproval, markLaunching, removeLaunchApproval, replaceLaunchApprovalAsk, requestLaunchApproval, type LaunchAnswerOutcome, type LaunchApprovalRow } from '../sessions/launchApprovals.ts';
import { getPeerRequest } from './outbox.ts';
import { setSessionMuted } from '../sessions/states.ts';
import { CloudError } from '../sync/client.ts';

/** 頼んだ PC と頼まれた PC の時計のずれを見込んで、期限に足す余裕（スマホの依頼と同じ）。 */
export const PEER_CLOCK_SLACK_MS = 5 * 60_000;
/** 答えを送れなかった頼みを送り直す長さ（扱った時刻から）。 */
export const PEER_ANSWER_RESEND_WINDOW_MS = 10 * 60_000;
/** ローカルの記録（peer_launches）を残す長さ。同じ頼みの再送は Worker の期限で止まるので、重複を防ぐ控えの掃除である。 */
export const PEER_LAUNCH_KEEP_MS = 7 * 24 * 60 * 60_000;
/** wake の頼みを受ける鮮度（頼みの createdAt から）。呼ぶ側は 20 秒でローカルに切り替えるので、これより古い頼みを受けると二重に起きる。 */
export const PEER_WAKE_FRESH_MS = 15_000;
/** ログインの開始の頼みを受ける鮮度（頼みの createdAt から）。呼ぶ側は 25 秒で待ちをやめる。 */
export const PEER_LOGIN_FRESH_MS = 20_000;
/** ログインのコードの頼みを受ける鮮度。古いコードを後から打たないためである（呼ぶ側は 50 秒で待ちをやめる）。 */
export const PEER_LOGIN_CODE_FRESH_MS = 30_000;
/** ログインのコードの長さの上限。 */
const LOGIN_CODE_MAX = 200;
/** ログインの URL の長さの上限。 */
const LOGIN_URL_MAX = 2_000;
/** 知らない世代の鍵を探して keybox を読み直す間隔。 */
export const PEER_EPOCH_REREAD_MS = 60_000;

/** この PC のアカウント 1 件。loggedIn が null なのは、まだ読めていない（未確認）こと。 */
export type PeerAccount = { id: string; loggedIn: boolean | null };

export type PeerLaunchInboxDeps = {
  db: Db;
  api: PeerLaunchApi;
  /** PC どうしの封の鍵（サーバの Keyring）。 */
  ring: () => Promise<PeerKeyring>;
  /** keybox を読み直して、新しい世代の鍵をローカルに入れる。投げてよい（呼び手が受ける）。 */
  reread: () => Promise<void>;
  deviceId: string;
  /** 会話を起動する（RunManager.start と同じ道）。 */
  start: (p: LaunchParams) => LaunchResult | Promise<LaunchResult>;
  /** この PC に場所のある（未解決でない）プロジェクトか。 */
  hasProjectHere: (projectId: string) => boolean;
  /** この PC のそのエージェントのアカウントを名前で引く。無ければ null。 */
  accountByName: (agent: 'claude-code' | 'codex', name: string) => PeerAccount | null;
  /** この PC でそのエージェントを起動できるか（入っていて、設定で有効）。 */
  hasAgent: (agent: PeerLaunchRequest['agent']) => boolean;
  /** いま頼みを扱ってよいか（同期が動き、Worker の版が PEER_LAUNCH_MIN_WORKER_COMPAT に到着している）。偽なら claim せずに残す。 */
  canProcess: () => boolean;
  now: () => number;
  /**
   * この PC の設定で受けるもの。頼みのたびに読み直す。
   * launch は設定 peerLaunchAccept で、オフなら launch と wake を断る。send は設定 peerChatAcceptFromPeers で、オフなら send を断る。stop は常に受ける。
   * 省けば両方受ける。
   */
  accept?: () => { launch: boolean; send: boolean };
  /**
   * 起動先として、準備が問いを出したので答えを保留し、承認待ちを作った（問いを替えたときも呼ぶ）。#882。
   * 受け手は、頼んだ PC へ問い（prep-ask）を送る。送れなければ、この PC で利用者に知らせる。投げても保留は残る。
   */
  onPrepHeld?: (e: PeerPrepHeld) => void;
  /** 頼んだ側として、別の PC から問い（prep-ask）が到着し、写しの承認待ちを作った（created が偽なら問いを替えた）。受け手は利用者と呼び出し元の会話に知らせる。 */
  onPrepMirrored?: (e: PeerPrepMirrored) => void;
  /** 頼みで会話を起動できたときの受け手。記録の後、答えの前に 1 回だけ呼ぶ。投げても答えは送る。 */
  onStarted?: (e: PeerLaunchStarted) => void;
  /**
   * send と stop の頼み（D16）の実行。対象が頼んだ側の起動した会話であることは、呼ぶ前に確かめてある。
   * send は入力を入れる前に結果の印を付け、入れられなければ印を戻す。投げれば launch-failed で断る。省けば send と stop は断る。
   */
  control?: {
    send(sessionId: string, text: string): Promise<void>;
    stop(sessionId: string): Promise<void> | void;
    /** Paused の会話を再開する（画面の「今すぐ試す」）。Paused でなければ投げる。起動するのは待たずに裏で走らせてよい。省けば wake は断る。 */
    wake?(sessionId: string): Promise<void> | void;
  };
  /**
   * 別の PC のアカウントのログインの頼み（設定の「ログイン」）の実行。id はこの PC のアカウントの id。省けば login 系の頼みは断る。
   * submit の結果は AccountAuth.submitCode と同じ（ok、rejected、mismatch、not-running）。
   */
  login?: {
    start(accountId: string): 'started' | 'running' | 'no-claude';
    submit(accountId: string, code: string, url?: string): Promise<'ok' | 'rejected' | 'mismatch' | 'not-running'>;
    cancel(accountId: string): boolean;
  };
  /**
   * 起動の頼みに添えた画像（PeerLaunchRequest.images）の取り先と置き場。
   * fetch は頼んだ PC が /peer/blobs/<頼みの ID>/<n> に置いた封を取る。save は開いた画像を drops に置いてパスを返し、remove は置いた分を消す。
   * 省けば、画像つきの起動は image-missing で断る。
   */
  images?: {
    fetch(askId: string, from: string, n: number): Promise<Uint8Array>;
    save(name: string, bytes: Uint8Array): string;
    remove(paths: string[]): void;
  };
};

const IMAGE_EXT: Readonly<Record<MobileImageRef['mime'], string>> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/** 起動先で保留した問い。request は元の起動の頼み。 */
export type PeerPrepHeld = { approvalId: string; requestId: string; from: string; request: PeerLaunchRequest; ask: LaunchPrepAsk };
/** 頼んだ側の写し。callerSessionId は元の頼みの呼び出し元の会話、name は会話の名前（無ければエージェントの名前）。 */
export type PeerPrepMirrored = { approvalId: string; created: boolean; callerSessionId: string; name: string };

/** 準備の問いで保留した、という decide の結果。 */
type Held = { held: LaunchPrepAsk };
const isHeld = (v: PeerLaunchAnswer | Held): v is Held => 'held' in v;
/** 起動の失敗が準備の問い（409 の prep-ask）なら、その問い。 */
const prepAskOf = (e: unknown): LaunchPrepAsk | null => (e instanceof RunError && e.status === 409 && e.body?.code === LAUNCH_PREP_ASK_CODE && e.ask ? e.ask : null);
const isPrepOp = (op: PeerLaunchRequest['op']): op is 'prep-ask' | 'prep-answer' => op === 'prep-ask' || op === 'prep-answer';

const isLoginOp = (op: PeerLaunchRequest['op']): op is 'login' | 'login-code' | 'login-cancel' => op === 'login' || op === 'login-code' || op === 'login-cancel';

/** 頼みで起動した会話。from は頼んだ PC の ID、parentSessionId は頼んだ PC の会話。 */
export type PeerLaunchStarted = { requestId: string; from: string; parentSessionId: string; sessionId: string; title: string; hasPrompt: boolean };

const isCodexEffort = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9][a-z0-9_-]{0,23}$/.test(v);

const firstLine = (prompt: string): string => [...(prompt.split(/\r?\n/).find((x) => x.trim()) ?? '').trim()].slice(0, 40).join('');
const kindOf = (e: unknown): string => {
  const status = (e as { status?: unknown } | null)?.status;
  return `${e instanceof Error ? e.constructor.name : typeof e}${typeof status === 'number' ? ` ${status}` : ''}`;
};

/**
 * 開けた頼みの意味を検査する（開く関数は型の形しか見ない）。
 * 文字数、権限モード（送る側と同じ isPeerLaunchPermission。新規ダイアログの値と default）とモデルと effort の値、エージェントごとの欄の組み合わせを見る。
 * Codex の権限は mode か permissionMode のどちらかに入っていればよい。opencode にはアカウントと権限モードと effort が無く、Claude には mode と autoApprove が無い。
 */
function isMeaningful(r: PeerLaunchRequest): boolean {
  if (isPrepOp(r.op)) {
    // 準備の問いと答えは、親の会話が空で、元の頼みの ID つき。問いは prepAsk、答えは prepChoice か prepCancel のどちらか 1 つを持つ。
    if (r.parentSessionId !== '' || !r.prepFor || r.prepFor.length > MOBILE_LAUNCH_ID_MAX || r.prompt !== '' || (r.model !== '' && !isModelName(r.model)) || (r.name?.length ?? 0) > 200) return false;
    if (r.op === 'prep-ask') return r.prepAsk !== undefined && r.prepChoice === undefined && r.prepCancel === undefined;
    return r.prepAsk === undefined && (r.prepCancel === true ? r.prepChoice === undefined : r.prepChoice !== undefined && r.prepCancel === undefined);
  }
  if (isLoginOp(r.op)) {
    // ログインの頼みは、親の会話が空（画面の頼み）、claude-code、アカウントの名前つき。コードは prompt に入れ、ほかの欄は使わない。
    if (r.parentSessionId !== '' || r.agent !== 'claude-code' || r.account.length === 0 || r.account.length > MOBILE_LAUNCH_ID_MAX) return false;
    if (r.op !== 'login-code') return r.prompt === '' && r.loginUrl === undefined;
    // URL は必須にする。無いと、やり直した後の別の画面にコードを打ちうる（submitCode は URL が無ければ突き合わせない）。
    return r.prompt.trim().length > 0 && r.prompt.length <= LOGIN_CODE_MAX && r.loginUrl !== undefined && r.loginUrl.length > 0 && r.loginUrl.length <= LOGIN_URL_MAX;
  }
  if (r.op === 'send' || r.op === 'stop' || r.op === 'wake') {
    // 起動の欄は使わない。対象と、send の本文だけを見る。
    // 親の会話が空なのは、人が画面から頼んだ停止（ほかの PC のサイドバーの「停止」）と、今すぐ試すで、stop と wake だけに許す。
    if (r.parentSessionId.length > MOBILE_LAUNCH_ID_MAX || (r.parentSessionId.length === 0 && r.op === 'send')) return false;
    if (!r.targetSessionId || r.targetSessionId.length > MOBILE_LAUNCH_ID_MAX) return false;
    return r.op === 'send' ? r.prompt.trim().length > 0 && r.prompt.length <= MOBILE_PROMPT_MAX : r.prompt === '';
  }
  // 親の会話が空なのは、人が画面から頼んだ起動（結び付きも結果の返却も無い）。
  if (r.prompt.length > MOBILE_PROMPT_MAX || r.parentSessionId.length > MOBILE_LAUNCH_ID_MAX) return false;
  if (r.account.length > MOBILE_LAUNCH_ID_MAX || (r.callerAccount?.length ?? 0) > MOBILE_LAUNCH_ID_MAX) return false;
  if (r.projectId !== null && (r.projectId.length === 0 || r.projectId.length > MOBILE_LAUNCH_ID_MAX)) return false;
  if (r.scratch ? r.projectId !== null : r.projectId === null) return false;
  if (r.model !== '' && !isModelName(r.model)) return false;
  if ((r.name?.length ?? 0) > 200) return false;
  // 権限の値の検査は送る側（peerTools）と同じ関数を使う。
  if (!isPeerLaunchPermission(r)) return false;
  if (r.agent === 'codex') return (r.effort === undefined || isCodexEffort(r.effort)) && r.autoApprove === undefined;
  if (!(r.effort === undefined || isEffort(r.effort))) return false;
  if (r.agent === 'opencode') {
    return r.account === '' && r.effort === undefined && (r.mode === undefined || isMobileMode(r.mode));
  }
  return r.mode === undefined && r.autoApprove === undefined;
}

/**
 * 別の PC からの起動の頼み（pull の応答の peerLaunches、常時接続の peer launch）を受け取って、この PC で会話を起動する。
 * スマホの MobileLaunchInbox（mobile/launchInbox.ts）と同じ順で、1 件の扱いは次のとおりである。
 * ローカルの記録（peer_launches）にあれば何もしない、扱ってよくなければ何もしない、頼みが名乗る世代の鍵が無ければ（keybox を読み直しても）claim せずに残す、
 * Worker で claim できなければ何もしない、開く（開けなければ bad-payload）、意味を検査する（bad-payload）、期限を見る（expired）、
 * 設定で受けないもの（refused-by-setting）、深さ（depth-exceeded）、プロジェクトの場所（project-missing）、エージェント（agent-missing）、アカウントとログイン（account-missing、account-logged-out）、起動する（launch-failed）、
 * 結び付きを書く、記録する、答える、である。
 * 記録は答えより先に書く。答えを送れなくても、同じ頼みを二度起動しない（再起動をまたいでも）。送れなかった答えは resendAnswers が同じ封のまま送り直す。
 * 承認（D8）は頼んだ PC の仕事なので、projectId と scratch はそのまま受ける。auto_approve と permission_mode もそのまま通す（D10）。
 * receive と resendAnswers は 1 本ずつ順に走らせる。
 */
export class PeerLaunchInbox {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly keyless = new Set<string>();
  private lastReread = 0;

  constructor(private readonly deps: PeerLaunchInboxDeps) {}

  receive(l: PeerLaunchIncoming[]): Promise<void> {
    return this.queue(() => this.receiveOnce(l));
  }

  /** 答えを送れなかった頼みに、控えた答えを送り直す。投げない。 */
  resendAnswers(): Promise<void> {
    return this.queue(() => this.resendOnce());
  }

  private queue(fn: () => Promise<void>): Promise<void> {
    const p = this.tail.then(fn);
    this.tail = p.catch(() => undefined);
    return p;
  }

  private async resendOnce(): Promise<void> {
    const { db, now } = this.deps;
    if (!this.deps.canProcess()) return;
    const rows = db
      .prepare('select id, ok, sealed_answer from peer_launches where answered = 0 and sealed_answer is not null and handled_at >= ? order by handled_at')
      .all(now() - PEER_ANSWER_RESEND_WINDOW_MS) as { id: string; ok: number; sealed_answer: string }[];
    for (const r of rows) await this.sendAnswer(r.id, r.ok === 1, r.sealed_answer);
  }

  /** 答えを 1 回送る。到着したか、409 でもう受け取れないなら answered にする。ほかの失敗は次の回に送り直す。 */
  private async sendAnswer(id: string, ok: boolean, sealed: string): Promise<void> {
    try {
      await this.deps.api.answer(id, ok, sealed);
    } catch (e) {
      if (!(e instanceof CloudError && e.status === 409)) {
        console.error('[peer] could not send the launch answer; will resend', kindOf(e));
        return;
      }
    }
    this.deps.db.prepare('update peer_launches set answered = 1 where id = ?').run(id);
  }

  private async receiveOnce(list: PeerLaunchIncoming[]): Promise<void> {
    this.pruneRecords();
    const seen = new Set<string>();
    for (const l of list) {
      if (seen.has(l.id)) continue;
      seen.add(l.id);
      try {
        await this.handle(l);
      } catch (e) {
        console.error('[peer] could not handle a launch request; will retry on the next pull', kindOf(e));
      }
    }
  }

  private pruneRecords(): void {
    if (this.keyless.size > 500) this.keyless.clear();
    try {
      this.deps.db.prepare('delete from peer_launches where handled_at < ?').run(this.deps.now() - PEER_LAUNCH_KEEP_MS);
    } catch (e) {
      console.error('[peer] could not prune old launch records', kindOf(e));
    }
  }

  /** 封が名乗る世代の鍵があるか。無ければ keybox を間引いて読み直し、もう一度探す。 */
  private async haveKey(ring: PeerKeyring, sealed: string): Promise<boolean> {
    const epoch = peerSealEpoch(sealed);
    // 形の違う封は、鍵の探しようが無い。claim して bad-payload で答える。
    if (epoch === null || ring.at(epoch)) return true;
    const t = this.deps.now();
    if (t - this.lastReread >= PEER_EPOCH_REREAD_MS) {
      this.lastReread = t;
      try { await this.deps.reread(); } catch (e) { console.warn('[peer] could not re-read the keybox for an epoch', kindOf(e)); }
    }
    return !!ring.at(epoch);
  }

  private async handle(l: PeerLaunchIncoming): Promise<void> {
    const { db, deviceId, now } = this.deps;
    if (db.prepare('select 1 from peer_launches where id = ?').get(l.id)) return;
    if (!this.deps.canProcess()) return;
    const ring = await this.deps.ring();
    if (!(await this.haveKey(ring, l.sealed))) {
      if (!this.keyless.has(l.id)) console.warn('[peer] no key for the epoch of a launch request; left it unclaimed');
      this.keyless.add(l.id);
      return;
    }
    if (!(await this.deps.api.claim(l.id))) return;
    // 受け取った後は、どの結果でも記録して答える。確かめの途中の思わぬ失敗でも、答えずに残さない。
    const route: PeerRoute = { requestId: l.id, from: l.from, to: deviceId };
    const opened: { r: PeerLaunchRequest | null } = { r: null };
    const decided = await this.decide(ring, route, l, opened).catch((): PeerLaunchAnswer => ({ ok: false, reason: 'launch-failed' }));
    if (isHeld(decided)) {
      this.hold(l, opened.r!, decided.held);
      return;
    }
    await this.finish(l, opened.r, decided);
  }

  /**
   * 答えを決めた頼みを記録して答える。起動したなら結び付きを書き、onStarted を呼ぶ。
   * 保留していた頼み（result が held の記録）にも使い、記録を答えで書き換える。
   */
  private async finish(l: { id: string; from: string }, r: PeerLaunchRequest | null, answer: PeerLaunchAnswer): Promise<void> {
    const { db, deviceId, now } = this.deps;
    const ring = await this.deps.ring();
    const route: PeerRoute = { requestId: l.id, from: l.from, to: deviceId };
    const opened = { r };
    const sealed = await sealPeerAnswer(ring, route, answer).catch(() => null);
    const launched = opened.r && (opened.r.op ?? 'launch') === 'launch';
    const started = answer.ok && opened.r && launched ? { ...answer, r: opened.r } : null;
    const reported = started !== null && started.r.parentSessionId !== '';
    if (started && reported) this.link(l, started.r, started.sessionId);
    db
      .prepare(`insert into peer_launches (id, from_device, handled_at, result, sealed_answer, ok, answered, session_id, parent_session_id) values (?, ?, ?, ?, ?, ?, 0, ?, ?)
        on conflict(id) do update set handled_at = excluded.handled_at, result = excluded.result, sealed_answer = excluded.sealed_answer, ok = excluded.ok, session_id = excluded.session_id where peer_launches.result = 'held'`)
      .run(l.id, l.from, now(), answer.ok ? (launched ? 'started' : opened.r!.op!) : answer.reason, sealed, answer.ok ? 1 : 0, answer.ok ? answer.sessionId : null, opened.r?.parentSessionId ?? null);
    if (started && reported) {
      try {
        this.deps.onStarted?.({ requestId: l.id, from: l.from, parentSessionId: started.r.parentSessionId, sessionId: started.sessionId, title: started.title, hasPrompt: started.r.prompt !== '' });
      } catch (e) {
        console.error('[peer] could not announce the started session', kindOf(e));
      }
    }
    if (sealed !== null) await this.sendAnswer(l.id, answer.ok, sealed);
  }

  /**
   * 準備が問いを出した起動の頼みを保留する（#882）。答えは送らず、記録を held にして、承認待ちの行を作る。
   * Worker の頼みは claimed のまま残り、頼んだ側は答えを待ち続ける（頼んだ側の期限は 24 時間）。
   * 行の作成時刻は元の頼みの作成時刻にする。頼んだ側の期限（24 時間、peer/outbox.ts）と同じ起点にして、頼んだ側が先に expired にした後に起動しないようにする。
   * 行の上限を超えたら、保留せずに launch-failed で答える。
   */
  private hold(l: PeerLaunchIncoming, r: PeerLaunchRequest, ask: LaunchPrepAsk): void {
    const { db, now } = this.deps;
    db.prepare("insert or ignore into peer_launches (id, from_device, handled_at, result, sealed_answer, ok, answered, session_id, parent_session_id) values (?, ?, ?, 'held', null, 0, 0, null, ?)").run(l.id, l.from, now(), r.parentSessionId);
    const args: Record<string, unknown> = { agent: r.agent, peerFrom: l.from, peerRequest: r };
    if (r.model) args.model = r.model;
    if (r.name) args.name = r.name;
    const out = requestLaunchApproval(db, { fromSessionId: null, launchedBy: 'session', args, ask, now: r.createdAt, deviceId: null, peerRequestId: l.id });
    if (out.outcome === 'too_many') {
      void this.finish(l, r, { ok: false, reason: 'launch-failed', detail: 'too many launches are waiting for an answer' }).catch((e) => console.error('[peer] could not answer a held launch', kindOf(e)));
      return;
    }
    this.prepHeld({ approvalId: out.id, requestId: l.id, from: l.from, request: r, ask });
  }

  /** 起動時の回復で答え待ちに戻した起動先の行の問いを、頼んだ PC へ送り直す。元の頼みがもう保留でなければ送らない。 */
  resendHeldAsk(row: LaunchApprovalRow): void {
    const held = this.heldOf(row);
    if (!held) return;
    this.prepHeld({ approvalId: row.id, requestId: held.l.id, from: held.l.from, request: held.r, ask: row.ask });
  }

  private prepHeld(e: PeerPrepHeld): void {
    try { this.deps.onPrepHeld?.(e); } catch (err) { console.error('[peer] could not pass on a launch question', kindOf(err)); }
  }

  /**
   * 起動先で保留した承認待ちに答える（この PC の画面とスマホ、または頼んだ PC からの prep-answer）。答え待ちの行だけを受ける。
   * choice なら答えを添えて起動し直し、元の頼みに答える。別の問いが出たら、同じ行の問いを替えて、頼んだ PC へ問いを送り直す。
   * cancel なら起動せずに prep-cancelled で答える。receive と同じ列で順に走る。
   */
  answerHeld(approvalId: string, answer: LaunchApprovalAnswer): Promise<LaunchAnswerOutcome> {
    let out: LaunchAnswerOutcome = 'missing';
    return this.queue(async () => { out = await this.answerHeldOnce(approvalId, answer); }).then(() => out);
  }

  private async answerHeldOnce(approvalId: string, answer: LaunchApprovalAnswer): Promise<LaunchAnswerOutcome> {
    const { db } = this.deps;
    const row = getLaunchApproval(db, approvalId);
    if (!row || row.state !== 'pending' || !row.peerRequestId || row.deviceId !== null) return 'missing';
    const held = this.heldOf(row);
    if (!held) {
      removeLaunchApproval(db, approvalId);
      return 'missing';
    }
    if ('cancel' in answer) {
      removeLaunchApproval(db, approvalId);
      await this.finish(held.l, held.r, { ok: false, reason: 'prep-cancelled' });
      return 'cancelled';
    }
    if (!markLaunching(db, approvalId)) return 'missing';
    const res = await this.launch(held.r, held.l, prepChoiceOf(answer.choice)).catch((): PeerLaunchAnswer => ({ ok: false, reason: 'launch-failed' }));
    if (isHeld(res)) {
      replaceLaunchApprovalAsk(db, approvalId, res.held);
      this.prepHeld({ approvalId, requestId: held.l.id, from: held.l.from, request: held.r, ask: res.held });
      return 'asked';
    }
    removeLaunchApproval(db, approvalId);
    await this.finish(held.l, held.r, res);
    return res.ok ? 'launched' : 'failed';
  }

  /** 期限を過ぎて消した承認待ち（起動先の行）の元の頼みに、expired で答える。 */
  expireHeld(row: LaunchApprovalRow): Promise<void> {
    return this.queue(async () => {
      const held = this.heldOf(row);
      if (held) await this.finish(held.l, held.r, { ok: false, reason: 'expired' });
    });
  }

  /** 承認待ちの行から、保留している元の頼みを引く。記録が held でなければ null。 */
  private heldOf(row: LaunchApprovalRow): { l: { id: string; from: string }; r: PeerLaunchRequest } | null {
    if (!row.peerRequestId || row.deviceId !== null) return null;
    const rec = this.deps.db.prepare("select from_device from peer_launches where id = ? and result = 'held'").get(row.peerRequestId) as { from_device: string } | undefined;
    const r = row.args.peerRequest as PeerLaunchRequest | undefined;
    if (!rec || !r || typeof r !== 'object' || typeof r.parentSessionId !== 'string') return null;
    return { l: { id: row.peerRequestId, from: rec.from_device }, r };
  }

  /** 起動した会話の親を、頼んだ PC の会話として残す（D17）。書けなくても起動は成功のまま。 */
  private link(l: { from: string }, r: PeerLaunchRequest, sessionId: string): void {
    try {
      recordSpawn(this.deps.db, this.deps.deviceId, sessionId, r.parentSessionId, this.deps.now(), { parentDeviceId: l.from });
    } catch (e) {
      console.error('[peer] could not record the spawn link', kindOf(e));
    }
  }

  private async decide(ring: PeerKeyring, route: PeerRoute, l: PeerLaunchIncoming, opened: { r: PeerLaunchRequest | null }): Promise<PeerLaunchAnswer | Held> {
    const fail = (reason: PeerLaunchRefusal, detail?: string): PeerLaunchAnswer => (detail ? { ok: false, reason, detail } : { ok: false, reason });
    let r: PeerLaunchRequest;
    try {
      r = await openPeerLaunch(ring, route, l.sealed);
    } catch (e) {
      if (e instanceof E2eOpenError || e instanceof PeerUnknownEpochError) return fail('bad-payload');
      throw e;
    }
    opened.r = r;
    if (!isMeaningful(r)) return fail('bad-payload');
    if (r.createdAt < this.deps.now() - PEER_LAUNCH_TTL_MS - PEER_CLOCK_SLACK_MS) return fail('expired');
    // 準備の問いと答えは、どちらも自分の起動の頼みの続きなので、受ける設定によらず受ける。
    if (r.op === 'prep-ask') return this.prepAsk(r, l.from, fail);
    if (r.op === 'prep-answer') return this.prepAnswer(r, l.from, fail);
    const accept = this.deps.accept?.() ?? { launch: true, send: true };
    if (r.op === 'send') return accept.send ? this.control(r, l.from, fail) : fail('refused-by-setting');
    if (r.op === 'stop') return this.control(r, l.from, fail);
    // ログインの開始とコードは設定で断り、中止は常に受ける（人が始めたログインを止められなくならないように）。
    if (isLoginOp(r.op)) return r.op === 'login-cancel' || accept.launch ? this.loginOp(r, fail) : fail('refused-by-setting');
    if (!accept.launch) return fail('refused-by-setting');
    if (r.op === 'wake') return this.control(r, l.from, fail);
    return this.launch(r, l);
  }

  /**
   * 起動の頼みを確かめて起動する。prepChoice は、保留した承認待ちに答えて起動し直すときの答え。
   * 会話の頼み（親の会話がある）で準備が問いを出したら、断らずに保留を返す（#882）。画面の頼みは今までどおり launch-failed で答える。
   */
  private async launch(r: PeerLaunchRequest, l: { id: string; from: string }, prepChoice?: LaunchPrepChoice): Promise<PeerLaunchAnswer | Held> {
    const fail = (reason: PeerLaunchRefusal, detail?: string): PeerLaunchAnswer => (detail ? { ok: false, reason, detail } : { ok: false, reason });
    // 深さは 1 まで（D11）。頼んだ会話が、さらに別の PC から起動されたものなら断る。頼みの申告と、同期で到着した結び付きのどちらでも見る。
    if (r.spawnedRemotely === true || isSpawnedFromOtherDevice(this.deps.db, l.from, r.parentSessionId)) return fail('depth-exceeded');
    if (!r.scratch && !this.deps.hasProjectHere(r.projectId!)) return fail('project-missing');
    if (!this.deps.hasAgent(r.agent)) return fail('agent-missing');
    const params: LaunchParams = r.scratch ? { scratch: true } : { projectId: r.projectId! };
    // ほかの PC の会話から頼まれた起動は、人のいない起動として指示を組む。画面からの頼み（SCREEN_CALLER の空の ID）は人の起動である。
    if (r.parentSessionId !== '') params.launchedBy = 'session';
    if (r.agent !== 'opencode') {
      // アカウントは名前で決める。省かれていれば頼みに入っている呼び出し元のアカウントの名前で、それも無ければこの PC の既定（D7）。
      const want = r.account || r.callerAccount || '';
      if (want) {
        const a = this.deps.accountByName(r.agent, want);
        if (!a) return fail('account-missing', want);
        if (a.loggedIn === false) return fail('account-logged-out', want);
        params.account = a.id;
      }
    }
    if (r.agent !== 'claude-code') params.agent = r.agent;
    if (r.agent === 'codex') {
      const perm = r.mode || r.permissionMode;
      if (perm) params.mode = perm;
    } else {
      if (r.permissionMode) params.permissionMode = r.permissionMode;
      if (r.mode) params.mode = r.mode;
      if (r.autoApprove) params.autoApprove = true;
    }
    if (r.model) params.model = r.model;
    if (r.effort) params.effort = r.effort;
    if (r.name) params.name = r.name;
    if (r.prompt) params.prompt = r.prompt;
    if (prepChoice) params.prepChoice = prepChoice;
    // 添えた画像は、起動の直前に取って drops に置き、パスを文の末尾に足す（この PC の新規ダイアログの添付と同じ形）。
    let placed: string[] = [];
    if (r.images && r.images.length > 0) {
      const got = await this.placeImages(l, r.images);
      if (!got) return fail('image-missing');
      placed = got;
      params.prompt = appendPaths(r.prompt, placed);
    }
    let res: LaunchResult;
    try {
      res = await this.deps.start(params);
    } catch (e) {
      this.deps.images?.remove(placed);
      const ask = r.parentSessionId !== '' ? prepAskOf(e) : null;
      if (ask) return { held: ask };
      return fail('launch-failed', clampText(e instanceof Error ? e.message : String(e)) ?? undefined);
    }
    // 静かな会話として頼まれたら、起動した会話をミュートする。書けなくても起動は済んでいるので、started と答える。
    if (r.silent === true) {
      try { setSessionMuted(this.deps.db, this.deps.deviceId, res.sessionId, true); } catch (e) { console.error('[peer] could not mute the launched session', e instanceof Error ? e.constructor.name : typeof e); }
    }
    // 起動した後は、題が読めなくても started と答える（会話は動いている）。
    let title: string;
    try { title = this.titleOf(res.sessionId, r.prompt); } catch { title = firstLine(r.prompt); }
    return { ok: true, sessionId: res.sessionId, title };
  }

  /**
   * 起動の頼みに添えた画像を取って開き、drops に置く。1 枚でも欠ければ、置いた分を消して null。
   * 封は頼んだ PC が会話の送信と同じ形（sealPeerChatBlob、宛先は頼みの ID）で封じたもの。
   */
  private async placeImages(l: { id: string; from: string }, refs: MobileImageRef[]): Promise<string[] | null> {
    const io = this.deps.images;
    if (!io) return null;
    const saved: string[] = [];
    try {
      const ring = await this.deps.ring();
      const route: PeerRoute = { requestId: l.id, from: l.from, to: this.deps.deviceId };
      for (const ref of refs) {
        const sealed = await io.fetch(l.id, l.from, ref.n);
        if (sealed.byteLength > PEER_CHAT_BLOB_MAX_BYTES) throw new RangeError('sealed image too large');
        const bytes = await openPeerChatBlob(ring, route, ref.n, sealed);
        if (bytes.byteLength === 0 || bytes.byteLength > MOBILE_IMAGE_MAX_BYTES) throw new RangeError('image too large');
        saved.push(io.save(`peer-${ref.n + 1}.${IMAGE_EXT[ref.mime]}`, bytes));
      }
      return saved;
    } catch (e) {
      io.remove(saved);
      console.error('[peer] could not fetch the images of a launch request', e instanceof Error ? e.constructor.name : typeof e);
      return null;
    }
  }

  /**
   * 頼んだ側として、起動先の PC から準備の問いを受ける（#882）。
   * 自分が置いた起動の頼みで、宛先が問いを送った PC であり、まだ答えを待っているものに限る。写しの承認待ちを作るか、あれば問いを替える。
   */
  private prepAsk(r: PeerLaunchRequest, from: string, fail: (reason: PeerLaunchRefusal, detail?: string) => PeerLaunchAnswer): PeerLaunchAnswer {
    const { db, now } = this.deps;
    const req = getPeerRequest(db, r.prepFor!);
    if (!req || req.to_device !== from || req.op !== 'launch' || req.state !== 'requested' || req.caller_session_id === '') return fail('not-spawned-by-caller');
    const ask = r.prepAsk!;
    const name = [...(r.name?.trim() || r.agent)].slice(0, 60).join('');
    const cur = findPeerLaunchApproval(db, r.prepFor!, from);
    let mirrored: PeerPrepMirrored;
    if (cur) {
      replaceLaunchApprovalAsk(db, cur.id, ask);
      mirrored = { approvalId: cur.id, created: false, callerSessionId: req.caller_session_id, name };
    } else {
      const args: Record<string, unknown> = { agent: r.agent, peerRequestId: r.prepFor };
      if (r.model) args.model = r.model;
      if (r.name) args.name = r.name;
      const out = requestLaunchApproval(db, { fromSessionId: req.caller_session_id, launchedBy: 'session', args, ask, now: now(), deviceId: from, peerRequestId: r.prepFor! });
      if (out.outcome === 'too_many') return fail('launch-failed', 'too many launches are waiting for an answer');
      mirrored = { approvalId: out.id, created: out.created, callerSessionId: req.caller_session_id, name };
    }
    try { this.deps.onPrepMirrored?.(mirrored); } catch (e) { console.error('[peer] could not announce a launch question', kindOf(e)); }
    return { ok: true, sessionId: '', title: '' };
  }

  /**
   * 起動先として、頼んだ PC から準備の答えを受ける（#882）。保留した頼みを送った PC からのものに限る。
   * 起動し直しは、この受け取りの後に同じ列で走らせる（answerHeld）。先にこの PC で答えていれば何もしない。
   */
  private prepAnswer(r: PeerLaunchRequest, from: string, fail: (reason: PeerLaunchRefusal, detail?: string) => PeerLaunchAnswer): PeerLaunchAnswer {
    const rec = this.deps.db.prepare("select 1 from peer_launches where id = ? and from_device = ? and result = 'held'").get(r.prepFor!, from);
    if (!rec) return fail('not-spawned-by-caller');
    const row = findPeerLaunchApproval(this.deps.db, r.prepFor!, null);
    if (!row || row.state !== 'pending') return fail('expired');
    const answer: LaunchApprovalAnswer = r.prepCancel === true ? { cancel: true } : { choice: r.prepChoice ?? {} };
    void this.answerHeld(row.id, answer).catch((e) => console.error('[peer] could not answer a held launch', kindOf(e)));
    return { ok: true, sessionId: '', title: '' };
  }

  /** 別の PC のアカウントのログインの開始、コード、中止。画面の頼みだけで、古い頼みは受けない（呼ぶ側が先にやめている）。 */
  private async loginOp(r: PeerLaunchRequest, fail: (reason: PeerLaunchRefusal, detail?: string) => PeerLaunchAnswer): Promise<PeerLaunchAnswer> {
    // 中止も鮮度を見る。止まっている間に置かれた古い中止が、後で始めた別のログインを止めないため。
    const fresh = r.op === 'login' ? PEER_LOGIN_FRESH_MS : PEER_LOGIN_CODE_FRESH_MS;
    if (r.createdAt < this.deps.now() - fresh) return fail('expired');
    const c = this.deps.login;
    if (!c) return fail('launch-failed', 'unsupported');
    if (!this.deps.hasAgent('claude-code')) return fail('agent-missing');
    const a = this.deps.accountByName('claude-code', r.account);
    if (!a) return fail('account-missing', r.account);
    const ok: PeerLaunchAnswer = { ok: true, sessionId: '', title: '' };
    try {
      if (r.op === 'login') return c.start(a.id) === 'no-claude' ? fail('agent-missing') : ok;
      if (r.op === 'login-cancel') { c.cancel(a.id); return ok; }
      const res = await c.submit(a.id, r.prompt, r.loginUrl);
      return res === 'ok' ? ok : res === 'rejected' ? fail('code-rejected') : res === 'mismatch' ? fail('code-mismatch') : fail('login-not-running');
    } catch (e) {
      return fail('launch-failed', clampText(e instanceof Error ? e.message : String(e)) ?? undefined);
    }
  }

  /**
   * send と stop（D16）。対象は、この PC にあり、結び付きの親が頼んだ PC と頼んだ会話である会話に限る。
   * 結び付きが閉じた後（終わりを返した後）でも、切り離されるまでは起動した会話のままである。
   */
  private async control(r: PeerLaunchRequest, from: string, fail: (reason: PeerLaunchRefusal, detail?: string) => PeerLaunchAnswer): Promise<PeerLaunchAnswer> {
    const target = r.targetSessionId!;
    // 人が画面から頼んだ停止（親の会話が空）は、結び付きを問わない。人が別の PC への起動を承認なしに頼めるのと同じ扱いである（D8）。
    // それ以外（会話が頼んだ send と stop）は、その会話が起動した会話にだけ効く（D16）。
    const fromScreen = r.parentSessionId === '' && (r.op === 'stop' || r.op === 'wake');
    const link = fromScreen ? null : getSpawn(this.deps.db, this.deps.deviceId, target);
    if (!fromScreen && (!link || link.childDeviceId !== this.deps.deviceId || link.parentDeviceId !== from || link.parentId !== r.parentSessionId)) return fail('not-spawned-by-caller');
    // wake は画面の頼みだけで、呼ぶ側が 20 秒でローカルに切り替える。古い頼みを受けると二重に起きるので、鮮度を見る。
    if (r.op === 'wake' && (!fromScreen || r.createdAt < this.deps.now() - PEER_WAKE_FRESH_MS)) return fail(fromScreen ? 'expired' : 'bad-payload');
    const c = this.deps.control;
    if (!c || (r.op === 'wake' && !c.wake)) return fail('launch-failed', 'unsupported');
    try {
      if (r.op === 'send') await c.send(target, r.prompt);
      else if (r.op === 'wake') await c.wake!(target);
      else await c.stop(target);
    } catch (e) {
      return fail('launch-failed', clampText(e instanceof Error ? e.message : String(e)) ?? undefined);
    }
    let title: string;
    try { title = this.titleOf(target, ''); } catch { title = ''; }
    return { ok: true, sessionId: target, title };
  }

  private titleOf(sessionId: string, prompt: string): string {
    const s = this.deps.db
      .prepare('select s.custom_title, n.name, s.ai_title, s.first_prompt from sessions s left join session_notes n on n.session_id = s.id and n.deleted_at is null where s.id = ?')
      .get(sessionId) as { custom_title: string | null; name: string | null; ai_title: string | null; first_prompt: string | null } | undefined;
    return (s ? displayName(s, undefined) : null) ?? firstLine(prompt);
  }
}
