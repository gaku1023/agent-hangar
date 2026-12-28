import type { EventCreateInput, HeldChoiceDto, WakeOn } from './eventTrigger.ts';
import type { ScheduleInput, SchedulePatch } from './schedule.ts';
import type { AgentKind } from './agents.ts';
import type { ConfigApplyOrderEntryIn, FolderRegisterItem, InstructionFileKind, PeerLaunchBody, ProjectPlace, ProjectStatus, ResolveAction, ResumeStray, RetentionFrom, SettingsDto, SharePreviewAgent } from './api.ts';
import type { LiveFilter } from './liveFilter.ts';
import type { Route } from './route.ts';
import type { OnReminder, SessionStatus } from './sessionState.ts';
import type { SetupTarget } from './setup.ts';
import type { KnownEditorId } from './editor.ts';

export type ProjectId = string;
export type SessionId = string;
export type RunId = string;
export type TabId = string;
export type TodoId = string;
export type ArtifactId = string;
/** 分割の木の葉（ペイン）と節の id。 */
export type PaneId = string;
/** ペインを置く辺。center は置き換え（ドラッグでは入れ替え）。 */
export type PaneDropSide = 'left' | 'right' | 'up' | 'down' | 'center';
/** プロジェクト画面の右パネルの節。並びは画面の上からの順である。 */
export const PROJECT_RAIL_SECTIONS = ['todo', 'instructions', 'artifacts', 'git'] as const;
export type ProjectRailSection = (typeof PROJECT_RAIL_SECTIONS)[number];

/**
 * 一覧と検索の絞り込み。
 * 期間は相対の日数（今日を含めて何日分か）で持ち、時刻には問い合わせる瞬間に直す。
 * 絶対の時刻で持つと、時間が経つにつれて選んだ期間と中身が食い違う。
 * status はセッションの状態のタブ（★）。active は状態が無いもの（動いているかは問わない）、proposed は Claude の提案が残っているもの。
 * 無ければ「すべて」で、条件を入れたときだけ Archived を除く（presenters/sessions.ts と、サーバの検索の hideArchived）。
 */
/** 止まっている理由の絞り込み（is:permission、is:limited）。limited は使用制限とリセット済みの両方である（shared の matchesStopFilter）。 */
export type StopFilter = 'permission' | 'limited';
export type SearchFilter = { projectId?: string; days?: number; until?: number; live?: LiveFilter; stop?: StopFilter; file?: string; status?: SessionStatus | 'active' | 'proposed' };
/** 状態のタブの値（「すべて」以外）。 */
export type StatusFilter = NonNullable<SearchFilter['status']>;
/**
 * 起動の指定。cwd は作業の場所で、プロジェクトの場所の下のフォルダから始めるときに渡す（0.6.1）。
 * 省けばプロジェクトの場所で起動する。プロジェクトの場所の外は断る。セッションは projectId のプロジェクトに入る。scratch では使わない。
 * agent は起動するエージェントで、省けば Claude Code である。opencode（ベータ）は設定で有効にしたときだけ起動できる。
 * mode と autoApprove は opencode だけが読む。mode は opencode のエージェント（build、plan など）、autoApprove は `--auto` で、Claude Code では捨てる。
 * account、effort、permissionMode、worktree、addDirs は Claude Code だけのもので、opencode に付けると断る。
 */
/**
 * 「エージェントで調査…」で、新しいセッションのダイアログへ渡すエラーの事情（TODO 01a185d6）。
 * op は何をしたときのエラーか、message はエラーの文。agent と accountId はエラーに絡むもの（分かれば）、sessionId は再開とフォークの元。
 * code はエラーのコード、files は絡むファイルの名前。どれも分かるときだけ付ける。
 */
export type InvestigateErrorOp = 'launch' | 'resume' | 'fork' | 'accountSwitch' | 'accountLinks' | 'linkRepair' | 'accountAdd' | 'sync' | 'cloud' | 'summary' | 'editor' | 'opencodeProvider' | 'remoteShell';
/** エラーではない注意から調べるときの op。その場で直すボタンの無い注意にだけ置く（互換のずれ、空き不足、エージェントの版、クラウドの古い形式）。 */
export type InvestigateNoticeOp = 'compat' | 'disk' | 'agentVersion' | 'cloudLegacy' | 'workerOutdated';
export type InvestigateOp = InvestigateErrorOp | InvestigateNoticeOp;
const NOTICE_OPS: ReadonlySet<InvestigateOp> = new Set<InvestigateNoticeOp>(['compat', 'disk', 'agentVersion', 'cloudLegacy', 'workerOutdated']);
/** 注意から調べる op か。依頼の文、引用の頭の語、ボタンの title が変わる。 */
export const isNoticeOp = (op: InvestigateOp): op is InvestigateNoticeOp => NOTICE_OPS.has(op);
/** Worker が古くて止まった機能。launch は別の PC への起動、sync は同期の停止、config は設定の同期、phone はスマホ、peerChat は別の PC の会話の閲覧。 */
export type WorkerFeature = 'launch' | 'sync' | 'config' | 'phone' | 'peerChat';
/**
 * op が workerOutdated のとき、止まった機能と、その機能に必要な Worker の互換値（分かれば）。
 * Worker が名乗った互換値と、この PC が Worker を setup した PC かは、依頼を組むときに Store の sync から読む。
 */
export type InvestigateWorker = { feature: WorkerFeature; need?: number | null; have?: number | null };
export type InvestigateContext = { op: InvestigateOp; message: string; agent?: AgentKind; accountId?: string; sessionId?: SessionId; code?: string; files?: string[]; worker?: InvestigateWorker; /** op が remoteShell のとき、つなげなかった他の PC の名前と、つなごうとした宛先と、ssh の最後の 1 行。 */ remote?: { device: string; address?: string; detail?: string } };
/**
 * 新しいセッションのダイアログを、中身を埋めて開くときの種（session.new.open の seed）。
 * request は依頼の文（欄で書き換えられる）、quote はエラーの引用（欄の中に分けて見せ、送るときに依頼の文の後に足す）。
 * accounts はエージェントごとに選んでおくアカウントの id。下書きは上書きせず、閉じても残さない。
 */
