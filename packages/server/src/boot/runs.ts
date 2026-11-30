import os from 'node:os';
import path from 'node:path';
import { AGENT_KINDS, isQuietStatus, orchestratorLineage, orchestratorOf, peerLaunchAcceptOf, activePersona, voiceOf, codexInjectionOf, notifyRulesOf, opencodeInjectionOf, PRIMARY_ACCOUNT_ID, type AgentKind, type CompatDto, type DeviceStatus, type OpencodeOptionsDto, type ReadinessDto, type ShellHookDto, type WorkspaceTrustDto } from '@agent-hangar/shared';
import { AccountAuth } from '../provider/claude-code/config/accountAuth.ts';
import { AccountStore } from '../config/accounts.ts';
import { claudeJsonFor, claudeJsonPath } from '../provider/claude-code/config/claudeJson.ts';
import { trustBeforeLaunch, trustedWorkspaceOf, trustWorkspaceFolders } from '../projects/folderTrust.ts';
import { DEVICE_TOUCH_MS, measureShellHook, touchDevice } from '../config/devicePresence.ts';
import { collectDeviceStatus, DEVICE_STATUS_MS, liveStatusSources, OPENCODE_STATUS_MAX_AGE_MS, opencodeStatusFeed, refreshDeviceStatus } from '../config/deviceStatus.ts';
import { VERSION } from './options.ts';
import type { Settings } from '../config/paths.ts';
import { createReadiness } from '../config/readiness.ts';
import { bundledHangarIn, createShellWrap } from '../config/shellWrap.ts';
import { createExternalApi } from '../external/api.ts';
import { folderCandidates } from '../projects/candidates.ts';
import { currentEditor, defaultEditorHost } from '../external/editors.ts';
import { announceAccountsOnRunStarted, buildAccountsDto, type AccountsDeps } from '../http/accounts.ts';
import type { ExternalApi } from '../http/deps.ts';
import { ClaudeDirWatch } from '../provider/claude-code/compat/claudeDir.ts';
import { remoteControlRefusal } from '../provider/claude-code/launch/remoteControl.ts';
import { claudeBinOf, LocalClaude } from '../provider/claude-code/compat/localClaude.ts';
import { RunAccounts } from '../runs/accounts.ts';
import { LaunchPreps } from '../runs/launchPrep.ts';
import { RunManager } from '../runs/manager.ts';
import { createLiveChangeHandler } from '../sessions/liveChange.ts';
import { OVERLAP_TICK_MS, OverlapWatch } from '../sessions/overlap.ts';
import { carryAside, hasMarkedIdle, ParkWatch, parkedSessionIds } from '../sessions/park.ts';
import { getSession, setParkingSwitch } from '../db/queries.ts';
import { paceNotices, StopNoticeWatch } from '../sessions/stopNotices.ts';
import { LimitAutoResume } from '../sessions/limitResume.ts';
import { sanitizeInput } from '../mcp/screenTools.ts';
import { inputEmptyFor } from '../peer/chat/inputBox.ts';
import { aliveRunForSession } from '../runs/queries.ts';
import { UnreadHold } from '../live/unreadHold.ts';
import { guardMutedUnread } from '../live/unread.ts';
import { SnoozeWake } from '../live/snoozeWake.ts';
import { isSessionSilenced, isSessionSnoozed, setSessionSnoozed } from '../sessions/states.ts';
import { NotifyFallback } from '../live/notifyFallback.ts';
import { lastReply } from '../mcp/waitTool.ts';
import { paneOpsFor, type PaneOps } from '../tmux/pane.ts';
import { HANGAR_SOCKET, hangarMux, type MuxServers } from '../tmux/servers.ts';
import { accountOfProviderSession } from '../usage/accountOf.ts';
import { AgentUsageTracker } from '../usage/agentUsage.ts';
import { UsageTracker } from '../usage/statusline.ts';
import { createCodexUsage, type CodexUsage } from '../provider/codex/usage.ts';
import { accountNamerOf } from '../schedule/store.ts';
import { codexAccounts } from '../provider/codex/account.ts';
import { CodexAccountAuth } from '../provider/codex/accountAuth.ts';
import { defaultCodexHome } from '../provider/codex/transcript/discover.ts';
import { onRowChange, touchRow } from '../db/notify.ts';
import { UsageShare } from '../usage/share.ts';
import { LoginShare } from '../config/loginShare.ts';
import type { DeliveryParts } from './delivery.ts';
import type { HomeParts } from './home.ts';
import { AGENT_ENTRY } from '../agent/entry.ts';
import { watchArrivedUnread } from '../live/unreadArrive.ts';
import { ViewingShare } from '../live/viewingShare.ts';

/** run の出入りや登録の変化の後（RunManager.stir）に、tmux の一覧を見て run の終了を検出する間隔。 */
const RUN_POLL_MS = 2000;
/**
 * 何も出入りしない間の、tmux の一覧を見る間隔（2026-10-14、0.6.1）。
 * claude の終わりは登録の変化で stir されるので、この周期が検出するのは見ていないシェルタブの exit と、tmux のサーバごと落ちたことだけである。
 */
