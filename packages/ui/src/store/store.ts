import type { RemoteTabDto, SessionLockDto } from '@agent-hangar/shared';
import type { AwayDto, HeldAskDto, RamSnapshot } from '@agent-hangar/shared';
import type { EventBindingDto, HeldEventDto, LimitResumeBatchDto, PrClaimDto, ScheduleDto, ScheduleMonth } from '@agent-hangar/shared';
import type { DeleteApprovalDto, LaunchApprovalDto, PeerChatDevice, PeerChatQueued, PeerDeviceDto } from '@agent-hangar/shared';
import { isBranchTitle, liveFilterOf, liveWithLimit, quietLive, remoteAsideOf, remoteLiveOf, sessionLiveFilter, shownLive, shownReason, type LiveFilter, type PermissionAskDto, type StopReason } from '@agent-hangar/shared';
import { asideOf } from '../lib/aside.ts';
import { sameValue } from '../lib/same.ts';
import { initialCloudMember, reduceCloudMember, type CloudMemberState } from './cloudMember.ts';
import { initialUpdate, type UpdateState } from './update.ts';
import { askUpdated, asksOf, type LocalAsk } from './localAsk.ts';
import { applyUpdate as applyPeerChatUpdate, type PeerChatSlice } from './peerChat.ts';
import { confirmPeerAnswer, reconcilePeerAnswer, type PeerAnswerHold } from './peerAnswer.ts';
import { emptyOrchestrator, type OrchestratorSlice } from './orchestrator.ts';
import type { FolderInspectState } from './folderInspect.ts';
import type { HeadlessPageDto, LaunchPrepDto, GitDiffDto, GitDto, ProjectGitDto, SessionChangesDto, SessionEditsDto } from '@agent-hangar/shared';
import type { PeerLoginOutcomeDto, CodexStatusDto, SharePreviewAgent, SharePreviewDto, EditorMissingDto, EditorsDto, EditorTestDto, SetupGuideDto, UiAction, SessionFilesDto, AccountDirPreviewDto, AccountDto, AccountsDto, ArtifactDto, CodexOptionsDto, BootstrapDto, CloudUsageDto, CompatDto, ConfigBackupsDto, ConfigConflictDto, ConfigInboxDto, ConfigOutgoingDto, ConfigSyncDto, ConfigUnsentDto, RetentionDto, RetentionPreviewDto, DeviceDto, EventsPageDto, FolderCandidatesDto, IndexProgressDto, InstructionsDto, InterruptedDto, LaunchResultDto, LiveDigestDto, LiveAsideDto, LiveSessionDto, LiveStatus, OpencodeLoginDto, OpencodeLoginStatusDto, OpencodeOptionsDto, OpencodeProvidersDto, OpencodeStatusDto, ProjectDto, RunDto, SearchParamsDto, SearchResultDto, ServerEvent, ReadinessDto, SessionDto, SettingsDto, ShellHookDto, StatuslineStatusDto, SummarizerTestDto, SyncStatusBody, TabDto, TodoDto, TranscriptEvent, UsageAggregateDto, WorkspaceChildrenDto, WorkspaceDirDto } from '@agent-hangar/shared';

/**
 * 本文の読み込んだ分。
 * nextSeq は、持っている分より新しい行がまだあるときの、次に前向きに読む seq（最新の側まで持っていれば null）。
 * 検索の結果から真ん中のページだけを読んで開いたときに、後ろを読み足すのに使う。
 * olderDone は、過去へ遡って空のページが返った（もう古い行が無い）ことを表す。
 */
/**
 * loading は読んでいる最中の全部（追記も含む）。
 * loadingOlder は、利用者が「古いターンを読み込む」を押した読み込みだけ。追記の読み込みでは立てない（目次のボタンと数を動かさないため）。
 */
export type EventsSlice = { items: TranscriptEvent[]; total: number; nextSeq: number | null; loading: boolean; loadingOlder?: boolean; olderDone?: boolean };
/**
 * available は通知を出せる環境か（ブラウザで拒まれた後は false）、on は利用者が受け取ると決めて許可も得ているか。
 * blocked はデスクトップのシステム設定で切られていること。
 * 受け取るにしても OS が捨てるので on にせず、設定に許可の仕方を出す。
 * ask は、受け取ると選んでいる（選んでいなければ環境の既定）のに、OS にまだ尋ねていないこと（許可の状態が undetermined）。
 * 立っている間だけ、始める前の確認に任意の行「通知」と［許可する］を出す（presenters/readiness.ts、2026-10-13 の決定、9c）。
 * 立っていないときは持たない（false を書かない）。
 */
export type NotifyState = { available: boolean; on: boolean; blocked: boolean; ask?: true };
/**
 * 設定の同期（作り直した実装）の中身。節とダイアログを開いたときに取りに行く値で、未取得は null である。
 * 件数と状態は configSync（bootstrap と config.update）が正で、ここは件数が 0 でないときに、その中身を見せるために持つ。
 */
export type ConfigDetail = { outgoing: ConfigOutgoingDto | null; inbox: ConfigInboxDto | null; conflicts: ConfigConflictDto[] | null; unsent: ConfigUnsentDto | null; backups: ConfigBackupsDto | null };
export type ConfigDetailPart = keyof ConfigDetail;
export const EMPTY_CONFIG_DETAIL: ConfigDetail = { outgoing: null, inbox: null, conflicts: null, unsent: null, backups: null };

/**
 * opencode の選択肢の読み込み。dir は頼んだ場所（null はホーム）。
 * data は最後に読めた答えで、同じ場所を読み直す間と失敗したときも残す（ダイアログのチップが空に戻らないように）。
 */
/** Codex のモデルと推論の段階（GET /api/codex/options）。場所に依らないので dir は持たない。 */
export type CodexOptionsState = { status: 'loading' | 'ready' | 'failed'; data: CodexOptionsDto | null };
export type OpencodeOptionsState = { dir: string | null; status: 'loading' | 'ready' | 'failed'; data: OpencodeOptionsDto | null };

/** 設定のプロバイダーの面の操作。key は API キーの接続と変更、model はモデル ID の追加、custom は OpenAI 互換のサーバー、login はログイン。 */
export type OpencodeProviderOp = 'load' | 'key' | 'disconnect' | 'model' | 'custom' | 'login';
/** OpenAI 互換のサーバーの欄の、行の ID の代わり。 */
export const CUSTOM_PROVIDER_ROW = ':custom';
/**
 * 設定の「連携 › opencode › プロバイダー」（GET /api/opencode/providers ほか）。API キーはここに持たない。
 * busy は送っている操作（行の ID と操作）、error は最後の失敗（その行の欄のそばに出す）、added は直前に接続した行（入るときに目立たせる）。
 * login は始めたログイン（開く URL と案内、進み）。
 */
export type OpencodeProvidersState = {
  status: 'loading' | 'ready' | 'failed';
  data: OpencodeProvidersDto | null;
  busy: { id: string; op: OpencodeProviderOp } | null;
  error: { id: string; op: OpencodeProviderOp; message: string } | null;
  added: string | null;
  login: { id: string; attempt: OpencodeLoginDto; status: OpencodeLoginStatusDto['status']; message: string | null } | null;
};

/** 別の PC のログインの頼みと、その答え。 */
export type PeerLoginResult = { deviceId: string; account: string; op: 'start' | 'code' | 'cancel'; n: number; outcome: PeerLoginOutcomeDto };

