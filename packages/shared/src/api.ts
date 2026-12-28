import type { ScheduleDto, ScheduleMonth } from './schedule.ts';
import type { AgentKind } from './agents.ts';
import type { CompatSummaryDto } from './claudeCompat.ts';
import type { LiveFilter } from './liveFilter.ts';
import type { StepKind } from './steps.ts';
import type { TranscriptEvent } from './transcript.ts';
import type { SessionStateDto, SessionStatus } from './sessionState.ts';
import type { StopReason } from './stopReason.ts';

export type ProjectStatus = 'active' | 'paused' | 'done' | 'archived';
export type LiveStatus = 'busy' | 'idle' | 'waiting';
export type SummaryState = 'in_progress' | 'done' | 'blocked' | 'abandoned';
export type SummarySource = 'baseline' | 'in_session' | 'post_hoc';
/**
 * この PC で場所が無いプロジェクトの内訳（設計書 2.11.5）。
 * missing は、この PC に場所を持っていたが消えたもの（ルートの行が未解決）で、前のパスはこの PC のものである。ホームのバナーの件数に数える。
 * elsewhere は、この PC に場所を持ったことが無いもの（他の PC から受信しただけ）で、前のパスと PC の名前は他の PC のものである。バナーの件数には数えない。
 * 前のパスと PC の名前は、分からなければ null である。
 */
export type ProjectUnresolvedDto = { kind: 'missing' | 'elsewhere'; previousPath: string | null; deviceName: string | null };
/**
 * sameFolder は、この PC で同じフォルダを場所にしている別のプロジェクト（残す方）。このプロジェクトはそちらへまとめる方である。
 * 直す前の版の「場所を再指定」が重複を見なかった残りで、ホームのバナーとプロジェクトの画面から、まとめる確認を開く。無ければ null で、古いサーバは付けない。
 */
export type ProjectSameFolderRef = { projectId: string; name: string };
export type ProjectDto = { id: string; name: string; status: ProjectStatus; isScratch: boolean; path: string | null; resolved: boolean; lastActivityAt: number | null; runningCount: number; openTodoCount: number; updatedAt: number; unresolved?: ProjectUnresolvedDto | null; sameFolder?: ProjectSameFolderRef | null };
export type SessionStatsDto = { turns: number; model: string | null; effort: string | null; filesChanged: number; prUrl: string | null; inputTokens: number; outputTokens: number; contextPercent: number | null; costUsd: number | null;
  /** コンテキストウィンドウの大きさ（トークン）。statusline が送った値、無ければ記録のモデルから引いた値。分からなければ null。項目を知らない古いサーバは送らない。 */
  contextSize?: number | null;
  /** 文脈の量（トークン、最後の値）。statusline の値（session_live_stats.context_used）を先に使い、無ければ記録から出した値（session_stats.context_tokens）。止まった会話と別 PC の会話でも載る。項目を知らない古いサーバは送らない。 */
  contextTokens?: number | null };
/** sourceId は書いた要約器の id。source_id を持たない古い行と、要約器を通さない要約では null になる。 */
export type SessionSummaryDto = { title: string; oneLiner: string; body: string; state: SummaryState; nextSteps: string[]; source: SummarySource; sourceId: string | null; sourceModel: string | null; basedOnTurns: number; updatedAt: number };
/**
 * Claude のレジストリ（~/.claude/sessions/<pid>.json）の 1 件。
 * background は Claude のバックグラウンドのサービスが持つセッションにだけ付く。jobId は `claude attach` に渡す短い id である。
 * procStart はそのプロセスの起動時刻（UTC の ps の lstart の書式）。pid の使い回しを見分けるのに使う。古い Claude は書かない。
 * entrypoint は claude を起動したもの。ターミナルの CLI は cli、VS Code の拡張は claude-vscode になる。
 * aside は、本体は入力を受け付けていて、裏の作業だけが動いていることの印（LiveAsideDto）。無ければ付かない。
 * noTurn は、作業中なのに、前のターンが終わってから本文に指示、知らせ、返答が無いことの印（server の live/aside.ts）。無ければ付かない。
 * Claude Code が休み中に自動で圧縮している間（idleCompaction、約 30 秒）がこれに当たる。新しいターンの始まりにも、本文が索引に載るまでの一瞬だけ付く。
 * statusAt は動きが最後に変わった時刻（登録の statusUpdatedAt、ミリ秒）。裏だけかを決めるのに使う（server の live/aside.ts）。古い Claude は書かない。
 * address は SendMessage の宛先（ListAgents の名前）。名前が重なるときだけ `名前 [ref]` にする。名前の無い登録には付かない。
 * agent は Claude Code 以外のエージェントの行にだけ付く（opencode は serve の出来事の流れから組む。server の provider/opencode/live.ts）。Claude の行には付けないので、無ければ Claude Code である。
 * opencode の行の pid は serve の pid である。
 */
export type LiveSessionDto = { sessionId: string; status: LiveStatus; name: string | null; nameSource: string | null; cwd: string; pid: number; address?: string; background?: { jobId: string }; procStart?: string; entrypoint?: string; aside?: LiveAsideDto; noTurn?: true; statusAt?: number; waitingFor?: WaitKind; permission?: PermissionAskDto; agent?: Exclude<AgentKind, 'claude-code'>; /** 統括の会話にだけ付く印（settings の orchestrator.sessionId と同じ会話）。ほかには鍵ごと付けない。 */ role?: import('./orchestrator.ts').SessionRole };
/**
 * 入力待ちが何を待っているか（登録の waitingFor を shared の waitKindOf で読み替えたもの）。
 * permission はツールの許可（Bash の確認など）、question は入力（MCP の入力など）、other はダイアログや知らない値である。
 * 入力待ちの間だけ付く。古い Claude は書かないので、無いこともある。
 */
export type WaitKind = 'permission' | 'question' | 'other';
/**
 * 会話を待った結果（MCP の wait_for_session、CLI の hangar run）。
 * finished はターンが終わった、waiting は入力を待っている、timeout は上限まで動いたまま、failed は待っても終わらない（プロセスが居ない、使用制限で止まった）。
 */
export type SessionWaitState = 'finished' | 'waiting' | 'timeout' | 'failed';
/**
 * Claude が求めている許可の中身。hangar が起動した claude の PermissionRequest の hook から到着する（server の hooks/permission.ts）。
 * tool はツールの名前、input は命令やファイルなどの短い形（Bash は命令の全文）、description は Claude が書いた説明（Bash の description）である。
 * hook を持たない run（外のターミナル）では到着しない。
 */
export type PermissionAskDto = { tool: string; input: string; description: string | null };
/**
 * フォルダの信頼の確認（Claude Code が会話の前に出す）の確認のツールの名前。
 * 登録も本文も無い間の確認なので hook は到着せず、server が画面から読む。permission の tool と、別の PC へ配る確認（PeerChatAsk）の tool に、この値を入れる。
 * input はフォルダのパス、選択肢の key は Yes が 1、No が 2 である。
 */
export const FOLDER_TRUST_TOOL = 'FolderTrust';
/**
 * 使用制限で止まっていること（本文の合成の assistant 行、error が rate_limit）。
 * kind は枠（5 時間、週、そのほか）、resetsAt はリセットの時刻（ミリ秒）。
 * auto は、Claude Code が自動の続きを予約したと本文に書いたこと。
 * reset は、リセットの時刻から猶予（LIMIT_RESET_GRACE_MS、auto なら LIMIT_RESET_AUTO_GRACE_MS）を過ぎても続きが始まっていないこと。真なら要対応に数える。
 */
export type LimitKind = 'five_hour' | 'weekly' | 'other';
export type SessionLimitDto = { kind: LimitKind; resetsAt: number; auto: boolean; reset: boolean; /** hangar がリセットの後に続きの指示を自動で送った時刻（session_limits.auto_sent_at）。送っていなければ null。この項目を知らない古いサーバは返さない。 */ autoSentAt?: number | null; /** 自動の続きを送れなかった、または送ったのに動かなかった（session_limits.auto_failed_at）。真なら今までどおりリセット済みとして見せる。この項目を知らない古いサーバは返さない。 */ autoFailed?: boolean };
/**
 * 使用制限のリセットの後に、hangar が続きの指示を自動で送った会話の束（server の sessions/limitResume.ts）。
 * 1 回の巡回で送った会話を、枠ごとに 1 件にまとめる。画面は右下に 1 件の知らせとして出し、閉じる（dismiss）まで残す。
 * id は束の id、kind は枠、resetsAt は束の中で最も遅いリセットの時刻、at は送った時刻、sessions は送った順の会話（id と名前）。
 */
export type LimitResumeBatchDto = { id: string; kind: LimitKind; resetsAt: number; at: number; sessions: { id: string; name: string | null }[] };
/**
 * サーバが組むデスクトップ通知 1 件（`GET /api/notify/feed`、server の sessions/stopNotices.ts）。
 * Rust 側（デスクトップ）が読み、ウィンドウが背面にあるときだけ OS に渡す。ページの JS が背面で止まっていても通知が出るように、きっかけをサーバに置く。
 * kind は通知の枠で、waiting は入力待ち（許可待ちとリセット済みも含む）、limit は使用制限（アカウントごとに 1 通）である。
 * sessionId は押したときに開くセッション（hangar の id）。bare は、問いの文がまだ無い入力待ちで、Rust 側が問いの文を少し待つ印である。
 */
/**
 * join は参加リクエストの受信で、sessionId はいつも JOIN_NOTICE_ID である（押すと設定のクラウド同期を開く）。
 */
export type OsNoticeKind = 'waiting' | 'limit' | 'join' | 'unread';
/** 参加リクエストの OS の通知が sessionId に載せる値。セッションの ID（UUID）とは重ならない。 */
export const JOIN_NOTICE_ID = 'join-request';
/**
 * セッションに紐づかない知らせ（server の live/appNotice.ts）の OS の通知が sessionId に載せる値。kind は unread である。
 * 設定の同期の確認と競合、自動の適用の失敗が使う。セッションの ID（UUID）とは重ならない。
 */
export const APP_NOTICE_ID = 'app-notice';
/** 参加リクエストの中身のうち、発行した PC の画面に出すもの。sas は区切りの無い 6 桁である。 */
export type JoinRequestView = { name: string; os: string; sas: string };
/**
 * 参加コードを発行した PC の承認の状態（GET /api/sync/join-codes/current）。
 * code は表示の形（`XXXX-XXXX`）で、平文はこの PC のメモリにしか無い。
 * 承認の後は done、拒否と取り消しの後は idle に戻る。
 */
export type JoinApproverState =
  | { kind: 'idle' }
  | { kind: 'open'; code: string; expiresAt: number }
  | { kind: 'requested'; code: string; expiresAt: number; request: JoinRequestView; /** リクエストが届いた時刻。右下の承認の並びに使う。この項目を知らない古いサーバーは返さない。 */ requestedAt?: number }
  | { kind: 'approving' }
  | { kind: 'done'; name: string }
  | { kind: 'expired' }
  | { kind: 'failed'; message: string };
/**
 * 設定の「リカバリーキーを再発行」（POST /api/sync/recovery-key/reissue）の答え。
 * text は 4 行のリカバリーキーで、draftId を末尾 4 文字と一緒に /confirm へ送ると差し替わる。
 * 新しい鍵ペアはサーバーのメモリにだけあり、確認するまで名簿も keybox も変えない。
 */
export type RecoveryKeyDraftDto = { text: string; draftId: string };
export type OsNoticeDto = { seq: number; kind: OsNoticeKind; sessionId: string; title: string; body: string; bare: boolean;
  /** ウィンドウが前でも OS の通知を出す（kind unread で、決まりの whileFocused が真のとき）。省けば出さない。 */
  evenInFront?: boolean };
/** boot はサーバの起動ごとに変わる値。Rust 側はこれが変わったら、seq を今の値に合わせ直し、前の分は出さない。 */
export type OsNoticeFeedDto = { boot: string; seq: number; items: OsNoticeDto[] };
/**
 * 本体（指揮役）は入力を受け付けていて、裏の作業だけが動いていること。
 * status は busy のままにする。Claude も、裏でサブエージェントが動く間は本体が空いていても busy と書く。
 * busy のままなので、自動の停止、引き取りの断り、停止の確認は、作業中と同じに働く。変えるのは見せ方だけである。
 * shell は、裏で Bash が動いていること（Claude の登録の status が shell）。
 * agents は、裏で動いているサブエージェントの本数。登録は busy としか書かないので、server が本文から推す（live/aside.ts）。数えられないときは 0 である。
 */
