import { createHash, type Hash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough, Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isSafeKeyId, isSafeRelPath, type FileMetaIn } from '@agent-hangar/shared';
import type { AgentKind } from '../agent/types.ts';
import { remoteRoot } from '../config/cloud.ts';
import type { Db } from '../db/open.ts';
import { CloudError, LimitError, type CloudClient } from './client.ts';
import { remoteTranscriptPath } from './puller.ts';
import { RELAY_HOLD_MS, RELAY_KIND, relayLedgerKey, relayTargetOf } from './rebuild.ts';
import type { RosterStore } from './roster.ts';
import { sha256Stream } from './crypto.ts';
import type { Timers } from './engine.ts';
import { AGENT_SYNC, codexSyncPathOfFile, isExportAgent } from './agentSync.ts';
import { resolvePhysical } from '../provider/codex/transcript/logical.ts';
import { decompressZstd } from '../provider/codex/transcript/zstd.ts';
import { listRolloutFiles } from '../provider/codex/transcript/discover.ts';
import { transcriptLedgerKey } from './ledgerKey.ts';
import { noteBlobUpload, sweepSupersededBlobs } from './trashSweep.ts';
import type { RowKeyring } from './sealedClient.ts';
import type { SyncStateStore } from './state.ts';
import { transcriptsFrom } from './transcriptsFrom.ts';

/**
 * 上げる 1 件。origin は remote/ のコピーを上げ直すとき（作り直し、sync/rebuild.ts）だけ付け、元の PC の ID を入れる。
 * 付けたときの path は remote/<origin>/ の下のコピーで、台帳は relay: の鍵で引く。
 * provider は本文のエージェントで、省くと Claude である。
 * opencode の path は書き出しの保存先の `<会話>.json` で、待ち行列の見分けにだけ使う（上げる直前に書き出し直したファイルを読む）。
 * Codex の path は `$CODEX_HOME` の中の rollout の論理パス（`…/rollout-<時刻>-<UUID>.jsonl`）で、実体が .jsonl.zst なら展開して上げる。
 */
export type UploadTarget = { path: string; sessionId: string; agentId: string | null; origin?: string; provider?: AgentKind };

/**
 * opencode の本文の書き出しの口（provider/opencode/export.ts の OpencodeExporter）。
 * opencode の本文は opencode の SQLite にあり、監視できるファイルが無い。上げる直前に `session export` で JSON に書き出し、そのファイルを上げる。
 */
export type OpencodeExportSource = {
  /** 書き出しの保存先（`~/.agent-hangar/opencode/export`）。 */
  dir: string;
  /** 会話を書き出し直し、書いたファイルの絶対パスを返す。書けなければ null（前に書いたファイルは残る）。 */
  export(sessionId: string): Promise<string | null>;
};

/** Codex（ベータ）の本文の保存先。Codex を有効にしている間だけ渡す。 */
export type CodexRolloutSource = {
  /** `$CODEX_HOME`。rollout は sessions/YYYY/MM/DD/ と archived_sessions/ の下にある。 */
  home: string;
};

export type UploaderDeps = {
  /**
   * 本文の保存先の基準。Claude の本文は claudeDir（`~/.claude`）からの相対パスを封じたメタの path にする。
   * opencode の本文は書き出しの保存先（opencode）から読み、path は `opencode/<会話>.json` にする（sync/ledgerKey.ts の opencodeSyncPath）。
   */
  db: Db; deviceId: string; claudeDir: string; client: CloudClient;
  /**
   * opencode の本文の書き出しの口。呼ばれた時点の値を読む（serve の管理は同期より後に組むため）。
   * 省くか null なら、opencode の本文は上げない。
   */
  opencode?: () => OpencodeExportSource | null;
  /**
   * Codex の本文の保存先。呼ばれた時点の値を読む（設定の codexEnabled は途中で変わる）。
   * 省くか null なら、Codex の本文は上げない（Codex を有効にしていない PC の振る舞いを変えない）。
   */
  codex?: () => CodexRolloutSource | null;
  /** hangar の home。remote/ のコピーを上げ直すのに使う。省くとコピーは上げない。 */
  home?: string;
  /** R2 の鍵名を求める鍵の束。client（SealedCloudClient）と同じものを渡す。 */
  keyring: RowKeyring | Promise<RowKeyring>;
  state: SyncStateStore;
  /**
   * 名簿のコピー。remote/ のコピーを上げる前に、元の PC が新しいクラウドに居るかを見る。
   * この PC に持っているコピー（cached）だけを読み、Worker には読みに行かない。省くとコピーは上げない。
   */
  roster?: Pick<RosterStore, 'cached'>;
  now?: () => number; debounceMs?: number; timers?: Timers; isPaused: () => boolean;
  /** 会話の本文の入切（configKinds.transcript）。偽なら送りを全部止める。isPaused とは別で、メタの行の同期は続く。省くと入。 */
  isEnabled?: () => boolean;
  onError?: (path: string, message: string) => void;
};

const REAL_TIMERS: Timers = { setTimeout, clearTimeout, setInterval, clearInterval };
/** 本文の変化のたびにファイル全体を上げ直すので、待ち時間を短くすると転送量が跳ねる。 */
const DEBOUNCE_MS = 30_000;
/**
 * 一度上げた本文を、次に上げ直すまでの最短の間隔。
 *
 * R2 は部分更新ができないので、伸びている本文は上げ直すたびに全体を運ぶ。
 * 30 秒の待ち時間だけで上げ直すと、書き込みの続く数十 MB の本文が 1 時間に 100 回運ばれる。
 * 2026-09-30 はそれで R2 への put が 2,744 回、分けて上げた部分が 744 本になり、
 * Worker の CPU が無料プランの上限を超え、D1 の書き込みも枠の 80% に達して同期が止まった。
 *
 * まだ一度も上げていない本文には効かない（30 秒の待ち時間で上がる）。
 * run の終わり（`flushSession`）と `uploadFile` も待たない。止まった本文は間を置かずに送信される。
 * hangar の外で動いているセッションは終わりを知らせてこないが、間隔が明ければ最後の中身が上がる。
 */
export const REUPLOAD_GAP_MS = 10 * 60_000;
/**
 * 取り残しの走査が 1 度に積む数。
 * 本文は 1 件が数 MB になるので、初回の一括（フェーズ 0 の実測で gzip 後 750MB 前後）を
 * 一気に積まず、少しずつ流す。上げる仕事は 1 本の鎖に並ぶので、同時に流れるのは常に 1 件である。
 */
