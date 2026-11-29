import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  CONFIG_BUNDLE_MIN_WORKER_COMPAT, configBlobKey, isSafeKeyId,
  type ConfigApplyOrderDto, type ConfigApplyOrderEntryIn, type ConfigApplyOrderItemDto, type ConfigApproval, type ConfigBackupsDto, type ConfigHeldReason, type ConfigConflictDto, type ConfigNoticeDto, type ConfigVcsDto,
  type ConfigInboxDto, type ConfigInboxItemDto, type ConfigItemKind, type ConfigKindMode, type ConfigKinds, type ConfigStoreDto, type ConfigOutgoingDto, type ConfigSyncDto, type ConfigUnsentDto, type ConfigUnsentItemDto, type ConfigUnsentKind, type FileMetaIn,
} from '@agent-hangar/shared';
import { diffLines } from '../../config/jsonTextEdit.ts';
import { touchRow } from '../../db/notify.ts';
import type { Db } from '../../db/open.ts';
import { upsertShared } from '../../db/shared.ts';
import { msg, MessageError, type Message } from '../../i18n/message.ts';
import { CloudError, type CloudClient } from '../client.ts';
import type { RowKeyring } from '../sealedClient.ts';
import { deleteApplyOrder, readApplyOrder, writeApplyOrder } from './applyOrder.ts';
import { listAllBackups, runApplyAll } from './applyAll.ts';
import { autoUnseenCount, fromDeviceOf, historyItemsOf, listHistory, markHistorySeen, recordHistory } from './history.ts';
import { ConfigBase } from './base.ts';
import { withRestorable } from './restoreItem.ts';
import { bundleTargetsOf, packBundle, unpackBundle, type BundleManifest, type BundleOs, type ManifestItem } from './bundle.ts';
import { StaleContentError } from './fileMemo.ts';
import { isBlocked, type Blocked, type Collected, type LocalItem, type UnsentCandidate } from './collect.ts';
import { memoryId, otherRefLabelTarget, parseItemId } from './ids.ts';
import { clearMergedBlobs, pruneInbox, readInbox, readInboxBlob, readInboxMeta, writeInbox, writeMergedBlobs, type InboxEntry } from './inbox.ts';
import { mergeMemoryIndex } from './memoryIndex.ts';
import { applyOrderPath, BUNDLE_PATH } from './paths.ts';
import { collectAll, enabledTargetNames, itemNeedsConfirm, offKindsOf, targetNameOfId, type TargetContext } from './targets/index.ts';
import { defaultTargetPaths, type TargetPaths } from './targets/paths.ts';
import { AGENTS_SKILLS_STORE, CLAUDE_MCP_STORE, CLAUDE_STORE, CODEX_MCP_STORE, CODEX_STORE, OPENCODE_MCP_STORE, OPENCODE_STORE } from './targets/stores.ts';
import { kindModeIn, type TargetStore } from './targets/types.ts';
import { backupsRoot } from '../../config/cloud.ts';
import { CLAUDE_TARGET_NAME } from './targets/claude.ts';
import { CLAUDE_HOOKS_NAME, holdOfHooks } from './targets/claudeHooks.ts';
import { CLAUDE_PLUGINS_NAME, holdOfPlugins } from './targets/claudePlugins.ts';
import { CLAUDE_MCP_NAME, claudeMcpSpec } from './targets/claudeMcp.ts';
import { CODEX_MCP_NAME, codexMcpSpec } from './targets/codexMcp.ts';
import { holdOfCodexPlugin } from './targets/codexPluginHold.ts';
import { holdOfMcpItem } from './targets/mcpTarget.ts';
import { OPENCODE_MCP_NAME, opencodeMcpNotes, opencodeMcpSpec } from './targets/opencodeMcp.ts';
import { HANGAR_TARGET_NAME, hangarTarget } from './targets/hangar.ts';
import { hostOs, type HostOs } from './targets/hookCommands.ts';
import { OPENCODE_TARGET_NAME, opencodeItemNotes, opencodeNotices } from './targets/opencode.ts';
import { detectVcsCached } from './vcs.ts';
import { judge, type Action, type RemoteSnapshot } from './threeWay.ts';

/**
 * Claude Code の設定の同期（作り直した実装）の本体。docs/superpowers/specs/2026-10-09-config-sync-rebuild-design.md。
 *
 * データは PC ごとの束（sync/config/bundle.ts）で、1 回の送信でマニフェストと中身が一致する。
 * 送るのは「ローカルの運ぶ項目」、受けるのは「他の PC の束を hangar のディレクトリに開いたコピー（inbox）」で、
 * 3 方向の判定（sync/config/threeWay.ts）が、ローカル、他の PC、前回の共通（config_base）を比べて、新規、上書き、削除、競合を決める。
 *
 * このクラスは `~/.claude` に書かない（全体計画の D9）。読むのは collect.ts だけで、書くのは次の場所だけである。
 * - DB：config_snapshots（共有。PC ごとに 1 行）、config_base、config_unsent。
 * - hangar のディレクトリ：inbox、適用の指示書（sync/config/paths.ts）。
 * - クラウド：束の 1 オブジェクト。R2 の鍵名は `configBlobKey(/index, 端末, 端末, .hangar/config-bundle.hgr)` の HMAC で、相対パスは Worker に見えない。
 * 人が確認して適用する分（~/.claude への書き込み、控え、基準の更新、競合の採り直し、世代へ戻す）は、指示書を読む Rust 側の命令と hangar config apply の役目である。
 * ただし種類の状態が自動の項目は、受け取りのあとにこのクラスが自分で指示書を書き、runApplyAll で控えを取って書く（autoApply、2026-11-13 の決定 1）。
 *
 * 既定は切である（settings.json の configBundleSync）。
 */

/** クラウドとの出し入れ。いまの同期のクライアントのうち、本文を運ぶ 2 つだけを使う。 */
export type ConfigCloud = Pick<CloudClient, 'putFile' | 'getFile' | 'lastWorkerCompat'>;

export type ConfigSyncDeps = {
  db: Db; deviceId: string; deviceName: string; claudeDir: string; home: string;
  cloud: ConfigCloud;
  /** R2 の鍵名を求める鍵の束。cloud（SealedCloudClient）と同じものを渡す。 */
  keyring: RowKeyring | Promise<RowKeyring>;
  /** 送受信してよいか。スイッチが入っていて、同期が止まっていないこと。 */
  enabled: () => boolean;
  /** スイッチが入っているか（一時停止などは含まない）。状態の表示に使う。 */
  switchedOn: () => boolean;
  /**
   * 種類ごとの状態（設定の configKinds）。省くか undefined なら既定（自動で走るコードは確認、ほかは自動）。
   * 切の種類は送らず、受けても判定に載せない。確認の種類と権限の鍵は承認が要る（needsApproval、itemNeedsConfirm）。
   */
  configKinds?: () => ConfigKinds | undefined;
  /** Codex・opencode の対象が見る、その PC で有効かの判定（設定の codexEnabled・opencodeEnabled）。省くと切。 */
  agentsEnabled?: () => { codex: boolean; opencode: boolean };
  /** Claude 以外の入れ物のパス。省くと、環境変数とホームの既定（targets/paths.ts）。試験は一時のディレクトリに向ける。 */
  targetPaths?: Partial<TargetPaths>;
  /** hangar の settings.json のパス。省くと `<home>/settings.json`。 */
  hangarSettingsPath?: string;
  /** 利用者のホームとこの PC の OS（受信したフックの保留の判定）。試験が差し替える。省くと os.homedir() と process.platform。 */
  userHome?: string;
  hostOs?: HostOs;
  now?: () => number;
  /** 取りに行って失敗した理由など、利用者に急ぎで見せないものの出し先。 */
  onError?: (message: string) => void;
  /**
   * 受け取りのあと、人の目が要るものが新しく出たときに呼ぶ（asks は新しい confirm の項目、conflicts は新しい競合、autoFailed は自動の適用の失敗が新しくなったこと）。
   * 前に知らせた集合に入っているものは数えず、自動で入ったものは数えない。集合は再起動すると忘れる。
   */
  onAttention?: (e: ConfigAttention) => void;
};

