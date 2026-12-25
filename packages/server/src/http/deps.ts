import type { NodeCheck } from '../config/node.ts';
import type { LocalPathOpenWith } from '@agent-hangar/shared';
import type { CodexStatusDto, CodexOptionsDto, CloudDevicesDto, CloudUsageDto, CompatDto, DeviceDto, DeviceOut, EditorsDto, EditorTestDto, KnownEditorId, IndexProgressDto, LaunchResultDto, LiveSessionDto, OpencodeOptionsDto, OpencodeStatusDto, ReadinessDto, ResumeHereConflictDto, ResumeHereReplaceDto, RetentionDto, RetentionPreviewDto, SettingsDto, ShellHookDto, SummarizerTestDto, SyncDiskShortDto, SyncSkippedDto, TerminalApp, UsageDto } from '@agent-hangar/shared';
import type { Settings } from '../config/paths.ts';
import type { Db } from '../db/open.ts';
import type { GetLanguage } from '../i18n/language.ts';
import type { Message } from '../i18n/message.ts';
import type { AsksOf } from '../mcp/app.ts';
import type { NoticeEvent } from '../events/publisher.ts';
import type { LiveDigester } from '../live/digest.ts';
import type { CandidateEnv } from '../projects/candidates.ts';
import type { HookDecisions } from '../sessions/hookDecisions.ts';
import type { PermissionAsks } from '../sessions/permissionAsks.ts';
import type { OrchestratorKeeper } from '../orchestrator/keeper.ts';
import type { OsNoticeFeed } from '../sessions/stopNotices.ts';
import type { SessionTrash } from '../sessions/trash.ts';
import type { RunManager } from '../runs/manager.ts';
import type { VoiceService } from '../voice/service.ts';
import type { TranslateService } from '../translate/service.ts';
import type { WinLlamaInstaller } from '../translate/winLlama.ts';
import type { RamService } from '../ram/service.ts';
import type { MobileLink } from '../mobile/pairer.ts';
import type { ConfigSyncService } from '../sync/config/service.ts';
import type { SyncEngine } from '../sync/engine.ts';
import type { JoinApprover } from '../sync/joinApprover.ts';
import type { RecoveryKeyReissuer } from '../sync/recoveryReissue.ts';
import type { TakeoverService } from '../sync/takeover.ts';
import type { AccountsDeps } from './accounts.ts';
import type { GitService } from '../git/service.ts';
import type { OpencodeProvidersService } from '../provider/opencode/integration.ts';
import type { PeerCallDeps } from '../peer/caller.ts';
import type { EventDispatcher } from '../event/dispatcher.ts';
import type { EventBindingService } from '../event/service.ts';
import type { PeerChatViewer } from '../peer/chat/viewer.ts';

/**
 * HTTP の層が外から受け取る依存の一覧。
 * 経路のファイル（routes/*.ts）は、ここから自分が使う項目だけを Pick した狭い型を受け取る。
 * createApp（app.ts）は全部を受け取り、各ファイルへそのまま渡す。
 */