export type LiveAsideDto = { shell: boolean; agents: number };
/** 実行中のセッションが最後に呼んだツールと、答えを待っている AskUserQuestion の問い。端末ローカルで、同期しない。 */
export type SessionActivityDto = { tool: string; summary: string; question: string | null };
/**
 * state はセッションの状態と提案で、null は Active である。
 * parked は、区切りを付けたのにプロセスが休みのまま残っていること（shared の isParked）。真なら画面では実行中に数えない。
 * stoppedByStatus は、区切りを付けたので hangar が Claude を止め、その印がまだ残っていること。
 * woke は、状態（Done・Archived・Paused）を付けた後に、この PC のサーバが休みか裏だけの間から動き出すのを見たこと（server の sessions/wake.ts）。真なら知らせを止めない（shared の quietLive）。ローカルの記録で、サーバを再起動すると偽に戻る。古いサーバは返さないので、読む側は偽として読む。
 * liveAside は登録の aside をコピーしたもの（LiveSessionDto）で、無ければ null である。
 * liveNoTurn は登録の noTurn をコピーしたもの（LiveSessionDto）。古いサーバは返さないので、読む側は偽として読む。
 * activity は実行中のときだけ値を持ち、実行中でなければ null である。
 * waitingFor と permission は登録の同じ欄をコピーしたもので、入力待ちの間だけ付く（LiveSessionDto）。
 * limit は使用制限で止まっていることで、実行中のときだけ値を持つ（SessionLimitDto）。
 * lastTurnAt は最後の入力・返答の時刻（ローカルの統計）で、終わった会話の見出しの「終了」に使う。統計の無い会話は null。
 * provider は会話を動かすエージェントで、一覧とサイドバーのアイコンを決める（agentIcons.ts）。古いサーバは opencode を知らないので、読む側は agentIconKindOf で読む。
 */
export type SessionDto = { id: string; provider: AgentKind; providerSessionId: string; projectId: string | null; name: string | null; cwd: string; firstPrompt: string | null; aiTitle: string | null; startedAt: number | null; lastActivityAt: number | null; lastTurnAt: number | null; hasTranscript: boolean; live: LiveStatus | null; summary: SessionSummaryDto | null; stats: SessionStatsDto; fromScratch: boolean; lock: SessionLockDto | null; remoteOnly: boolean; transcriptMtime: number | null; activity: SessionActivityDto | null; state: SessionStateDto | null; parked: boolean; stoppedByStatus: boolean; woke: boolean; liveAside: LiveAsideDto | null; liveNoTurn?: boolean; waitingFor: WaitKind | null; permission: PermissionAskDto | null; limit: SessionLimitDto | null;
  /** 中断（SessionInterruptDto）。ステータスの無いセッションで、最後の run が lost で終わったときだけ値を持つ。 */
  interrupted: SessionInterruptDto | null;
  /** 同じファイルを別のセッションと編集していること（SessionOverlapDto）。実行中のときだけ値を持つ。 */
  overlap: SessionOverlapDto | null;
  /**
   * ほかの PC に、この PC のトランスクリプトより新しい続きがあること（A → B → A と戻ったとき）。
   * 最後の run がほかの PC のもので、ローカルにダウンロードしたそのコピーがローカルのトランスクリプトより大きいときだけ真。
   * 真のとき、画面はローカルにトランスクリプトがあっても「この PC で再開」を主にする。
   */
  newerElsewhere: boolean;
  /**
   * エージェントが notify_user で知らせた未読（session_states の未読の列。2 台で同期する）。count はたまった回数、latest は最後の text、at はその時刻。
   * elsewhere はほかの PC が数えた未読の印で、設定 sidebarOtherPcs が切なら画面は数えない。この項目を知らない古いサーバは返さない。
   * 開くと 0 になり、そのとき null に戻る。Done・Paused・Archived でも、開くまで残す。この項目を知らない古いサーバは返さないので、読む側は null として読む。
   */
  unread: { count: number; latest: string | null; at: number; elsewhere?: true } | null;
  /** ピン留めした時刻（session_states.pinned_at、同期する）。留めていなければ null。 */
  pinnedAt: number | null;
  /** ミュートした時刻（session_states.muted_at、同期する）。ミュートした会話は未読・OS・スマホの知らせを出さず、サイドバーに載らない。していなければ null。 */
  mutedAt: number | null;
  /** 完了までスヌーズした時刻（session_states.snoozed_at、同期する）。スヌーズ中の会話は、ミュートと同じく未読・OS・スマホの知らせを出さず、サイドバーに載らない。作業が全部終わったターンの終わりで印が消え、未読が 1 つ付く。していなければ null。 */
  snoozedAt: number | null;
  /** サイドバーで非表示にした時刻（session_states.hidden_at、同期する）。非表示の会話はサイドバーの下端の「非表示」の欄に移る。通知と未読はそのまま。ピン留めとは排他で、ステータス（Done・Paused・Archived）を付けると外れる。していなければ null。 */
  hiddenAt: number | null;
  /**
   * MCP の create_session で起動した会話の起動元のセッション id（この PC のローカルの表 session_spawns）。
   * 引き継ぎ（handoff）で起動した会話と、画面や共通の URL から起動した会話は null。他の PC では null である。
   * この項目を知らない古いサーバは返さないので、読む側は null として読む。
   */
  spawnedBy: string | null;
  /**
   * 起動元の結び付き（session_spawns、同期する）のうち、別の PC にまたがるものの印（D17）。親と子が両方この PC にあれば null。
   * parent と child は、その側が別の PC にあるときのその PC の名前で、この PC にある側は null。
   * closed は「終わった」を返し終えた結び付きで、入れ子の線を破線にする。この項目を知らない古いサーバは返さないので、読む側は null として読む。
   */
  spawnPeer: { parent: string | null; child: string | null; closed: boolean } | null;
  /**
   * 最後の run（started_at が最新）の PC の id。ローカルの PC か、run が無ければ null。
   * 新規のダイアログが、止まった会話の PC を既定に選ぶのに使う。
   */
  lastDevice: string | null;
  /** 統括の会話にだけ付く印（設定の orchestrator.sessionId と同じ id）。DB の列は持たず、設定から導く。ほかの会話は鍵ごと送らない。 */
  role?: import('./orchestrator.ts').SessionRole;
  /**
   * 非対話の会話（claude -p などのバッチ。本文の entrypoint が sdk- だけで、hangar の run が付いていない）にだけ付く印。ほかは鍵ごと送らない。
   * 一覧と bootstrap は既定でこの会話を返さない。検索の結果（SearchResultDto.sessions）と、`/api/sessions?headless=1` が返す。
   */
  headless?: true;
  /**
   * ほかの PC に引き継がれたこの PC の会話。この PC の最後の run が taken_over で終わっているときだけ値を持ち、ほかは null である。
   * deviceName は引き継いだ PC の名前、at はこの PC の run が終わった時刻。この PC で後から run を起動できば null に戻る。
   */
  takenOver: { deviceName: string; at: number } | null;
  /**
   * この PC がスマホの依頼で起動した会話（試作 F1）。bypass は Bypass permissions で起動したこと。PC で起動した会話は null。
   * 印は起動した PC のローカルの表（mobile_launches）にだけあり、共有の sessions には載せないので、他の PC では null である。
   */
  fromPhone: { bypass: boolean } | null };
/**
 * スマホからの依頼でこの PC が会話を起動した知らせ（ServerEvent の phone.launch、右下の通知、試作 F1）。
 * phone は名簿のスマホの名前で、分からなければ null。projectId は依頼のプロジェクトで、すぐ始める（scratch）では null。
 * permissionMode は依頼の権限モード（空は既定）、title は起動したときの会話の名前、at はこの PC の時計で起動した時刻。
 */
export type PhoneLaunchDto = { sessionId: string; phone: string | null; projectId: string | null; scratch: boolean; permissionMode: string; title: string; at: number };
/**
 * 中断の原因。
 * restart は、サーバの起動の見回りで tmux（Windows は psmux）のセッションが無かった run（PC の再起動など）である。
 * mux は、hangar が動いている間に tmux のサーバごと消えて、生きた run がまとめて終わったものである。
 */
export type InterruptCause = 'restart' | 'mux';
/** セッションの中断。at は run が閉じた時刻、cause はこの PC で中断を記録していれば原因で、分からなければ null（他の PC の run など）。 */
export type SessionInterruptDto = { at: number; cause: InterruptCause | null };
/**
 * 中断の群の 1 件。lastLive は止まる前の最後の状態で、分からなければ null。endedAt は run が閉じた時刻、account は run を起動したアカウント（記録が無ければ null）。
 */
export type InterruptedItemDto = { sessionId: string; runId: string; lastLive: LiveStatus | null; endedAt: number; account: string | null };
/**
 * ホームのバナーの「前回実行中」の群。この PC で最後に記録した中断の束で、再開しないと決めた行（dismissed）と、その後に再開した行は含まない。
 * 群が無ければ null である。
 */
export type InterruptedDto = { at: number; cause: InterruptCause; items: InterruptedItemDto[] };
/**
 * 同じファイルを別のセッションが編集していること（止めない警告）。
 * files の 1 件は、もう一方のセッション（with）と重なったパス、このセッションともう一方が最後にそのパスを編集した時刻である。
 * alternating は、交互に書いたこと（このセッション、もう一方、このセッションの順など）。偽なら、後から書いた側の編集の時点で先の側が作業中だった。
 */