export type Store = {
  bootstrapped: boolean; version: string; device: { id: string; name: string } | null; settings: SettingsDto | null;
  /** サーバのホーム（bootstrap の home）。ホームの下のディレクトリを ~ に縮めるのに使う。bootstrap の前は null で、縮めない。 */
  home: string | null;
  projects: Record<string, ProjectDto>; sessions: Record<string, SessionDto>; live: LiveSessionDto[];
  runs: Record<string, RunDto>; tabs: Record<string, TabDto>;
  events: Record<string, EventsSlice>; subagents: Record<string, string[]>;
  /** 実行中のセッションの右ペインに出すライブの要約。実行中に開いたセッションの分が溜まる（今開いているものだけではない）。 */
  liveDigests: Record<string, LiveDigestDto>;
  /** 終わったセッションの冒頭の 1 枚に出す、変更したファイルの一覧（`GET /api/sessions/:id/files`）。画面を開いたときと run が終わったときに取る。 */
  sessionFiles: Record<string, SessionFilesDto['files']>;
  search: { params: SearchParamsDto | null; result: SearchResultDto | null; loading: boolean };
  index: IndexProgressDto;
  todos: Record<string, TodoDto>; artifacts: Record<string, ArtifactDto>;
  /** プロジェクトの指示とメモリ（`GET /api/projects/:id/instructions`）。プロジェクトの画面を開いたときと、ファイルを表示したときに取り直す。 */
  instructions: Record<string, InstructionsDto>;
  /** 手で足した URL が断られたときの理由と、入れた URL。次の追加を始めるか、成功したら消える。bootstrap は運ばない。 */
  artifactAddError: { projectId: string; url: string; message: string } | null;
  summaryPending: Record<string, true>;
  /** MCP の削除の依頼のうち、利用者の答えを待っているもの。 */
  deleteApprovals: DeleteApprovalDto[];
  /** MCP の起動が準備の問いで止まり、答えを待っているもの（#882）。 */
  launchApprovals: LaunchApprovalDto[];
  /** 別の PC への起動の承認待ち（peer/approvals.ts）。答えた直後の結果も、短い間だけ載る。 */
  /**
   * ほかの PC から来て、この PC の入力欄へまだ渡していない文（会話の id ごと、古い順）。空の会話は持たない。
   * サーバのメモリだけにある値。bootstrap が最初の状態を運び（つなぎ直しも同じ）、あとは peerChat.queue が全体を置き換える。
   */
  peerQueued: Record<string, PeerChatQueued[]>;
  /** ほかの PC から来た文を渡した直後の知らせ（会話の id ごとの最後の 1 件）。at は渡した時刻で、通知カードを出し直す鍵に使う。 */
  peerDelivered: Record<string, { from: PeerChatDevice; at: number }>;
  /** 開いている SSH のシェルタブ（この PCだけ。id から）。bootstrap と remoteTab.upsert・remoteTab.closed で入る。 */
  remoteTabs: Record<string, RemoteTabDto>;
  /** 別の PC ごとの上書きの Host 名（device id から）。bootstrap と remoteHost.changed で入る。 */
  remoteHosts: Record<string, string>;
  /** ほかの PC の会話を見ている画面の状態（セッションごと。store/peerChat.ts）。 */
  peerChat: Record<string, PeerChatSlice>;
  /** ほかの PC の会話の確認にこの PC から答えて、接続先の返事を待たずに待ちを外している会話（store/peerAnswer.ts）。 */
  peerAnswered: Record<string, PeerAnswerHold>;
  /** フォルダの信頼の確認へ答えを送っている会話（確認の二度押しを止める。断られたら外す）。 */
  /** この PC の会話の、いま出ている確認（store/localAsk.ts）。bootstrap の peerAsks と session.ask で入る。 */
  localAsks: Record<string, LocalAsk>;
  /** 統括のパネルが読む状態（store/orchestrator.ts）。 */
  orchestrator: OrchestratorSlice;
  /** 机の音声の今の状態（GET /api/voice と事象 voice.state）。まだ読めていないか、読めなかったときは null（画面は今のマイクのまま）。 */
  voice: import('@agent-hangar/shared').VoiceStateDto | null;
  /** 設定の「統括の声」が出す声の一覧（GET /api/voice/voices）。まだ読めていないか、読めなかった（補助が無い）ときは null。 */
  voiceCatalog: import('@agent-hangar/shared').VoiceCatalog | null;
  schedules: ScheduleDto[];
  /** 終わった予定の月ごとの件数。中身は scheduleEnded に、月を開いたときに読む。 */
  scheduleMonths: ScheduleMonth[];
  /** 読んだ月（YYYY-MM）の終わった予定。 */
  scheduleEnded: Record<string, ScheduleDto[]>;
  /**
   * 予定の画面のイベント。
   * bootstrap は運ばない（画面を開くときに読む）。
   */
  eventTrigger: EventTriggerState;
  /**
   * 閉じている間に溜まって、利用者の選びを待つイベント（#563）。
   * bootstrap は運ばない。
   * 起動のあとと、サーバの events.held を受けたときに読む。
   */
  heldEvents: HeldEventDto[];
  /** 使用制限のリセットの後に、hangar が自動で続きを送った会話の束（閉じていないもの、古い順）。bootstrap と limitResume.update で入る。 */
  limitResumes: LimitResumeBatchDto[];
  /** 任せる（離席）の状態。GET /api/away と away.changed で入る。まだ読めていなければ null（ボタンを出さない）。 */
  away: AwayDto | null;
  /** 推奨の案で仮に進んだ質問（全 PC の分）。GET /api/held と held.changed（全件）で入る。 */
  heldAsks: HeldAskDto[];
  /** 事後要約に失敗したセッションと、その理由。次に作り始めるか、作れたら消える。bootstrap は運ばないので、取り直しても残す。 */
  summaryFailed: Record<string, string>;
  // 設定画面に入ったときだけ読む値。
  // 未取得は null で、View は「読み込んでいます」を出す。
  usageAggregate: UsageAggregateDto | null; /** RAM の使用量（設定の RAM の節）。まだ取れていなければ null。 */ ram: RamSnapshot | null; statusline: StatuslineStatusDto | null; shellHook: ShellHookDto | null; summarizerTest: SummarizerTestDto | null;
  // クラウド同期（フェーズ 4）。同期を設定していない間は sync が off のまま到着する。
  // 設定の「使用量と費用」。未取得は null である。
  cloudUsage: CloudUsageDto | null;
  sync: SyncStatusBody | null; devices: DeviceDto[];
  // 設定の同期（作り直した実装）の状態。クラウドに参加していない端末は到着しないので null である。
  configSync: ConfigSyncDto | null; configDetail: ConfigDetail;
  // Claude Code の会話の保持期間。下見は確認を開いたときだけ取りに行く値なので、未取得は null である。
  retention: RetentionDto | null; retentionPreview: RetentionPreviewDto | null;
  // 準備の確かめ。設定画面とホームのバナーで取りに行く値なので、未取得は null である。
  readiness: ReadinessDto | null;
  // セットアップのすゝめのコピー（GET /api/setup-guide）。起動のたびに取る。未取得と、取れなかったときは null で、設定のカードとホームの行を出さない。
  setupGuide: SetupGuideDto | null;
  // Claude Code との互換のずれの中身（GET /api/compat）。準備の確かめでずれが 1 件以上あるときだけ取りに行く。
  // 未取得と、ずれが無いときは null である。
  compat: CompatDto | null;
  // opencode の検出（GET /api/opencode/status、ベータ）。設定の画面に入ったときに取る。未取得と、取れなかったときは null である。
  opencodeStatus: OpencodeStatusDto | null;
  // Codex の検出（GET /api/codex/status、ベータ）。有効にしている間と設定の画面に入ったときに取る。未取得と、取れなかったときは null である。
  codexStatus: CodexStatusDto | null;
  /** 新しいセッションで opencode を選んだときのモードとモデル（GET /api/opencode/options）。最後に頼んだ 1 件だけを持つ。頼む前は null。 */
  opencodeOptions: OpencodeOptionsState | null;
  /** 新しいセッションで Codex を選んだときのモデルと推論の段階（GET /api/codex/options）。頼む前は null。 */
  codexOptions: CodexOptionsState | null;
  /** 新しいセッションのダイアログの PC の選択（GET /api/peers）。ほかの PC の様子で、つないだ時点とダイアログを開いたときに読む。読む前は null。 */
  peers: PeerDeviceDto[] | null;
  /**
   * 起動前の準備の進み（launch.prep、docs/design.md「起動前の準備」）。鍵（起動の要求に添えた prepKey）ごとに全体を持つ。
   * 古いものから LAUNCH_PREPS_KEPT 件まで残し、走っているものは捨てない。段の無い準備は何も到着しない。
   */
  launchPreps: Record<string, LaunchPrepDto>;
  /** 設定のプロバイダー（ベータ）。設定の opencode の面を開くまでは null。 */
  opencodeProviders: OpencodeProvidersState | null;
  // デスクトップアプリの中で動いているか。Rust 側があれば、ログを開くと再起動を Rust 側に頼める。
  desktop: boolean;
  /** Rust 側が履歴からの戻し（restoreConfigHistory）を持つか。古い Rust 側は持たず、画面は戻す入口を出さない。 */
  canRestoreHistory: boolean;
  // Claude Code のアカウント（この PC の中だけにある）。未取得、またはサーバが知らせない間は null である。
  accounts: AccountsDto | null;
  /** 通知の受け取り。Runtime だけが知っている事実（環境、OS の許可、利用者の選んだ値）を、Runtime が入れる。 */
  notify: NotifyState;
  /** ワークスペース直下の未登録のフォルダ。新しいセッションか作成のダイアログを開くたびに取り直す。未取得は null。 */
  workspaceDirs: WorkspaceDirDto[] | null;
  /**
   * Claude Code と会話したフォルダの候補（初日のプロジェクト）。候補のダイアログを開くたびに取り直す。
   * 開く前は null、取っている間は loading、取れなければ failed である。
   */
  folderCandidates: { status: 'loading' } | { status: 'ready'; data: FolderCandidatesDto } | { status: 'failed' } | null;
  /**
   * まとめて登録の「フォルダの中から」の、親フォルダの直下（0.6.1）。ダイアログを開くたびに捨て、親を頼むたびに取り直す。
   * parent は頼んだときの打たれたままのパスで、後から頼んだ親の答えだけを採る（前の答えが遅れて到着しても入れ替えない）。
   */
  workspaceChildren: { status: 'loading'; parent: string } | { status: 'ready'; parent: string; data: WorkspaceChildrenDto } | { status: 'failed'; parent: string; message: string } | null;
  /** Finder で選んだフォルダ。Rust 側が返した値である。n は選んだ回数で、同じパスをもう一度選んでも気付けるようにする。 */
  pickedFolder: { path: string; n: number } | null;
  /** 選んだ 1 つのフォルダの事前の問い合わせ（0.6.1）。最後に頼んだ 1 件だけを持つ。頼む前は null（store/folderInspect.ts）。 */
  folderInspect: FolderInspectState | null;
  /** アカウントを足す前の確かめの、最後に到着した答え（runtime/actionTable.ts の account.add.preview）。 */
  accountPreview: AccountDirPreviewDto | null;
  /** 別の PC のアカウントのログインの頼みの、最後に届いた答え（account.peerLogin）。n は答えの回数で、同じ断りが続いても気付けるようにする。 */
  peerLogin: PeerLoginResult | null;
  /** 設定の「Claude Code の指示 / MCP を渡す」の下に出す、入にしたら何を渡すかの一覧（GET /api/share/preview）。取れていないエージェントは無い。 */
  sharePreview: Partial<Record<SharePreviewAgent, SharePreviewDto>>;
  /** アプリの自動更新（store/update.ts）。Rust 側が updater を持つかと、確認と取得の段階を、Runtime が入れる（runtime/updater.ts）。 */
  update: UpdateState;
  /** クラウド同期への参加と、PC の一覧と解除と、この PC の参加の解除（store/cloudMember.ts）。Runtime が入れる（runtime/cloudMember.ts）。 */
  cloudMember: CloudMemberState;
  /** 中断の群（ホームのバナーの「前回実行中」）。bootstrap と interrupted.update で入る。無ければ null。 */
  interrupted: InterruptedDto | null;
  /**
   * git の表示（0.5.0）。git は一覧と (i) のラベルの値で、取得の答えとサーバの git.upsert を重ねる（セッションごと、作業ツリーの根ごと）。
   * gitChanges は「変更したファイル」の差分の一覧、gitDiffs と gitEdits は差分のダイアログで選んだファイルの中身（鍵は gitFileKey）。
   * 読めなかった差分と編集は error を持つ。projectGit はプロジェクト画面の「ブランチと worktree」。どれも端末ローカルで、同期しない。
   */
  git: GitDto;
  gitChanges: Record<string, SessionChangesDto>;
  gitDiffs: Record<string, GitDiffDto | { error: string }>;
  gitEdits: Record<string, SessionEditsDto | { error: string }>;
  projectGit: Record<string, ProjectGitDto>;
  /**
   * プロジェクトごとの非対話の会話（claude -p など）。total は全件、ids は読み込んだ分（新しい順）。DTO は sessions に入れる。
   * 一覧の末尾の折りたたんだまとまりが開いたときにページで読み足す。端末ローカルで、同期しない。
   */
  headless: Record<string, { total: number; ids: string[] }>;
  /** 設定のエディタの欄の候補（GET /api/editors）。設定の一般の節を開いたときと「再確認」で取り直す。未取得は null。 */
  editors: EditorsDto | null;
  /** エディタの「テスト」の答え。押してから答えが到着するまでは running。 */
  editorTest: EditorTestDto | 'running' | null;
  /**
   * エディタが見つからなくて断られた開く操作（409）。「<名前> が見つかりません」の面を出す。
   * retry は同じ操作で、once を添えて「今回は <名前> で開く」に使う。n は同じ断りをもう一度受けたことに気付くための回数。閉じたら null。
   */
  editorMissing: (EditorMissingDto & { retry: EditorOpenAction; n: number }) | null;
};