export type ConfigAttention = { asks: number; conflicts: number; autoFailed: boolean };

/**
 * 人が選ぶ競合か。保留の項目（OS 違いの hooks・statusLine など）は、どちらを採っても書き込まないので選びようがない。
 * 件数、競合の一覧、知らせのどれにも数えない（保留の数と「適用外の変更」には出る）。
 */
const isLiveConflict = (r: { action: { op: string }; held: unknown }): boolean => r.action.op === 'conflict' && !r.held;

/** 経路が status を付けて返す、利用者に見せる失敗。 */
export class ConfigSyncError extends MessageError {
  constructor(readonly status: 400 | 404 | 500, text: Message) { super(text); this.name = 'ConfigSyncError'; }
}

const HEAD_CHARS = 400;
const MAX_DIFF_LINES = 200;
/** ローカルのマニフェストを行に載せる上限。クラウドの 1 行の上限（128 KiB）に収める。超えたら行には載せず、束の中のマニフェストだけを使う。 */
const MAX_ROW_MANIFEST_BYTES = 96 * 1024;
const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
const SENT_KEY = 'configBundleKey';
/** 取りに行って開けなかった束を、同じ指紋のまま取り直すまでの間。壊れた束を毎分取りに行って、クラウドの枠を使わないため。 */
const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000;

/** ローカルの項目の中身。集めた後に変わっていたら（次の周で直る）、差分には載せない。 */
function readLocalContent(i: LocalItem | null): Buffer | null {
  if (!i) return null;
  try { return i.content; } catch (e) { if (e instanceof StaleContentError) return null; throw e; }
}

const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

/** 判定に、見せる情報を足したもの。 */
type Resolved = {
  action: Action;
  kind: ConfigItemKind;
  label: string;
  size: number;
  marks: ManifestItem['marks'];
  head: string;
  held: ConfigHeldReason | null;
  /** この PC の環境に無い {env:X} の X（opencode の設定と MCP）。 */
  missingEnv: string[];
  target: string | null;
  fromDevice: string;
  local: LocalItem | null;
  remote: { item: ManifestItem; at: number } | null;
};

type SnapRow = { device_id: string; bundle_sha256: string; updated_at: number };

export class ConfigSyncService {
  private readonly base: ConfigBase;
  private chain: Promise<unknown> = Promise.resolve();
  private stopped = false;
  /** 前に見たときの「Worker の更新待ち」。変わったら画面へ配り直す。 */
  private lastWorkerPending: boolean | null = null;
  /** 前に見たときの「指示書の有無と世代の数」。適用と戻しはサーバの外（Rust 側の命令、hangar config）で行われるので、変わったら画面へ配り直す。 */
  private lastApplyState: string | null = null;
  /** 開けなかった束の、端末ごとの行の指紋と時刻。再起動すると忘れる。 */
  private readonly failed = new Map<string, { sha: string; at: number }>();

  constructor(private readonly deps: ConfigSyncDeps) {
    this.base = new ConfigBase(deps.db);
  }

