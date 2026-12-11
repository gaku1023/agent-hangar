import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deferAskOf, type DeferAskSetting, isContextTokens, isCodexInjection, orchestratorOf, voiceOf, type VoiceSetting, permissionPolicyOf, type PermissionPolicy, type OrchestratorSetting, type CodexInjection, DEFAULT_AUTO_DONE_IDLE_DAYS, DEFAULT_EDITOR, DEFAULT_SUMMARY_CLAUDE_MODEL, defaultTerminalApp, editorSettingOf, isAutoDoneIdleDays, isIdleUnload, isRamLimitGb, isLanguage, isLocalContext, isModelName, isOpencodeInjection, isSummaryEngine, newId, notifyPreferenceOf, type NotifyPreference, providerPrepsOf, openWithOf, type OpenWithTable, terminalAppFor, type AutoDoneIdleDays, type ConfigApproval, isConfigKindsPatch, type ConfigKinds, type EditorSetting, type Language, type OpencodeInjection, type ProviderPrep, type SummaryEngine, type TerminalApp } from '@agent-hangar/shared';
import { isLoose } from '../platform/secure.ts';
import { decideLanguage, osDisplayLanguage } from '../i18n/osLanguage.ts';
import { migrateConfigKinds } from '../sync/config/kindMigration.ts';