/** エディタで開く操作。見つからないときの面から、once を添えて同じものを送り直す。 */
export type EditorOpenAction = Extract<UiAction, { type: 'project.openEditor' | 'session.openEditor' | 'session.openFile' | 'artifact.openEditor' | 'instructions.openEditor' | 'setupGuide.openEditor' }>;

export const eventsKey = (sessionId: string, agentId: string | null): string => `${sessionId}:${agentId ?? ''}`;

/**
 * 予定の画面のイベント（#563）。
 * サーバに押し出す道が無いので、画面を開いたときと一定の間隔で読み直す。
 * ready は一度でも読めたこと。
 * form は作成の送信の状態で、done は作れた回数（フォームが閉じる合図）。
 * error は承認と削除と PR の印の失敗の一文で、次の操作で消える。
 */
/** hook_failed は、webhook を付けられなかったが理由の文が無いとき。 */
export type EventNotice = { kind: 'no_admin' } | { kind: 'hook_failed' } | { kind: 'text'; text: string };
export type EventTriggerState = {
  ready: boolean; bindings: EventBindingDto[]; claims: PrClaimDto[];
  /**
   * 一覧が変わった読み直しと、操作が済むたびに増える番号。
   * repo のラベルが状態を取り直す合図に使う。
   */
  rev: number;
  form: { busy: boolean; error: EventNotice | null; done: number };
  error: EventNotice | null;
};
export const EMPTY_EVENT_TRIGGER: EventTriggerState = { ready: false, bindings: [], claims: [], rev: 0, form: { busy: false, error: null, done: 0 }, error: null };

export function initialStore(): Store {
  return {
    bootstrapped: false, version: '', device: null, settings: null, home: null, projects: {}, sessions: {}, live: [], runs: {}, tabs: {}, events: {}, subagents: {}, liveDigests: {}, sessionFiles: {},
    search: { params: null, result: null, loading: false }, index: { phase: 'idle', done: 0, total: 0 },
    todos: {}, instructions: {}, artifacts: {}, artifactAddError: null, summaryPending: {}, summaryFailed: {},
    usageAggregate: null, ram: null, statusline: null, shellHook: null, summarizerTest: null,
    cloudUsage: null, scheduleMonths: [], scheduleEnded: {}, sync: null, deleteApprovals: [], launchApprovals: [], peerQueued: {}, peerDelivered: {}, remoteTabs: {}, remoteHosts: {}, peerChat: {}, peerAnswered: {}, localAsks: {}, orchestrator: emptyOrchestrator(), voice: null, voiceCatalog: null, schedules: [], eventTrigger: EMPTY_EVENT_TRIGGER, heldEvents: [], limitResumes: [], away: null, heldAsks: [], devices: [], configSync: null, configDetail: EMPTY_CONFIG_DETAIL,
    retention: null, retentionPreview: null,
    readiness: null, setupGuide: null, compat: null, opencodeStatus: null, codexStatus: null, opencodeOptions: null, codexOptions: null, peers: null, launchPreps: {}, opencodeProviders: null, desktop: false, canRestoreHistory: false, accounts: null, notify: { available: false, on: false, blocked: false }, workspaceDirs: null, folderCandidates: null, workspaceChildren: null, pickedFolder: null, folderInspect: null, accountPreview: null, peerLogin: null, sharePreview: {},
    update: initialUpdate(),
    cloudMember: initialCloudMember(),
    interrupted: null,
    editors: null, editorTest: null, editorMissing: null,
    git: { sessions: {}, trees: {} }, gitChanges: {}, gitDiffs: {}, gitEdits: {}, projectGit: {}, headless: {},
  };
}

const byId = <T extends { id: string }>(items: T[]): Record<string, T> => Object.fromEntries(items.map((i) => [i.id, i]));

/** bootstrap を入れる。
 * runs と tabs だけは差し替えずに混ぜる。
 * サーバが返すのは生きた run と開いたシェルタブが残る run だけなので、
 * 差し替えると、終了した run のスクロールバックを見ている最中に画面が変わってしまう。
 */
export function applyBootstrap(store: Store, b: BootstrapDto): Store {
  return { ...store, bootstrapped: true, scheduleMonths: b.endedMonths ?? [], scheduleEnded: {}, peerAnswered: {}, localAsks: asksOf(b.peerAsks), peerQueued: b.peerQueued ?? {}, remoteTabs: byId(b.remoteTabs ?? []), remoteHosts: b.remoteHosts ?? {}, deleteApprovals: b.deleteApprovals, launchApprovals: b.launchApprovals ?? [], schedules: b.schedules ?? [], version: b.version, device: b.device, settings: b.settings, projects: byId(b.projects), sessions: byId(b.sessions), live: b.live, runs: { ...store.runs, ...byId(b.runs) }, tabs: { ...store.tabs, ...byId(b.tabs) }, index: b.index, todos: byId(b.todos), artifacts: byId(b.artifacts), summaryPending: Object.fromEntries(b.summaryPending.map((id) => [id, true as const])), sync: b.sync, devices: b.devices, retention: b.retention, cloudUsage: b.cloudUsage, accounts: b.accounts, configSync: b.configSync ?? null, home: b.home, interrupted: b.interrupted, limitResumes: b.limitResumes ?? [] };
}

