import { presentOpencodeProviders, type OpencodeProvidersProps } from './opencodeProviders.ts';
import { type TranslateSetupDto, type OpenWithTable, type PeerLoginDto, type DeferAskSetting, deferAskOf, contextAlertTokensOf, contextWarnTokensOf, eventTriggerOf, orchestratorOf, translateEnglishOf, type AgentKind, type CodexEffortOption, type CodexModelOption, type OpencodeModelOption, type OpencodeProviderOption, type OrchestratorSetting, peerChatAcceptOf, peerLaunchAcceptOf, phoneChatAcceptOf, phoneLaunchAcceptOf, CODEX_INJECTIONS, CODEX_VERIFIED_RANGE, codexEnabledOf, codexInjectionOf, codexInterceptOf, type CodexInjection, type CodexStatusDto, type AutoDoneIdleDays, DEFAULT_AUTO_DONE_IDLE_DAYS, DEFAULT_SUMMARY_CLAUDE_MODEL, EDITOR_NAMES, isAutoDoneIdleDays, KNOWN_EDITORS, type SharePreviewDto, type SummaryEngine, isSettingsField, SETTINGS_SECTIONS, type EditorDetectState, type EditorId, type EditorSetting, type EditorTestDto, type KnownEditorId, settingsSectionOf, terminalAppFor, terminalAppsFor, type IndexProgressDto, type Language, type SetupTarget, type SettingsField, type SettingsSection, type ShellHookStateDto, type StatuslineStatusDto, type SummarizerTestDto, type SyncSkippedDto, type SyncStateKind, type TerminalApp, type Translate, type UsageAggregateDto, setupGuidePrompt, OPENCODE_INJECTIONS, OPENCODE_NPM_INSTALL, OPENCODE_NPM_UNINSTALL_LEGACY, OPENCODE_VERIFIED_RANGE, opencodeEnabledOf, opencodeInjectionOf, opencodeInterceptOf, opencodePermissionPresetOf, type OpencodeInjection, type OpencodeStatusDto, DEFAULT_LOCAL_CONTEXT, LOCAL_CONTEXT_CHOICES, localContextOf, DEFAULT_IDLE_UNLOAD, IDLE_UNLOAD_CHOICES, idleUnloadOf } from '@agent-hangar/shared';
import { canLaunchGuide } from './investigate.ts';
import { presentNotifyRules, type NotifyRulesProps } from './notifyRules.ts';
import type { SaveMark, State } from '../mediator/types.ts';
import type { PeerLoginResult, Store } from '../store/store.ts';
import { indexProgressLabel, relativeTime } from './format.ts';
import { storeLanguage, translatorOf } from './i18n.ts';
import { projectDisplayName } from './projectName.ts';
import { limitedWord, syncStateWord } from './syncLabel.ts';
import { presentAccounts, presentCodexAccounts, type AccountView } from './accounts.ts';
import { codexAgentNote, codexEffortChoice, codexEffortsOf, codexModelChoice } from './codexLaunch.ts';
import { accountOptions, opencodeAgentNote, type NewSessionAccountOption } from './newSession.ts';
import { presentCloudUsage, SETUP_CLOUD_COMMAND, type CloudUsageProps } from './cloudUsage.ts';
import { cloudJoinCommand, presentCloudMember, type CloudMemberProps } from './cloudMember.ts';
import { presentConfigSection, type ConfigSyncSectionProps } from './configSync.ts';
import { daysLabel, RETENTION_CHOICES } from './retention.ts';
import { presentCompat, readinessCompat, type CompatProps } from './compat.ts';
import { clientPlatform, presentMux, toolLine, workspaceLine, type MuxStatus, type VerifyLine } from './readiness.ts';
import { usageBar, type UsageBarProps } from './retentionDialog.ts';
import { presentRam, ramTocState, type RamSectionProps } from './ram.ts';
import { presentUpdateSection, type UpdateSectionProps } from './update.ts';
import { presentInjection, presentOpencodeInjection, type InjectionPart } from './injection.ts';
import { presentShare, type ShareSettingsProps } from './share.ts';

/**
 * 設定の「連携 › opencode」の版の区分。
 * verified、unverified、legacy（1.x）、unknown（見つかったが版を読めない）はサーバの judgeOpencodeVersion と同じ分け方で、
 * missing は PATH と既知の保存先に見つからないときである。
 */
export type OpencodeVersionKind = 'verified' | 'unverified' | 'legacy' | 'unknown' | 'missing';
/**
 * 設定の「連携 › opencode」の面（ベータ、試作の D1）。
 * available は面を出すか（いまはどの OS でも出す。Windows も実機で確かめた）。enabled が偽の間は、有効にする行だけを出す。
 * version は検出の答えが到着する前は null。installed はこの PCの版、verified は確かめた範囲、note は版の並びの下に添える文である。
 * badge は見出しの右端のバッジで、答えが到着する前は null。claudeNote は「Claude Code と同じ」を選んでいるときだけ添える注記である。
 */
export type OpencodeSettingsProps = {
  available: boolean; enabled: boolean; injection: OpencodeInjection;
  injectionOptions: { value: OpencodeInjection; label: string }[];
  /** 選んでいる量で送る追記の全文（presenters/injection.ts の presentOpencodeInjection）。追記しないときは空で、画面は折りたたみごと出さない。 */
  full: InjectionPart[];
  /** command は版の行の下に置く、コピーできる npm のコマンド（#1009）。1.x は外して入れ直す 2 行、見つからないときは入れる 1 行で、ほかは null。 */
  version: { kind: OpencodeVersionKind; installed: string | null; verified: string; note: string | null; command?: string | null } | null;
  badge: { text: string; tone: 'ok' | 'info' | 'warn' } | null;
  claudeNote: string | null;
  /** 「Claude Code の指示を渡す」「Claude Code の MCP を渡す」の 2 行（追記の量の行の後ろ）。 */
  share: ShareSettingsProps;
  /**
   * 「opencode コマンドを hangar 経由で起動」の行（段 D2）。available は macOS と Linux だけ真（Windows ではシェルの包みを作らない）。
   * note は、この PC にシェル連携が入っていないときの入れ方の注記。opencode() はシェル連携の本体の中に書くので、入っていなければ効かない。
   */
  intercept: { available: boolean; on: boolean; note: string | null };
  /**
   * 「コマンド実行前に確認」の行（許可のひな形）。byConfig は利用者の opencode.json が許可を決めていること（OpencodeStatusDto.configPermissions）で、
   * そのときはひな形を重ねないので、切に見せてスイッチを無効にし、note を添える。
   */
  permissionPreset: { on: boolean; byConfig: boolean; note: string | null };
  /** 「ローカルモデルのコンテキスト長」の行。起動前に LM Studio のモデルを載せる長さ（opencodeLocalContext）で、選べる長さは 32K、64K（推奨）、128K。 */
  localContext: { value: number; options: { value: number; label: string }[] };
  /**
   * 「使っていないモデルのアンロード」の行。会話がすべて止まってから LM Studio のモデルを外すまでの分（opencodeIdleUnload）で、0 は外さない。
   * label は今の値として行の右に出す名前（推奨の印つき）、tick は目盛りの下に出す短い名前。
   */
  idleUnload: { value: number; stops: { value: number; label: string; tick: string }[] };
};

function idleUnloadStop(t: Translate, value: number): { value: number; label: string; tick: string } {
  const tick = value === 0 ? t('launchPrep.idleUnload.never') : value % 60 === 0 ? t('launchPrep.idleUnload.hour', { n: value / 60 }) : t('launchPrep.idleUnload.minutes', { n: value });
  return { value, tick, label: value === DEFAULT_IDLE_UNLOAD ? t('launchPrep.idleUnload.recommended', { value: tick }) : tick };
}

