import type { RemoteTabDto, AutoApprovalDto, OrchestratorOrigin, OrchestratorStateDto, PeerChatOpIn, PeerChatOpResult, PeerChatViewDto, ScheduleDto, ScheduleInput, SchedulePatch, PeerDeviceDto, PeerLaunchBody, PeerLaunchOutcomeDto } from '@agent-hangar/shared';
import type { RamSnapshot, TranslateResultDto, TranslateSetupDto, AwayDto, HeldAskDto, HeldResolveBody } from '@agent-hangar/shared';
import { LAUNCH_PREP_ASK_CODE, LAUNCH_PREP_CANCELLED_CODE } from '@agent-hangar/shared';
import type { AccountLinkConflictDto, LinkConflictsDto, EditorMissingDto, EditorsDto, EditorTestDto, JoinApproverState, KnownEditorId, RecoveryKeyDraftDto, SetupGuideDto } from '@agent-hangar/shared';
import type { GitDiffDto, GitDto, HeadlessPageDto, ProjectGitDto, SessionChangesDto, LocalPathDto, LocalPathOpenMode, LocalPathOpenWith, OpenPathResultDto, OpenTargetsDto, SessionEditsDto, SessionLaunchSettingsDto } from '@agent-hangar/shared';
import type { PeerLoginBody, PeerLoginOutcomeDto, EventBindingDto, EventCreateInput, EventRepoHookDto, HeldChoiceDto, HeldEventDto, EventSaveResultDto, PrClaimDto, WakeOn, WakeResultDto, SharePreviewAgent, SharePreviewDto, AccountDirPreviewDto, AccountsDto, AgentAccountsDto, ArtifactDto, CodexOptionsDto, BootstrapDto, CloudDevicesDto, CloudUsageDto, CompatDto, ConfigApplyOrderDto, ConfigApplyOrderEntryIn, ConfigBackupsDto, ConfigConflictDto, ConfigInboxDto, ConfigOutgoingDto, InstructionFileKind, InstructionsDto, InterruptedDto, ConfigSyncDto, ConfigUnsentDto, DropDto, EventsPageDto, FolderCandidatesDto, FolderInspectDto, FolderRegisterItem, FolderRegisterResultDto, LaunchParams, LaunchResultDto, LiveDigestDto, MobilePairedDto, MobilePairingDto, MuxRecheckDto, OpencodeOptionsDto, OpencodeStatusDto, CodexStatusDto, OpencodeProvidersDto, OpencodeLoginDto, OpencodeLoginStatusDto, OpencodeCustomProviderBody, ProjectDto, ProjectNestedDto, ProjectPlace, ProjectStatus, PromoteResultDto, PromptCommandDto, ReadinessDto, ResolveAction, ResumeHereConflictDto, ResumeHerePlanDto, ResumeStray, StrayProcessDto, TakeoverDto, RetentionDto, RetentionPreviewDto, RunDto, SearchParamsDto, SearchResultDto, SessionDto, SessionFilesDto, SessionStateDto, SessionStatus, SettingsDto, ShellHookDto, StatuslineStatusDto, SummarizerTestDto, SyncStatusBody, TabDto, TerminalApp, TodoDto, UsageAggregateDto, WorkspaceChildrenDto, WorkspaceDirDto, ProjectSameFolderDto } from '@agent-hangar/shared';

/** 「この PC で再開」でこの PCの本文の方が小さいときの 409。UI は確認ダイアログにする。 */
export class ApiConflictError extends Error {
  constructor(public readonly body: ResumeHereConflictDto) { super('local_smaller'); this.name = 'ApiConflictError'; }
}

/** 再開を、終わった扱いの run の claude（pid）が動き続けていることで断った（409）。UI は止めて再開するかを聞く確認にする。 */
export class StrayProcessApiError extends Error {
  constructor(public readonly body: StrayProcessDto) { super(body.error); this.name = 'StrayProcessApiError'; }
}

/** エディタが見つからなかった（409）。UI は「<名前> が見つかりません」の面を出す。 */
export class EditorMissingApiError extends Error {
  constructor(public readonly body: EditorMissingDto) { super(body.error); this.name = 'EditorMissingApiError'; }
}

/** 起動が、リンクの場所のファイルの衝突（中身が違うファイル）で断られた（400）。UI は修復のダイアログを開く。 */
export class AccountLinkConflictApiError extends Error {
  constructor(public readonly body: AccountLinkConflictDto) { super(body.error); this.name = 'AccountLinkConflictApiError'; }
}

/** 「場所を再指定」で選んだフォルダが、この PC で別のプロジェクトの場所だった（409）。UI はまとめる確認を出す。 */
export class ProjectSameFolderApiError extends Error {
  constructor(public readonly body: ProjectSameFolderDto) { super(body.error); this.name = 'ProjectSameFolderApiError'; }
}

/** 登録しようとしたフォルダが、登録済みのプロジェクトの下だった（409、0.6.1）。UI はその場の 1 行と「別のプロジェクトにする」を出す。 */
export class ProjectNestedApiError extends Error {
  constructor(public readonly body: ProjectNestedDto) { super(body.error); this.name = 'ProjectNestedApiError'; }
}

/** 起動前の準備が、利用者に聞くことができて止まった（409、code は prep-ask）。聞くことの中身は、到着している launch.prep の ask にある。 */
export class LaunchPrepAskApiError extends Error {
  constructor(message: string) { super(message); this.name = 'LaunchPrepAskApiError'; }
}

/** 利用者が起動前の準備をやめた（code は prep-cancelled）。失敗ではない。 */
export class LaunchPrepCancelledApiError extends Error {
  constructor(message: string) { super(message); this.name = 'LaunchPrepCancelledApiError'; }
}

/** 保持期間の下見の後に、設定ファイルがほかで変わった。UI は下見を取り直す。 */
export class RetentionConflictApiError extends Error {
  constructor() { super('retention_conflict'); this.name = 'RetentionConflictApiError'; }
}

/**
 * 相手が無い（404）。文はサーバの理由のままで、ふつうの失敗と同じく通知カードにできる。
 * 裏の読み直し（開いたままのプロジェクト画面の git）は、これで「画面の外で消えた」と見分ける。
 */
export class ApiNotFoundError extends Error {
  constructor(message: string) { super(message); this.name = 'ApiNotFoundError'; }
}

/**
 * それ以外の失敗の答え。文はサーバの理由のままで、状態番号を status に持つ。
 * リカバリーキーの確認は、400（末尾の違い）、409（下書きが無い）、502（Worker の失敗）で次の手順が違うので、番号で見分ける。
 */
export class ApiStatusError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/**
 * 本文の読み出しの向き。
 * latest は末尾から（画面を開いたとき）、beforeSeq はその手前へ（過去へ遡るとき）、
 * fromSeq はそこから前向きへ（追記を取り込むとき）。
 */
export type EventsQuery = { agentId: string | null; latest?: boolean; beforeSeq?: number; fromSeq?: number };

/** エディタで開くときの添え。line はファイルの行、once は「今回は <名前> で開く」のエディタ。 */
export type EditorOpenOpts = { line?: number; once?: KnownEditorId };