export type OverlapFileDto = { path: string; with: string; mineAt: number; theirsAt: number; alternating: boolean };
export type SessionOverlapDto = { with: string[]; files: OverlapFileDto[] };
export type SettingsDto = { workspaceRoot: string; /** 利用者がフォルダの信頼に同意した作業フォルダ（hangar workspace set --trust）。いまの workspaceRoot と同じときだけ効く。作業フォルダを変えると空に戻る。この項目を知らない古いサーバは返さない。 */ trustedWorkspaceRoot?: string | null; claudeDir: string; tmuxPath: string | null; terminalApp: TerminalApp; /** エディタの選択（editor.ts）。0.4.0 までの codePath は、サーバが読むときに editor へ読み替える。 */ editor: import('./editor.ts').EditorSetting; /** 事後の要約を作るもの（0.6.0）。この項目を知らない古いサーバは返さないので、読む側は 'off' に揃える。 */ summaryEngine?: import('./summaryEngine.ts').SummaryEngine; /** 要約に claude -p を使うときのモデル。既定は haiku。 */ summaryClaudeModel?: string; summaryHourlyCap: number; /** 使わなくなった（承認は configKinds の確認で決まる）。移行が読むまで受け口を残す。 */ configApproval?: ConfigApproval; /** 設定の同期（作り直した実装）のスイッチ。切が既定。この項目を知らない古いサーバは返さないので、読む側は ConfigSyncDto.enabled を見る。 */ configBundleSync?: boolean; /** 使わなくなった（configKinds に移した）。移行が読むまで受け口を残す。旧：設定の同期の対象ごとの入切（対象名から真偽）。無い対象は切。PATCH は全体の置き換えで、知らない対象名と真偽でない値は捨てる。この項目を知らない古いサーバは返さない。 */ configTargets?: Record<string, boolean>; /** 設定の同期の種類ごとの状態（configKinds.ts）。サーバは 21 鍵を全部埋めて返す。PATCH は到着した鍵だけを替え、知らない鍵と取れない値は 400。読む側は `configKindModeOf` で引く。この項目を知らない古いサーバは返さない。 */ configKinds?: Record<import('./configKinds.ts').ConfigKindKey, import('./configKinds.ts').ConfigKindMode>; /** hangar が起動する claude に、区切りで Done か Paused を聞く段を足すか（既定は入り）。この項目を知らない古いサーバは返さないので、読む側は入りとして読む。 */ askStatusAtEnd?: boolean; /** 同じく、ターンの意図と短い手の説明を求める段を足すか（既定は入り）。読み方は askStatusAtEnd と同じ。 */ liveHints?: boolean; /** 同じく、利用者に見てほしい出力を出したとき notify_user で知らせる段を足すか（既定は入り）。読み方は askStatusAtEnd と同じ。 */ notifyUser?: boolean; /** 未読の数（サイドバー、ホーム、Dock のバッジ）を出すか（既定は入り）。 */ unreadBadge?: boolean; /** 未読が増えたとき、ウィンドウが裏なら OS の通知を出すか（既定は入り）。 */ unreadOs?: boolean; /** 未読が増えたとき、つないだスマホへ知らせるか（既定は入り）。 */ unreadPhone?: boolean; /** ほかの PC で動いている会話をサイドバーの「実行中」に出すか（既定は入り）。この項目を知らない古いサーバは返さないので入りとして読む。 */ sidebarOtherPcs?: boolean; /** 知らせ方の決まり（利用者の言葉と、出し先ごとの場面）。null は既定。あれば上の 3 つのスイッチより先に効く。読む側は `notifyRulesOf` で既定と古いスイッチを読み替える。この項目を知らない古いサーバは返さない。 */ notifyPreference?: import('./notifyPreference.ts').NotifyPreference | null; /** 新しいセッションのモデルのチップの初めの値。null は Claude Code の既定。プロジェクトの前回の値があれば、画面はそちらを先に使う。 */ defaultModel?: string | null; /** hangar が止まった会話を自動で Done にするか（既定は入り）。読み方は askStatusAtEnd と同じ。 */ autoDone?: boolean; /** 止まってから何日動きが無ければ Done にするか。0 はしない。この項目を知らない古いサーバは返さないので、読む側は 7 に揃える。 */ autoDoneIdleDays?: import('./sessionState.ts').AutoDoneIdleDays; /** hangar が Done か Archived にした会話の Claude を、休みが続いたら止めるか（既定は入り）。読み方は askStatusAtEnd と同じ。 */ autoPark?: boolean; /** 使用制限のリセットの後、Claude Code が自動で続けなかった会話に、hangar が続きの指示を自動で送るか（既定は入り）。この PC だけの設定で、同期しない。読み方は askStatusAtEnd と同じ。 */ limitAutoResume?: boolean; /** hangar が起動する claude を、スマホの Claude アプリや claude.ai/code から開けるようにするか（--remote-control、既定は入り）。claude.ai のログインのアカウントだけで効く。この項目を知らない古いサーバは返さないので、読む側は入りとして読む。 */ remoteControl?: boolean; nodePath: string | null; claudePath: string | null; /** codex の場所（ベータ）。空は PATH と既知のディレクトリから探す。この項目を知らない古いサーバは返さない。 */ codexPath?: string | null; /** opencode の場所（ベータ）。空は PATH と既知のディレクトリから探す。この項目を知らない古いサーバは返さない。 */ opencodePath?: string | null; /** 画面とサーバの文の言語。この項目を知らない古いサーバは返さないので、読む側は `languageOf` で既定の日本語に揃える。 */ language?: import('./i18n/language.ts').Language; /** opencode を有効にするか（ベータ）。既定は切で、切のままなら opencode の入口はどこにも出さない。この項目を知らない古いサーバは返さないので、読む側は `opencodeEnabledOf` で切に揃える。 */ opencodeEnabled?: boolean; /** hangar が起動する opencode のシステムプロンプトへの追記（既定は最小限）。読む側は `opencodeInjectionOf` で既定に揃える。 */ opencodeInjection?: import('./opencodeCompat.ts').OpencodeInjection; /** シェルで打った opencode を hangar のセッションとして起動するか（既定は切、macOS と Linux だけ）。opencodeEnabled と両方が入りのときだけ、包みの本体に opencode() を書く。読む側は `opencodeInterceptOf` で切に揃える。 */ opencodeIntercept?: boolean; /** hangar が起動する opencode に、許可のひな形（読むだけのコマンドのほかは shell を確認する）を重ねるか（既定は入り）。利用者の opencode.json に許可の規則があれば、入りでも重ねない。読む側は `opencodePermissionPresetOf` で入りに揃える。 */ opencodePermissionPreset?: boolean; /** 起動前に LM Studio のモデルを載せる長さ（launchPrep.ts の LOCAL_CONTEXT_CHOICES）。読む側は `localContextOf` で既定の 64K に揃える。 */ opencodeLocalContext?: number; /** 使っていないローカルのモデルを外すまでの分（launchPrep.ts の IDLE_UNLOAD_CHOICES、0 は外さない）。読む側は `idleUnloadOf` で既定の 5 分に揃える。 */ opencodeIdleUnload?: number; /** RAM の上限（GB、ram.ts）。null は上限なし。この PC だけの設定で、同期しない。読む側は `ramLimitBytesOf` で範囲に丸める。この項目を知らない古いサーバは返さない。 */ ramLimitGb?: number | null; /** 文脈の量の色の境目（トークン、contextGauge.ts）。これを超えると黄。読む側は `contextWarnTokensOf` で既定の 300000 に揃える。この項目を知らない古いサーバは返さない。 */ contextWarnTokens?: number; /** 同じく、これを超えると赤。既定は 400000（`contextAlertTokensOf`）。 */ contextAlertTokens?: number; /** opencode の接続先ごとの準備のコマンド（providerPrep.ts）。この PC だけの設定で、同期しない。PATCH は到着した接続先だけを替え、null で外す。この項目を知らない古いサーバは返さない。 */ opencodeProviderPrep?: Record<string, import('./providerPrep.ts').ProviderPrep | null>; /** パスの開き先（拡張子ごと、openWith.ts）。鍵は小文字の拡張子で、値は browser だけ。表に無い拡張子は OS の既定で開く。2 台で同期する。PATCH は到着した鍵だけを替え、null で外す。この項目を知らない古いサーバは返さない。 */ openWith?: import('./openWith.ts').OpenWithTable; /** Codex を有効にするか（ベータ）。既定は切で、切のままなら Codex の入口はどこにも出さない。この項目を知らない古いサーバは返さないので、読む側は `codexEnabledOf` で切に揃える。 */ codexEnabled?: boolean; /** シェルで打った codex を hangar のセッションとして起動するか（既定は切、macOS と Linux だけ）。codexEnabled と両方が入りのときだけ、包みの本体に codex() を書く。読む側は `codexInterceptOf` で切に揃える。 */ codexIntercept?: boolean; /** hangar が起動する codex のシステムプロンプトへの追記（既定は最小限）。読む側は `codexInjectionOf` で既定に揃える。 */ codexInjection?: import('./codexCompat.ts').CodexInjection; /** Claude Code の指示（CLAUDE.md）を Codex に渡すか（既定は入）。読む側は `codexShareOf` で揃える。 */ codexShareInstructions?: boolean; /** Claude Code の MCP の登録を Codex に渡すか（既定は切）。 */ codexShareMcp?: boolean; /** 同じく opencode へ指示を渡すか（既定は入）。 */ opencodeShareInstructions?: boolean; /** 同じく opencode へ MCP を渡すか（既定は切）。 */ opencodeShareMcp?: boolean; /** opencode に ~/.claude/skills を読み込ませるか（既定は入、#1010）。切なら serve に OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1 を渡す。この項目を知らない古いサーバは返さないので、読む側は `opencodeShareOf` で入りに揃える。 */ opencodeShareSkills?: boolean; /** ほかの PC の画面からの送信（文・答え・止める・再開して送る）を受けるか（既定は入り）。この PC だけの設定で、同期しない。読む側は `peerChatAcceptOf` で入りに揃える。この項目を知らない古いサーバは返さない。 */ peerChatAcceptFromPeers?: boolean; /** スマホの会話のページからの送信（文・答え・中断）を受けるか（既定は入り）。この PC だけの設定で、同期しない。読む側は `phoneChatAcceptOf` で入りに揃える。この項目を知らない古いサーバは返さない。 */ phoneChatAccept?: boolean; /** ほかの PC からの起動を受けるか（既定は入り）。この PC だけの設定で、同期しない。読む側は `peerLaunchAcceptOf` で入りに寄せる。この項目を知らない古いサーバは返さない。 */ peerLaunchAccept?: boolean; /** スマホからの起動を受けるか（既定は入り）。読み方は peerLaunchAccept と同じで、`phoneLaunchAcceptOf` を使う。 */ phoneLaunchAccept?: boolean; /** 外のできごと（GitHub などで会話を起動する機能）を使うか。この PC だけの設定で、同期しない。既定は切。読む側は `eventTriggerOf` で切に揃える。この項目を知らない古いサーバは返さない。 */ eventTrigger?: boolean; /** AI の英語の返答と思考を、ローカルの PLaMo 翻訳で日本語にして見せるか。この PC だけの設定で、同期しない。既定は切。読む側は `translateEnglishOf` で切に揃える。この項目を知らない古いサーバは返さない。 */ translateEnglish?: boolean; /** ホームの始める前の確認の翻訳の行で「使わない」を選んだか。この PC だけの設定で、同期しない。既定は偽。この項目を知らない古いサーバは返さない。 */ translateHintDeclined?: boolean; /** hangar が起動した Claude Code の質問に「あとで決める」を足すか（enabled）と、放置された質問を推奨の案へ進める分数（minutes、0 は時間切れなし）。この PC だけの設定で、同期しない。既定は入で 10 分。読む側は `deferAskOf` で既定に揃える。この項目を知らない古いサーバは返さない。 */ deferAsk?: import('./deferAsk.ts').DeferAskSetting; /** 統括（全セッションを統括する常駐の会話）の設定。この PC だけで、同期しない。PATCH は enabled、model、effort だけを受ける。この項目を知らない古いサーバは返さない。 */ orchestrator?: import('./orchestrator.ts').OrchestratorSetting; /** 統括が自分で許可してよい範囲（利用者の言葉とツールの名前）。この PC だけで、同期しない。null は既定（読み取りと検索だけ）。書くのは統括の set_permission_policy だけで、PATCH は受けない。この項目を知らない古いサーバは返さない。 */ permissionPolicy?: import('./permissionPolicy.ts').PermissionPolicy | null; /** 机の音声の設定（聞き方、人格）。この PC だけで、同期しない。PATCH は受信した項目だけを替える。この項目を知らない古いサーバは返さない。 */ voice?: import('./voice.ts').VoiceSetting };
/**
 * Claude Code の会話の保持期間。
 * source は値がどこで決まったかで、default はユーザー設定にキーが無い（既定の 30 日）ことを表す。
 * usage は測り終えるまで null である。
 */
export type RetentionSource = 'default' | 'user' | 'managed';
export type RetentionUsageDto = { bytes: number; dailyBytes: number; freeBytes: number; measuredAt: number };
export type RetentionDto = { days: number; source: RetentionSource; userValue: number | null; writable: boolean; unwritableReason: string | null; usage: RetentionUsageDto | null };
export type RetentionPreviewLine = { kind: 'ctx' | 'add' | 'del'; text: string };
/** 書いたらどうなるか。何も書かずに返す。baseSha256 は読んだ時点のファイルの指紋で、無ければ空文字。 */
export type RetentionPreviewDto = { days: number; path: string; lines: RetentionPreviewLine[]; baseSha256: string; backupDir: string; projectedBytes: number | null };
/** 確認をどこから開いたか。バナーから開いたときだけ「ほかの期間…」を出す。 */
export type RetentionFrom = 'banner' | 'session' | 'settings';
export type IndexProgressDto = { phase: 'idle' | 'scanning' | 'indexing' | 'rebuilding'; done: number; total: number };
/** 承認したのに消せなかった理由。running は動いている、trash はゴミ箱へ移せなかった。 */
export type DeleteApprovalFailure = 'running' | 'trash';
/**
 * MCP の delete_session の依頼（#547）。利用者が画面かスマホで答えるまで、依頼を受けた PC に残る。
 * title は消す会話の題名、project と turns はその事実、from は依頼した会話の題名（共通の URL からの依頼や、依頼元が消えたときは null）。failure は承認した後に消せなかったときだけ持つ。
 */
export type DeleteApprovalDto = { id: string; sessionId: string; title: string; project: string | null; turns: number; from: string | null; requestedAt: number; failure: DeleteApprovalFailure | null };
/**
 * MCP の create_session の起動が準備の問い（LaunchPrepAsk）で止まったとき、利用者の答えを待つ承認待ち（#882）。
 * from は依頼した会話の題名（依頼元が無い起動や消えた会話は null）、fromSessionId はその会話の ID。
 * device は起動先が他の PC のときのその PC の名前（この PC なら null）、model は起動のモデル（1 モデルに寄せる答えに使う）。
 * state は pending（答え待ち）と launching（答えを受けて起動中）。起動が終われば行は消える。
 */
export type LaunchApprovalDto = { id: string; from: string | null; fromSessionId: string | null; device: string | null; agent: AgentKind; model: string | null; ask: import('./launchPrep.ts').LaunchPrepAsk; requestedAt: number; state: 'pending' | 'launching' };
/** 起動の承認待ちへの答え。choice は問いへの答え、cancel は中止。 */
export type LaunchApprovalAnswer = { choice: import('./launchPrep.ts').LaunchPrepChoice } | { cancel: true };
/**
 * 新規ダイアログの PC の選択（GET /api/peers）。ほかの PC 1 台につき 1 件で、自分は含めない。
 * state は起動を頼めるか。ready は頼める、offline はいま接続できない、outdated は hangar が古くこの機能を持たない、worker-outdated はクラウドの Worker が古くて送れない、refusing は相手の設定で起動を受けない。
 * accounts は他の PC のアカウントの名前とログインの可否、agents は他の PC で起動できるエージェント、projects は他の PC に保存先があるプロジェクトの id。
 */