const OPENCODE_INJECTION_KEY = { minimal: 'settings.opencode.injection.minimal', claude: 'settings.opencode.injection.claude', none: 'settings.opencode.injection.none' } as const;
const OPENCODE_VERSION_TEXT = {
  verified: { badge: 'settings.opencode.badge.verified', tone: 'ok', note: null },
  unverified: { badge: 'settings.opencode.badge.unverified', tone: 'info', note: 'settings.opencode.version.unverifiedNote' },
  legacy: { badge: 'settings.opencode.badge.legacy', tone: 'warn', note: 'settings.opencode.version.legacyNote' },
  unknown: { badge: 'settings.opencode.badge.unknown', tone: 'info', note: 'settings.opencode.version.unknownNote' },
  missing: { badge: 'settings.opencode.badge.missing', tone: 'warn', note: 'settings.opencode.version.missing' },
} as const;

/** 版の行の下に置く npm のコマンド。npm の 2.x は @opencode/cli で、1.x（opencode-ai）を入れたままでは PATH で先に見つかるので、先に外す。 */
function opencodeCommandOf(kind: OpencodeVersionKind): string | null {
  if (kind === 'legacy') return `${OPENCODE_NPM_UNINSTALL_LEGACY}\n${OPENCODE_NPM_INSTALL}`;
  if (kind === 'missing') return OPENCODE_NPM_INSTALL;
  return null;
}

/** 検出の答えを区分に分ける。1.x は 2.x と API の形が違う古い系統なので、範囲の外とは分けて言う。 */
export function opencodeVersionKind(s: OpencodeStatusDto): OpencodeVersionKind {
  if (!s.found) return 'missing';
  if (s.version === null) return 'unknown';
  if (s.verified) return 'verified';
  return /^1\./.test(s.version) ? 'legacy' : 'unverified';
}

/** 設定の「連携 › Codex」の版の区分。見つかった版が範囲の中か外か、読めないか、見つからない。 */
export type CodexVersionKind = 'verified' | 'unverified' | 'unknown' | 'missing';

/**
 * 設定の「連携 › Codex」の面（ベータ、C4 の案 A）。opencode の面と同じ形で、別の面に置く。
 * enabled のときだけ、版・横取り・追記の行を出す（切のままなら「有効にする」の 1 行だけ）。
 * version.login はログインしていないときだけの注記で、版の行の下に添える。バッジ（badge）はログインでは変えない。
 * 追記の 3 択と横取りは、保存するだけである（シェルの包みと追記の中身は別の段）。
 */
export type CodexSettingsProps = {
  enabled: boolean; injection: CodexInjection;
  injectionOptions: { value: CodexInjection; label: string }[];
  intercept: { available: boolean; on: boolean; note: string | null };
  version: { kind: CodexVersionKind; installed: string | null; verified: string; note: string | null; login: string | null } | null;
  badge: { text: string; tone: 'ok' | 'info' | 'warn' } | null;
  /** 「Claude Code の指示を渡す」「Claude Code の MCP を渡す」の 2 行（追記の量の行の後ろ）。 */
  share: ShareSettingsProps;
};

const CODEX_VERSION_TEXT = {
  verified: { badge: 'settings.codex.badge.verified', tone: 'ok', note: null },
  unverified: { badge: 'settings.codex.badge.unverified', tone: 'info', note: 'settings.codex.version.unverifiedNote' },
  unknown: { badge: 'settings.codex.badge.unknown', tone: 'info', note: 'settings.codex.version.unknownNote' },
  missing: { badge: 'settings.codex.badge.missing', tone: 'warn', note: 'settings.codex.version.missing' },
} as const;
const CODEX_INJECTION_KEY = { minimal: 'settings.codex.injection.minimal', claude: 'settings.codex.injection.claude', none: 'settings.codex.injection.none' } as const;

/** Codex の検出の答えを区分に分ける。 */
export function codexVersionKind(s: CodexStatusDto): CodexVersionKind {
  if (!s.found) return 'missing';
  if (s.version === null) return 'unknown';
  return s.verified ? 'verified' : 'unverified';
}

function presentCodex(t: Translate, settings: { codexEnabled?: boolean; codexInjection?: CodexInjection; codexIntercept?: boolean; codexShareInstructions?: boolean; codexShareMcp?: boolean }, status: CodexStatusDto | null, platform: string, shell: ShellHookStateDto | null, preview: SharePreviewDto | undefined, home: string | null): CodexSettingsProps {
  const kind = status ? codexVersionKind(status) : null;
  const text = kind ? CODEX_VERSION_TEXT[kind] : null;
  return {
    enabled: codexEnabledOf(settings),
    injection: codexInjectionOf(settings),
    injectionOptions: CODEX_INJECTIONS.map((value) => ({ value, label: t(CODEX_INJECTION_KEY[value]) })),
    intercept: { available: true, on: codexInterceptOf(settings), note: shell !== null && shell !== 'on' ? t('settings.codex.intercept.needsShell') : null },
    version: status && kind && text ? { kind, installed: status.version, verified: CODEX_VERIFIED_RANGE, note: text.note ? t(text.note) : null, login: status.found && status.loggedIn === false ? t('settings.codex.version.loggedOut') : null } : null,
    badge: text ? { text: t(text.badge), tone: text.tone } : null,
    share: presentShare(t, 'codex', settings, preview, home),
  };
}

/** 設定の「連携 › opencode」の面。platform は画面を開いている OS で、Windows ではコマンドの横取りの行だけを出さない。 */
function presentOpencode(t: Translate, settings: { opencodeEnabled?: boolean; opencodeInjection?: OpencodeInjection; opencodeIntercept?: boolean; opencodePermissionPreset?: boolean; opencodeLocalContext?: number; opencodeIdleUnload?: number; opencodeShareInstructions?: boolean; opencodeShareMcp?: boolean; opencodeShareSkills?: boolean; askStatusAtEnd?: boolean; liveHints?: boolean; notifyUser?: boolean }, status: OpencodeStatusDto | null, platform: string, shell: ShellHookStateDto | null, preview: SharePreviewDto | undefined, home: string | null): OpencodeSettingsProps {
  const injection = opencodeInjectionOf(settings);
  const kind = status ? opencodeVersionKind(status) : null;
  const text = kind ? OPENCODE_VERSION_TEXT[kind] : null;
  return {
    available: true,
    enabled: opencodeEnabledOf(settings),
    injection,
    injectionOptions: OPENCODE_INJECTIONS.map((value) => ({ value, label: t(OPENCODE_INJECTION_KEY[value]) })),
    full: presentOpencodeInjection(t, { askStatusAtEnd: settings.askStatusAtEnd !== false, liveHints: settings.liveHints !== false, notifyUser: settings.notifyUser !== false }, injection),
    version: status && kind && text ? { kind, installed: status.version, verified: OPENCODE_VERIFIED_RANGE, note: text.note ? t(text.note) : null, command: opencodeCommandOf(kind) } : null,
    badge: text ? { text: t(text.badge), tone: text.tone } : null,
    claudeNote: injection === 'claude' ? t('settings.opencode.injection.claudeNote') : null,
    share: presentShare(t, 'opencode', settings, preview, home),
    intercept: { available: true, on: opencodeInterceptOf(settings), note: shell !== null && shell !== 'on' ? t('settings.opencode.intercept.needsShell') : null },
    permissionPreset: status?.configPermissions === true
      ? { on: false, byConfig: true, note: t('settings.opencode.permissionPreset.byConfig') }
      : { on: opencodePermissionPresetOf(settings), byConfig: false, note: null },
    localContext: { value: localContextOf(settings), options: LOCAL_CONTEXT_CHOICES.map((value) => ({ value, label: t(value === DEFAULT_LOCAL_CONTEXT ? 'launchPrep.settings.recommended' : 'launchPrep.settings.option', { n: value / 1024 }) })) },
    idleUnload: { value: idleUnloadOf(settings), stops: IDLE_UNLOAD_CHOICES.map((value) => idleUnloadStop(t, value)) },
  };
}