const SWEEP_BATCH = 20;
/** 走査で読む行数の余裕。諦めた記録で落ちる分を見越して多めに引き、上限まで詰めてから積む。 */
const SWEEP_SCAN_MULT = 5;
const toPosix = (p: string): string => p.split(path.sep).join('/');
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const agentIdOfKey = (key: string): string | null => /\/subagents\/agent-([0-9a-zA-Z]+)\.jsonl\.gz$/.exec(key)?.[1] ?? null;
/** LIKE のパターンに使う前に、ワイルドカード（% と _）を無害にする。端末 ID には _ が入りうる。 */
const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);

const SKIP_PREFIX = 'skipped:';
/** forgetMovedSkips を済ませたことの印（sync_state）。 */
const MOVED_SKIPS_KEY = 'movedSkipsForgotten';
/**
 * 諦めた項目をもう一度試す間隔。
 * RemotePuller と同じ値にしてある（ダウンロード側と上げる側で挙動を揃える）。
 */
export const RETRY_SKIPPED_AFTER_MS = 30 * 60_000;

/**
 * 何度やり直しても同じ答えが返る失敗かどうか。
 * 4xx はサーバが「この要求は受け取らない」と言っているので、送り直しても結果は変わらない。
 * 408（時間切れ）と 429（多すぎる）は後で通るので除く。
 * 426 は互換の版が合わないときで、この PC か Worker のどちらかを上げれば通るので除く（client.ts の CompatError）。
 * 上限の失敗（client.ts の LimitError）は、状態番号に依らず一時の失敗として扱う。端の 1027 は 4xx で届きうる。
 * 5xx と 0（繋がらなかった）は一時の失敗として待ち行列に残す。
 */
const isPermanentStatus = (status: number): boolean => status >= 400 && status < 500 && status !== 408 && status !== 426 && status !== 429;

/**
 * 何度やり直しても上がらない失敗。
 * 鍵に使えない ID と、4xx で断られた本文がそれで、待ち行列に残して繰り返しても結果は変わらない。
 * silent は「同じ接続先で既に知らせた」印で、そのときだけ onError を鳴らさない。
 */
class PermanentUploadError extends Error {
  constructor(message: string, readonly silent = false) { super(message); }
}

/**
 * 上げるのを諦めた項目の控え。
 * sync_state の skipped:<R2 の鍵> に JSON で残す。
 * メモリに置くと再起動した時点で消え、諦めたことを利用者に答えられなくなる。
 * RemotePuller の控えと同じ鍵の並びに置くが、鍵に自端末の ID が入るので互いの行は交わらない
 * （形も違うので、取り違えて読んでも parse ではじかれる）。
 */
type SkipRecord = { sha: string; size: number; status: number; message: string; at: number };

/** 控えを読む。手で書き換えられた行や、ダウンロード側の形の行は、同期を止めずに黙って捨てる。 */
function parseSkip(raw: string): SkipRecord | null {
  try {
    const v = JSON.parse(raw) as Partial<SkipRecord>;
    if (typeof v.sha !== 'string' || !v.sha) return null;
    if (typeof v.size !== 'number' || !Number.isFinite(v.size)) return null;
    return {
      sha: v.sha,
      size: v.size,
      status: typeof v.status === 'number' ? v.status : 0,
      message: typeof v.message === 'string' ? v.message : '',
      at: typeof v.at === 'number' && Number.isFinite(v.at) ? v.at : 0,
    };
  } catch {
    return null;
  }
}

/** 取り残しの走査が引く 1 行。uuid は Claude のセッション ID（R2 の鍵に入る方）である。 */
/** Codex の本文の台帳の鍵を、索引の行から求める SQL（主線は codex/<端末>/<UUID>.jsonl.gz、子は codex/<端末>/<親>/subagents/<子>.jsonl.gz）。AGENT_SYNC.codex.ledgerKey と同じ形。 */
const CODEX_LEDGER_SQL = `(@head || s.provider_session_id || case when t.agent_id is null then '' else '/subagents/' || t.agent_id end || '.jsonl.gz')`;

type SweepRow = { path: string; uuid: string; agentId: string | null; size: number };

/** 流れていくバイト列の指紋を取るだけの通り道。中身は持たない。 */
const hashTap = (h: Hash): Transform =>
  new Transform({
    transform(chunk: Buffer, _enc, cb) { h.update(chunk); cb(null, chunk); },
  });

/**
 * ローカルの本文を R2 に上げる。gzip と暗号化、メタの封は client（SealedCloudClient）が行う。
 * R2 の鍵名は今の世代の `/index` の鍵で求めた HMAC（`b/<自端末>/...`）で、パスとセッションの UUID は Worker に見えない。
 * 鍵名は端末ごとに分かれているので、他端末の本文を上書きすることはない。
 * ローカルの台帳（file_sync）と諦めた控えは、R2 の鍵名ではなく台帳の鍵（sync/ledgerKey.ts）で引く。
 * ログを一切出さない（本文も鍵も秘密も、例外の文言にも載せない）。
 */
export class TranscriptUploader {
  private readonly pending = new Map<string, UploadTarget>();
  /** この処理系で、諦めた項目を再試行した鍵。再起動すると空に戻る。 */
  private readonly retriedSinceBoot = new Set<string>();
  private sweepStmt: ReturnType<Db['prepare']> | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** 張ってあるタイマーの期限。 */
  private timerAt = 0;
  private syncedAtStmt: ReturnType<Db['prepare']> | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(private readonly deps: UploaderDeps) {}

  private get timers(): Timers { return this.deps.timers ?? REAL_TIMERS; }
  private now(): number { return this.deps.now ? this.deps.now() : Date.now(); }

  /**
   * opencode の会話のターンが終わった（sync/opencodeTurnEnd.ts）。Claude の noteChanged と同じ待ち行列に入れる。
   * 書き出しはここでは行わず、待ち時間（30 秒）と上げ直しの間隔（10 分）を通ったあと、上げる直前に 1 回だけ行う。
   * ターンの終わりのたびに書き出すと、その都度 opencode を起動することになるからである。
   */
  noteOpencode(sessionId: string): void {
    const t = this.opencodeTarget(sessionId);
    if (t) this.noteChanged(t);
  }

  /** opencode の会話の上げる 1 件。書き出しの口がまだ無ければ null。 */
  private opencodeTarget(sessionId: string): UploadTarget | null {
    const src = this.deps.opencode?.() ?? null;
    return src === null ? null : { provider: 'opencode', path: path.join(src.dir, `${sessionId}.json`), sessionId, agentId: null };
  }

  /** この PC の opencode の会話か。run の終わりと引き継ぎは会話の ID だけを渡してくるので、ここで見分ける。 */
  private isOpencodeSession(sessionId: string): boolean {
    this.opencodeStmt ??= this.deps.db.prepare("select 1 from sessions where provider = 'opencode' and provider_session_id = ? limit 1");
    return this.opencodeStmt.get(sessionId) !== undefined;
  }

  private opencodeStmt: ReturnType<Db['prepare']> | null = null;