/** RunManager のうち HTTP から触る部分だけ。テストは偽物を渡せる。 */
export type RunsApi = Pick<RunManager, 'start' | 'startFromTerminal' | 'startOpencodeFromTerminal' | 'startCodexFromTerminal' | 'resume' | 'resumeWith' | 'fork' | 'forkMaterialized' | 'forksMaterialized' | 'attach' | 'adopt' | 'kill' | 'openTab' | 'closeTab' | 'listAlive' | 'sendInput' | 'getRun' | 'getTab' | 'attachTarget' | 'jumpToPrompt' | 'leaveTranscript' | 'assertCanStart' | 'agentEnabled' | 'cancelPrep' | 'prepareModels' | 'prepRunning'>;
/** git の表示（git/service.ts）のうち HTTP から触る部分だけ。 */
export type GitApi = Pick<GitService, 'sessions' | 'changes' | 'diff' | 'edits' | 'project'>;
/** ターミナルとエディタへの受け渡し。設定を読むのは呼び手の役目にして、ここでは結果だけを扱う。 */
export type ExternalApi = {
  /** title は Windows のタブやウィンドウの題名（セッション名）。省くと tmux の名前になる。 */
  openTerminal(o: { tmuxName: string; title?: string }): Promise<{ app: TerminalApp; fellBack: boolean }>;
  openDirTerminal(o: { dir: string }): Promise<{ app: TerminalApp; fellBack: boolean }>;
  /**
   * 設定のエディタで開く。line はファイルの行（変更したファイルと差分から）。once は「今回は <名前> で開く」で、設定を変えずにそのエディタで開く。
   * sessionId は、ターミナルの中のエディタをそのセッションのシェルタブで開くのに使う。
   */
  openEditor(o: { target: string; line?: number | null; once?: KnownEditorId; sessionId?: string }): Promise<void>;
  /** この PC で見つけたエディタと、選んでいるエディタの状態。 */
  editors(): Promise<EditorsDto>;
  /** サンプルのファイルを書いて 3 行目を開く（設定の「テスト」）。 */
  testEditor(): Promise<EditorTestDto>;
  /** 既定のブラウザで URL を開く。アーティファクトの「開く」で使う。 */
  openUrl(url: string): Promise<void>;
  /**
   * 本文のローカルのパスを開く。open は既定のアプリ（フォルダは Finder）、reveal は Finder で選んで見せる。
   * with が browser のときは既定のブラウザで開く。特定できなければ OS の既定で開き、fellBack を付ける。
   */
  openPath(o: { target: string; reveal: boolean; with?: LocalPathOpenWith }): Promise<{ opened: LocalPathOpenWith; fellBack?: true }>;
  /** そのファイルを開けるアプリの表示名（右クリックのメニュー用）。特定できなければ null。 */
  openTargets(target: string): Promise<{ osDefault: { name: string } | null; browser: { name: string } | null }>;
};
/**
 * 要約の受け付け方。
 * force は条件をすべて飛ばす（手動の作り直し）。
 * ignoreLive はレジストリの生存判定だけを飛ばす。土台かどうかと 5 ターンの判定は残る。
 */
export type SummaryEnqueueOpts = { force?: boolean; ignoreLive?: boolean };
/** SummaryJob のうち HTTP から触る部分だけ。 */
export type SummaryApi = { enqueue(sessionId: string, opts?: SummaryEnqueueOpts): boolean; pending(): string[]; test(): Promise<SummarizerTestDto> };
/** JoinApprover のうち HTTP から触る部分だけ。 */
export type JoinApproverApi = Pick<JoinApprover, 'state' | 'issue' | 'approve' | 'reject' | 'cancel'>;
/** リカバリーキーの再発行のうち HTTP から触る部分だけ。 */
export type RecoveryKeyApi = Pick<RecoveryKeyReissuer, 'reissue' | 'confirm'>;
/** SyncEngine のうち HTTP から触る部分だけ。 */
export type SyncApi = Pick<SyncEngine, 'status' | 'syncNow' | 'setPaused' | 'onFocus' | 'pullBeforeLaunch'>;
/**
 * 設定の同期（sync/config/）のうち HTTP から触る部分だけ。
 * 読む操作と、hangar の保存先の適用の指示書を書く操作だけで、~/.claude に書く操作（適用、競合の採り直し、世代へ戻す）は持たない。
 * それは指示書を読む Rust 側の命令と hangar config apply の役目である（D9）。
 */
export type ConfigBundleApi = Pick<ConfigSyncService, 'dto' | 'outgoing' | 'inbox' | 'conflicts' | 'unsent' | 'sendUnsent' | 'backups' | 'putApplyOrder' | 'applyOrder' | 'deleteApplyOrder' | 'markHistorySeen'>;
/**
 * いまの言語を返す関数。経路のファイルは、これを受け取って文を引く。
 * createApp が AppDeps の language を、どの経路にも渡す。
 */