/** 鍵を 1 つ外す。無ければ同じ物を返す。 */
function without<T>(map: Record<string, T>, key: string): Record<string, T> {
  if (!(key in map)) return map;
  const { [key]: _drop, ...rest } = map;
  return rest;
}

/**
 * 消えたプロジェクトを外す（一覧から削除されたと、読み直しの 404 で分かったとき）。
 * サーバはプロジェクトの論理削除を知らせない（配る層は行が無いと何も配らない）ので、画面の側で外す。
 * 外すのはプロジェクトとブランチと worktree のコピーだけで、セッションの紐づけは後から到着する session.upsert が直す。
 */
export function withoutProject(store: Store, id: string): Store {
  if (!(id in store.projects) && !(id in store.projectGit)) return store;
  return { ...store, projects: without(store.projects, id), projectGit: without(store.projectGit, id) };
}

const sameAside =(a: LiveAsideDto | null, b: LiveAsideDto | null): boolean => a === b || (a !== null && b !== null && a.shell === b.shell && a.agents === b.agents);

const samePermission = (a: PermissionAskDto | null, b: PermissionAskDto | null): boolean =>
  a === b || (a !== null && b !== null && a.tool === b.tool && a.input === b.input && a.description === b.description);

function relive(sessions: Record<string, SessionDto>, live: LiveSessionDto[]): Record<string, SessionDto> {
  const map = new Map(live.map((l) => [l.sessionId, l]));
  const out: Record<string, SessionDto> = {};
  for (const [id, s] of Object.entries(sessions)) {
    const l = map.get(s.providerSessionId);
    const status = l?.status ?? null;
    const name = l?.nameSource === 'user' && l.name && !isBranchTitle(l.name) ? l.name : s.name;
    const aside = l?.aside ?? null;
    const noTurn = l?.noTurn === true;
    // 何を待っているかと許可の中身も、登録の反映なので引き直す。使用制限は実行中のときだけ意味を持つので、終わったら外す。
    const waitingFor = l?.waitingFor ?? null;
    const permission = l?.permission ?? null;
    const limit = status === null ? null : s.limit ?? null;
    const same = status === s.live && name === s.name && sameAside(aside, s.liveAside) && noTurn === (s.liveNoTurn ?? false) && waitingFor === (s.waitingFor ?? null) && samePermission(permission, s.permission ?? null) && limit === (s.limit ?? null);
    out[id] = same ? s : { ...s, live: status, name, liveAside: aside, liveNoTurn: noTurn, waitingFor, permission, limit };
  }
  return out;
}

/**
 * サーバの知らせを Store に当てる。
 * 行や状態をまるごと運ぶ知らせは、中身が今の Store と同じなら同じ Store を返す（2026-10-14、0.6.1）。
 * サーバは変化が無くても配り直すことがある（登録が変わると全プロジェクトを配り直す、など）。そのたびに作り直すと、待機中も画面全体が描き直される。
 */
export function applyServerEvent(store: Store, ev: ServerEvent): Store {
  switch (ev.type) {
    case 'ready': return { ...store, version: ev.version };
    case 'project.upsert': return sameValue(store.projects[ev.project.id], ev.project) ? store : { ...store, projects: { ...store.projects, [ev.project.id]: ev.project } };
    case 'session.upsert': {
      if (store.peerAnswered[ev.session.id]) {
        // この PC から答えた確認の見え方を持っている会話。接続先の状態が動くまでは見え方を保つ（store/peerAnswer.ts）。
        const r = reconcilePeerAnswer(store, ev.session);
        return { ...store, peerAnswered: r.peerAnswered, sessions: { ...store.sessions, [ev.session.id]: r.session } };
      }
      return sameValue(store.sessions[ev.session.id], ev.session) ? store : { ...store, sessions: { ...store.sessions, [ev.session.id]: ev.session } };
    }
    case 'session.removed': {
      // 保留と確認は、会話が Store に無くても持っていることがあるので、先に片付ける。
      const peer = ev.id in store.peerQueued || ev.id in store.peerDelivered
        ? { peerQueued: without(store.peerQueued, ev.id), peerDelivered: without(store.peerDelivered, ev.id) }
        : null;
      if (!(ev.id in store.sessions)) return peer ? { ...store, ...peer } : store;
      const { [ev.id]: _gone, ...sessions } = store.sessions;
      return { ...store, sessions, ...peer };
    }
    case 'live.update': return sameValue(store.live, ev.live) ? store : { ...store, live: ev.live, sessions: relive(store.sessions, ev.live) };
    case 'index.progress': return sameValue(store.index, ev.progress) ? store : { ...store, index: ev.progress };
    case 'run.started': return applyLaunch(store, { run: ev.run, sessionId: ev.run.sessionId, tabs: ev.tabs });
    case 'run.upsert': case 'run.ended': return sameValue(store.runs[ev.run.id], ev.run) ? store : { ...store, runs: { ...store.runs, [ev.run.id]: ev.run } };
    case 'remoteTab.upsert': return sameValue(store.remoteTabs[ev.tab.id], ev.tab) ? store : { ...store, remoteTabs: { ...store.remoteTabs, [ev.tab.id]: ev.tab } };
    case 'remoteTab.closed': {
      if (!(ev.id in store.remoteTabs)) return store;
      const { [ev.id]: _gone, ...remoteTabs } = store.remoteTabs;
      return { ...store, remoteTabs };
    }
    case 'remoteHost.changed': {
      if (ev.host === null) {
        if (!(ev.deviceId in store.remoteHosts)) return store;
        const { [ev.deviceId]: _gone, ...remoteHosts } = store.remoteHosts;
        return { ...store, remoteHosts };
      }
      return store.remoteHosts[ev.deviceId] === ev.host ? store : { ...store, remoteHosts: { ...store.remoteHosts, [ev.deviceId]: ev.host } };
    }
    case 'tab.upsert': return sameValue(store.tabs[ev.tab.id], ev.tab) ? store : { ...store, tabs: { ...store.tabs, [ev.tab.id]: ev.tab } };
    case 'transcript.appended': {
      const out = { ...store.events };
      let touched = false;
      for (const [k, v] of Object.entries(store.events)) if (k.startsWith(ev.sessionId + ':')) { out[k] = { ...v, total: v.total + ev.count }; touched = true; }
      return touched ? { ...store, events: out } : store;
    }
    case 'todos.update': {
      // そのプロジェクトの TODO を一覧で置き換える。
      // 消えた項目は落ちる。
      const todos: Record<string, TodoDto> = {};
      for (const [id, t] of Object.entries(store.todos)) if (t.projectId !== ev.projectId) todos[id] = t;
      for (const t of ev.todos) todos[t.id] = t;
      return { ...store, todos };
    }
    case 'artifact.upsert': return sameValue(store.artifacts[ev.artifact.id], ev.artifact) ? store : { ...store, artifacts: { ...store.artifacts, [ev.artifact.id]: ev.artifact } };
    case 'away.changed': return sameValue(store.away, ev.away) ? store : { ...store, away: ev.away };
    case 'held.changed': return sameValue(store.heldAsks, ev.held) ? store : { ...store, heldAsks: ev.held };
    case 'sync.status': return sameValue(store.sync, ev.status) ? store : { ...store, sync: ev.status };
    case 'config.update': return sameValue(store.configSync, ev.configSync) ? store : { ...store, configSync: ev.configSync };
    case 'accounts.update': return sameValue(store.accounts, ev.accounts) ? store : { ...store, accounts: ev.accounts };
    case 'sync.usage': return sameValue(store.cloudUsage, ev.usage) ? store : { ...store, cloudUsage: ev.usage };
    // 発行した参加コードの承認の状態（設定の「PC を追加」と右下の通知）。
    // join.request は OS の通知と同じ中身で、状態は join.update が運ぶので、ここでは読まない。
    case 'join.update': {
      const cloudMember = reduceCloudMember(store.cloudMember, { type: 'add.state', state: ev.join });
      return cloudMember === store.cloudMember ? store : { ...store, cloudMember };
    }
    case 'schedules.update': return sameValue([store.schedules, store.scheduleMonths], [ev.schedules, ev.endedMonths]) ? store : { ...store, schedules: ev.schedules, scheduleMonths: ev.endedMonths };
    // ほかの PC から来た文の保留。全体を運ぶ知らせなので、空なら会話の分を外す。
    case 'peerChat.queue': {
      if (ev.queued.length === 0) return ev.sessionId in store.peerQueued ? { ...store, peerQueued: without(store.peerQueued, ev.sessionId) } : store;
      return sameValue(store.peerQueued[ev.sessionId], ev.queued) ? store : { ...store, peerQueued: { ...store.peerQueued, [ev.sessionId]: ev.queued } };
    }
    case 'session.ask': return askUpdated(store, ev.sessionId, ev.ask);
    case 'peerChat.delivered': return { ...store, peerDelivered: { ...store.peerDelivered, [ev.sessionId]: { from: ev.from, at: ev.at } } };
    case 'peerChat.update': {
      // 見ていない会話の更新は捨てる（画面を閉じたあとに到着した分）。
      const cur = store.peerChat[ev.sessionId];
      return cur ? confirmPeerAnswer({ ...store, peerChat: { ...store.peerChat, [ev.sessionId]: applyPeerChatUpdate(cur, ev) } }, ev.sessionId) : store;
    }
    case 'voice.state': return sameValue(store.voice, ev.state) ? store : { ...store, voice: ev.state };
    case 'launchApprovals.update': return sameValue(store.launchApprovals, ev.approvals) ? store : { ...store, launchApprovals: ev.approvals };
    case 'deleteApprovals.update': return sameValue(store.deleteApprovals, ev.approvals) ? store : { ...store, deleteApprovals: ev.approvals };
    case 'devices.update': return sameValue(store.devices, ev.devices) ? store : { ...store, devices: ev.devices };
    case 'retention.changed': return sameValue(store.retention, ev.retention) ? store : { ...store, retention: ev.retention };
    case 'limitResume.update': return sameValue(store.limitResumes, ev.batches) ? store : { ...store, limitResumes: ev.batches };
    case 'interrupted.update': return sameValue(store.interrupted, ev.interrupted) ? store : { ...store, interrupted: ev.interrupted };
    case 'git.upsert': return applyGit(store, ev.git);
    // 導入の状態は準備の確かめの一部なので、そこへ重ねる。
    case 'translate.setup': return store.readiness ? { ...store, readiness: { ...store.readiness, translate: { installed: ev.setup.state === 'ready', setup: ev.setup } } } : store;
    case 'settings.changed': {
      if (sameValue(store.settings, ev.settings)) return store;
      // 統括が新しい会話に切り替わったら、前の会話の本文を捨てる（読み直しは Runtime が頼む）。監視の状態は残す。
      const switched = (store.settings?.orchestrator?.sessionId ?? null) !== (ev.settings.orchestrator?.sessionId ?? null);
      return { ...store, settings: ev.settings, ...(switched ? { orchestrator: { ...store.orchestrator, events: [], loaded: false } } : {}) };
    }
    // 起動を待っていた印（waking）は、眠りから外れたら下ろす。
    case 'orchestrator.state': return { ...store, orchestrator: { ...store.orchestrator, keeper: ev.state, ...(ev.state.status !== 'asleep' ? { waking: false } : {}) } };
    case 'summary.pending': return { ...store, summaryPending: { ...store.summaryPending, [ev.sessionId]: true }, summaryFailed: without(store.summaryFailed, ev.sessionId) };
    // 本文の差し替えは session.upsert が行う。ここは待ちの印を消し、失敗の理由を入れ替えるだけである。
    case 'summary.updated': {
      if (!store.summaryPending[ev.sessionId] && store.summaryFailed[ev.sessionId] === undefined) return store;
      return { ...store, summaryPending: without(store.summaryPending, ev.sessionId), summaryFailed: without(store.summaryFailed, ev.sessionId) };
    }
    case 'summary.failed': return { ...store, summaryPending: without(store.summaryPending, ev.sessionId), summaryFailed: { ...store.summaryFailed, [ev.sessionId]: ev.message } };
    // 範囲の外の版で serve を起動した（C7）。検出の答えとして入れ、設定の版の行と右下の通知カードが同じ答えを読む。
    case 'opencode.version': {
      const status = { found: true, version: ev.version, verified: false };
      return sameValue(store.opencodeStatus, status) ? store : { ...store, opencodeStatus: status };
    }
    // 起動前の準備の進み。鍵ごとに全体で置き換え、古い済みのものから捨てる。
    case 'launch.prep': return sameValue(store.launchPreps[ev.prep.key], ev.prep) ? store : { ...store, launchPreps: keepLaunchPreps({ ...store.launchPreps, [ev.prep.key]: ev.prep }) };
    default: return store;
  }
}