export type DeviceInfo = { id: string; name: string; platform: string };
export type Settings = {
  /**
   * 新しいフォルダの作成場所（任意）。役割は、新しいプロジェクトのフォルダを作る場所と、直下の自動の登録だけである。
   * 空は「決めていない」で、作るたびに場所を選ぶ。新しい利用者は空から始まる（loadSettings）。
   */
  workspaceRoot: string;
  /**
   * 利用者がフォルダの信頼に同意した作業フォルダ（hangar workspace set --trust、POST /api/workspace/trust）。
   * いまの workspaceRoot と同じときだけ効き（projects/folderTrust.ts の trustedWorkspaceOf）、作業フォルダを変えると空に戻す（PATCH /api/settings）。
   */
  trustedWorkspaceRoot?: string | null;
  claudeDir: string;
  tmuxPath: string | null;
  terminalApp: TerminalApp;
  /**
   * 「<名前> で開く」に使うエディタ（0.5.0）。
   * 0.4.0 までの settings.json は codePath（VS Code の code の場所）だけを持つので、読むときに `{ id: 'vscode', path: codePath }` へ読み替える（loadSettings）。
   */
  editor: EditorSetting;
  /**
   * ツールのパスを一度探したかどうか。二度目からは、利用者が空にした null をそのまま尊重する。
   * この項目が無い古い settings.json は、まだ探していないものとして扱う。
   */
  toolsResolved?: boolean;
  /**
   * 事後の要約を作るもの（0.6.0）。off は作らない、claude は claude -p である。
   * 鍵の無い設定（0.5.0 まで）と、外した openai の設定は off として読む。
   * `loadSettings` が必ず埋めるが、試験や古い呼び手が組んだ設定には無いことがあるので、読む側は無ければ off として読む（下の 2 つも同じく既定で読む）。
   */
  summaryEngine?: SummaryEngine;
  /** 要約に claude -p を使うときのモデル（--model）。既定は haiku。 */
  summaryClaudeModel?: string;
  /** Claude のヘッドレスを 1 時間に何件まで呼ぶか。 */
  summaryHourlyCap: number;
  /**
   * 旧い承認の仕方（each か auto）。今は読まず、configKinds への移行（loadSettings）だけが読む。
   */
  configApproval?: ConfigApproval;
  /**
   * 設定の同期（sync/config/）を動かすか。既定は切。
   * 設定の画面の「この PC で有効にする」がこのスイッチを入れる（PATCH /api/settings）。
   */
  configBundleSync?: boolean;
  /**
   * 旧い対象ごとの入切（対象名→真偽）。今は読まず、configKinds への移行（loadSettings）だけが読む。
   */
  configTargets?: Record<string, boolean>;
  /**
   * 設定の同期の種類ごとの状態（off・confirm・auto。shared の configKinds.ts）。無い鍵は既定で読む（configKindModeOf）。
   * hangar の好み（hangar:configKinds）に乗って、全部の PC で共通になる。
   * 無く、configBundleSync が入りの旧い設定は、loadSettings が configApproval と configTargets から 1 回だけ作る（決定 11）。
   */
  configKinds?: ConfigKinds;
  /**
   * hangar が起動する claude に足す指示（launch/injection.ts）のうち、区切りで Done か Paused を聞く段を足すか。既定は入り。
   * 切ると問いの段を足さず、状態は事後の要約の提案と自動の Done だけで付く。
   * `loadSettings` が埋めるが、試験や古い呼び手が組んだ設定には無いことがあるので、読む側は false のときだけ切りとして読む。
   */
  askStatusAtEnd?: boolean;
  /** 同じく、ターンの意図（set_turn_intent）と短い手の説明（Bash と Agent の description）を求める段を足すか。既定は入り。 */
  liveHints?: boolean;
  /** 同じく、利用者に見てほしい出力を出したとき notify_user で知らせる段を足すか。既定は入り。読み方は askStatusAtEnd と同じ。 */
  notifyUser?: boolean;
  /** 未読の数（サイドバー、ホーム、Dock のバッジ）を出すか。既定は入り。false のときだけ切りとして読む。 */
  /** ほかの PC で動いている会話をサイドバーに出すか。書かれていなければ入りとして読む。 */
  sidebarOtherPcs?: boolean;
  unreadBadge?: boolean;
  /** 未読が増えたとき、ウィンドウが裏なら OS の通知を出すか。既定は入り。false のときだけ切りとして読む。 */
  unreadOs?: boolean;
  /** 未読が増えたとき、つないだスマホへ知らせるか。既定は入り。false のときだけ切りとして読む。 */
  unreadPhone?: boolean;
  /**
   * 知らせ方の決まり（利用者の言葉と、出し先ごとの場面）。null と未設定は既定。
   * あれば unreadBadge・unreadOs・unreadPhone より先に効く（古い設定の読み替えは notifyRulesOf）。
   */
  notifyPreference?: NotifyPreference | null;
  /**
   * 新しいセッションのモデルのチップの初めの値（0.6.0）。プロジェクトに前回の値があれば、画面はそちらを先に使う。
   * null は Claude Code の既定（--model を渡さない）である。
   */
  defaultModel?: string | null;
  /**
   * hangar が自分で行うことのうち、止まった会話を自動で Done にするか（sessions/autoDone.ts）。既定は入り。
   * 切ると、Done にすることも、そのための事後要約（外で起動した長い会話の要約）を入れることもしない。
   * 読み方は askStatusAtEnd と同じで、false のときだけ切りとして読む。
   */
  autoDone?: boolean;
  /**
   * 自動の Done のうち、止まってから何日動きが無ければ Done にするか（sessions/autoDone.ts の idle）。0 はしない。既定は 7。
   * autoDone を切っている間は、この日数に関係なく Done にしない。
   */
  autoDoneIdleDays?: AutoDoneIdleDays;
  /**
   * 同じく、Done か Archived にした会話の Claude を、休みが 10 秒続いたら止めるか（sessions/park.ts）。既定は入り。
   * 切ると止めず、一覧でも実行中として見せる（db/queries.ts の setParkingSwitch）。
   */
  autoPark?: boolean;
  /**
   * 使用制限のリセットの後、Claude Code が自動で続けなかった会話に、hangar が続きの指示を自動で送るか（sessions/limitResume.ts）。既定は入り。
   * この PC の run の会話だけが対象で、この PC だけの設定（同期しない）。次の巡回から効く。
   */
  limitAutoResume?: boolean;
  /**
   * hangar が起動する claude に `--remote-control <名前>` を足し、スマホの Claude アプリや claude.ai/code から開けるようにするか。既定は入り。
   * 足すのは claude.ai のログインのアカウントだけで、API キーなどでは入りでも足さない（launch/remoteControl.ts）。次に起動する claude から効く。
   * 読み方は askStatusAtEnd と同じで、false のときだけ切りとして読む。
   */
  remoteControl?: boolean;
  /**
   * 同梱サーバを起動するときに使う Node の場所。
   * null と空文字は「指定なし」で、起動側が既定の探索に戻る。
   */
  nodePath?: string | null;
  /**
   * run を起動するときに使う claude の場所。
   * 項目が無いうちは `resolveToolPaths` が探して埋め、null は利用者が外したものとして尊重する。
   * tmux のペインは hangar の PATH を継ぐので、.app から起動したときは
   * `claude` という名前では引けない。だから絶対パスを持っておく。
   */
  claudePath?: string | null;
  /** codex の場所（ベータ）。項目が無いか null、空文字のときは、PATH と既知のインストール先から探す（config/tools.ts の findCodex）。 */
  codexPath?: string | null;
  /** opencode の場所（ベータ）。読み方は codexPath と同じ（findOpencode）。 */
  opencodePath?: string | null;
  /**
   * 画面とサーバの文の言語。この PC だけの設定で、端末の間では同期しない。
   * `loadSettings` が必ず埋める。settings.json が無ければ OS の表示言語、あって項目が無ければ日本語にする（i18n/osLanguage.ts の decideLanguage）。
   */
  language?: Language;
  /**
   * opencode を有効にするか（ベータ）。既定は切で、項目が無いうちは切として読む（configBundleSync と同じく、既定の設定には足さない）。
   * 切のままなら、opencode の入口（新しいセッションの選択肢、外の端末の横取り、スマホ）はどこにも出さない。
   */
  opencodeEnabled?: boolean;
  /** Codex を有効にするか（ベータ）。opencodeEnabled と同じ読み方で、項目が無いうちは切。切のままなら Codex の入口はどこにも出さない。 */
  codexEnabled?: boolean;
  /** hangar が起動する codex のシステムプロンプトへの追記。項目が無いうちは最小限（minimal）として読む。 */
  codexInjection?: CodexInjection;
  /** 外のターミナルの codex コマンドを hangar 経由で起動するか（macOS と Linux だけ）。項目が無いうちは切として読む。codexEnabled も入りのときだけ効く。 */
  codexIntercept?: boolean;
  /** hangar が起動する opencode のシステムプロンプトへの追記。項目が無いうちは最小限（minimal）として読む。 */
  opencodeInjection?: OpencodeInjection;
  /** 外のターミナルの opencode コマンドを hangar 経由で起動するか（シェルの包み、macOS と Linux だけ）。項目が無いうちは切として読む。opencodeEnabled も入りのときだけ効く。 */
  opencodeIntercept?: boolean;
  /** hangar が起動する opencode に許可のひな形を重ねるか（provider/opencode/permissionPreset.ts）。項目が無いうちは入りとして読む。 */
  opencodePermissionPreset?: boolean;
  /** Claude Code の指示（CLAUDE.md）と MCP の登録を Codex・opencode の起動に渡すか（share/）。項目が無いうちは、指示が入、MCP が切として読む。 */
  codexShareInstructions?: boolean;
  codexShareMcp?: boolean;
  opencodeShareInstructions?: boolean;
  opencodeShareMcp?: boolean;
  /** opencode に ~/.claude/skills を読み込ませるか（#1010、既定は入）。 */
  opencodeShareSkills?: boolean;
  /** 起動前に LM Studio のモデルを載せる長さ（起動前の準備）。項目が無いうちは既定の 64K として読む。 */
  opencodeLocalContext?: number;
  /** 使っていないローカルのモデルを外すまでの分（IDLE_UNLOAD_CHOICES、0 は外さない）。 */
  opencodeIdleUnload?: number;
  /** RAM の上限（GB）。null は上限なし。この PC だけの設定で、同期しない。 */
  ramLimitGb?: number | null;
  /** 文脈の量の色の境目（トークン）。黄と赤。項目が無いうちは既定（300000 と 400000）として読む。 */
  contextWarnTokens?: number;
  contextAlertTokens?: number;
  /** opencode の接続先ごとの準備のコマンド（起動前の準備）。この PC だけの設定で、同期しない。項目が無いうちは準備なしとして読む。読む側は providerPrepsOf を通す（null の項目は捨てる）。 */
  opencodeProviderPrep?: Record<string, ProviderPrep | null>;
  /** パスの開き先（拡張子ごと、openWith.ts）。2 台で同期する。項目が無いうちは表なし（OS の既定）として読む。読む側は openWithOf を通す。 */
  openWith?: OpenWithTable;
  /** ほかの PC の画面からの送信（peer chat）を受けるか。この PC だけの設定で、同期しない。項目が無いうちは入りとして読む（peerChatAcceptOf）。 */
  peerChatAcceptFromPeers?: boolean;
  /** スマホの会話のページからの送信を受けるか。この PC だけの設定で、同期しない。項目が無いうちは入りとして読む（phoneChatAcceptOf）。 */
  phoneChatAccept?: boolean;
  /** ほかの PC からの起動を受けるか。この PC だけの設定で、同期しない。項目が無いうちは入りとして読む（peerLaunchAcceptOf）。 */
  peerLaunchAccept?: boolean;
  /** スマホからの起動を受けるか。読み方は peerLaunchAccept と同じ（phoneLaunchAcceptOf）。 */
  phoneLaunchAccept?: boolean;
  /** 外のできごと（#563）を使うか。この PC だけの設定で、同期しない。項目が無いうちは切として読む（eventTriggerOf）。 */
  eventTrigger?: boolean;
  /** AI の英語の返答と思考を、ローカルの PLaMo 翻訳で日本語にして見せるか。この PC だけの設定で、同期しない。項目が無いうちは切として読む（translateEnglishOf）。 */
  translateEnglish?: boolean;
  /** 質問の「あとで決める」の設定。この PC だけで、同期しない。項目が無いうちは既定（deferAskOf）。 */
  deferAsk?: DeferAskSetting;
  /** ホームの始める前の確認の翻訳の行で「使わない」を選んだか。この PC だけの設定で、同期しない。項目が無いうちは偽として読む。 */
  translateHintDeclined?: boolean;
  /** 統括（全セッションを統括する常駐の会話）の設定。この PC だけで、同期しない。項目が無いうちは切（orchestratorOf）。 */
  orchestrator?: OrchestratorSetting;
  /** 机の音声の設定（聞き方、人格）。この PC だけで、同期しない。項目が無いうちは既定（voiceOf）。 */
  voice?: VoiceSetting;
  /** 統括が自分で許可してよい範囲。この PC だけで、同期しない。無いか null は既定（読み取りと検索だけ、permissionAutoToolsOf）。 */
  permissionPolicy?: PermissionPolicy | null;
};