export type LanguageDeps = { language: GetLanguage };
export type AppDeps = {
  /** 応答の文の言語。組み立てる側が、設定を読む関数を 1 つ作り、起動の管理や要約と同じものを渡す。 */
  language: GetLanguage;
  db: Db; deviceId: string; deviceName: string; token: string; home: string; port: number; version: string;
  settings: () => Settings; updateSettings: (patch: Partial<SettingsDto>) => Settings;
  live: () => LiveSessionDto[];
  indexer: { progress(): IndexProgressDto; rebuild(): Promise<void> };
  /**
   * 起動の手続き（最初の索引づけと、セッションの紐づけ）が済んだか。
   * 待ち受けは先に始まるので、/health が返っても済んでいるとは限らない。
   * .app はこれが真になるまで起動画面に残る。
   */
  ready: () => boolean;
  /**
   * 右ペインの要約器。裏の印（live/aside.ts）が 500 ミリ秒ごとに同じ要約を引くので、サーバは 1 つを両方に渡して覚えを共有する。
   * 渡さなければ、ここで作る。
   */
  digester?: Pick<LiveDigester, 'digest'>;
  /** hook から受信した許可の確認の預け先（sessions/permissionAsks.ts）。登録の読み直しが許可待ちの確認の中身として足す。無ければ預けない。 */
  permissionAsks?: Pick<PermissionAsks, 'put'> & Partial<Pick<PermissionAsks, 'settle'>>;
  /** 許可の確認の同期の hook が答えを待つ表（sessions/hookDecisions.ts）。無ければ待ちを開けず、スクリプトはすぐ抜ける。 */
  hookDecisions?: Pick<HookDecisions, 'open' | 'wait' | 'closeTool'>;
  /** 「任せる」（利用者が離れている）の状態（asks/away.ts）。無ければ /api/away を出さない。 */
  away?: Pick<import('../asks/away.ts').AwayState, 'current' | 'set' | 'back'>;
  /** 仮に進めた質問（asks/held.ts）。無ければ /api/held を出さない。 */
  held?: Pick<import('../asks/held.ts').HeldAsks, 'list' | 'keep' | 'change' | 'record'>;
  /** hook の受け口（/mcp/s/<id>/hook）が本文を読む口。sessions.provider の値から driver の許可と質問の面を返す。無ければ hook の本文は読まない。 */
  asksOf?: AsksOf;
  /** 統括の keeper（orchestrator/keeper.ts）。パネルの始め直す、止める、再開するが使う。無ければ統括は切とみなす。 */
  orchestratorKeeper?: Pick<OrchestratorKeeper, 'fresh' | 'stopByUser' | 'wake' | 'state' | 'receiveHandoff' | 'deliver'>;
  /** notify_user の保留（live/unreadHold.ts）が動いているか。立っていれば、作業中の未読の数も保留がターンの終わりに積む。 */
  holdUnread?: boolean;
  /** デスクトップ通知の並び（sessions/stopNotices.ts）。Rust 側が `GET /api/notify/feed` で読む。無ければ経路を持たない。 */
  osNotices?: Pick<OsNoticeFeed, 'wait'>;
  /** 表の変化に対応しない知らせ（トースト）を渡す先。行のイベントは渡さない。行を書けば、配る層（events/publisher.ts）が配る。 */
  hub: { broadcast(ev: NoticeEvent): void };
  runs: RunsApi;
  /** 机の音声のサービス（voice/service.ts）。補助が無い build や環境では渡さず、GET /api/voice は available が偽、動かす口は 409。 */
  voice?: Pick<VoiceService, 'state' | 'hold' | 'toggle' | 'speak' | 'stopSpeaking' | 'prepare' | 'osVoices' | 'preview' | 'personaName'>;
  /** AI の英語の返答と思考の翻訳（translate/service.ts）。無ければ POST /api/translate は unavailable を返す。 */
  translate?: Pick<TranslateService, 'translate'>;
  /** Windows の翻訳の導入（translate/winLlama.ts）。ほかの OS では無い。 */
  translateSetup?: Pick<WinLlamaInstaller, 'start' | 'cancel'>;
  /** RAM の使用量と、hangar のものを手で止める口（ram/service.ts）。無ければ GET /api/ram は空の一覧を返し、止める口は 404。 */
  ram?: Pick<RamService, 'snapshot' | 'stop'>;
  /** 声の一覧と「エンジンを開く」の外とのやりとり（voice/catalog.ts）。試験で差し替える。無ければ実物（fetch、process.env、open -a）。 */
  voiceEngine?: { fetch?: typeof fetch; env?: NodeJS.ProcessEnv; timeoutMs?: number; platform?: NodeJS.Platform; exec?: (file: string, args: string[]) => Promise<unknown> };
  /** 定期の実行（schedule/runner.ts）。画面の「今すぐ実行」が呼ぶ。 */
  schedules: { runNow(id: string): 'started' | 'busy' | 'missing'; deliver(sessionId: string, text: string): Promise<{ sessionId: string } | 'busy'> };
  /**
   * 外のできごとで動く結び付け（#563）。
   * 結び付けを作る流れと、閉じている間に溜まったできごとを流す部品。
   */
  events: { bindings: Pick<EventBindingService, 'list' | 'create' | 'update' | 'remove' | 'rotate' | 'hookUrl' | 'repoHookState' | 'createWake'>; dispatcher: Pick<EventDispatcher, 'heldForUser' | 'runHeld'> };
  external: ExternalApi;
  /** git の表示。渡さなければ、ここで作る（試験は実物の git を使う）。組み立てる側は、本文の伸びで読み直す同じものを渡す。 */
  git?: GitApi;
  usage: { current(): UsageDto; ingest(raw: unknown, configDir?: string | null): { usage: UsageDto; usageChanged: boolean; providerSessionId: string | null; accountId: string } | null };
  summary: SummaryApi;
  /** セッションの削除（sessions/trash.ts）。本文を OS のゴミ箱へ移し、削除の印を書く。 */
  trash: Pick<SessionTrash, 'deleteSession'>;
  /** ほかの PC から来た文の、まだ渡していない保留（peer/chat/host.ts の queued）。bootstrap が最初の状態として運ぶ。無ければ運ばない。 */
  peerQueued?: () => Record<string, import('@agent-hangar/shared').PeerChatQueued[]>;
  /** この PC の会話の、いま出ている確認（boot/askWatch.ts の snapshot）。bootstrap が最初の状態として運ぶ。無ければ運ばない。 */
  peerAsks?: () => Record<string, import('@agent-hangar/shared').PeerChatAsk>;
  /** 画面が質問に答えたあと、その会話の確認を読み直して session.ask を流す（boot/askWatch.ts の check）。 */
  askChanged?: (sessionId: string) => void;
  /** 使用制限のリセットの後に自動で続きを送った会話の束（sessions/limitResume.ts）。bootstrap が最初の状態として運び、画面が閉じる。無ければ運ばず、経路も持たない。 */
  limitResumes?: { batches(): import('@agent-hangar/shared').LimitResumeBatchDto[]; dismiss(id: string): boolean };
  /** SSH のシェルタブ（remote/service.ts）。無ければ経路を持たず、bootstrap にも載せない。 */
  remoteShell?: Pick<import('../remote/service.ts').RemoteShellService, 'open' | 'close' | 'setHost' | 'tabs' | 'hosts'>;
  /** 保留の先頭を、走っているターンを中断して渡す（peer/chat/host.ts の rush）。端末の下のバナーのボタンが使う。無ければ経路を出さない。 */
  peerRush?: (sessionId: string) => Promise<import('@agent-hangar/shared').PeerChatReply>;
  /** この PC の会話（Claude Code、Codex、opencode）の確認を読み、この PC の中から答える口（peer/chat/host.ts の local）。統括の answer_ask と画面の /api/sessions/:id/ask が使う。無ければ統括はどの確認にも答えず、画面の口も出さない。 */
  askLocal?: Pick<import('../peer/chat/host.ts').PeerChatLocal, 'currentAsk' | 'answer'>;
  /**
   * ほかの PC の Claude Code の会話を、チャットの形で見て続ける、見る側の部品（peer/chat/viewer.ts）。
   * 無ければ GET と POST の経路を出さない。
   */
  peerChat?: Pick<PeerChatViewer, 'open' | 'op' | 'unwatch'>;
  promote: (o: { sessionId: string; name: string; gitInit: boolean; moveFiles: boolean; parent?: string }) => { projectId: string; moved: boolean; reason: string | null; /** reason と同じ理由の、言語を決めていない文。あれば経路がこちらを応答の言語で出す。 */ reasonMessage?: Message | null };
  /**
   * Claude Code と会話したフォルダの候補を探すときの、ホームと一時フォルダの差し替え（projects/candidates.ts）。
   * 試験だけが渡す。省けば、利用者のホームと OS の一時フォルダを使う。
   * homeDir は、POST /api/workspace/trust がホームとその上を断るときのホームにも使う。
   */
  candidateEnv?: Partial<Pick<CandidateEnv, 'homeDir' | 'tmpDirs'>>;
  /**
   * 作業フォルダのフォルダの信頼を、登録したアカウントの全部の .claude.json に書く（projects/folderTrust.ts の trustWorkspaceFolders）。
   * dryRun なら書かずに、書くものを返す。渡さなければ POST /api/workspace/trust は断る。
   */
  trustWorkspace?: (root: string, dryRun: boolean) => import('@agent-hangar/shared').WorkspaceTrustDto;
  /**
   * 同梱のセットアップのすゝめの md があるフォルダ（setupGuide/guide.ts）。
   * 試験だけが渡す（null は同梱物が無い形）。省けば、配布物の隣とリポジトリの docs から探す。
   */
  setupGuideDir?: string | null;
  /** 新しいフォルダの git init。試験では差し替えて git を呼ばない。省けば git init を実行する（boot/http.ts は渡さない）。 */
  gitInit?: (dir: string) => void;
  sync: SyncApi;
  /** 設定の「使用量と費用」。同期を設定していない端末では current() が null を返す。 */
  cloudUsage: { current(): CloudUsageDto | null; refresh(): Promise<CloudUsageDto | null> };
  /** アカウントの一覧と切り替え。組み立てる側（boot/runs.ts）が 1 か所で作り、起動後の認証の読み直しにも同じものを使う。 */
  accounts: AccountsDeps;
  /** 取得するのを諦めた項目。RemotePuller.skippedEntries() をそのまま載せる。 */
  syncSkipped: () => SyncSkippedDto[];
  /**
   * 取り残しの掃除（sweep）が、あと何件残しているか。
   * 数えられるのは TranscriptUploader だけなので、同期を設定していない端末では null を返す。
   * null は「数えられない」で、0 件（追いついた）と区別する。
   */
  syncSweep: () => number | null;
  /** 一時停止のまま頼まれた 1 回の最中か。 */
  syncOncePass: () => boolean;
  /** 空きが足りずに本文の取得を止めている事実（sync/puller.ts の diskShort）。同期していない端末では null。 */
  syncDiskShort: () => SyncDiskShortDto | null;
  /** 「この PC で再開」の頼む側（sync/takeover.ts）。ほかの PC で動く会話を止めてもらい、最後の本文が降りるのを待つ。 */
  takeover: Pick<TakeoverService, 'start' | 'extend' | 'cancel' | 'get' | 'forcedWithoutRow'>;
  /** 他端末の本文をこの PC にコピーしてから再開する。コピーよりこの PC が小さいときだけ 409 の本体を返す。 */
  resumeHere: (sessionId: string, overwrite: boolean) => LaunchResultDto | ResumeHereConflictDto | Promise<LaunchResultDto | ResumeHereConflictDto>;
  /**
   * 「この PC で再開」の確認に出す、ローカルのトランスクリプトを置き換えるか（sync/copy.ts の compareForResume）。
   * 渡さなければ置き換えないものとして null を返す（試験の世界）。
   */
  resumeHereReplace?: (sessionId: string) => ResumeHereReplaceDto | null;
  /** 設定の同期。同期を設定していない端末では null で、/config-sync/* は 404 を返す。既定は切。 */
  configBundle: ConfigBundleApi | null;
  /**
   * 参加コードを発行した PC の承認（sync/joinApprover.ts）。同期を設定していない端末では null で、/sync/join-codes/* は 404 を返す。
   * 参加コードの平文はこの中のメモリにだけあり、応答には載るが、ログには出さない。
   */
  joinApprover: () => JoinApproverApi | null;
  /**
   * リカバリーキーの再発行（sync/recoveryReissue.ts）。同期を設定していない端末では null で、/sync/recovery-key/* は 404 を返す。
   * 新しい鍵ペアはこの中のメモリにだけあり、再発行の応答には載るが、ログには出さない。
   */
  recoveryKey: () => RecoveryKeyApi | null;
  devices: () => DeviceDto[];
  /**
   * 設定のクラウド同期の節の PC の一覧。Worker の devices を取りに行く（sync/devices.ts）。
   * 参加と参加の解除は、Rust 側の命令と CLI だけが行い、HTTP の経路は持たない。
   */
  cloudDevices: () => Promise<CloudDevicesDto>;
  /**
   * 他の端末の解除（sync/rotate.ts の revokeMember）。PC なら世代を回す。同期を設定していない端末では null で、経路は 404 を返す。
   * 世代鍵と回しの途中の記録は動いているサーバーにあるので、Rust 側の命令（CLI の hangar cloud revoke）もこの経路を呼ぶ。
   * 渡さなければ null として読む（試験の世界）。
   */
  cloudRevoke?: () => ((id: string) => Promise<DeviceOut>) | null;
  /**
   * スマホを接続する QR を作るための、今の client と Worker の URL とスマホの接続の PC 側（boot/sync.ts の mobileLink）。同期を設定していなければ null。
   * QR に鍵は入れない。券を pairer に渡し、接続してきたスマホの公開鍵にスマホ用の鍵を封じて置く。渡さなければ null として読む（試験の世界）。
   */
  mobileLink?: () => MobileLink | null;
  /**
   * 外のターミナルで起動した claude を hangar で開けるようにする包み方の、この PC の状態。
   * 読むだけで、~/.zshrc を書き換える経路は持たない。書き換えるのは hangar shell install（CLI）だけである。
   */
  shellHook: () => ShellHookDto;
  /** Claude Code の保持期間。書き込みは cleanupPeriodDays の 1 か所だけで、原則「読み取り専用」の 4 つめの例外である。 */
  retention: { current(): RetentionDto; preview(days: number): RetentionPreviewDto; write(days: number, baseSha256: string): RetentionDto };
  /**
   * 準備の確かめ（ツールのパスと版、ワークスペース、MCP の登録、statusline の追記）。
   * 設定画面の検証と、空のホームの確認リストが同じものを読む。読むだけで、何も書き換えない。
   */
  /**
   * 設定の「Node のパス」を保存する前の確かめ（同梱のサーバと同じメジャー版とアーキか）。
   * 渡さなければ、同梱の manifest.json を読む既定のもの（config/node.ts の createNodeCheck）を使う。
   */
  nodeCheck?: NodeCheck;
  readiness: () => Promise<ReadinessDto>;
  /**
   * tmux の役のツール（Windows は psmux）を PATH と既知のディレクトリから探す。「再確認」（POST /api/readiness/mux）が使う。
   * 試験は子プロセスもファイルも見ない偽物を渡す。
   */
  findMux: () => string | null;
  /**
   * Claude Code との互換（確かめた版、ローカルの版、記録したずれの一覧）。準備の確かめでずれがあるとき、画面が続けて読む。
   */
  compat: () => Promise<CompatDto>;
  /**
   * opencode の検出（ベータ）。PATH と既知のディレクトリから探し、版を空の環境の `--version` で読み、確かめた範囲と突き合わせる。
   * 試験は子プロセスを起動しない偽物を渡す。
   */
  opencodeStatus: () => Promise<OpencodeStatusDto>;
  /** Codex の検出（ベータ）。PATH から探し、版とログインの有無を空の環境で読み、確かめた範囲と突き合わせる（provider/codex/compat/version.ts）。 */
  codexStatus: () => Promise<CodexStatusDto>;
  /**
   * 新しいセッションで opencode を選んだときのモードとモデル（provider/opencode/options.ts）。dir はその場所で、null はホーム。
   * 起きている serve に聞き、無ければ 1 本起動して聞く。取れなければ投げる（この PC に前の一覧があれば stale で返す）。
   * refresh は、ローカルの一覧が新しくても取り直すこと（モデルのポップオーバーの LM Studio の「再読み込み」）。
   */
  opencodeOptions: (dir: string | null, o?: { refresh?: boolean }) => Promise<OpencodeOptionsDto>;
  /**
   * 新しいセッションで Codex を選んだときのモデルと推論の段階（provider/codex/options.ts。`codex debug models`）。
   * refresh は、ローカルの一覧が新しくても取り直すこと。取れなければ投げる（この PC に前の一覧があればそれを返す）。
   */
  codexOptions: (o?: { refresh?: boolean }) => Promise<CodexOptionsDto>;
  /**
   * 設定の「連携 › opencode › プロバイダー」（provider/opencode/integration.ts）。
   * API キーは opencode の integration に渡すだけで、応答にもログにも載せない。試験は opencode を起動しない偽物を渡す。
   */
  opencodeProviders: Pick<OpencodeProvidersService, 'list' | 'connectKey' | 'disconnect' | 'addModel' | 'addCustom' | 'login' | 'loginStatus' | 'loginComplete' | 'loginCancel'>;
  /**
   * 同じファイルの編集の監視（sessions/overlap.ts）に、すぐ読み直させる。「このファイルでは表示しない」の後に呼ぶ。
   * 渡さなければ、次の周期（数秒）で消える。
   */
  overlapRefresh?: () => void;
  /** 設定の「Claude Code の指示 / MCP を渡す」の一覧が読むホーム（share/preview.ts）。渡さなければ os.homedir()。試験の世界が使う。 */
  shareHome?: string;
  /** 別の PC へ起動する口（peer/caller.ts）。MCP の create_session の device と list_devices が使う。渡さなければ、別の PC は引けない。 */
  peerCall?: PeerCallDeps;
  /** 呼び出し元の会話へ任意の文を入力として送る口（peer/outbox.ts の enqueueText）。MCP の起動の承認待ちの結果に使う。渡さなければ文は送らない。 */
  callerText?: import('../mcp/tools.ts').ToolDeps['callerText'];
  /** 別の PC を指定した起動の承認待ちに答える口と期限切れの後始末（boot/peer.ts）。渡さなければ、その行への答えを断る。 */
  peerApproval?: import('../mcp/tools.ts').ToolDeps['peerApproval'];
  /** 別の PC の答えを取りに行く（PeerOutbox.sync）。ログインの頼み（POST /api/peer/account-login）が、待つ間に数秒ごとに回す。渡さなければ回さない。 */
  peerSync?: () => Promise<void>;
  /**
   * 「今すぐ試す」を、その会話が最後に動いた PC で起動する口（peer/screenWake.ts）。渡さなければ、いつも押した PC で起動する。
   * ownerOf は最後の run の PC がこの PC でなければその名前、wake は頼んで答えを待ち、起きたら woken-remote、到達しなければ fallback（この PC で起動する）。
   */
  wakeOwner?: { ownerOf(sessionId: string): { name: string } | null; wake(sessionId: string): Promise<'woken-remote' | 'fallback'> };
  /** UI の dist。null なら UI を配らない（試験と、dist を持たない組み立て）。 */
  uiDist: string | null;
};