export type NewSessionSeed = { request: string; quote: string; accounts?: { 'claude-code'?: string; codex?: string }; /** info は引用を中立の色で見せる（注意とセットアップの状況）。無ければエラーの色。 */ tone?: 'info';
  /** 「同じ設定で新しいセッション…」で入れる元の会話の値。あればチップの前回値より先に使う。 */
  settings?: { agent: AgentKind; model: string | null; effort: string | null; permissionMode: string | null; mode: string | null; addDirs: string[] };
  /** 元の会話から分岐して始められるとき（Claude Code で、本文があり、止まっている会話）。見出しの「この会話の続きから」と、入力欄の上の元の会話のカードに使う。 */
  fork?: { sessionId: string; name: string; last: string | null } };
/**
 * 人のいない起動元。schedule は予定や出来事による自動の実行、session は別の会話（MCP の create_session、ほかの PC の会話からの頼み）。
 * 人が起動したときは付けない。起動の指示（server の launch/injection.ts）で、問いで止まらない段に替える。
 */
export type LaunchedBy = 'schedule' | 'session';
export const isLaunchedBy = (v: unknown): v is LaunchedBy => v === 'schedule' || v === 'session';
export type LaunchParams = { /** 人のいない起動元。人が起動したときは省く。 */ launchedBy?: LaunchedBy; projectId?: string; scratch?: boolean; name?: string; prompt?: string; model?: string; effort?: string; permissionMode?: string; worktree?: string; addDirs?: string[]; account?: string; cwd?: string; agent?: AgentKind; mode?: string; autoApprove?: boolean; prepKey?: string; prepChoice?: import('./launchPrep.ts').LaunchPrepChoice;
  /** 「この会話の続きから」。元の会話の hangar の id。Claude Code だけで、元の会話のプロジェクトと cwd で起動する（projectId、scratch、cwd、worktree は効かない）。 */
  fork?: string };
/** 設定の同期（作り直した実装）のダイアログ。send は送るものの一覧、review は適用内容の確認、approve は受信したスキルなどの承認、conflicts は競合。 */
export type ConfigSyncPart = 'send' | 'review' | 'approve' | 'conflicts';
export type PaletteCommand = { id: string; label: string };
export type Settings = SettingsDto;