  /** この PC の、消していない（ゴミ箱に入れていない）opencode の会話か。書き出しの直前と直後に見る。 */
  private isLiveOpencodeSession(sessionId: string): boolean {
    this.liveOpencodeStmt ??= this.deps.db.prepare("select 1 from sessions where provider = 'opencode' and provider_session_id = ? and deleted_at is null limit 1");
    return this.liveOpencodeStmt.get(sessionId) !== undefined;
  }

  private liveOpencodeStmt: ReturnType<Db['prepare']> | null = null;

  private transcriptOn(): boolean { return this.deps.isEnabled?.() !== false; }

  /** 索引化が変化を見たファイルを待ち行列に入れる。1 件目から 30 秒後にまとめて上げる。 */
  noteChanged(f: UploadTarget): void {
    if (this.stopped) return;
    // 本文の同期が切の間は積まない。止めている間に動いた分は、入に戻したあとの走査（sweep）が台帳から検出する。
    if (!this.transcriptOn()) return;
    // Codex を有効にしていない間は積まない。
    if (f.provider === 'codex' && this.codexSource() === null) return;
    this.pending.set(f.path, f);
    // 待ち時間はずらさない。書き込みが続くセッションでも、30 秒に 1 度は見に行く（上げ直すかは REUPLOAD_GAP_MS で決まる）。
    this.arm(this.deps.debounceMs ?? DEBOUNCE_MS);
  }

  /**
   * 待ち行列を流すタイマーを張る。タイマーは 1 つで、いちばん早い期限に合わせる。
   * 張ってある期限より遅ければ何もしない（待ち時間をずらさない）。早ければ張り直す。
   * 張り直さないと、上げ直しの待ち（最大 10 分）が張ったタイマーの下で、新しい本文の 30 秒の待ち時間が埋もれる。
   */
  private arm(ms: number): void {
    if (this.stopped) return;
    const at = this.now() + ms;
    if (this.timer) {
      if (this.timerAt <= at) return;
      this.timers.clearTimeout(this.timer);
    }
    this.timerAt = at;
    this.timer = this.timers.setTimeout(() => { this.timer = null; this.startFlush(); }, ms);
    (this.timer as { unref?: () => void }).unref?.();
  }

  /**
   * 上げ直しの間隔が明けるまでの残り。0 なら今すぐ上げてよい。
   * 一度も上げていない本文と、鍵に使えない ID（上げる側で知らせる）は待たない。
   */
  private reuploadWait(f: UploadTarget): number {
    const key = this.ledgerKeyOf(f);
    if (key === null) return 0;
    this.syncedAtStmt ??= this.deps.db.prepare('select synced_at from file_sync where key = ?');
    const row = this.syncedAtStmt.get(key) as { synced_at: number } | undefined;
    if (!row) return 0;
    // 上げた時刻が今より先なのは時計が戻ったときで、その時刻はもう当てにならない。
    // 待たせると、見るたびに「まだ先」になって永久に上げ直せない。待たずに上げ、時刻を今で刻み直す。
    const now = this.now();
    if (row.synced_at > now) return 0;
    return Math.max(0, row.synced_at + REUPLOAD_GAP_MS - now);
  }