/** 持っておく起動前の準備の数。 */
export const LAUNCH_PREPS_KEPT = 8;

/** 走っていない準備を、古いものから捨てて LAUNCH_PREPS_KEPT 件に収める。 */
function keepLaunchPreps(all: Record<string, LaunchPrepDto>): Record<string, LaunchPrepDto> {
  const keys = Object.keys(all);
  let over = keys.length - LAUNCH_PREPS_KEPT;
  if (over <= 0) return all;
  const out = { ...all };
  for (const k of keys) {
    if (over <= 0) break;
    if (out[k]!.phase === 'running') continue;
    delete out[k];
    over--;
  }
  return out;
}

/**
 * この知らせで索引の走査が終わるか（動いていた索引が idle に戻る）。知らせを当てる前の Store で見る。
 * 索引の段階は Store の index だけが持つので、前の段階を知っているのは当てる側（Runtime）である。
 * 走査中に開いた UI は、そのときの bootstrap にプロジェクトも紐づけも載っていないので、Runtime は終わった瞬間に取り直す。
 */
export function indexFinishedBy(store: Store, ev: ServerEvent): boolean {
  return ev.type === 'index.progress' && ev.progress.phase === 'idle' && store.index.phase !== 'idle';
}

export const accountList = (store: Store): AccountDto[] => store.accounts?.accounts ?? [];

const primaryAccount = (list: AccountDto[]): AccountDto | null => list.find((a) => a.primary) ?? null;

/** いまのアカウント。currentId が一覧に無ければ最初のアカウント。一覧が空なら null。 */
export function currentAccount(store: Store): AccountDto | null {
  const list = accountList(store);
  return list.find((a) => a.id === store.accounts?.currentId) ?? primaryAccount(list);
}

/** そのセッションを最後に動かしたアカウント。対応に無い、または一覧に無い id なら最初のアカウント。一覧が空なら null。 */
export function accountOfSession(store: Store, sessionId: string): AccountDto | null {
  const list = accountList(store);
  const id = store.accounts?.sessions[sessionId];
  return (id ? list.find((a) => a.id === id) : undefined) ?? primaryAccount(list);
}

/** アカウントが 2 件以上あるか。1 件以下のうちは、画面にアカウントの印を出さない。 */
export const hasMultipleAccounts = (store: Store): boolean => accountList(store).length >= 2;

export function setEventsLoading(store: Store, key: string, loading: boolean, older = false): Store {
  const cur = store.events[key] ?? { items: [], total: 0, nextSeq: null, loading: false };
  return { ...store, events: { ...store.events, [key]: { ...cur, loading, loadingOlder: loading && older } } };
}

/**
 * 読んだページを入れる。append が偽なら置き換える。older は過去へ遡ったページであることを表す。
 * 遡ったページは後ろ向きに読むので続きの印（nextSeq）を持たない。持っている分の後ろの続きの印は残す。
 */
export function applyEventsPage(store: Store, key: string, page: EventsPageDto, append: boolean, older = false): Store {
  const cur = store.events[key];
  const base = append && cur ? cur.items : [];
  const seen = new Set(base.map((e) => e.seq));
  const items = [...base, ...page.events.filter((e) => !seen.has(e.seq))];
  const nextSeq = older && cur ? cur.nextSeq : page.nextSeq;
  const olderDone = older ? page.events.length === 0 || cur?.olderDone === true : append ? cur?.olderDone === true : false;
  return { ...store, events: { ...store.events, [key]: { items, total: page.total, nextSeq, loading: false, loadingOlder: false, olderDone } } };
}

/** 非対話の会話を 1 回に読む件数。 */
export const HEADLESS_PAGE = 50;

/** 非対話の会話の 1 ページを入れる。offset が無ければ件数だけ（読んだ分は残す）。あれば、そこから後ろを読んだ分に置き換える。 */
export function applyHeadlessPage(store: Store, projectId: string, offset: number | undefined, page: HeadlessPageDto): Store {
  const prev = store.headless[projectId]?.ids ?? [];
  const ids = offset === undefined ? prev.slice(0, page.total) : [...prev.slice(0, offset), ...page.sessions.map((s) => s.id)];
  const sessions = page.sessions.length === 0 ? store.sessions : { ...store.sessions, ...Object.fromEntries(page.sessions.map((s) => [s.id, s])) };
  return { ...store, sessions, headless: { ...store.headless, [projectId]: { total: page.total, ids } } };
}

export function applySearch(store: Store, params: SearchParamsDto, result: SearchResultDto | null, loading: boolean): Store {
  // 一覧（bootstrap）に載らない非対話の会話は、検索の結果が DTO を添えてくる。行を組み、開けるように Store に入れる。
  // ふだんの一覧と「最近」は headless の印を見て外す（presenters の sessions.ts と palette.ts）。
  const extra = result?.sessions ?? [];
  const sessions = extra.length === 0 ? store.sessions : { ...store.sessions, ...Object.fromEntries(extra.map((s) => [s.id, s])) };
  return { ...store, sessions, search: { params, result, loading } };
}

/**
 * 検索の結果の続きを、持っている結果の後ろに足す（「さらに読み込む」）。
 * 重なった行（読んでいる間に順が動いたもの）は先に持っている方だけ残す。件数は新しく到着した全件の数に更新する。
 * 持っている結果が無ければ、到着したものがそのまま結果になる。
 */