export type UiAction =
  | { type: 'nav.go'; to: Route }
  // 履歴を 1 つ戻る / 進む。ブラウザの戻ると同じもので、2 本指のスワイプもここへ来る。
  | { type: 'nav.back' } | { type: 'nav.forward' }
  | { type: 'shortcuts.open' }
  | { type: 'palette.open' } | { type: 'palette.close' } | { type: 'palette.run'; command: PaletteCommand }
  // filter は Home の欄で Enter したときに、欄を読んだ条件をまるごと渡す（欄が正）。無ければ今の絞り込みを保つ（パレットの全文検索）。
  | { type: 'search.query'; text: string; filter?: SearchFilter } | { type: 'search.filter'; patch: Partial<SearchFilter> }
  // ローカルで組む平らな一覧（タブ・条件。語も触ったファイルも無いとき）のページを移る。page は 1 から数える。検索の結果は search.more で読み足す。
  | { type: 'search.page'; page: number }
  // 検索の結果の末尾の「さらに N 件を読み込む」。いま持っている行の続きを読み足す（置き換えない）。
  | { type: 'search.more' }
  // 検索の結果の並び（一致順か新しい順）を選ぶ。端末ごとに覚える。
  | { type: 'search.sort'; sort: import('./api.ts').SearchSort }
  // 1 ページの件数を変える（25・50・100・200）。どの一覧も同じ件数を使う。セッション一覧は見ていた先頭の行を含むページに留まる。
  | { type: 'list.pageSize'; size: number }
  // 「条件をクリア」。語と絞り込みをまとめて外す。
  | { type: 'search.clear' }
  | { type: 'project.open'; id: ProjectId } | { type: 'project.setStatus'; id: ProjectId; status: ProjectStatus }
  // プロジェクトの名前を変える。見出しの (i) のポップオーバーから出す。
  | { type: 'project.rename'; id: ProjectId; name: string }
  | { type: 'project.new.open' } | { type: 'project.new.submit'; place: ProjectPlace; startSession: boolean }
  // まとめて登録のダイアログ（初日のプロジェクト。2026-10-13）。source は開いた時点の見方で、省けば Claude Code と会話したフォルダ、folder はフォルダの中から（0.6.1）。
  // submit は選んだフォルダをまとめて登録し、workspaceRoot があれば先に新しいフォルダの作成場所にする。items は行ごとの結び付け先（linkTo）と入れ子の明示（allowNested）を持つ。
  | { type: 'project.candidates.open'; source?: 'talked' | 'folder' } | { type: 'project.candidates.submit'; items: FolderRegisterItem[]; workspaceRoot: string | null }
  // 「フォルダの中から」の親フォルダの直下を読む（GET /api/workspace/children）。parent は打たれたままのパスで、~ はサーバが直す。
  | { type: 'project.folders.load'; parent: string }
  // 起動と作成のダイアログの「ほかの場所を選ぶ…」と、作成場所が空のときの「作成場所」の「選ぶ…」。デスクトップアプリの中だけで出す。
  | { type: 'folder.pick' }
  // 選んだ 1 つのフォルダの事前の問い合わせ（0.6.1）。登録済みのプロジェクトの下か、ほかの PC から受信した同じプロジェクトがあるかを読む。
  // 答えは Store の folderInspect に入り、新しいセッションと作成のダイアログが読む。name は作成のダイアログで名前を直したときだけ添える（弱い一致をその名前で見る）。
  | { type: 'folder.inspect'; path: string; name?: string }
  // 新しいセッションで opencode（ベータ）を選んだときの、モードとモデルの一覧（GET /api/opencode/options）。dir はその場所（opencode.json の重なりが場所で変わる）で、null はホーム。
  // 答えは Store の opencodeOptions に入る。最後に頼んだ 1 件だけを持つ。refresh はローカルの一覧を使わずに取り直す（モデルのポップオーバーの LM Studio の「再読み込み」）。
  | { type: 'opencode.options'; dir: string | null; refresh?: boolean }
  // 新しいセッションで Codex（ベータ）を選んだときの、モデルと推論の段階の一覧（GET /api/codex/options）。答えは Store の codexOptions に入る。refresh はローカルの一覧を使わずに取り直す。
  | { type: 'codex.options'; refresh?: boolean }
  // 選んだ PC への起動。人が選んだので承認は要らない。置けたらダイアログを閉じ、起きたかどうかは後からサーバが通知カードで知らせる。断られたらダイアログの中に出す。
  | { type: 'session.new.submitPeer'; body: PeerLaunchBody }
  // 設定の「連携 › opencode › プロバイダー」（ベータ）。どれも答えは Store の opencodeProviders に入る。
  // key は API キーで接続する（変更も同じ）。API キーは opencode の integration に渡すだけで、Store にも残さない。
  // custom は OpenAI 互換のサーバー（opencode.json に書く）、model はモデル ID の追加、login はログインを始め、poll で進みを聞き、code でコードを送り、cancel で取り消す。
  | { type: 'opencode.providers.load' } | { type: 'opencode.providers.key'; id: string; key: string } | { type: 'opencode.providers.disconnect'; id: string }
  | { type: 'opencode.providers.model'; id: string; model: string } | { type: 'opencode.providers.custom'; name: string; url: string; apiKey?: string }
  | { type: 'opencode.providers.login'; id: string; method: string } | { type: 'opencode.providers.login.poll' } | { type: 'opencode.providers.login.code'; code: string } | { type: 'opencode.providers.login.cancel' }
  // 新しいセッションのモデルのポップオーバーの「プロバイダーを管理…」。ダイアログを閉じて設定へ移り、設定に「‹ 新しいセッションに戻る」を出す。back はダイアログを同じ開き方で開き直す。
  | { type: 'opencode.providers.manage' } | { type: 'opencode.providers.back' }
  // 作成のダイアログで、選んだフォルダが登録済みのプロジェクトの下だったとき、そのプロジェクトを開く（startSession が偽）か、そのフォルダで始める（真）。
  | { type: 'project.new.enclosing'; projectId: ProjectId; dir: string; startSession: boolean }
  | { type: 'project.resolve.open'; id: ProjectId }
  // 一覧から削除（unlink）は同期で他の端末へも広がるので、confirmed が無ければ先に確認を出す。
  | { type: 'project.resolve'; id: ProjectId; action: ResolveAction; confirmed?: boolean }
  // once は「今回は <名前> で開く」のエディタ（エディタが見つからないときの面から）。設定は変えない。
  | { type: 'project.openEditor'; id: ProjectId; once?: KnownEditorId } | { type: 'project.openTerminalApp'; id: ProjectId }
  // プロジェクト画面の右パネルの節を開く・折りたたむ。プロジェクトごとに端末の localStorage に覚える。
  | { type: 'project.railFold'; id: ProjectId; section: ProjectRailSection; open: boolean }
  | { type: 'todo.add'; projectId: ProjectId; text: string } | { type: 'todo.toggle'; id: TodoId } | { type: 'todo.remove'; id: TodoId }
  | { type: 'todo.confirm'; id: TodoId } | { type: 'todo.reject'; id: TodoId }
  // 文言を直す。空にして確定したときは View が todo.remove を出す。
  | { type: 'todo.edit'; id: TodoId; text: string }
  // 並べ替え。ids はそのプロジェクトの未完（提案を除く）の新しい並びの全部である。
  | { type: 'todo.move'; projectId: ProjectId; ids: TodoId[] }
  // Claude の提案を受け入れて一覧の末尾へ入れる／見送る（消す）。
  | { type: 'todo.accept'; id: TodoId } | { type: 'todo.dismiss'; id: TodoId }
  // 直前の操作を戻す。todoId があれば、その TODO を消した操作を戻す（消した場所のバナーの「元に戻す」）。
  | { type: 'todo.undo'; projectId: ProjectId; todoId?: TodoId }
  // 指示とメモリ。load は読み直し（ダイアログを開いたとき）、openEditor はそのファイルをエディタで開く。
  | { type: 'instructions.load'; projectId: ProjectId } | { type: 'instructions.openEditor'; projectId: ProjectId; kind: InstructionFileKind; once?: KnownEditorId }
  // セットアップのすゝめ。コピーした md をエディタで開く（設定の連携のカードの「手引きの中身を見る」）。
  | { type: 'setupGuide.openEditor'; once?: KnownEditorId }
  // セットアップのすゝめを、準備の状況を引用に入れたクイックセッションのダイアログで開く（tmux と claude があるときだけ置く）。
  | { type: 'setupGuide.launch' }
  // ホームの始める前の確認の翻訳の行から。plamo-translate を入れる依頼を入れたクイックセッションのダイアログを開く（tmux と claude があるときだけ置く）。
  | { type: 'translate.install' }
  // Windows の翻訳の導入。始める（中断からの再開も同じ）、中止する。
  | { type: 'translate.setup'; op: 'start' | 'cancel' }
  | { type: 'artifact.open'; id: ArtifactId } | { type: 'artifact.add'; projectId: ProjectId; url: string } | { type: 'artifact.openEditor'; id: ArtifactId; once?: KnownEditorId }
  // seq と q は検索の結果から開くときの跳び先（抜粋の seq と検索語）。
  | { type: 'session.open'; id: SessionId; focus?: 'terminal'; seq?: number; q?: string }
  // セッションの状態（Paused・Done・Archived）。status の null は Active に戻す。画面の正は後から到着する session.upsert である。
  | { type: 'session.state.set'; id: SessionId; status: SessionStatus | null; note?: string; returnOn?: string; returnTime?: string; /** Paused のときの、時刻が来たときの動き。省けば resume。 */ onReminder?: OnReminder; wakeOn?: WakeOn | null }
  // セッションを別のプロジェクトへ移す。動くのは hangar 上の所属だけで、本文と再開するフォルダは元のまま。画面の正は後から到着する session.upsert である。
  | { type: 'session.move'; id: SessionId; projectId: ProjectId }
  // セッションを消す。本文を OS のゴミ箱へ移し、同期しているほかの PC からも消す。実行中は断られる。画面の正は後から到着する session.removed である。
  | { type: 'session.delete'; id: SessionId }
  // MCP の削除の依頼への答え（#547）。approve は承認、reject は残す、dismiss は消せなかった行を閉じる。
  // 定期の実行（#549）。画面の正は後から到着する schedules.update である。
  // Paused の会話を今すぐ再開する。止まっていれば再開し、理由を入力として渡して、Active にする。画面は移さない。
  // tryNow.dismiss は、その結果のカードを下げる。
  | { type: 'session.tryNow'; id: SessionId } | { type: 'tryNow.dismiss'; sessionId: SessionId }
  // takeover.dismiss は、引き継ぎが済んだカードを下げる。
  | { type: 'takeover.dismiss'; sessionId: SessionId }
  // place があるときは、先にそのフォルダをプロジェクトに登録し（新しいセッションの起動と同じ道筋）、その id を新しい会話の送り先の projectId にして送る。
  | { type: 'schedule.create'; input: ScheduleInput; place?: ProjectPlace } | { type: 'schedule.update'; id: string; patch: SchedulePatch; place?: ProjectPlace }
  | { type: 'schedule.delete'; id: string } | { type: 'schedule.run'; id: string }
  // confirm は届かなかった予定を確認済みにする。loadEnded は終わった予定をその月（YYYY-MM）だけ読む。deleteEnded は読んだものをまとめて消す。
  | { type: 'schedule.confirm'; ids: string[] } | { type: 'schedule.loadEnded'; month: string } | { type: 'schedule.deleteEnded'; ids: string[] }
  // 予定の画面のイベント（#563）。
  // 一覧は開くときと一定の間隔で読み直す。
  // 作成、承認、削除、PR の印の承認と却下のあとも読み直す。
  | { type: 'events.load' } | { type: 'events.create'; input: EventCreateInput }
  | { type: 'events.approve'; id: string } | { type: 'events.remove'; id: string }
  | { type: 'events.claim'; op: 'approve' | 'reject'; sessionId: string; repo: string; pr: number }
  // 閉じている間に溜まったイベントの通知カード（#563）。
  // 山の読み直しと、結び付けごとの選び（最新だけ、全部、動かさない）を送る。
  | { type: 'heldEvents.load' } | { type: 'heldEvents.run'; choices: HeldChoiceDto[] }
  // 任せる（離席の状態）と、仮に進んだ質問。away.toggle はヘッダーのボタン、away.back は画面を触った印（点灯中に 1 回）。
  // heldAsk.resolve は見直しの答え（このままにする、または別の選択肢へ変える）を送る。
  | { type: 'away.load' } | { type: 'away.toggle' } | { type: 'away.back' }
  | { type: 'heldAsk.load' } | { type: 'heldAsk.resolve'; id: string; body: import('./deferAsk.ts').HeldResolveBody }
  // Paused を再開した行を光らせ終えた（#563）。
  // 印を 1 度だけ使って下げる。
  | { type: 'wakeGlow.seen'; id: string }
  | { type: 'deleteApproval.answer'; id: string; answer: 'approve' | 'reject' | 'dismiss' }
  | { type: 'launchApproval.answer'; id: string; answer: import('./api.ts').LaunchApprovalAnswer }
  | { type: 'limitResume.dismiss'; id: string }
  /** ほかの PC から保留した文を、走っているターンを中断して渡す（端末の下のバナー）。 */
  | { type: 'peerQueue.rush'; sessionId: string }
  /** フォルダの信頼の確認（会話の前に出る）への答え。key は選択肢の key（Yes が 1、No が 2）。確認の askId は押したときに取り直す。 */
  /** この PC の会話の確認（許可と質問）に、この画面から答える。本文の真上のバナーとホームの行が送る。 */
  | { type: 'ask.answer'; sessionId: string; askId: string; keys: string[]; text?: string }
  /** 答えの記録を出し終えた確認を片付ける（バナーが一定の間だけ見せたあと）。 */
  | { type: 'ask.settle'; sessionId: string }
  // 移す先を選ぶダイアログと、削除の確認を開く（セッションのメニューの「プロジェクトを変更…」と「削除…」）。決めたら session.move と session.delete を送る。
  | { type: 'session.move.open'; id: SessionId } | { type: 'session.delete.open'; id: SessionId }
  // 提案の確定と却下。確定で日を変えたときだけ returnOn を添える。returnTime はその日の時刻（HH:MM）で、returnOn と一緒のときだけ効く。
  | { type: 'session.spawn.detach'; id: SessionId }
  // 右クリックの 3 つ。未読に戻す、ピン留め、同じ設定で新しいセッション（設定を読んでから埋めたダイアログを開き、起動はしない）。
  | { type: 'session.unread.mark'; id: SessionId }
  // ホームの未読の引き出しの「既読にする」と「すべて既読」。会話を開かずに既読にする。
  | { type: 'session.seen.mark'; ids: SessionId[] }
  | { type: 'session.pin'; id: SessionId; pinned: boolean }
  | { type: 'session.mute'; id: SessionId; muted: boolean }
  | { type: 'session.snooze'; id: SessionId; snoozed: boolean }
  | { type: 'session.hide'; id: SessionId; hidden: boolean }
  | { type: 'session.duplicate'; id: SessionId }
  | { type: 'session.state.confirm'; id: SessionId; returnOn?: string; returnTime?: string; onReminder?: OnReminder; wakeOn?: WakeOn | null } | { type: 'session.state.reject'; id: SessionId }
  // 確認待ちの群の見出しの「すべて確定」「すべて却下」（2026-10-13 の決定、知らせの 9d）。いまある提案を、セッションの提案と TODO の完了の提案に分けて渡す。
  | { type: 'pending.resolve'; accept: boolean; sessionIds: SessionId[]; todoIds: TodoId[] }
  // Paused の入力（B1）。from は開いた入口で、提案の「日を変える」から開いたときは根拠を下書きに入れる。
  | { type: 'session.pause.open'; id: SessionId; from: 'menu' } | { type: 'session.pause.close' }
  // 入力待ちのセッションを順に開き、端末にフォーカスする。どれへ移るかはストアを見たランタイムが決める。
  | { type: 'session.nextWaiting' }
  // dir は、はじめに選んでおくフォルダ（作成のダイアログから、登録済みのプロジェクトの下のフォルダで始めるとき）。
  // seed は、欄とアカウントを埋めて開くときの種（NewSessionSeed、「エージェントで調査…」）。
  | { type: 'session.new.open'; projectId?: ProjectId; scratch?: boolean; dir?: string; seed?: NewSessionSeed } | { type: 'session.new.submit'; params: LaunchParams; place?: ProjectPlace }
  // place は、新しいフォルダと未登録のフォルダで始めるときだけ付ける。プロジェクトを作ってから起動する。
  // 新しいセッションのダイアログの書きかけ（名前と初期プロンプト）。ダイアログを閉じるときと「消す」で送る。両方空なら下書きを消す。
  | { type: 'session.new.draft'; name: string; prompt: string; attachments?: { path: string; name: string; size: number | null }[] }
  // ダイアログを閉じた後に送り終えた添付を、いまの下書きへ足す。名前と本文には触れない（開き直したダイアログの書きかけを上書きしないため）。下書きが無ければ、名前と本文が空のものを作る。
  | { type: 'session.new.draft.attach'; attachments: { path: string; name: string; size: number | null }[] }
  // stray は、終わった扱いの run の claude が動き続けていたときの確認で選んだもの（stop は止めてから、ignore は止めずに再開する）。
  | { type: 'session.resume'; id: SessionId; stray?: ResumeStray; /** 起動前の準備の進みの鍵（opencode の接続先の準備）。画面が再開を押すたびに作る。 */ prepKey?: string }
  // 停止は作業中か、そのランにシェルタブがあるときだけ先に確認を出す。どちらなのかは View が添え、確認を出すかは Mediator が決める。
  | { type: 'session.kill'; runId: RunId; working: boolean; aside?: boolean; shellTabs: number; confirmed?: boolean }
  // ほかの PC で動いている会話の停止。その PC に頼む。確認の要否は session.kill と同じく作業中かで決める（シェルタブは他の PC のものなので数えない）。
  | { type: 'session.peerStop'; id: SessionId; working: boolean; aside?: boolean; confirmed?: boolean }
  // attach はバックグラウンドのサービスが持つセッションに hangar からつなぐ。adopt は外のターミナルの claude を引き取る。confirmed が無ければ先に確認を出す。
  | { type: 'session.attach'; id: SessionId } | { type: 'session.adopt'; id: SessionId; confirmed?: boolean }
  | { type: 'session.openTerminalApp'; runId: RunId; tabId?: TabId } | { type: 'session.openEditor'; sessionId: SessionId; once?: KnownEditorId }
  /**
   * そのセッションが変えたファイルを VS Code で開く（終わった画面の右欄）。
   * path は本文に出てきた綴りのまま。
   */
  // line は差分から開くときの行。
  | { type: 'session.openFile'; sessionId: SessionId; path: string; line?: number; once?: KnownEditorId }
  /** 返答の本文のローカルのパスを開く。mode は LocalPathOpenMode と同じ。 */
  | { type: 'localPath.open'; sessionId: SessionId; path: string; mode: 'open' | 'reveal' | 'run'; /** 右クリックのメニューで選んだ開き先（1 回だけ。表は変えない）。 */ withApp?: 'os' | 'browser' }
  // git の表示（0.5.0）。watch は、見えている行のセッションの git を取ってほしいという知らせで、key は出した場所（一覧、セッション画面）。空の並びで取り下げる。
  // load は差分の一覧、1 つのファイルの差、そのファイルへの編集、プロジェクトのブランチと worktree を読む。
  | { type: 'git.watch'; key: string; sessionIds: SessionId[] }
  | { type: 'git.changes.load'; sessionId: SessionId } | { type: 'git.diff.load'; sessionId: SessionId; file: string } | { type: 'git.edits.load'; sessionId: SessionId; file: string }
  | { type: 'project.git.load'; projectId: ProjectId }
  // 非対話の会話（claude -p など）のページ。offset を省くと件数だけ読み、渡すとそこから 1 ページ（HEADLESS_PAGE 件）を読み足す。
  | { type: 'project.headless.load'; projectId: ProjectId; offset?: number }
  // 差分のダイアログ。open は file を渡すとそのファイルを選んで開く。source は「作業ツリーとの差（git）」か「このセッションの編集」。
  | { type: 'diff.open'; sessionId: SessionId; file?: string } | { type: 'diff.select'; file: string } | { type: 'diff.source'; source: 'git' | 'session' }
  | { type: 'session.promote.open'; id: SessionId } | { type: 'session.promote.submit'; id: SessionId; name: string; gitInit: boolean; moveFiles: boolean; /** 作る場所。作成場所（設定）が空のときだけ渡す。 */ parent?: string }
  | { type: 'session.resumeHere'; id: SessionId; overwrite?: boolean }
  // 「この PC で再開」を押した。確認に出すもの（前の PC とこの PC）を取りに行き、確認の 1 枚を出す。承認で session.resumeHere を送る。
  | { type: 'session.resumeHere.open'; id: SessionId }
  // ほかの PC で動いている会話を、その PC に停止を頼んでから引き継ぐ。force は応答のない他の PC を頼まずに引き継ぐとき。
  | { type: 'session.takeover.start'; id: SessionId; force: boolean }
  // 待っている間の「取り消す」（頼みを取り下げる）と、返事がないときの「もう少し待つ」（打ち切りを延ばす）。
  | { type: 'session.takeover.extend'; id: SessionId } | { type: 'session.takeover.cancel'; id: SessionId }
  /**
   * 中断の群（ホームのバナーの「前回実行中」）。resume は渡したセッションを順番待ちに足し、同時に 2 本まで再開する（画面は移さない）。
   * cancel は順番待ちのものだけを外す（再開しかけたものは止めない）。dismiss は「再開しない」（dismissed が偽なら元に戻す）。
   */
  // stray は、まとめて再開の 1 本で残った claude の確認を出したときの選び方。渡した ids の再開に添える。
  | { type: 'interrupted.resume'; ids: SessionId[]; stray?: ResumeStray } | { type: 'interrupted.cancel' }
  | { type: 'interrupted.dismiss'; runIds: RunId[]; dismissed: boolean; name?: string }
  /**
   * 同じファイルの編集の警告。dismiss はもう一方のセッション（with）とパスの組で「このファイルでは表示しない」にする。
   * worktree は、そのセッションのプロジェクトで、worktree のチップに名前を入れた新しいセッションのダイアログを開く。
   */
  | { type: 'overlap.dismiss'; sessionId: SessionId; with: SessionId; paths: string[] } | { type: 'overlap.worktree'; sessionId: SessionId }
  /**
   * 参加コードでの参加（新しい PC の側、試作 B2）と、PC の解除と、この PC の参加の解除。参加と解除はデスクトップアプリの中でだけ働く（ブラウザでは画面がコマンドを案内する）。
   * join.check は接続先の URL を Rust 側へ渡してホストと参加済みの PC の台数を確認する。join.request は半角にそろえた参加コードで参加リクエストを送り、承認を待つ。
   * 参加コードは Runtime から Rust 側へ渡すだけで、Store にも画面にも保持しない。join.reenter は参加コードの段へ戻り、join.cancel は段を閉じる。
   * device.revoke は他の PC を解除する。leave はこの PC の参加を解除する（revoke はクラウドでもこの PC を解除するか）。
   */
  | { type: 'cloud.join.check'; url: string } | { type: 'cloud.join.request'; code: string } | { type: 'cloud.join.reenter' } | { type: 'cloud.join.cancel' }
  /**
   * 参加済みの PC で「PC を追加」（試作 A1）。add.open は参加コードを発行する（期限切れの後の再発行も同じ）。
   * add.approve と add.reject は受信した参加リクエストを承認か拒否する。add.close は欄を閉じ、生きている参加コードも閉じる。
   */
  | { type: 'cloud.add.open' } | { type: 'cloud.add.approve' } | { type: 'cloud.add.reject' } | { type: 'cloud.add.close' }
  | { type: 'cloud.device.revoke'; id: string } | { type: 'cloud.revoke.dismiss' }
  | { type: 'cloud.leave'; revoke: boolean } | { type: 'cloud.leave.dismiss' }
  /**
   * スマホを接続する QR（設定のクラウド同期の節の「スマホ」）。phone.pair は新しい券を取って QR を出す（期限切れの後の「新しい QR を出す」も同じ）。
   * QR を出している間だけ、サーバーの軽い口を 3 秒ごとに読んで、PC が keybox を置き終えたのを知らせる。phone.close は QR を閉じて見回りも止める。
   * QR の中身はブラウザでも作れる（サーバの経路だけを使う）。
   * phone.revoke はスマホの行の「解除」（1 クリック）で、行を隠して右下に「元に戻す」を 5 秒出し、その後に解除を送る。phone.undo はその 5 秒の間の「元に戻す」。
   */
  | { type: 'cloud.phone.pair' } | { type: 'cloud.phone.close' }
  | { type: 'cloud.phone.revoke'; id: string } | { type: 'cloud.phone.undo' }
  /**
   * 「リカバリーキーを再発行」（試作 D2）。recovery.ask は確認を開き、recovery.reissue は新しいリカバリーキーを作って表示する（まだ何も差し替えない）。
   * recovery.saved は末尾 4 文字の入力の段へ進み、recovery.reveal は伏せた暗号鍵をもう一度 120 秒表示する。
   * recovery.confirm は末尾 4 文字で確認して名簿と keybox を差し替え、recovery.retry は Worker の失敗の後に同じ下書きで送り直す。
   * recovery.close は欄を閉じ、リカバリーキーの文字列を捨てる。
   */
  | { type: 'cloud.recovery.ask' } | { type: 'cloud.recovery.reissue' } | { type: 'cloud.recovery.saved' } | { type: 'cloud.recovery.reveal' }
  | { type: 'cloud.recovery.confirm'; tail: string } | { type: 'cloud.recovery.retry' } | { type: 'cloud.recovery.close' }
  /**
   * ほかの PC の Claude Code の会話を、チャットの形で見て続ける（runtime/peerChat.ts）。
   * open は画面が開いたとき（viewer は画面が振る見ている人の ID）、close は閉じたとき、send は tail 以外の操作（文、答え、止める、取り消し）である。
   */
  | { type: 'orchestrator.open' } | { type: 'orchestrator.pillar'; open: boolean } | { type: 'orchestrator.width'; width: number } |{ type: 'orchestrator.send'; text: string; origin?: import('./orchestrator.ts').OrchestratorOrigin } | { type: 'orchestrator.control'; op: 'fresh' | 'stop' | 'wake' } | { type: 'peerChat.open'; sessionId: SessionId; viewer: string } | { type: 'peerChat.close'; sessionId: SessionId; viewer: string } | { type: 'peerChat.send'; sessionId: SessionId; body: import('./peerChat.ts').PeerChatOpIn } | { type: 'peerChat.turnsMore'; sessionId: SessionId } | { type: 'peerChat.older'; sessionId: SessionId } | { type: 'peerChat.jump'; sessionId: SessionId; uuid: string }
  // 設定の同期。送る一覧を承認するとスイッチが入り（send.confirm）、適用は選んだ項目を指示書にしてから Rust 側のネイティブの確認へ渡す。
  | { type: 'configSync.open'; part: ConfigSyncPart }
  | { type: 'configSync.send.confirm' }
  | { type: 'configSync.apply'; entries: ConfigApplyOrderEntryIn[] }
  // すでにある指示書で、もう一度適用の確認へ進む。指示書の取り消し。
  | { type: 'configSync.order.apply' } | { type: 'configSync.order.cancel' }
  // 送らなかった項目を、それでも送る。
  | { type: 'configSync.unsent.send'; id: string }
  // 控えの世代へ戻す。name は yyyyMMdd-HHmmss。
  | { type: 'configSync.restore'; name: string; /** 戻す先の対象（claude、codex、opencode、agents-skills）。省くと claude。 */ target?: string }
  // 受信したものの右の列。resolve は競合の採る側（と、確認の適用）を、ダイアログを開かずにそのまま書く。history.seen は履歴を開いたときの既読、history.restore は 1 回分（item を省く）または 1 項目の戻し。
  | { type: 'configSync.resolve'; entries: ConfigApplyOrderEntryIn[] }
  | { type: 'configSync.history.seen' }
  | { type: 'configSync.history.restore'; history: number; item?: string }
  | { type: 'summary.regenerate'; sessionId: SessionId }
  | { type: 'tab.open'; sessionId: SessionId; kind: 'agent' | 'shell' | 'remote' } | { type: 'tab.close'; tabId: TabId } | { type: 'tab.select'; tabId: TabId }
  // ほかの PC の会話の画面の SSH のシェルタブ。remote.select は選んだタブを替える（null はチャット本体へ戻す）。
  // remote.sshHost は住所の上書き（null で解く）で、retryTabId があれば、保存できたあとにそのタブをつなぎ直す。
  | { type: 'remote.select'; tabId: TabId | null } | { type: 'remote.sshHost'; deviceId: string; host: string | null; retryTabId?: TabId } | { type: 'remote.retry'; tabId: TabId }
  | { type: 'split.toggle' } | { type: 'split.resize'; ratio: number } | { type: 'transcript.toggle' }
  | { type: 'sidebar.toggle' }
  // 画面の分割（別のセッションを並べる）。ペインと分け目は ui の mediator/panes.ts の木。
  | { type: 'pane.open'; sessionId: SessionId; target: PaneId | null; side: PaneDropSide }
  | { type: 'pane.openEmpty'; side: 'right' | 'down' }
  | { type: 'pane.fill'; pane: PaneId; sessionId: SessionId }
  | { type: 'pane.remove'; pane: PaneId } | { type: 'pane.removeOthers'; pane: PaneId }
  | { type: 'pane.move'; pane: PaneId; target: PaneId; side: PaneDropSide }
  | { type: 'pane.resize'; node: PaneId; ratio: number } | { type: 'pane.equalize' }
  | { type: 'pane.focus'; pane: PaneId } | { type: 'pane.zoom'; pane: PaneId } | { type: 'pane.toc'; pane: PaneId }
  // サイドバーの「動いている」の行を、利用者が掴んで並べ替えたとき。ids は並べ替えた後の、動いているセッション全部の並び。
  | { type: 'sidebar.order'; ids: SessionId[] }
  // サイドバーの「実行中」のグループを開く・折りたたむ。key はプロジェクトの id で、未分類は空の文字列。
  | { type: 'sidebar.fold'; key: string; open: boolean }
  // サイドバーの幅を変えたとき（px）。ドラッグの途中は部品の中だけで動かし、ここへは離したときと、矢印・ダブルクリックのときだけ来る。
  | { type: 'sidebar.width'; width: number }
  | { type: 'summarizer.test' }
  | { type: 'transcript.showThinking'; sessionId: SessionId; show: boolean }
  | { type: 'transcript.showRaw'; sessionId: SessionId; show: boolean }
  | { type: 'transcript.follow'; sessionId: SessionId; follow: boolean }
  | { type: 'transcript.loadMore'; sessionId: SessionId }
  // 検索の結果から、真ん中のページだけを読んで開いたとき、その後ろ（新しい側）を読み足す。
  | { type: 'transcript.loadNewer'; sessionId: SessionId }
  // 本文の中の検索（⌘F）。from は語を打ったときに見ていた行の seq で、そこから後ろの最初の一致から数える。
  | { type: 'transcript.selectAgent'; sessionId: SessionId; agentId: string | null }
  // ターンの目次。開いたターンの中身を見せ、run が生きていれば左の Claude のタブもその指示へ跳ばす。
  // 跳ぶ先の数え方は目次の並びで決まるので、View が書き出しの切り出しを添えて送る。
  | { type: 'turn.open'; sessionId: SessionId; seq: number; runId: RunId | null; jump: { heads: string[]; index: number; from: 'top' | 'bottom' } | null }
  | { type: 'turn.latest'; sessionId: SessionId; runId: RunId | null }
  | { type: 'index.rebuild' }
  // RAM の節。使用量を取り直す（画面が開いている間、数秒ごと）。stop は hangar が起動したものを止める（LM Studio はアンロード）。
  | { type: 'ram.load' }
  | { type: 'ram.stop'; id: string }
  | { type: 'overlay.close' }
  | { type: 'toast.dismiss'; id: string }
  // ウィンドウが背面にあるとき、入力待ちを OS やブラウザの通知で知らせるか。
  // 受け取るにするときは許可を求める。
  | { type: 'notify.set'; on: boolean }
  // 他の PC から受信したプロジェクトの通知カード。見るはプロジェクトの画面へ移り、あとで決めるは通知カードだけを下げる。どちらも通知カードを下げる。
  | { type: 'projects.arrived.view' } | { type: 'projects.arrived.dismiss' }
  // スマホから起動した会話の右下の通知（試作 F1）。どれも通知を下げる。open はその会話を開き、stop はその run を止める（確認の要否は session.kill と同じ）。
  | { type: 'phoneLaunch.open'; sessionId: string } | { type: 'phoneLaunch.dismiss'; sessionId: string }
  | { type: 'phoneLaunch.stop'; sessionId: string; stop: { runId: string; working: boolean; aside: boolean; shellTabs: number } }
  // 起動前の準備（docs/design.md「起動前の準備」）。cancel は進みの「準備を中止」（鍵は起動の要求に添えた prepKey）。
  // short は、起動した後にローカルのモデルのコンテキストが足りなかった右下の通知カード。fix は prepKey を添えて整え直しを頼み、dismiss は通知カードを下げる。
  | { type: 'launchPrep.cancel'; key: string }
  | { type: 'launchPrep.short.fix'; sessionId: string; prepKey: string } | { type: 'launchPrep.short.dismiss'; sessionId: string }
  // missing は、起動した後にこの PC のサーバーに無いモデルで断られた右下の通知カード。retry はその会話のプロジェクトで、モデルのポップオーバーを開いた新しいセッションのダイアログを開き、dismiss は通知カードを下げる。
  | { type: 'launchPrep.missing.retry'; sessionId: string; projectId: string | null } | { type: 'launchPrep.missing.dismiss'; sessionId: string }
  // アプリの自動更新（段 5-4）。check は手動の確認、download は取得してインストールの準備、install は再起動して入れる。
  // dismiss は右下の通知カードを閉じ、その版の通知カードを 2 度出さない。notify は新しい版を知らせるか（切ると自動の確認もしない）。
  | { type: 'update.check' } | { type: 'update.download' } | { type: 'update.install' } | { type: 'update.dismiss' }
  | { type: 'update.notify'; on: boolean }
  /** 更新後の通知カード（リリースノート）を閉じる。notesRead は閉じて設定の「更新」の節へ移り、通知カードで見せた版を開いておく。 */
  | { type: 'update.notesClose' } | { type: 'update.notesRead' }
  // 未検証の opencode の版の右下の通知カード（C7、試作の N1）。どちらもその版を知らせ終えたことにし（同じ版では二度出さない）、settings は設定の opencode の面へ移る。
  | { type: 'opencode.version.continue'; version: string } | { type: 'opencode.version.settings'; version: string }
  // 未検証の Codex の版の右下の通知カード（C4）。opencode の通知カードと同じ決まりで、settings は設定の Codex の面へ移る。
  | { type: 'codex.version.continue'; version: string } | { type: 'codex.version.settings'; version: string }
  | { type: 'sync.now' } | { type: 'sync.pause'; paused: boolean }
  | { type: 'conn.retry' }
  // ベルの一覧の行を既読にする。keys は行の鍵（種類、対象、事実の版）で、「すべて既読にする」はいまある鍵を全部送る。
  | { type: 'notices.read'; keys: string[] }
  | { type: 'retention.edit'; days: number; from: RetentionFrom }
  | { type: 'retention.write' }
  | { type: 'retention.settings' }
  // field は欄ごとの保存で、結果（✓ 保存しました、または欄の下の理由）をその欄に返すための名前である。
  | { type: 'settings.update'; patch: Partial<Settings>; field?: string }
  // エディタの欄。load は候補の一覧を読み直す（一般の節を開いたときと「再確認」）。test はサンプルのファイルを 3 行目で開く。
  | { type: 'editors.load' } | { type: 'editor.test' }
  // 設定の「統括の声」。catalog.load は声の一覧（出どころごとの話者）を読み直す。preview は人格の声と速さで試し聞きを鳴らす。engine は VOICEVOX か AivisSpeech のアプリを起動する。
  | { type: 'voice.catalog.load' } | { type: 'voice.preview'; voice: string; speed: number } | { type: 'voice.engine'; source: 'voicevox' | 'aivis' }
  // 準備の確かめ（設定画面の検証と、ホームのバナーの始める前の確認）を取り直す。
  | { type: 'readiness.check' }
  // psmux（Windows）と tmux の再確認。サーバが探し直し、見つかれば設定の tmuxPath を埋める。
  // proceed は、始める前の案内で止めていた操作（新しいセッション、再開）を、見つかったあとに進める。
  | { type: 'mux.recheck' } | { type: 'mux.guide.proceed' }
  // 連携の書き込み（MCP、シェル連携、ステータスライン）を Rust 側に頼む。Rust 側が承認のダイアログで見せ、承認されたときだけ CLI が書く。ブラウザでは何もしない。
  | { type: 'setup.run'; target: SetupTarget }
  // Claude Code のアカウント。load は一覧を取り直す。choose は新しいセッションの既定（いまのアカウント）を変える。
  // switchSession はそのセッションを別のアカウントで再開する。working は作業中かで、確認の文に使う。confirmed が無ければ先に確認を出す。
  // add は名前だけでディレクトリを作り、続けてログインを始める。remove は一覧から外すだけで、ディレクトリの中身は消さない。confirmed が無ければ先に確認を出す。
  | { type: 'accounts.load' }
  | { type: 'account.choose'; accountId: string; agent?: 'codex' }
  /** peerAccount は、ほかの PC の会話を付け替えるときのアカウントの名前（元の PC へ名前で頼む。peerChat の switch-account）。 */
  | { type: 'account.switchSession'; sessionId: SessionId; accountId: string; working: boolean; confirmed?: boolean; agent?: 'codex'; peerAccount?: string }
  // 設定の「アカウントを足す…」のダイアログ。add は名前と場所（打ったまま。空ならサーバが名前から決める）で登録してログインを始める。
  // pick は「選ぶ…」で、開く場所を添える。preview は打つたびに足す前の確かめを読む（Store の accountPreview に入る）。
  // agent を付けると Codex のアカウントの操作になる（無ければ Claude Code）。login の method は Codex だけで、無ければブラウザで開く方法。
  | { type: 'account.add.open'; agent?: 'codex' }
  | { type: 'account.add'; name: string; dir: string; agent?: 'codex' }
  | { type: 'account.add.pick'; defaultPath: string | null }
  | { type: 'account.add.preview'; name: string; dir: string; agent?: 'codex' }
  // 設定の「Claude Code の指示 / MCP を渡す」の下の一覧を取り直す（Store の sharePreview に入る）。スイッチを入れたときに送る。
  | { type: 'share.preview'; agent: SharePreviewAgent }
  | { type: 'account.update'; accountId: string; name?: string; color?: string; agent?: 'codex' }
  | { type: 'account.remove'; accountId: string; confirmed?: boolean; agent?: 'codex' }
  | { type: 'account.login'; accountId: string; agent?: 'codex'; method?: 'browser' | 'deviceCode' } | { type: 'account.login.cancel'; accountId: string; agent?: 'codex' }
  // 設定のログインの画面（claude auth login）に認証コードを送る。url は画面に出ている URL で、サーバが画面と突き合わせる。
  | { type: 'account.login.code'; accountId: string; code: string; url: string }
  // 別の PC のアカウントのログイン（設定の別の PC の行）。答えは Store の peerLogin に入る。
  | { type: 'account.peerLogin'; deviceId: string; account: string; op: 'start' | 'code' | 'cancel'; code?: string; url?: string }
  | { type: 'account.refresh'; accountId: string; agent?: 'codex' }
  // 共有のリンクが実ファイルに置き換わった衝突の修復（#513）。open は修復のダイアログを開いて両側の中身を読み、apply は選んだとおりに直す。
  | { type: 'linkRepair.open'; agent: 'claude-code' | 'codex'; accountId: string }
  | { type: 'linkRepair.apply'; entries: { name: string; keep: 'mine' | 'shared' }[] }
  // エラーの通知カードの「エージェントで調査…」。エラーの事情を入れたクイックセッションのダイアログを開く（すぐには起動しない）。
  | ({ type: 'investigate.open' } & InvestigateContext)
  // デスクトップの Rust 側に頼む操作。デスクトップアプリの無いブラウザでは、画面が場所のコピーと文の案内に落とす。
  | { type: 'shell.openLog' } | { type: 'shell.restart' }
  // done は写せたときにトーストで出す知らせ。書けなかったときは出さない。
  | { type: 'clipboard.copy'; text: string; done?: string }
  // セッションの宛先（別の Claude に渡す 1 行、presenters/session.ts の sessionAddressLine）をコピーする。
  | { type: 'session.copyAddress'; id: string }
  | { type: 'session.copyId'; id: string };