// id は一覧の React の key に使う。1 台の Mac で 2 端末を模すと名前も最終確認も揃うので、一意なのは id だけである。
export type CloudDeviceProps = { id: string; name: string; platform: string; lastSeen: string; self: boolean };
/**
 * sweepPending はまだ上げていない本文の件数で、数えられないときは null である。
 * ヘッダーと違ってここは 0 件も描く。0 と書いてあれば「追いついた」と読めるからである。
 * skipped は送れなかった本文で、件数だけでは直しようが無いので鍵と理由もそのまま渡す。
 * stateLabel はヘッダーと同じ表から引いた状態の語である。
 */
export type CloudSettingsProps = { configured: boolean; url: string | null; state: SyncStateKind; stateLabel: string; /** 節の見出しの右のバッジ。目次の状態の語と同じもの。 */ badge: { text: string; tone: 'ok' | 'off' | 'warn' | 'stop' }; paused: boolean; /** Cloudflare の上限で退いているか。そのあいだは一時停止の切り替えを出さない（試作の Q4 の案 B）。 */ limited: boolean; /** 一時停止のまま、押した 1 回の同期が進んでいる最中。 */ once?: boolean; lastPullAt: string; pending: number; sweepPending: number | null; skipped: SyncSkippedDto[]; devices: CloudDeviceProps[]; usage: CloudUsageProps | null; /** 参加、PC の一覧と解除、この PC の参加の解除（presenters/cloudMember.ts）。試験の固定値は省ける（省くと今までの一覧とコマンドの案内を出す）。 */ member?: CloudMemberProps;
  /** cloud.json が古い形式で同期を止めているときの案内（再構築の手順の行き先と、状態を確かめるコマンド）。それ以外は null。試験の固定値は省ける。 */
  legacy?: { statusCommand: string; docUrl: string } | null;
  /** ほかの PC の画面からの送信（文・答え・止める・再開して送る）を受けるか（設定 peerChatAcceptFromPeers、この PC だけの設定）。省くと入りとして読む。 */
  peerChatAccept?: boolean;
  /** スマホの会話のページからの送信を受けるか（設定 phoneChatAccept、この PC だけの設定）。省くと入りとして読む。 */
  phoneChatAccept?: boolean;
  /** ほかの PC とスマホからの起動を受けるか（設定 peerLaunchAccept、phoneLaunchAccept、この PC だけの設定）。省くと入りとして読む。 */
  peerLaunchAccept?: boolean;
  phoneLaunchAccept?: boolean;
  /** 外のできごと（設定 eventTrigger、この PC だけの設定）を使うか。省くと切として読む。 */
  eventTrigger?: boolean };

/** 0.9.0 への再構築の手順（docs/cloud-sync.md の節）。公開リポジトリの main を指す。節の名前の部分は、UI の直書きの監視に掛からないよう % で包んで書く。 */
export const CLOUD_REBUILD_DOC_URL = 'https://github.com/gaku1023/agent-hangar/blob/main/docs/cloud-sync.md#090-%E3%81%B8%E3%81%AE%E5%86%8D%E6%A7%8B%E7%AF%89';

/**
 * 外のターミナル（VS Code など）で起動した claude を hangar で開けるようにする包み方。
 * state はこの PC の状態で、読み込む前は null。devices は同期している PC ごとの状態で、自端末は測り直した値を使う。
 * command は入れるために貼るコマンドで、uninstallCommand は外すためのコマンド。
 */
/** available は、この PC の OS で包みを作るか。Windows のサーバでは偽で、画面は節ごと出さない。 */
export type ShellSettingsProps = { state: ShellHookStateDto | null; zshrc: string; line: string; command: string; uninstallCommand: string; available: boolean; devices: { id: string; name: string; self: boolean; state: ShellHookStateDto | null; label: string }[] };

/**
 * 連携の 1 枚のカード（MCP サーバー、ステータスライン、シェル連携）の書き込み。
 * デスクトップアプリの中では、ボタン（action）と書き込む先（file）を出し、コマンドは「ターミナルで行うとき」に折りたたむ。
 * ブラウザでは書き込まない（D9）ので、ボタンを出さずにコマンド（command）を出す。
 * action は押せる操作で、状態が分からないとき（読み込み前、tmux が無いなど）は null。running は Rust 側の返事を待っているもの。
 */
export type IntegrationAction = { target: SetupTarget; label: string; primary: boolean; disabled: boolean; running: boolean };
export type IntegrationCard = { file: string | null; action: IntegrationAction | null; command: string };
export type IntegrationsProps = { desktop: boolean; mcp: IntegrationCard; statusline: IntegrationCard; shell: IntegrationCard };

/**
 * エディタの欄の 1 行（試作の 1-1 の A）。tile は名前の頭の 2 文字の印（商標のアイコンは持たない決まり）。
 * state は見つかり方で、一覧が到着する前と任意のコマンドは null。path は CLI かアプリの場所で、任意のコマンドはファイルのコマンド。
 */
export type EditorChoice = { id: EditorId; name: string; tile: string; state: EditorDetectState | null; path: string | null; version: string | null; selected: boolean; badge: { text: string; tone: 'ok' | 'warn' | 'mute' } | null };
/**
 * エディタの欄。name は選んでいるエディタの名前で、任意のコマンドは null。
 * test は「テスト」の進みと答え。loading は候補の一覧がまだ到着していないこと。
 */
export type EditorSettingsProps = { setting: EditorSetting; name: string | null; choices: EditorChoice[]; loading: boolean; test: { running: boolean; result: { tone: 'ok' | 'warn' | 'ng'; text: string } | null } };

const EDITOR_TILES: Record<KnownEditorId, string> = { vscode: 'VS', cursor: 'Cu', windsurf: 'Wi', zed: 'Ze', idea: 'IJ', webstorm: 'WS' };

/** テストの答えを、通り道ごとの文にする。URL と open -a は行の指定が効かないことがあるので、注意の色にする。 */
function editorTestResult(t: Translate, name: string, r: EditorTestDto): { tone: 'ok' | 'warn' | 'ng'; text: string } {
  if (!r.ok) return { tone: 'ng', text: r.missing ? t('settings.editor.test.missing', { message: r.message ?? '' }) : r.message ?? '' };
  if (r.via === 'openA') return { tone: 'warn', text: t('settings.editor.test.openA', { name }) };
  if (r.via === 'url') return { tone: 'ok', text: t('settings.editor.test.url', { name }) };
  return { tone: 'ok', text: t('settings.editor.test.ok', { name }) };
}

/** エディタの欄を組む。 */
function presentEditor(t: Translate, store: Store): EditorSettingsProps {
  const setting = store.settings?.editor ?? { id: 'vscode', path: null, fileCmd: '', dirCmd: '', terminal: 'none' };
  const list = store.editors?.candidates ?? null;
  const badge = (s: EditorDetectState): EditorChoice['badge'] => (s === 'found' ? { text: t('settings.editor.found'), tone: 'ok' } : s === 'app' ? { text: t('settings.editor.appOnly'), tone: 'warn' } : { text: t('settings.editor.notFound'), tone: 'mute' });
  const choices: EditorChoice[] = KNOWN_EDITORS.map((id) => {
    const c = list?.find((x) => x.id === id) ?? null;
    return { id, name: EDITOR_NAMES[id], tile: EDITOR_TILES[id], state: c?.state ?? null, path: c?.path ?? null, version: c?.version ?? null, selected: setting.id === id, badge: c ? badge(c.state) : null };
  });
  choices.push({ id: 'custom', name: t('settings.editor.custom'), tile: '{ }', state: null, path: setting.fileCmd || null, version: null, selected: setting.id === 'custom', badge: null });
  const name = setting.id === 'custom' ? null : EDITOR_NAMES[setting.id];
  const label = name ?? t('external.editor.generic');
  const r = store.editorTest;
  return { setting, name, choices, loading: list === null, test: { running: r === 'running', result: r && r !== 'running' ? editorTestResult(t, label, r) : null } };
}