export function appendSearchResult(prev: SearchResultDto | null, next: SearchResultDto): SearchResultDto {
  if (!prev) return next;
  const seen = new Set(prev.hits.map((h) => h.sessionId));
  const sessions = [...(prev.sessions ?? []), ...(next.sessions ?? [])];
  return { hits: [...prev.hits, ...next.hits.filter((h) => !seen.has(h.sessionId))], total: next.total, ...(next.sort ? { sort: next.sort } : {}), ...(sessions.length > 0 ? { sessions } : {}) };
}

export function applySubagents(store: Store, sessionId: string, ids: string[]): Store {
  return { ...store, subagents: { ...store.subagents, [sessionId]: ids } };
}

/** git の値を重ねる。到着したセッションと作業ツリーだけを置き換え、ほかは残す。 */
export function applyGit(store: Store, g: GitDto): Store {
  // 周期の読み直し（30 秒ごと）は、ふつう前と同じ中身で返る。同じなら Store を作り直さない。
  const same = Object.entries(g.sessions).every(([k, v]) => sameValue(store.git.sessions[k], v)) && Object.entries(g.trees).every(([k, v]) => sameValue(store.git.trees[k], v));
  if (same) return store;
  return { ...store, git: { sessions: { ...store.git.sessions, ...g.sessions }, trees: { ...store.git.trees, ...g.trees } } };
}

/** 差分と編集の覚えの鍵。セッションとファイルの組。 */
export const gitFileKey = (sessionId: string, file: string): string => `${sessionId}\n${file}`;

export function applySessionFiles(store: Store, sessionId: string, files: SessionFilesDto['files']): Store {
  return { ...store, sessionFiles: { ...store.sessionFiles, [sessionId]: files } };
}

export function applyLiveDigest(store: Store, d: LiveDigestDto): Store {
  return { ...store, liveDigests: { ...store.liveDigests, [d.sessionId]: d } };
}

/** 起動の結果を入れる。
 * run.started と同じ扱いにする。
 */
export function applyLaunch(store: Store, r: LaunchResultDto): Store {
  return { ...store, runs: { ...store.runs, [r.run.id]: r.run }, tabs: { ...store.tabs, ...byId(r.tabs) } };
}

const newest = (runs: RunDto[]): RunDto | null => runs.sort((a, b) => b.startedAt - a.startedAt)[0] ?? null;

/** そのセッションの run を 1 つでも知っているか。
 * WebSocket の session.upsert より先に HTTP の起動の応答が返るので、これで「読み込んでいます」を出し分ける。
 */
export function hasRunOf(store: Store, sessionId: string): boolean {
  return Object.values(store.runs).some((r) => r.sessionId === sessionId);
}

/**
 * 入力待ち、実行中、未読、戻る時刻、提案、留めた行、ほかの PC の子、ほかの PC のロックを数える集計が見るかもしれない会話だけの並び。
 * どれも live が無く、未読も Paused も提案も留めも無い会話では偽になる（実行中は run が生きていても真になるので、それは呼ぶ側で足す）。
 * 会話は何千件にもなり、配信が 1 件到着するたびにこれらの集計が全件をなめると、1 件 60〜90ms 固まる。
 * 当たる会話はふつう数十件なので、会話の表ごとに 1 回だけ取得し、集計はその中だけを見る。並びは Object.values と同じである。
 */
const hotMemo = new WeakMap<Record<string, SessionDto>, readonly SessionDto[]>();
export function hotSessions(sessions: Record<string, SessionDto>): readonly SessionDto[] {
  let v = hotMemo.get(sessions);
  if (v === undefined) {
    v = Object.values(sessions).filter((s) => s.live !== null || (s.unread?.count ?? 0) > 0 || s.state?.status === 'paused' || (s.pinnedAt ?? null) !== null || !!s.spawnPeer?.child || (s.lock ?? null) !== null);
    hotMemo.set(sessions, v);
  }
  return v;
}

/**
 * 集計の並び（hotSessions）に、run が生きている会話を足したもの。実行中を数えるときに使う。
 * live の無い会話も、run が生きていれば実行中になる（liveFilterOf）。
 */
export function hotOrAlive(store: Store, alive: Set<string>): SessionDto[] {
  const hot = hotSessions(store.sessions);
  const seen = new Set(hot.map((s) => s.id));
  const more = [...alive].filter((id) => !seen.has(id)).map((id) => store.sessions[id]).filter((s): s is SessionDto => s !== undefined);
  // 統括の会話は、サイドバーの一覧とホームの一覧に出さない（サイドバーの上の「統括」の行が代わる）。
  return [...hot, ...more].filter((s) => !isOrchestratorSession(s));
}

/** 統括の会話か（role の印）。一覧から外す判定に使う。検索と、会話の画面への直接の移動には使わない。 */
export const isOrchestratorSession = (s: SessionDto): boolean => s.role === 'orchestrator';

/** 終わっていない run があるセッションの id。 */
export function runningSessionIds(store: Store): Set<string> {
  return new Set(Object.values(store.runs).filter((r) => r.endedAt === null).map((r) => r.sessionId));
}

/**
 * どこかの PC で終わっていない run があるセッションの id。
 * この PC の生きた run（runningSessionIds）に、ほかの PC のロック（SessionDto.lock）のある会話を足したもの。
 * 実行中として数え、並べる所（サイドバー、Home、プロジェクト、パレット、一覧、ペインのピッカー）が使う。
 * 停止や再開などの操作、更新前の注意、中断の数は、この PC の run で決めるので、runningSessionIds を使う。
 */
export function aliveAnywhere(store: Store): Set<string> {
  const out = runningSessionIds(store);
  for (const s of hotSessions(store.sessions)) if ((s.lock ?? null) !== null) out.add(s.id);
  return out;
}

/** ほかの PC で動いている会話か。この PC の run も、この PC の live も無く、ほかの PC のロックだけがある。local は runningSessionIds。 */
export function remoteLockOf(s: SessionDto, local: Set<string>): SessionLockDto | null {
  return s.lock && s.live === null && !local.has(s.id) ? s.lock : null;
}

// ほかの PC の run の動きの読み方（remoteLiveOf）は shared の sessionList.ts にある。
export { remoteAsideOf, remoteLiveOf };

/** 画面で数えるときの live。この PC の live が無く、ほかの PC のロックがあるときは、そのロックの状態に読む。 */
function countedLive(s: SessionDto): LiveStatus | null {
  return s.live ?? (s.lock ? remoteLiveOf(s.lock) : null);
}

/**
 * ほかの PC の run の止まっている理由の印。shown は点の動き（quietLive を通したもの）である。
 * この PC の shownReason と同じく、許可待ちとリセット済みは入力待ちに、使用制限は休みに見えているときだけ付ける。黙った PC には付けない。
 */
export function remoteReasonOf(lock: SessionLockDto, shown: LiveStatus | null): StopReason | null {
  const r = lock.stale ? null : lock.reason ?? null;
  if (r === 'permission' || r === 'reset') return shown === 'waiting' ? r : null;
  return r === 'limit' && shown === 'idle' ? r : null;
}


/**
 * 画面で数えるときのセッションの状態（実行中、入力待ち、終了）。
 * Claude の一覧に載る前の run も実行中に数える。
 * 区切り（Done・Archived）を付けて休みのまま残っているもの（parked）は、プロセスが残っていても終了に数える。
 * alive を渡せば、何件も数えるときに run の集合を作り直さずに済む。
 */
export function liveFilterOfSession(store: Store, session: SessionDto, alive: Set<string> = runningSessionIds(store)): LiveFilter {
  return sessionLiveFilter(session, alive);
}

// 一覧で見せる動きと止まっている理由（shownLive、shownReason）は、サーバの一覧の形の検索と同じものを使う（shared の sessionList.ts）。
export { shownLive, shownReason };

/** 本体は入力を受け付けていて、裏の作業だけが動いているか（lib/aside.ts の asideOf）。一覧の見せ方は shownLive にそろえる。 */
export function shownAside(session: SessionDto): LiveAsideDto | null {
  // ほかの PC で動く会話（この PC の live が無い）は、その PC が共有の行に載せた印で読む。
  return asideOf(shownLive(session), session.live === null && session.lock ? remoteAsideOf(session.lock) : session.liveAside);
}

/** 終わっていない最新の run。 */
export function aliveRunOf(store: Store, sessionId: string): RunDto | null {
  return newest(Object.values(store.runs).filter((r) => r.sessionId === sessionId && r.endedAt === null));
}

/**
 * hangar の run が無いまま動いているセッションを、hangar の端末で開く手。
 * attach は Claude のバックグラウンドのサービスが持つセッションで、つなぐだけで済む。
 * adopt は外のターミナル（VS Code など）で動く claude で、止めて hangar の tmux の中で再開する。作業中は止めると途中で切れるので出さない。
 * ターミナルの CLI でない claude（VS Code の拡張など）も出さない。止めるとその画面の側が壊れる。
 * hangar の run があるなら、その端末を開けばよいので null にする。
 */
