import type { SetupTarget } from '@agent-hangar/shared';
import type { DeviceOut } from '@agent-hangar/shared';
import type { CloudFailure, JoinCheckView } from '../store/cloudMember.ts';
import { UPDATE_FAIL_REASONS, type UpdateFailReason } from '../store/update.ts';

/**
 * デスクトップの Rust 側（Tauri）に頼む口。
 * Rust 側はページの読み込みの前に `__TAURI_INTERNALS__` を差し込むので、有無は起動の時に決まる。
 * 頼めるのは、ログを開くこと、アプリの再起動、フォルダの選択、設定の同期の適用と世代へ戻すこと、アプリの更新（確認、進み、取得、インストール）、
 * クラウド同期への参加と PC の解除とこの PC の参加の解除（remote-cloud.json）、リカバリーキーのファイルへの保存（remote-save-recovery-key.json）だけである。
 * どれも Rust 側の capability（apps/desktop/src-tauri/capabilities/remote-shell.json、remote-pick-folder.json、remote-config-apply.json、remote-update.json）で、このページの出どころにだけ許してある。
 * 設定の同期の 2 つと連携の書き込みは、Rust 側が自分の承認のダイアログ（サーバを通らないページ）で書く中身を見せ、承認されたときだけ CLI が書く。ページは結果を受け取るだけで、承認を出すことはできない。
 */
export type DesktopBridge = {
  openLog(): Promise<void>; restart(): Promise<void>; pickFolder(defaultPath: string | null): Promise<string | null>;
  /** 適用の指示書を適用する。引数は無く、指示書は Rust 側が hangar の保存先から読む。 */
  applyConfigSync(): Promise<ConfigShellOutcome>;
  /** バックアップの世代（yyyyMMdd-HHmmss）を、対象（claude、codex、opencode、agents-skills）の保存先へ戻す。 */
  restoreConfigSync(name: string, target: string): Promise<ConfigShellOutcome>;
  /**
   * 適用の履歴（ConfigHistoryDto.id）の 1 回分、または item（ConfigHistoryItemDto.id）の 1 項目を、控えの世代から戻す。item を省くと、その行のまだ戻していない全項目。
   * Rust 側が見立てを承認のダイアログに見せ、承認されたときだけ戻す。戻したら、サーバの履歴の undone に入る。この命令を知らない古い Rust 側は持たない（画面は戻す入口を出さない）。
   */
  restoreConfigHistory?(history: number, item?: string): Promise<ConfigShellOutcome>;
  /** 連携を書き込む（MCP、シェル連携、ステータスライン）。Rust 側が見立てを承認のダイアログに見せ、承認されたときだけ CLI が書く。 */
  setupIntegration(target: SetupTarget): Promise<SetupShellOutcome>;
  /** アプリの自動更新（段 5-4）。 */
  update: UpdateBridge;
  /** クラウド同期への参加と、PC の解除と、この PC の参加の解除（0.4.0）。Rust 側は必ず持つ。試験の偽物は省ける。 */
  cloud?: CloudBridge;
  /** ターミナルに出たリンクを既定のブラウザで開く。Rust 側が http と https だけを開く（src-tauri/src/links.rs）。Rust 側は必ず持つ。試験の偽物は省ける。 */
  openLink?(url: string): Promise<void>;
  /**
   * リカバリーキーを Rust 側の保存のダイアログで書く（src-tauri/src/recoveryfile.rs、capabilities/remote-save-recovery-key.json）。
   * 渡すのは本文だけで、書く場所は利用者がダイアログで選ぶ。書いたら saved、取り消したら cancelled、書けなければ投げる。
   * Rust 側は必ず持つ。試験の偽物は省ける。
   */
  saveRecoveryKey?(text: string): Promise<'saved' | 'cancelled'>;
};

/** Rust 側のクラウド同期の命令の答え。失敗は符号（CLI の code か、Rust 側の cannot-start、timeout など）と文で返す。 */
export type CloudReply<T> = { ok: true; value: T } | { ok: false; failure: CloudFailure };

/** 接続先の確認の答え（hangar cloud join-check）。形は Store と同じものを使う（store/cloudMember.ts）。 */
export type { JoinCheckView };