export type PeerDeviceDto = {
  id: string; name: string; platform: string; state: 'ready' | 'offline' | 'outdated' | 'worker-outdated' | 'refusing';
  accounts: { name: string; agent: string; loggedIn: boolean | null }[]; agents: string[]; projects: string[];
  /** projects の各 id の、他の PC での保存先（パス）。この PC に保存先の無いプロジェクトも、作成画面がこのパスで出す。この欄を知らない古いサーバは返さない。 */
  paths?: Record<string, string>;
  /** 他の PC の opencode の選択肢（#698）。他の PC が opencode を起動できない、まだ一覧を取れていない、この欄を知らない古い版のときは省く。省いた PC では、作成画面はモデルのチップを出さない。 */
  opencode?: import('./deviceStatus.ts').DeviceOpencodeStatus;
};
/** 画面から別の PC へ起動を頼む本体（POST /api/peer-launch）。人が選んだので承認は要らない（D8）。account は他の PC のアカウントの名前で、省けば他の PC の既定。 */
export type PeerLaunchBody = {
  device: string; projectId: string | null; scratch: boolean; agent: AgentKind; account?: string; permissionMode?: string; model?: string; effort?: string; mode?: string; autoApprove?: boolean; name?: string; prompt?: string;
  /** 添付の画像（この PC の保存先 drops に置いたファイルのパス）。サーバが封をして接続先へ送り、接続先が文の末尾にパスを足して起動する。PNG・JPEG・WebP だけで、PEER_LAUNCH_IMAGES_MAX 枚まで。 */
  images?: string[];
};
/** 画面からの起動の答え。requested は頼みを置いた（起きたかどうかは後から toast で知らせる）、refused は置く前に断った。message は断りの文。 */
export type PeerLaunchOutcomeDto = { status: 'requested'; requestId: string; device: string } | { status: 'refused'; reason: string; message: string };
/** 画面から、ほかの PC で動いている会話の停止を頼む本体（POST /api/peer-stop）。止める先の PC は会話のロックで決める。答えは PeerLaunchOutcomeDto と同じ形。 */
export type PeerStopBody = { sessionId: string };
export type BootstrapDto = { /** 使用制限のリセットの後に自動で続きを送った会話の束のうち、閉じていないもの（古い順）。この項目を知らない古いサーバは返さないので、読む側は空として読む。 */ limitResumes?: LimitResumeBatchDto[]; /** 開いている SSH のシェルタブ（ローカルだけ）。この項目を知らない古いサーバは返さない。 */ remoteTabs?: import('./remoteShell.ts').RemoteTabDto[]; /** 別の PC ごとの上書きの Host 名（device id から Host 名）。 */ remoteHosts?: Record<string, string>; /** ほかの PC から来た文の、まだ渡していない保留（会話の id ごと、古い順）。この項目を知らない古いサーバは返さないので、読む側は空として読む。 */ peerQueued?: Record<string, import('./peerChat.ts').PeerChatQueued[]>; /** この PC の会話の、いま出ている確認（会話の id ごと。peer/chat/host.ts の local.currentAsk）。この項目を知らない古いサーバは返さないので、読む側は空として読む。 */ peerAsks?: Record<string, import('./peerChat.ts').PeerChatAsk>; schedules: ScheduleDto[]; /** 終わった予定の月ごとの件数。この項目を知らない古いサーバは返さないので、読む側は空として読む。 */ endedMonths?: ScheduleMonth[]; device: { id: string; name: string }; settings: SettingsDto; projects: ProjectDto[]; sessions: SessionDto[]; live: LiveSessionDto[]; runs: RunDto[]; tabs: TabDto[]; todos: TodoDto[]; artifacts: ArtifactDto[]; summaryPending: string[]; /** MCP の削除の依頼のうち、利用者の答えを待っているもの。 */ deleteApprovals: DeleteApprovalDto[]; /** MCP の起動が準備の問いで止まり、利用者の答えを待っているもの。この項目を知らない古いサーバは返さないので、読む側は空として読む。 */ launchApprovals?: LaunchApprovalDto[]; index: IndexProgressDto; version: string; sync: SyncStatusBody; devices: DeviceDto[]; retention: RetentionDto | null; cloudUsage: CloudUsageDto | null; accounts: AccountsDto; /** 設定の同期（新しい実装）の状態。この項目を知らない古いサーバは返さない。 */ configSync?: ConfigSyncDto; /** サーバのホーム（os.homedir()）。画面はホームの下のディレクトリを ~ に縮めるときにだけ使う。 */ home: string; /** 中断の群（InterruptedDto）。 */ interrupted: InterruptedDto | null; /** 会話の件数の集計。 */ sessionCounts: import('./sessionList.ts').SessionCountsDto; /** 一覧の 1 ページ目（絞り込みなし、最近の 50 件）。2 回目の取得をせずに一覧を出すため。 */ firstPage: import('./sessionList.ts').ListPageDto };
export type EventsPageDto = { sessionId: string; events: TranscriptEvent[]; total: number; nextSeq: number | null };
/**
 * 実行中のセッションの右ペインに出すライブの要約。サーバが主線とサブエージェントを読んで作る。
 * 指揮役の手と目次の色バーは UI が主線のイベントから作るので、ここには載せない。
 * endNote は終わりの知らせの status が completed でなかったときのその値（failed、killed など）で、ほかは null。赤にはせず、状態は done のままである。
 * linked はサブエージェントの transcript と結べたか。結べないレーンの agentId は `tool:<toolId>` である。
 */
export type LiveAgentDto = { agentId: string; title: string; state: 'running' | 'done' | 'error'; startedAt: number | null; lastAt: number | null; last: { text: string; mono: boolean; kind: StepKind; isError: boolean } | null; report: string | null; endNote: string | null; linked: boolean };
export type LiveIntentDto = { text: string; at: number; stepsSince: number; inThisTurn: boolean };
export type LiveDigestDto = { sessionId: string; turnStartSeq: number | null; intent: LiveIntentDto | null; agents: LiveAgentDto[] };
/**
 * status はセッションの状態で絞る（session_states を見る）。hideArchived は「すべて」のタブで条件を入れたときに Archived を除く印である。
 * どちらも Home の一覧だけが送り、MCP の search_sessions は送らない。
 */
/**
 * 検索の結果の並び。match は一致順（名前か要約に当たった組が先で、トランスクリプトだけの組は一致件数の多い順）、recent は最後の活動の新しい順。省くと match。
 */
export type SearchSort = 'match' | 'recent';
export type SearchParamsDto = { q: string; projectId?: string; since?: number; until?: number; live?: LiveFilter; stop?: import('./action.ts').StopFilter; file?: string; limit?: number; offset?: number; status?: SessionStatus | 'active' | 'proposed'; hideArchived?: boolean; sort?: SearchSort };
/**
 * 検索の 1 件。
 * 抜粋の seq は主線とサブエージェントで別々に振るので、agentId でどの線の行かを表す（主線は null）。
 * 抜粋は主線を先に、seq の順に並ぶ。
 * matched は、どこに当たったか（名前、要約、トランスクリプト）で、name、summary、transcript の順に並ぶ。
 * 名前と要約だけで当たった行は matchCount 0、snippets 空である。
 * 語の無いファイルだけの検索の行には付かない。古いサーバも送らないので、受け取る側は無いものとして読む。
 */
export type SearchHitDto = { sessionId: string; matchCount: number; snippets: { seq: number; role: string; text: string; agentId: string | null }[]; matched?: ('name' | 'summary' | 'transcript')[] };
/** 非対話の会話のページ（GET /api/sessions/headless）。total は条件に合う全件で、sessions は新しい順のページである。 */
export type HeadlessPageDto = { sessions: SessionDto[]; total: number };
/**
 * 検索の結果。total は条件に合う全件の数で、hits は offset から limit 件だけを持つ。
 * sessions は rows=1 で求めたときだけ持ち、hits（と一覧の形の rows）の会話の行そのもの。ローカルに無い会話の行を出すために使う。
 * 当たった会話のうち一覧（bootstrap）に載らない非対話の会話（SessionDto.headless）の DTO も、ここに入る。画面は行を組むのにこれを使う。
 * 語も触ったファイルも無いときは一覧の形になる。hits はページの根の会話で、rows は根の下に子を深さ優先で並べたページの行（shared の ListPageDto）、
 * total は条件に合う行の数（子も 1 件）、roots は根の数（ページ送りはこの数で数える）である。一覧の形でないときは rows と roots を持たない。
 */
export type SearchResultDto = { hits: SearchHitDto[]; total: number; /** 新しい順で並べたときだけ 'recent'。画面は、持っている結果の並びをこれで知る。 */ sort?: 'recent'; sessions?: SessionDto[]; rows?: import('./sessionList.ts').ListRowDto[]; roots?: number };
/**
 * 場所の無いプロジェクトの扱い。
 * repoint の merge は、選んだフォルダがこの PC で別のプロジェクトの保存先になっているときに、そのプロジェクトへまとめること。
 * 付けずに送ると、サーバは 409（ProjectSameFolderDto）で競合するプロジェクトを返す。
 */
export type ResolveAction = { kind: 'repoint'; path: string; merge?: boolean } | { kind: 'archive' } | { kind: 'unlink' };
export type RunKind = 'start' | 'resume' | 'fork';
/** parked は、区切り（Done・Archived。0.5.0 までは Paused も）を付けたセッションが休みになったので hangar が止めたもの。 */
export type EndReason = 'exited' | 'killed' | 'lost' | 'parked' | 'taken_over';
/** 「ターミナルで開く」で使う外部ターミナル。macOS は Terminal.app と iTerm2、Windows は Windows Terminal と既定のターミナル（terminal.ts）。 */
export type TerminalApp = 'terminal' | 'iterm' | 'windowsTerminal' | 'windowsDefault';
/**
 * `GET /api/sessions/:id/launch-settings`。「複製」の新規ダイアログに入れる値。
 * 最後に指定のあった起動の値で、指定が無ければ null と空。account はこの PC で最後に使ったアカウント。
 */
export type SessionLaunchSettingsDto = { agent: AgentKind; model: string | null; effort: string | null; permissionMode: string | null; mode: string | null; addDirs: string[]; account: string | null };
/** 1 回の起動または再開。tmux 上の寿命と一致する。 */
export type RunDto = {
  id: string; sessionId: string; deviceId: string; kind: RunKind; tmuxName: string; pid: number | null; startedAt: number; endedAt: number | null; endReason: EndReason | null; heartbeatAt: number;
  /**
   * 起動のときに選んだ権限モード（`LaunchParams.permissionMode` の値）。サーバが `runs.launch_params` から読んで組む。
   * 選ばなかった起動と、hangar の外で起動したセッション（ターミナルの包み方からの起動）は値が無く、鍵ごと送らない。
   * 起動のあとに Claude の中で切り替えた値は分からない。
   */
  permissionMode?: string | null;
};
/**
 * `GET /api/sessions/:id/files`。そのセッションが編集系のツール（Edit、Write、MultiEdit、NotebookEdit）で変えたファイルの一覧。
 * `event_index` の呼び出しをパスでまとめたもので、読み込んだトランスクリプトの取得範囲には依らない。索引した順に並ぶ。
 * edits はそのパスへの呼び出しの回数。agentId は、メイン会話が一度も触れておらずサブエージェントだけが触ったときの、最初のサブエージェントの id で、それ以外は null。
 * 足した行と消した行の数は `event_index` に無いので持たない。
 */
export type SessionFilesDto = { files: { path: string; edits: number; agentId: string | null }[] };
/** セッション画面のタブ。agent タブの id は run の id と同じ。 */
export type TabDto = { id: string; runId: string; sessionId: string; kind: 'agent' | 'shell'; title: string; tmuxName: string; createdAt: number; closedAt: number | null };
export type LaunchResultDto = { run: RunDto; sessionId: string; tabs: TabDto[] };

/** statusline の payload から得た使用率。期間の値が無いときは null で、updatedAt は使用率が到着した時刻。 */
export type RateWindowDto = { usedPercent: number; resetsAt: number | null };
export type UsageDto = { fiveHour: RateWindowDto | null; sevenDay: RateWindowDto | null; updatedAt: number | null };
/**
 * Claude 以外のエージェントの枠（ChatGPT のプランの 5 時間と週）。形は UsageDto に plan を足したもの。
 * 期間の長さで決める（5 時間は 300 分、週は 10080 分）。plan は planType の文字（plus、pro など）で、分からなければ null。
 * 画面の切り替え（開いている会話のエージェントの枠を出す）はこの値を読む。
 */
export type AgentUsageDto = UsageDto & { plan: string | null };
/** エージェントごとの枠。値が 1 度も到着していないエージェントと、設定で切のエージェントは持たない。Claude の枠は AccountDto.usage のまま変えない。 */
export type AgentUsagesDto = { codex?: AgentUsageDto };
/** `claude auth status --json` から読んだもの。hangar が認証について知るのはこれだけで、トークンは含まない。 */
export type AccountAuthDto = { loggedIn: boolean; email: string | null; plan: string | null; orgName: string | null; checkedAt: number };
/**
 * Claude Code のアカウント。ディレクトリ（CLAUDE_CONFIG_DIR）と 1 対 1 で、この PC の中だけにある。
 * primary は最初のアカウント（既定のディレクトリ）で、消せない。
 * linkProblem はディレクトリのリンクが壊れている理由で、起動できるときは null。
 */
export type AccountDto = { id: string; name: string; dir: string; color: string; primary: boolean; auth: AccountAuthDto | null; usage: UsageDto; loginRunning: boolean; linkProblem: string | null;
  /** リンクの場所にあるファイルが共有側と中身が違い、選んで直せる項目の名前（GET /api/accounts/:id/link-conflicts で詳細）。ディレクトリや張れなかった項目は入れない。 */
  linkConflicts: string[];
  /**
   * ログイン中だけ持つ。
   * Codex：userCode と verificationUrl は確認コードの方法のとき。cancelledBy は後から始めたログインに取り消した側の名前。
   * Claude：method は code で、verificationUrl は claude auth login の画面から読んだ URL（読めるまでは無い）。rejected は断られたコードの数（無ければ 0）。
   */
  login?: { method: 'browser' | 'deviceCode' | 'code'; userCode?: string; verificationUrl?: string; cancelledBy?: string; rejected?: number } };