const RUN_IDLE_POLL_MS = 10_000;
/** 休みの監視の間隔。 */
const PARK_POLL_MS = 2000;

/**
 * 設定の tmux のパスから、tmux の口を作る。パスが無ければ null で、起動は使えない。
 * 新しい画面は hangar の専用のサーバ（-L hangar）に作り、前の版が既定のサーバに作った画面は終わるまでそこで扱う（tmux/servers.ts）。
 */
export function tmuxOf(s: Pick<Settings, 'tmuxPath'>): MuxServers | null {
  return s.tmuxPath ? hangarMux(s.tmuxPath) : null;
}
/** RunManager が画面に触る口。裏は macOS と Linux では tmux、Windows では psmux である。 */
/** 使用制限のリセットの後の自動の続きを見る間隔。リセットの時刻を過ぎたことは数秒の遅れで足りる。 */
const LIMIT_RESUME_TICK_MS = 5_000;

export function panesOf(t: MuxServers | null): PaneOps | null {
  return t ? paneOpsFor(t) : null;
}

export type RunsParts = {
  runs: RunManager;
  usage: UsageTracker;
  /** Claude 以外のエージェント（Codex）の枠。設定で切の間は何も持たない。AccountsDto.agents に載る。 */
  agentUsage: AgentUsageTracker;
  /** Codex の使用量の読み手。hangar が起動した会話の app-server の接続を track し、外の会話の rollout の枠を noteRolloutRateLimits で受ける（配線は B3a と B5 が入ってから）。 */
  codexUsage: CodexUsage;
  /** アカウントの HTTP と、起動後の認証の読み直しが、同じ組み立てを使う。 */
  accounts: AccountsDeps;
  /** 作業フォルダのフォルダの信頼を、登録したアカウントの全部の .claude.json に書く（POST /api/workspace/trust）。 */
  trustWorkspace(root: string, dryRun: boolean): WorkspaceTrustDto;
  /** いまの claude の場所。 */
  claudeBin(): string | null;
  /** この PC の claude を裏で読む係。claude のパスが変わったら、呼び手が読み直させる。 */
  localClaude: LocalClaude;
  /** 包みの本体を書き直す。tmux のパスが変わったときに呼ぶ。 */
  writeShellScript(): void;
  /** いまの tmux の口。run の起動と監視、外のターミナル、端末の中継が同じものを使う。 */
  mux(): MuxServers | null;
  /** 設定の tmux のパスが変わったときに、口を作り直して RunManager に渡す。作り直した口を返す（端末の中継にも渡す）。 */
  applyTmux(s: Pick<Settings, 'tmuxPath'>): MuxServers | null;
  /** 包み方のこの PC の状態を測る。前に刻んだ値と違えば devices を刻み直す。 */
  shellHook(): ShellHookDto;
  external: ExternalApi;
  readiness(): Promise<ReadinessDto>;
  compat(): Promise<CompatDto>;
  /**
   * 許可待ちの通知を統括が保留しているかを答える口を差し込む（orchestrator/feed.ts の held、15 秒の猶予）。
   * 統括の出来事の監視は後で組むので、組んだところで差し込む。差し込むまでは保持しない。
   */
  setNoticeHold(held: (sessionId: string) => boolean): void;
  /** 実行中の一覧の最初の読み取りを覚える。最初の読み取りは onChange を通らない。通知の監視も、このときの入力待ちと使用制限を知らせ終えたものとして覚える。 */
  primeLive(): void;
  /** 前回の終了時に生きていた run の回復と、run の終了の監視、休みの監視を始める。 */
  start(): void;
  /**
   * 自端末の生存を devices に刻み、周期で刻み続ける。
   * opencodeOptions を渡すと、opencode の一覧も様子に載せる（#698。別の PC の作成画面が、起動先の一覧からモデルを出すため）。
   */
  startPresence(o?: { opencodeOptions?: { last(dir: null): OpencodeOptionsDto | null; get(dir: null): Promise<OpencodeOptionsDto> } }): void;
  /** 同じファイルの編集の監視。「このファイルでは表示しない」の後に、すぐ読み直させる。 */
  overlaps: OverlapWatch;
  /** 休みの監視、デスクトップ通知の監視、同じファイルの編集の監視の周期を止める。 */
  stopParkTimer(): void;
  /**
   * 使用制限のリセットの後の自動の続き（sessions/limitResume.ts）。
   * 統括へは出来事の経路で送るので、統括の送り込みを組んだところで bindOrchestrator を結ぶ。束の一覧と閉じる口は画面の経路が使う。
   */
  limitResume: Pick<LimitAutoResume, 'bindOrchestrator' | 'batches' | 'dismiss'>;
  /** 自分の様子を今すぐ調べ直し、変わっていれば devices に書く。統括の設定が変わったとき（系譜を載せ直す）に呼ぶ。startPresence の前は何もしない。 */
  refreshStatus(): void;
  /** 生存の刻みの周期を止める。 */
  stopPresence(): void;
};