/** 参加のリクエストの答え（hangar cloud join-request）。sas は区切りの無い 6 桁の確認コード、expiresAt は期限の目安（ms）。 */
export type JoinRequestView = { sas: string; expiresAt: number };

/** 承認の問い合わせの答え（hangar cloud join-poll）。approved は cloud.json を書き終えた後だけ、none は下書きが無い。 */
export type JoinPollStatus = 'waiting' | 'approved' | 'rejected' | 'expired' | 'none';
const JOIN_POLL_STATUSES: readonly string[] = ['waiting', 'approved', 'rejected', 'expired', 'none'] satisfies JoinPollStatus[];

/**
 * Rust 側のクラウド同期の命令（src-tauri/src/cloudmember.rs）。Rust 側は同梱の CLI を --json で走らせ、最後の 1 行の JSON を返す。
 * 参加コードはサーバの HTTP API に載せず、ここから Rust 側へ渡す（Rust 側は CLI の標準入力へ渡す）。
 * Rust 側は参加コードを ASCII の英数字と `-` と空白だけで受ける。全角で貼られたコードは、送る前に共有の normalizeJoinCode で半角にそろえる。
 * Rust 側は命令を重ねて走らせないので、走っている間の呼び出しは busy の失敗で返る。問い合わせの間隔は画面が決める。
 */
export type CloudBridge = {
  joinCheck(url: string): Promise<CloudReply<JoinCheckView>>;
  joinRequest(url: string, code: string, overwrite: boolean): Promise<CloudReply<JoinRequestView>>;
  joinPoll(): Promise<CloudReply<{ status: JoinPollStatus }>>;
  revoke(id: string): Promise<CloudReply<DeviceOut>>;
  leave(revoke: boolean): Promise<CloudReply<{ revoked: boolean; revokeError: string | null; creator: boolean }>>;
};

/** クラウド同期の命令の名前。lib.rs の #[tauri::command] と build.rs の一覧と capabilities/remote-cloud.json にそろえる。 */
export const CLOUD_COMMANDS = { joinCheck: 'cloud_join_check', joinRequest: 'cloud_join_request', joinPoll: 'cloud_join_poll', revoke: 'cloud_revoke', leave: 'cloud_leave' } as const;

/** Rust 側の答えを決まった形に直す。成功は key の中身が物であるときだけで、形が違えば unreadable の失敗にする。 */
function cloudReplyOf<T>(r: unknown, key: 'check' | 'request' | 'poll' | 'result'): CloudReply<T> {
  const o = r as { ok?: unknown; code?: unknown; message?: unknown } & Partial<Record<typeof key, unknown>> | null;
  if (o && o.ok === true && o[key] && typeof o[key] === 'object') return { ok: true, value: o[key] as T };
  if (o && o.ok === false && typeof o.code === 'string') return { ok: false, failure: { code: o.code, message: typeof o.message === 'string' ? o.message : '' } };
  return unreadable();
}

function unreadable<T>(): CloudReply<T> {
  return { ok: false, failure: { code: 'unreadable', message: '' } };
}

/** 問い合わせの答えは、知っている status のときだけ成功にする。 */
function pollReplyOf(r: unknown): CloudReply<{ status: JoinPollStatus }> {
  const v = cloudReplyOf<{ status?: unknown }>(r, 'poll');
  if (!v.ok) return v;
  const s = v.value.status;
  return typeof s === 'string' && JOIN_POLL_STATUSES.includes(s) ? { ok: true, value: { status: s as JoinPollStatus } } : unreadable();
}

/**
 * Rust 側の updater に頼む口（src-tauri/src/updater.rs）。
 * status は動いている版と取得の進み（total は大きさが分からなければ null）を返す。取得の最中に繰り返し読む。
 * check は GitHub の Release の一覧を引き、新しい版があればその版とノート（一覧の notes、無ければ null）を、無ければ版も null を返す。
 * failed は、見つけた版を前に入れようとして失敗していたら、その理由（Rust 側が覚えている。updater.rs の remembered_failure）。無ければ null。
 * download は check で見つけた版を取得し、署名を確かめてデスクトップアプリの中に持つ。install はそれを入れて再起動する（戻らないことがある）。
 * 失敗は UpdateFailure で投げる。
 */
export type UpdateBridge = {
  status(): Promise<{ current: string; done: number; total: number | null }>;
  check(): Promise<{ version: string | null; notes: string | null; failed?: UpdateFailReason | null }>;
  download(): Promise<void>;
  install(): Promise<void>;
};