  /** 上げる仕事は 1 本の鎖に並べ、同じファイルに対する putFile が重ならないようにする。 */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.then(() => undefined, () => undefined);
    return next;
  }

  /**
   * いま鎖に並んでいる仕事が終わるまで待つ。
   * タイマー越しに始まった上げ（`noteChanged` の待ち時間）は誰も約束を持たないので、
   * テストと終了処理はここで待ち合わせる。マイクロタスクの回数に頼らない。
   */
  async idle(): Promise<void> {
    for (;;) {
      const c = this.chain;
      await c.then(() => undefined, () => undefined);
      if (this.chain === c) return; // 待っている間に新しい仕事が並んだら、それも待つ。
    }
  }

  /** 誰も戻り値を待たない上げを始める。約束を捨てるので、未処理の失敗で落ちないように、ここで受け止めておく。 */
  private startFlush(): void { void this.flushAll().catch(() => {}); }

  /**
   * 走査が検出する本文の下限（mtime）。
   * クラウドを使い始めた時刻で、sync_state から毎回読み直す。
   * 読み直すのは、hangar cloud backfill が床を落としたときに、立て直しを待たず次の走査から効かせるためである。
   * 0 は床なしで、刻む前から参加していた端末はここに来る。
   */
  private transcriptFloor(): number { return transcriptsFrom(this.deps.state); }

  /**
   * 取り残しの走査。
   * ローカルの台帳（transcript_files）と上げた台帳（file_sync）を突き合わせ、まだ上がっていない本文を積む。
   * 索引は「変化したファイル」しか知らせないので、これが無いと、いま動いている本文でも
   * 索引が先に済んでいた分は取り残される（設定の同期の pushChanged と同じ役目である）。
   *
   * 検出するのは、クラウドを使い始めた時刻より後に動いた本文だけである（sync/transcriptsFrom.ts の床）。
   * 参加より前に止まっている本文まで上げると、この PC に溜まった何百件かをそのまま R2 へ押し込むことになる。
   * 上げたければ、そのセッションを再開すればよい（ファイルが動くので索引が noteChanged を鳴らす）。
   * 全部まとめて上げ直したいときは hangar cloud backfill で床を落とす。
   * 戻り値は新たに積んだ件数である。
   *
   * limit に Infinity を渡すと、取り残しを 1 度に全部積む。
   * 一時停止中の「今すぐ同期」の 1 周がそう呼ぶ（次の走査が来ないので、ここで上げきる）。
   */
  sweep(limit: number = SWEEP_BATCH): number {
    if (this.stopped || limit <= 0 || !this.transcriptOn()) return 0;
    // 止まっているあいだは外と話さない。走査で積んでも上げずに捨てるだけなので、そもそも引かない。
    if (this.deps.isPaused()) return 0;
    if (!isSafeKeyId(this.deps.deviceId)) return 0;
    this.forgetMovedSkips();
    const rows = this.sweepStatement().all({ head: `transcripts/${this.deps.deviceId}/`, from: this.transcriptFloor(), limit: Number.isFinite(limit) ? limit * SWEEP_SCAN_MULT : -1 }) as SweepRow[];
    let queued = 0;
    for (const r of rows) {
      if (queued >= limit) break;
      if (this.pending.has(r.path)) continue; // 既に並んでいる。
      const key = this.safeKey(r.uuid, r.agentId);
      if (key === null) continue; // 鍵に使えない ID は上げようがない。走査では黙って飛ばす。
      const rec = this.readSkip(key);
      // 諦めた項目を毎回また積まない。待ち時間が明けるまでは引かない。
      if (rec && !this.mayRetrySkipped(key, rec, r.size, null)) continue;
      this.noteChanged({ path: r.path, sessionId: r.uuid, agentId: r.agentId });
      queued++;
    }
    if (queued < limit) queued += this.sweepCodex(limit - queued);
    if (queued < limit) queued += this.sweepRelays(limit - queued);
    // 走査で検出したものは、もう遅れている。デバウンスの待ち時間を待たずに流す。
    if (queued > 0) this.startFlush();
    return queued;
  }

  /**
   * 前の版が、移る前の本文を今の ID の鍵で送って断られた控え（invalid key）を 1 度だけ外す。
   * 残すと、送る必要の無い本文が画面の「諦めた本文」に数えられ続ける。本当に送れない本文なら、次の走査でまた控えが付く。
   */
  private forgetMovedSkips(): void {
    if (this.deps.state.get(MOVED_SKIPS_KEY) !== null) return;
    this.deps.db.prepare("delete from sync_state where key like ? and instr(value, 'invalid key') > 0").run(`${SKIP_PREFIX}transcripts/${this.deps.deviceId}/%`);
    this.deps.state.set(MOVED_SKIPS_KEY, '1');
  }

  /**
   * 取り残しが何件あるかを数える。数えられないときは null を返す。
   *
   * 画面に出す「未送信の本文 N」は、今後上がるものの数である。
   * 走査は 1 回 20 件ずつなので、この数は「追いつくまでに何周かかるか」の目安になる。
   * 走査と同じ床（使い始めた時刻）で区切る。区切らないと、上げる予定の無い本文が画面に並び続ける。
   * 一度諦めた本文は数に入れない。画面には「諦めた本文 N」として別に出るので、入れると二重に数える。
   * 走査は待ち時間が明けるたびに積み直すので、諦めた本文が上がり直すことはある。
   * そのとき、この数より多くの件数が実際には上がる。
   * 端末の ID が鍵に使えない形のときは、そもそも上げようがないので数えない。
   */
  pendingSweep(): number | null {
    if (!isSafeKeyId(this.deps.deviceId)) return null;
    try {
      const row = this.countStatement().get({ head: `transcripts/${this.deps.deviceId}/`, from: this.transcriptFloor(), skip: SKIP_PREFIX }) as { n: number } | undefined;
      return (row?.n ?? 0) + this.countCodex() + this.countRelays();
    } catch {
      // 数えられないことは、同期そのものを止める理由にはならない。
      return null;
    }
  }

  private countStmt: ReturnType<Db['prepare']> | null = null;

  /**
   * 取り残しを数える 1 文。
   * 土台は sweepStatement と同じ突き合わせ（床も同じ）だが、数えないものが 2 つある。
   *
   * 1 つは消したセッションの本文である。
   * 消したセッションは掘り起こさないと決めたので（論理削除）、その本文は上がる予定に入らない。
   * 2 つめは諦めた本文である。
   * 走査は sync_state の `skipped:` の控えに当たるものを飛ばし続けるので、
   * 数に残しておくと「未送信の本文 N」が N のまま永久に減らない。
   *
   * なお sweepStatement の側はどちらの条件も持たない。
   * 消したセッションの本文はいまも雲へ上がるので、その食い違いは別に閉じる必要がある。
   */
  private countStatement(): ReturnType<Db['prepare']> {
    this.countStmt ??= this.deps.db.prepare(`
      select count(*) as n
      from transcript_files t
      join sessions s on s.id = t.session_id
      left join file_sync fs on fs.key = (case when t.agent_id is null
        then @head || s.provider_session_id || '.jsonl.gz'
        else @head || s.provider_session_id || '/subagents/agent-' || t.agent_id || '.jsonl.gz' end)
      left join sync_state sk on sk.key = @skip || (case when t.agent_id is null
        then @head || s.provider_session_id || '.jsonl.gz'
        else @head || s.provider_session_id || '/subagents/agent-' || t.agent_id || '.jsonl.gz' end)
      where t.device_id is null and s.provider = 'claude-code' and instr(t.path, s.provider_session_id) > 0 and s.deleted_at is null and sk.key is null and t.mtime >= @from
        and (fs.key is null or fs.size < t.size)`);
    return this.countStmt;
  }

  /**
   * 上がっていない本文を引く 1 文。
   * file_sync に行が無いものと、索引が見た大きさより小さいものしか上げていないものを検出する。
   * 本文は末尾に足されるだけなので、上げた大きさが索引の見た大きさ以上なら取り残しは無い。
   * @from はクラウドを使い始めた時刻で、それより前に止まった本文は引かない。
   * 会話が別の ID の本文へ移った後（indexer/continuedIn.ts）の、元の本文とその子の本文は引かない。鍵は今の ID で作るので、別の会話の本文として送ることになる。
   * 突き合わせを大きさで先に絞っておくと、走査のたびに全部の指紋を取り直さずに済む。
   */
  private sweepStatement(): ReturnType<Db['prepare']> {
    this.sweepStmt ??= this.deps.db.prepare(`
      select t.path as path, s.provider_session_id as uuid, t.agent_id as agentId, t.size as size
      from transcript_files t
      join sessions s on s.id = t.session_id
      left join file_sync fs on fs.key = (case when t.agent_id is null
        then @head || s.provider_session_id || '.jsonl.gz'
        else @head || s.provider_session_id || '/subagents/agent-' || t.agent_id || '.jsonl.gz' end)
      where t.device_id is null and s.provider = 'claude-code' and instr(t.path, s.provider_session_id) > 0 and s.deleted_at is null and t.mtime >= @from and (fs.key is null or fs.size < t.size)
      order by t.mtime desc
      limit @limit`);
    return this.sweepStmt;
  }

  private codexSource(): CodexRolloutSource | null { return this.deps.codex?.() ?? null; }

  private codexSweepStmt: ReturnType<Db['prepare']> | null = null;
  private codexCountStmt: ReturnType<Db['prepare']> | null = null;

  /**
   * Codex の本文の取り残しを引く 1 文。Claude の sweepStatement と同じ突き合わせを、Codex の台帳の鍵（`codex/<端末>/<UUID>.jsonl.gz`）で行う。
   * transcript_files の path は論理パスで、size は実体の大きさである。.jsonl.zst の実体は上げた jsonl より小さいので、圧縮されただけでは積み直さない。
   */
  private codexSweepStatement(): ReturnType<Db['prepare']> {
    this.codexSweepStmt ??= this.deps.db.prepare(`
      select t.path as path, s.provider_session_id as uuid, t.agent_id as agentId, t.size as size
      from transcript_files t
      join sessions s on s.id = t.session_id
      left join file_sync fs on fs.key = ${CODEX_LEDGER_SQL}
      where t.device_id is null and s.provider = 'codex' and s.deleted_at is null and t.mtime >= @from and (fs.key is null or fs.size < t.size)
      order by t.mtime desc
      limit @limit`);
    return this.codexSweepStmt;
  }

  /** Codex の本文の取り残しのうち、まだ上げていないものを積む。Codex を有効にしていなければ何もしない。戻り値は積んだ件数。 */
  private sweepCodex(limit: number): number {
    if (limit <= 0 || this.codexSource() === null) return 0;
    const rows = this.codexSweepStatement().all({ head: `codex/${this.deps.deviceId}/`, from: this.transcriptFloor(), limit: Number.isFinite(limit) ? limit * SWEEP_SCAN_MULT : -1 }) as SweepRow[];
    let queued = 0;
    for (const r of rows) {
      if (queued >= limit) break;
      if (this.pending.has(r.path)) continue;
      const t: UploadTarget = { provider: 'codex', path: r.path, sessionId: r.uuid, agentId: r.agentId };
      const key = this.ledgerKeyOf(t);
      if (key === null) continue;
      const rec = this.readSkip(key);
      if (rec && !this.mayRetrySkipped(key, rec, r.size, null)) continue;
      this.noteChanged(t);
      queued++;
    }
    return queued;
  }

  /** 未送信に数える Codex の本文の数。sweepCodex が積むものと同じ条件で、消した会話と諦めた本文は数えない。Codex を有効にしていなければ 0。 */
  private countCodex(): number {
    if (this.codexSource() === null) return 0;
    this.codexCountStmt ??= this.deps.db.prepare(`
      select count(*) as n
      from transcript_files t
      join sessions s on s.id = t.session_id
      left join file_sync fs on fs.key = ${CODEX_LEDGER_SQL}
      left join sync_state sk on sk.key = @skip || ${CODEX_LEDGER_SQL}
      where t.device_id is null and s.provider = 'codex' and s.deleted_at is null and sk.key is null and t.mtime >= @from
        and (fs.key is null or fs.size < t.size)`);
    const row = this.codexCountStmt.get({ head: `codex/${this.deps.deviceId}/`, from: this.transcriptFloor(), skip: SKIP_PREFIX }) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /** この PC の Codex の会話の、ローカルの rollout（論理パス）。run の終わりと引き継ぎが会話の ID だけを渡してくるので、索引の台帳から引く。 */
  private codexTargets(sessionUuid: string): UploadTarget[] {
    if (this.codexSource() === null) return [];
    // 子（サブエージェント）の rollout も、親の会話の行（agent_id が子）に入っている。
    this.codexFilesStmt ??= this.deps.db.prepare(`select t.path path, t.agent_id agentId from transcript_files t join sessions s on s.id = t.session_id
      where s.provider = 'codex' and s.provider_session_id = ? and t.device_id is null`);
    const rows = this.codexFilesStmt.all(sessionUuid) as { path: string; agentId: string | null }[];
    if (rows.length > 0) return rows.map((r) => ({ provider: 'codex', path: r.path, sessionId: sessionUuid, agentId: r.agentId }));
    // 索引がまだ見ていない（開始直後、30 秒の待ち時間の中の）会話は、$CODEX_HOME を走査して thread の UUID で探す。
    // 引き継ぎの頼みに答える前（sync/takeoverResponder.ts）に、1 度も上がっていない会話を上げるためである。Codex の会話の行があるときだけ探す。
    const known = this.deps.db.prepare("select 1 from sessions where provider = 'codex' and provider_session_id = ? and deleted_at is null").get(sessionUuid) !== undefined;
    if (!known || !AGENT_SYNC.codex.isSessionId(sessionUuid)) return [];
    const src = this.codexSource();
    const found = src ? listRolloutFiles(src.home).files.filter((x) => x.sessionId === sessionUuid) : [];
    return found.map((f) => ({ provider: 'codex', path: f.path, sessionId: sessionUuid, agentId: f.agentId }));
  }

  private codexFilesStmt: ReturnType<Db['prepare']> | null = null;

  /**
   * 作り直しで置いた remote/ のコピー（sync/rebuild.ts の RELAY_KIND の行）のうち、まだ上げていないものを積む。
   * コピーは元の PC の ID を origin にして、自分の device_id の下へ上げる。床（transcriptsFrom）は見ない。作り直しが名指しで置いたものだからである。
   * 上げるのは、作り直しから RELAY_HOLD_MS が過ぎ、元の PC が新しいクラウドの名簿に居ないものだけである（relayGate）。
   * 名簿に居る PC のコピーと、ファイルの消えたコピーは、台帳から落とす。
   * 戻り値は新たに積んだ件数である。
   */
  private sweepRelays(limit: number): number {
    const home = this.deps.home;
    if (home === undefined || limit <= 0) return 0;
    const present = this.relayGate();
    if (present === null) return 0;
    const rows = this.deps.db
      .prepare("select key, path, device_id origin from file_sync where kind = ? and sha256 = '' order by key limit ?")
      .all(RELAY_KIND, Number.isFinite(limit) ? limit * SWEEP_SCAN_MULT : -1) as { key: string; path: string; origin: string }[];
    let queued = 0;
    for (const r of rows) {
      if (queued >= limit) break;
      // 元の PC が新しいクラウドに参加し直していれば、その PC が自分で上げる。コピーは上げずに台帳から落とす。
      if (present.has(r.origin)) { this.dropRelay(r.key); continue; }
      const t = relayTargetOf(r.path);
      if (t === null) continue;
      let abs: string;
      try { abs = remoteTranscriptPath(home, r.origin, r.path); } catch { continue; }
      // コピーのファイルが消えていれば上げようがない。残すと「未送信」に数え続けるので落とす。
      if (!fs.existsSync(abs)) { this.dropRelay(r.key); continue; }
      if (this.pending.has(abs)) continue;
      const rec = this.readSkip(r.key);
      if (rec && !this.mayRetrySkipped(r.key, rec, 0, null)) continue;
      this.noteChanged({ path: abs, sessionId: t.sessionId, agentId: t.agentId, origin: r.origin });
      queued++;
    }
    return queued;
  }

  /**
   * remote/ のコピーを今上げてよいかの関所。
   * 作り直し（sync_state の rebuiltAt）から RELAY_HOLD_MS のうちは null を返す。元の PC が参加し直して自分で上げるのを待つ。
   * 名簿のコピーをまだ持っていないときも null を返す（今回は上げない）。走査のたびに GET /roster を増やさないよう、Worker には読みに行かない。
   * どちらでもなければ、新しいクラウドの名簿に居る PC の ID の集まりを返す。
   */
  private relayGate(): Set<string> | null {
    if (this.now() - this.deps.state.getNumber('rebuiltAt', 0) < RELAY_HOLD_MS) return null;
    const read = this.deps.roster?.cached() ?? null;
    return read === null ? null : new Set(read.roster.entries.map((e) => e.id));
  }

  /** 上げないコピーを台帳から落とす。諦めた控えも一緒に消す（諦めた本文 N に残さない）。 */
  private dropRelay(key: string): void {
    this.deps.db.prepare('delete from file_sync where key = ? and kind = ?').run(key, RELAY_KIND);
    this.clearSkip(key);
  }

  /**
   * 未送信に数えるコピーの数。sweepRelays が積むものと同じ条件で数える。
   * 保留の間と名簿のコピーが無い間は 0 である（走査が積まないので、数に残すと「未送信 N」が減らない）。
   * 名簿に居る PC のコピーと、ファイルの消えたコピーと、諦めたコピーは数えない。
   */
  private countRelays(): number {
    const home = this.deps.home;
    if (home === undefined) return 0;
    const present = this.relayGate();
    if (present === null) return 0;
    const rows = this.deps.db
      .prepare("select fs.path path, fs.device_id origin from file_sync fs left join sync_state sk on sk.key = ? || fs.key where fs.kind = ? and fs.sha256 = '' and sk.key is null")
      .all(SKIP_PREFIX, RELAY_KIND) as { path: string; origin: string }[];
    let n = 0;
    for (const r of rows) {
      if (present.has(r.origin) || relayTargetOf(r.path) === null) continue;
      try { if (fs.existsSync(remoteTranscriptPath(home, r.origin, r.path))) n++; } catch { /* 鍵に使えない形は上げようがない。 */ }
    }
    return n;
  }

  /**
   * 待ち行列を流す。上げ直しの間隔が明けていない本文は待ち行列に残し、明ける時刻にタイマーを張り直す。
   * 張り直すので、知らせが止んだ後も最後の中身は必ず上がる。
   */
  flushAll(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.transcriptOn()) return;
      let wait = Infinity;
      for (const f of [...this.pending.values()]) {
        const w = this.reuploadWait(f);
        if (w > 0) { wait = Math.min(wait, w); continue; }
        await this.attempt(f);
      }
      if (wait !== Infinity) this.arm(wait);
    });
  }

  /**
   * run の終了と「この PC で再開」から呼ぶ。待ち行列と、既に上げたことのある鍵の両方を見る。
   * opencode の会話は、待ち行列に無くても書き出し直して上げる（上げ直しの間隔は待たない）。Codex の会話も、索引の台帳の rollout を同じく上げる。
   */
  flushSession(sessionUuid: string): Promise<void> {
    return this.enqueue(async () => {
      if (!this.transcriptOn()) return;
      const targets = new Map<string, UploadTarget>();
      for (const f of this.pending.values()) if (f.sessionId === sessionUuid) targets.set(f.path, f);
      for (const f of this.knownTargets(sessionUuid)) if (!targets.has(f.path)) targets.set(f.path, f);
      const oc = this.isOpencodeSession(sessionUuid) ? this.opencodeTarget(sessionUuid) : null;
      if (oc && !targets.has(oc.path)) targets.set(oc.path, oc);
      // Codex の会話は、待ち行列に無くても索引の台帳の rollout を上げる（上げ直しの間隔は待たない。中身が前と同じなら PUT しない）。
      for (const f of this.codexTargets(sessionUuid)) if (!targets.has(f.path)) targets.set(f.path, f);
      for (const f of targets.values()) await this.attempt(f);
    });
  }

  /** file_sync に残っている自端末の鍵から、そのセッションのローカルのファイルを引き直す。 */
  private knownTargets(sessionUuid: string): UploadTarget[] {
    if (!this.safeKey(sessionUuid, null)) return [];
    const head = `transcripts/${this.deps.deviceId}/${sessionUuid}`;
    const rows = this.deps.db
      .prepare("select key, path from file_sync where kind = 'transcript' and device_id = ? and (key = ? or key like ? escape '\\')")
      .all(this.deps.deviceId, `${head}.jsonl.gz`, `${escapeLike(head)}/subagents/%`) as { key: string; path: string }[];
    return rows
      .filter((r) => isSafeRelPath(r.path))
      .map((r) => ({ path: path.join(this.deps.claudeDir, r.path), sessionId: sessionUuid, agentId: agentIdOfKey(r.key) }));
  }

  private safeKey(sessionUuid: string, agentId: string | null): string | null {
    try { return transcriptLedgerKey(this.deps.deviceId, sessionUuid, agentId); } catch { return null; }
  }

  /** remote/ のコピーか。元の PC の ID が自分と違うときだけコピーとして上げる。opencode のコピー（remote/<PC>/opencode/）は上げ直さない（作り直しが上げ直すのは projects/ の下だけ。sync/rebuild.ts）。 */
  private isRelay(f: UploadTarget): f is UploadTarget & { origin: string } {
    return AGENT_SYNC[f.provider ?? 'claude-code'].relays && f.origin !== undefined && f.origin !== this.deps.deviceId;
  }

  /** remote/ のコピーの、remote/<origin>/ から見た相対パス。外を指すものは null。 */
  private relayRel(f: UploadTarget & { origin: string }): string | null {
    if (this.deps.home === undefined || !isSafeKeyId(f.origin)) return null;
    const rel = toPosix(path.relative(path.join(remoteRoot(this.deps.home), f.origin), f.path));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !isSafeRelPath(rel) || relayTargetOf(rel) === null) return null;
    return rel;
  }

  /** 上げる 1 件の台帳の鍵。自分の本文は transcripts/<自分>/...（opencode と Codex はその行の鍵）、remote/ のコピーは relay: の鍵である。使えなければ null。 */
  private ledgerKeyOf(f: UploadTarget): string | null {
    if (f.provider !== undefined && f.provider !== 'claude-code') {
      try { return AGENT_SYNC[f.provider].ledgerKey(this.deps.deviceId, f.sessionId, f.agentId); } catch { return null; }
    }
    if (!this.isRelay(f)) return this.safeKey(f.sessionId, f.agentId);
    const rel = this.relayRel(f);
    return rel === null ? null : relayLedgerKey(f.origin, rel);
  }

  private readSkip(key: string): SkipRecord | null {
    const raw = this.deps.state.get(`${SKIP_PREFIX}${key}`);
    return raw === null ? null : parseSkip(raw);
  }

  private clearSkip(key: string): void { this.deps.state.set(`${SKIP_PREFIX}${key}`, null); }

  /**
   * 諦めた項目を残し、知らせるかどうかを決める。
   * 同じ中身で同じ接続先に断られたときは鳴らさない（30 分ごとに同じ知らせが出ると、本当の失敗が埋もれる）。
   */
  private noteSkip(key: string, rec: SkipRecord, prev: SkipRecord | null): boolean {
    this.deps.state.set(`${SKIP_PREFIX}${key}`, JSON.stringify(rec));
    this.retriedSinceBoot.add(key); // いま試したので、この処理系での「再起動の 1 回」は使い切っている。
    return !prev || prev.sha !== rec.sha || prev.status !== rec.status;
  }

  /**
   * 諦めた項目を、もう一度雲に出してよいか。
   * 直りようのない失敗なので、次のどれかに当たるまでは雲に触らない。
   * 1. この処理系で起動してから一度も試していない（再起動したら 1 度だけ試す）。
   * 2. 前の失敗から 30 分たった。
   * 3. 中身が入れ替わって前より小さくなった（大きすぎて断られた項目が、通るようになりうる唯一の変化である）。
   */
  private mayRetrySkipped(key: string, rec: SkipRecord, size: number, sha: string | null): boolean {
    // 数えるのは noteSkip の側だけにする。ここで印を付けると、走査の判定が上げる側の 1 回分を食ってしまう。
    if (!this.retriedSinceBoot.has(key)) return true;
    if (this.now() - rec.at >= RETRY_SKIPPED_AFTER_MS) return true;
    return size < rec.size && sha !== rec.sha;
  }

  /**
   * 上げるのを諦めた項目。利用者に見せるために残してある。
   * sync_state から読むので、サーバを再起動した後も答えられる。
   */
  skippedUploads(): { key: string; status: number; message: string; at: number }[] {
    const rows = this.deps.db.prepare('select key, value from sync_state where key like ? order by key').all(`${SKIP_PREFIX}%`) as { key: string; value: string }[];
    const out: { key: string; status: number; message: string; at: number }[] = [];
    for (const r of rows) {
      const rec = parseSkip(r.value);
      if (rec) out.push({ key: r.key.slice(SKIP_PREFIX.length), status: rec.status, message: rec.message, at: rec.at });
    }
    return out;
  }

  /** 失敗を利用者へ知らせる。同じ接続先で既に知らせた諦めだけは、鳴らさずに控えの更新で済ませる。 */
  private report(p: string, e: unknown): void {
    if (e instanceof PermanentUploadError && e.silent) return;
    this.deps.onError?.(p, errorMessage(e));
  }

  private async attempt(f: UploadTarget): Promise<void> {
    try {
      await this.upload(f);
      this.pending.delete(f.path);
    } catch (e) {
      // 送信の失敗は待ち行列に残して次の機会に送り直す。直りようのない失敗だけ下ろす。
      if (e instanceof PermanentUploadError) this.pending.delete(f.path);
      this.report(f.path, e);
    }
  }

  async uploadFile(f: UploadTarget): Promise<'uploaded' | 'unchanged' | 'skipped'> {
    return this.enqueue(async () => {
      if (!this.transcriptOn()) return 'skipped' as const;
      try {
        const r = await this.upload(f);
        this.pending.delete(f.path);
        return r;
      } catch (e) {
        if (e instanceof PermanentUploadError) this.pending.delete(f.path);
        this.report(f.path, e);
        return 'skipped' as const;
      }
    });
  }

  private async upload(f: UploadTarget): Promise<'uploaded' | 'unchanged' | 'skipped'> {
    if (this.deps.isPaused()) return 'skipped';
    const relay = this.isRelay(f);
    // 「この PC で再開」で譲ったセッションは、他の PC が所有者なので上げない。remote/ のコピーは元の PC の本文なので、譲ったかどうかに依らない。
    if (!relay && this.deps.state.isYielded(f.sessionId)) return 'skipped';
    const exported = isExportAgent(f.provider);
    const codex = f.provider === 'codex';
    // 読むファイル。Claude の本文は f.path、opencode の本文は書き出し直したファイル、Codex の本文は論理パスの実体（.jsonl か .jsonl.zst）である。
    let file = f.path;
    let rel = '';
    let key = '';
    // Codex の .jsonl.zst を展開した中身。上げるのはこの jsonl である。
    let inflated: Buffer | null = null;
    if (exported) {
      const unit = AGENT_SYNC[f.provider!];
      const src = this.deps.opencode?.() ?? null;
      if (src === null) return 'skipped';
      // 鍵に使えない ID は書き出す前に断る（保存先の外を指す名前で opencode を起動しない）。
      try {
        key = unit.ledgerKey(this.deps.deviceId, f.sessionId, null);
        rel = unit.syncPath!(f.sessionId);
      } catch (e) { throw new PermanentUploadError(errorMessage(e)); }
      // 消した（ゴミ箱に入れた）会話は書き出さない。消すと書き出しのファイルも消える（sessions/trash.ts）ので、
      // 遅れて走る書き出し（run の終わりの 2 回目、待ち行列の待ち時間）がファイルを作り直して残すことになる。
      if (!this.isLiveOpencodeSession(f.sessionId)) return 'skipped';
      // 本文は opencode の DB にあるので、上げる直前に書き出し直す。書き出せなければ（opencode が無い、会話が消えた）今回は上げない。
      const out = await src.export(f.sessionId);
      if (out === null) return 'skipped';
      // 書き出しの最中に消されたら、書いたファイルを消して上げない。消す側はもう書き出しを片付け終えている。
      if (!this.isLiveOpencodeSession(f.sessionId)) {
        try { fs.rmSync(out, { force: true }); } catch { /* 消せなくても上げはしない */ }
        return 'skipped';
      }
      file = out;
    }
    if (codex) {
      const src = this.codexSource();
      if (src === null) return 'skipped';
      try { key = AGENT_SYNC.codex.ledgerKey(this.deps.deviceId, f.sessionId, f.agentId); } catch (e) { throw new PermanentUploadError(errorMessage(e)); }
      // 保存先（sessions/YYYY/MM/DD/ か archived_sessions/）と名前からコピーの path を組む。$CODEX_HOME の外と rollout でない名前は上げない。
      const r = codexSyncPathOfFile(src.home, f.path);
      if (r === null || AGENT_SYNC.codex.sessionOfPath(r) !== (f.agentId ?? f.sessionId)) return 'skipped';
      rel = r;
      const phys = resolvePhysical(f.path);
      if (phys === null) return 'skipped';
      file = phys.path;
      if (phys.compressed) {
        // 展開してから指紋を取る。名前が .jsonl から .jsonl.zst に変わっただけなら、指紋は前と同じになる。
        try { inflated = decompressZstd(fs.readFileSync(file)); } catch (e) {
          // 圧縮の途中で消えた（.jsonl に戻った）なら、次の機会に上げる。壊れた zst は上げようがない。
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'skipped';
          throw new PermanentUploadError(errorMessage(e));
        }
      }
    }
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch { return 'skipped'; }
    if (!st.isFile()) return 'skipped';
    // 本文の origin は、自分の本文なら自分、remote/ のコピーなら元の PC である。R2 の鍵名と封じたメタに入る。
    const origin = relay ? f.origin! : this.deps.deviceId;
    // opencode の本文の鍵と path は、書き出しの前に決めてある（opencode のコピーは relay にならない）。
    if (relay) {
      const r = this.relayRel(f as UploadTarget & { origin: string });
      if (r === null) return 'skipped';
      rel = r;
      key = relayLedgerKey(origin, rel)!;
    } else if (!exported && !codex) {
      rel = toPosix(path.relative(this.deps.claudeDir, f.path));
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !isSafeRelPath(rel)) return 'skipped';
      // 台帳の鍵の形が通らない ID は上げ損ねとして知らせる（黙って skipped にしない）。
      try { key = transcriptLedgerKey(this.deps.deviceId, f.sessionId, f.agentId); } catch (e) { throw new PermanentUploadError(errorMessage(e)); }
    }

    // 指紋も本文も「stat した時点の長さ」までに限って読む。
    // 実行中のセッションは読んでいる最中に伸びるので、限らないと sha256 と中身が食い違う。
    const plain = inflated;
    const size = plain === null ? st.size : plain.length;
    const source = (): Readable => (plain !== null ? Readable.from([plain]) : size === 0 ? Readable.from([]) : fs.createReadStream(file, { start: 0, end: size - 1 }));
    const sha = await sha256Stream(source());
    const skip = this.readSkip(key);
    const prev = this.deps.db.prepare('select sha256, path from file_sync where key = ?').get(key) as { sha256: string; path: string } | undefined;
    // Codex は、中身が同じでも保存先が変わった（アーカイブした、戻した）なら上げ直す。印はコピーの path で運ぶからである。
    if (prev?.sha256 === sha && (!codex || prev.path === rel)) { if (skip) this.clearSkip(key); return 'unchanged'; }
    // 直りようのない失敗で諦めた接続先には、待ち時間が明けるまで雲に触らない。
    // 本文は変化のたびに全体を上げ直すので、送り直すたびに転送量を無料枠から削ることになる。
    if (skip && !this.mayRetrySkipped(key, skip, size, sha)) return 'skipped';

    // R2 の鍵名は、今の世代の鍵で求める。同じ世代のあいだは同じ鍵名なので、上げ直しは同じオブジェクトへの上書きになる。
    // 鍵名とメタと本文は同じ世代で封じる（世代を回した直後なら client が断り、次の機会に求め直す）。
    const cur = (await this.deps.keyring).current();
    let blobKey: string;
    // opencode の本文は Claude と別の入力の HMAC で求める（Claude の鍵名は変えない）。種類は Worker が受ける transcript のままで、path で見分ける。
    try {
      blobKey = await AGENT_SYNC[f.provider ?? 'claude-code'].blobKey(cur.index, this.deps.deviceId, origin, f.sessionId, f.agentId);
    } catch (e) { throw new PermanentUploadError(errorMessage(e)); }
    const meta: FileMetaIn = { key: blobKey, epoch: cur.epoch, path: rel, kind: 'transcript', sha256: sha, size, mtime: Math.floor(st.mtimeMs), origin };
    // R2 は部分更新ができないので、変化のたびにファイル全体を上げ直す（gzip と暗号化は client が行う）。
    const body = new PassThrough();
    const sent = createHash('sha256');
    let pumpError: unknown = null;
    // pipeline で繋ぐ（裸の pipe だと途中の error が誰にも受け取られずプロセスごと落ちる）。
    // 先に putFile が倒れたときも body を壊して確実に終了する。
    const pump = pipeline(source(), hashTap(sent), body)
      .catch((e: unknown) => { pumpError = e; });
    let seq: number;
    try {
      const r = await this.deps.client.putFile(meta, body);
      await pump;
      if (pumpError) throw pumpError;
      seq = r.seq;
    } catch (e) {
      body.destroy();
      await pump;
      // 4xx（408 と 429 と上限の失敗を除く）は何度送っても同じ答えなので、ここで諦めて控えに残す。
      if (e instanceof CloudError && !(e instanceof LimitError) && isPermanentStatus(e.status)) {
        const rec: SkipRecord = { sha, size, status: e.status, message: e.message, at: this.now() };
        const ring = this.noteSkip(key, rec, skip);
        throw new PermanentUploadError(`この本文は上げられないので、いったん諦めます（${e.status}）: ${e.message}`, !ring);
      }
      throw e;
    }
    if (skip) this.clearSkip(key);
    // 送ったバイト列そのものの指紋を meta と突き合わせる。
    // 食い違ったら file_sync に書かない。書くと「上げ済み」と見なして二度と直らない。
    if (sent.digest('hex') !== sha) throw new Error('上げている最中に本文が入れ替わりました');

    // file_sync の sha256 は平文の指紋である。ダウンロード側（puller）は R2 の鍵とこの値を突き合わせて、
    // 丸ごと別の暗号文に差し替えられていないことを確かめる（形式の検査だけでは検出できない）。
    // remote/ のコピーは、kind を RELAY_KIND、device_id を元の PC にして残す（本文の台帳を引く問い合わせに混ざらない）。
    this.deps.db.prepare(`insert into file_sync (key, kind, path, device_id, sha256, size, mtime, remote_seq, synced_at) values (?,?,?,?,?,?,?,?,?)
      on conflict(key) do update set path = excluded.path, sha256 = excluded.sha256, size = excluded.size, mtime = excluded.mtime, remote_seq = excluded.remote_seq, synced_at = excluded.synced_at`)
      .run(key, relay ? RELAY_KIND : 'transcript', rel, origin, sha, size, meta.mtime, seq, this.now());
    // 上げた世代を控える。ゴミ箱の掃除が、世代ごとに残る鍵名を求め直して消す（sync/trashSweep.ts）。
    // remote/ のコピーは掃除が名指ししない（掃除はこの PC の本文の鍵名だけを求める）ので控えない。
    // コピーの鍵名も世代で変わるが、コピーを上げるのは元の PC が名簿に居ないときだけで、本文はもう伸びない。
    // 世代を回した後に上げ直すことはまず無いので、古い世代の鍵名のコピーは消さずに残す。
    if (!relay) {
      const firstInEpoch = noteBlobUpload(this.deps.db, key, cur.epoch);
      // 世代を回した後に初めて上げ直したなら、古い世代の鍵名の本文を消す。新しい鍵名で上げた後なので本文は失われない。
      // 消せなくても上げたことは変わらないので投げない。
      // 断られた分（置いてから 1 時間たっていない）は 6 時間ごとの掃除に任せ、同じ世代で上げるたびには打ち直さない。
      if (firstInEpoch) try {
        await sweepSupersededBlobs({ db: this.deps.db, client: this.deps.client, keyring: this.deps.keyring, deviceId: this.deps.deviceId, ledgerKey: key });
      } catch (e) {
        console.warn('[upload] could not delete the copy under the previous epoch', e instanceof Error ? e.constructor.name : typeof e);
      }
    }
    return 'uploaded';
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.timer = null;
    this.pending.clear();
  }
}