export function outsideOpenOf(store: Store, session: SessionDto): 'attach' | 'adopt' | null {
  if (aliveRunOf(store, session.id)) return null;
  const l = store.live.find((x) => x.sessionId === session.providerSessionId);
  if (!l) return null;
  if (l.background) return 'attach';
  return l.status !== 'busy' && l.entrypoint === 'cli' ? 'adopt' : null;
}

/**
 * Paused にして、サイドバーから一旦外すセッションか（2026-10-31 の利用者の決定）。
 * Done と Archived は止めて終了に数える（parked）が、Paused は戻ってくる会話なので止めず、監視（CI の待ちなど）を生かしたまま外すだけにする。
 * 裏の作業だけが動いているもの（asideOf）は、登録の status が busy でも休みと同じに外す（2026-12-28）。残した監視そのものだからである。
 * 作業中でも本文に動きが無いもの（liveNoTurn、Claude Code の休み中の自動圧縮）も外したままにする。待っていた結果ではないからである。
 * 本体が作業中のもの、付けた後に動き出して問いで待っているもの（quietLive が waiting のまま返す）、未読のあるものは載せる。動き出した結果を見落とさないためである。
 */
function tucked(s: SessionDto): boolean {
  // ミュートした会話（静かな会話）は、動いていても入力待ちでもサイドバーに載せない（2026-11-21）。
  if ((s.mutedAt ?? null) !== null) return true;
  // 完了までスヌーズした会話も、同じく載せない。戻ったら（snoozedAt が null になったら）また載る。
  if ((s.snoozedAt ?? null) !== null) return true;
  if (s.state?.status !== 'paused' || (s.unread?.count ?? 0) > 0) return false;
  const live = quietLive(liveWithLimit(s.live, s.limit), s.state.status, s.woke);
  return live !== 'waiting' && (live !== 'busy' || s.liveNoTurn === true || asideOf(live, s.liveAside) !== null);
}

/**
 * サイドバーの「動いている」に載るセッションの id（実行中と入力待ち）。
 * 始めた時刻の古い順に並べ、時刻の無いものは後ろ、同じ時刻は id の順にする。
 * 状態や最後の活動では並べない。更新のたびに並びが揺れないようにするためである。
 * Paused にして休んでいるもの（tucked）も載せない。
 */
export function liveSessionIds(store: Store): string[] {
  const alive = aliveAnywhere(store);
  const at = (s: SessionDto) => s.startedAt ?? Number.POSITIVE_INFINITY;
  return hotOrAlive(store, alive).filter((s) => liveFilterOfSession(store, s, alive) !== 'ended' && !tucked(s))
    .sort((a, b) => (at(a) === at(b) ? 0 : at(a) < at(b) ? -1 : 1) || a.id.localeCompare(b.id))
    .map((s) => s.id);
}

const interruptedMemo = new WeakMap<Record<string, SessionDto>, string[]>();

/**
 * サイドバーに残す、中断した会話の id（PC の再起動や tmux の停止で落ち、まだ再開もステータスも付けていないもの）。
 * 実行中の会話の並びとは別に返す（liveSessionIds は変えない）。サイドバーの行だけがこれを足して読む。
 * 実行中、ほかの PC のロック、ステータス（Done、Paused、Archived）、静かな会話、統括の会話は含めない。
 */
export function interruptedSessionIds(store: Store): string[] {
  let v = interruptedMemo.get(store.sessions);
  if (v === undefined) {
    v = Object.values(store.sessions).filter((s) => s.interrupted !== null && s.live === null && (s.lock ?? null) === null && !s.state?.status && (s.mutedAt ?? null) === null && (s.snoozedAt ?? null) === null && !isOrchestratorSession(s))
      .sort((a, b) => (a.startedAt ?? Number.POSITIVE_INFINITY) - (b.startedAt ?? Number.POSITIVE_INFINITY) || a.id.localeCompare(b.id)).map((s) => s.id);
    interruptedMemo.set(store.sessions, v);
  }
  return v.filter((id) => !runningSessionIds(store).has(id));
}

/**
 * 答えを待っているとして知らせるセッションか。
 * 数え方は liveFilterOfSession と同じ（shared の quietLive を通した liveFilterOf）。
 * Done、Archived、Paused にしたものは、付けた後に動き出すまで、live が waiting のままでも外す。
 * 問いで待っている最中に区切りを付けても Claude は止まらず（休みではないので）、一覧の live は waiting のまま残るが、利用者はもう答えないと決めているからである。
 */
export function awaitsAnswer(s: SessionDto): boolean {
  // ミュートした会話は答えを待っていても知らせない。
  if ((s.mutedAt ?? null) !== null || (s.snoozedAt ?? null) !== null) return false;
  return liveFilterOf(quietLive(liveWithLimit(s.live, s.limit), s.state?.status, s.woke), false) === 'waiting';
}

/**
 * 画面で数える入力待ち。awaitsAnswer に、ほかの PC で入力待ちの会話（remoteLiveOf）を足したもの。
 * Home の要対応と、ホームの項目の数が使う。OS の通知と Dock のバッジは、動いている PC が出すので、awaitsAnswer（この PC の live）のままにする。
 */
export function awaitsAnswerAnywhere(s: SessionDto): boolean {
  if ((s.mutedAt ?? null) !== null || (s.snoozedAt ?? null) !== null) return false;
  return liveFilterOf(quietLive(liveWithLimit(countedLive(s), s.limit), s.state?.status, s.woke), false) === 'waiting';
}

/** 画面で数える入力待ちの id（awaitsAnswerAnywhere）。並びは waitingSessionIds と同じ。 */
export function waitingAnywhereIds(store: Store): string[] {
  const at = (s: SessionDto) => s.lastActivityAt ?? Number.POSITIVE_INFINITY;
  return hotSessions(store.sessions).filter(awaitsAnswerAnywhere)
    .sort((a, b) => (at(a) === at(b) ? 0 : at(a) < at(b) ? -1 : 1) || a.id.localeCompare(b.id))
    .map((s) => s.id);
}

/**
 * 入力待ちのセッションの id。
 * 数え方は awaitsAnswer に従い、Home の要対応のカードと同じ順（最後の活動が古い、つまり長く待っている順）に並べる。
 * 時刻の無いものは後ろに置き、時刻が同じものは id の順にして、並びが揺れないようにする。
 */
export function waitingSessionIds(store: Store): string[] {
  const at = (s: SessionDto) => s.lastActivityAt ?? Number.POSITIVE_INFINITY;
  return hotSessions(store.sessions).filter(awaitsAnswer)
    .sort((a, b) => (at(a) === at(b) ? 0 : at(a) < at(b) ? -1 : 1) || a.id.localeCompare(b.id))
    .map((s) => s.id);
}

/**
 * 未読（エージェントが notify_user で知らせた数）の見せ方。設定 unreadBadge が切なら、データがあっても出さない。
 * 既読にする側（seenWanted）は設定に関わらず生のデータを見る。
 */
export const unreadBadgeOn = (store: Store): boolean => store.settings?.unreadBadge !== false;
/** ほかの PC で動いている会話をサイドバーの「実行中」に出すか。設定 sidebarOtherPcs が無ければ入り。 */
export const sidebarOtherPcsOn = (store: Store): boolean => store.settings?.sidebarOtherPcs !== false;
/**
 * 数えてよい未読か。ほかの PC が数えた未読（elsewhere、2 台で同期する）は、設定 sidebarOtherPcs が切なら数えない（サイドバー、ホーム、Dock のどれにも出さない）。
 */
const countable = (store: Store, u: SessionDto['unread'] | undefined): u is NonNullable<SessionDto['unread']> => !!u && u.count > 0 && (u.elsewhere !== true || sidebarOtherPcsOn(store));
export const unreadOf = (store: Store, id: string): NonNullable<SessionDto['unread']> | null => {
  const u = store.sessions[id]?.unread;
  return unreadBadgeOn(store) && countable(store, u) ? u : null;
};
/** 未読のあるセッションの id。知らせの新しいものが先。 */
export function unreadSessionIds(store: Store): string[] {
  if (!unreadBadgeOn(store)) return [];
  return hotSessions(store.sessions).filter((s) => countable(store, s.unread))
    .sort((a, b) => b.unread!.at - a.unread!.at || a.id.localeCompare(b.id))
    .map((s) => s.id);
}
/** 未読の合計（ホームの項目の丸と Dock のバッジが入力待ちに足す数）。 */
export const unreadTotal = (store: Store): number => unreadSessionIds(store).reduce((n, id) => n + store.sessions[id]!.unread!.count, 0);

/**
 * 「次の入力待ちへ」で移る先。
 * 入力待ちのセッションを waitingSessionIds の順に並べ、from の次を返す。
 * from が並びに無ければ先頭を、末尾の次は先頭を返す。
 * 入力待ちが無ければ null。
 */