export function hangarHome(): string {
  return process.env.HANGAR_HOME ?? path.join(os.homedir(), '.agent-hangar');
}

export function defaultClaudeDir(): string {
  return process.env.HANGAR_CLAUDE_DIR ?? path.join(os.homedir(), '.claude');
}

export function dbPath(home: string): string {
  return path.join(home, 'hangar.db');
}

export function ensureHome(home: string): void {
  // 中の hangar.db と desktop.log は 0644 なので、保存先が緩いと同じ機械の別の利用者に全セッションの記録が読める。
  // mode は新しく作るときにしか効かないので、既にある保存先は chmod で直す。
  // デスクトップの .app が先に 0755 で作った保存先や、古い版が残した保存先も、起動のたびにここで直る。
  // 利用者が 0700 より厳しくした権限は緩めない。
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (isLoose(home)) fs.chmodSync(home, 0o700);
}

export function readOrCreateToken(home: string): string {
  const file = path.join(home, 'token');
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, token, { mode: 0o600 });
  return token;
}

export function readOrCreateDevice(home: string): DeviceInfo {
  const file = path.join(home, 'device.json');
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')) as DeviceInfo;
  const info: DeviceInfo = { id: newId(), name: os.hostname(), platform: process.platform };
  fs.writeFileSync(file, JSON.stringify(info, null, 2) + '\n', { mode: 0o600 });
  return info;
}