/** 衝突したファイルの片側。text は 256KB を超えるか NUL を含むと null。 */
export type LinkConflictSideDto = { text: string | null; mtimeMs: number; size: number };
/** 衝突した 1 項目の両側（ローカル = そのアカウントのディレクトリ、共有 = 最初のディレクトリ）。 */
export type LinkConflictDetailDto = { name: string; kind: 'file' | 'dir'; mine: LinkConflictSideDto; shared: LinkConflictSideDto };
/** GET /api/accounts/:id/link-conflicts と GET /api/codex/accounts/:id/link-conflicts の答え。 */
export type LinkConflictsDto = { accountId: string; agent: 'claude-code' | 'codex'; entries: LinkConflictDetailDto[] };
/** POST の本文。選ばなかった側は .bak-hangar-日時 に退避される。答えは AccountsDto。 */
export type LinkRepairRequest = { entries: { name: string; keep: 'mine' | 'shared' }[] };
/** 起動が、リンクの場所のファイルの衝突だけで断られた（400）。画面は修復のダイアログを開く。 */
export type AccountLinkConflictDto = { code: 'account_link_conflict'; error: string; accountId: string; agent: 'claude-code' | 'codex'; files: string[] };
/** sessions は、最初のアカウント以外で最後に動かしたセッションだけを載せる（セッションの id → アカウントの id）。載っていないものは最初のアカウントである。 */
/** エージェントごとのアカウントの組。Claude は AccountsDto の直下、Codex は AccountsDto.codex に持つ。 */
export type AgentAccountsDto = { currentId: string; accounts: AccountDto[]; sessions: Record<string, string> };
/** ほかの PC のアカウントのうち、未ログインかログインの途中のもの（AccountsDto.peerLogins）。reachable は相手が online で、起動を受け、版が足りるとき。 */
export type PeerLoginDto = { deviceId: string; deviceName: string; accountName: string; loggedIn: boolean; email: string | null; plan: string | null; running: boolean; url: string | null; rejected: number; reachable: boolean };
export type AccountsDto = { currentId: string; accounts: AccountDto[]; sessions: Record<string, string>;
  /** Codex のアカウント。codexEnabled が切なら付けない。 */
  codex?: AgentAccountsDto;
  /** Claude 以外のエージェントの枠（AgentUsagesDto）。何も無ければ項目ごと付けない。この項目を知らない古いサーバは送らず、古い画面は読まない。 */
  agents?: AgentUsagesDto;
  /**
   * ローカルに無い名前の Claude のアカウントの使用率。キーはアカウントの名前で、ほかの PC が観測して共有表（account_usage）に書いた値である。
   * ほかの PC の会話の顔がローカルに無い名前のとき、計器をこの値で作る。行が無ければ項目ごと付けない。
   */
  peerUsage?: Record<string, UsageDto>;
  /** ほかの PC の Claude のアカウントのうち、未ログインかログインの途中の行（共有表 account_logins）。行が無ければ項目ごと付けない。この項目を知らない古いサーバは送らない。 */
  peerLogins?: PeerLoginDto[] };
/** 最初のアカウント（既定のディレクトリ）の id。 */
export const PRIMARY_ACCOUNT_ID = 'primary';
/**
 * アカウントを足す前の確かめ（GET /api/accounts/preview）の答え。name と input は問いのコピーで、画面は今の欄と合う答えだけを使う。
 * dir は使う場所の絶対パスで、input が空ならサーバが名前から作った候補（suggested が真）。
 * exists は場所が既にあるか、conflicts はリンクを張る名前に実ファイルや実フォルダがあるもの（触らずに残す）、registeredAs はその場所を使っている登録済みのアカウントの名前。
 */
export type AccountDirPreviewDto = { name: string; input: string; dir: string; suggested: boolean; exists: boolean; conflicts: string[]; registeredAs: string | null };
/**
 * 2 つ目以降のアカウントの場所で、最初の場所へのリンクにする項目を、画面に見せる組に分けたもの。
 * 組の中身を合わせると、サーバのリンクの一覧（accountLinks.ts の LINKED_ENTRIES）とちょうど同じになる（試験で見る）。
 */
export const ACCOUNT_LINK_GROUPS = [
  { key: 'config', entries: ['settings.json', 'CLAUDE.md', 'statusline-command.sh'] },
  { key: 'tools', entries: ['skills', 'commands', 'plugins'] },
  { key: 'memory', entries: ['memory', 'plans', 'tasks'] },
  { key: 'history', entries: ['projects', 'history.jsonl', 'file-history', 'paste-cache', 'session-env', 'shell-snapshots', 'sessions', 'jobs'] },
] as const satisfies readonly { key: string; entries: readonly string[] }[];
/**
 * Codex の 2 つ目以降のディレクトリで、最初のディレクトリ（~/.codex）へのリンクにする項目の組。
 * 組の中身を合わせると、サーバのリンクの一覧（provider/codex/config/accountLinks.ts の CODEX_LINKED_ENTRIES）とちょうど同じになる（試験で見る）。
 */
export const CODEX_ACCOUNT_LINK_GROUPS = [
  { key: 'config', entries: ['config.toml', 'AGENTS.md', 'rules'] },
  { key: 'tools', entries: ['skills', 'prompts', 'plugins'] },
  { key: 'history', entries: ['sessions', 'archived_sessions', 'session_index.jsonl', 'history.jsonl'] },
] as const satisfies readonly { key: string; entries: readonly string[] }[];
export type UsageDayDto = { day: string; inputTokens: number; outputTokens: number; sessions: number };
export type UsageProjectDto = { projectId: string | null; name: string; inputTokens: number; outputTokens: number; costUsd: number | null; sessions: number };
export type UsageAggregateDto = { days: UsageDayDto[]; projects: UsageProjectDto[] };
export type StatuslineStatusDto = { command: string | null; scriptPath: string | null; installed: boolean };
/**
 * ツールのパスを確かめた結果。
 * problem は動かせない理由で、動かせるときは null。
 * unset は設定が空、missing は無い、notFile はディレクトリなどファイルでない、notExecutable は実行権が無い。
 * 残りの 3 つは Node の設定だけのもの。notAbsolute はフルパスでない、notNode は Node として答えない、
 * wrongNode は Node-API が足りないか、アーキテクチャが違う Node（Rust 側はその Node を使わない）。
 * version は `--version` などで読んだ版で、読めなかったときは null。
 * outdated は tmux の行だけのもので、Windows の psmux が下限（PSMUX_MIN_VERSION）より古いときだけ持つ。動かせるので ok は変えない（issue #245）。
 */
export type ToolProblem = 'unset' | 'missing' | 'notFile' | 'notExecutable' | 'notAbsolute' | 'notNode' | 'wrongNode';
export type ToolCheckDto = { path: string | null; ok: boolean; problem: ToolProblem | null; version: string | null; outdated?: { min: string } };
/** 候補の Node の版（v を除いたもの）、Node-API の版（`process.versions.napi`）、アーキテクチャ（`process.arch`）。 */
export type NodeBuildDto = { version: string; napi: number; arch: string };
/**
 * 同梱のサーバが要る Node。manifest.json の nodeApi、nodeMin、arch に当たる。
 * napi 以上の Node-API を持ち、アーキが同じ Node を使う。min は napi を持つ最初の Node の版で、案内に出すだけである。
 */
export type NodeNeedDto = { napi: number; min: string; arch: string };
/**
 * Node の設定の確かめ。auto は設定が空で、サーバを動かしている Node をそのまま見せていること。
 * found と need は problem が wrongNode のときだけ持ち、見つけた Node と、同梱のサーバが要る Node を表す。
 */
export type NodeCheckDto = ToolCheckDto & { auto: boolean; found?: NodeBuildDto; need?: NodeNeedDto };
/**
 * 準備の確かめ（GET /api/readiness）。
 * 設定画面の欄の下の検証と、ホームのバナーの始める前の確認が、同じこの 1 つを読む。
 * node の auto は、設定が空で、サーバを動かしている Node をそのまま見せていることを表す。
 * workspace は設定の作成場所（任意。空は決めていない）で、projectCount はその直下から登録したプロジェクトの数である。
 * mcp は Claude Code の user スコープ（~/.claude.json）に hangar の MCP サーバが載っているか。読むだけで書かない。
 * commands は画面に出すコマンドで、どれも同じ hangar の呼び方にそろえてある。join は参加のコマンドで、接続先の所は `<URL>` と書く（参加コードは実行した後に入力する）。
 * compat は Claude Code との互換の要約で、設定の互換の節と、始める前の確認の互換の行が読む。ずれの中身は GET /api/compat で取る。
 */
export type ReadinessDto = {
  tools: { tmux: ToolCheckDto; claude: ToolCheckDto; node: NodeCheckDto; /** git。設定の欄は無く、PATH と既知のディレクトリ（Windows は Git for Windows の場所）から探す。この項目を知らない古いサーバは返さない。 */ git?: ToolCheckDto };
  /** 選んだエディタで開けるか。この項目を知らない古いサーバは返さない。 */
  editor?: { id: import('./editor.ts').EditorId; name: string | null; state: import('./editor.ts').EditorDetectState; path: string | null };
  workspace: { path: string; exists: boolean; projectCount: number };
  /**
   * 始める前の確認の「プロジェクト」の行（2026-10-13）。resolved はこの PC で場所の分かっているプロジェクトの数、
   * candidates は Claude Code と会話したフォルダの候補の数で、resolved が 0 のときだけ数える（ほかは 0）。この項目を知らない古いサーバは返さない。
   */
  projects?: { resolved: number; candidates: number };
  mcp: { registered: boolean; file: string };
  /** 英語の返答の翻訳のプログラムがこの PC にあるか（plamo-translate、Windows は llama.cpp とモデル）。setup は Windows だけが持つ導入の状態。始める前の確認の任意の行「翻訳」と設定が読む。この項目を知らない古いサーバは返さない。 */
  translate?: { installed: boolean; setup?: import('./translate.ts').TranslateSetupDto };
  statusline: StatuslineStatusDto;
  commands: { mcp: string; statusline: string; shell: string; join: string };
  compat: CompatSummaryDto;
};
/**
 * psmux（tmux）の再確認（POST /api/readiness/mux）の答え。
 * 探し直して見つかれば設定の tmuxPath を埋めるので、取り直した準備の確かめと一緒に、書いた後の設定も返す。
 */
export type MuxRecheckDto = { readiness: ReadinessDto; settings: SettingsDto };
/** 完了の候補。sessionId はセッション別でない MCP の URL から出たとき null、note は根拠が無いとき null。 */
export type TodoCandidateDto = { sessionId: string | null; note: string | null; at: number };
/** Claude が足した TODO の提案。利用者が受け入れるまで一覧の外（「Claude の提案」の節）に置く。出したセッションは TodoDto の sessionId、note は理由が無いとき null。 */
export type TodoSuggestionDto = { note: string | null; at: number };
/**
 * candidate は完了の候補で、候補でなければ null。完了の行では必ず null である（サーバが読むときにそろえる）。
 * suggestion は Claude が足して、まだ受け入れていない提案で、受け入れた行では null である。提案の行は未完の数に入れない。
 */
export type TodoDto = { id: string; projectId: string; text: string; done: boolean; position: number; sessionId: string | null; updatedAt: number; candidate: TodoCandidateDto | null; suggestion: TodoSuggestionDto | null };
/**
 * Claude Code が起動時に読む指示とメモリのファイルの種類（右パネルの「指示とメモリ」）。
 * project はルートの CLAUDE.md、projectDotClaude は .claude/CLAUDE.md、local は CLAUDE.local.md、agents は AGENTS.md、memory は自動メモリの MEMORY.md である。
 */
export type InstructionFileKind = 'project' | 'projectDotClaude' | 'local' | 'agents' | 'memory';
/**
 * 指示とメモリのファイル 1 つ。あるものだけを返す。
 * read は Claude Code が起動時に読むか（AGENTS.md は CLAUDE.md の類があると既定では読まれない）。
 * markdown は本文で、大きすぎるときは先頭だけを入れて truncated を真にする。読めなければ null。
 */
export type InstructionFileDto = { kind: InstructionFileKind; name: string; size: number; updatedAt: number; read: boolean; markdown: string | null; truncated: boolean };
/** プロジェクトの指示とメモリ。available はこの PC にプロジェクトのフォルダがあるか。無ければ files は空である。 */
export type InstructionsDto = { projectId: string; available: boolean; files: InstructionFileDto[] };
/** icon は Artifact ツールに渡されたアイコンの語（chart、map など）。昔のものは絵文字のことがある。 */
/**
 * 返答の本文に出たローカルのパスを、会話の PC で確かめた結果（POST /api/sessions/:id/local-paths）。
 * length は候補の先頭から存在した長さ。kind の exec は、押すとプログラムが走るもので、画面が確かめてから開く。
 */
export type LocalPathKind = 'dir' | 'file' | 'page' | 'exec';
export type LocalPathDto = { path: string; length: number; kind: LocalPathKind };
/** open は既定のアプリ（フォルダは Finder）、reveal は Finder で表示、run は exec を確かめた後に開く。 */
export type LocalPathOpenMode = 'open' | 'reveal' | 'run';
/** open-path の開き先。os は OS の既定のアプリ、browser は既定のブラウザ。 */
export type LocalPathOpenWith = 'os' | 'browser';
/** open-path の応答。opened は実際に開いた先で、browser を特定できず OS の既定で開いたときは fellBack が付く。 */
export type OpenPathResultDto = { ok: true; opened: LocalPathOpenWith; fellBack?: true };
/** 右クリックのメニュー用（POST /api/sessions/:id/open-targets）。ext は拡張子（小文字）、current は表で決まっている開き先、osDefault と browser は表示名（特定できなければ null）。 */
export type OpenTargetsDto = { ext: string | null; current: LocalPathOpenWith; osDefault: { name: string } | null; browser: { name: string } | null };
export type ArtifactDto = { id: string; projectId: string | null; url: string; title: string | null; description: string | null; icon: string | null; filePath: string | null; fileExists: boolean; firstPublishedAt: number; lastPublishedAt: number; versionCount: number; sessionIds: string[] };
export type PromoteResultDto = { project: ProjectDto; session: SessionDto; moved: boolean; reason: string | null };
/**
 * プロジェクトを作る場所。newDir は新しいフォルダを作り、dir は既存のディレクトリを登録する。
 * newDir の parent は作る場所で、省けば設定の作成場所（workspaceRoot）の下に作る。作成場所は任意なので、空のときは画面が Finder で選ばせて parent に入れる。
 * dir の allowNested は、登録済みのプロジェクトの下のフォルダを別のプロジェクトにすることの明示で、無ければサーバは 409（ProjectNestedDto）で断る。
 * dir の linkTo は、ほかの PC から受信したプロジェクトの id で、渡すと新しく作らずにそのプロジェクトのこの PC の場所にする（名前は変えない）。
 */