export type ApiClient = {
  bootstrap(): Promise<BootstrapDto>;
  events(sessionId: string, q: EventsQuery): Promise<EventsPageDto>;
  subagents(sessionId: string): Promise<string[]>;
  /** 実行中のセッションの右ペインに出すライブの要約。 */
  live(sessionId: string): Promise<LiveDigestDto>;
  /** そのセッションが編集系のツールで変えたファイル（索引から。読み込んだ本文の取得範囲には依らない）。冒頭の 1 枚の「変更したファイル」が使う。 */
  sessionFiles(sessionId: string): Promise<SessionFilesDto>;
  /** git の表示（0.5.0）。見えている行のセッションの git（POST /api/git/sessions）。 */
  gitSessions(ids: string[]): Promise<GitDto>;
  /** 「変更したファイル」の差分の一覧（git の状態つき）。 */
  sessionChanges(sessionId: string): Promise<SessionChangesDto>;
  /** 本文に出たローカルのパスの候補を、会話の PC で確かめる。在ったものだけが返る。 */
  resolveLocalPaths(sessionId: string, paths: string[]): Promise<{ paths: LocalPathDto[] }>;
  /** 本文のローカルのパスを開く（open は既定のアプリ、reveal は Finder で表示、run は実行するファイルを確かめた後）。 */
  openLocalPath(sessionId: string, path: string, mode: LocalPathOpenMode, withApp?: LocalPathOpenWith): Promise<OpenPathResultDto>;
  /** 右クリックのメニュー用。そのファイルの今の開き先と、選べるアプリの表示名。 */
  openTargets(sessionId: string, path: string): Promise<OpenTargetsDto>;
  /** 1 つのファイルの作業ツリーとの差。 */
  sessionDiff(sessionId: string, file: string): Promise<GitDiffDto>;
  /** そのファイルへのセッションの編集（トランスクリプトから）。 */
  sessionEdits(sessionId: string, file: string): Promise<SessionEditsDto>;
  /** プロジェクトのブランチと worktree。 */
  projectGit(projectId: string): Promise<ProjectGitDto>;
  /** 非対話の会話のページ。limit を省くと件数だけ。 */
  headless(projectId: string, limit?: number, offset?: number): Promise<HeadlessPageDto>;
  search(params: SearchParamsDto): Promise<SearchResultDto>;
  setProjectStatus(id: string, status: ProjectStatus): Promise<ProjectDto>;
  renameProject(id: string, name: string): Promise<ProjectDto>;
  resolveProject(id: string, action: ResolveAction): Promise<unknown>;
  candidates(id: string, name: string): Promise<string[]>;
  // 初期プロンプト欄の候補と添付。
  promptCommands(projectId: string | null): Promise<PromptCommandDto[]>;
  /** プロジェクトのファイルを問いで探す（相対パス、最大 50 件）。問いが空なら最近変えたもの。 */
  promptFiles(projectId: string, query: string): Promise<string[]>;
  uploadDrop(file: Blob, name: string): Promise<DropDto>;
  existingDrops(paths: string[]): Promise<string[]>;
  updateSettings(patch: Partial<SettingsDto>): Promise<SettingsDto>;
  rebuildIndex(): Promise<void>;
  launch(params: LaunchParams): Promise<LaunchResultDto>;
  /** 起動前の準備をやめる（鍵は起動の要求に添えた prepKey）。走っていなければ 404 で投げる。 */
  cancelPrep(key: string): Promise<void>;
  /** 動いている opencode の会話のローカルのモデルを整え直す。進みは prepKey の鍵の launch.prep で到着する。 */
  prepareModels(sessionId: string, prepKey: string): Promise<void>;
  /** stray は、残った claude の確認で選んだもの。付けなければ、残っていれば StrayProcessApiError で投げる。 */
  /** prepKey は起動前の準備（opencode の接続先の準備）の進みの鍵。 */
  resume(sessionId: string, stray?: ResumeStray, prepKey?: string): Promise<LaunchResultDto>;
  attach(sessionId: string): Promise<LaunchResultDto>;
  adopt(sessionId: string): Promise<LaunchResultDto>;
  killRun(runId: string): Promise<RunDto>;
  openTab(runId: string): Promise<TabDto>;
  closeTab(runId: string, tabId: string): Promise<TabDto>;
  openTerminalApp(runId: string, tabId: string | null): Promise<{ app: TerminalApp; fellBack: boolean }>;
  /** Claude のタブを transcript の中の指示へ跳ばす。 */
  jumpToPrompt(runId: string, body: { heads: string[]; index: number; from: 'top' | 'bottom' }): Promise<{ found: true } | { found: false; reason: 'mode' | 'notFound' }>;
  leaveTranscript(runId: string): Promise<{ left: boolean }>;
  /**
   * file を渡すと、作業ディレクトリではなくそのファイルを開く。
   * サーバはそのセッションが変えたファイルかを確かめる。
   */
  openEditor(sessionId: string, file?: string, opts?: EditorOpenOpts): Promise<void>;
  projectOpenEditor(projectId: string, once?: KnownEditorId): Promise<void>;
  /** この PC で見つけたエディタと、選んでいるエディタの状態（設定のエディタの欄）。 */
  editors(): Promise<EditorsDto>;
  /** サンプルのファイルを書いて 3 行目を開く（設定の「テスト」）。 */
  testEditor(): Promise<EditorTestDto>;
  projectOpenTerminal(projectId: string): Promise<{ app: TerminalApp; fellBack: boolean }>;
  createProject(place: ProjectPlace): Promise<ProjectDto>;
  /** 選んだ 1 つのフォルダの事前の問い合わせ（0.6.1）。name を渡すと、弱い一致をその名前で見る。 */
  inspectFolder(path: string, name?: string): Promise<FolderInspectDto>;
  workspaceDirs(): Promise<WorkspaceDirDto[]>;
  /** Claude Code と会話したフォルダの候補（初日のプロジェクト）。 */
  folderCandidates(): Promise<FolderCandidatesDto>;
  /** 「フォルダの中から」の親フォルダの直下（GET /api/workspace/children）。parent の ~ はサーバがホームに直す。 */
  workspaceChildren(parent: string): Promise<WorkspaceChildrenDto>;
  /** まとめて登録する。行ごとに結び付け先（linkTo）と入れ子の明示（allowNested）を持つ。登録できなかったものは failed に理由が入る。 */
  registerFolders(items: FolderRegisterItem[]): Promise<FolderRegisterResultDto>;
  usageAggregate(days: number): Promise<UsageAggregateDto>;
  statusline(): Promise<StatuslineStatusDto>;
  shellHook(): Promise<ShellHookDto>;
  /** 準備の確かめ。設定画面の検証と、ホームのバナーの始める前の確認が読む。 */
  readiness(): Promise<ReadinessDto>;
  /** psmux（tmux）を探し直させ、取り直した準備の確かめを受け取る。 */
  recheckMux(): Promise<MuxRecheckDto>;
  /** Claude Code との互換のずれの中身。準備の確かめでずれが 1 件以上あるときに、続けて取る（止めた機能の一覧を常に出すため）。 */
  compat(): Promise<CompatDto>;
  /** opencode の検出（ベータ）。設定の「連携 › opencode」の版の行が読む。設定が切でも答える。 */
  opencodeStatus(): Promise<OpencodeStatusDto>;
  /** Codex の検出（ベータ）。設定の「連携 › Codex」の版の行が読む。設定が切でも答える。 */
  codexStatus(): Promise<CodexStatusDto>;
  /** 新しいセッションで opencode を選んだときのモードとモデル。dir はその場所で、null はホーム。refresh はローカルの一覧を使わずに取り直す。 */
  opencodeOptions(dir: string | null, refresh?: boolean): Promise<OpencodeOptionsDto>;
  codexOptions(refresh?: boolean): Promise<CodexOptionsDto>;
  /** 新しいセッションのダイアログの PC の選択。ほかの PC の様子（アカウント、エージェント、保存先のあるプロジェクト、頼めるか）。 */
  peers(): Promise<{ peers: PeerDeviceDto[] }>;
  /** ほかの PC の会話の監視を始める（GET /api/sessions/:id/peer-chat）。after が空文字なら頭から取る。 */
  peerChatOpen(sessionId: string, viewer: string, after: string): Promise<PeerChatViewDto>;
  /** ほかの PC の会話への操作（POST /api/sessions/:id/peer-chat/ops）。断りは 200 の本文で返る。 */
  peerChatOp(sessionId: string, body: PeerChatOpIn): Promise<PeerChatOpResult>;
  /** 統括のパネルの自動許可の記録（新しい順）。 */
  orchestratorApprovals(): Promise<{ approvals: AutoApprovalDto[] }>;
  /** 統括のパネルの入力欄の文を、統括のウィンドウへ送る。origin は由来で、省けば打鍵（印はサーバが付ける）。統括が動いていなければ 409 の一文で投げる。 */
  orchestratorSend(text: string, origin?: OrchestratorOrigin): Promise<unknown>;
  /** 統括の keeperの状態（GET /api/orchestrator/state）。 */
  orchestratorState(): Promise<OrchestratorStateDto>;
  /** パネルのメニューの操作（POST /api/orchestrator/fresh・stop・wake）。断られたら 409 の error を投げる。 */
  orchestratorControl(op: 'fresh' | 'stop' | 'wake'): Promise<unknown>;
  /** 机の音声（補助 hangar-voice）。補助が使えないとき、動かす口は 409 で投げる。 */
  voice(): Promise<import('@agent-hangar/shared').VoiceStateDto>;
  voiceHold(on: boolean): Promise<unknown>;
  voiceToggle(on: boolean): Promise<unknown>;
  voiceSpeak(id: string, text: string): Promise<unknown>;
  /** AI の英語の返答と思考を訳す（POST /api/translate）。 */
  translate(text: string): Promise<TranslateResultDto>;
  /** Windows の翻訳の導入を始める・中止する。 */
  translateSetup(op: 'start' | 'cancel'): Promise<TranslateSetupDto>;
  voiceStop(): Promise<unknown>;
  /** 声の一覧（出どころごとの話者）。補助が無ければ 409 で投げる。 */
  voiceVoices(): Promise<import('@agent-hangar/shared').VoiceCatalog>;
  voicePreview(voice: string, speed: number): Promise<unknown>;
  voiceEngine(source: 'voicevox' | 'aivis'): Promise<unknown>;
  /** 選んだ PC へ起動を頼む（承認は要らない）。置いたら requested、置く前に断れるものは refused と文を返す。 */
  peerLaunch(body: PeerLaunchBody): Promise<PeerLaunchOutcomeDto>;
  /** ほかの PC で動いている会話の停止を、その PC に頼む。置いたら requested、置く前に断れるものは refused と文を返す。 */
  peerStop(sessionId: string): Promise<PeerLaunchOutcomeDto>;
  /** ほかの PC の会話の画面から SSH のシェルタブを開く（201 で RemoteTabDto）。 */
  openRemoteTab(sessionId: string): Promise<RemoteTabDto>;
  /** SSH のシェルタブを閉じる（204）。 */
  closeRemoteTab(tabId: string): Promise<void>;
  /** 別の PC への上書きの Host 名を置く。null で解く（204）。 */
  putSshHost(deviceId: string, host: string | null): Promise<void>;
  /** 設定のプロバイダー（ベータ）。API キーは本文で送るだけで、応答には載らない。 */
  opencodeProviders(): Promise<OpencodeProvidersDto>;
  opencodeProviderKey(id: string, key: string): Promise<OpencodeProvidersDto>;
  opencodeProviderDisconnect(id: string): Promise<OpencodeProvidersDto>;
  opencodeProviderModel(id: string, model: string): Promise<OpencodeProvidersDto>;
  opencodeCustomProvider(body: OpencodeCustomProviderBody): Promise<OpencodeProvidersDto>;
  opencodeLogin(id: string, method: string): Promise<OpencodeLoginDto>;
  opencodeLoginStatus(id: string, attemptId: string): Promise<OpencodeLoginStatusDto>;
  opencodeLoginComplete(id: string, attemptId: string, code: string): Promise<void>;
  opencodeLoginCancel(id: string, attemptId: string): Promise<void>;
  addTodo(projectId: string, text: string): Promise<TodoDto>;
  setTodoDone(id: string, done: boolean): Promise<TodoDto>;
  removeTodo(id: string): Promise<TodoDto>;
  confirmTodo(id: string): Promise<TodoDto>;
  rejectTodo(id: string): Promise<TodoDto>;
  editTodo(id: string, text: string): Promise<TodoDto>;
  acceptTodo(id: string): Promise<TodoDto>;
  reorderTodos(projectId: string, ids: string[]): Promise<TodoDto[]>;
  restoreTodos(rows: TodoDto[]): Promise<TodoDto[]>;
  /** セッションの状態を手で変える。status の null は Active に戻す。返り値は使わない（画面の正は session.upsert）。 */
  detachSpawn(id: string): Promise<unknown>;
  setSessionState(id: string, body: { status: SessionStatus | null; note?: string; returnOn?: string; returnTime?: string; onReminder?: import('@agent-hangar/shared').OnReminder; wakeOn?: WakeOn | null }): Promise<{ state: SessionStateDto; wake?: WakeResultDto }>;
  /** 提案を確定する。日を変えたときだけ returnOn を渡す。提案が無ければ 409 の一文で投げる。 */
  confirmSessionState(id: string, body: { returnOn?: string; returnTime?: string; onReminder?: import('@agent-hangar/shared').OnReminder; wakeOn?: WakeOn | null }): Promise<{ state: SessionStateDto; wake?: WakeResultDto }>;
  rejectSessionState(id: string): Promise<{ state: SessionStateDto }>;
  /** セッションを別のプロジェクトへ移す。移した後のセッションを返す。返り値は使わない（画面の正は session.upsert）。 */
  moveSession(id: string, projectId: string): Promise<SessionDto>;
  /** セッションを消す（本文を OS のゴミ箱へ移す）。実行中なら 409、ゴミ箱へ移せなければ 500 の一文で投げる。 */
  deleteSession(id: string): Promise<{ ok: true }>;
  /** 中断の群の「再開しない」（dismissed が真）と、その取り消し。新しい群を返す。 */
  dismissInterrupted(runIds: string[], dismissed: boolean): Promise<{ interrupted: InterruptedDto | null }>;
  /** 同じファイルの編集の「このファイルでは表示しない」。 */
  dismissOverlap(sessionId: string, other: string, paths: string[]): Promise<void>;
  /** device は、別の PC で再開したときの PC の名前。 */
  tryPausedSession(id: string): Promise<{ device?: string }>;
  createSchedule(input: ScheduleInput): Promise<unknown>;
  updateSchedule(id: string, patch: SchedulePatch): Promise<unknown>;
  deleteSchedule(id: string): Promise<unknown>;
  confirmSchedules(ids: string[]): Promise<unknown>;
  endedSchedules(month: string): Promise<{ schedules: ScheduleDto[] }>;
  deleteEndedSchedules(ids: string[]): Promise<unknown>;
  runSchedule(id: string): Promise<unknown>;
  /**
   * 予定の画面のイベント（#563）。
   * 結び付けの一覧（下書きを含む）と、担当する PR の印の下書き。
   */
  eventBindings(): Promise<{ bindings: EventBindingDto[] }>;
  prClaims(): Promise<{ claims: PrClaimDto[] }>;
  /**
   * 作成。
   * webhook を付けられなかったときは、200 で { hook: { status, message? } } が返り、何も作られない。
   */
  createEventBinding(input: EventCreateInput): Promise<EventSaveResultDto>;
  approveEventBinding(id: string): Promise<EventSaveResultDto>;
  deleteEventBinding(id: string): Promise<unknown>;
  answerPrClaim(op: 'approve' | 'reject', claim: { sessionId: string; repo: string; pr: number }): Promise<unknown>;
  /** 閉じている間に溜まって、選びを待つイベント（結び付けごと、古い順）。 */
  heldEvents(): Promise<{ held: HeldEventDto[] }>;
  /** 任せる（離席）の状態、切り替え、戻った印。 */
  away(): Promise<AwayDto>;
  setAway(on: boolean): Promise<AwayDto>;
  awayBack(): Promise<AwayDto>;
  /** 仮に進んだ質問（全件）と、見直しの答え。 */
  heldAsks(): Promise<HeldAskDto[]>;
  resolveHeldAsk(id: string, body: HeldResolveBody): Promise<unknown>;
  /**
   * 溜まったイベントの選びを送る。
   * 流すのは裏で進み、始めたところで返る。
   */
  runHeldEvents(choices: HeldChoiceDto[]): Promise<unknown>;
  /**
   * 外の webhook の URL（秘密を含む）。
   * 受け箱がまだ無いときは null。
   * 持たずに、見せる間だけ画面の中に置く。
   */
  eventHookUrl(id: string): Promise<{ url: string | null }>;
  /**
   * 外の webhook の URL を作り直す。
   * 付けられなかったときは 200 で { hook } が返る。
   */
  rotateEventUrl(id: string): Promise<{ ok: true } | { hook: { status: 'failed'; message?: string } }>;
  /** repo の webhook の状態。 */
  eventRepoHook(repo: string): Promise<{ hook: EventRepoHookDto }>;
  answerDeleteApproval(id: string, answer: 'approve' | 'reject' | 'dismiss'): Promise<unknown>;
  answerLaunchApproval(id: string, answer: import('@agent-hangar/shared').LaunchApprovalAnswer): Promise<unknown>;
  /** 自動で続行の束を閉じる。 */
  dismissLimitResume(id: string): Promise<unknown>;
  /** ほかの PC から保留した文の先頭を、ターンを中断して渡す。断り（保留が無い、確認が出ている）は ok: false で返る。 */
  rushPeerQueue(sessionId: string): Promise<unknown>;
  /** この PC の会話の質問に答える（POST /api/sessions/:id/ask/answer）。断りは ok: false で返る。 */
  answerLocalAsk(sessionId: string, body: { askId: string; keys: string[]; text?: string }): Promise<import('./localAsk.ts').LocalAskAnswerResult>;
  /** 開いたセッションを既読にする（未読の数を 0 にする）。 */
  markSeen(sessionId: string): Promise<void>;
  /** いま前に出して見ている会話を送る（null は見ていない）。client は画面ごとの鍵。古いサーバでは 404 になるだけで、呼ぶ側は捨てる。 */
  viewing?(client: string, sessionId: string | null): Promise<void>;
  markUnread(sessionId: string): Promise<void>;
  /** フォルダの信頼の確認へ答える。確認の askId を取り直し、key（Yes が 1、No が 2）を送る。確認が無い、断られたときは投げる。 */
  setPinned(sessionId: string, pinned: boolean): Promise<void>;
  setMuted(sessionId: string, muted: boolean): Promise<void>;
  setSnoozed(sessionId: string, snoozed: boolean): Promise<void>;
  setHidden(sessionId: string, hidden: boolean): Promise<void>;
  launchSettings(sessionId: string): Promise<SessionLaunchSettingsDto>;
  /** プロジェクトの指示とメモリ。あるファイルだけが来る。 */
  instructions(projectId: string): Promise<InstructionsDto>;
  /** 指示とメモリのファイルをエディタで開く。無いファイルは作らず、404 の一文で投げる。 */
  openInstruction(projectId: string, kind: InstructionFileKind, once?: KnownEditorId): Promise<void>;
  /** セットアップのすゝめのコピーの場所、版、ハッシュ、貼る一言。 */
  setupGuide(): Promise<SetupGuideDto>;
  /** コピーしたセットアップのすゝめをエディタで開く。エディタが見つからなければ EditorMissingApiError で投げる。 */
  openSetupGuide(once?: KnownEditorId): Promise<void>;
  addArtifact(projectId: string, url: string): Promise<ArtifactDto>;
  openArtifact(id: string): Promise<void>;
  openArtifactEditor(id: string, once?: KnownEditorId): Promise<void>;
  promote(sessionId: string, body: { name: string; gitInit: boolean; moveFiles: boolean; parent?: string }): Promise<PromoteResultDto>;
  /** 202 と { accepted } が返るが、本文は使わない。結果は summary.pending と summary.updated で到着する。 */
  regenerateSummary(sessionId: string): Promise<void>;
  testSummarizer(): Promise<SummarizerTestDto>;
  // ここから下はクラウド同期（フェーズ 4）である。
  /** 設定の「使用量と費用」。refresh なら取り直す（サーバは一時停止の間は取りに行かず最後の値を返す）。 */
  syncUsage(refresh: boolean): Promise<CloudUsageDto | null>;
  syncNow(): Promise<SyncStatusBody>;
  syncPause(paused: boolean): Promise<SyncStatusBody>;
  /** ウィンドウが前面に来たことをサーバに伝えて pull を促す。サーバ側で間引く。 */
  syncFocus(): Promise<void>;
  resumeHere(sessionId: string, overwrite: boolean): Promise<LaunchResultDto>;
  /** 「この PC で再開」の確認に出すもの。 */
  resumeHerePlan(sessionId: string): Promise<ResumeHerePlanDto>;
  /** ほかの PC で動く会話の引き継ぎ。start は停止を頼む（force は応答のない接続先を頼まずに引き継ぐ）、extend は打ち切りを延ばす、cancel は取り下げる。応答の段は takeover.update と同じ形。 */
  takeoverStart(sessionId: string, force: boolean): Promise<TakeoverDto>;
  takeoverExtend(sessionId: string): Promise<TakeoverDto>;
  takeoverCancel(sessionId: string): Promise<void>;
  /**
   * 参加済みの PC で「PC を追加」（/api/sync/join-codes）。どれも承認の状態（JoinApproverState）を返す。
   * 参加コードの平文を返すのはこの PC の画面のためだけで、同期を設定していなければ 404 で断られる。
   */
  joinCodeCurrent(): Promise<JoinApproverState>;
  joinCodeIssue(): Promise<JoinApproverState>;
  joinCodeApprove(): Promise<JoinApproverState>;
  joinCodeReject(): Promise<JoinApproverState>;
  joinCodeClose(): Promise<JoinApproverState>;
  /**
   * 設定の「リカバリーキーを再発行」（/api/sync/recovery-key）。
   * reissue は新しいリカバリーキーの 4 行と下書きの ID を返し、まだ何も差し替えない。
   * confirm に末尾 4 文字を渡し、合えば名簿と keybox を差し替える。違えば 400、下書きが無ければ 409 で、サーバーの文で投げる。
   */
  recoveryKeyReissue(): Promise<RecoveryKeyDraftDto>;
  recoveryKeyConfirm(draftId: string, tail: string): Promise<void>;
  /** Worker の PC の一覧（参加日、解除日、最後に同期した IP と場所）。解除と参加の口は HTTP に無い（Rust 側の命令だけ）。 */
  cloudDevices(): Promise<CloudDevicesDto>;
  /** スマホを接続する QR。押すたびに新しい券を取る。中身にスマホ用の暗号鍵が入るので、QR と「文字列をコピー」にだけ使う。 */
  mobilePairing(): Promise<MobilePairingDto>;
  /** QR を出している間の見回り。その券で接続し、PC が keybox を置き終えたスマホ。サーバーは Worker に問い合わせない。 */
  mobilePaired(pairId: string): Promise<MobilePairedDto>;
  // 設定の同期（作り直した実装）。同期を組んでいない端末のサーバは 404 を返す。読む経路はどれも ~/.claude に触れず、書くのは hangar の保存先の指示書だけである。
  configSyncState(): Promise<ConfigSyncDto>;
  configOutgoing(): Promise<ConfigOutgoingDto>;
  configInbox(): Promise<ConfigInboxDto>;
  configConflicts(): Promise<ConfigConflictDto[]>;
  configUnsent(): Promise<ConfigUnsentDto>;
  configBackups(): Promise<ConfigBackupsDto>;
  /** 送らなかった項目を、それでも送る。更新後の一覧を返す。 */
  configSendUnsent(id: string): Promise<ConfigUnsentDto>;
  /** 承認した項目を適用の指示書にする。前の指示書は置き換わる。 */
  configPutOrder(entries: ConfigApplyOrderEntryIn[]): Promise<ConfigApplyOrderDto>;
  configDeleteOrder(): Promise<void>;
  /** 自動で入った適用の履歴を、見たことにする（POST /api/config-sync/history/seen）。 */
  configHistorySeen(): Promise<void>;
  // 会話の保持期間。書き込みは下見の指紋を添え、ほかで変わっていたら 409 で断られる。
  /** RAM の使用量（GET /api/ram）と、hangar が起動したものを止める口（POST /api/ram/stop）。止めたあとの snapshot を返す。 */
  ram(): Promise<RamSnapshot>;
  stopRam(id: string): Promise<RamSnapshot>;
  retention(): Promise<RetentionDto>;
  retentionPreview(days: number): Promise<RetentionPreviewDto>;
  writeRetention(days: number, baseSha256: string): Promise<RetentionDto>;
  // Claude Code のアカウント。AccountsDto を返すものは、画面へは accounts.update と同じ道で入れる。
  accounts(): Promise<AccountsDto>;
  setCurrentAccount(id: string): Promise<AccountsDto>;
  /** セッションを別のアカウントで再開する。サーバがいまのアカウントも変える。断る理由は 409 と 400 の一文で投げる。 */
  switchAccount(sessionId: string, accountId: string): Promise<LaunchResultDto>;
  /** dir は画面で打ったままの場所（~/ も可）。null ならサーバが名前から決める。 */
  addAccount(name: string, dir: string | null): Promise<AccountsDto>;
  /** アカウントを足す前の確かめ。何も作らない。 */
  previewAccountDir(name: string, dir: string): Promise<AccountDirPreviewDto>;
  /** 設定の「Claude Code の指示 / MCP を渡す」の下に出す、入にしたら何を渡すかの一覧。 */
  sharePreview(agent: SharePreviewAgent): Promise<SharePreviewDto>;
  updateAccount(id: string, patch: { name?: string; color?: string }): Promise<AccountsDto>;
  removeAccount(id: string): Promise<AccountsDto>;
  /** 202 が返るが、本文は使わない。ログインの進みは accounts.update で到着する。 */
  loginAccount(id: string): Promise<void>;
  cancelAccountLogin(id: string): Promise<AccountsDto>;
  /** 設定のログインの画面に認証コードを送る。画面が url のコード入力の画面でなければ 409。 */
  submitAccountLoginCode(id: string, code: string, url: string): Promise<AccountsDto>;
  /** 別の PC のアカウントのログインの頼み（開始、コード、中止）。断りも 200 の答えで返る。 */
  peerAccountLogin(body: PeerLoginBody): Promise<PeerLoginOutcomeDto>;
  refreshAccount(id: string): Promise<AccountsDto>;
  // Codex のアカウント（/api/codex/accounts）。形は Claude のものと同じで、AccountsDto.codex に入る。
  codexAccounts(): Promise<AgentAccountsDto>;
  setCurrentCodexAccount(id: string): Promise<AccountsDto>;
  addCodexAccount(name: string, dir: string | null): Promise<AccountsDto>;
  previewCodexAccountDir(name: string, dir: string): Promise<AccountDirPreviewDto>;
  updateCodexAccount(id: string, patch: { name?: string; color?: string }): Promise<AccountsDto>;
  removeCodexAccount(id: string): Promise<AccountsDto>;
  /** 202 が返る。進みは accounts.update で到着する。method の既定は browser。 */
  loginCodexAccount(id: string, method?: 'browser' | 'deviceCode'): Promise<void>;
  cancelCodexAccountLogin(id: string): Promise<AccountsDto>;
  refreshCodexAccount(id: string): Promise<AccountsDto>;
  /** 中身が違うファイルの衝突（AccountDto.linkConflicts）の両側の中身。agent の経路は /api/accounts か /api/codex/accounts。 */
  linkConflicts(agent: 'claude-code' | 'codex', accountId: string): Promise<LinkConflictsDto>;
  /** 選んだとおりに直す。選ばなかった側は .bak-hangar-日時 に退避される。 */
  repairLinkConflicts(agent: 'claude-code' | 'codex', accountId: string, entries: { name: string; keep: 'mine' | 'shared' }[]): Promise<AccountsDto>;
};