/** PC ごとの状態の言い方。null は状態を知らせてこない古い版の hangar である。 */
const shellLabel = (t: Translate, s: ShellHookStateDto | null): string => {
  switch (s) {
    case 'on': return t('settings.integrations.shell.on');
    case 'off': return t('settings.integrations.shell.off');
    case 'unsupported': return t('settings.integrations.shell.unsupported');
    case null: return t('settings.integrations.shell.unknown');
  }
};

/**
 * 設定の目次の 1 行。title は節の名前、state は今の状態の 1 行。
 * tone の warn は、直すものがあるか、止まっているときの注意の色である。
 * label は読み上げの名前で、節の名前と状態をつなげる（要修正は数を言う）。
 */
export type SettingsTocRow = { id: SettingsSection; title: string; state: string; tone: 'default' | 'warn'; label: string;
  /** 「エージェント」の群の行。目次は、群の最初の行の前に群の見出しを出し、行の絵はエージェントの絵にする。 */
  agent?: 'claude-code' | 'codex' | 'opencode'; group?: 'agents';
  /** 上級者向けのベータの節（クラウド同期）。名前の横に「ベータ」のバッジを添える。 */
  beta?: boolean };

/** 会話の保持の節。押しても保存せず、確認（retention.edit）を開く。 */
export type RetentionSettingsProps = { days: number; options: { value: string; label: string }[]; writable: boolean; reason: string | null; valueLabel: string; bar: UsageBarProps | null; syncNote: boolean };

/**
 * 連携の「hangar が起動する Claude Code に足すもの」（試作 1 節の推す案 B）。
 * 2 つのスイッチ（askStatusAtEnd、liveHints）と既定のモデル（null は Claude Code の既定）と、足す指示の全文。
 */
export type InjectionSettingsProps = { askStatusAtEnd: boolean; liveHints: boolean; /** 見てほしい出力を notify_user で知らせる段を足す（既定は入り）。無ければ入りとして読む。 */ notifyUser?: boolean; /** Remote Control を付けて起動する（--remote-control）。この項目を知らない古いサーバは返さないので入りとして読む。 */ remoteControl: boolean; /** 使用制限のリセットの後に、続きの指示を自動で送る（既定は入り）。この項目を知らない古いサーバは返さないので入りとして読む。 */ limitAutoResume?: boolean; defaultModel: string | null; full: InjectionPart[] };

/** アカウントに付けられる 5 色（#rrggbb）。サーバは何色でも受けるが、画面からはここから選ぶ。 */
export const ACCOUNT_COLORS = ['#2a57b8', '#7a4a9e', '#2b7048', '#c77a1a', '#a2452f'];

/** アカウントの節。一覧が空なのは、まだ到着していないときだけ（1 件でもあれば出す）。 */
/**
 * 設定のアカウントの節。
 * peers は、ほかの PC の未ログインとログイン途中の行（Claude Code のときだけ）、peerResult は別の PC への頼みの最後の答え。
 */
export type AccountSettingsProps = { list: AccountView[]; colors: string[]; peers?: PeerLoginDto[]; peerResult?: PeerLoginResult | null };

/**
 * 設定の「統括の声」。聞き方と人格は設定の voice、声の一覧は補助に聞いた答え、鳴っているかは机の音声の状態から読む。
 * available が偽（補助が使えない環境、Windows）のときは、声の欄と試し聞きを出さない。
 */
export type VoiceSettingsProps = { voice: import('@agent-hangar/shared').VoiceSetting; available: boolean; speakingId: string | null; catalog: import('@agent-hangar/shared').VoiceCatalog | null };

/**
 * 統括の節の props。agent は統括を動かすアプリ、agents はチップに並べるアプリ（設定で有効にしたもの。1 つだけならチップを出さない）。
 * accounts は agent のアカウントの組。codex は agent が Codex のときだけ、モデルの一覧と推論の段階（Codex から取った一覧が到着するまでは空）。
 * agentNote はチップの一覧の Codex の行に、opencodeNote は opencode の行に添える版の確かめ。
 * opencode は agent が opencode のときだけ、新しいセッションの opencode のモデルのポップアップに渡すもの（場所を決めない一覧。到着するまでは空）。opencode にはアカウントと effort が無い。
 */
export type OrchestratorSettingsProps = {
  on: boolean; agent: AgentKind; agents: AgentKind[]; agentNote: string | null; opencodeNote: string | null; account: string | null; model: string; effort: string; accounts: NewSessionAccountOption[];
  codex: { model: string; models: CodexModelOption[]; effort: string; efforts: CodexEffortOption[] } | null;
  opencode: { model: string; models: OpencodeModelOption[]; providers: OpencodeProviderOption[]; defaultModel: string | null; pricesAt: number | null; fetchedAt: number; reloading: boolean } | null;
};