export function nextWaitingSession(store: Store, from: string | null): string | null {
  const list = waitingSessionIds(store);
  if (list.length === 0) return null;
  const i = from === null ? -1 : list.indexOf(from);
  return list[(i + 1) % list.length]!;
}

/** 生きた run があればそれ。
 * 無ければ、開いたシェルタブが残っている最新の run。
 */
export function currentRunOf(store: Store, sessionId: string): RunDto | null {
  const alive = aliveRunOf(store, sessionId);
  if (alive) return alive;
  const withTabs = Object.values(store.runs).filter((r) => r.sessionId === sessionId && tabsOf(store, r.id).some((t) => t.kind === 'shell'));
  return newest(withTabs);
}

/** 閉じていないタブ。
 * agent を先頭に、あとは createdAt の順。
 */
/**
 * タブがストアの上でまだ生きているか。
 * Claude のタブは run が終わるまで、シェルのタブは閉じるまで生きている（シェルのタブは Claude が終わっても残る）。
 * 知らないタブは生きていない。
 * 端末の自動のつなぎ直しが、終わったタブを叩き続けないために使う。
 */
export function tabAlive(store: Store, tabId: string): boolean {
  // SSH のシェルタブは run を持たない。開いている（remoteTabs にある）間だけ生きている。
  if (tabId in store.remoteTabs) return true;
  const tab = store.tabs[tabId];
  const run = tab ? store.runs[tab.runId] : undefined;
  if (!tab || !run || tab.closedAt !== null) return false;
  return tab.kind === 'shell' || run.endedAt === null;
}

/**
 * 取り直した bootstrap を混ぜる前に、前は生きていたのに今は生きていない run とシェルのタブを検出する。
 * サーバの再起動中に Claude が終わると、run.ended も tab.upsert も到着しないまま、bootstrap の一覧から消える。
 * applyBootstrap は前の値に混ぜるので、拾わないと生きたままのコピーが残る。
 * 消えた run は at の時刻に lost で終わったものとし、bootstrap に終わった姿があればそれを使う。
 * 消えたシェルのタブは at の時刻に閉じたものとする。
 */
export function vanishedOnBootstrap(store: Store, b: BootstrapDto, at: number): { runs: RunDto[]; tabs: TabDto[] } {
  const runs = new Map(b.runs.map((r) => [r.id, r]));
  const tabs = new Map(b.tabs.map((t) => [t.id, t]));
  const mine = (runId: string) => store.runs[runId]?.deviceId === b.device.id;
  const goneRuns: RunDto[] = [];
  for (const r of Object.values(store.runs)) {
    if (r.endedAt !== null || r.deviceId !== b.device.id) continue;
    const now = runs.get(r.id);
    if (!now) goneRuns.push({ ...r, endedAt: at, endReason: 'lost' });
    else if (now.endedAt !== null) goneRuns.push(now);
  }
  const goneTabs: TabDto[] = [];
  for (const t of Object.values(store.tabs)) {
    if (t.kind !== 'shell' || t.closedAt !== null || !mine(t.runId)) continue;
    const now = tabs.get(t.id);
    if (!now) goneTabs.push({ ...t, closedAt: at });
    else if (now.closedAt !== null) goneTabs.push(now);
  }
  return { runs: goneRuns, tabs: goneTabs };
}

export function tabsOf(store: Store, runId: string): TabDto[] {
  return Object.values(store.tabs).filter((t) => t.runId === runId && t.closedAt === null).sort((a, b) => (a.kind === b.kind ? a.createdAt - b.createdAt : a.kind === 'agent' ? -1 : 1));
}

/** 参照されなくなった run とそのタブを落とす。
 * applyBootstrap が runs と tabs を混ぜるので、放っておくと終わった run と閉じたタブが溜まり続ける。
 * 残すのは、終わっていない run、開いたシェルタブが残る run（currentRunOf が検出する）、
 * それと keepSessionIds のセッションの run である。
 * 残す条件は currentRunOf と同じ述語にする。
 * agent タブはサーバが run から合成していて closedAt が常に null なので、
 * 「開いたタブがあるか」で見ると、どの run も落ちなくなる。
 * 落とす run の agent タブは、run が終わったときに接続を切ってあるので、一緒に落としてよい。
 */
export function pruneRuns(store: Store, keepSessionIds: Iterable<string>): Store {
  const keep = new Set(keepSessionIds);
  const drop = new Set<string>();
  for (const r of Object.values(store.runs)) {
    if (r.endedAt === null || keep.has(r.sessionId) || tabsOf(store, r.id).some((t) => t.kind === 'shell')) continue;
    drop.add(r.id);
  }
  if (drop.size === 0) return store;
  return {
    ...store,
    runs: Object.fromEntries(Object.entries(store.runs).filter(([id]) => !drop.has(id))),
    tabs: Object.fromEntries(Object.entries(store.tabs).filter(([, t]) => !drop.has(t.runId))),
  };
}

/** 開いていないセッションのトランスクリプトを落とす。
 * events はセッションと（サブエージェントごとの）ページを溜めるだけで、放っておくと際限なく伸びる。
 * 落とすのは古い側ではなく、開いていないセッションのぶんである。
 * セッション画面に入るたびに fromSeq 0 から読み直す（applyEventsPage の append が false）ので、
 * 開いていないセッションの分は、戻れば必ず取り直される。
 * 「もっと読む」で遡ったページは、そのセッションを開いている限り残る。
 */
export function pruneEvents(store: Store, keepSessionIds: Iterable<string>): Store {
  const keep = new Set(keepSessionIds);
  const entries = Object.entries(store.events).filter(([k]) => [...keep].some((id) => k.startsWith(id + ':')));
  if (entries.length === Object.keys(store.events).length) return store;
  return { ...store, events: Object.fromEntries(entries) };
}

/** プロジェクトの TODO を position の昇順で返す。
 * 完了した項目も同じ並びに残す。
 */
export function todosOf(store: Store, projectId: string): TodoDto[] {
  return Object.values(store.todos).filter((t) => t.projectId === projectId).sort((a, b) => a.position - b.position);
}

/** アーティファクトを最終公開の新しい順で返す。
 * projectId と sessionId は与えられたものだけで絞る。
 * 最終公開が同じものは id の昇順にして、到着した順で並びが変わらないようにする。
 */
export function artifactsOf(store: Store, opts: { projectId?: string; sessionId?: string }): ArtifactDto[] {
  return Object.values(store.artifacts)
    .filter((a) => (opts.projectId === undefined || a.projectId === opts.projectId) && (opts.sessionId === undefined || a.sessionIds.includes(opts.sessionId)))
    .sort((a, b) => b.lastPublishedAt - a.lastPublishedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** 通知の受け取りを入れる。変わっていなければ同じ Store を返す。 */
export function applyNotify(store: Store, next: NotifyState): Store {
  const was = store.notify;
  return was.available === next.available && was.on === next.on && was.blocked === next.blocked && was.ask === next.ask ? store : { ...store, notify: next };
}

/** 未登録のフォルダの一覧を入れる。 */
export function applyWorkspaceDirs(store: Store, dirs: WorkspaceDirDto[]): Store { return { ...store, workspaceDirs: dirs }; }

/**
 * Finder で選ばれたフォルダを入れる。
 * Finder は NFD のパスを返すことがあり、サーバのパスは NFC である。比べる前にここで一度だけそろえ、末尾の / も落とす（根の / は残す）。
 */
export function applyPickedFolder(store: Store, path: string): Store {
  return { ...store, pickedFolder: { path: path.normalize('NFC').replace(/(.)\/+$/, '$1'), n: (store.pickedFolder?.n ?? 0) + 1 } };
}

/** Claude Code の設定の下見を入れる。閉じるときに null で捨てる。 */

/** 設定の同期の中身を 1 つ入れる。 */
export function applyConfigDetail<P extends ConfigDetailPart>(store: Store, part: P, value: ConfigDetail[P]): Store {
  return { ...store, configDetail: { ...store.configDetail, [part]: value } };
}

/**
 * 節を開いたときに取りに行く中身。件数が 0 のものは取りに行かない（サーバは項目の走査をするので、要らない呼び出しを避ける）。
 * 送らなかった項目と控えの世代は、行を開く前でも件数を言うので、件数があれば取る。
 */
export function configPartsToLoad(c: ConfigSyncDto | null): ConfigDetailPart[] {
  if (!c) return [];
  const parts: ConfigDetailPart[] = [];
  if (c.incoming + c.conflicts + c.held > 0 || (c.askCount ?? 0) > 0) parts.push('inbox');
  if (c.conflicts > 0) parts.push('conflicts');
  // 未対応のキー（unknownKeyCount）は unsent に入らないが、設定の画面では別の群として見せるので一覧を取る。
  if (c.unsent > 0 || ((c as { unknownKeyCount?: number }).unknownKeyCount ?? 0) > 0) parts.push('unsent');
  if (c.backups > 0) parts.push('backups');
  return parts;
}