/**
 * セッションを起動して監視する持ち場を組む。
 * 組むのは、tmux の口、この PC の claude の読み取り、包みの本体、アカウント、RunManager、休みの監視、使用量、外のターミナルとエディタである。
 * 実際のポート番号を包みの本体と run の起動が使うので、待ち受けの後に呼ぶ。
 * serverDir は、サーバの入口のファイルがある場所である。同梱の hangar をその隣から探す。
 * launcher は Windows の Rust 側の実行ファイルで、外のターミナルとエディタとブラウザを Hangar のジョブの外で起動するのに使う。
 */
export function bootRuns(
  home: Pick<HomeParts, 'home' | 'token' | 'db' | 'device' | 'claudeDir' | 'settings' | 'language' | 'life'>,
  delivery: Pick<DeliveryParts, 'hub' | 'live' | 'agents' | 'claude' | 'bindCodexUsage' | 'compatLog' | 'claudeVersion' | 'osNotices'> & Partial<Pick<DeliveryParts, 'publisher' | 'folderTrust'>>,
  listening: { host: string; port: number },
  o: { serverDir: string; launcher?: string },
): RunsParts {
  const { db, claudeDir, settings, life, device } = home;
  const { hub, live, compatLog } = delivery;
  const claudeBin = (): string | null => claudeBinOf(settings.current);
  const localClaude: LocalClaude = new LocalClaude({
    bin: claudeBin, closed: () => life.closed, version: delivery.claudeVersion, log: compatLog,
    // 呼ばれるのは版の読み取りを待った後なので、下で作る claudeDirWatch はもうできている。
    renote: () => { delivery.claude.live.renoteDrifts(); claudeDirWatch.reset(); claudeDirWatch.check(); },
    onSubcommands: () => shell.write(),
    beforeList: () => claudeDirWatch.check(),
  });
  const bundledHangar = bundledHangarIn(o.serverDir);
  const shell = createShellWrap({ home: home.home, host: listening.host, port: listening.port, tmuxPath: () => settings.current.tmuxPath, subcommands: () => localClaude.subcommands, bundledHangar,
    // opencode の包みは組み込みの一覧で書く（opencode --help はまだ読まない）。知らないサブコマンドはディレクトリでない位置引数として素通しになる。
    opencode: () => (AGENT_ENTRY.opencode.enabled(settings.current) && AGENT_ENTRY.opencode.intercept(settings.current) ? {} : null),
    // codex の包みも組み込みの一覧で書く。知らないサブコマンドは 2 つ目のプロンプトか、hangar が断って素通しになる。
    codex: () => (AGENT_ENTRY.codex.enabled(settings.current) && AGENT_ENTRY.codex.intercept(settings.current) ? {} : null) });
  // 起動のたびと claude のパスを変えたときに、claude --help と --version を裏で読み直す。
  shell.write();
  void localClaude.refreshSubcommands();
  void localClaude.refreshVersion();
  // Claude Code のアカウント。ディレクトリごとのログインを切り替えるだけで、認証の中身は持たない。
  const accountStore = new AccountStore({ home: home.home, primaryDir: claudeDir });
  // Codex のアカウント（CODEX_HOME ごと）。Claude とは別のファイルに持つ。設定の codexEnabled の入り切りは実行中に変わるので、store は常に作り、出すかどうかは都度 codexOn で決める。
  const codexPrimaryDir = defaultCodexHome();
  const codexAccountStore = new AccountStore({ home: home.home, primaryDir: codexPrimaryDir, file: 'codex-accounts.json', dirPrefix: '.codex-' });
  // 設定のログインは hangar の専用のペインで動かし、画面の URL を出してコードを受ける。ペインの口は tmux の設定で替わるので都度引く（mux は下で作る）。
  // 読み直した認証は、PC ごとのログインの状態として 2 台に共有する（表 account_logins）。書くのは状態が変わったときだけ。
  const loginShare = new LoginShare(db, device.id);
  const accountAuth = new AccountAuth({ claudeBin, compat: compatLog, panes: () => panesOf(mux), home: home.home,
    onAuth: (account, auth) => { loginShare.publish('claude', account.name, auth, accountAuth.loginOf(account.id)); } });
  // ログインの途中の状態（開始、URL、断られてやり直し、終わり、中止）が変わるたびに、全アカウントの行を合わせる。状態が同じ行は書かないので安い。起動直後に 1 回呼ぶと、前回の running の行が 0 に戻る。
  const publishLogins = (): void => { for (const a of accountStore.list()) loginShare.publish('claude', a.name, accountAuth.get(a.id), accountAuth.loginOf(a.id)); };
  // 認証は、画面がアカウントを読むとき（GET /api/accounts）にも読むが、組んだときにも裏で 1 回読んでおく。
  // 画面を開かずに起動した会話（スマホからの起動など）でも、--remote-control を付けてよいかを判定できるようにするためである。
  for (const a of accountStore.list()) accountAuth.ensureChecked(a);
  // 2 つ目以降のアカウントのディレクトリに、Claude Code が新しい項目を足していないかを見る。起動のときと、準備の確かめ（GET /api/readiness）か GET /api/compat を読むたびに見る。
  const claudeDirWatch = new ClaudeDirWatch({ dirs: () => accountStore.list().filter((a) => a.id !== PRIMARY_ACCOUNT_ID).map((a) => a.dir), sink: compatLog });
  claudeDirWatch.check();
  // どの画面が前の版の既定のサーバに居るかを、この口が覚える。起動の監視、外のターミナル、端末の中継で同じ口を使う。
  let mux = tmuxOf(settings.current);
  const runs = new RunManager({
    db, deviceId: device.id, home: home.home, panes: panesOf(mux), muxPath: () => settings.current.tmuxPath, port: listening.port, token: home.token,
    claudeBin: claudeBin(),
    // 起動に失敗した run の後始末で、本文の jsonl があるかを実体で確かめるために要る。
    claudeDir,
    // hangar の外で動いている Claude を再開すると二重起動になるので、実行中の一覧を見て弾く。
    // 引き取りと attach も、ここから外で動く claude の pid とバックグラウンドの id を引く。
    live,
    // driver は配る層と一緒に組んである（boot/agents.ts）。
    agents: delivery.agents, claude: delivery.claude,
    // 会話の前に出るフォルダの信頼の確認を監視、入力待ちとして一覧へ載せる。
    ...(delivery.folderTrust ? { trustLive: delivery.folderTrust } : {}),
    accounts: new RunAccounts({ db, claudeDir, store: accountStore, deviceId: device.id, codex: { store: codexAccountStore, primaryDir: codexPrimaryDir } }),
    compat: compatLog,
    // Claude に渡す指示とシェルタブの名前を、設定の言語で出す。
    language: home.language,
    // 足す段の入り切り（設定の askStatusAtEnd と liveHints）と、opencode と Codex に足す量（opencodeInjection、codexInjection）。起動のたびに今の設定を読む。
    injection: () => ({ askStatusAtEnd: settings.current.askStatusAtEnd !== false, liveHints: settings.current.liveHints !== false, notifyUser: settings.current.notifyUser !== false, notify: { rules: notifyRulesOf(settings.current), decided: settings.current.notifyPreference != null }, opencode: opencodeInjectionOf(settings.current), codex: codexInjectionOf(settings.current) }),
    // opencode（ベータ）は設定で有効にしたときだけ起動する。場所は起動するたびに探す（PATH、~/.opencode/bin、既知のディレクトリ）。
    agentEnabled: (kind) => AGENT_ENTRY[kind].enabled(settings.current),
    // 外のターミナルの opencode（シェルの包み）を受けるか。包みの本体を書き直す前に開いていたターミナルからの頼みも、ここで断る。
    terminalIntercept: (kind) => AGENT_ENTRY[kind].intercept(settings.current),
    agentBin: (kind) => AGENT_ENTRY[kind].bin(),
    // 設定の「Remote Control を付けて起動する」（remoteControl）で足す --remote-control。足してよいかは、起動するアカウントの認証と、claude を起動する環境で決める。
    // 環境は、このサーバの環境に、アカウントのディレクトリを足した後のもの（runs/manager.ts）を重ねる。
    // accountAuth.get は最初の読み取りが済むまで null を返す。そのときは意図して --remote-control を付けずに起動する（安全な側）。
    // この PC の claude の --help に --remote-control が無い（古い claude）か、まだ読めていないときも付けない。
    // 付けないときは、どの条件で落ちたかを 1 行だけ残す（秘密は含まない）。認証をまだ読めていなければ、次の起動に間に合うよう裏で読ませる。
    remoteControl: ({ account, env }) => {
      const id = account?.id ?? PRIMARY_ACCOUNT_ID;
      const why = remoteControlRefusal({ enabled: settings.current.remoteControl !== false, supported: localClaude.remoteControlSupported(), auth: accountAuth.get(id), env: { ...process.env, ...env } });
      if (why === null) return true;
      if (why === 'auth-unknown') { const a = accountStore.get(id); if (a) accountAuth.ensureChecked(a); }
      console.log(`[runs] launching without --remote-control (${why}, account ${id})`);
      return false;
    },
    // クイックセッションのディレクトリと、同意を得た作業フォルダでは、起動するアカウントの .claude.json へ前もってフォルダの信頼を書く。
    // 起動前の準備（LM Studio のモデル）の進みを、起動の鍵ごとに画面へ配る。
    preps: new LaunchPreps({ broadcast: (ev) => { hub.broadcast(ev); } }),
    // 統括の会話の起動の指定（専用の cwd、モデル、effort、役の文、permissions）は、起動するたびに今の設定を読む。
    orchestrator: () => orchestratorOf(settings.current.orchestrator),
    orchestratorPersona: () => activePersona(voiceOf(settings.current.voice)),
    trustFolder: (configDir, cwd) => { trustBeforeLaunch({ hangarHome: home.home, homeDir: os.homedir(), trustedWorkspace: () => trustedWorkspaceOf(settings.current) }, configDir, cwd); },
  });
  // 区切り（Done、Archived）を付けたセッションが休みになったら、Claude を止める。Paused は戻ってくる会話なので止めない。
  // 止める候補があれば、登録はコピーではなく、その場で読み直す。打ったばかりの発言で作業中に変わった会話を、古いコピーのまま止めないためである。
  // 読めなかったときは、何も止めない。
  const parkWatch = new ParkWatch({
    // コピーに候補（Done か Archived の付いた休みの会話）が無ければ、登録を読み直さない。待機中に 2 秒ごとに読まないためである。
    // Claude は登録を監視と同じ判定（消えたプロセスの残りを外す）で読み直し、裏のサブエージェントだけが動いている印はコピーから移し（carryAside）、opencode は状態の面のコピー（serve の出来事の流れで持つので、読み直すものが無い）を足す。
    parkedIds: () => { try { return hasMarkedIdle(db, live.current()) ? parkedSessionIds(db, [...carryAside(delivery.claude.live.readNow(), live.current()), ...delivery.agents.of('opencode').live.current()], device.id) : []; } catch { return []; } },
    stop: (id) => runs.park(id),
    // 設定の「Done と Archived にした会話を止める」。切っている間は止めず、一覧でも実行中として見せる（setParkingSwitch）。
    enabled: () => settings.current.autoPark !== false,
  });
  setParkingSwitch(db, () => settings.current.autoPark !== false);
  // 使用率はアカウントに付く値なので、別の PC で観測した分も同じ名前のアカウントに出す（表 account_usage）。
  const usageShare = new UsageShare(db, device.id);
  const usage = new UsageTracker(db, {
    share: { usage: usageShare, nameOf: (id) => accountStore.get(id)?.name ?? null },
    accountOf: (providerSessionId, configDir) => accountOfProviderSession({ db, hasAccount: (id) => !!accountStore.get(id), deviceId: device.id, accountOfDir: (d) => accountStore.byDir(d)?.id ?? null, primaryDir: claudeDir }, providerSessionId, configDir),
    compat: compatLog,
  });
  const codexOn = (): boolean => AGENT_ENTRY.codex.enabled(settings.current);
  const agentUsage = new AgentUsageTracker({ enabled: codexOn, share: { usage: usageShare, nameOf: (_agent, id) => codexAccountStore.get(id)?.name ?? null } });
  const codexAuth = new CodexAccountAuth({ usage: agentUsage, log: (l) => console.error(l) });
  const codexUsage = createCodexUsage({
    db, tracker: agentUsage, enabled: codexOn, log: (l) => console.error(l),
    // hangar の外の会話の枠は、読んだ chatgptAccountId の表で結ぶ。アカウントが最初の 1 つだけなら、まだ読んでいなくても最初のアカウントに付ける。
    accountOfChatgptId: (id) => codexAuth.accountOfChatgptId(id) ?? (codexAccountStore.list().length === 1 ? PRIMARY_ACCOUNT_ID : null),
    // 起動した会話は、そのときの CODEX_HOME から結ぶ。
    accountOfCodexHome: (h) => (h === null ? PRIMARY_ACCOUNT_ID : codexAccountStore.byDir(h)?.id ?? null),
    // 会話の文脈とモデルが変わった。行は変わらないが中身が変わるので、名指しして配り直してもらう。
    onStats: (providerSessionId) => {
      const s = db.prepare("select id from sessions where provider = 'codex' and provider_session_id = ? and deleted_at is null").get(providerSessionId) as { id: string } | undefined;
      if (s) touchRow(db, 'sessions', s.id);
    },
  });
  // 起動した Codex の会話の接続から、枠と文脈を読ませる（driver が track と untrack を呼ぶ）。
  delivery.bindCodexUsage(codexUsage);
  const accounts: AccountsDeps = {
    db, store: accountStore, auth: accountAuth, usage, agentUsage, runs, primaryDir: claudeDir, deviceId: device.id, loginShare,
    codex: { store: codexAccountStore, primaryDir: codexPrimaryDir, auth: codexAuth, service: codexAccounts, enabled: codexOn },
    broadcast: (dto) => hub.broadcast({ type: 'accounts.update', accounts: dto }),
  };
  // 予定のカードに出すアカウントの表示名を、配る層が引けるようにする。
  delivery.publisher?.setAccountNamer(accountNamerOf(accounts));
  // 別の PC の使用率が同期で降りてきたら、計器を配り直す。
  // 別の PC のログインの状態（表 account_logins）が降りてきたときも、別の PC の行（peerLogins）を配り直す。
  onRowChange((c) => { if (c.db === db && (c.table === 'account_usage' || c.table === 'account_logins') && c.origin === 'apply') accounts.broadcast(buildAccountsDto(accounts)); });
  // 認証を読み終えたとき、ログインが始まって終わったときに、画面へ配る。
  accountAuth.setOnChange(() => { publishLogins(); accounts.broadcast(buildAccountsDto(accounts)); });
  publishLogins();
  // Codex の認証を読み終えたとき、ログインの状態が変わったとき（成功したら読み直す）も同じ道で配る。
  codexAuth.setOnChange(() => accounts.broadcast(buildAccountsDto(accounts)));
  codexAccounts.onLoginChange((e) => {
    accounts.broadcast(buildAccountsDto(accounts));
    const a = e.state.status === 'success' ? codexAccountStore.get(e.accountId) : null;
    if (a) void codexAuth.refresh(a);
  });
  // Codex の枠が変わったときも、同じ道（accounts.update）で配る。
  agentUsage.onChange(() => accounts.broadcast(buildAccountsDto(accounts)));
  // 起動のたびに、セッションとアカウントの対応を配る。
  announceAccountsOnRunStarted(runs, accounts);
  const liveChange = createLiveChangeHandler({ db, deviceId: device.id, hub, resetPark: (id) => parkWatch.reset(id), linkRegistry: (live) => runs.linkRegistry(live) });
  live.onChange(liveChange.onChange);
  // 同じファイルの編集の監視。作業中だったかを、登録の状態の移り変わりから覚える。
  const overlaps = new OverlapWatch({ db, live: () => live.current() });
  live.onChange((l) => overlaps.noteLive(l));
  // デスクトップ通知のきっかけ（入力待ち、許可待ち、使用制限、リセット済み）。Rust 側が GET /api/notify/feed で読む。
  let noticeHold: (sessionId: string) => boolean = () => false;
  const stopNotices = new StopNoticeWatch({
    db, deviceId: device.id, live: () => live.current(), language: home.language, feed: delivery.osNotices, settings: () => home.settings.current,
    held: (id) => noticeHold(id),
    // 自動の続きが入りなら、リセット済みは自動の続きの側が送れなかったときだけ知らせる。
    autoResume: () => settings.current.limitAutoResume !== false,
    accountOf: (providerSessionId) => accountOfProviderSession({ db, hasAccount: (id) => !!accountStore.get(id), deviceId: device.id }, providerSessionId),
  });
  // 待っているもの（問いの文、許可の中身）がある間だけ短い周期で見る。登録が変わったときはその場で見る（paceNotices）。
  const notices = paceNotices(stopNotices);
  // 使用制限のリセットの後の自動の続き。判定は DB の状態で行うので、周期で見て、登録が変わったときにも見る。
  const runPaneOf = (sessionId: string) => {
    const run = aliveRunForSession(db, sessionId, device.id, Date.now());
    return run && run.deviceId === device.id ? run : null;
  };
  const limitResume = new LimitAutoResume({
    db, deviceId: device.id, live: () => live.current(), language: home.language, feed: delivery.osNotices,
    enabled: () => settings.current.limitAutoResume !== false,
    orchestrator: () => orchestratorOf(settings.current.orchestrator),
    // 入力欄の確かめは、ほかの PC の文と統括の出来事を渡すときと同じ（peer/chat/inputBox.ts）。人が打ちかけなら送らない。
    inputEmpty: async (id) => {
      const run = runPaneOf(id);
      const panes = panesOf(mux);
      if (!run || !panes?.captureStyled) return false;
      const cap = await panes.captureStyled(run.tmuxName);
      return cap != null && inputEmptyFor('claude-code', cap);
    },
    send: async (id, text) => {
      const run = runPaneOf(id);
      if (!run) throw new Error(`no running run for ${id}`);
      await runs.sendInput(run.tmuxName, sanitizeInput(text), true);
    },
    onBatches: (batches) => { hub.broadcast({ type: 'limitResume.update', batches }); },
  });
  const tickLimitResume = (): void => { void limitResume.tick().catch((e: unknown) => { console.error('[limit-resume]', e instanceof Error ? e.message : e); }); };
  live.onChange(() => { tickLimitResume(); });
  // notify_user の知らせのうち、出し先に OS の通知を含むものを同じ並びへ積む。
  stopNotices.subscribeUnread();
  // ほかの PC から同期で到着した未読も、この PC の知らせ方の決まり（os の列）どおりに同じ並びへ積む（live/unreadArrive.ts）。スマホへは出さない。
  watchArrivedUnread({
    db, deviceId: device.id, settings: () => home.settings.current,
    session: (id) => {
      const s = getSession(db, live.current(), id, { deviceId: device.id });
      return s ? { role: s.role ?? null, quiet: isQuietStatus(s.state?.status) && !s.woke } : null;
    },
  });
  // 設定の同期などの、セッションに紐づかない知らせのうち、出し先に OS の通知を含むものも同じ並びへ積む。
  stopNotices.subscribeAppNotice();
  // notify_user の OS とスマホの通知は、done と ask ならターンを抜けるまで保留する。返答を書き終えてから到着するようにするためである。
  // 入力待ちの監視より先に出し、merge（返答と入力待ちを 1 通に）が同じ変わり目で重なりを見られるようにする。
  // ミュートした会話（静かな会話）の知らせは、どの購読にも渡さない（live/unread.ts の入口の守り）。
  guardMutedUnread((id) => isSessionSilenced(db, id));
  // 完了までスヌーズの戻る判定は、保留と返答の終わりの数えより先に見る。印を先に消さないと、その 2 つの +1 が入口の守りで 0 になる（live/snoozeWake.ts）。
  let notifyFallbackRef: NotifyFallback | null = null;
  const snoozeWake = new SnoozeWake({
    db, deviceId: device.id, live: () => live.current(),
    unsnooze: (id) => setSessionSnoozed(db, device.id, id, false),
    isSnoozed: (id) => isSessionSnoozed(db, id),
    give: (id, question) => notifyFallbackRef?.giveNow(id, question),
  });
  // 起動直後の掃除は最初の check で行う。登録の読み込みが変わらないまま来ないときのために、少し待って 1 度だけ check する（掃除済みなら何もしない）。
  setTimeout(() => { try { snoozeWake.check(); } catch (e) { console.error('[unread] could not sweep stale snoozes', e instanceof Error ? e.message : e); } }, 15_000).unref();
  live.onChange(() => { try { snoozeWake.check(); } catch (e) { console.error('[unread] could not check the snooze wake', e instanceof Error ? e.message : e); } });
  const unreadHold = new UnreadHold({ db, live: () => live.current() });
  unreadHold.start();
  live.onChange(() => { try { unreadHold.check(); } catch (e) { console.error('[unread] could not release held notices', e instanceof Error ? e.message : e); } notices.onLiveChange(); });
  // notify_user の出し忘れの受け皿。そのターンに呼ばれないまま抜けた会話に、最後の返答の頭の 1 文で未読を 1 つ積む（OS とスマホへは出さない）。
  const notifyFallback = new NotifyFallback({ db, live: () => live.current(), settings: () => settings.current, lastReply: (id) => lastReply(db, id), silenced: (id) => isSessionSilenced(db, id) });
  notifyFallback.start();
  notifyFallbackRef = notifyFallback;
  // いま開いて見ている会話を devices の行で 2 台に配り、ほかの PC で見ている会話も知らせを止める（live/viewingShare.ts）。
  new ViewingShare({ db, device }).start();
  live.onChange(() => { try { notifyFallback.check(); } catch (e) { console.error('[unread] could not check the notify fallback', e instanceof Error ? e.message : e); } });
  const touch = (): void => touchDevice({ db, device, shellHook: shell.hook });
  let parkTimer: ReturnType<typeof setInterval> | null = null;
  let limitResumeTimer: ReturnType<typeof setInterval> | null = null;
  let overlapTimer: ReturnType<typeof setInterval> | null = null;
  let deviceTimer: ReturnType<typeof setInterval> | null = null;
  let statusTimer: ReturnType<typeof setInterval> | null = null;
  // 様子の書き直し。startPresence の前は何もしない。
  let refreshStatus = (): void => {};
  return {
    runs, usage, agentUsage, codexUsage, accounts, claudeBin, localClaude, overlaps,
    // 最初のアカウントは CLAUDE_CONFIG_DIR を付けずに起動するので、ホームの直下の .claude.json を読む（RunAccounts.envFor）。
    trustWorkspace: (root, dryRun) => trustWorkspaceFolders({
      root, dryRun, backupDir: path.join(home.home, 'backups'),
      files: accountStore.list().map((a) => claudeJsonFor(a.id === PRIMARY_ACCOUNT_ID ? null : a.dir, os.homedir())),
    }),
    writeShellScript: shell.write,
    mux: () => mux,
    applyTmux: (s) => {
      mux = tmuxOf(s);
      runs.setPanes(panesOf(mux));
      return mux;
    },
    shellHook: () => measureShellHook({ db, deviceId: device.id, shellHook: shell.hook, touch }),
    // 設定は書き替わるので、外部連携は呼ばれた時点の settings を読む。
    external: createExternalApi({
      home: home.home, settings: () => settings.current, launcher: o.launcher, language: home.language,
      // 外のターミナルも、そのセッションが居るサーバへつなぐ。
      socketArgs: (tmuxName) => mux?.serverOf(tmuxName).args() ?? ['-L', HANGAR_SOCKET],
      // ターミナルの中のエディタは、そのセッションの実行中の run のシェルタブで開く。run が無ければ外部ターミナルで開く。
      openShellTab: ({ sessionId, argv, title }) => {
        const run = runs.listAlive().runs.find((r) => r.sessionId === sessionId && r.endedAt === null && r.deviceId === device.id);
        if (!run) return false;
        runs.openTab(run.id, { then: argv, title });
        return true;
      },
    }),
    // 準備の確かめ。設定画面とホームのバナーの始める前の確認が読む。版を読む子プロセスは 3 秒で切る。
    readiness: createReadiness({
      settings: () => settings.current, claudeDir, claudeJson: claudeJsonPath(), db, deviceId: device.id,
      shellCommand: shell.installCommand,
      compatDriftCount: () => { claudeDirWatch.check(); return compatLog.count(); },
      // /api/compat と同じ引き方で読み、同じ版の覚えを使う。
      // ツールの claude の行は準備の確かめが自分の覚えで読むので、同じ claude でもそれぞれ 1 度は起動する。
      compatLocalVersion: localClaude.refreshVersion,
      // 選んだエディタで開けるか（始める前の確認のエディタの行）。版は読まない。
      editor: async () => currentEditor(settings.current.editor, defaultEditorHost()),
      // 始める前の確認の「プロジェクト」の行。プロジェクトが 1 件も無いときだけ、会話したフォルダの候補を数える。
      candidateCount: () => folderCandidates(db, device.id, { hangarHome: home.home, workspaceRoot: settings.current.workspaceRoot }).candidates.length,
    }),
    compat: localClaude.compat,
    setNoticeHold: (held) => { noticeHold = held; },
    limitResume,
    primeLive: () => {
      liveChange.prime(live.current());
      // 最初の読み取りは onChange を通らないので、生きた run の最後の状態と、状態の移り変わりもここで覚える。
      runs.noteLastLive(live.current());
      overlaps.noteLive(live.current());
      notices.onLiveChange();
    },
    start() {
      // 前回の終了時に生きていた run のうち、tmux セッションが残っていないものを lost で閉じる。
      const lost = runs.recoverAtStartup();
      if (lost.length) console.log(`[runs] tmux セッションの無い run を ${lost.length} 件 lost で閉じました`);
      runs.startPolling(RUN_POLL_MS, RUN_IDLE_POLL_MS);
      parkTimer = setInterval(() => {
        try {
          const stopped = parkWatch.tick();
          if (stopped.length) console.log(`[park] 区切りを付けて休みになったセッションを ${stopped.length} 件止めました`);
        } catch (e) {
          console.error('[park]', e instanceof Error ? e.message : e);
        }
      }, PARK_POLL_MS);
      parkTimer.unref();
      overlapTimer = setInterval(() => {
        try {
          overlaps.tick();
        } catch (e) {
          console.error('[overlap]', e instanceof Error ? e.message : e);
        }
      }, OVERLAP_TICK_MS);
      overlapTimer.unref();
      notices.start();
      limitResumeTimer = setInterval(tickLimitResume, LIMIT_RESUME_TICK_MS);
      limitResumeTimer.unref();
      tickLimitResume();
    },
    startPresence(po) {
      touch();
      deviceTimer = setInterval(touch, DEVICE_TOUCH_MS);
      deviceTimer.unref();
      // 自分の様子（アカウントとログイン、起動できるエージェント、LAN の IP、ホスト鍵の指紋、版）を、変わったときだけ devices に書く。
      const agentUsable = (k: string): boolean => (k === 'claude-code' ? claudeBin() !== null : AGENT_ENTRY[k as AgentKind].enabled(settings.current) && AGENT_ENTRY[k as AgentKind].bin() !== null);
      // opencode の一覧はこの PC に保持したものを載せ、無いか古ければ裏で取り直す。取れたら様子を書き直す。
      const opencode = po?.opencodeOptions
        ? opencodeStatusFeed({ options: po.opencodeOptions, usable: () => agentUsable('opencode'), now: Date.now, maxAgeMs: OPENCODE_STATUS_MAX_AGE_MS, onFetched: () => refresh() })
        : undefined;
      const collect = (): DeviceStatus => collectDeviceStatus(liveStatusSources({
        claude: { list: () => accountStore.list(), auth: accountAuth },
        codex: { list: () => codexAccountStore.list(), auth: codexAuth, enabled: codexOn },
        agentUsable,
        agentKinds: AGENT_KINDS, version: VERSION,
        tmuxPath: () => settings.current.tmuxPath,
        ...(opencode ? { opencode } : {}),
        // 統括の系譜。ほかの PC はこれで統括の会話を見分け、サイドバーから外す（統括の設定は同期しない）。切っても系譜は残る。
        orchestratorIds: () => orchestratorLineage(orchestratorOf(settings.current.orchestrator)),
        acceptsLaunch: () => peerLaunchAcceptOf(settings.current),
      }));
      const refresh = (): void => { refreshDeviceStatus({ db, device, collect }); };
      refreshStatus = refresh;
      refresh();
      statusTimer = setInterval(refresh, DEVICE_STATUS_MS);
      statusTimer.unref();
    },
    stopParkTimer() {
      if (parkTimer) clearInterval(parkTimer);
      if (overlapTimer) clearInterval(overlapTimer);
      if (limitResumeTimer) clearInterval(limitResumeTimer);
      notices.stop();
    },
    refreshStatus() { refreshStatus(); },
    stopPresence() { if (deviceTimer) clearInterval(deviceTimer); if (statusTimer) clearInterval(statusTimer); },
  };
}