export type SettingsProps = {
  /** 統括の声。サーバが設定の voice を返さない古い版では省かれ、節を出さない。 */
  voice?: VoiceSettingsProps;
  /** 統括の節（入り切りと、起動のチップのアカウント・モデル・effort）。サーバが設定を返さない古い版では省かれ、節を目次に出さない。account は設定の値で、一覧に無ければ null に揃える。 */
  orchestrator?: OrchestratorSettingsProps;
  workspaceRoot: string; claudeDir: string; device: { id: string; name: string } | null; version: string; index: IndexProgressDto; indexLabel: string; sessionCount: number; projectCount: number;
  tmuxPath: string | null; terminalApp: TerminalApp;
  /** エディタの欄（一般の節）。 */
  editor: EditorSettingsProps;
  /** パスの開き先（拡張子ごと）。サーバが設定の openWith を返さない古い版では空。 */
  openWith?: OpenWithTable;
  /**
   * 外部ターミナルの選択肢と説明。画面を開いている OS のものだけを出す（macOS は Terminal.app と iTerm2、Windows は Windows Terminal と既定のターミナル）。
   * terminalDescAlways は説明を行に常に出すか（macOS の iTerm2 の許可）で、偽なら見出しの横の ⓘ に折りたたむ。
   */
  terminalOptions: { value: TerminalApp; label: string }[]; terminalDesc: string; terminalDescAlways: boolean;
  /** ターミナルで打つコマンド。どれも同じ hangar の呼び方にそろえる。 */
  /** join は入れた版の CLI でも打てる。setupCloud は wrangler が要るので、リポジトリを clone した場所での呼び方である。 */
  commands: { mcp: string; statusline: string; join: string; setupCloud: string };
  /** 要約エンジン（使わない、Claude）。古いサーバの設定は「使わない」に揃えてある。 */
  summaryEngine: SummaryEngine;
  /** 要約に使う Claude のモデル。 */
  summaryClaudeModel: string;
  summaryHourlyCap: number;
  /** context の量の色の境目（K 単位）。使用量の節で黄と赤の境目を決める。 */
  contextBounds: { warnK: number; alertK: number };
  /** 連携の「hangar が起動する Claude Code に足すもの」。 */
  injection: InjectionSettingsProps;
  summarizerTest: SummarizerTestDto | null;
  statusline: StatuslineStatusDto | null; usageAggregate: UsageAggregateDto | null;
  /** RAM の節。まだ取れていなければ null。 */
  ram: RamSectionProps | null;
  cloud: CloudSettingsProps;
  /** クラウド同期の節の中の、Claude Code の設定の同期（作り直した実装）。 */
  configSync: ConfigSyncSectionProps;
  shell: ShellSettingsProps;
  /** 同梱サーバを起動する Node の場所。未指定は空文字で表す。 */
  nodePath: string;
  /** run を起動する claude の場所。未指定は null で表す。 */
  claudePath: string | null;
  /** codex と opencode の場所（ベータ）。未指定は null で表す（空欄なら PATH から探す）。 */
  codexPath: string | null; opencodePath: string | null;
  /** インデックスの読み取り元（~/.claude と、Codex が有効なら ~/.codex）を並べた 1 行。 */
  indexSource: string;
  /** Claude Code の会話の保持期間。まだ到着していなければ null。 */
  retention: RetentionSettingsProps | null;
  /**
   * 入力待ちの通知。
   * 出せる環境か（available）と、受け取るか（on）。
   */
  /** ask は OS にまだ尋ねていないこと（「まだ許可していません」と［許可する］を添える）。 */
  notify: { available: boolean; on: boolean; blocked: boolean; ask?: boolean };
  /** 知らせ方の欄（読むだけ。変えるのはエージェント）。 */
  notifyRules: NotifyRulesProps;
  /** ほかの PC で動いている会話をサイドバーに出すか。無ければ入りとして読む。 */
  sidebarOtherPcs?: boolean;
  /** AI の英語の返答と思考を日本語で見せるか（plamo-translate）。無ければ切として読む。 */
  translateEnglish?: boolean;
  /** Windows の翻訳の導入の状態。ほかの OS と古いサーバでは無い。 */
  translateSetup?: TranslateSetupDto;
  /** ツールの節の先頭の psmux（tmux）の状態の行（段 6 の B3）。準備の確かめが到着する前は null。 */
  mux?: MuxStatus | null;
  /**
   * 新しいフォルダの作成場所の「選ぶ…」（Finder）。desktop はデスクトップアプリの中か（ブラウザでは出さない）、picked は Rust 側が返した最後の選択である。
   * 省けば出さない。
   */
  workspacePick?: { desktop: boolean; picked: { path: string; n: number } | null };
  /** 欄の下の 1 行の検証（B1）。準備の確かめが到着する前は null。作成場所は空のとき null（行を出さない）。 */
  verify: { workspace: VerifyLine | null; tmux: VerifyLine | null; claude: VerifyLine | null; node: VerifyLine | null; git: VerifyLine | null };
  /** hangar の MCP サーバが user スコープに載っているか。到着する前は null。 */
  mcpRegistered: boolean | null;
  /** 連携の 3 枚のカードの書き込み（ボタン、書き込む先、ターミナルで行うときのコマンド）。 */
  integrations: IntegrationsProps;
  /** 欄ごとの保存の知らせ（C1）。欄の名前で引く。 */
  save: Record<string, SaveMark>;
  /**
   * 群ごとの直すものの数。目次に印を付ける。無くても動くものは数えない。
   * Claude Code との互換のずれは、利用者が直せるものではないので数えない（目次の点も灯さない）。
   */
  todo: { must: number; link: number };
  /** Claude Code との互換の節（C2）。準備の確かめが到着する前と、compat の無い古いサーバの答えでは null。 */
  compat: CompatProps | null;
  /** 連携の「Codex」の面（ベータ）。opencode の面の下に置く。 */
  codex: CodexSettingsProps;
  /** 連携の「opencode」の面（ベータ）。互換の節のすぐ下に置く。 */
  opencode: OpencodeSettingsProps;
  /** 連携の opencode の面の下の「プロバイダー」（ベータ）。opencode を有効にしたときだけ出す。 */
  opencodeProviders?: OpencodeProvidersProps;
  accounts: AccountSettingsProps;
  /** Codex のアカウントの一覧（Codex の節に置く）。Codex が切、または到着していなければ空。 */
  codexAccounts: AccountSettingsProps;
  /** 右に出している節。URL の `at` で決まる（無ければ「一般」、`sync` はクラウド同期、`accounts` はセッション）。 */
  section: SettingsSection;
  /** 左の目次。節ごとに、名前と今の状態の 1 行を持つ。 */
  toc: SettingsTocRow[];
  /** 一般の先頭の言語の行。visible が false の間は描かない。 */
  language: { value: Language };
  /**
   * 開いたとき、節の中の位置へ移る印。
   * accounts はヘッダーのアカウントの設定から、unsent はベルの行から、欄の名前はホームの準備のバナーの「設定を開く」から来たときだけ入る。
   */
  focus: 'accounts' | 'unsent' | SettingsField | null;
  /** アプリの更新の節（presenters/update.ts）。 */
  update: UpdateSectionProps;
  /** 一般の「hangar が自分で行うこと」の 2 つのスイッチ。設定の値が無ければ入り（サーバの読み方と同じ）。 */
  /** autoDoneIdleDays は長く動いていない会話を Done にする日数（0 はしない）。 */
  self: { autoDone: boolean; autoDoneIdleDays: AutoDoneIdleDays; autoPark: boolean };
  /** 質問の「あとで決める」の入切と、待つ時間（分。0 は時間切れなし）。設定の値が無ければ入りの 10 分。 */
  deferAsk: DeferAskSetting;
  /**
   * 連携の末尾の「Claude Code に環境を見てもらう」のカード。prompt は貼る一言で、画面の言語で作る（setupGuidePrompt）。version は右上の版のバッジ。
   * コピーが取れていなければ null で、カードを出さない。
   */
  setupGuide: { prompt: string; version: string; /** すゝめをセッションのダイアログで開けるか（tmux と claude がある）。偽なら一言を見せてコピーさせる。 */ launch: boolean } | null;
};

/**
 * 連携の 3 枚のカードの書き込み。入っていれば解除の操作、入っていなければ入れる操作を出す。
 * 解除のコマンドは、入れるコマンドの末尾の install を uninstall に替えたもの（同じ hangar の呼び方）。
 */
function presentIntegrations(t: Translate, state: State, store: Store, install: { mcp: string; statusline: string; shell: string }): IntegrationsProps {
  const r = store.readiness;
  const running = state.setupRunning;
  const off = (c: string) => c.replace(/ install$/, ' uninstall');
  const act = (target: SetupTarget, label: string, primary: boolean, disabled = false): IntegrationAction => ({
    target, primary, running: running === target,
    label: running === target ? t('settings.integrations.waiting') : label,
    // 返事を待っているあいだは、ほかのカードも押せなくする（Rust 側は承認のダイアログを 1 つしか出さない）。
    disabled: disabled || running !== null,
  });
  const mcpOn = r?.mcp.registered ?? null;
  const sl = store.statusline;
  const sh = store.shellHook;
  return {
    desktop: store.desktop,
    mcp: {
      file: r?.mcp.file ?? null,
      action: mcpOn === null ? null : mcpOn ? act('mcp-uninstall', t('settings.integrations.mcp.unregister'), false) : act('mcp-install', t('settings.integrations.mcp.register'), true),
      command: mcpOn ? off(install.mcp) : install.mcp,
    },
    statusline: {
      file: sl?.scriptPath ?? null,
      // スクリプトが無いときは、入れる先が無いので押せない（/statusline で作ってから）。
      action: sl === null ? null : sl.installed ? act('statusline-uninstall', t('settings.integrations.statusline.remove'), false) : act('statusline-install', t('settings.integrations.statusline.setup'), true, sl.scriptPath === null),
      command: sl?.installed ? off(install.statusline) : install.statusline,
    },
    shell: {
      file: sh?.zshrc ?? null,
      action: sh?.state === 'on' ? act('shell-uninstall', t('settings.integrations.shell.uninstall'), false) : sh?.state === 'off' ? act('shell-install', t('settings.integrations.shell.install'), true) : null,
      command: sh?.state === 'on' ? off(install.shell) : install.shell,
    },
  };
}