/** Rust 側の updater の失敗。reason は Rust 側が分けた理由で、知らない形の失敗（権限で断られたなど）は other にする。 */
export class UpdateFailure extends Error {
  constructor(readonly reason: UpdateFailReason, detail?: string) { super(detail ?? reason); this.name = 'UpdateFailure'; }
}

/** Rust 側の分けた理由。知らない形は other にする。 */
const failReasonOf = (kind: unknown): UpdateFailReason => (typeof kind === 'string' && (UPDATE_FAIL_REASONS as readonly string[]).includes(kind) ? (kind as UpdateFailReason) : 'other');

function updateFailureOf(e: unknown): UpdateFailure {
  const kind = (e as { kind?: unknown } | null)?.kind;
  const detail = (e as { detail?: unknown } | null)?.detail;
  return new UpdateFailure(failReasonOf(kind), typeof detail === 'string' ? detail : String(e));
}

/**
 * Rust 側の命令の結果。message は Rust 側が返した 1 文で、そのまま知らせに出せる。generation は控えた世代の名前。
 * Rust 側の返事が読めなかったときは message が null で、知らせる文は Runtime が現在の言語で引く。
 */
export type ConfigShellOutcome = { status: 'applied' | 'restored' | 'cancelled' | 'none' | 'failed' | 'busy'; message: string | null; generation: string | null };

/**
 * 連携の書き込みの結果。written は書いた、none はもう済んでいた、cancelled は承認のダイアログで取り消した（書けずに閉じたときは failed）。
 * code は理由の鍵（already、absent、windows、no-script、changed など）で、画面が文を選ぶ。message は Rust 側の文（CLI の文は日本語だけ）。
 */
export type SetupShellOutcome = { status: 'written' | 'none' | 'cancelled' | 'failed' | 'busy'; message: string | null; code: string | null };

/** Rust 側の命令の名前。lib.rs の #[tauri::command] と build.rs の一覧にそろえる。 */
export const DESKTOP_COMMANDS = { openLog: 'open_log', openLink: 'open_link', restart: 'restart_app', pickFolder: 'pick_folder', applyConfigSync: 'apply_config_sync', restoreConfigSync: 'restore_config_sync', restoreConfigHistory: 'restore_config_history', setupIntegration: 'setup_integration', saveRecoveryKey: 'save_recovery_key' } as const;

const SETUP_STATUSES: ReadonlySet<string> = new Set(['written', 'none', 'cancelled', 'failed', 'busy']);

/** Rust 側の返した値を、決まった形に直す。形が違えば失敗として扱い、書いたとは言わない。 */
function setupOutcomeOf(r: unknown): SetupShellOutcome {
  const o = r as { status?: unknown; message?: unknown; code?: unknown } | null;
  if (!o || typeof o.status !== 'string' || !SETUP_STATUSES.has(o.status)) return { status: 'failed', message: null, code: null };
  return { status: o.status as SetupShellOutcome['status'], message: typeof o.message === 'string' ? o.message : null, code: typeof o.code === 'string' ? o.code : null };
}
/** 更新の命令の名前。lib.rs の #[tauri::command] と build.rs の一覧と capabilities/remote-update.json にそろえる。 */
export const UPDATE_COMMANDS = { status: 'update_status', check: 'update_check', download: 'update_download', install: 'update_install' } as const;

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

const STATUSES: ReadonlySet<string> = new Set(['applied', 'restored', 'cancelled', 'none', 'failed', 'busy']);

/** Rust 側の返した値を、決まった形に直す。形が違えば失敗として扱い、ページの側で書き込んだとは言わない。 */
function outcomeOf(r: unknown): ConfigShellOutcome {
  const o = r as { status?: unknown; message?: unknown; generation?: unknown } | null;
  if (!o || typeof o.status !== 'string' || !STATUSES.has(o.status) || typeof o.message !== 'string') return { status: 'failed', message: null, generation: null };
  return { status: o.status as ConfigShellOutcome['status'], message: o.message, generation: typeof o.generation === 'string' ? o.generation : null };
}

const shellFailure = (e: unknown): { ok: false; failure: CloudFailure } => ({ ok: false, failure: { code: 'shell', message: String(e) } });