  private now(): number { return this.deps.now ? this.deps.now() : Date.now(); }
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.then(() => undefined, () => undefined);
    return next;
  }
  /** いま並んでいる送受信が終わるまで待つ。 */
  async idle(): Promise<void> {
    for (;;) {
      const c = this.chain;
      await c.then(() => undefined, () => undefined);
      if (this.chain === c) return;
    }
  }
  /** 以後の送受信を断る。走っているものは待たない。 */
  stop(): void { this.stopped = true; }
  private touch(): void { touchRow(this.deps.db, 'config_state', 'self'); }

  /**
   * Worker が束の行を知る版に達しているか。
   * 配備済みの Worker は、config_snapshots の行を含む push を 400 で丸ごと断り、他の表の同期まで止める。
   * だから、Worker が名乗る版が CONFIG_BUNDLE_MIN_WORKER_COMPAT に達するまでは、束も行も送らない。
   * 版は同期の応答で分かる。まだ話していないあいだ（unknown）も送らないが、更新待ちとは言わない。
   */
  private workerState(): 'ready' | 'pending' | 'unknown' {
    const v = this.deps.cloud.lastWorkerCompat?.() ?? null;
    if (v === null) return 'unknown';
    return v >= CONFIG_BUNDLE_MIN_WORKER_COMPAT ? 'ready' : 'pending';
  }
  private workerPending(): boolean { return this.deps.switchedOn() && this.workerState() === 'pending'; }

  // ---- ローカル ----

  private allowedUnsent(): Map<string, string> {
    return new Map((this.deps.db.prepare('select id, content_sha256 from config_unsent where allowed = 1').all() as { id: string; content_sha256: string }[]).map((r) => [r.id, r.content_sha256]));
  }

  private targetCtx(): TargetContext {
    const paths = { ...defaultTargetPaths(), ...this.deps.targetPaths };
    const on = this.deps.agentsEnabled?.() ?? { codex: false, opencode: false };
    return {
      db: this.deps.db, deviceId: this.deps.deviceId, home: this.deps.home, claudeDir: this.deps.claudeDir, allowedUnsent: this.allowedUnsent(), kinds: this.deps.configKinds?.() ?? {},
      ...paths, codexEnabled: on.codex, opencodeEnabled: on.opencode, hangarSettingsPath: this.deps.hangarSettingsPath ?? path.join(this.deps.home, 'settings.json'),
    };
  }

  /** ローカルの項目を集め、送らなかった項目の表を今の姿に合わせる。 */
  private collect(): Collected {
    const c = collectAll(this.targetCtx());
    if (this.refreshUnsent(c.unsent)) this.touch();
    this.lastLinkSkipped = c.linkSkipped ?? {};
    const counts: Partial<Record<ConfigItemKind, number>> = {};
    for (const i of c.items) if (!i.withheld) counts[i.kind] = (counts[i.kind] ?? 0) + 1;
    this.lastKindCounts = counts;
    // 定期の 1 回（tick）の中では、受け取りで集めた結果を、続く送るでも使う（sharedCollected）。
    if (this.tickRound) this.tickRound.collected = c;
    return c;
  }

  /** 定期の 1 回の中で、受け取りが集めた結果を送るへ渡す。集め直すと新しいほうに替わる。tick の外では使わない。 */
  /** 最後に集めた結果の、リンクで外した項目（dto で返す）。 */
  private lastKindCounts: Partial<Record<ConfigItemKind, number>> = {};
  private lastLinkSkipped: NonNullable<Collected['linkSkipped']> = {};
  private tickRound: { collected: Collected | null } | null = null;
  private sharedCollected(): Collected | null { return this.tickRound?.collected ?? null; }

  /** config_unsent を候補に合わせる。変わったら true。「それでも送る」の印は、中身が同じ候補にだけ残る（collect が決める）。 */
  private refreshUnsent(cands: UnsentCandidate[]): boolean {
    const { db } = this.deps;
    const cur = new Map((db.prepare('select * from config_unsent').all() as { id: string; kind: string; item_id: string; label: string; reason: string; content_sha256: string; allowed: number; found_at: number }[]).map((r) => [r.id, r]));
    let changed = false;
    const write = db.transaction(() => {
      for (const c of cands) {
        const old = cur.get(c.id);
        if (old && old.kind === c.kind && old.item_id === c.itemId && old.label === c.label && old.reason === c.reason && old.content_sha256 === c.contentSha256 && old.allowed === (c.allowed ? 1 : 0)) continue;
        db.prepare(`insert into config_unsent (id, kind, item_id, label, reason, content_sha256, allowed, found_at) values (?,?,?,?,?,?,?,?)
          on conflict(id) do update set kind = excluded.kind, item_id = excluded.item_id, label = excluded.label, reason = excluded.reason, content_sha256 = excluded.content_sha256, allowed = excluded.allowed`)
          .run(c.id, c.kind, c.itemId, c.label, c.reason, c.contentSha256, c.allowed ? 1 : 0, old?.found_at ?? this.now());
        changed = true;
      }
      const keep = new Set(cands.map((c) => c.id));
      for (const id of cur.keys()) if (!keep.has(id)) { db.prepare('delete from config_unsent where id = ?').run(id); changed = true; }
    });
    write();
    return changed;
  }

  private ownRow(): { updated_at: number; bundle_sha256: string } | undefined {
    return this.deps.db.prepare('select updated_at, bundle_sha256 from config_snapshots where device_id = ? and deleted_at is null').get(this.deps.deviceId) as { updated_at: number; bundle_sha256: string } | undefined;
  }

  private deviceNameOrNull(id: string): string | null {
    const r = this.deps.db.prepare('select name from devices where id = ?').get(id) as { name: string } | undefined;
    return r?.name ?? null;
  }

  private deviceName(id: string): string {
    const r = this.deps.db.prepare('select name from devices where id = ?').get(id) as { name: string } | undefined;
    return r?.name ?? id;
  }

  /** この PC にあるプロジェクトの、メモリの保存先の slug と名前。 */
  /** この PC にパスが無いプロジェクトの名前（保留の表示に使う）。行が無ければ null。 */
  private projectName(id: string): string | null {
    const r = this.deps.db.prepare('select name from projects where id = ? and deleted_at is null').get(id) as { name: string } | undefined;
    return r?.name ?? null;
  }

  private projectsHere(): Map<string, { slug: string; name: string }> {
    const rows = this.deps.db.prepare(`select r.project_id id, r.path path, p.name name from project_roots r join projects p on p.id = r.project_id
      where r.device_id = ? and r.deleted_at is null and p.deleted_at is null order by r.project_id`).all(this.deps.deviceId) as { id: string; path: string; name: string }[];
    const out = new Map<string, { slug: string; name: string }>();
    for (const r of rows) if (!out.has(r.id)) out.set(r.id, { slug: r.path.replace(/[^a-zA-Z0-9]/g, '-'), name: r.name });
    return out;
  }

  // ---- 送る一覧 ----

  outgoing(): ConfigOutgoingDto {
    const c = this.collect();
    const items = c.items.filter((i) => !i.withheld).map((i) => ({
      id: i.id, kind: i.kind, label: i.label, size: i.size, marks: i.marks,
      value: i.kind === 'settings' ? (i.content.length > 200 ? `${i.content.toString('utf8').slice(0, 200)}…` : i.content.toString('utf8')) : null,
    }));
    return { enabled: this.deps.switchedOn(), items, droppedKeys: c.dropped, unsentCount: this.unsentCounts().unsent, unknownKeyCount: this.unsentCounts().unknownKeys, lastSentAt: this.ownRow()?.updated_at ?? null };
  }

  // ---- 送る ----

  /** ローカルの束を上げる。中身が前回と同じなら上げない。 */
  send(): Promise<{ sent: boolean; items: number }> {
    return this.enqueue(() => (this.stopped ? Promise.resolve({ sent: false, items: 0 }) : this.sendNow()));
  }

  private async sendNow(retried = false): Promise<{ sent: boolean; items: number }> {
    if (!this.deps.enabled()) return { sent: false, items: 0 };
    if (this.workerState() !== 'ready') return { sent: false, items: 0 };
    const { db, deviceId } = this.deps;
    const items = (retried ? this.collect() : this.sharedCollected() ?? this.collect()).items.filter((i) => !i.withheld);
    const own = this.ownRow();
    if (items.length === 0 && !own) return { sent: false, items: 0 };
    // 切の種類が変わったら、項目が同じでも上げ直す（受け手が消去と読まないよう、offKinds を送信する）。切が無いときは前と同じ鍵になる。
    const off = offKindsOf(this.targetCtx());
    // 競合でローカル側を採った項目は、基準の指紋を添える（threeWay.ts の冒頭）。中身が同じでも基準が変われば上げ直す。
    const baseRows = this.base.allWithAt();
    const overOf = (i: { id: string; sha256: string }): { base: string; baseAt: number } | null => {
      const r = baseRows.get(i.id);
      return r && r.sha256 !== i.sha256 ? { base: r.sha256, baseAt: r.at } : null;
    };
    const contentKey = sha256(items.map((i) => { const o = overOf(i); return `${i.id}\0${i.sha256}${o ? `\0${o.base}` : ''}`; }).join('\n') + (off.length ? `\noff\0${off.join(',')}` : ''));
    const last = db.prepare('select value from sync_state where key = ?').get(SENT_KEY) as { value: string } | undefined;
    if (own && last?.value === contentKey) return { sent: false, items: items.length };

    const now = this.now();
    const ctx = this.targetCtx();
    const offKinds = offKindsOf(ctx);
    const manifest: BundleManifest = { version: 1, deviceId, createdAt: now, items: items.map((i) => ({ id: i.id, kind: i.kind, sha256: i.sha256, size: i.size, marks: i.marks, ...overOf(i) })),
      targets: enabledTargetNames(ctx), ...(offKinds.length ? { offKinds } : {}), os: process.platform === 'darwin' || process.platform === 'win32' ? (process.platform as BundleOs) : 'linux',
    };
    // 中身はここで読む。集めた後に変わっていたら（StaleContentError）、集め直して 1 度だけやり直す。
    let blobs: Map<string, Buffer>;
    try { blobs = new Map(items.map((i) => [i.sha256, i.content])); } catch (e) { if (e instanceof StaleContentError && !retried) return this.sendNow(true); throw e; }
    const tar = packBundle(manifest, blobs);
    const bundleSha = sha256(tar);
    // 鍵名は今の世代の鍵で求め、同じ世代で封じる。gzip と暗号化は cloud（SealedCloudClient）が行う。
    const cur = (await this.deps.keyring).current();
    const meta: FileMetaIn = { key: await configBlobKey(cur.index, deviceId, deviceId, BUNDLE_PATH), epoch: cur.epoch, path: BUNDLE_PATH, kind: 'config', sha256: bundleSha, size: tar.length, mtime: now, origin: deviceId };
    // 束を先に上げ、行は後に書く。行が降りた先で束が見つからない、という並びを作らない。
    await this.deps.cloud.putFile(meta, Readable.from([tar]));
    const compact = JSON.stringify(items.map((i) => [i.id, i.sha256, i.size]));
    upsertShared(db, 'config_snapshots', {
      device_id: deviceId, bundle_sha256: bundleSha, bundle_size: tar.length, item_count: items.length,
      manifest: Buffer.byteLength(compact) <= MAX_ROW_MANIFEST_BYTES ? compact : null, deleted_at: null,
    }, deviceId, 'device_id');
    db.prepare('insert into sync_state (key, value) values (?, ?) on conflict(key) do update set value = excluded.value').run(SENT_KEY, contentKey);
    this.touch();
    return { sent: true, items: items.length };
  }

  // ---- 受け取る ----

  /** 他の PC の束を取りに行き、inbox に開く。行が新しくなった PC の束だけを取る。 */
  receive(): Promise<{ fetched: number; failed: number }> {
    return this.enqueue(() => (this.stopped ? Promise.resolve({ fetched: 0, failed: 0 }) : this.receiveNow()));
  }

  private async receiveNow(): Promise<{ fetched: number; failed: number }> {
    if (!this.deps.enabled()) return { fetched: 0, failed: 0 };
    const { db, home, deviceId } = this.deps;
    const rows = (db.prepare('select device_id, bundle_sha256, updated_at from config_snapshots where deleted_at is null and device_id <> ?').all(deviceId) as SnapRow[]).filter((r) => isSafeKeyId(r.device_id));
    pruneInbox(home, new Set(rows.map((r) => r.device_id)));
    let fetched = 0;
    let failed = 0;
    for (const row of rows) {
      if (readInboxMeta(home, row.device_id)?.forRowSha256 === row.bundle_sha256) continue;
      const before = this.failed.get(row.device_id);
      if (before && before.sha === row.bundle_sha256 && this.now() - before.at < RETRY_AFTER_FAILURE_MS) continue;
      try {
        const bundle = await this.fetchBundle(row.device_id, row.bundle_sha256);
        if (bundle.manifest.deviceId !== row.device_id) throw new Error('束の中の端末 ID が行の端末と違います');
        writeInbox(home, row.device_id, bundle.opened, { bundleSha256: bundle.sha, forRowSha256: row.bundle_sha256, at: row.updated_at, itemCount: bundle.manifest.items.length, skipped: bundle.opened.skipped, targets: bundleTargetsOf(bundle.manifest), ...(bundle.manifest.os ? { os: bundle.manifest.os } : {}), ...(bundle.manifest.offKinds ? { offKinds: bundle.manifest.offKinds } : {}) });
        this.failed.delete(row.device_id);
        fetched++;
      } catch (e) {
        failed++;
        this.failed.set(row.device_id, { sha: row.bundle_sha256, at: this.now() });
        // 本文の断片が載りうる例外の中身は出さない。どの PC の束で、どの段で落ちたかだけを残す。
        this.deps.onError?.(`設定の束を開けませんでした（端末 ${row.device_id.slice(0, 8)}）: ${e instanceof Error ? e.name : 'Error'}`);
      }
    }
    this.autoApply(this.resolvedWith());
    this.watchAttention();
    if (fetched > 0) this.touch();
    return { fetched, failed };
  }

  /**
   * 他の PC の束を取る。
   * R2 の鍵名は世代ごとに違い、他の PC がどの世代で上げたかは行に無いので、ローカルにある世代を新しい順に鍵名を求めて試す。
   * 行の指紋と合う束があればそれを、無ければ見つかった中で一番新しい世代の束を返す。どの世代にも無ければ 404 で投げる。
   * 本文は世代の鍵で復号して gzip を解いた平文で到着する（cloud が行う）。
   */
  private async fetchBundle(fromDevice: string, expectSha: string): Promise<{ opened: ReturnType<typeof unpackBundle>; manifest: BundleManifest; sha: string }> {
    const ring = await this.deps.keyring;
    let newest: { opened: ReturnType<typeof unpackBundle>; manifest: BundleManifest; sha: string } | null = null;
    for (let n = ring.current().epoch; n >= 1; n--) {
      const keys = ring.at(n);
      if (!keys) continue;
      let body: Readable;
      try {
        body = await this.deps.cloud.getFile(await configBlobKey(keys.index, fromDevice, fromDevice, BUNDLE_PATH), n);
      } catch (e) {
        if (e instanceof CloudError && e.status === 404) continue;
        throw e;
      }
      const tar = await this.collectStream(body);
      const opened = unpackBundle(tar);
      const got = { opened, manifest: opened.manifest, sha: sha256(tar) };
      if (got.sha === expectSha) return got;
      newest ??= got;
    }
    if (newest) return newest;
    throw new CloudError(404, JSON.stringify({ error: 'not found' }));
  }

  private async collectStream(s: Readable): Promise<Buffer> {
    const parts: Buffer[] = [];
    let n = 0;
    for await (const chunk of s) {
      n += (chunk as Buffer).length;
      if (n > MAX_BUNDLE_BYTES) { s.destroy(); throw new Error('束が大きすぎます'); }
      parts.push(chunk as Buffer);
    }
    return Buffer.concat(parts);
  }

  /** 送受信を 1 回ずつ回す。失敗は onError へ渡して握る（定期の呼び出し用）。 */
  async tick(): Promise<void> {
    if (!this.deps.enabled()) return;
    if (this.tickRound) return;
    this.tickRound = { collected: null };
    try {
      await this.receive();
      await this.send();
      const pending = this.workerPending();
      if (pending !== this.lastWorkerPending) { this.lastWorkerPending = pending; this.touch(); }
      const applyState = `${fs.existsSync(applyOrderPath(this.deps.home))}:${listAllBackups(this.deps.home).length}`;
      if (this.lastApplyState !== null && applyState !== this.lastApplyState) this.touch();
      this.lastApplyState = applyState;
    } catch (e) {
      this.deps.onError?.(`設定の同期に失敗しました: ${e instanceof Error ? e.name : 'Error'}`);
    } finally {
      this.tickRound = null;
    }
  }

  // ---- 判定 ----

  private snapshots(): RemoteSnapshot[] {
    return readInbox(this.deps.home).map((e: InboxEntry) => ({ deviceId: e.deviceId, at: e.meta.at, items: new Map(e.items.map((i) => [i.id, { sha256: i.sha256, ...(i.base !== undefined ? { base: i.base, baseAt: i.baseAt ?? 0 } : {}) }])), targets: new Set(e.meta.targets ?? ['claude']), offKinds: new Set(e.meta.offKinds ?? []) }));
  }

  /** 3 方向の判定を回し、ローカルと他の PC が同じだった項目を基準に書き、どこにも無くなった項目の基準を消す。 */
  private reconcile(): { actions: Action[]; local: Map<string, LocalItem>; blocked: Blocked } {
    const collected = this.collect();
    const items = new Map(collected.items.map((i) => [i.id, i]));
    const baseRows = this.base.allWithAt();
    const base = new Map([...baseRows].map(([id, r]) => [id, r.sha256]));
    const baseAt = new Map([...baseRows].map(([id, r]) => [id, r.at]));
    const ctx = this.targetCtx();
    const j = judge({ local: new Map([...items].map(([id, i]) => [id, i.sha256])), base, baseAt, localDeviceId: this.deps.deviceId, remotes: this.snapshots(), localTargets: new Set(enabledTargetNames(ctx)), localOffKinds: new Set(offKindsOf(ctx)) });
    const now = this.now();
    for (const [id, sha] of j.agreed) if (base.get(id) !== sha) this.base.set(id, sha, now);
    for (const id of j.forget) this.base.remove(id);
    return { actions: j.actions, local: items, blocked: collected.blocked };
  }

  private resolved(): Resolved[] { return this.resolvedWith().rs; }

  /** resolved に、判定に使ったローカルの項目を添えたもの（自動の統合が、本文のどちらが新しいかを見るのに使う）。 */
  private resolvedWith(): { rs: Resolved[]; local: Map<string, LocalItem> } {
    const { home } = this.deps;
    const { actions, local, blocked } = this.reconcile();
    const inbox = new Map(readInbox(home).map((e) => [e.deviceId, e]));
    const projects = this.projectsHere();
    const out: Resolved[] = [];
    for (const action of actions) {
      const parsed = parseItemId(action.id);
      if (!parsed) continue;
      const snap = inbox.get(action.fromDeviceId);
      const remoteItem = action.remoteSha256 === null ? undefined : snap?.items.find((i) => i.id === action.id);
      const localItem = local.get(action.id) ?? null;
      const ref = parsed.ref;
      let label: string;
      let target: string | null;
      let held: ConfigHeldReason | null = null;
      if (ref.type === 'file') { label = ref.rel; target = ref.rel; }
      else if (ref.type === 'settings') { label = ref.key; target = `settings.json#${ref.key}`; }
      else if (ref.type !== 'memory') { ({ label, target } = otherRefLabelTarget(ref)); }
      else {
        const p = projects.get(ref.projectId);
        label = `${p?.name ?? this.projectName(ref.projectId) ?? ref.projectId}/${ref.rel}`;
        target = p ? `projects/${p.slug}/memory/${ref.rel}` : null;
        if (!p) held = 'no-project';
      }
      // ローカルに同名のものがあるが運べない（リンク、大きすぎる、読めない、件数の上限）。「ローカルに無い」と見て create にすると、適用でローカル側を上書きする。
      if (held === null && isBlocked(blocked, action.id)) held = 'local-blocked';
      let head = '';
      const blob = remoteItem ? readInboxBlob(home, action.fromDeviceId, remoteItem.sha256) : null;
      if (blob && !blob.includes(0)) head = blob.toString('utf8').slice(0, HEAD_CHARS);
      // フックとプラグインは、中身を見て書けないものを保留にする（適用でも断るが、選ばせる前に理由を見せる）。送り手の OS は束のマニフェストの os。
      if (held === null && blob && snap) {
        const owner = targetNameOfId(action.id);
        if (owner === CLAUDE_HOOKS_NAME) held = holdOfHooks(blob, { senderOs: snap.meta.os, os: this.deps.hostOs ?? hostOs(), userHome: this.deps.userHome ?? os.homedir(), id: action.id });
        else if (owner === CLAUDE_PLUGINS_NAME) held = holdOfPlugins(action.id, blob);
        else if (ref.type === 'codex-toml') held = holdOfCodexPlugin(ref.path, { codexHome: this.targetCtx().codexHome });
        else if (owner === CLAUDE_MCP_NAME || owner === CODEX_MCP_NAME || owner === OPENCODE_MCP_NAME) {
          // MCP は、絶対パスの起動コマンドがこの PC に無ければ保留する。
          const spec = owner === CLAUDE_MCP_NAME ? claudeMcpSpec : owner === CODEX_MCP_NAME ? codexMcpSpec : opencodeMcpSpec;
          held = holdOfMcpItem(spec, blob, { home: this.deps.userHome })?.reason ?? null;
        }
      }
      let missingEnv: string[] = [];
      if (blob && snap) {
        const owner = targetNameOfId(action.id);
        if (owner === OPENCODE_MCP_NAME) missingEnv = opencodeMcpNotes({ id: action.id, content: blob }).missingEnv;
        else if (owner === OPENCODE_TARGET_NAME) missingEnv = opencodeItemNotes({ id: action.id, content: blob }).missingEnv;
      }
      out.push({
        action, kind: parsed.kind, label, target, held, head, missingEnv,
        size: remoteItem?.size ?? localItem?.size ?? 0,
        marks: remoteItem?.marks ?? localItem?.marks ?? [],
        fromDevice: this.deviceName(action.fromDeviceId),
        local: localItem,
        remote: remoteItem && snap ? { item: remoteItem, at: snap.meta.at } : null,
      });
    }
    return { rs: out, local };
  }

  /** 種類の状態。settings は対象をまたぐので、対象ではなく id の種類（parseItemId(id).kind）で引く。 */
  private kindMode(kind: ConfigItemKind): ConfigKindMode { return kindModeIn({ kinds: this.deps.configKinds?.() }, kind); }

  /**
   * 旧い承認の仕方の欄（ConfigInboxDto.approval、ConfigSyncDto.approval）。画面を作り替える（T7）までの間だけ、skills の状態から読み替えて返す。
   * サーバの振る舞いはこの値を読まない。
   */
  private legacyApproval(): ConfigApproval { return this.kindMode('skills') === 'confirm' ? 'each' : 'auto'; }

  inbox(): ConfigInboxDto {
    const approval = this.legacyApproval();
    const items: ConfigInboxItemDto[] = this.resolved().map((r) => ({
      id: r.action.id, kind: r.kind, label: r.label, op: r.action.op,
      fromDeviceId: r.action.fromDeviceId, fromDevice: r.fromDevice, size: r.size, marks: r.marks, head: r.head, held: r.held,
      needsApproval: itemNeedsConfirm({ id: r.action.id, kind: r.kind, op: r.action.op }, this.kindMode(r.kind)),
      ...(r.missingEnv.length ? { missingEnv: r.missingEnv } : {}),
    }));
    return { items, approval, ...this.storesDto() };
  }

  /**
   * 適用内容の確認の説明文に出す、入れ物ごとの書き込み先と控えの保存先（表示用の形）。
   * 同じファイルに書く入れ物（claude と claude-hooks など）は 1 つにまとまっている（targets/stores.ts）。hangar の好みは控えを取らない。
   */
  private storesDto(): Pick<ConfigInboxDto, 'stores' | 'backupsRoot'> {
    const ctx = this.targetCtx();
    const userHome = this.deps.userHome ?? os.homedir();
    const show = (p: string): string => (p === userHome || p.startsWith(userHome + path.sep) ? `~${p.slice(userHome.length)}` : p);
    const root = backupsRoot(this.deps.home);
    const store = (s: TargetStore, dir: string): ConfigStoreDto => ({ name: s.name, dir: show(dir), backup: show(path.join(root, s.backups)) + path.sep });
    return {
      backupsRoot: show(root) + path.sep,
      stores: [
        store(CLAUDE_STORE, ctx.claudeDir), store(CLAUDE_MCP_STORE, ctx.claudeJsonPath),
        store(CODEX_STORE, ctx.codexHome), store(CODEX_MCP_STORE, ctx.codexHome),
        store(OPENCODE_STORE, ctx.opencodeDir), store(OPENCODE_MCP_STORE, ctx.opencodeDir),
        store(AGENTS_SKILLS_STORE, ctx.agentsSkillsDir),
        { name: HANGAR_TARGET_NAME, dir: show(ctx.hangarSettingsPath), backup: null },
      ],
    };
  }

  conflicts(): ConfigConflictDto[] {
    const text = (kind: ConfigItemKind, b: Buffer | null): string => {
      if (!b || b.includes(0)) return '';
      const s = b.toString('utf8');
      if (kind !== 'settings') return s;
      try { return JSON.stringify(JSON.parse(s), null, 2); } catch { return s; }
    };
    return this.resolved().filter(isLiveConflict).map((r) => {
      const remoteBlob = r.remote ? readInboxBlob(this.deps.home, r.action.fromDeviceId, r.remote.item.sha256) : null;
      return {
        id: r.action.id, kind: r.kind, label: r.label, marks: r.marks,
        local: r.local ? { deviceName: this.deps.deviceName, at: r.local.mtime, size: r.local.size } : null,
        remote: r.remote ? { deviceName: r.fromDevice, at: r.remote.at, size: r.remote.item.size } : null,
        diff: diffLines(text(r.kind, readLocalContent(r.local)), text(r.kind, remoteBlob)).slice(0, MAX_DIFF_LINES),
      };
    });
  }

  // ---- 送らなかった項目 ----

  private unsentRows(): ConfigUnsentItemDto[] {
    return (this.deps.db.prepare('select id, kind, item_id, label, reason, allowed from config_unsent order by kind, id').all() as { id: string; kind: ConfigUnsentKind; item_id: string; label: string; reason: string; allowed: number }[])
      .map((r) => ({ id: r.id, kind: r.kind, itemId: r.item_id, label: r.label, reason: r.reason, allowed: r.allowed === 1 }));
  }

  /** 件数。知らないキーは利用者が選べないので、未送信の数（ベルの数）から外して別に数える。 */
  private unsentCounts(): { unsent: number; unknownKeys: number } {
    const rows = this.unsentRows();
    const unknownKeys = rows.filter((r) => r.kind === 'unknown-key').length;
    return { unsent: rows.length - unknownKeys, unknownKeys };
  }

  unsent(): ConfigUnsentDto { return { items: this.unsentRows() }; }

  /** 「それでも送る」。項目に印を付けて、すぐ束を上げ直す。中身が変われば印は効かなくなる（collect が見る）。 */
  async sendUnsent(id: string): Promise<ConfigUnsentDto> {
    const row = this.deps.db.prepare('select id from config_unsent where id = ?').get(id);
    if (!row) throw new ConfigSyncError(404, msg('configSync.error.unsentNotFound', { id }));
    // 知らない鍵は、送る形が無い（受け取る側も書かない）。「それでも送る」は断る。
    if (id.startsWith('unknown-key:')) throw new ConfigSyncError(400, msg('configSync.error.unsentUnknownKey'));
    this.deps.db.prepare('update config_unsent set allowed = 1 where id = ?').run(id);
    this.touch();
    await this.send();
    return this.unsent();
  }

  // ---- 適用の指示書 ----

  /**
   * 承認した項目を、適用の指示書として書く。前の指示書は置き換える。
   * 書くのは hangar のディレクトリだけで、~/.claude には書かない。
   */
  putApplyOrder(entries: ConfigApplyOrderEntryIn[]): ConfigApplyOrderDto {
    if (!Array.isArray(entries) || entries.length === 0) throw new ConfigSyncError(400, msg('configSync.error.emptyOrder'));
    const byId = new Map(this.resolved().map((r) => [r.action.id, r]));
    const seen = new Set<string>();
    const items: ConfigApplyOrderItemDto[] = [];
    for (const e of entries) {
      if (!e || typeof e.id !== 'string' || (e.take !== undefined && e.take !== 'remote' && e.take !== 'mine')) throw new ConfigSyncError(400, msg('configSync.error.badBody'));
      if (seen.has(e.id)) throw new ConfigSyncError(400, msg('configSync.error.duplicate', { id: e.id }));
      seen.add(e.id);
      const r = byId.get(e.id);
      if (!r) throw new ConfigSyncError(404, msg('configSync.error.unknownItem', { id: e.id }));
      if (r.held || r.target === null) throw new ConfigSyncError(400, msg('configSync.error.held', { id: e.id }));
      const take = e.take ?? 'remote';
      if (take === 'mine' && r.action.op !== 'conflict') throw new ConfigSyncError(400, msg('configSync.error.badTake', { id: e.id }));
      items.push({ id: r.action.id, kind: r.kind, op: r.action.op, take, fromDeviceId: r.action.fromDeviceId, sha256: r.action.remoteSha256 ?? '', target: r.target });
    }
    const order = writeApplyOrder(this.deps.home, this.deps.deviceId, items, this.now());
    this.touch();
    return this.applyHangarPrefs(order);
  }

  /**
   * hangar の好み（hangar:）は、サーバが自分の設定として書く（Rust 側の承認ダイアログは通さない）。
   * 走っているサーバは設定を自分の入れ物に持つので、書くのはサーバの中で、setHangarPrefsApplier で登録した口（applySettingsPatch）を通す。
   * 書けたら指示書から外し、残りを Rust 側と hangar config apply に渡す。書けなければ指示書ごと消して断る（何も適用しない）。
   */
  private applyHangarPrefs(order: ConfigApplyOrderDto): ConfigApplyOrderDto {
    const prefs = order.items.filter((i) => targetNameOfId(i.id) === HANGAR_TARGET_NAME);
    if (prefs.length === 0) return order;
    try {
      hangarTarget.write({ home: this.deps.home, claudeDir: this.deps.claudeDir, db: this.deps.db, now: () => this.now() });
    } catch (e) {
      deleteApplyOrder(this.deps.home);
      this.touch();
      throw new ConfigSyncError(500, msg('configSync.error.prefsFailed', { message: e instanceof Error ? e.message : String(e) }));
    }
    const rest = order.items.filter((i) => targetNameOfId(i.id) !== HANGAR_TARGET_NAME);
    this.touch();
    if (rest.length === 0) { deleteApplyOrder(this.deps.home); return { ...order, items: [] }; }
    return writeApplyOrder(this.deps.home, this.deps.deviceId, rest, this.now());
  }

  applyOrder(): ConfigApplyOrderDto | null { return readApplyOrder(this.deps.home); }

  /** 指示書を取り消す。無くてもよい。 */
  deleteApplyOrder(): void {
    if (deleteApplyOrder(this.deps.home)) this.touch();
  }

  // ---- 自動の適用 ----

  /** 最後の自動の適用の失敗。成功するか、適用するものが無くなると null。 */
  private lastAutoError: { at: number; message: string } | null = null;
  /** 失敗した組の指紋と時刻。同じ組は RETRY_AFTER_FAILURE_MS まで再試行しない（受け取りのたびに控えを取っては戻すのを避ける）。 */
  private autoFailed: { key: string; at: number } | null = null;

  /** 確認なしで書いてよい項目か。種類が自動で、権限の鍵でなく、競合でも保留でもないもの。 */
  private autoApplicable(r: Resolved): boolean {
    if (r.action.op === 'conflict' || r.held || r.target === null) return false;
    const mode = this.kindMode(r.kind);
    return mode === 'auto' && !itemNeedsConfirm({ id: r.action.id, kind: r.kind, op: r.action.op }, mode);
  }

  /**
   * 受信した束の判定のあと、種類の状態が自動の項目を書く（受け取りの中で呼ぶので、送受信の chain に載っている）。
   * 1. 人の承認を待つ指示書があれば、その回は飛ばす（指示書は 1 つしか置けない。次の受け取りでやり直す）。
   * 2. 載せる項目で指示書を書き、hangar の好みはサーバの中で書いて指示書から外す（applyHangarPrefs と同じ口で、二重には書かない）。
   * 3. 残りを runApplyAll で書く。控え、基準の更新、指示書の削除、履歴の 1 行まで済む。どこかで失敗したら、runApplyAll が先に書いた分を戻す。
   * 4. 失敗したら指示書を消し、lastAutoError に残す（dto で見える）。
   * 競合は載せないが、メモリの索引（MEMORY.md）の競合だけは行の和にして、合わせた中身（merged）を書く項目として載せる（autoMergeable、mergeIndex）。
   */
  private autoApply({ rs, local }: { rs: Resolved[]; local: Map<string, LocalItem> }): void {
    const { home, deviceId, db } = this.deps;
    const plain = rs.filter((r) => this.autoApplicable(r));
    const merges = rs.filter((r) => this.autoMergeable(r)).flatMap((r) => { const m = this.mergeIndex(r, rs, plain, local); return m ? [{ r, content: m }] : []; });
    const picked = [...plain, ...merges.map((m) => m.r)];
    if (picked.length === 0) { this.autoFailed = null; if (this.lastAutoError) { this.lastAutoError = null; this.touch(); } return; }
    if (readApplyOrder(home)) return;
    const now = this.now();
    const mergedSha = new Map(merges.map((m) => [m.r.action.id, sha256(m.content)]));
    const key = sha256(picked.map((r) => `${r.action.id}\0${r.action.op}\0${r.action.remoteSha256 ?? ''}\0${mergedSha.get(r.action.id) ?? ''}`).sort().join('\n'));
    if (this.autoFailed && this.autoFailed.key === key && now - this.autoFailed.at < RETRY_AFTER_FAILURE_MS) return;
    const items: ConfigApplyOrderItemDto[] = picked.map((r) => {
      const merged = mergedSha.get(r.action.id);
      return { id: r.action.id, kind: r.kind, op: r.action.op, take: 'remote', fromDeviceId: r.action.fromDeviceId, sha256: r.action.remoteSha256 ?? '', target: r.target!, ...(merged ? { merged } : {}) };
    });
    const labels = new Map(picked.map((r) => [r.action.id, r.label]));
    const prefs = items.filter((i) => targetNameOfId(i.id) === HANGAR_TARGET_NAME);
    const rest = items.filter((i) => targetNameOfId(i.id) !== HANGAR_TARGET_NAME);
    const also = historyItemsOf(prefs, labels);
    let prefsWritten = false;
    try {
      writeMergedBlobs(home, merges.map((m) => m.content));
      writeApplyOrder(home, deviceId, items, now);
      if (prefs.length) {
        hangarTarget.write({ home, claudeDir: this.deps.claudeDir, db, now: () => this.now() });
        prefsWritten = true;
        if (rest.length) writeApplyOrder(home, deviceId, rest, now); else deleteApplyOrder(home);
      }
      if (rest.length) {
        const ctx = this.targetCtx();
        runApplyAll({
          home, claudeDir: this.deps.claudeDir, codexHome: ctx.codexHome, opencodeDir: ctx.opencodeDir, agentsSkillsDir: ctx.agentsSkillsDir, claudeJsonPath: ctx.claudeJsonPath,
          ...(this.deps.userHome ? { userHome: this.deps.userHome } : {}), ...(this.deps.hostOs ? { hostOs: this.deps.hostOs } : {}),
          db, now: () => this.now(), source: { mode: 'auto', labels, also },
        });
      } else {
        recordHistory(db, { at: now, source: { mode: 'auto' }, items: also, generations: [], fromDevice: fromDeviceOf(prefs) });
      }
      this.lastAutoError = null;
      this.autoFailed = null;
    } catch (e) {
      deleteApplyOrder(home);
      // 好みだけは先に書けている。戻す控えは無いので、履歴にはその分だけ残す。
      if (prefsWritten) { try { recordHistory(db, { at: now, source: { mode: 'auto' }, items: also, generations: [], fromDevice: fromDeviceOf(prefs) }); } catch { /* 履歴が書けなくても続ける */ } }
      const message = e instanceof Error ? e.message : String(e);
      this.lastAutoError = { at: now, message };
      this.autoFailed = { key, at: now };
      this.deps.onError?.(`設定の自動の適用に失敗しました: ${e instanceof Error ? e.name : 'Error'}`);
    } finally {
      if (merges.length) clearMergedBlobs(home);
    }
    this.touch();
  }

  /**
   * サーバが自分で行の和にしてよい競合か（メモリの索引の統合）。
   * プロジェクトのメモリの MEMORY.md だけで、両側に中身があり、保留でなく、メモリの種類が自動のとき。
   * 確認の種類では人が選ぶ（競合は、承認の要らない種類でも人に選ばせてきた。合わせるのはその例外なので、自動のときだけに絞る）。
   */
  private autoMergeable(r: Resolved): boolean {
    if (r.action.op !== 'conflict' || r.held || r.target === null || !r.local || !r.remote || r.kind !== 'memory') return false;
    const ref = parseItemId(r.action.id)?.ref;
    if (ref?.type !== 'memory' || ref.rel !== 'MEMORY.md') return false;
    const mode = this.kindMode('memory');
    return mode === 'auto' && !itemNeedsConfirm({ id: r.action.id, kind: r.kind, op: 'overwrite' }, mode);
  }

  /**
   * ローカルと他の PC の MEMORY.md を行の和にした中身（memoryIndex.ts）。合わせられなければ null（競合のまま残す）。
   * - 本文のファイルが合わせた後にあるか：この回に書く項目（plain）で消すなら無い、新規か上書きで書くならある。ほかはディスクを見る。
   * - 本文のどちらが新しいか：その本文の判定で見る。他の PC が上書き・新規なら他の PC、判定が何も出さずローカルと他の PC の指紋が違えばローカル（ローカルだけが変えた）。
   *   両方が変えた（競合）か同じなら決めない。本文の更新時刻は束に載らず、適用で書き直されるので、2 台で同じ答えにならない。
   */
  private mergeIndex(r: Resolved, rs: Resolved[], plain: Resolved[], local: Map<string, LocalItem>): Buffer | null {
    const ref = parseItemId(r.action.id)?.ref;
    if (ref?.type !== 'memory' || !r.local || !r.remote || r.target === null) return null;
    const mine = readLocalContent(r.local);
    const theirs = readInboxBlob(this.deps.home, r.action.fromDeviceId, r.remote.item.sha256);
    if (!mine || !theirs || mine.includes(0) || theirs.includes(0)) return null;
    const dir = path.join(this.deps.claudeDir, ...path.posix.dirname(r.target).split('/'));
    const writing = new Map(plain.map((x) => [x.action.id, x.action.op]));
    const actions = new Map(rs.map((x) => [x.action.id, x.action.op]));
    const snapItems = new Map((readInbox(this.deps.home).find((e) => e.deviceId === r.action.fromDeviceId)?.items ?? []).map((i) => [i.id, i.sha256]));
    const merged = mergeMemoryIndex(mine.toString('utf8'), theirs.toString('utf8'), {
      present: (file) => {
        const op = writing.get(memoryId(ref.projectId, file));
        if (op === 'delete') return false;
        if (op === 'create' || op === 'overwrite') return true;
        try { return fs.statSync(path.join(dir, ...file.split('/'))).isFile(); } catch { return false; }
      },
      newer: (file) => {
        const id = memoryId(ref.projectId, file);
        const op = actions.get(id);
        if (op === 'overwrite' || op === 'create') return 'b';
        if (op !== undefined) return null;
        const l = local.get(id)?.sha256;
        const rsha = snapItems.get(id);
        return l && rsha && l !== rsha ? 'a' : null;
      },
    });
    return Buffer.from(merged, 'utf8');
  }

  /** 前に知らせた、確認の項目と競合の集合（項目の id と他の PC の中身の指紋）と、前に知らせた自動の失敗の時刻。 */
  private notified: { ask: Set<string>; conflict: Set<string>; errorAt: number | null } = { ask: new Set(), conflict: new Set(), errorAt: null };

  /** 人の目が要るものが増えたときだけ onAttention を呼ぶ。数える集合は、いま残っているものに置き換える（解けた後にまた出れば新しい）。投げない。 */
  private watchAttention(): void {
    if (!this.deps.onAttention) return;
    try {
      const rs = this.resolved();
      const key = (r: Resolved): string => `${r.action.id}\0${r.action.op}\0${r.action.remoteSha256 ?? ''}`;
      const ask = new Set(rs.filter((r) => r.action.op !== 'conflict' && !r.held && itemNeedsConfirm({ id: r.action.id, kind: r.kind, op: r.action.op }, this.kindMode(r.kind))).map(key));
      const conflict = new Set(rs.filter(isLiveConflict).map(key));
      const asks = [...ask].filter((k) => !this.notified.ask.has(k)).length;
      const conflicts = [...conflict].filter((k) => !this.notified.conflict.has(k)).length;
      const errorAt = this.lastAutoError?.at ?? null;
      const autoFailed = errorAt !== null && errorAt !== this.notified.errorAt;
      this.notified = { ask, conflict, errorAt };
      if (asks > 0 || conflicts > 0 || autoFailed) this.deps.onAttention({ asks, conflicts, autoFailed });
    } catch (e) {
      this.deps.onError?.(`設定の同期の知らせを組めませんでした: ${e instanceof Error ? e.name : 'Error'}`);
    }
  }

  /** 履歴を全部既読にする（ヘッダの「自動で入った」のバッジを消す）。書くのは DB の既読の印だけ。 */
  markHistorySeen(): void {
    if (markHistorySeen(this.deps.db)) this.touch();
  }

  // ---- 控えと状態 ----

  /** 全部の対象の控えの世代。Claude 以外の世代は target を持つ。 */
  backups(): ConfigBackupsDto { return { generations: listAllBackups(this.deps.home) }; }

  /** 入れ物ごとの検出（表示だけ）。失敗しても、同期にも dto にも響かせない。後の対象の入れ物はここに足す。 */
  private vcs(): ConfigVcsDto[] {
    const out: ConfigVcsDto[] = [];
    const ctx = this.targetCtx();
    const dirs: { target: string; dir: string }[] = [{ target: CLAUDE_TARGET_NAME, dir: ctx.claudeDir }];
    if (ctx.codexEnabled) dirs.push({ target: 'codex', dir: ctx.codexHome });
    if (ctx.opencodeEnabled) dirs.push({ target: 'opencode', dir: ctx.opencodeDir });
    if (ctx.codexEnabled || ctx.opencodeEnabled) dirs.push({ target: 'agents-skills', dir: ctx.agentsSkillsDir });
    for (const c of dirs) {
      const tools = detectVcsCached(c.dir, this.deps.home, this.now());
      if (tools.length) out.push({ target: c.target, tools });
    }
    return out;
  }

  /** 入れ物ごとの知らせ（opencode の json と jsonc の併存）。表示だけで、失敗しても dto に響かせない。 */
  private notices(): ConfigNoticeDto[] {
    try {
      const ctx = this.targetCtx();
      return ctx.opencodeEnabled ? opencodeNotices(ctx.opencodeDir).map((n) => ({ target: 'opencode', code: n.code })) : [];
    } catch { return []; }
  }

  dto(): ConfigSyncDto {
    const r = this.resolved();
    const order = readApplyOrder(this.deps.home);
    const vcs = this.vcs();
    const notices = this.notices();
    return {
      enabled: this.deps.switchedOn(),
      approval: this.legacyApproval(),
      workerPending: this.workerPending(),
      incoming: r.filter((x) => x.action.op !== 'conflict' && !x.held).length,
      conflicts: r.filter(isLiveConflict).length,
      held: r.filter((x) => x.held).length,
      unsent: this.unsentCounts().unsent,
      unknownKeyCount: this.unsentCounts().unknownKeys,
      backups: listAllBackups(this.deps.home).length,
      applyOrder: order ? { count: order.items.length, createdAt: order.createdAt } : null,
      lastSentAt: this.ownRow()?.updated_at ?? null,
      // 印が無いときは欄ごと省く（古い版の読み手と、既存の形を変えない）。
      ...(vcs.length ? { vcs } : {}),
      ...(notices.length ? { notices } : {}),
      linkSkipped: this.lastLinkSkipped,
      kindCounts: this.lastKindCounts,
      askCount: r.filter((x) => x.action.op !== 'conflict' && !x.held && itemNeedsConfirm({ id: x.action.id, kind: x.kind, op: x.action.op }, this.kindMode(x.kind))).length,
      autoUnseen: autoUnseenCount(this.deps.db),
      history: withRestorable(listHistory(this.deps.db, (id) => this.deviceNameOrNull(id)), this.deps.home),
      lastAutoError: this.lastAutoError,
    };
  }
}