/** 選択肢は決まった 4 つに、今の値がそこに無ければそれを足して、短い順に並べる。 */
function retentionSettings(store: Store): RetentionSettingsProps | null {
  const r = store.retention;
  if (!r) return null;
  const values = [...new Set<number>([...RETENTION_CHOICES, r.days])].sort((a, b) => a - b);
  const projected = r.usage ? r.usage.dailyBytes * r.days : null;
  const t = translatorOf(store);
  return {
    days: r.days,
    options: values.map((d) => ({ value: String(d), label: daysLabel(t, d) })),
    writable: r.writable,
    reason: r.unwritableReason,
    valueLabel: daysLabel(t, r.days),
    bar: usageBar(r.usage, projected, r.days, t),
    // 設定の同期が入っていれば、cleanupPeriodDays も他の PC へ運ぶ。
    syncNote: store.configSync?.enabled === true,
  };
}

/** 「エージェント」の群の節と、その絵の組。 */
/**
 * 統括の節のチップ。アカウントが 2 件未満ならチップを出さない（空の一覧にする）。アカウントの組は統括のアプリのもの（Claude Code と Codex は別）。
 * 設定のアカウントが一覧に無い（消えた）ときは、account を null にして、チップを既定の表示（選べる最初のアカウント）に揃える。
 * Codex のモデルは、一覧が到着して消えていたら既定（空）に戻して見せる。
 */
function presentOrchestrator(t: Translate, o: OrchestratorSetting, store: Store, now: number, on: { codex: boolean; opencode: boolean }): OrchestratorSettingsProps {
  const codex = o.agent === 'codex';
  const opencode = o.agent === 'opencode';
  // opencode にはアカウントが無い。
  const list = opencode ? [] : codex ? presentCodexAccounts(store, now) : presentAccounts(store, now);
  const accounts = list.length >= 2 ? accountOptions(t, { list, currentId: list.find((a) => a.current)?.id ?? '' }) : [];
  const data = store.codexOptions?.data ?? null;
  const model = codexModelChoice(o.model, data);
  // 統括は場所を決めない一覧（dir が null）で選ぶ。プロジェクトの一覧（新しいセッションのダイアログが読んだもの）は使わない。
  const ocState = store.opencodeOptions?.dir === null ? store.opencodeOptions : null;
  const oc = ocState?.data ?? null;
  return {
    on: o.enabled, agent: o.agent,
    agents: ['claude-code', ...(on.codex || codex ? (['codex'] as const) : []), ...(on.opencode || opencode ? (['opencode'] as const) : [])],
    agentNote: codexAgentNote(t, data), opencodeNote: opencodeAgentNote(t, oc),
    account: accounts.some((a) => a.value === o.account) ? o.account : null, model: o.model, effort: o.effort, accounts,
    codex: codex ? { model, models: data?.models ?? [], effort: codexEffortChoice(o.effort, data, model), efforts: codexEffortsOf(data, model) } : null,
    opencode: opencode ? { model: o.model, models: oc?.models ?? [], providers: oc?.providers ?? [], defaultModel: oc?.defaultModel ?? null, pricesAt: oc?.pricesAt ?? null, fetchedAt: oc?.fetchedAt ?? 0, reloading: ocState?.status === 'loading' } : null,
  };
}

const AGENT_OF: Partial<Record<SettingsSection, 'claude-code' | 'codex' | 'opencode'>> = { agentClaude: 'claude-code', agentCodex: 'codex', agentOpencode: 'opencode' };

function agentState(t: Translate, enabled: boolean, badge: { text: string; tone: 'ok' | 'info' | 'warn' } | null): { state: string; tone: 'default' | 'warn' } {
  if (!enabled) return { state: t('settings.toc.agentOff'), tone: 'default' };
  if (!badge) return { state: t('settings.toc.checking'), tone: 'default' };
  return { state: badge.text, tone: badge.tone === 'warn' ? 'warn' : 'default' };
}

/** 目次の各行の状態。連携とツールは、準備の確かめが到着するまで分からないので「確認中」と言う。 */
function presentToc(a: {
  t: Translate; language: Language; todo: { must: number; link: number }; cloud: CloudSettingsProps; cloudWord: string; cloudTone: string;
  sync: Store['sync']; notify: Store['notify']; readiness: boolean; summaryEngine: SummaryEngine; summarizerTest: SummarizerTestDto | null; sessionCount: number; retentionDays: number | null; now: number;
  update: UpdateSectionProps; desktop: boolean; usageAggregate: UsageAggregateDto | null; version: string;
  ramState: { state: string; tone: 'default' | 'warn' };
  codex: CodexSettingsProps; opencode: OpencodeSettingsProps;
  /** 統括の設定。古いサーバは返さないので null で、目次に節を出さない。 */
  orchestrator: { on: boolean } | null;
}): SettingsTocRow[] {
  const { t } = a;
  type St = { state: string; tone: 'default' | 'warn' };
  const fix = (n: number, ok: string): St => (n > 0 ? { state: t('settings.fix.count', { n }), tone: 'warn' } : { state: ok, tone: 'default' });
  const checking: St = { state: t('settings.toc.checking'), tone: 'default' };
  const state: Record<SettingsSection, St> = {
    general: { state: !a.notify.available ? t('settings.toc.notifyUnavailable') : a.notify.on ? t('settings.toc.notifyOn') : t('settings.toc.notifyOff'), tone: 'default' },
    phone: a.cloud.configured ? (a.cloud.member?.phones.length ? { state: t('settings.toc.phoneCount', { n: a.cloud.member.phones.length }), tone: 'default' } : { state: t('settings.toc.phoneNone'), tone: 'default' }) : { state: t('settings.toc.phoneNeedsCloud'), tone: 'default' },
    cloud: {
      state: a.cloud.state === 'idle' && a.sync?.lastPullAt != null ? t('settings.toc.cloudReceived', { state: a.cloudWord, time: relativeTime(t, a.sync.lastPullAt, a.now) }) : a.cloudWord,
      tone: a.cloudTone === 'warn' || a.cloudTone === 'stop' ? 'warn' : 'default',
    },
    agentClaude: a.readiness ? fix(a.todo.link, t('settings.toc.noIssues')) : checking,
    // Codex と opencode は、切のままなら淡く「オフ」と言う。入れたあとは、版のバッジ（検証済み、未検証、見つかりません）をそのまま状態にする。
    agentCodex: agentState(t, a.codex.enabled, a.codex.badge),
    agentOpencode: agentState(t, a.opencode.enabled, a.opencode.badge),
    // 使わないときは淡く「オフ」とだけ言う（試作 3 節の 2b の案 A）。
    summary: a.summaryEngine === 'off' ? { state: t('settings.toc.summaryOff'), tone: 'default' }
      : a.summarizerTest?.ok === false ? { state: t('settings.toc.summaryTestFailed'), tone: 'warn' }
        : { state: t('settings.toc.summaryClaude'), tone: 'default' },
    environment: a.readiness ? fix(a.todo.must, t('settings.toc.allFound')) : checking,
    // 保持期間の日数は、注意の一覧から外してここに残す（2026-10-13 の決定、9a）。保持の欄と同じ節に置く。
    orchestrator: a.orchestrator?.on ? { state: t('settings.toc.orchestratorOn'), tone: 'default' } : { state: t('settings.toc.agentOff'), tone: 'default' },
    sessions: { state: a.retentionDays === null ? t('settings.toc.sessions', { n: a.sessionCount.toLocaleString('en-US') }) : t('settings.toc.sessionsRetention', { n: a.sessionCount.toLocaleString('en-US'), days: daysLabel(t, a.retentionDays) }), tone: 'default' },
    // セッションの数は、プロジェクト別の件数を足す（日ごとの件数は日をまたぐ会話を重ねて数える）。
    usage: a.usageAggregate === null ? checking : { state: t('settings.toc.usage', { n: a.usageAggregate.projects.reduce((n, p) => n + p.sessions, 0).toLocaleString('en-US') }), tone: 'default' },
    ram: a.ramState,
    // デスクトップアプリの中では更新の状態、ブラウザではバージョンだけを言う。失敗と再起動待ちは注意の色にする（見出しのバッジの stop と warn）。
    about: a.desktop
      ? { state: a.update.tocState, tone: a.update.badge?.tone === 'stop' || a.update.badge?.tone === 'warn' ? 'warn' : 'default' }
      : { state: t('settings.toc.version', { version: a.version }), tone: 'default' },
  };
  // 「Hangar について」はブラウザでも出す。更新の段はデスクトップアプリの中だけで、ブラウザではバージョンとこの PC を出す。
  return SETTINGS_SECTIONS.filter((id) => id !== 'orchestrator' || a.orchestrator !== null).map((id) => {
    const title = t(`settings.section.${id}`);
    // クラウド同期は上級者向けのベータ。バッジは状態の段を潰さないよう、名前の横に添える（試作の 5 節の案 A）。
    const agent = AGENT_OF[id];
    const beta = id === 'cloud' || id === 'agentCodex' || id === 'agentOpencode';
    const name = beta ? `${title} ${t('settings.toc.beta')}` : title;
    return { id, title, ...state[id], label: t('settings.toc.row', { name, state: state[id].state }), ...(beta ? { beta } : {}), ...(agent ? { agent, group: 'agents' as const } : {}) };
  });
}