export type ProjectPlace = { kind: 'newDir'; name: string; gitInit: boolean; parent?: string } | { kind: 'dir'; path: string; name?: string; allowNested?: boolean; linkTo?: string };
/**
 * Claude Code と会話したフォルダの候補の 1 件（GET /api/workspace/candidates）。
 * path は git のリポジトリの根（worktree は元のリポジトリ）で、sessionCount はその下のまだプロジェクトに入っていない会話の数、
 * lastActivityAt はその中の最後の活動、worktreeCount はまとめた worktree の数である。
 */
export type FolderCandidateDto = { path: string; sessionCount: number; lastActivityAt: number | null; worktreeCount: number } & Partial<FolderCandidateHintsDto>;
/**
 * 候補の注記の符号（セットアップのすゝめ、2026-10-15）。
 * desktop-direct と downloads-direct はデスクトップとダウンロードそのものか直下、not-git は git でない、stale-30d は最後の活動が 30 日より前、single-session は会話が 1 件だけである。
 */
export type CandidateNote = 'desktop-direct' | 'downloads-direct' | 'not-git' | 'stale-30d' | 'single-session';
/**
 * クラウドで同期されている場所。
 * icloud は macOS の iCloud Drive（デスクトップと書類を含む）、onedrive は Windows の OneDrive である。
 */
export type CloudSyncedKind = 'icloud' | 'onedrive';
/**
 * 候補に足した項目（2026-10-15、hangar project candidates が読む）。
 * 初日の画面は読まない。
 * 古いサーバは付けない。
 * recentTitles は最近の会話の題（無ければ要約の 1 文、無ければ最初の発言の冒頭）を新しい順に 3 件まで、
 * isGit と gitRemote はリポジトリか、その remote（正規化した形。無ければ null）、
 * enclosedBy はほかの候補（candidate）か登録済みのプロジェクト（project）の下にあるときの、その場所（いちばん深いもの）である。
 */
export type FolderCandidateHintsDto = {
  recentTitles: string[];
  isGit: boolean;
  gitRemote: string | null;
  enclosedBy: { kind: 'candidate' | 'project'; path: string } | null;
  cloudSynced: CloudSyncedKind | null;
  notes: CandidateNote[];
};
/**
 * 候補の一覧。
 * suggestedRoot は、作成場所が空で、過半の候補が同じ親フォルダにあるときの、その親（無ければ null）。
 * unassignedTotal はこの PC の未分類の会話の総数、workspaceRoot はいまの作成場所（空なら null）である。
 * この 2 つは古いサーバは付けない。
 */
export type FolderCandidatesDto = { candidates: FolderCandidateDto[]; suggestedRoot: string | null; unassignedTotal?: number; workspaceRoot?: string | null };
/**
 * まとめて登録の 1 行の結果（2026-10-15）。
 * status は added（新しく登録した。試しなら登録する）、already（登録済み。失敗ではない）、linked（ほかの PC から受信したプロジェクトへ結び付けた）、
 * nested（登録済みのプロジェクトの下なので断った。enclosing が包むプロジェクト）、error（そのほかの理由で断った。error が理由）である。
 * name は登録する名前、sessionCount はその場で紐づく未分類の会話の数、restored はアーカイブから戻すことである。
 */
export type FolderRegisterOutcomeDto = {
  path: string;
  status: 'added' | 'already' | 'linked' | 'nested' | 'error';
  projectId?: string;
  name?: string;
  sessionCount?: number;
  restored?: boolean;
  enclosing?: EnclosingProjectDto;
  error?: string;
};
/**
 * 候補からまとめて登録した結果（POST /api/workspace/register）。failed は登録できなかったパスと理由である。
 * linked は、新しく作らずにほかの PC のプロジェクトへ結び付けたもののプロジェクトの id（projects にも入っている）。古いサーバは付けない。
 * results は行ごとの結果で、本文の並びのままである。
 * 古いサーバは付けない。
 */
export type FolderRegisterResultDto = { projects: ProjectDto[]; failed: { path: string; error: string }[]; linked?: string[]; results?: FolderRegisterOutcomeDto[] };
/**
 * まとめて登録の試し（本文に dryRun: true）。
 * 何も書かずに、行ごとの結果だけを返す。
 */
export type FolderRegisterPreviewDto = { dryRun: true; results: FolderRegisterOutcomeDto[] };
/**
 * 一覧から削除（resolve の unlink）の試し（本文に dryRun: true）。
 * sessionCount は未分類に戻る会話の数、syncing はクラウド同期を使っているか（真ならほかの PC の一覧からも消える）である。
 */
export type UnlinkPreviewDto = { dryRun: true; id: string; name: string; path: string | null; sessionCount: number; syncing: boolean };
/**
 * 作成場所を保存する前の試し（PATCH /api/settings に workspaceRoot と dryRun: true）。
 * workspaceRoot は保存する値（~ を展開したもの。空は未設定）、previous はいまの値、unchanged は値が変わらないこと（変わらなければ自動の登録は走らない）、
 * register は保存のときに自動で登録される直下のフォルダ（status は added か linked、会話の数つき）である。
 */
export type WorkspaceRootPreviewDto = { dryRun: true; workspaceRoot: string; previous: string; unchanged: boolean; register: FolderRegisterOutcomeDto[] };
/**
 * 作業フォルダの信頼（POST /api/workspace/trust）の結果。
 * dirs は信頼済みにするフォルダ（作業フォルダと、直下の git のリポジトリ）。
 * files は書く先（登録したアカウントごとの .claude.json）で、added は新しく信頼済みにした（dryRun ならする）鍵、missing はファイル（かディレクトリのフォルダ）が無くて書かなかったこと、error はそのファイルだけの失敗である。
 * consentRecorded は同意を設定に残したか（本番は書き込みが全部失敗しても残す。以後の起動で書くため）。試しは false。
 * note は、同意を残したときに利用者へ見せる 1 文（書けなかった分も含め、次の書き込みは起動のときに行う）。
 */
export type WorkspaceTrustDto = { dryRun: boolean; workspaceRoot: string; dirs: string[]; files: { file: string; added: string[]; missing: boolean; error?: string }[]; consentRecorded?: boolean; note?: string };
/**
 * まとめて登録の 1 行（POST /api/workspace/register の items）。
 * linkTo はほかの PC から受信したプロジェクトの id で、渡すと新しく作らずにそのプロジェクトのこの PC の場所にする。省けば新しく作る。
 * allowNested は、登録済みのプロジェクトの下のフォルダを別のプロジェクトにすることを明示する。無ければ、その行は失敗に入る。
 */
export type FolderRegisterItem = { path: string; linkTo?: string; allowNested?: boolean };
/** プロジェクトの参照。 */
export type ProjectRefDto = { projectId: string; name: string };
/** フォルダを下に持つ、この PC のプロジェクト（いちばん深いもの）。path はそのプロジェクトのこの PC の場所である。 */
export type EnclosingProjectDto = ProjectRefDto & { path: string };
/**
 * フォルダと結び付く、この PC に場所の無いプロジェクト（ほかの PC から受信したもの、この PC で場所が見つからなくなったもの）。
 * match は一致の強さで、remote は git の remote が同じ（強い一致）、name は名前が同じで remote が食い違わない（弱い一致）。
 * remote はそのプロジェクトの remote（正規化した形、例 `github.com/owner/repo`）。
 * deviceName と previousPath は、そのプロジェクトの場所を持つ PC の名前とそこでのパス。この PC で見つからなくなったものは、deviceName が null で previousPath がこの PC の前のパスである。分からなければ null。
 */
export type LinkCandidateDto = ProjectRefDto & { match: 'remote' | 'name'; remote: string | null; deviceName: string | null; previousPath: string | null };
/**
 * 親フォルダの直下の 1 行（GET /api/workspace/children）。
 * git はフォルダの直下に .git があること（リポジトリの中の下のフォルダは数えない）、worktree はそれがほかのリポジトリの worktree であること。
 * remote はそのリポジトリの remote（正規化した形）。sessionCount と lastActivityAt は、この PC の、作業フォルダがその下にある会話の数と最後の活動。
 * registered はこのフォルダを場所にしているプロジェクト、enclosing はこのフォルダを下に持つプロジェクト（自分は含まない）。
 * link は結び付く候補で、登録済みと worktree の行、同じプロジェクトに結び付くほかの行には付けない。
 * children は、git でなく中に git のフォルダを持つときだけ、その直下の行（さらに下は開かない）。ほかは null。
 */
export type WorkspaceChildDto = {
  name: string; path: string;
  git: boolean; worktree: boolean; remote: string | null;
  sessionCount: number; lastActivityAt: number | null;
  registered: ProjectRefDto | null; enclosing: EnclosingProjectDto | null; link: LinkCandidateDto | null;
  children: WorkspaceChildDto[] | null;
};
/** 親フォルダの直下の一覧。parent は正規化した親、enclosing は親そのものか親を下に持つプロジェクト（まとめて登録の黄のバナー）。 */
export type WorkspaceChildrenDto = { parent: string; enclosing: EnclosingProjectDto | null; children: WorkspaceChildDto[] };
/**
 * 選んだ 1 つのフォルダの事前の問い合わせ（GET /api/workspace/inspect）。新しいセッションと新しいプロジェクトのダイアログが使う。
 * registered はそのフォルダを場所にしているプロジェクト。enclosing はそのフォルダを下に持つプロジェクトで、relative はその場所からの相対パスである。
 * link は結び付く候補で、登録済みなら null。
 */
export type FolderInspectDto = {
  path: string; git: boolean; worktree: boolean; remote: string | null;
  registered: ProjectRefDto | null; enclosing: (EnclosingProjectDto & { relative: string }) | null; link: LinkCandidateDto | null;
};
/**
 * 登録しようとしたフォルダが、登録済みのプロジェクトの下にあったときの 409 の本文（POST /api/projects の dir）。
 * 画面は enclosing を添えて「別のプロジェクトにする」を選ばせ、選んだら allowNested を付けて送り直す。
 */
export type ProjectNestedDto = { error: string; code: 'project_nested'; enclosing: EnclosingProjectDto };
/** ワークスペース直下の、まだプロジェクトになっていないディレクトリ。 */
export type WorkspaceDirDto = { name: string; path: string };
export type SummarizerId = 'claude-headless';
export type SummarizerTestDto = { ok: true; id: SummarizerId; ms: number; summary: Omit<SessionSummaryDto, 'updatedAt'> } | { ok: false; tried: { id: SummarizerId; message: string }[] };

/** ここから下はクラウド同期（フェーズ 4）の DTO である。 */
/**
 * 他端末がそのセッションを実行中であることの印。
 * stale は、その PC を Worker が 3 分より前から見ていないこと（または一度も見ていないこと）を示す。
 * heartbeatAt は、同期の版 6 からその PC の最終接続（この PC の時計）で、知らなければ run の行の heartbeat_at である。名前は版 5 までのまま。
 * live・liveAt・reason は、その run の PC が見ている状態（作業中、入力待ち、休み）と、その状態になった時刻（その PC の時計）、止まっている理由である。
 * aside は、本体は入力を受け付けていて裏の作業だけが動いている印（run の行の live_aside、LiveAsideDto）で、busy の間だけ付く。
 * run の行の live_status・live_at・live_reason・live_aside をコピーしたもので、未知なら null。古いサーバは返さないので、読む側は null として読む。
 */
export type SessionLockDto = { deviceId: string; deviceName: string; runId: string; heartbeatAt: number; stale: boolean; live?: LiveStatus | null; liveAt?: number | null; reason?: StopReason | null; aside?: LiveAsideDto | null };
/**
 * 「この PC で再開」が、ほかの PC で動いている会話を止めて引き継ぐ流れ（server/src/sync/takeover.ts）。
 * asking は頼みを書いて送っている間、waiting は他の PC の応答を待っている間、receiving は他の PC が止まったあと本文がダウンロードし終えるのを待っている間である。
 * ready は引き継げる、timeout は打ち切り（TAKEOVER_TIMEOUT_MS）または頼みを運べない、cancelled は取り下げである。
 */