function defaultSettings(platform: NodeJS.Platform = process.platform): Settings {
  return { workspaceRoot: path.join(os.homedir(), 'workspace'), claudeDir: defaultClaudeDir(), tmuxPath: null, terminalApp: defaultTerminalApp(platform), editor: { ...DEFAULT_EDITOR }, toolsResolved: false, summaryEngine: 'off', summaryClaudeModel: DEFAULT_SUMMARY_CLAUDE_MODEL, summaryHourlyCap: 20, askStatusAtEnd: true, liveHints: true, autoDone: true, autoDoneIdleDays: DEFAULT_AUTO_DONE_IDLE_DAYS, autoPark: true, remoteControl: true, defaultModel: null, nodePath: null };
}

/**
 * platform と osLanguage は試験のための差し込み口である。
 * platform は外部ターミナルの既定と読み替えに、osLanguage は settings.json が無いとき（初めての起動）の言語に使う。
 * 言語はここで必ず埋める。初めての起動で決めた言語は、起動が通ってから書き戻す（boot/home.ts の persistSettings）。
 */
export function loadSettings(home: string, platform: NodeJS.Platform = process.platform, osLanguage: () => Language | undefined = osDisplayLanguage): Settings {
  const file = path.join(home, 'settings.json');
  // 新しい利用者の作成場所は空（決めていない）にする。初日はホームのバナーから、Claude Code と会話したフォルダを選んでもらう（2026-10-13）。
  // 項目の無い古い settings.json は、今までどおり ~/workspace として読む（既存の利用者の振る舞いを変えない）。
  // ただし言語だけのファイル（Rust 側が先に書いたもの）は新しい利用者として読む（isNewcomerFile）。
  // 新しく作る設定だけ、設定の同期を入りで始める（2026-11-13 の決定）。既にある設定の configBundleSync は変えない。
  if (!fs.existsSync(file)) return { ...defaultSettings(platform), workspaceRoot: '', language: decideLanguage(undefined, osLanguage).language, configBundleSync: true };
  const text = fs.readFileSync(file, 'utf8');
  const s = { ...defaultSettings(platform), ...(JSON.parse(text) as Partial<Settings>) };
  // Rust 側（bootfail.rs の ensure_language）は、初めての起動でサーバより先に言語だけのファイルを書く。
  // 言語のほかに何も持たないファイルは利用者の選んだ値を含まないので、無いときと同じく新しい利用者として作成場所を空にする。
  const newcomer = isNewcomerFile(text);
  if (newcomer) { s.workspaceRoot = ''; s.configBundleSync = true; }
  // 別の OS で保存した外部ターミナル（macOS の iTerm2 を Windows で読んだときなど）は、この OS の既定に読み替える。
  s.terminalApp = terminalAppFor(s.terminalApp, platform);
  // 0.4.0 までの codePath は、エディタの設定（VS Code、その場所）に読み替える。読み替えたら古い鍵は持たない（保存し直すと消える）。
  const raw = JSON.parse(text) as Record<string, unknown>;
  s.editor = editorSettingOf(raw.editor, typeof raw.codePath === 'string' ? raw.codePath : null);
  delete (s as Record<string, unknown>).codePath;
  // 旧実装の設定の同期のスイッチ（syncClaudeConfig）は、設定の同期を作り直したときに消した。
  // 入れていた人の settings.json にはまだ残っているので、未知の鍵として読み捨てる（保存し直すと消える）。
  delete (s as Record<string, unknown>).syncClaudeConfig;
  // 設定の同期の種類ごとの状態。形の悪い値は捨てて既定として読む。
  // 無く、設定の同期を入れていた旧い設定は、旧い承認の仕方と対象の入切から 1 回だけ作る（書き戻しは起動が通ってから）。
  if (s.configKinds !== undefined && !isConfigKindsPatch(s.configKinds)) delete s.configKinds;
  if (s.configKinds === undefined && s.configBundleSync === true && !newcomer) s.configKinds = migrateConfigKinds(s);
  // 外した要約器の項目（OpenAI 互換の URL、モデル、API キー、切り替え、外部の許し）は、読み込みのときに捨てる。
  for (const k of ['lmStudioUrl', 'lmStudioModel', 'summaryApiKey', 'summaryFallback', 'allowExternalSummarizer']) delete (s as Record<string, unknown>)[k];
  // 足す段のスイッチは真偽値だけを受ける。手で書き換えた値は既定（入り）に揃える。
  if (typeof s.askStatusAtEnd !== 'boolean') s.askStatusAtEnd = true;
  if (typeof s.liveHints !== 'boolean') s.liveHints = true;
  // 未読の 4 つは既定の設定に持たない（書かれていなければ入りとして読む）。真偽値でない手書きの値は捨てる。
  for (const k of ['notifyUser', 'unreadBadge', 'unreadOs', 'unreadPhone', 'sidebarOtherPcs'] as const) if (s[k] !== undefined && typeof s[k] !== 'boolean') delete s[k];
  // 知らせ方の決まりは形を検査する。kind でない要素は捨て、形の合わないものは項目ごと捨てて既定として読む。
  if (s.notifyPreference !== undefined && s.notifyPreference !== null) {
    const np = notifyPreferenceOf(s.notifyPreference);
    if (np) s.notifyPreference = np; else delete s.notifyPreference;
  }
  // 要約エンジンとモデルの名前も、手で書き換えた値を既定に揃える。モデルの名前は claude の引数へそのまま渡るので、形を確かめる。
  if (!isSummaryEngine(s.summaryEngine)) s.summaryEngine = 'off';
  if (!isModelName(s.summaryClaudeModel)) s.summaryClaudeModel = DEFAULT_SUMMARY_CLAUDE_MODEL;
  if (!isModelName(s.defaultModel)) s.defaultModel = null;
  // hangar が自分で行うことのスイッチも同じ。
  if (typeof s.autoDone !== 'boolean') s.autoDone = true;
  if (!isAutoDoneIdleDays(s.autoDoneIdleDays)) s.autoDoneIdleDays = DEFAULT_AUTO_DONE_IDLE_DAYS;
  if (typeof s.autoPark !== 'boolean') s.autoPark = true;
  if (s.limitAutoResume !== undefined && typeof s.limitAutoResume !== 'boolean') delete s.limitAutoResume;
  if (typeof s.remoteControl !== 'boolean') s.remoteControl = true;
  // opencode の項目は既定の設定に無いので、手で書き換えた値は捨てて、無い項目（既定）として読ませる。
  if (s.codexEnabled !== undefined && typeof s.codexEnabled !== 'boolean') delete s.codexEnabled;
  if (s.codexInjection !== undefined && !isCodexInjection(s.codexInjection)) delete s.codexInjection;
  if (s.codexIntercept !== undefined && typeof s.codexIntercept !== 'boolean') delete s.codexIntercept;
  if (s.opencodeEnabled !== undefined && typeof s.opencodeEnabled !== 'boolean') delete s.opencodeEnabled;
  if (s.opencodeInjection !== undefined && !isOpencodeInjection(s.opencodeInjection)) delete s.opencodeInjection;
  if (s.opencodeIntercept !== undefined && typeof s.opencodeIntercept !== 'boolean') delete s.opencodeIntercept;
  if (s.opencodePermissionPreset !== undefined && typeof s.opencodePermissionPreset !== 'boolean') delete s.opencodePermissionPreset;
  for (const k of ['codexShareInstructions', 'codexShareMcp', 'opencodeShareInstructions', 'opencodeShareMcp', 'opencodeShareSkills'] as const) if (s[k] !== undefined && typeof s[k] !== 'boolean') delete s[k];
  if (s.opencodeLocalContext !== undefined && !isLocalContext(s.opencodeLocalContext)) delete s.opencodeLocalContext;
  if (s.opencodeIdleUnload !== undefined && !isIdleUnload(s.opencodeIdleUnload)) delete s.opencodeIdleUnload;
  if (s.ramLimitGb !== undefined && !isRamLimitGb(s.ramLimitGb)) delete s.ramLimitGb;
  for (const k of ['contextWarnTokens', 'contextAlertTokens'] as const) if (s[k] !== undefined && !isContextTokens(s[k])) delete s[k];
  if (s.opencodeProviderPrep !== undefined) s.opencodeProviderPrep = providerPrepsOf(s.opencodeProviderPrep);
  if (s.openWith !== undefined) s.openWith = openWithOf(s.openWith);
  if (s.peerChatAcceptFromPeers !== undefined && typeof s.peerChatAcceptFromPeers !== 'boolean') delete s.peerChatAcceptFromPeers;
  if (s.phoneChatAccept !== undefined && typeof s.phoneChatAccept !== 'boolean') delete s.phoneChatAccept;
  if (s.peerLaunchAccept !== undefined && typeof s.peerLaunchAccept !== 'boolean') delete s.peerLaunchAccept;
  if (s.phoneLaunchAccept !== undefined && typeof s.phoneLaunchAccept !== 'boolean') delete s.phoneLaunchAccept;
  if (s.eventTrigger !== undefined && typeof s.eventTrigger !== 'boolean') delete s.eventTrigger;
  if (s.translateEnglish !== undefined && typeof s.translateEnglish !== 'boolean') delete s.translateEnglish;
  if (s.translateHintDeclined !== undefined && typeof s.translateHintDeclined !== 'boolean') delete s.translateHintDeclined;
  // 統括の設定は形を検査する。オブジェクトでなければ項目ごと捨て、あれば取れない値だけ既定に揃える。
  if (s.orchestrator !== undefined) {
    if (s.orchestrator !== null && typeof s.orchestrator === 'object' && !Array.isArray(s.orchestrator)) s.orchestrator = orchestratorOf(s.orchestrator);
    else delete s.orchestrator;
  }
  if (s.deferAsk !== undefined) {
    if (s.deferAsk !== null && typeof s.deferAsk === 'object' && !Array.isArray(s.deferAsk)) s.deferAsk = deferAskOf(s.deferAsk);
    else delete s.deferAsk;
  }
  // 机の音声の設定も形を検査する。取れない値は既定に揃える。
  if (s.voice !== undefined) {
    if (s.voice !== null && typeof s.voice === 'object' && !Array.isArray(s.voice)) s.voice = voiceOf(s.voice);
    else delete s.voice;
  }
  // 許可の方針も形を検査する。形の合わないものは項目ごと捨てて既定（読み取りと検索だけ）として読む。広い方へは倒さない。
  if (s.permissionPolicy !== undefined && s.permissionPolicy !== null) {
    const pp = permissionPolicyOf(s.permissionPolicy);
    if (pp) s.permissionPolicy = pp; else delete s.permissionPolicy;
  }
  // 項目が無い設定と知らない言語は、OS に合わせる前の日本語にする。手で書き換えた値を、画面とサーバの辞書引きへそのまま流さない。
  if (!isLanguage(s.language)) s.language = decideLanguage(text, osLanguage).language;
  return s;
}

/** 言語のほかに鍵を持たない settings.json か。Rust 側が初めての起動で書いたもので、サーバはまだ一度も書き戻していない。 */
function isNewcomerFile(text: string): boolean {
  const raw = JSON.parse(text) as unknown;
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) && Object.keys(raw).every((k) => k === 'language');
}

export function saveSettings(home: string, s: Settings): void {
  // token や device.json と同じ 0600 にする。mode は新しく作るときにしか効かないので、既にある分は chmod で直す。
  const file = path.join(home, 'settings.json');
  fs.writeFileSync(file, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}