/** 外部ターミナルの選択肢の名前。製品の名前はそのまま出し、Windows の既定のターミナルだけ辞書で引く。 */
function terminalLabel(t: Translate, app: TerminalApp): string {
  switch (app) {
    case 'terminal': return 'Terminal.app';
    case 'iterm': return 'iTerm2';
    case 'windowsTerminal': return 'Windows Terminal';
    case 'windowsDefault': return t('settings.general.terminal.windowsDefault');
  }
}

// now は相対時刻のためだけに使う。フェーズ 3 までの呼び出しは 2 引数なので既定値を置く。
// platform は画面を開いている OS で、外部ターミナルの選択肢を決める。試験では差し込む。
export function presentSettings(state: State, store: Store, now: number = Date.now(), platform: string = clientPlatform()): SettingsProps {
  const s = store.settings;
  const sync = store.sync;
  const t = translatorOf(store);
  // 同期の状態が到着していない端末と、off が到着している端末は同じ「設定していない」扱いにする。
  const stateLabel = sync?.state === 'paused' && sync.oncePass ? t('header.sync.once')
    : sync?.state === 'paused' && sync.limitedUntil !== null ? limitedWord(t, storeLanguage(store), sync.limitedUntil)
    // 一時停止中に版で止まったときは、状態は error でも一時停止していることを頭に添える。
    : sync?.state === 'error' && sync.paused ? t('header.sync.pausedErrorShort')
    : syncStateWord(t, sync?.state ?? 'off');
  const limited = sync?.state === 'paused' && sync.limitedUntil !== null;
  // 目次の行と節の見出しのバッジは、同じ短い語を使う（無料枠で停止は、戻る時刻を節の中に出す）。
  // 古い形式の cloud.json で止まっている PC は、未参加と同じ「同期オフ」にせず、再構築が要ることをバッジと目次でも言う。
  const legacy = sync?.state === 'off' && sync.legacyConfig === true;
  const cloudWord = legacy ? t('settings.toc.cloudLegacy') : limited ? t('settings.toc.cloudLimited') : sync?.state === 'error' && sync.paused ? t('header.sync.pausedErrorShort') : syncStateWord(t, sync?.state ?? 'off');
  const cloudTone: 'ok' | 'off' | 'warn' | 'stop' = legacy ? 'warn' : limited ? 'stop' : sync?.state === 'error' ? 'warn' : sync === null || sync.state === 'off' ? 'off' : sync.state === 'paused' ? 'off' : 'ok';
  const cloud: CloudSettingsProps = {
    configured: sync !== null && sync.state !== 'off',
    url: sync?.url ?? null,
    state: sync?.state ?? 'off',
    // 語はヘッダーの同期の一行と同じ表（syncLabel.ts）から引く。
    stateLabel,
    badge: { text: cloudWord, tone: cloudTone },
    // 上限で退いているのは利用者が止めたのではないので、一時停止とは言わない。そのあいだは切り替えを出さない（limited）。
    // 版で止まると state は error になるので、一時停止しているかは印でも見る。
    paused: (sync?.state === 'paused' && sync.limitedUntil === null) || sync?.paused === true,
    limited: sync?.state === 'paused' && sync.limitedUntil !== null,
    once: sync?.state === 'paused' && sync.oncePass,
    lastPullAt: relativeTime(t, sync?.lastPullAt ?? null, now),
    pending: sync?.pending ?? 0,
    sweepPending: sync?.sweepPending ?? null,
    skipped: sync?.skipped ?? [],
    devices: store.devices.map((d) => ({ id: d.id, name: d.name, platform: d.platform, lastSeen: relativeTime(t, d.lastSeenAt, now), self: d.self })),
    usage: presentCloudUsage(t, store.cloudUsage, sync, now),
    member: presentCloudMember(store, now),
    // 状態のコマンドは、参加のコマンドと同じ hangar の呼び方（同梱の hangar の絶対パスなど）を使う。
    legacy: legacy ? { statusCommand: cloudJoinCommand(store).replace(/ cloud join <URL>$/, ' cloud status'), docUrl: CLOUD_REBUILD_DOC_URL } : null,
    peerChatAccept: peerChatAcceptOf(store.settings ?? {}),
    phoneChatAccept: phoneChatAcceptOf(store.settings ?? {}),
    peerLaunchAccept: peerLaunchAcceptOf(store.settings ?? {}),
    phoneLaunchAccept: phoneLaunchAcceptOf(store.settings ?? {}),
    eventTrigger: eventTriggerOf(store.settings ?? {}),
  };
  const at = state.screen.name === 'settings' ? state.screen.at : undefined;
  const h = store.shellHook;
  const command = h?.command ?? 'hangar shell install';
  const shell: ShellSettingsProps = {
    state: h?.state ?? null, zshrc: h?.zshrc ?? '', line: h?.line ?? '', command, uninstallCommand: command.replace(/ install$/, ' uninstall'),
    // osSupported を返さない古いサーバは、今までどおり出す。
    available: h?.osSupported !== false,
    // 自端末の行は 10 分おきにしか書き直されないので、Settings を開いたときに測った値で上書きする。
    devices: store.devices.map((d) => { const state = d.self && h ? h.state : d.shell; return { id: d.id, name: d.name, self: d.self, state, label: shellLabel(t, state) }; }),
  };
  const r = store.readiness;
  // 鍵を知らない古いサーバの設定は「使わない」として読む。
  const summaryEngine: SummaryEngine = s?.summaryEngine ?? 'off';
  const verify = {
    workspace: r ? workspaceLine(t, r.workspace) : null,
    tmux: r ? toolLine(t, 'tmux', r.tools.tmux) : null,
    claude: r ? toolLine(t, 'claude', r.tools.claude) : null,
    node: r ? toolLine(t, 'node', r.tools.node) : null,
    // git は設定の欄が無いので、ツールの節に読むだけの行で出す。古いサーバは返さない。
    git: r?.tools.git ? toolLine(t, 'git', r.tools.git) : null,
  };
  // compat の無い古いサーバの答えでは、互換の節を「確かめています」のままにする。
  const compatSummary = r ? readinessCompat(r) : undefined;
  const hard = (l: VerifyLine | null) => (l && !l.ok && !l.soft ? 1 : 0);
  const update = presentUpdateSection(store, now);
  const todo = {
    must: hard(verify.workspace) + hard(verify.tmux) + hard(verify.node),
    link: r ? (r.mcp.registered ? 0 : 1) + (r.statusline.installed ? 0 : 1) + hard(verify.claude) : 0,
  };
  const accountList = presentAccounts(store, now);
  const codex = presentCodex(t, s ?? {}, store.codexStatus, platform, store.shellHook?.state ?? null, store.sharePreview.codex, store.home);
  const opencode = presentOpencode(t, s ?? {}, store.opencodeStatus, platform, store.shellHook?.state ?? null, store.sharePreview.opencode, store.home);
  const integrations = presentIntegrations(t, state, store, { mcp: r?.commands.mcp ?? 'hangar mcp install', statusline: r?.commands.statusline ?? 'hangar statusline install', shell: command });
  return {
    ...(s?.orchestrator !== undefined ? { orchestrator: presentOrchestrator(t, orchestratorOf(s.orchestrator), store, now, { codex: codexEnabledOf(s), opencode: opencodeEnabledOf(s) }) } : {}),
    ...(s?.voice !== undefined ? { voice: { voice: s.voice, available: store.voice?.available === true, speakingId: store.voice?.speakingId ?? null, catalog: store.voiceCatalog } } : {}),
    cloud,
    integrations,
    configSync: presentConfigSection(store, now, at === 'unsent'),
    shell,
    verify, todo,
    mux: presentMux(r, state.muxCheck),
    compat: compatSummary ? presentCompat(t, compatSummary, store.compat, store.version) : null,
    opencode,
    opencodeProviders: presentOpencodeProviders(state, store),
    codex,
    mcpRegistered: r ? r.mcp.registered : null,
    save: state.settingsSave,
    // 準備の確かめが到着する前も、同じ hangar の呼び方で見せる。
    commands: { mcp: r?.commands.mcp ?? 'hangar mcp install', statusline: r?.commands.statusline ?? 'hangar statusline install', join: cloudJoinCommand(store), setupCloud: SETUP_CLOUD_COMMAND },
    workspacePick: { desktop: store.desktop, picked: store.pickedFolder },
    workspaceRoot: s?.workspaceRoot ?? '', claudeDir: s?.claudeDir ?? '', device: store.device, version: store.version, index: store.index,
    // 進んでいる間はヘッダーと同じ文にし、終わっていれば数を出す。
    indexLabel: indexProgressLabel(t, store.index) ?? t('settings.info.index.counts', { sessions: Object.keys(store.sessions).length, projects: Object.keys(store.projects).length }),
    sessionCount: Object.keys(store.sessions).length, projectCount: Object.keys(store.projects).length,
    // 別の OS で保存した値（macOS の iTerm2 を Windows で読んだときなど）は、この OS の既定として見せる。
    tmuxPath: s?.tmuxPath ?? null, terminalApp: terminalAppFor(s?.terminalApp, platform), editor: presentEditor(t, store), openWith: s?.openWith ?? {},
    terminalOptions: terminalAppsFor(platform).map((value) => ({ value, label: terminalLabel(t, value) })),
    terminalDesc: t(platform === 'win32' ? 'settings.general.terminal.descWindows' : 'settings.general.terminal.desc'), terminalDescAlways: platform !== 'win32',
    summaryEngine, summaryClaudeModel: s?.summaryClaudeModel ?? DEFAULT_SUMMARY_CLAUDE_MODEL,
    injection: { askStatusAtEnd: s?.askStatusAtEnd !== false, liveHints: s?.liveHints !== false, notifyUser: s?.notifyUser !== false, remoteControl: s?.remoteControl !== false, limitAutoResume: s?.limitAutoResume !== false, defaultModel: s?.defaultModel ?? null, full: presentInjection(t, { askStatusAtEnd: s?.askStatusAtEnd !== false, liveHints: s?.liveHints !== false, notifyUser: s?.notifyUser !== false }) },
    summaryHourlyCap: s?.summaryHourlyCap ?? 20,
    ram: presentRam(store.ram, s?.ramLimitGb ?? null, t, now),
    contextBounds: { warnK: contextWarnTokensOf(s ?? {}) / 1000, alertK: contextAlertTokensOf(s ?? {}) / 1000 },
    summarizerTest: store.summarizerTest,
    statusline: store.statusline, usageAggregate: store.usageAggregate && { ...store.usageAggregate, projects: store.usageAggregate.projects.map((u) => { const p = u.projectId ? store.projects[u.projectId] : undefined; return p ? { ...u, name: projectDisplayName(p, t) } : u; }) },
    nodePath: s?.nodePath ?? '',
    claudePath: s?.claudePath ?? null,
    codexPath: s?.codexPath ?? null,
    opencodePath: s?.opencodePath ?? null,
    indexSource: [s?.claudeDir ?? '', ...(codexEnabledOf(s ?? {}) ? ['~/.codex'] : [])].join(storeLanguage(store) === 'ja' ? '、' : ', '),
    retention: retentionSettings(store),
    accounts: { list: accountList, colors: ACCOUNT_COLORS, peers: store.accounts?.peerLogins ?? [], peerResult: store.peerLogin },
    codexAccounts: { list: presentCodexAccounts(store, now), colors: ACCOUNT_COLORS },
    section: settingsSectionOf(at),
    toc: presentToc({ t, language: storeLanguage(store), todo, cloud, cloudWord, cloudTone, sync, notify: store.notify, readiness: r !== null, summaryEngine, summarizerTest: store.summarizerTest, sessionCount: Object.keys(store.sessions).length, retentionDays: store.retention?.days ?? null, now, update, desktop: store.desktop, codex, opencode, usageAggregate: store.usageAggregate, version: store.version, ramState: ramTocState(store.ram, s?.ramLimitGb ?? null, t), orchestrator: s?.orchestrator !== undefined ? { on: s.orchestrator.enabled } : null }),
    update,
    language: { value: storeLanguage(store) },
    focus: at === 'accounts' || at === 'unsent' || isSettingsField(at) ? at : null,
    notify: { available: store.notify.available, on: store.notify.on, blocked: store.notify.blocked, ...(store.notify.ask ? { ask: true } : {}) },
    notifyRules: presentNotifyRules(t, s ?? null, platform),
    sidebarOtherPcs: s?.sidebarOtherPcs !== false,
    translateEnglish: translateEnglishOf(s ?? {}),
    translateSetup: r?.translate?.setup,
    deferAsk: deferAskOf(s?.deferAsk),
    self: { autoDone: s?.autoDone !== false, autoDoneIdleDays: isAutoDoneIdleDays(s?.autoDoneIdleDays) ? s.autoDoneIdleDays : DEFAULT_AUTO_DONE_IDLE_DAYS, autoPark: s?.autoPark !== false },
    setupGuide: store.setupGuide ? { prompt: setupGuidePrompt(t, store.setupGuide), version: store.setupGuide.version, launch: canLaunchGuide(store) } : null,
  };
}