export type TakeoverStage = 'asking' | 'waiting' | 'receiving' | 'ready' | 'timeout' | 'cancelled';
export type TakeoverDto = { sessionId: string; deviceName: string; stage: TakeoverStage; startedAt: number; deadline: number };
/** 他の PC の応答を待つ長さ。「もう少し待つ」はその時点から同じ長さを足す。 */
export const TAKEOVER_TIMEOUT_MS = 90_000;
/** 生きたロックのある会話を、頼まずに「この PC で再開」しようとして断られたときの本文（409）。 */
export type TakeoverLockedDto = { error: string; code: 'locked' };
export type SyncStateKind = 'off' | 'idle' | 'pushing' | 'pulling' | 'paused' | 'error';
/**
 * limitedUntil は、Cloudflare の無料枠の上限に当たって退いている間の戻る時刻である。
 * ふつうは次の UTC の 0 時で、UTC の 0 時から 10 分の間に断られたときは断られた 5 分後である。
 * 退いている間の state は paused で、利用者が一時停止しているときと、退いていないときは null である。
 * paused は利用者が同期を一時停止しているか（sync_state の paused の印）である。
 * 版で止まって state が error のときも、一時停止していれば true になる。
 * pending は、送り先があって送るのを待っている変更の数である。state が off のあいだは送り先が無いので 0 にする。
 * off のあいだの変更も changes に積んであり、同期を有効にした後に送る。
 */
/** revoked は、この PC が同期から解除された（Worker が端末トークンを 401 の revoked で断った）印。そのあいだ state は error である。送らない古いサーバは偽とみなす。 */
/**
 * legacyConfig は、cloud.json が 0.8.x までの古い形式（参加用の秘密を持つ版 1）のため同期を始めていない印。
 * そのあいだ state は off で、設定の画面は未参加と見分けてクラウドの再構築を案内する。
 * 立っているときだけ true で載せ、それ以外は載せない（送らない古いサーバも偽とみなす）。
 */
/**
 * workerBlocked は、Worker の互換の版が足りなくて同期が止まっているときの印（need は必要な互換値、分からなければ null）。
 * この PC の hangar が古くて止まったときは載せない。
 */
/**
 * creator は、この PC が Worker を setup した PC か（cloud.json に Worker の名前がある）。立っているときだけ true で載せる。
 * Worker が古いとき、画面が「エージェントで調査…」の依頼の文を setup した PC 向けか否かで分けるのに使う。
 */
/**
 * workerCompat は、Worker が最後に名乗った互換の版（まだ話していなければ null）。
 * イベントの種類を出せるかを画面が決めるのに使う（eventsAvailable）。
 * 送らない古いサーバは null とみなす。
 */
export type SyncStatusDto = { state: SyncStateKind; paused: boolean; url: string | null; lastPushAt: number | null; lastPullAt: number | null; pending: number; error: string | null; deviceCount: number; limitedUntil: number | null; revoked?: boolean; legacyConfig?: boolean; workerCompat?: number | null; creator?: boolean; workerBlocked?: { need: number | null } };
/**
 * ダウンロードするのを諦めた本文。key は雲の中の鍵、attempts は試した回数、message は最後の理由。
 * 載るのはダウンロードする側（RemotePuller）の諦めだけである。
 * 上げる側の諦めは TranscriptUploader が sync_state に残していて、ここには出てこない。
 */
export type SyncSkippedDto = { key: string; attempts: number; message: string };
/**
 * 空きが足りずに、本文の取得を止めている事実（sync/puller.ts）。
 * sessions は取得していない会話の数、needBytes はその大きさ、freeBytes は止めたときの空き、reserveBytes は残す分（5 GB かディスクの 10% の小さい方）である。
 */
export type SyncDiskShortDto = { sessions: number; needBytes: number; freeBytes: number; reserveBytes: number };
/**
 * 同期の状態に添える付録。
 * SyncStatusDto を組み立てる SyncEngine は、どちらの値も持っていない。
 * 諦めた本文を覚えているのは RemotePuller で、取り残しを数えられるのは TranscriptUploader だけである。
 * そこで、配るところで添える。HTTP の応答（bootstrap と /sync/status と /sync/now と /sync/pause）も、
 * websocket の sync.status も、同じ付録を運ぶ。片方だけにすると、画面の件数が古いまま貼り付く。
 * sweepPending は、今後上がる本文の件数である。
 * 消したセッションの本文と、上げるのを諦めた本文は入らない（諦めた本文は skipped として別に出るので、入れると二重に数える）。
 * 数えられないときは null になる（同期を設定していない端末）。
 * oncePass は、一時停止のまま利用者が「今すぐ同期」で頼んだ 1 周の最中かどうかである。
 * そのあいだも state は paused のままなので、進んでいることはこの印でしか分からない。
 */
export type SyncDetailDto = {
  skipped: SyncSkippedDto[]; sweepPending: number | null; oncePass: boolean;
  /** 空きが足りずに取得を止めているときの事実。止めていなければ null。 */
  diskShort: SyncDiskShortDto | null;
};
/** 同期の状態の応答。SyncStatusDto に付録を足したものである。 */
export type SyncStatusBody = SyncStatusDto & SyncDetailDto;
/**
 * 設定のクラウド同期の節の PC の一覧（GET /api/sync/cloud-devices）。この PC に self の印を付ける。
 * 端末の並びと、参加日、最終接続、解除、トークンの期限は Worker の devices から取る。
 * 名前と OS（platform）は封じた名簿から取り、名簿に無い端末は name と platform が null の「名前のわからない端末」である。
 * IP と所在地は持たない。
 * state は、ok（一覧が取れた）、off（同期していない）、outdated（Worker が版 5 より古く、一覧と解除の口を持たない）、
 * unreachable（Worker に繋がらない、または一覧の問い合わせが失敗した）、revoked（この PC が解除されている）である。
 * creator は、この PC がクラウドを作った PC か（cloud.json に Worker の名前がある）。参加を解除すると teardown できなくなる旨を出すのに使う。
 * message は ok と off のほかで、画面に出す理由の文（サーバの言語）。
 */
export type CloudDeviceDto = {
  id: string;
  kind: 'pc' | 'mobile';
  name: string | null;
  platform: string | null;
  joinedAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
  /** トークンの期限。null なら期限なし。 */
  expiresAt: number | null;
  self: boolean;
};
export type CloudDevicesDto = { state: 'ok' | 'off' | 'outdated' | 'unreachable' | 'revoked'; devices: CloudDeviceDto[]; creator: boolean; message: string | null };
/**
 * スマホを接続する QR（POST /api/sync/mobile-pairing）。押すたびに Worker から新しい券を取る。
 * ready の pairText は PairingBlob（スマホ用の暗号鍵を含む）を base64url にしたもので、pairUrl は `<Worker の URL>/app/#pair=<pairText>`。
 * どちらも QR と「文字列をコピー」にだけ使い、ログや PC が開く URL に載せない。参加の秘密そのものは含まない。
 * not-joined は同期に参加していない、worker-too-old は Worker の版が足りない（compat は名乗った版、分からなければ null）、rate-limited は券の取りすぎ（10 分に 5 枚）。
 * pairId は券の印（券のハッシュで、券の平文ではない）で、GET /api/sync/mobile-pairing/:pairId（MobilePairedDto）に渡す。
 */
export type MobilePairingDto =
  | { state: 'ready'; pairUrl: string; pairText: string; expiresAt: number; pairId: string }
  | { state: 'not-joined' }
  | { state: 'worker-too-old'; compat: number | null }
  | { state: 'rate-limited' };
/**
 * QR を出している間に設定の画面が見る口（GET /api/sync/mobile-pairing/:pairId）。
 * paired は、その券で接続し、PC が keybox を置き終えたスマホ。まだなら null。サーバーはローカルの記録だけを返し、Worker には問い合わせない。
 */
export type MobilePairedDto = { paired: { id: string; name: string } | null };
/** shell はその端末の包み方（hangar shell install）の状態。まだ知らせてこない古い版の端末は null になる。 */
export type DeviceDto = { id: string; name: string; platform: string; lastSeenAt: number | null; self: boolean; shell: ShellHookStateDto | null };
export type ShellHookStateDto = 'on' | 'off' | 'unsupported';
/** Settings の「外のターミナル」。state はこの PC の状態、command は入れるために貼るコマンド。 */
export type ShellHookDto = {
  state: ShellHookStateDto; zshrc: string; line: string; command: string;
  /** この OS で包みを作るか。Windows では偽で、画面はシェル連携の節ごと出さない。送らない古いサーバは真とみなす。 */
  osSupported?: boolean;
};
/**
 * Claude Code の設定の同期（docs/superpowers/specs/2026-10-09-config-sync-rebuild-design.md）の形。
 */
/** 運ぶ項目の種類。settings は settings.json の鍵 1 つが 1 項目で、memory はプロジェクトのメモリと ~/.claude/memory の下のファイル。 */
export type ConfigItemKind = 'claude-md' | 'settings' | 'keybindings' | 'skills' | 'commands' | 'agents' | 'memory'
  // 後の対象が使う種類（v0.12.0）。古い版は知らない id と一緒にこの種類も読み飛ばす。
  | 'claude-mcp' | 'claude-hooks' | 'claude-statusline' | 'plugins' | 'codex-file' | 'codex-config' | 'codex-mcp' | 'opencode-file' | 'opencode-config' | 'opencode-cli' | 'opencode-mcp' | 'agents-skills' | 'hangar-pref';
/** 実行の印。hooks はフロントマターの hooks、shell は本文のコマンド実行（`!`）、script は skills の下の本文でないファイル。 */
export type ConfigExecMark = 'hooks' | 'shell' | 'script';
/** 他の PC から受信した skills、commands、agents の承認の仕方。each は項目ごとに毎回、auto は自動。 */
export type ConfigApproval = 'each' | 'auto';
/** settings.json の鍵を運ばない理由。 */
export type ConfigDropReason = 'execution' | 'path' | 'auth' | 'machine' | 'unknown';
export type ConfigOutgoingItemDto = { id: string; kind: ConfigItemKind; label: string; size: number; marks: ConfigExecMark[]; /** settings の鍵の値（JSON、長いときは切る）。ほかの種類は null。 */ value: string | null };
export type ConfigOutgoingDto = {
  /** 新しい実装を入れているか。切のままでも一覧は読める（入れる前に何が出るかを見せるため）。 */
  enabled: boolean;
  items: ConfigOutgoingItemDto[];
  droppedKeys: { key: string; reason: ConfigDropReason }[];
  /** 送らなかった項目の数（GET /api/config-sync/unsent の長さから、知らないキーを除いたもの）。 */
  unsentCount: number;
  /** 知らないキー（unknown-key）の数。利用者が選べるものではないので unsentCount に入れず、画面は別の群として見せる。この項目を知らない古いサーバは返さないので、読む側は 0 として読む。 */
  unknownKeyCount?: number;
  lastSentAt: number | null;
};
/** 受信した変更の操作。conflict はローカルと他の PC の両方が変えた（または片方が消した）もの。 */
export type ConfigInboxOp = 'create' | 'overwrite' | 'delete' | 'conflict';
/** 適用できない理由。no-project は、そのプロジェクトがこの PC に無いメモリ。local-blocked は、ローカルに同名のものがあるが運べない（リンク、大きすぎる、読めない、件数の上限）ので、黙って上書きしない。 */
/**
 * 受信した項目をこの PC に書けない理由。no-project は対応するプロジェクトが無い、local-blocked はローカルの同名のものが運べない。
 * other-os は送り手と OS が違う（フックとステータス行）、outside-claude はフックが `~/.claude` の外を指す、hangar-wrapper は Hangar の包みを指す、
 * local-marketplace はプラグインの配布元が送り手の PC のフォルダを指す、command-missing は MCP の起動するコマンドがこの PC に無い、
 * marketplace-missing は Codex のプラグインの配布元（`[marketplaces.*]` と plugins/cache）がこの PC に無い。
 */
export type ConfigHeldReason = 'no-project' | 'local-blocked' | 'other-os' | 'outside-claude' | 'hangar-wrapper' | 'local-marketplace' | 'command-missing' | 'marketplace-missing';
export type ConfigInboxItemDto = {
  id: string; kind: ConfigItemKind; label: string; op: ConfigInboxOp;
  fromDeviceId: string; fromDevice: string; size: number; marks: ConfigExecMark[];
  /** 中身の先頭（本文でないものは空）。 */
  head: string;
  held: ConfigHeldReason | null;
  /** 項目ごとの承認が要るか（その種類の状態が confirm のとき。configKinds）。 */
  needsApproval: boolean;
  /** この PC の環境に無い `{env:X}` の X（opencode の設定と MCP の項目）。無ければ欄ごと省く。 */
  missingEnv?: string[];
};
/**
 * 書き戻しの入れ物 1 つの、適用内容の確認に出す場所。name は入れ物の名前（claude、claude-mcp、codex、codex-mcp、opencode、opencode-mcp、agents-skills、hangar）。
 * dir は書き込み先、backup は控えの世代の保存先（末尾に区切りを付ける）で、どちらも利用者のホームの下なら `~` で始めた表示用の形。控えを取らない入れ物（hangar）は backup が null。
 */