/** 相対 URL の `/api/...` を叩く薄いクライアント。
 * 失敗はサーバの `{ error }` を、無ければ `${status} ${path}` を Error にする。
 */
export function createApi(fetchFn: typeof fetch = (...a) => fetch(...a)): ApiClient {
  async function call<T>(path: string, init?: RequestInit): Promise<T> {
    const r = await fetchFn(path, { ...init, headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) } });
    if (!r.ok) {
      // サーバが { error } を返せばその理由を、無ければ状態番号と経路を投げる。
      // 応答の本文は 1 度しか読めないので、読み取りはこの 1 回だけにする。
      const body = (await r.json().catch(() => null)) as { error?: string; localSize?: number; remoteSize?: number } | null;
      // 「この PC で再開」の 409 だけは、確認ダイアログを出すために型の付いた失敗にする。
      if (r.status === 409 && body?.error === 'local_smaller') throw new ApiConflictError(body as ResumeHereConflictDto);
      if (r.status === 409 && body?.error === 'retention_conflict') throw new RetentionConflictApiError();
      if (r.status === 409 && (body as { code?: unknown } | null)?.code === 'editor_missing') throw new EditorMissingApiError(body as unknown as EditorMissingDto);
      if (r.status === 409 && (body as { code?: unknown } | null)?.code === 'project_same_folder') throw new ProjectSameFolderApiError(body as unknown as ProjectSameFolderDto);
      if (r.status === 409 && (body as { code?: unknown } | null)?.code === 'stray_process') throw new StrayProcessApiError(body as unknown as StrayProcessDto);
      if (r.status === 409 && (body as { code?: unknown } | null)?.code === 'project_nested') throw new ProjectNestedApiError(body as unknown as ProjectNestedDto);
      if (r.status === 400 && (body as { code?: unknown } | null)?.code === 'account_link_conflict') throw new AccountLinkConflictApiError(body as unknown as AccountLinkConflictDto);
      const message = body?.error ?? `${r.status} ${path}`;
      const code = (body as { code?: unknown } | null)?.code;
      if (r.status === 409 && code === LAUNCH_PREP_ASK_CODE) throw new LaunchPrepAskApiError(message);
      if (code === LAUNCH_PREP_CANCELLED_CODE) throw new LaunchPrepCancelledApiError(message);
      if (r.status === 404) throw new ApiNotFoundError(message);
      throw new ApiStatusError(message, r.status);
    }
    if (r.status === 202 || r.status === 204) return undefined as T;
    return (await r.json()) as T;
  }
  const qs = (o: Record<string, unknown>) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v)); const s = p.toString(); return s ? `?${s}` : ''; };
  const post = <T>(path: string, body?: unknown) => call<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });
  return {
    bootstrap: () => call('/api/bootstrap'),
    events: (sessionId, q) => call(`/api/sessions/${sessionId}/events${qs({ latest: q.latest ? 1 : undefined, before: q.beforeSeq, fromSeq: q.fromSeq, agentId: q.agentId })}`),
    subagents: (sessionId) => call(`/api/sessions/${sessionId}/subagents`),
    live: (sessionId) => call(`/api/sessions/${sessionId}/live`),
    sessionFiles: (sessionId) => call(`/api/sessions/${sessionId}/files`),
    gitSessions: (ids) => post('/api/git/sessions', { ids }),
    sessionChanges: (sessionId) => call(`/api/sessions/${sessionId}/changes`),
    resolveLocalPaths: (sessionId, paths) => post(`/api/sessions/${sessionId}/local-paths`, { paths }),
    openLocalPath: (sessionId, path, mode, withApp) => post(`/api/sessions/${sessionId}/open-path`, { path, mode, ...(withApp ? { with: withApp } : {}) }),
    openTargets: (sessionId, path) => post(`/api/sessions/${sessionId}/open-targets`, { path }),
    sessionDiff: (sessionId, file) => call(`/api/sessions/${sessionId}/diff${qs({ file })}`),
    sessionEdits: (sessionId, file) => call(`/api/sessions/${sessionId}/edits${qs({ file })}`),
    projectGit: (projectId) => call(`/api/projects/${projectId}/git`),
    headless: (projectId, limit, offset) => call(`/api/sessions/headless${qs({ projectId, limit, offset })}`),
    search: (params) => call(`/api/search${qs(params)}`),
    setProjectStatus: (id, status) => call(`/api/projects/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) }),
    renameProject: (id, name) => call(`/api/projects/${id}`, { method: 'PATCH', body: JSON.stringify({ name }) }),
    resolveProject: (id, action) => call(`/api/projects/${id}/resolve`, { method: 'POST', body: JSON.stringify(action) }),
    candidates: (id, name) => call(`/api/projects/${id}/candidates${qs({ name })}`),
    promptCommands: (projectId) => call<{ commands: PromptCommandDto[] }>(`/api/prompt/commands${qs({ projectId })}`).then((r) => r.commands),
    promptFiles: (projectId, query) => call<{ files: string[] }>(`/api/prompt/files${qs({ projectId, q: query })}`).then((r) => r.files),
    // 本文はそのまま送る。サーバが通すのは application/octet-stream だけなので、call の既定の種類を上書きする。
    // 送りきれないまま止まると「送っています」の通知カードが残り、起動もできなくなる。60 秒で打ち切って、ふつうの失敗として知らせる。
    uploadDrop: (file, name) => call(`/api/drops${qs({ name })}`, { method: 'POST', body: file, headers: { 'content-type': 'application/octet-stream' }, signal: AbortSignal.timeout(60_000) }),
    existingDrops: (paths) => post<{ paths: string[] }>('/api/drops/existing', { paths }).then((r) => r.paths),
    updateSettings: (patch) => call('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) }),
    rebuildIndex: () => post('/api/index/rebuild'),
    launch: (params) => post('/api/runs', params),
    cancelPrep: (key) => call(`/api/runs/prep/${encodeURIComponent(key)}`, { method: 'DELETE' }),
    prepareModels: (sessionId, prepKey) => post(`/api/sessions/${sessionId}/local-models`, { prepKey }),
    resume: (sessionId, stray, prepKey) => post(`/api/sessions/${sessionId}/resume`, stray || prepKey ? { ...(stray ? { stray } : {}), ...(prepKey ? { prepKey } : {}) } : undefined),
    attach: (sessionId) => post(`/api/sessions/${sessionId}/attach`),
    adopt: (sessionId) => post(`/api/sessions/${sessionId}/adopt`),
    killRun: (runId) => call(`/api/runs/${runId}`, { method: 'DELETE' }),
    openTab: (runId) => post(`/api/runs/${runId}/tabs`),
    closeTab: (runId, tabId) => call(`/api/runs/${runId}/tabs/${tabId}`, { method: 'DELETE' }),
    openTerminalApp: (runId, tabId) => post(`/api/runs/${runId}/open-terminal`, tabId ? { tabId } : {}),
    jumpToPrompt: (runId, body) => post(`/api/runs/${runId}/jump`, body),
    leaveTranscript: (runId) => post(`/api/runs/${runId}/leave-transcript`),
    openEditor: (sessionId, file, opts) => post(`/api/sessions/${sessionId}/open-editor`, file === undefined && !opts?.once ? undefined : { ...(file !== undefined ? { file } : {}), ...(opts?.line !== undefined ? { line: opts.line } : {}), ...(opts?.once ? { once: opts.once } : {}) }),
    projectOpenEditor: (projectId, once) => post(`/api/projects/${projectId}/open-editor`, once ? { once } : undefined),
    editors: () => call('/api/editors'),
    testEditor: () => post('/api/editor/test'),
    projectOpenTerminal: (projectId) => post(`/api/projects/${projectId}/open-terminal`),
    createProject: (place) => post('/api/projects', place),
    inspectFolder: (path, name) => call(`/api/workspace/inspect${qs({ path, name })}`),
    workspaceDirs: () => call('/api/workspace/dirs'),
    folderCandidates: () => call('/api/workspace/candidates'),
    workspaceChildren: (parent) => call(`/api/workspace/children${qs({ parent })}`),
    registerFolders: (items) => post('/api/workspace/register', { items }),
    usageAggregate: (days) => call(`/api/usage/aggregate${qs({ days })}`),
    statusline: () => call('/api/statusline'),
    shellHook: () => call('/api/shell-hook'),
    readiness: () => call('/api/readiness'),
    recheckMux: () => post('/api/readiness/mux'),
    compat: () => call('/api/compat'),
    opencodeStatus: () => call('/api/opencode/status'),
    codexStatus: () => call('/api/codex/status'),
    codexOptions: (refresh) => call(`/api/codex/options${qs({ refresh: refresh ? '1' : null })}`),
    peers: () => call('/api/peers'),
    peerChatOpen: (sessionId, viewer, after) => call(`/api/sessions/${encodeURIComponent(sessionId)}/peer-chat?viewer=${encodeURIComponent(viewer)}&after=${encodeURIComponent(after)}`),
    peerChatOp: (sessionId, body) => post(`/api/sessions/${encodeURIComponent(sessionId)}/peer-chat/ops`, body),
    orchestratorApprovals: () => call('/api/orchestrator/approvals'),
    orchestratorSend: (text, origin) => post('/api/orchestrator/send', { text, ...(origin !== undefined ? { origin } : {}) }),
    orchestratorState: () => call('/api/orchestrator/state'),
    orchestratorControl: (op) => post(`/api/orchestrator/${op}`, {}),
    voice: () => call('/api/voice'),
    voiceHold: (on) => post('/api/voice/hold', { on }),
    voiceToggle: (on) => post('/api/voice/toggle', { on }),
    voiceSpeak: (id, text) => post('/api/voice/speak', { id, text }),
    translate: (text) => post<TranslateResultDto>('/api/translate', { text }),
    translateSetup: (op) => post<TranslateSetupDto>(op === 'start' ? '/api/translate/setup' : '/api/translate/setup/cancel'),
    voiceStop: () => post('/api/voice/stop'),
    voiceVoices: () => call('/api/voice/voices'),
    voicePreview: (voice, speed) => post('/api/voice/preview', { voice, speed }),
    voiceEngine: (source) => post('/api/voice/engine', { source }),
    peerLaunch: (body) => post('/api/peer-launch', body),
    peerStop: (sessionId) => post('/api/peer-stop', { sessionId }),
    openRemoteTab: (sessionId) => post(`/api/sessions/${encodeURIComponent(sessionId)}/remote-tabs`),
    closeRemoteTab: (tabId) => call(`/api/remote-tabs/${encodeURIComponent(tabId)}`, { method: 'DELETE' }),
    putSshHost: (deviceId, host) => call(`/api/devices/${encodeURIComponent(deviceId)}/ssh-host`, { method: 'PUT', body: JSON.stringify({ host }) }),
    opencodeOptions: (dir, refresh) => call(`/api/opencode/options${qs({ dir, refresh: refresh ? '1' : null })}`),
    opencodeProviders: () => call('/api/opencode/providers'),
    opencodeProviderKey: (id, key) => post(`/api/opencode/providers/${encodeURIComponent(id)}/key`, { key }),
    opencodeProviderDisconnect: (id) => call(`/api/opencode/providers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    opencodeProviderModel: (id, model) => post(`/api/opencode/providers/${encodeURIComponent(id)}/models`, { model }),
    opencodeCustomProvider: (body) => post('/api/opencode/custom-providers', body),
    opencodeLogin: (id, method) => post(`/api/opencode/providers/${encodeURIComponent(id)}/login`, { method }),
    opencodeLoginStatus: (id, attemptId) => call(`/api/opencode/providers/${encodeURIComponent(id)}/login/${encodeURIComponent(attemptId)}`),
    opencodeLoginComplete: (id, attemptId, code) => post(`/api/opencode/providers/${encodeURIComponent(id)}/login/${encodeURIComponent(attemptId)}/complete`, { code }),
    opencodeLoginCancel: (id, attemptId) => call(`/api/opencode/providers/${encodeURIComponent(id)}/login/${encodeURIComponent(attemptId)}`, { method: 'DELETE' }),
    addTodo: (projectId, text) => post(`/api/projects/${projectId}/todos`, { text }),
    setTodoDone: (id, done) => call(`/api/todos/${id}`, { method: 'PATCH', body: JSON.stringify({ done }) }),
    removeTodo: (id) => call(`/api/todos/${id}`, { method: 'DELETE' }),
    confirmTodo: (id) => post(`/api/todos/${id}/confirm`),
    rejectTodo: (id) => post(`/api/todos/${id}/reject`),
    editTodo: (id, text) => call(`/api/todos/${id}`, { method: 'PATCH', body: JSON.stringify({ text }) }),
    acceptTodo: (id) => post(`/api/todos/${id}/accept`),
    reorderTodos: (projectId, ids) => post(`/api/projects/${projectId}/todos/order`, { ids }),
    restoreTodos: (rows) => post('/api/todos/restore', { todos: rows }),
    detachSpawn: (id) => call(`/api/sessions/${id}/spawn`, { method: 'DELETE' }),
    setSessionState: (id, body) => call(`/api/sessions/${id}/state`, { method: 'PUT', body: JSON.stringify(body) }),
    confirmSessionState: (id, body) => post(`/api/sessions/${id}/state/confirm`, body),
    rejectSessionState: (id) => post(`/api/sessions/${id}/state/reject`),
    moveSession: (id, projectId) => call(`/api/sessions/${id}/project`, { method: 'PUT', body: JSON.stringify({ projectId }) }),
    deleteSession: (id) => call(`/api/sessions/${id}`, { method: 'DELETE' }),
    dismissInterrupted: (runIds, dismissed) => post('/api/interrupted/dismiss', { runIds, dismissed }),
    tryPausedSession: (id) => post(`/api/sessions/${encodeURIComponent(id)}/try-now`),
    createSchedule: (input) => post('/api/schedules', input),
    updateSchedule: (id, patch) => call(`/api/schedules/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
    deleteSchedule: (id) => call(`/api/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    confirmSchedules: (ids) => post('/api/schedules/confirm', { ids }),
    endedSchedules: (month) => call(`/api/schedules/ended?month=${encodeURIComponent(month)}`),
    deleteEndedSchedules: (ids) => post('/api/schedules/ended/delete', { ids }),
    runSchedule: (id) => post(`/api/schedules/${encodeURIComponent(id)}/run`),
    eventBindings: () => call('/api/events/bindings'),
    prClaims: () => call('/api/events/pr-claims'),
    createEventBinding: (input) => post('/api/events/bindings', input),
    approveEventBinding: (id) => call(`/api/events/bindings/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ state: 'active' }) }),
    deleteEventBinding: (id) => call(`/api/events/bindings/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    answerPrClaim: (op, claim) => post(`/api/events/pr-claims/${op}`, claim),
    heldEvents: () => call('/api/events/held'),
    away: () => call('/api/away'),
    setAway: (on) => post('/api/away', { on }),
    awayBack: () => post('/api/away/back'),
    heldAsks: () => call('/api/held'),
    resolveHeldAsk: (id, body) => post(`/api/held/${encodeURIComponent(id)}`, body),
    runHeldEvents: (choices) => post('/api/events/held/run', { choices }),
    eventHookUrl: (id) => call(`/api/events/bindings/${encodeURIComponent(id)}/hook-url`),
    rotateEventUrl: (id) => post(`/api/events/bindings/${encodeURIComponent(id)}/rotate-url`),
    eventRepoHook: (repo) => call(`/api/events/repo-hook/${repo.split('/').map(encodeURIComponent).join('/')}`),
    dismissLimitResume: (id) => post(`/api/limit-resumes/${encodeURIComponent(id)}/dismiss`),
    answerDeleteApproval: (id, answer) => post(`/api/delete-approvals/${encodeURIComponent(id)}/${answer}`),
    answerLaunchApproval: (id, answer) => post(`/api/launch-approvals/${encodeURIComponent(id)}/answer`, answer),
    answerLocalAsk: (sessionId, body) => post(`/api/sessions/${encodeURIComponent(sessionId)}/ask/answer`, body),
    rushPeerQueue: (sessionId) => post(`/api/sessions/${encodeURIComponent(sessionId)}/peer-queue/rush`),
    dismissOverlap: (sessionId, other, paths) => post(`/api/sessions/${sessionId}/overlap/dismiss`, { with: other, paths }),
    markSeen: (sessionId) => post(`/api/sessions/${sessionId}/seen`, {}),
    viewing: (client, sessionId) => post('/api/viewing', { client, sessionId }),
    markUnread: (sessionId) => post(`/api/sessions/${sessionId}/unread`, {}),
    setPinned: (sessionId, pinned) => post(`/api/sessions/${sessionId}/pin`, { pinned }),
    setMuted: (sessionId, muted) => post(`/api/sessions/${sessionId}/mute`, { muted }),
    setSnoozed: (sessionId, snoozed) => post(`/api/sessions/${sessionId}/snooze`, { snoozed }),
    setHidden: (sessionId, hidden) => post(`/api/sessions/${sessionId}/hide`, { hidden }),
    launchSettings: (sessionId) => call(`/api/sessions/${sessionId}/launch-settings`),
    instructions: (projectId) => call(`/api/projects/${projectId}/instructions`),
    openInstruction: (projectId, kind, once) => post(`/api/projects/${projectId}/instructions/open`, { kind, ...(once ? { once } : {}) }),
    setupGuide: () => call('/api/setup-guide'),
    openSetupGuide: (once) => post('/api/setup-guide/open', once ? { once } : undefined),
    addArtifact: (projectId, url) => post(`/api/projects/${projectId}/artifacts`, { url }),
    openArtifact: (id) => post(`/api/artifacts/${id}/open`),
    openArtifactEditor: (id, once) => post(`/api/artifacts/${id}/open-editor`, once ? { once } : undefined),
    promote: (sessionId, body) => post(`/api/sessions/${sessionId}/promote`, body),
    regenerateSummary: (sessionId) => post(`/api/sessions/${sessionId}/summarize`),
    testSummarizer: () => post('/api/summarizer/test'),
    syncUsage: (refresh) => call(refresh ? '/api/sync/usage?refresh=1' : '/api/sync/usage'),
    syncNow: () => post('/api/sync/now'),
    syncPause: (paused) => post('/api/sync/pause', { paused }),
    syncFocus: () => post('/api/sync/focus'),
    resumeHere: (sessionId, overwrite) => post(`/api/sessions/${sessionId}/resume-here`, { overwrite }),
    resumeHerePlan: (sessionId) => call(`/api/sessions/${sessionId}/resume-here`),
    takeoverStart: (sessionId, force) => post(`/api/sessions/${sessionId}/takeover`, { force }),
    takeoverExtend: (sessionId) => post(`/api/sessions/${sessionId}/takeover/extend`),
    takeoverCancel: (sessionId) => call(`/api/sessions/${sessionId}/takeover`, { method: 'DELETE' }),
    joinCodeCurrent: () => call('/api/sync/join-codes/current'),
    joinCodeIssue: () => post('/api/sync/join-codes'),
    joinCodeApprove: () => post('/api/sync/join-codes/current/approve'),
    joinCodeReject: () => post('/api/sync/join-codes/current/reject'),
    joinCodeClose: () => call('/api/sync/join-codes/current', { method: 'DELETE' }),
    recoveryKeyReissue: () => post('/api/sync/recovery-key/reissue'),
    recoveryKeyConfirm: async (draftId, tail) => { await post('/api/sync/recovery-key/confirm', { draftId, tail }); },
    cloudDevices: () => call('/api/sync/cloud-devices'),
    mobilePairing: () => post('/api/sync/mobile-pairing'),
    mobilePaired: (pairId) => call(`/api/sync/mobile-pairing/${encodeURIComponent(pairId)}`),
    configSyncState: () => call('/api/config-sync'),
    configOutgoing: () => call('/api/config-sync/outgoing'),
    configInbox: () => call('/api/config-sync/inbox'),
    configConflicts: () => call('/api/config-sync/conflicts'),
    configUnsent: () => call('/api/config-sync/unsent'),
    configBackups: () => call('/api/config-sync/backups'),
    configSendUnsent: (id) => post(`/api/config-sync/unsent/${encodeURIComponent(id)}/send`),
    configPutOrder: (items) => call('/api/config-sync/apply-order', { method: 'PUT', body: JSON.stringify({ items }) }),
    configDeleteOrder: () => call('/api/config-sync/apply-order', { method: 'DELETE' }),
    configHistorySeen: () => call('/api/config-sync/history/seen', { method: 'POST' }),
    ram: () => call('/api/ram'),
    stopRam: (id) => post('/api/ram/stop', { id }),
    retention: () => call('/api/retention'),
    retentionPreview: (days) => post('/api/retention/preview', { days }),
    writeRetention: (days, baseSha256) => call('/api/retention', { method: 'PUT', body: JSON.stringify({ days, baseSha256 }) }),
    accounts: () => call('/api/accounts'),
    setCurrentAccount: (id) => call('/api/accounts/current', { method: 'PUT', body: JSON.stringify({ id }) }),
    switchAccount: (sessionId, accountId) => post(`/api/sessions/${sessionId}/switch-account`, { account: accountId }),
    addAccount: (name, dir) => post('/api/accounts', dir === null ? { name } : { name, dir }),
    sharePreview: (agent) => call(`/api/share/preview?agent=${agent}`),
    previewAccountDir: (name, dir) => call(`/api/accounts/preview?${new URLSearchParams({ name, dir }).toString()}`),
    updateAccount: (id, patch) => call(`/api/accounts/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
    removeAccount: (id) => call(`/api/accounts/${id}`, { method: 'DELETE' }),
    loginAccount: (id) => post(`/api/accounts/${id}/login`),
    cancelAccountLogin: (id) => post(`/api/accounts/${id}/login/cancel`),
    submitAccountLoginCode: (id, code, url) => post(`/api/accounts/${id}/login/code`, { code, url }),
    peerAccountLogin: (body) => post('/api/peer/account-login', body),
    refreshAccount: (id) => post(`/api/accounts/${id}/refresh`),
    codexAccounts: () => call('/api/codex/accounts'),
    setCurrentCodexAccount: (id) => call('/api/codex/accounts/current', { method: 'PUT', body: JSON.stringify({ id }) }),
    addCodexAccount: (name, dir) => post('/api/codex/accounts', dir === null ? { name } : { name, dir }),
    previewCodexAccountDir: (name, dir) => call(`/api/codex/accounts/preview?${new URLSearchParams({ name, dir }).toString()}`),
    updateCodexAccount: (id, patch) => call(`/api/codex/accounts/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
    removeCodexAccount: (id) => call(`/api/codex/accounts/${id}`, { method: 'DELETE' }),
    loginCodexAccount: (id, method) => post(`/api/codex/accounts/${id}/login`, method ? { method } : undefined),
    cancelCodexAccountLogin: (id) => post(`/api/codex/accounts/${id}/login/cancel`),
    refreshCodexAccount: (id) => post(`/api/codex/accounts/${id}/refresh`),
    linkConflicts: (agent, id) => call(`/api/${agent === 'codex' ? 'codex/' : ''}accounts/${id}/link-conflicts`),
    repairLinkConflicts: (agent, id, entries) => post(`/api/${agent === 'codex' ? 'codex/' : ''}accounts/${id}/link-conflicts`, { entries }),
  };
}