type TauriInternals = { invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown> };

/** デスクトップアプリの中なら口を返し、ブラウザなら null を返す。 */
export function createDesktopBridge(win: unknown): DesktopBridge | null {
  const internals = (win as { __TAURI_INTERNALS__?: Partial<TauriInternals> } | null)?.__TAURI_INTERNALS__;
  if (!internals || typeof internals.invoke !== 'function') return null;
  const invoke = internals.invoke.bind(internals);
  return {
    openLog: async () => { await invoke(DESKTOP_COMMANDS.openLog); },
    openLink: async (url) => { await invoke(DESKTOP_COMMANDS.openLink, { url }); },
    restart: async () => { await invoke(DESKTOP_COMMANDS.restart); },
    // 取り消したら Rust 側は null を返す。文字列でなければ取り消しと同じに扱う。
    pickFolder: async (defaultPath) => { const r = await invoke(DESKTOP_COMMANDS.pickFolder, { defaultPath }); return typeof r === 'string' ? r : null; },
    applyConfigSync: async () => outcomeOf(await invoke(DESKTOP_COMMANDS.applyConfigSync)),
    restoreConfigSync: async (name, target) => outcomeOf(await invoke(DESKTOP_COMMANDS.restoreConfigSync, { name, target })),
    restoreConfigHistory: async (history, item) => outcomeOf(await invoke(DESKTOP_COMMANDS.restoreConfigHistory, { history, item: item ?? null })),
    setupIntegration: async (target) => setupOutcomeOf(await invoke(DESKTOP_COMMANDS.setupIntegration, { target })),
    // Rust 側は書いたら true、取り消したら false を返す。true のときだけ書いたと言う。
    saveRecoveryKey: async (text) => ((await invoke(DESKTOP_COMMANDS.saveRecoveryKey, { text })) === true ? 'saved' : 'cancelled'),
    cloud: {
      // 権限で断られたなど、Rust 側が投げた失敗も、答えの形に直して返す（画面は段を閉じずに理由を出す）。
      joinCheck: (url) => invoke(CLOUD_COMMANDS.joinCheck, { url }).then((r) => cloudReplyOf<JoinCheckView>(r, 'check'), shellFailure),
      // 参加コードは命令の引数にだけ載せる。Rust 側は CLI の標準入力へ渡す。
      joinRequest: (url, code, overwrite) => invoke(CLOUD_COMMANDS.joinRequest, { url, code, overwrite }).then((r) => cloudReplyOf<JoinRequestView>(r, 'request'), shellFailure),
      joinPoll: () => invoke(CLOUD_COMMANDS.joinPoll).then(pollReplyOf, shellFailure),
      revoke: (id) => invoke(CLOUD_COMMANDS.revoke, { id }).then((r) => cloudReplyOf<DeviceOut>(r, 'result'), shellFailure),
      leave: (revoke) => invoke(CLOUD_COMMANDS.leave, { revoke }).then((r) => cloudReplyOf<{ revoked: boolean; revokeError: string | null; creator: boolean }>(r, 'result'), shellFailure),
    },
    update: {
      status: async () => {
        const r = await invoke(UPDATE_COMMANDS.status) as { current?: unknown; done?: unknown; total?: unknown } | null;
        // 版が読めなければ、updater の無い Rust 側として扱わせる（Runtime が投げたのを見て何もしない）。
        if (!r || typeof r.current !== 'string') throw new UpdateFailure('other', 'update_status returned no version');
        return { current: r.current, done: count(r.done), total: typeof r.total === 'number' && r.total > 0 ? r.total : null };
      },
      check: async () => {
        const r = await invoke(UPDATE_COMMANDS.check).catch((e: unknown) => { throw updateFailureOf(e); }) as { version?: unknown; notes?: unknown; failed?: unknown } | null;
        return { version: typeof r?.version === 'string' ? r.version : null, notes: typeof r?.notes === 'string' ? r.notes : null, failed: typeof r?.failed === 'string' ? failReasonOf(r.failed) : null };
      },
      download: async () => { await invoke(UPDATE_COMMANDS.download).catch((e: unknown) => { throw updateFailureOf(e); }); },
      install: async () => { await invoke(UPDATE_COMMANDS.install).catch((e: unknown) => { throw updateFailureOf(e); }); },
    },
  };
}