export type ConfigStoreDto = { name: string; dir: string; backup: string | null };
/** stores と backupsRoot（控えの世代の保存先の親、表示用の形）は適用内容の確認の説明文に使う。この項目を知らない古いサーバは返さない。 */
export type ConfigInboxDto = { items: ConfigInboxItemDto[]; approval: ConfigApproval; stores?: ConfigStoreDto[]; backupsRoot?: string };
export type ConfigConflictSideDto = { deviceName: string; at: number | null; size: number };
export type ConfigConflictDto = { id: string; kind: ConfigItemKind; label: string; marks: ConfigExecMark[]; local: ConfigConflictSideDto | null; remote: ConfigConflictSideDto | null; /** ローカルから他の PC への差分。 */ diff: RetentionPreviewLine[] };
export type ConfigUnsentKind = 'permission-rule' | 'secret' | 'unknown-key';
export type ConfigUnsentItemDto = { id: string; kind: ConfigUnsentKind; itemId: string; label: string; reason: string; allowed: boolean };
export type ConfigUnsentDto = { items: ConfigUnsentItemDto[] };
/** target は世代の対象（claude、codex、opencode、agents-skills など）。この項目を知らない古いサーバは返さないので、読む側は省かれたら claude として読む。 */
export type ConfigBackupGenerationDto = { name: string; at: number | null; files: number; target?: string };
export type ConfigBackupsDto = { generations: ConfigBackupGenerationDto[] };
/** 承認の選択 1 件。take が remote なら他の PC の中身を採り、mine ならローカルを採る（ローカルは書き換えず、基準だけを進める）。 */
export type ConfigApplyOrderEntryIn = { id: string; take?: 'remote' | 'mine' };
export type ConfigApplyOrderItemDto = {
  id: string; kind: ConfigItemKind; op: ConfigInboxOp; take: 'remote' | 'mine'; fromDeviceId: string; sha256: string; /** 書き込み先。ファイルは設定の入れ物からの相対パス、settings は `settings.json#<鍵>`。 */ target: string;
  /**
   * ローカルと他の PC を合わせた中身の指紋（メモリの索引 MEMORY.md の競合を、サーバが自動で行の和にしたときだけ）。
   * 中身は hangar の保存先（claude-config/merged/<指紋>）にあり、書くのはこの中身で、基準は他の PC の指紋（sha256）へ進める。
   */
  merged?: string;
};
/** 適用の指示書。サーバは ~/.claude に書かず、Rust 側の命令と hangar config apply が読む。 */
export type ConfigApplyOrderDto = { createdAt: number; items: ConfigApplyOrderItemDto[] };
/** 設定の入れ物を管理しているツール（SPEC 8 章）。表示のためだけで、同期は止めない。 */
export type ConfigVcsTool = 'git' | 'chezmoi' | 'yadm' | 'stow';
/** 入れ物ごとの検出。tools が空の入れ物は載せない。 */
export type ConfigVcsDto = { target: string; tools: ConfigVcsTool[] };
/** 対象ごとの知らせ。両方ある opencode.json と opencode.jsonc（opencode は jsonc を読み、json に書く）。 */
export type ConfigNoticeDto = { target: string; code: 'both-json-jsonc' };
export type ConfigSyncDto = {
  enabled: boolean;
  /** スイッチは入っているが、Worker がまだ束の行を知る版に到達していないので、送っていない（Worker の更新待ち）。Worker の版がまだ分からないあいだは偽。 */
  workerPending: boolean;
  approval: ConfigApproval;
  /** 適用できる変更の数（競合と保留を除く）。 */
  incoming: number;
  conflicts: number;
  held: number;
  /** 送らなかった項目の数。知らないキーは入れない（unknownKeyCount）。ベルの数にもこちらを使う。 */
  unsent: number;
  /** 知らないキー（unknown-key）の数。0 のときも返す。この項目を知らない古いサーバは返さない。 */
  unknownKeyCount?: number;
  backups: number;
  applyOrder: { count: number; createdAt: number } | null;
  lastSentAt: number | null;
  /** 入れ物が git や dotfiles のツールで管理されているか（対象ごと、管理されているものだけ。印が無ければ欄ごと省く）。この項目を知らない古いサーバは返さないので、読む側は空として読む。 */
  vcs?: ConfigVcsDto[];
  /** 対象ごとの知らせ。無ければ欄ごと省く。 */
  notices?: ConfigNoticeDto[];
  /** リンクだったので運ばなかった項目の相対パス（種類ごと。`skills/benkyo` など）。最後に集めた結果で、無ければ空。この項目を知らない古いサーバは返さないので、読む側は空として読む。 */
  linkSkipped?: Partial<Record<ConfigItemKind, string[]>>;
  /** 種類ごとの項目の数（送らない保留の項目は除く）。最後に集めた結果から数え、集め直さない。まだ集めていなければ空。数が 0 の種類は含めない。この項目を知らない古いサーバは返さないので、読む側は空として読む。 */
  kindCounts?: Partial<Record<ConfigItemKind, number>>;
  /** 確認で待つ件数（種類の状態が確認か権限の鍵で、競合と保留を除く）。ヘッダのバッジは askCount と conflicts を足して出す。この項目を知らない古いサーバは返さない。 */
  askCount?: number;
  /** 自動で入って、まだ見ていない適用の回数。この項目を知らない古いサーバは返さない。 */
  autoUnseen?: number;
  /** 適用の履歴（新しい順に 20 件）。この項目を知らない古いサーバは返さない。 */
  history?: ConfigHistoryDto[];
  /** 最後の自動の適用が失敗したときの時刻と理由。次に成功するか、適用するものが無くなると null。この項目を知らない古いサーバは返さない。 */
  lastAutoError?: { at: number; message: string } | null;
};
/** 適用の履歴の 1 項目。 */
/** 履歴の項目の操作。merge は、競合をローカルと他の PC の行の和で解いたもの（メモリの索引）。 */
export type ConfigHistoryOp = ConfigInboxOp | 'merge';
export type ConfigHistoryItemDto = { id: string; kind: ConfigItemKind; label: string; op: ConfigHistoryOp; /** いま 1 項目だけ戻せるか（控えの世代が残っていて、戻し済みでなく、戻し方がある項目）。hangar の好みは控えが無いので偽。サーバが dto を作るときに足す。この項目を知らない古いサーバは返さない。 */ restorable?: boolean };
/**
 * 適用の履歴の 1 回（config_history の 1 行）。mode は auto（到着した束をサーバが適用した）か manual（人が Rust 側の命令や hangar config apply で適用した）。
 * generations は対象ごとの控えの世代名で、undone はあとから戻した項目の id。fromDeviceId は項目の元の端末で、元が 1 つでなければ null。
 */
export type ConfigHistoryDto = {
  id: number; at: number; mode: 'auto' | 'manual';
  fromDeviceId: string | null; fromDevice: string | null;
  items: ConfigHistoryItemDto[];
  generations: { target: string; name: string }[];
  undone: string[];
  seen: boolean;
};
/**
 * 「場所を再指定」で選んだフォルダが、この PC で別のプロジェクトの場所になっているときの 409。
 * from はまとめる方、conflict は残す方で、path は正規化したフォルダである。
 * まとめるときは、from のプロジェクトへ同じ path と merge: true を送り直す（既に両方の場所になっているときは、選んだ方が残す方のこともある）。
 * merged はまとめた後の姿で、roots は PC ごとの場所（here はこの PC、deviceName は分からなければ null）、sessions は残す方の、fromSessions はまとめる方のセッションの数である。
 */
export type ProjectSameFolderDto = {
  error: string;
  code: 'project_same_folder';
  from: ProjectSameFolderRef;
  conflict: ProjectSameFolderRef & { path: string };
  merged: { roots: { deviceName: string | null; path: string; here: boolean }[]; sessions: number; fromSessions: number };
};
export type ResumeHereConflictDto = { error: 'local_smaller'; localSize: number; remoteSize: number };
/**
 * 再開の要求（POST /api/sessions/:id/resume）で、hangar では終わった扱いの run の claude がまだ動いているときにどうするか。
 * stop はその claude を止めてから再開し、ignore は止めずに再開する。付けなければ、残っていれば StrayProcessDto の 409 で断る。
 */
export type ResumeStray = 'stop' | 'ignore';
/** 再開を、終わった扱いの run の claude（pid）が動き続けていることで断った 409。 */
export type StrayProcessDto = { error: string; code: 'stray_process'; pid: number };
/**
 * 「この PC で再開」の確認に出すもの（GET /api/sessions/:id/resume-here）。
 * from は会話を最後に動かした PC（run が無ければ作った PC）と、その作業ディレクトリと、最後に使った日時である。
 * to はこの PC と、再開するときの作業ディレクトリ（前の PC のプロジェクトの場所からの相対を、この PC の場所に継いだもの）。
 * この PC でプロジェクトの場所が決まらなければ to.path は null で、再開はできない。
 * platform は devices.platform（darwin、win32 など）で、画面が辞書で OS の名前にする。
 */
export type ResumeHerePlanDto = {
  sessionId: string;
  from: { deviceName: string | null; platform: string | null; path: string; lastAt: number | null };
  /**
   * path は再開する作業ディレクトリで、場所が決まらなければ null。
   * createsFolder は、そのフォルダを再開の前に作るか（ほかの PC のクイックセッションを quick-sessions の下で再開するとき）。古いサーバは送らない。
   */
  to: { deviceName: string | null; platform: string | null; path: string | null; createsFolder?: boolean };
  /** この PC のトランスクリプトをほかの PC のコピーで置き換えるとき（ResumeHereReplaceDto）。ローカルに無いか、ローカルの方が大きいか同じなら null。 */
  replace: ResumeHereReplaceDto | null;
  /**
   * ほかの PC の run が生きているとき（応答が途絶えたものを含む）。確認の 1 枚が、停止して引き継ぐか、応答のない他の PC を引き継ぐかを決める。
   * 他の PC が作業中かどうかは共有しないので載せない。生きた run が無ければ null。
   */
  lock: { deviceName: string; stale: boolean; heartbeatAt: number } | null;
};
/**
 * 「この PC で再開」で、ローカルのトランスクリプトを置き換えること（A → B → A と戻ったとき）。
 * ahead はローカルがほかの PC のコピーの先頭部分（ほかの PC がこの続きを進めた）、diverged は先頭部分でない（この PC でも別の続きを進めた）。
 * どちらも置き換える前に控えを取る。確認の 1 枚が 1 行で言い、承認は上書きつきで送る。
 */
export type ResumeHereReplaceDto = { kind: 'ahead' | 'diverged'; localSize: number; remoteSize: number };

/**
 * 設定の「使用量と費用」に出す形。端末のサーバが Worker の /usage から作る。
 * source が unknown のときは、Cloudflare の数を取れていない（トークンが無い、一時停止や上限で問い合わせていない、取れないまま失敗した）。
 * そのとき今日の数は null で、plan と month も null である。hangar は量を数えない（段 1、D4）。
 * stale は最後の取得が失敗していること（値は最後に取れたもの）。notice はトークンの失効など、画面に添える 1 行。
 */
export type CloudUsageDto = {
  source: 'cloudflare' | 'unknown';
  fetchedAt: number | null;
  stale: boolean;
  notice: string | null;
  limits: { d1RowsPerDay: number; workersRequestsPerDay: number };
  today: { d1RowsWritten: number | null; workersRequests: number | null; resetAt: number };
  plan: { workersPaid: boolean; r2Paid: boolean } | null;
  month: { periodStart: string; periodEnd: string | null; throughDay: string | null; billedUsd: number; rows: { label: string; consumed: number; unit: string; included: number | null }[] } | null;
};

/** 初期プロンプト欄の `/` の候補の出どころ。 */
export type PromptCommandSource = 'project' | 'user' | 'plugin' | 'builtin';
/** 初期プロンプト欄の `/` の候補。uses は、セッションの最初の一言になった回数。 */
export type PromptCommandDto = { name: string; description: string; argumentHint: string | null; source: PromptCommandSource; uses: number };
/** `~/.agent-hangar/drops/` に置いたファイル。 */
export type DropDto = { path: string; name: string; size: number };

/**
 * 設定の「Claude Code の指示 / MCP を渡す」の下に出す、入にしたら何を渡すかの一覧（GET /api/share/preview?agent=）。
 * 作業フォルダは決まらないので、利用者の CLAUDE.md と利用者の MCP の登録だけで作る。秘密（env、headers の値）は載せない。
 * status は指示のファイルの扱い（inline は本文を追記に入れる、pointer は場所だけ、native は作業フォルダの分を Codex が自分で読む、agentsMd は AGENTS.md を優先、unreadable は読めない）。
 * mcp の skipped は渡さない理由で、無ければ渡す。envName は missingEnv のとき、足りない環境変数の名前である。
 */
export type SharePreviewAgent = 'codex' | 'opencode';
export type ShareFileStatus = 'inline' | 'pointer' | 'native' | 'agentsMd' | 'unreadable';
export type ShareSkipReasonDto = 'agentsMd' | 'conflict' | 'sse' | 'missingEnv' | 'disabled' | 'unapproved' | 'invalid' | 'reserved';
export type SharePreviewDto = {
  files: { path: string; scope: 'user' | 'project' | 'local'; status: ShareFileStatus }[];
  mcp: { name: string; source: 'user' | 'local' | 'project'; transport: 'stdio' | 'http' | 'sse'; skipped?: ShareSkipReasonDto; envName?: string }[];
};

/** 設定の別の PC のアカウントのログインを頼む本体（POST /api/peer/account-login）。start は開始、code は承認ページのコードの送信（url は画面に出ていた URL）、cancel は中止。 */
export type PeerLoginBody = { deviceId: string; account: string; op: 'start' | 'code' | 'cancel'; code?: string; url?: string };
/** 別の PC のログインの頼みの答え。message は画面にそのまま出す文で、reason は断りの理由の印（code-rejected、code-mismatch など）である。 */
export type PeerLoginOutcomeDto = { ok: true } | { ok: false; reason: string; message: string };
