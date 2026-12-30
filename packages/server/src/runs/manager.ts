import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isAgentKind, isLaunchedBy, isTurnWorking, turnPhaseOf, type CodexPermission, prepChoiceOf, type OrchestratorSetting, LAUNCH_PREP_ASK_CODE, LAUNCH_PREP_CANCELLED_CODE, newId, runTmuxId, type EndReason, type ResumeStray, type InterruptCause, type InterruptedDto, type Language, type LaunchParams, type LaunchResultDto, type LiveSessionDto, type RunDto, type RunKind, type TabDto, type Translate, type RamLimitRefusal } from '@agent-hangar/shared';
import type { Account } from '../config/accounts.ts';
import type { Db } from '../db/open.ts';
import { softDeleteShared, upsertShared } from '../db/shared.ts';
import { sessionTitleOf, setSessionName } from '../sessions/notes.ts';
import { pinnedProjectOf } from '../sessions/move.ts';
import { setSessionPlacement } from '../sessions/states.ts';
import { inputEmptyFor } from '../peer/chat/inputBox.ts';
import type { GetLanguage } from '../i18n/language.ts';
import { errorText, msg, translatorOf, type Message } from '../i18n/message.ts';
import { ensureSession, findSession } from '../indexer/write.ts';
import { DEFAULT_INJECTION_PARTS, renderCodexInjectionEntries, renderInjectionEntries, renderOpencodeInjectionEntries, type InjectionParts } from '../launch/injection.ts';
import { remoteControlName } from '../provider/claude-code/launch/remoteControl.ts';
import { pruneMcpConfigs, removeMcpConfig } from '../provider/claude-code/launch/mcpConfig.ts';
import { listUnfinishedJobs, mcpRespawnTargets, readJobState, type JobState } from '../provider/claude-code/process/jobState.ts';
import type { AttachRespawn } from '../provider/claude-code/driver.ts';
import { ARGV_INLINE_MAX, commandBytes, runCommand, shellTabCommand } from '../launch/command.ts';
import { RUN_DROPPED_ENV } from '../launch/env.ts';
import { needsShell } from '../platform/exec.ts';
import { toolPathIssue } from '../config/readiness.ts';
import { ensureWrapperScript, pruneRunLogs, runLogPath } from '../launch/wrapper.ts';
import { argvFilePath, pruneSecretEnvs, removeSecretEnv, secretEnvPath, writeArgvFile, writeSecretEnv } from '../launch/secretEnv.ts';
import { promptMentionsDrops } from '../prompt/drops.ts';
import { assignSession, normalizeDir } from '../projects/registry.ts';
import { isUnder } from '../platform/paths.ts';
import { ensureScratchProject, newScratchDir } from '../projects/scratch.ts';
import { hasTranscriptFile } from '../provider/claude-code/transcript/discover.ts';
import type { ClaudeDriver } from '../provider/claude-code/driver.ts';
import type { LiveSession } from '../provider/claude-code/types.ts';
import { DEFAULT_AGENT, type Agents } from '../agent/agents.ts';
import { AGENT_ENTRY } from '../agent/entry.ts';
import type { LiveHub } from '../agent/liveHub.ts';
import type { AgentDriver, AgentKind, InjectionEntry, LaunchPlan, LaunchSpec } from '../agent/types.ts';
import type { PaneOps } from '../tmux/pane.ts';
import { ORCHESTRATOR_NAME, ORCHESTRATOR_PERMISSIONS, orchestratorCwd, orchestratorInstructions } from '../orchestrator/role.ts';
import { RunAccounts, switchAccount } from './accounts.ts';
import { RunError } from './errors.ts';
import { RamLimitError } from '../ram/refusal.ts';
import { LaunchPrepAsked, LaunchPrepCancelled, type LaunchPreps } from './launchPrep.ts';
import { aliveRunForSession, getRun, getTab, latestRunForSession, listActiveRuns, listAliveRuns, listTabs } from './queries.ts';
import { parseProcStart, realProcOpsWith, sameStartTime, type ProcOps } from '../provider/claude-code/process/procs.ts';
import { ScreenMissGate, screenDrift, type ScreenMark } from '../provider/claude-code/compat/screen.ts';
import { NO_COMPAT, type CompatSink } from '../provider/claude-code/compat/types.ts';
import { jumpToPrompt, leaveTranscript, type JumpFrom, type JumpResult, type PaneIo } from '../provider/claude-code/screen/promptJump.ts';
import { issueMcpSecret, pruneMcpSecrets, revokeMcpSecret } from './secrets.ts';
import { forgetInterruption, interruptedGroup, noteLastLive, pruneLastLive, recordInterruption } from './interrupted.ts';
import { LiveShare } from './liveShare.ts';
import { stopReasonsOf } from '../sessions/stopReasons.ts';
import { isAlive } from '../platform/proc.ts';
import { splitCodexTerminalArgs, splitOpencodeTerminalArgs, splitTerminalArgs, terminalEnv, type TerminalRequest } from './terminal.ts';
import { handoverFacts, projectDeviceCount, resumeTarget, type ResumeTarget } from './handover.ts';
import { Pacer } from '../platform/pacer.ts';
import { saveRemoteUrl, watchRemoteUrl } from '../mobile/remoteUrl.ts';
import { isFolderTrustRow, watchTrustDialog, type FolderTrustLive } from './folderTrust.ts';
import { watchLoginSuccess } from './loginSuccess.ts';
import { watchSessionOwner } from './sessionOwner.ts';
import { continueSession } from '../indexer/continuedIn.ts';
import type { Timers } from '../sync/engine.ts';

/** 生きた run の heartbeat をこの間隔で更新する。ローカルだけの書き込みで、共有の changes には積まない（同期の版 6）。 */
const HEARTBEAT_MS = 30_000;
/**
 * stir（run の出入り、登録の変化、端末の中継の終わり）の後、終了の監視を短い周期で回す長さ。
 * claude は登録を消してから終わり、tmux の画面はその後に閉じるので、登録の変化の直後の 1 回では消えた画面を読み取れないことがある。
 */
export const RUN_STIR_MS = 10_000;
/** 応答に載せる外部コマンドの失敗の長さの上限。 */
const MAX_ERROR_LEN = 200;

/** send_to_session が貼り付けてから Enter を送るまでの間（ミリ秒）。TUI が貼り付けを取り込み終えるのを待つ。 */
const SEND_SUBMIT_DELAY_MS = 150;

/**
 * 外部コマンドの失敗を、応答やログに載せられる 1 行に整える。
 * トークンを名指しで伏せ、64 桁の 16 進（トークンとセッション別の秘密の形）もまとめて伏せる。
 * RunManager の失敗の文と、boot が組む driver の知らせ（boot/agents.ts）が使う。
 */
export function safeErrorText(language: Language, token: string, e: unknown): string {
  const line = errorText(language, e).split('\n')[0]!.trim();
  const named = token ? line.replaceAll(token, '***') : line;
  const masked = named.replace(/\b[0-9a-f]{64}\b/g, '***');
  return masked.length > MAX_ERROR_LEN ? `${masked.slice(0, MAX_ERROR_LEN)}…` : masked;
}

/** 引き取るときに、元の claude が SIGTERM で終わるのを待つ長さ。 */
const TERMINATE_MS = 10_000;
/**
 * tmux のセッションに渡す環境に、UTF-8 の文字のロケールを足す。
 * tmux の新しいセッションはサーバの環境を継ぎ、.app から起動した hangar が立てたサーバには LANG が無い。
 * ロケールが無いと、claude が選んだ範囲を写すときの pbcopy が日本語を読めず、クリップボードを空にする。
 * 呼び手（ターミナルのシェル）が LC_ALL か LC_CTYPE を決めていれば、そちらを使う。
 */
export function withUtf8Locale(env: Record<string, string> = {}, platform: NodeJS.Platform = process.platform): Record<string, string> {
  // LC_CTYPE は Unix のロケールの変数で、Windows では意味を持たない。
  if (platform === 'win32' || env.LC_ALL || env.LC_CTYPE) return env;
  return { LC_CTYPE: 'UTF-8', ...env };
}

/** 引き取るときに、止めた claude がレジストリから消えるのを待つ長さ。 */
const GONE_WAIT_MS = 5_000;
/**
 * 生きた run の tmux 名が、続けてこの回数の見回りで一覧に無かったら閉じる。
 * Windows の psmux は、CPU を使い切っているセッションの返事が遅れると、一覧からそのセッションだけが一瞬抜ける（issue #258）。
 */
const MISSES_TO_END = 2;
const PENDING_STALE_MS = 30 * 60_000;
const PENDING_SWEEP_MS = 60_000;
/**
 * hangar が持つ serve につながる run（opencode）の、TUI の包みが終わったかを見る間隔。
 * opencode の TUI が閉じても Claude の登録のようには何も変わらず stir されないので、待機の周期（RUN_IDLE_POLL_MS）で 2 回抜けるのを待つと 5〜19 秒かかっていた。
 * 包みの生存は kill(pid, 0) で見るだけで、子プロセスを起動しない。
 */
export const WRAPPER_WATCH_MS = 500;
/**
 * 見回りが run を exited か lost で閉じた後、生きた run が無くなっても一覧を読み続ける長さ。
 * 閉じた run の tmux 名が一覧に戻ってきたら、生き返らせるためである（revive）。
 */
const REVIVE_WATCH_MS = 10 * 60_000;
/**
 * 終わった扱いの run の pid の claude が、その run の claude と同じかを起動時刻で見るときの、run の起動より前の余裕。
 * run の行は tmux を開く前に書くので、claude はふつう run の起動より後に起きる。時計の粒（起動時刻は秒まで）と書く順のずれを見込む。
 */
const STRAY_SLACK_MS = 60_000;

export { RunError };

export type LaunchResult = LaunchResultDto;
/** interrupted は、中断の群を記録し直したとき（起動の見回りと、tmux のサーバが消えたとき）に、新しい群を渡す。 */
/** remoteUrl は、--remote-control で起動した run の画面から Remote Control の URL を検出し、run_remote_urls に書いたこと。 */
export type RunListener = { runStarted?(r: LaunchResult): void; runUpdated?(run: RunDto): void; runEnded?(run: RunDto): void; tabChanged?(tab: TabDto): void; interrupted?(group: InterruptedDto | null): void; remoteUrl?(e: { runId: string; sessionId: string; url: string }): void; /** 会話の行を新しい本文の ID へつなぎ替えた（アカウントの切り替えで会話を写したとき）。索引に新しい本文を早く読ませる。 */ sessionRekeyed?(e: { sessionId: string; from: string; to: string }): void };
/**
 * live は実行中の一覧（agent/liveHub.ts の LiveHub）である。外で動いている会話の再開を断り、引き取りと attach が外で動く claude の pid とバックグラウンドの id を引くのに使う。
 * 渡さなければ一覧を読まない構成として動き、見回りは pid の生存だけで run を閉じるかを決める。
 * agents は sessions.provider の値から driver を引く口（agent/agents.ts）、claude はその中の Claude の driver で、attach のような Claude にしか無い起動方法に直に使う。組み立てるのは boot/agents.ts である。
 * procs は外のプロセスに触る口で、テストでは差し替える。
 * panes は run とシェルタブの画面に触る口（tmux/pane.ts）。無ければ起動を断り、監視は何も閉じない。
 * accounts はアカウントの解決（runs/accounts.ts）。渡さなければ、アカウントを使わない構成として動く。
 * language は、Claude に渡す指示とシェルタブの名前の言語。組み立てる側が、設定を読む関数を渡す。
 * injection は、Claude に渡す指示のうち、区切りの問いの段とターンの意図の段を足すか。起動のたびに読むので、設定の変更は次の起動から効く。渡さなければ両方を足す。
 * 失敗（RunError）の文は鍵のまま投げ、経路と MCP のツールが出すときに言語を選ぶので、ここでは決めない。
 */
/**
 * エージェントごとの断りの文。opencode の文は鍵ごと変えず、Codex は別の鍵（run.agent.codex.*）を持つ。
 * 新しいエージェントを足したら、ここに分岐を足す。
 */
const agentMsg = {
  disabled: (agent: AgentKind): Message => (agent === 'codex' ? msg('run.agent.codex.disabled', { label: agentEnabledLabel(agent) }) : msg('run.agent.disabled', { label: agentEnabledLabel(agent) })),
  notFound: (agent: AgentKind): Message => msg(agent === 'codex' ? 'run.agent.codex.notFound' : 'run.agent.notFound'),
  launchFailed: (agent: AgentKind, reason: string | Message): Message => msg(agent === 'codex' ? 'run.agent.codex.launchFailed' : 'run.agent.launchFailed', { reason }),
  isCmd: (agent: AgentKind, file: string): Message => msg(agent === 'codex' ? 'run.agent.codex.isCmd' : 'run.agent.isCmd', { file }),
  optionUnsupported: (agent: AgentKind, option: string): Message => msg(agent === 'codex' ? 'run.agent.codex.optionUnsupported' : 'run.agent.optionUnsupported', { option }),
  actionUnsupported: (agent: AgentKind): Message => msg(agent === 'codex' ? 'run.agent.codex.actionUnsupported' : 'run.agent.actionUnsupported'),
};

/** そのエージェントが有効でないと断るときの、設定の欄名の文。 */
export function agentEnabledLabel(agent: AgentKind): Message {
  return msg(AGENT_ENTRY[agent].enabledLabelKey ?? 'settings.label.opencodeEnabled');
}

export type RunManagerDeps = { db: Db; deviceId: string; home: string; panes: PaneOps | null; /** 設定の tmux のパス（Windows は psmux）。起動の前に実物を確かめる。渡さなければ確かめない。 */ muxPath?: () => string | null; claudeBin: string | null; claudeDir: string; port: number; token: string; shell?: string; /** 動いている OS。試験で差し替える。 */ platform?: NodeJS.Platform; live?: Pick<LiveHub, 'current' | 'isLive'>; agents: Agents; claude: ClaudeDriver; procs?: ProcOps; now?: () => number; sleep?: (ms: number) => Promise<void>; accounts?: RunAccounts; /** Claude Code の形式のずれを受け取る口（provider/claude-code/compat/）。 */ compat?: CompatSink; language: GetLanguage; injection?: () => InjectionParts; /** Remote Control（--remote-control）を足してよいか。account は起動するアカウント、env はそのアカウントのディレクトリを足した後の、利用者が足した環境（呼び出し側が自分の環境と合わせて判定する）。渡さなければ足さない。 */ remoteControl?: (o: { account: Account | null; env: Record<string, string | undefined> }) => boolean; /** pid のプロセスが生きているか。試験で差し替える。渡さなければ platform/proc.ts の isAlive。 */ pidAlive?: (pid: number) => boolean; /** claude を起動する直前に、そのディレクトリ（CLAUDE_CONFIG_DIR、最初のアカウントは null）の .claude.json へ cwd のフォルダの信頼を書く（projects/folderTrust.ts の trustBeforeLaunch）。渡さなければ書かない。 */ trustFolder?: (configDir: string | null, cwd: string, addDirs: string[]) => void; /** フォルダの信頼の確認（会話の前に出る）を実行中の一覧へ載せるコピー（runs/folderTrust.ts）。渡さなければ確認を監視しない。 */ trustLive?: FolderTrustLive; /** Remote Control の URL を検出する監視と、包みの監視（watchWrappers）の時計。試験で差し替える。渡さなければ本物のタイマー。 */ timers?: Pick<Timers, 'setInterval' | 'clearInterval'>; /** そのエージェントを起動してよいか（opencode は設定の opencodeEnabled）。渡さなければ Claude Code だけ。 */ agentEnabled?: (kind: AgentKind) => boolean; /** Claude Code 以外のエージェントの実行ファイル。見つからなければ null。Claude は claudeBin を使う。 */ agentBin?: (kind: AgentKind) => string | null; /** 外のターミナルで打ったそのエージェントのコマンドを受けるか（opencode は設定の opencodeIntercept）。渡さなければ受けない。Claude の包みはこれを見ない。 */ terminalIntercept?: (kind: AgentKind) => boolean; /** 起動前の準備の進みを配る口（runs/launchPrep.ts）。渡さなければ準備をしない。 */ preps?: LaunchPreps; /** ローカルの状態を共有の行へ書くまで、idle と busy を保留する長さ（ms）。試験で差し替える。 */ liveShareHoldMs?: number; /** 統括（docs/design.md「統括」）の今の設定。渡せば、その会話の起動に専用の cwd、モデル、effort、役の文、permissions を足せる。渡さなければ統括を生成できない。 */ orchestrator?: () => OrchestratorSetting; /** 統括の指示文へ足す人格の名前と口調（設定の voice）。口調が空なら何も足さない。 */ orchestratorPersona?: () => { name: string; tone: string } | null };

/** 起動の途中を知らせる口。onPending は ID を後で決める driver（opencode）が仮の行を作った直後に呼ぶ（準備の前）。 */
export type LaunchHooks = { onPending?: (sessionId: string) => void };

type ProjectInfo = { id: string; name: string; path: string | null; resolved: boolean };
/** baseInput が Remote Control を足すかを決めるための、起動するアカウントと環境。渡さない起動（試験のための口など）は足さない。userArgs は利用者がターミナルで付けた引数。 */
type RemoteControlAsk = { account: Account | null; env?: Record<string, string>; userArgs?: string[] };

type SessionRow = { id: string; provider: string; provider_session_id: string; project_id: string | null; cwd: string };

/** 起動の指定から、準備の鍵と答えを除く（run に残す起動の指定には要らない）。 */
function withoutPrep(params: LaunchParams): LaunchParams {
  const { prepKey: _key, prepChoice: _choice, ...rest } = params;
  return rest;
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** run の寿命を管理する。起動、終了検知、heartbeat、停止、レジストリとの結びつけを持つ。 */
export class RunManager {
  private listeners = new Set<RunListener>();
  private pacer: Pacer | null = null;
  /** 画面を作るか閉じた回数。見回りが読んでいる間の変化を見分ける（poll）。 */
  private paneChanges = 0;
  /** 最後に stir した時刻。 */
  private stirredAt = -Infinity;
  /** 引き取りの途中のセッション。二度押しで元のプロセスを止めて移す手順が 2 本走らないようにする。 */
  private adopting = new Set<string>();
  /** 区切りを付けたので落としにいった run。tmux から消えたのを見たときに、終わり方を parked と書くために持つ。 */
  private lastPendingSweep = 0;
  private parking = new Map<string, 'parked' | 'killed'>();
  /** startOrchestrator が起動している会話の id。設定の sessionId に書かれるまでの間も、baseInput が統括として扱うため。 */
  private orchestrating = new Set<string>();
  /**
   * 一覧に無かった生きた run ごとの、続けて抜けた見回りの回数と、最初に抜けたときに tmux のサーバごと消えて見えたか（mux）。
   * 一覧に出たら消す。メモリだけに持ち、サーバを再起動したら数え直す。
   */
  private misses = new Map<string, { count: number; mux: boolean }>();
  /**
   * hangar が持つ serve につながる run（opencode）の、包みの pid。起動時刻を確かめられなければ null。
   * 一覧から抜けた最初の見回りで読み、run が一覧に戻るか閉じるまで覚える（wrapperAlive）。
   */
  private wrapperPids = new Map<string, number | null>();
  /** 包みの監視（watchWrappers）が読んだ包みの pid。ログに `start pid=` が書かれてから覚え、run が閉じたら消す。 */
  private watchedWrappers = new Map<string, number>();
  /** 包みの監視が、包みが終わったと見た run。一覧から 1 回抜けただけで閉じる（MISSES_TO_END を待たない）。 */
  private wrappersGone = new Set<string>();
  private wrapperWatch: ReturnType<Timers['setInterval']> | null = null;
  /** この時刻までは、生きた run が無くても一覧を読む（REVIVE_WATCH_MS）。 */
  private reviveWatchUntil = -Infinity;
  /** 本物のプロセスに触る口。procs を渡されなかったときに、compat を結んで 1 度だけ作る。 */
  private realProcs: ProcOps | null = null;
  /** 画面の目印が続けて見つからなかった回数。run をまたいで数える（形式が変われば、どの run でも見つからない）。 */
  private readonly screenMisses = new ScreenMissGate();

  private readonly accounts: RunAccounts;
  /** いまの言語で引く。指示とタブの名前にだけ使う。 */
  private readonly tr: Translate;
  /** --remote-control で起動した run の、URL を検出する監視の止め口。run が終わったら止める。 */
  private remoteWatches = new Map<string, () => void>();
  /** 信頼の確認を監視する run と、その会話の確認の行（providerSessionId）。 */
  private trustWatches = new Map<string, { stop: () => void; providerSessionId: string }>();
  /** ログイン成功の画面（Press Enter to continue）に Enter を送る監視。 */
  private loginWatches = new Map<string, () => void>();
  /** アカウントの切り替えで再開する会話（hangar の id）。次の起動で、会話の持ち主の問いに答える監視を付ける。 */
  private accountMoves = new Set<string>();
  /** 会話の持ち主の問い（runs/sessionOwner.ts）に答える監視。 */
  private ownerWatches = new Map<string, () => void>();
  /** Claude の driver。attach のような Claude にしか無い起動方法に、直に使う。 */
  private readonly claude: ClaudeDriver;
  /** sessions.provider の値から driver を引く（agent/agents.ts）。 */
  private readonly agents: Agents;

  /** この PC の run の状態を、ほかの PC に見せる列へ載せる（liveShare.ts）。 */
  private liveShare: LiveShare;

  constructor(private deps: RunManagerDeps) {
    this.liveShare = new LiveShare({ db: deps.db, deviceId: deps.deviceId, holdMs: deps.liveShareHoldMs, now: deps.now });
    this.tr = translatorOf(deps.language);
    this.accounts = deps.accounts ?? new RunAccounts({ db: deps.db, claudeDir: deps.claudeDir, deviceId: deps.deviceId });
    this.claude = deps.claude;
    this.agents = deps.agents;
    if (deps.panes) {
      // 作ると閉じるだけ数える。ほかは元の口をそのまま通す。
      const panes: PaneOps = Object.create(deps.panes);
      panes.open = (o) => { this.paneChanges++; deps.panes!.open(o); };
      panes.close = (name) => { this.paneChanges++; deps.panes!.close(name); };
      this.deps = { ...deps, panes };
    }
  }

  on(l: RunListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  private emit<K extends keyof RunListener>(k: K, arg: Parameters<NonNullable<RunListener[K]>>[0]): void {
    // run とタブの出入りの後は、続けて画面が閉じることが多いので、しばらく短い周期で見る。
    if (k !== 'runUpdated') this.stir();
    for (const l of this.listeners) (l[k] as ((a: typeof arg) => void) | undefined)?.(arg);
  }

  /** Settings で tmuxPath が変わったときに差し替える。生きている run はそのまま観測を続ける。 */
  setPanes(panes: PaneOps | null): void {
    this.deps.panes = panes;
  }

  /** Settings で claudePath が変わったときに差し替える。今後起動する run が新しい場所を使う。 */
  setClaudeBin(claudeBin: string | null): void {
    this.deps.claudeBin = claudeBin;
  }

  /**
   * 外部コマンドの失敗を応答に載せる前に整える。
   * claude の起動の周りにはトークンとセッション別の秘密が居るので、混ざり込む余地を消しておく。
   * どちらも 64 桁の 16 進なので、名指しの置換に加えてその形をまとめて覆う。
   * セッション uuid は 36 桁で、git の SHA は 40 桁なので、この形に当たるのは鍵だけである。
   * 併せて 1 行に切り詰める。UI はこれをそのままトーストに出す。
   */
  private safeError(e: unknown): string {
    return safeErrorText(this.language(), this.deps.token, e);
  }

  private language(): Language {
    return this.deps.language();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private get db(): Db {
    return this.deps.db;
  }

  private panes(): PaneOps {
    if (!this.deps.panes) throw new RunError(400, msg('run.launch.tmuxMissing', { label: msg('settings.label.tmuxPath') }));
    return this.deps.panes;
  }

  /**
   * 起動するための画面の口。口が無いのに加えて、設定の tmux のパスが指すものが無いか実行できなければ断る。
   * 口はパスが入っていれば作られるので、指したファイルが後から消えても残る。そのまま進むと、ペインを開く段で初めて失敗する。
   * 引き取り（adopt）は外の claude を止めたあとに開くので、それでは元の会話を止めたまま終わる。だから起動する前にここで確かめる。
   * 止める、画面を読むといった既存の run への操作は、この確かめを通さない（panes()）。
   */
  private startPanes(): PaneOps {
    const panes = this.panes();
    const p = this.deps.muxPath?.();
    const issue = p ? toolPathIssue(p) : null;
    if (issue) {
      const label = msg('settings.label.tmuxPath');
      throw new RunError(400, issue.key === 'settings.path.notOnPath' ? msg(issue.key, { label, name: issue.name }) : msg(issue.key, { label, path: issue.path }));
    }
    return panes;
  }

  /**
   * この PC でセッションを生成できるかだけを確かめ、起動できなければ起動と同じ RunError で断る。何も書かない。
   * 引き継ぎ（sync/takeover.ts）はほかの PC の会話を停止してからこの PC で再開するので、頼む前に確かめる。
   * 確かめないと、他の PC を止めたあとで再開に失敗する（adopt が startPanes を止める前に通すのと同じ理由）。
   * 確かめる実行ファイルは会話のエージェントで決める。opencode の会話は、再開（resumeMaterialized）と同じく設定と opencode の有無を見て、claude は見ない。
   * claude の無い PC（opencode だけ入れた PC）でも opencode の会話を引き継げるようにするためである。
   * 会話を渡さないか、行が無ければ Claude として見る。
   */
  assertCanStart(sessionId?: string): void {
    const row = sessionId === undefined ? undefined : (this.db.prepare('select provider from sessions where id = ? and deleted_at is null').get(sessionId) as { provider: string } | undefined);
    const agent: AgentKind = isAgentKind(row?.provider) ? row.provider : DEFAULT_AGENT;
    if (agent === DEFAULT_AGENT) {
      this.startPanes();
      this.claudeBin();
      return;
    }
    if (!(this.deps.agentEnabled?.(agent) ?? false)) throw new RunError(400, agentMsg.disabled(agent));
    this.agentBin(agent);
    this.startPanes();
  }

  /**
   * claude の絶対パス。分からなければ起動そのものを断る。
   * tmux のペインは hangar の PATH を継ぐので、.app から起動したときは裸の `claude` を引けない。
   * 引けない名前をそのまま渡すと、応答は成功のままペインの中で 127 で落ち、
   * 利用者はターミナルを開くまで理由が分からない。だから渡す前にここで止める。
   */
  private claudeBin(): string {
    if (!this.deps.claudeBin) throw new RunError(400, msg('run.launch.claudeMissing', { label: msg('settings.label.claudePath') }));
    // npm で入れた古い Claude Code は Windows で claude.cmd になる。.cmd は cmd.exe 越しにしか起動できず、
    // 注入するシステムプロンプトのような改行や引用符を含む引数を安全に渡せない。
    if (needsShell(this.deps.claudeBin, this.deps.platform)) throw new RunError(400, msg('run.launch.claudeIsCmd', { label: msg('settings.label.claudePath') }));
    return this.deps.claudeBin;
  }

  /**
   * Claude Code 以外のエージェントの実行ファイル。見つからなければ起動そのものを断る。
   * Windows で npm の包み（opencode.cmd）が .exe に読み替えられずに到着したら、それも入口で断る（Claude の claudeIsCmd と同じ扱い）。
   * .cmd は tmux（psmux）から直に起動できず、そのまま渡すと serve を起動した後に TUI が EINVAL で落ち、理由が画面に出ないためである。
   */
  private agentBin(agent: AgentKind): string {
    const bin = this.deps.agentBin?.(agent) ?? null;
    if (!bin) throw new RunError(400, agentMsg.notFound(agent));
    if (needsShell(bin, this.deps.platform)) throw new RunError(400, agentMsg.launchFailed(agent, agentMsg.isCmd(agent, bin)));
    return bin;
  }

  private project(projectId: string): ProjectInfo {
    const r = this.db
      .prepare('select p.id, p.name, p.is_scratch, r.path, r.resolved from projects p left join project_roots r on r.project_id = p.id and r.device_id = ? and r.deleted_at is null where p.id = ? and p.deleted_at is null')
      .get(this.deps.deviceId, projectId) as { id: string; name: string; is_scratch: number; path: string | null; resolved: number | null } | undefined;
    if (!r) throw new RunError(404, msg('project.error.notFound'));
    // クイックセッションの DB の名前（クイックセッション）は内部のもので、画面と同じ辞書の名前で伝える。
    return { id: r.id, name: r.is_scratch === 1 ? this.tr('project.name.quick') : r.name, path: r.path, resolved: r.resolved === 1 };
  }

  private mcpUrl(sessionId: string): string {
    return `http://127.0.0.1:${this.deps.port}/mcp/s/${sessionId}`;
  }

  /**
   * 起動できるかを先に確かめる。行を作る前に呼ぶので、失敗しても孤児の行が残らない。
   * create は、cwd がまだ無く、確かめが通ったら作るとき（ほかの PC のクイックセッション、resumeTarget の createsFolder）。
   * 作るのは claude と tmux の確かめの後である。断ったときに空のフォルダを残さない。
   * mayCreate は、後で作るので無くてもよいが、ここでは作らないとき（アカウントの切り替えの、止める前の確かめ）。
   */
  private precheck(cwd: string, o: { create?: boolean; mayCreate?: boolean; agent?: AgentKind } = {}): PaneOps {
    if (!o.create && !o.mayCreate && !isDirectory(cwd)) throw new RunError(400, msg('run.launch.dirMissing', { path: cwd }));
    // claude の場所は Claude を起動するときだけ確かめる。ほかのエージェントの実行ファイルは、行を作る前に呼び手が確かめる（agentBin）。
    if ((o.agent ?? DEFAULT_AGENT) === DEFAULT_AGENT) this.claudeBin();
    const panes = this.startPanes();
    if (o.create) fs.mkdirSync(cwd, { recursive: true });
    return panes;
  }

  /**
   * 注入する指示。プロジェクトが無ければ「未分類」として cwd だけを書く。TODO には、利用者がまだ受け入れていない Claude の提案を入れない。
   * handoverFrom は、引き継ぎを判定する会話（再開ならその会話、フォークなら元の会話）。新しい会話では渡さない。
   * 直前の run がほかの PC なら引き継ぎの段を、プロジェクトを 2 台以上の PC で使っていれば弱い 1 文を足す（runs/handover.ts）。
   * 段（InjectionEntry）に分けて返し、どう渡すかは driver が決める（Claude は段をつないで --append-system-prompt に渡す）。
   */
  private injectionFor(projectId: string | null, cwd: string, handoverFrom?: string, agent: AgentKind = DEFAULT_AGENT, launchedBy?: unknown): InjectionEntry[] {
    const p = projectId ? this.project(projectId) : null;
    const todos = projectId ? (this.db.prepare('select id, text from todos where project_id = ? and done = 0 and suggested_at is null and deleted_at is null order by position limit 10').all(projectId) as { id: string; text: string }[]) : [];
    const handover = handoverFrom ? handoverFacts(this.db, { sessionId: handoverFrom, selfDeviceId: this.deps.deviceId, cwd }) : null;
    const deviceCount = projectId ? projectDeviceCount(this.db, projectId) : 0;
    // 人のいない起動元は、知っている値だけを読む。画面の POST /api/runs から知らない値が来ても、人の起動として扱う。
    const input = { projectName: p?.name ?? this.tr('project.name.uncategorized'), projectPath: cwd, todos, handover, deviceCount, ...(isLaunchedBy(launchedBy) ? { launchedBy } : {}) };
    const parts = this.deps.injection?.() ?? DEFAULT_INJECTION_PARTS;
    // opencode に足す量は設定の opencodeInjection で選ぶ（launch/injection.ts の renderOpencodeInjectionEntries）。
    if (agent === 'opencode') return renderOpencodeInjectionEntries(input, this.language(), parts, parts.opencode);
    // Codex に足す量は設定の codexInjection で選ぶ（launch/injection.ts の renderCodexInjectionEntries）。
    if (agent === 'codex') return renderCodexInjectionEntries(input, this.language(), parts, parts.codex);
    return renderInjectionEntries(input, this.language(), parts);
  }

  /**
   * 再開とフォークの作業ディレクトリ（runs/handover.ts の resumeTarget）。
   * 前の PC のパスは、この PC のプロジェクトの場所に読み替える。共有の行の sessions.cwd は書き換えない。
   * プロジェクトに属する会話で、この PC に場所が無いときは、起動する前に場所が無いと断る。
   * プロジェクトに属さない会話は今までどおり sessions.cwd を使い、無ければ precheck が断る。
   * ここではフォルダを作らない。ほかの PC のクイックセッションの quick-sessions の下のフォルダは、起動の確かめ（precheck）が通ってから作る。
   */
  private cwdFor(s: SessionRow): ResumeTarget {
    const local = resumeTarget(this.db, this.deps.deviceId, s);
    if (local) return local;
    if (s.project_id) throw new RunError(400, msg('run.launch.projectDirMissing'));
    return { path: s.cwd, createsFolder: false };
  }

  /**
   * 「この PC で再開」が本文を写す前に呼ぶ。この PC で起動できない会話なら、写す前に断る。
   * 無いセッションはここでは断らずに null を返す。コピーの側が「トランスクリプトがありません」で断る。
   */
  resumeCwdOf(sessionId: string): string | null {
    const s = this.db.prepare('select * from sessions where id = ? and deleted_at is null').get(sessionId) as SessionRow | undefined;
    // 確かめるだけなので、クイックセッションのフォルダはまだ作らない。コピーに失敗したときに空のフォルダを残さないためである。
    return s ? this.cwdFor(s).path : null;
  }

  /**
   * 下ごしらえの要る driver（opencode）の会話を「この PC で再開」するとき、ほかの PC の本文を取り込む前に呼ぶ（sync/opencodeResume.ts）。
   * 再開（resumeMaterialized）と同じ理由（設定が切、動いている run、実行ファイルが無い、場所が無い）で断り、通れば再開する場所を返す。
   * opencode の import は無い場所を断るので、ほかの PC のクイックセッションのフォルダはここで作る。serve は起動しない。
   */
  prepareResumeDir(sessionId: string): string {
    const s = this.session(sessionId);
    const agent = this.agentOf(s).kind;
    if (!(this.deps.agentEnabled?.(agent) ?? false)) throw new RunError(400, agentMsg.disabled(agent));
    if (aliveRunForSession(this.db, s.id, this.deps.deviceId, this.now())) throw new RunError(409, msg('run.error.sessionRunning'));
    if (!this.deps.agentBin?.(agent)) throw new RunError(400, agentMsg.notFound(agent));
    const { path: cwd, createsFolder } = this.cwdFor(s);
    this.precheck(cwd, { agent, create: createsFolder });
    return cwd;
  }

  /**
   * --add-dir に渡す値を整える。
   * --add-dir は可変長オプションなので、`-` で始まる値はそのまま claude のフラグとして食われる。
   * `addDirs: ["--dangerously-skip-permissions"]` のような指定を通さない。
   */
  private addDirs(params: LaunchParams): string[] {
    const dirs = (params.addDirs ?? []).map((d) => d.trim()).filter(Boolean);
    for (const d of dirs) if (d.startsWith('-')) throw new RunError(400, msg('run.launch.addDirDash', { dir: d }));
    return dirs;
  }

  /**
   * claude に足す `--remote-control` の名前。足さないときは null。
   * 足してよいかは、起動するアカウントと、そのアカウントのディレクトリを足した後の環境で決める（deps.remoteControl）。
   * 利用者がターミナルで自分の引数に付けているとき（--remote-control、--rc）と、対話でない起動（-p、--print）では足さない。
   */
  private remoteControlFor(rc: RemoteControlAsk | undefined, o: { projectId: string | null; name?: string; prompt?: string; handoverFrom?: string }): string | null {
    if (!rc || !this.deps.remoteControl) return null;
    if (rc.userArgs?.some((a) => a === '--remote-control' || a.startsWith('--remote-control=') || a === '--rc' || a.startsWith('--rc=') || a === '-p' || a === '--print')) { console.log('[runs] launching without --remote-control (user-args)'); return null; }
    // launch() と同じ決め方で、利用者が自分で付けたディレクトリ（rc.env）があればそれを優先する。未登録のディレクトリは認証を知れないので足さない。
    const own = rc.env?.CLAUDE_CONFIG_DIR;
    const account = own ? this.accounts.byDir(own) : rc.account;
    if (own && !account) { console.log('[runs] launching without --remote-control (unregistered-config-dir)'); return null; }
    const env = { ...this.accounts.envFor(own ? null : account), ...rc.env };
    if (!this.deps.remoteControl({ account, env })) return null;
    return remoteControlName({ name: o.name ?? (o.handoverFrom ? sessionTitleOf(this.db, o.handoverFrom) ?? undefined : undefined), prompt: o.prompt, projectName: o.projectId ? this.project(o.projectId).name : null });
  }

  /**
   * 添付のある初期プロンプトなら、添付の置き場（hangar の home の drops）を readDirs として返す。
   * 利用者が addDirs で同じディレクトリを渡していれば、重ねない（--add-dir のまま渡る）。
   */
  private dropsReadDirs(prompt: string | undefined, addDirs: string[] | undefined): { readDirs?: string[] } {
    const dropsDir = path.join(this.deps.home, 'drops');
    return promptMentionsDrops(prompt, dropsDir) && !addDirs?.includes(dropsDir) ? { readDirs: [dropsDir] } : {};
  }

  /**
   * 起動するものの指定（agent/types.ts の LaunchSpec）のうち、環境を除いた部分。環境はアカウントを決めた後に launch が足す。
   * エージェントに渡すのは本体のトークンではなく、この run 専用の秘密である。
   * 本体のトークンを渡すと、claude は自分の設定ファイルを読んで共通の /mcp と /api に回れる。
   * 秘密をどう渡すか（Claude は 0600 のファイルに置き、パスだけを argv に載せる）は driver が決める。
   */
  private baseInput(sessionId: string, projectId: string | null, cwd: string, params: LaunchParams, handoverFrom?: string, rc?: RemoteControlAsk, agent: AgentKind = DEFAULT_AGENT): Omit<LaunchSpec, 'env'> {
    const s = (v: string | undefined) => (v && v.trim() ? v.trim() : undefined);
    const secret = issueMcpSecret(this.db, sessionId, this.now());
    const claude = agent === DEFAULT_AGENT;
    const orch = this.orchestratorOf(sessionId);
    if (orch) {
      // 統括は、起動するたび（新しい起動も再開も）に同じ指定にする。プロジェクトの段は足さず、手を動かすツールは禁じ、Remote Control は付けない。
      // 手を動かすツールの禁じ方はエージェントで違う。Claude は run の settings の permissions、Codex は sandbox を read-only にし、承認を never にして昇格も求められなくする（hangar の MCP のツールは承認なしで通る）。
      // opencode は、全部を断って hangar の MCP のツールだけを通す規則を、serve の設定と会話の permissions に重ねる（handsOff）。effort と agent（mode）は渡さない。
      const opencode = agent === 'opencode';
      return {
        cwd,
        hangarSessionId: sessionId,
        mcp: { url: this.mcpUrl(sessionId), secret },
        instructions: this.orchestratorRole(),
        name: s(params.name),
        model: s(orch.model),
        effort: opencode ? undefined : s(orch.effort),
        remoteControl: null,
        ...(claude
          ? { mode: 'default', permissions: { allow: [...ORCHESTRATOR_PERMISSIONS.allow], deny: [...ORCHESTRATOR_PERMISSIONS.deny] } }
          : opencode
            ? { autoApprove: false, handsOff: true }
            : { mode: 'read-only' satisfies CodexPermission, autoApprove: false, noEscalation: true }),
      };
    }
    return {
      cwd,
      hangarSessionId: sessionId,
      mcp: { url: this.mcpUrl(sessionId), secret },
      instructions: this.injectionFor(projectId, cwd, handoverFrom, agent, params.launchedBy),
      name: s(params.name),
      prompt: s(params.prompt),
      model: s(params.model),
      effort: s(params.effort),
      // Claude は権限のモード（--permission-mode）、Codex は権限の 3 段（read-only、auto、full-access）、opencode はエージェント（build、plan など）。
      mode: claude || this.agents.of(agent).caps.permissionMode ? s(params.permissionMode) : s(params.mode),
      ...(claude ? {} : { autoApprove: params.autoApprove === true }),
      worktree: s(params.worktree),
      addDirs: this.addDirs(params),
      remoteControl: this.remoteControlFor(rc, { projectId, name: s(params.name), prompt: s(params.prompt), handoverFrom }),
    };
  }

  /** 統括に渡す役の文（言語と、設定の口調を足したもの）。 */
  private orchestratorRole(): InjectionEntry[] {
    return orchestratorInstructions(this.language(), this.deps.orchestratorPersona?.() ?? null);
  }

  /**
   * 今の役の文の版（文の sha256 の先頭 16 桁）。統括の run を起動するたびに runs.launch_params の roleHash に記録する。
   * keeper（orchestrator/keeper.ts）は、動いている統括の版がこれと違えば、手すきのときに同じ会話を再開し直す（docs/design.md「統括」の役の文）。
   */
  orchestratorRoleHash(): string {
    const text = this.orchestratorRole().map((e) => `${e.key}\n${e.text}`).join('\n');
    return createHash('sha256').update(text).digest('hex').slice(0, 16);
  }

  /** その run を起動したときの役の文の版。統括でない run と、この記録より前の run は null。 */
  roleHashOf(runId: string): string | null {
    const row = this.db.prepare('select launch_params from runs where id = ?').get(runId) as { launch_params: string | null } | undefined;
    try {
      const h = (JSON.parse(row?.launch_params ?? 'null') as { roleHash?: unknown } | null)?.roleHash;
      return typeof h === 'string' && h !== '' ? h : null;
    } catch { return null; }
  }

  /** 統括として起動する会話か。起動している最中の会話と、設定の sessionId の会話。 */
  private orchestratorOf(sessionId: string): OrchestratorSetting | null {
    const o = this.deps.orchestrator?.();
    if (!o) return null;
    return this.orchestrating.has(sessionId) || o.sessionId === sessionId ? o : null;
  }

  /**
   * 統括の会話を新しく生成する（docs/design.md「統括」）。
   * cwd は hangar のディレクトリの下の専用のディレクトリで、プロジェクトには属さない。
   * account は設定のアカウントの id で、省けばいまのアカウント。
   * 起動の指定（モデル、effort、役の文、permissions）は baseInput が統括として足す。設定の sessionId に書くのは呼び手（OrchestratorKeeper）である。
   * agent は統括を生成するエージェントで、省けば Claude Code。Claude Code は今までどおり同期で返す。
   * Codex は会話の ID を先に決めないので、一般の起動と同じ下ごしらえ（startMaterialized）を待つ Promise を返す。
   */
  startOrchestrator(o?: { account?: string; agent?: typeof DEFAULT_AGENT }): LaunchResult;
  startOrchestrator(o: { account?: string; agent?: AgentKind }): LaunchResult | Promise<LaunchResult>;
  startOrchestrator(o: { account?: string; agent?: AgentKind } = {}): LaunchResult | Promise<LaunchResult> {
    if (!this.deps.orchestrator) throw new Error('orchestrator is not configured');
    const agent = o.agent ?? DEFAULT_AGENT;
    if (agent !== DEFAULT_AGENT) {
      if (agent !== 'codex' && agent !== 'opencode') return Promise.reject(new RunError(400, agentMsg.actionUnsupported(agent)));
      const cwd = orchestratorCwd(this.deps.home);
      // opencode にはアカウントが無いので、渡されても捨てる（startMaterialized は Claude だけの指定として断るため）。
      const account = agent === 'codex' && o.account !== undefined ? { account: o.account } : {};
      return this.startMaterialized(agent, { name: ORCHESTRATOR_NAME, ...account }, { cwd, orchestrator: true });
    }
    const account = this.accounts.resolve(o.account);
    this.accounts.envFor(account);
    const cwd = orchestratorCwd(this.deps.home);
    fs.mkdirSync(cwd, { recursive: true });
    this.precheck(cwd);
    const driver = this.agents.of(DEFAULT_AGENT);
    const sessionUuid = this.newSessionId(driver);
    const sessionId = ensureSession(this.db, sessionUuid, cwd, this.deps.deviceId);
    const now = this.now();
    const cur = this.db.prepare('select * from sessions where id = ?').get(sessionId) as Record<string, unknown>;
    upsertShared(this.db, 'sessions', { ...cur, project_id: null, started_at: now, last_activity_at: now }, this.deps.deviceId);
    setSessionName(this.db, this.deps.deviceId, sessionId, ORCHESTRATOR_NAME);
    this.orchestrating.add(sessionId);
    const params: LaunchParams = { name: ORCHESTRATOR_NAME };
    const base = this.baseInput(sessionId, null, cwd, params, undefined, { account });
    const bin = this.claudeBin();
    return this.launch({ sessionId, cwd, kind: 'start', plan: (env) => driver.launch.plan(bin, { kind: 'start', id: sessionUuid }, { ...base, env }), params, account });
  }

  /** そのセッションの driver。sessions.provider の値で引く。 */
  private agentOf(s: SessionRow): AgentDriver {
    return this.agents.of(s.provider);
  }

  /** 動いている run の会話を、前の hangar から引き継いだ裏のプロセスにつなぎ直す（agent/types.ts の reattach）。つなげなければ偽。 */
  private reattach(run: RunDto): boolean {
    const s = this.db.prepare('select provider, provider_session_id, cwd from sessions where id = ?').get(run.sessionId) as { provider: string; provider_session_id: string; cwd: string } | undefined;
    if (!s) return false;
    try {
      return this.agents.of(s.provider).launch.reattach?.({ sessionId: run.sessionId, providerSessionId: s.provider_session_id, cwd: s.cwd }) ?? false;
    } catch (e) {
      console.error('[runs] could not reattach to the backing process', e instanceof Error ? e.message : e);
      return false;
    }
  }

  /** その provider の画面が、hangar が持つ裏のプロセス（opencode の serve）につながっているか（agent/types.ts の servedByHangar）。知らない provider は偽。 */
  private servedByHangar(provider: string): boolean {
    try {
      return this.agents.of(provider).launch.servedByHangar === true;
    } catch {
      return false;
    }
  }

  /**
   * Claude にしか無い操作（フォーク、attach、引き取り、アカウントの切り替え）を、そのエージェントが持たなければ入口で断る（driver の caps）。
   * 'resume' は同期の再開（resume）の口で、Claude だけにする。opencode の再開は serve を再起動するのを待つので、非同期の resumeWith（resumeMaterialized）が受ける。
   * 同期の再開を使うターミナルの包み方と「この PC で再開」は、opencode の会話では断ったままにする。
   */
  private assertCan(s: SessionRow, what: keyof AgentDriver['caps'] | 'resume'): void {
    const d = this.agentOf(s);
    const ok = what === 'resume' ? d.kind === DEFAULT_AGENT : d.caps[what];
    if (!ok) throw new RunError(400, agentMsg.actionUnsupported(d.kind));
  }

  /** 起動する前に新しい会話の ID を決める。ID を後で知る driver は、起動を async にするまで受けない。 */
  private newSessionId(driver: AgentDriver): string {
    if (!driver.launch.newSessionId) throw new Error(`agent ${driver.kind} cannot choose a session id before launch`);
    return driver.launch.newSessionId();
  }

  /**
   * run の行を作り、tmux セッションでエージェントを起動する。失敗したら run を閉じて 400 を投げる。
   * plan は、アカウントのディレクトリを足した後の環境を受けて、driver が組み立てた起動（agent/types.ts の LaunchPlan）を返す。
   */
  private launch(o: { sessionId: string; cwd: string; kind: RunKind; plan: (env: Record<string, string>) => LaunchPlan; params: LaunchParams; env?: Record<string, string>; account?: Account | null; /** cwd がまだ無く、確かめが通ったら作る（precheck の create）。 */ createFolder?: boolean; /** 起動するエージェント。省けば Claude Code。 */ agent?: AgentKind }): LaunchResult {
    const agent = o.agent ?? DEFAULT_AGENT;
    // フォルダを作るのは確かめの後で、信頼を書く（trustFolder）より前である。作ったフォルダに信頼を書く。
    const panes = this.precheck(o.cwd, { create: o.createFolder, agent });
    // 利用者が自分で付けた CLAUDE_CONFIG_DIR（o.env）は、アカウントのディレクトリで上書きしない。
    // そのディレクトリが登録済みならそのアカウントとして、未登録なら何も記録しない。呼び手が別のアカウントを渡していても、実際に動くディレクトリに合わせる。
    const own = o.env?.CLAUDE_CONFIG_DIR;
    const account = own ? this.accounts.byDir(own) : o.account ?? null;
    const env = { ...this.accounts.envFor(own ? null : account, agent), ...o.env };
    const params: LaunchParams = account ? { ...o.params, account: account.id } : o.params;
    const runId = newId();
    const tmuxName = `hangar-${runTmuxId(runId)}`;
    const wrapper = ensureWrapperScript(this.deps.home);
    const log = runLogPath(this.deps.home, runId);
    // tmux サーバの全体の環境に残った Claude Code の印と hangar の受け渡しの変数は、どの起動でも外す（launch/env.ts）。
    // 何を外すかは driver が決める（plan.unset）。
    const plan = o.plan(env);
    // 秘密の変数は argv にも tmux の環境にも載せない。run ごとの 0600 のファイルに書き、場所だけを包みに渡す（launch/secretEnv.ts）。
    const secretEnvFile = plan.secretEnv && Object.keys(plan.secretEnv).length > 0 ? secretEnvPath(this.deps.home, runId) : undefined;
    // 最初の指示や注入の文で長くなった起動は、引数をファイルで包みに渡す。tmux は長いコマンドを「command too long」で断る（#817）。
    const inline = runCommand({ runId, wrapper, log, command: plan.argv, unset: plan.unset, secretEnvFile });
    const argvFile = commandBytes(inline.command) > ARGV_INLINE_MAX ? argvFilePath(this.deps.home, runId) : undefined;
    const wrapped = argvFile ? runCommand({ runId, wrapper, log, command: plan.argv, unset: plan.unset, secretEnvFile, argvFile }) : inline;
    // クイックセッションのディレクトリと、同意を得た作業フォルダでは、信頼の確認を出さずに始められるよう、起動するアカウントの設定に前もって書く。
    // 書けなくても（Claude Code がロックを握っている、設定が壊れているなど）起動は止めない。そのときは claude がいつもどおり確認を出す。
    try {
      // 信頼は Claude の .claude.json に書くものなので、ほかのエージェントでは書かない。
      if (agent === DEFAULT_AGENT) this.deps.trustFolder?.(env.CLAUDE_CONFIG_DIR || null, o.cwd, (o.params.addDirs ?? []).map((d) => d.trim()).filter(Boolean));
    } catch (e) {
      console.error('[runs] フォルダの信頼を書けませんでした', e instanceof Error ? e.message : e);
    }
    const now = this.now();
    // 統括の run には、渡した役の文の版を添える（keeper が古い役の文のまま動いている統括を見分ける）。
    const stored = this.orchestratorOf(o.sessionId) ? { ...params, roleHash: this.orchestratorRoleHash() } : params;
    upsertShared(this.db, 'runs', { id: runId, session_id: o.sessionId, device_id: this.deps.deviceId, kind: o.kind, tmux_name: tmuxName, pid: null, launch_params: JSON.stringify(stored), started_at: now, ended_at: null, end_reason: null, heartbeat_at: now }, this.deps.deviceId);
    try {
      if (secretEnvFile) writeSecretEnv(this.deps.home, runId, plan.secretEnv!, this.deps.platform);
      if (argvFile) writeArgvFile(this.deps.home, runId, plan.argv, this.deps.platform);
      panes.open({ name: tmuxName, cwd: o.cwd, command: wrapped.command, env: withUtf8Locale({ ...env, ...plan.env, ...wrapped.env }) });
      // ターミナルからこの run につなぐ人のための設定。サーバ全体の設定なので、サーバが起き直した後にも効くよう起動のたびに確かめる。
      panes.prepareForOutsideTerminals();
    } catch (e) {
      this.end(runId, 'exited');
      throw new RunError(400, msg('run.launch.tmuxFailed', { reason: this.safeError(e) }));
    }
    // ログは run ごとに増えるので、起動のついでに古いものを落とす。
    // 動いている run のログは残す。書いている途中のログを消すと、その run の記録が切れる。
    const alive = listAliveRuns(this.db, this.deps.deviceId);
    try {
      pruneRunLogs(this.deps.home, alive.map((r) => r.id));
    } catch (e) {
      console.error('[runs] ログの掃除に失敗しました', e instanceof Error ? e.message : e);
    }
    // 異常終了などで消し損ねた MCP の設定と秘密を、ここで検出する。中に鍵が入っているので残さない。
    this.pruneMcpConfigs(alive.map((r) => r.sessionId));
    this.pruneSecretEnvs(alive.map((r) => r.id));
    const result: LaunchResult = { run: getRun(this.db, runId)!, sessionId: o.sessionId, tabs: listTabs(this.db, runId) };
    if (plan.watchRemoteUrl) this.watchRemoteUrl(runId, o.sessionId, tmuxName, panes);
    if (agent === DEFAULT_AGENT) {
      this.watchTrust(runId, o.sessionId, o.cwd, tmuxName, panes);
      this.watchLoginEnter(runId, o.sessionId, tmuxName, panes);
      if (this.accountMoves.delete(o.sessionId)) this.watchOwner(runId, o.sessionId, tmuxName, panes);
    }
    this.emit('runStarted', result);
    return result;
  }

  /**
   * --remote-control で起動した run の画面を読み、Remote Control の URL を検出する（mobile/remoteUrl.ts）。
   * claude は URL を見出しに出すだけで、ほかに取り出す口が無い。検出できたら run_remote_urls に書き、remoteUrl で知らせる。
   * 起動から 60 秒で諦め、run が終わったら止める。
   */
  private watchRemoteUrl(runId: string, sessionId: string, tmuxName: string, panes: PaneOps): void {
    const timers = this.deps.timers ?? { setInterval, clearInterval };
    const stop = watchRemoteUrl({
      capture: () => panes.captureUnwrapped?.(tmuxName) ?? { text: panes.capture(tmuxName), width: null },
      onFound: (url) => {
        this.remoteWatches.delete(runId);
        try {
          saveRemoteUrl(this.db, sessionId, url, this.now());
        } catch (e) {
          console.error('[runs] could not keep the Remote Control URL', e instanceof Error ? e.message : e);
          return;
        }
        this.emit('remoteUrl', { runId, sessionId, url });
      },
      timers,
    });
    this.remoteWatches.set(runId, stop);
  }

  /**
   * 起動した claude が会話の前に出す「フォルダの信頼」の確認を監視する（runs/folderTrust.ts）。
   * claude は確認に答えるまで登録も本文も作らず、live が無いまま止まって見える。
   * 登録が現れるまで画面を読み、確認が出ている間、その会話を入力待ち（FolderTrust）として実行中の一覧へ載せる。
   * 登録が現れるか run が終わったら止める。
   */
  private watchTrust(runId: string, sessionId: string, cwd: string, tmuxName: string, panes: PaneOps): void {
    const trustLive = this.deps.trustLive;
    if (!trustLive) return;
    const s = this.db.prepare('select provider_session_id from sessions where id = ?').get(sessionId) as { provider_session_id: string } | undefined;
    if (!s) return;
    const psid = s.provider_session_id;
    const timers = this.deps.timers ?? { setInterval, clearInterval };
    const stop = watchTrustDialog({
      capture: () => panes.capture(tmuxName),
      registered: () => this.deps.claude.live.current().some((l) => l.sessionId === psid),
      onDialog: (d) => {
        if (d === null) trustLive.clear(psid);
        else trustLive.set(psid, { cwd, path: d.path });
      },
      timers,
    });
    this.trustWatches.set(runId, { stop, providerSessionId: psid });
  }

  /**
   * 対話の /login は、成功しても「Press Enter to continue」で Enter を待ち、その間は入力待ち（other）で止まる。
   * 起動の prompt も予約の送信（waiting では渡さない）も流れないので、入力待ち（other）の間だけ画面を読み、この画面なら Enter を 1 回送る。
   * カードからのログインでも、端末で直接ログインしても同じ。tmux が無い構成では何もしない。
   */
  private watchLoginEnter(runId: string, sessionId: string, tmuxName: string, panes: PaneOps): void {
    if (this.loginWatches.has(runId)) return;
    const s = this.db.prepare('select provider_session_id from sessions where id = ?').get(sessionId) as { provider_session_id: string } | undefined;
    if (!s) return;
    const psid = s.provider_session_id;
    const timers = this.deps.timers ?? { setInterval, clearInterval };
    const stop = watchLoginSuccess({
      capture: () => panes.capture(tmuxName),
      active: () => this.deps.claude.live.current().some((l) => l.sessionId === psid && l.status === 'waiting' && l.waitingFor === 'other'),
      onSuccess: () => { try { panes.sendKey(tmuxName, 'enter'); } catch (e) { console.error('[runs] could not confirm the login screen', e instanceof Error ? e.message : e); } },
      timers,
    });
    this.loginWatches.set(runId, stop);
  }

  /**
   * アカウントを切り替えて再開すると、Claude Code（2.1.336 以降）は会話の前に「This session belongs to another account」で止まる。
   * 切り替えは利用者が hangar の確認で選んだので、同じ ID のまま続ける選択肢を、無ければ写して続ける選択肢を選ぶ（runs/sessionOwner.ts）。
   * 写すと会話は新しい ID の本文で続く。claude の登録（この run の pid）の sessionId が変わったら、会話の行をその ID へつなぎ替える（indexer/continuedIn.ts）。
   */
  private watchOwner(runId: string, sessionId: string, tmuxName: string, panes: PaneOps): void {
    if (this.ownerWatches.has(runId)) return;
    const s = this.db.prepare('select provider_session_id from sessions where id = ?').get(sessionId) as { provider_session_id: string } | undefined;
    if (!s) return;
    const from = s.provider_session_id;
    const pidOf = this.db.prepare('select pid from runs where id = ?');
    const stop = watchSessionOwner({
      capture: () => panes.capture(tmuxName),
      keys: (keys) => {
        try { for (const k of keys) panes.sendKey(tmuxName, k); } catch (e) { console.error('[runs] could not answer the session owner question', e instanceof Error ? e.message : e); }
      },
      movedTo: () => {
        const pid = (pidOf.get(runId) as { pid: number | null } | undefined)?.pid;
        if (!pid) return null;
        const l = this.deps.claude.live.current().find((x) => x.pid === pid);
        return l && l.sessionId !== from ? l.sessionId : null;
      },
      onMoved: (to) => {
        this.ownerWatches.delete(runId);
        if (continueSession(this.db, { sessionId, provider: DEFAULT_AGENT, from, to, deviceId: this.deps.deviceId })) this.emit('sessionRekeyed', { sessionId, from, to });
      },
      timers: this.deps.timers ?? { setInterval, clearInterval },
    });
    this.ownerWatches.set(runId, stop);
  }

  /** run を終了として閉じる。すでに閉じていれば何もしない。 */
  private end(runId: string, reason: EndReason): RunDto | null {
    const row = this.db.prepare('select * from runs where id = ? and deleted_at is null').get(runId) as Record<string, unknown> | undefined;
    if (!row || row.ended_at !== null) return null;
    // 終わった run に live_status を残さない。他の PC の読み手が、終わった run を作業中と読まないようにする。
    upsertShared(this.db, 'runs', { ...row, ended_at: this.now(), end_reason: reason, live_status: null, live_reason: null, live_aside: null, live_at: null }, this.deps.deviceId);
    this.liveShare.forget(runId);
    this.parking.delete(runId);
    this.misses.delete(runId);
    this.wrapperPids.delete(runId);
    this.watchedWrappers.delete(runId);
    this.wrappersGone.delete(runId);
    this.remoteWatches.get(runId)?.();
    this.remoteWatches.delete(runId);
    const trust = this.trustWatches.get(runId);
    if (trust) { trust.stop(); this.deps.trustLive?.clear(trust.providerSessionId); this.trustWatches.delete(runId); }
    this.loginWatches.get(runId)?.();
    this.loginWatches.delete(runId);
    this.ownerWatches.get(runId)?.();
    this.ownerWatches.delete(runId);
    const run = getRun(this.db, runId)!;
    // claude はもう居ない。秘密の入った設定ファイルを残さず、秘密そのものも無効にする。
    // ただし、その会話がバックグラウンドのジョブとして動き続けているなら残す（/bg で移った claude は、この run が閉じても同じ設定と鍵で動く）。
    if (!this.hasUnfinishedJob(run.sessionId)) {
      removeMcpConfig(this.deps.home, run.sessionId);
      revokeMcpSecret(this.db, run.sessionId);
    }
    // 包みが読む前に終わった run の秘密の環境も残さない。
    removeSecretEnv(this.deps.home, runId);
    // 画面が閉じた（exited、lost）なら、エージェントの側の後始末を driver に頼む（opencode は作業を interrupt し serve を止める。Claude は何もしない）。
    // killed と parked は、止めにいった kill と park が先に release を呼んでいるので、ここでは呼ばない（run 1 つの終わりにつき 1 回）。
    if (reason === 'exited' || reason === 'lost') this.release(run.sessionId, 'tui-gone');
    this.pruneEmptySession(run);
    this.emit('runEnded', run);
    return run;
  }

  /**
   * 起動に失敗した新規セッションの行を消す。
   * claude 自体が起動できないと（フラグ違い、モデル名違い、インストール破損）本文は永久に生まれず、
   * 名前も本文も無いセッションが一覧の先頭に残る。再開もフォークもできず、消す道も無い。
   * 消すのは、この run が新規の start で、本文がどこにも無く、開いたシェルタブも他の run も無いときだけにする。
   */
  private pruneEmptySession(run: RunDto): void {
    if (run.kind !== 'start') return;
    const s = this.db.prepare('select provider, provider_session_id, cwd from sessions where id = ?').get(run.sessionId) as { provider: string; provider_session_id: string; cwd: string } | undefined;
    if (!s) return;
    // 本文の有無をファイルで確かめられるのは Claude だけである。opencode の本文を写すのは段 B5 で、それまでは消さない（起動に失敗した行は startMaterialized が消す）。
    if (s.provider !== DEFAULT_AGENT) return;
    // 開いたシェルタブが残っているなら、そのシェルは tmux の上でまだ動いている。
    // セッションを消すと、UI から到達も停止もできないシェルになる。
    const openTab = this.db.prepare('select 1 from run_tabs where run_id = ? and closed_at is null and deleted_at is null limit 1').get(run.id);
    if (openTab) return;
    const indexed = this.db.prepare('select 1 from transcript_files where session_id = ? limit 1').get(run.sessionId);
    // 索引はファイルに遅れて付くので、DB だけでは「本文が無い」と決められない。
    // 書かれた直後に run が終わった本文まで消すと、jsonl が残っていてもこの行は二度と戻らない。
    // claudeDir を読めなかったときも、本文が無いとは言えないので見送る。
    if (indexed || hasTranscriptFile(this.deps.claudeDir, s.provider_session_id, s.cwd) !== false) return;
    const other = this.db.prepare('select 1 from runs where session_id = ? and id <> ? and deleted_at is null limit 1').get(run.sessionId, run.id);
    if (other) return;
    softDeleteShared(this.db, 'sessions', run.sessionId, this.deps.deviceId);
  }

  /**
   * 起動の途中で落ちて残った、仮の ID（pending:…）のままの行を片付ける。
   * 仮の ID は、準備中、起動中、画面をつないだ後の ID 待ちの 3 つの段で使う。どの段でも、起動が成功すれば run が生きるか、本当の ID に替わる。
   * 長く経っても run が 1 本も無く、仮の ID のままなら、準備の途中でサーバが落ちたか、画面を開く前に失敗したものである。
   * run が終わったあとに仮の ID のまま残った行（最初の入力の前に終わった Codex の会話）は、終了の通知カードを出すので消さない。
   * 本文は生まれていないので、行を消す。1 分に 1 回だけ見る。
   */
  sweepStalePending(): void {
    const now = this.now();
    if (now - this.lastPendingSweep < PENDING_SWEEP_MS) return;
    this.lastPendingSweep = now;
    const rows = this.db.prepare(`select s.id from sessions s where s.deleted_at is null and s.provider_session_id like 'pending:%' and s.home_device = ? and s.started_at < ?
      and not exists (select 1 from runs r where r.session_id = s.id and r.deleted_at is null)`).all(this.deps.deviceId, now - PENDING_STALE_MS) as { id: string }[];
    for (const { id } of rows) {
      revokeMcpSecret(this.db, id);
      softDeleteShared(this.db, 'sessions', id, this.deps.deviceId);
    }
  }

  /** そのエージェントを起動してよいか。Claude Code はいつでも起動できる。MCP の create_session が start の前に断るために読む。 */
  agentEnabled(kind: AgentKind): boolean {
    return kind === DEFAULT_AGENT || (this.deps.agentEnabled?.(kind) ?? false);
  }

  /**
   * 新しいセッションを生成する。検査をすべて先に済ませてから行を作る。
   * agent を省けば Claude Code で起動する。ID を先に決めない driver（opencode）は、下ごしらえ（materialize）を待つので非同期である。
   */
  async start(params: LaunchParams, hooks: LaunchHooks = {}): Promise<LaunchResult> {
    const agent = this.agentKindOf(params.agent);
    // 「この会話の続きから」。元の会話のプロジェクトと cwd で分岐して起動する（Claude Code だけ）。
    if (params.fork !== undefined) {
      if (agent !== DEFAULT_AGENT) throw new RunError(400, msg('run.agent.forkClaudeOnly'));
      return this.fork(params.fork, params);
    }
    const r = agent === DEFAULT_AGENT ? await this.startClaude(params) : await this.startMaterialized(agent, params, undefined, hooks);
    if (!params.scratch && params.projectId) this.unarchive(params.projectId);
    return r;
  }

  /**
   * Archived のプロジェクトで会話を始めたら Active に戻す（新規ダイアログは Archived を検索で出す）。
   * 始めた会話のプロジェクトが一覧から隠れたままにならないようにする。フォルダの登録し直し（projects/create.ts）と同じ扱いである。
   */
  private unarchive(projectId: string): void {
    const row = this.db.prepare("select * from projects where id = ? and status = 'archived' and deleted_at is null").get(projectId) as Record<string, unknown> | undefined;
    if (row) upsertShared(this.db, 'projects', { ...row, status: 'active' }, this.deps.deviceId);
  }

  private hasDriver(kind: AgentKind): boolean {
    try {
      this.agents.of(kind);
      return true;
    } catch {
      return false;
    }
  }

  /** 起動の指定の agent を確かめる。省けば Claude Code、知らない値は 400 で断る。 */
  private agentKindOf(raw: unknown): AgentKind {
    if (raw === undefined || raw === null || raw === DEFAULT_AGENT) return DEFAULT_AGENT;
    // driver がまだ無い Codex は、知らないエージェントと同じに断る（段 B の後続で driver を足すまで）。
    if (isAgentKind(raw)) {
      if (!this.hasDriver(raw)) throw new RunError(400, msg('run.agent.unknown', { agent: raw }));
      return raw;
    }
    throw new RunError(400, msg('run.agent.unknown', { agent: String(raw).slice(0, 40) }));
  }

  /** 起動の作業の場所。クイックセッションは使い捨てのディレクトリを作り、ほかはプロジェクトの場所（か、その下の cwd）にする。 */
  private startTarget(params: LaunchParams): { project: ProjectInfo; cwd: string } {
    // クイックセッションは使い捨てのディレクトリを作り、擬似プロジェクトに属させる。
    // projectId が一緒に来ていても scratch を優先する。
    const p = params.scratch ? this.scratchProject() : this.namedProject(params.projectId);
    if (!p.path || !p.resolved) throw new RunError(400, msg('run.launch.projectDirMissing'));
    // 作業の場所（cwd）は、プロジェクトの場所の下のフォルダから始めるときに来る。クイックセッションでは使わない。
    // 外を許すと、そのプロジェクトのセッションがプロジェクトの外で動き、紐づけ（場所の最長一致）とも食い違うので断る。
    const sub = params.scratch ? null : this.workDir(p.path, params.cwd);
    // クイックセッションのディレクトリは precheck より先に作る。precheck は cwd が実在するかを見るためである。
    const cwd = params.scratch ? newScratchDir(this.deps.home, new Date(this.now())) : sub ?? p.path;
    return { project: p, cwd };
  }

  /**
   * ID を先に決めない driver（opencode）で新しい会話を生成する（docs/design.md「opencode の起動」）。
   * 1. 設定、実行ファイル、Claude だけの指定、作業の場所、画面の口を、行を作る前に確かめる。
   * 2. 会話の ID がまだ無いので、仮の ID（pending:…）で sessions の行を作る。MCP の秘密と URL は hangar の会話の ID で決まるので、先に要る。
   * 3. driver の materialize（serve、ID なしの作成、追記、MCP の接続）を待ち、返った ID を行に書く。
   * 4. その ID で TUI を tmux の中に起動する。
   * 下ごしらえか画面で失敗したら、serve を止め、仮の行と秘密を消して 400 で断る。
   * from は外のターミナルからの起動（startOpencodeFromTerminal）で、その作業ディレクトリで起動し、プロジェクトは場所の最長一致で紐づける（無ければ未分類）。
   */
  private async startMaterialized(agent: AgentKind, params: LaunchParams, from?: { cwd: string; /** 統括として起動する（startOrchestrator）。cwd を作り、プロジェクトに属させず、baseInput が統括の指定にする。 */ orchestrator?: boolean }, hooks: LaunchHooks = {}): Promise<LaunchResult> {
    const driver = this.agents.of(agent);
    if (!(this.deps.agentEnabled?.(agent) ?? false)) throw new RunError(400, agentMsg.disabled(agent));
    if (!driver.launch.materialize) throw new Error(`agent ${agent} cannot launch without choosing a session id`);
    // Claude だけの指定は黙って捨てずに断る（画面の通知カードは出さないので、到着するのは API を直に叩いたときだけ）。
    const claudeOnly: [string, boolean][] = [
      ['account', !driver.caps.accounts && !!params.account],
      ['effort', !driver.caps.effort && !!params.effort?.trim()],
      ['permissionMode', !driver.caps.permissionMode && !!params.permissionMode?.trim()],
      ['addDirs', (params.addDirs ?? []).some((d) => d.trim())],
      ['worktree', !!params.worktree?.trim()],
    ];
    const bad = claudeOnly.find(([, v]) => v);
    if (bad) throw new RunError(400, agentMsg.optionUnsupported(agent, bad[0]));
    const bin = this.agentBin(agent);
    // アカウントとリンクは、app-server を起動する前（行を作る前）に確かめる。知らないアカウントや壊れたリンクで、何も残さず断る。
    const account = this.accounts.resolve(params.account, agent);
    const accountEnv = this.accounts.envFor(account, agent);
    if (params.scratch && !from) this.startPanes();
    const target = from ? null : this.startTarget(params);
    const cwd = from ? from.cwd : target!.cwd;
    if (from?.orchestrator) fs.mkdirSync(cwd, { recursive: true });
    this.precheck(cwd, { agent });
    const sessionId = newId();
    const now = this.now();
    upsertShared(this.db, 'sessions', { id: sessionId, provider: agent, provider_session_id: `pending:${newId()}`, cwd, home_device: this.deps.deviceId, project_id: target?.project.id ?? null, started_at: now, last_activity_at: now }, this.deps.deviceId);
    const projectId = target ? target.project.id : from?.orchestrator ? null : assignSession(this.db, this.deps.deviceId, sessionId);
    setSessionName(this.db, this.deps.deviceId, sessionId, params.name?.trim() || null);
    if (from?.orchestrator) this.orchestrating.add(sessionId);
    const discard = () => {
      revokeMcpSecret(this.db, sessionId);
      softDeleteShared(this.db, 'sessions', sessionId, this.deps.deviceId);
    };
    let providerSessionId: string;
    let base: Omit<LaunchSpec, 'env'>;
    // 起動前の準備（LM Studio のサーバーとモデル）。外のターミナルからの起動は、問いに答える画面が無いので準備しない。
    // 統括は準備する（再開の resumeMaterialized と同じ）。しないと、止まっている LM Studio のサーバーを起動する人がいない。問いが要るときは起動の失敗になる。
    const prep = from && !from.orchestrator ? null : this.deps.preps?.begin(params.prepKey, sessionId) ?? null;
    hooks.onPending?.(sessionId);
    try {
      base = this.baseInput(sessionId, projectId, cwd, params, undefined, undefined, agent);
      const r = await driver.launch.materialize({ kind: 'start' }, { ...base, env: accountEnv, ...(prep ? { prep: { run: prep, choice: prepChoiceOf(params.prepChoice) } } : {}) });
      prep?.finish();
      if (!r?.providerSessionId) throw new Error(`agent ${agent} did not return a session id`);
      providerSessionId = r.providerSessionId;
      const cur = this.db.prepare('select * from sessions where id = ?').get(sessionId) as Record<string, unknown>;
      upsertShared(this.db, 'sessions', { ...cur, provider_session_id: providerSessionId }, this.deps.deviceId);
      // 本当の ID が画面をつないだ後でないと分からない driver は、仮の ID のまま画面を開き、分かったら行に書く。
      if (r.lateSessionId) void r.lateSessionId.then((id) => this.recordLateSessionId(sessionId, r.providerSessionId, id), () => undefined);
    } catch (e) {
      // driver は会話を作れなかったときに自分で serve を止めている。ここでも念のため止める（ほかの段で落ちたとき）。
      await Promise.resolve(driver.launch.release({ sessionId, providerSessionId: '', cwd }, 'killed')).catch(() => false);
      discard();
      throw this.prepError(prep, e, agent);
    }
    try {
      return this.launch({ sessionId, cwd, kind: 'start', agent, plan: (env) => driver.launch.plan(bin, { kind: 'start', id: providerSessionId }, { ...base, env }), params: { ...withoutPrep(params), agent, ...(from && projectId ? { projectId } : {}) }, account });
    } catch (e) {
      await Promise.resolve(driver.launch.release({ sessionId, providerSessionId, cwd }, 'killed')).catch(() => false);
      discard();
      throw e;
    }
  }

  /** 後から分かった会話の ID を、仮の ID のままの行に書く（agent/types.ts の materialize の lateSessionId）。行が消えた、または別の ID に変わっていたら書かない。 */
  private recordLateSessionId(sessionId: string, pendingId: string, id: string): void {
    const cur = this.db.prepare('select * from sessions where id = ? and deleted_at is null').get(sessionId) as Record<string, unknown> | undefined;
    if (!cur || cur.provider_session_id !== pendingId) return;
    upsertShared(this.db, 'sessions', { ...cur, provider_session_id: id }, this.deps.deviceId);
  }

  /**
   * 準備か下ごしらえの失敗を、起動の口の答えにする。
   * 問いは 409（code: prep-ask）で、画面は到着している進み（launch.prep の ask）を読んで問いを出す。やめたときは 400（code: prep-cancelled）。
   * ほかの失敗は、準備の進みにも理由を載せてから 400 にする。
   */
  private prepError(prep: { fail(reason: string, refusal?: RamLimitRefusal): void } | null, e: unknown, agent: AgentKind = 'opencode'): RunError {
    if (e instanceof LaunchPrepAsked) return new RunError(409, msg('launchPrep.error.asked'), { code: LAUNCH_PREP_ASK_CODE }, e.ask);
    if (e instanceof LaunchPrepCancelled) return new RunError(400, msg('launchPrep.error.cancelled'), { code: LAUNCH_PREP_CANCELLED_CODE });
    if (e instanceof RamLimitError) {
      // RAM の上限を超えるため断った。進みにも応答にも断りの型を載せ、画面はそれから文を作る。
      const r = e.refusal;
      prep?.fail(e.message, r);
      return new RunError(400, agentMsg.launchFailed(agent, e.message), { code: r.code, limitBytes: r.limitBytes, totalBytes: r.totalBytes, needBytes: r.needBytes, ...(r.model ? { model: r.model } : {}) });
    }
    const reason = this.safeError(e);
    prep?.fail(reason);
    if (e instanceof RunError) return e;
    return new RunError(400, agentMsg.launchFailed(agent, reason));
  }

  /** その鍵の起動前の準備が走っているか。MCP の起動は、これを見て準備の終わりを待たずに返す。 */
  prepRunning(key: string): boolean {
    return this.deps.preps?.has(key) ?? false;
  }

  /** 走っている起動前の準備をやめる。無ければ偽。 */
  cancelPrep(key: string): boolean {
    return this.deps.preps?.cancel(key) ?? false;
  }

  /**
   * 動いている会話のローカルのモデルを整え直す（起動後に長さが足りずに落ちた通知カードの「整えて再開」）。進みは prepKey の鍵で配る。
   * 会話のモデルは、起動のときの指定（run の params）を使う。動いていなければ 409 で断る。
   */
  async prepareModels(sessionId: string, prepKey: string | undefined): Promise<void> {
    const s = this.session(sessionId);
    const driver = this.agentOf(s);
    const run = aliveRunForSession(this.db, s.id, this.deps.deviceId, this.now());
    if (!run || run.deviceId !== this.deps.deviceId || !driver.launch.prepare || !this.deps.preps) throw new RunError(409, msg('launchPrep.error.notRunning'));
    const row = this.db.prepare('select launch_params from runs where id = ?').get(run.id) as { launch_params: string } | undefined;
    let model: string | null = null;
    try { const m = (JSON.parse(row?.launch_params ?? '{}') as { model?: unknown }).model; model = typeof m === 'string' && m ? m : null; } catch { /* 読めなければ設定の既定 */ }
    const prep = this.deps.preps.begin(prepKey, s.id);
    try {
      await driver.launch.prepare({ sessionId: s.id, cwd: this.cwdFor(s).path, model }, prep);
      prep.finish();
    } catch (e) {
      throw this.prepError(prep, e, driver.kind);
    }
  }

  /** Claude Code で新しいセッションを生成する。ID を先に決めるので、行を作ってからすぐ起動する。 */
  private startClaude(params: LaunchParams): LaunchResult {
    this.addDirs(params);
    // 行を作る前に、アカウントとリンクを確かめる。知らないアカウントや壊れたリンクで、本文の無いセッションが残らないようにする。
    const account = this.accounts.resolve(params.account);
    this.accounts.envFor(account);
    // クイックセッションは擬似プロジェクトの行と使い捨てのディレクトリを作ってしまうので、
    // 後の precheck を待たずに、ここで tmux と claude の有無だけ先に確かめる。
    // これが無いと、どちらも無い端末で起動を試すたびに空のディレクトリが溜まる。
    if (params.scratch) { this.startPanes(); this.claudeBin(); }
    const { project: p, cwd } = this.startTarget(params);
    this.precheck(cwd);
    const driver = this.agents.of(DEFAULT_AGENT);
    const sessionUuid = this.newSessionId(driver);
    const sessionId = ensureSession(this.db, sessionUuid, cwd, this.deps.deviceId);
    const now = this.now();
    const cur = this.db.prepare('select * from sessions where id = ?').get(sessionId) as Record<string, unknown>;
    upsertShared(this.db, 'sessions', { ...cur, project_id: p.id, started_at: now, last_activity_at: now }, this.deps.deviceId);
    // 起動のときに付けた名前は session_notes に書く。付けなければ行を作らない。
    setSessionName(this.db, this.deps.deviceId, sessionId, params.name?.trim() || null);
    const base = this.baseInput(sessionId, p.id, cwd, params, undefined, { account });
    // 添付つきの初期プロンプトは、ディレクトリ（hangar の home の drops）の中のファイルを指す。
    // ディレクトリは作業ディレクトリの外なので、足さないと claude が読む前に許可を尋ねて止まる。
    // 足すのは readDirs（Claude は --settings の additionalDirectories に書く）で、--add-dir ではない。--add-dir だと起動のたびにディレクトリを信頼するかを尋ねる。
    // run に残す起動の指定（params）は変えない。画面が覚える addDirs に混ざらないためである。
    const readDirs = this.dropsReadDirs(params.prompt, base.addDirs);
    const bin = this.claudeBin();
    return this.launch({ sessionId, cwd, kind: 'start', plan: (env) => driver.launch.plan(bin, { kind: 'start', id: sessionUuid }, { ...base, ...readDirs, env }), params, account });
  }

  /**
   * 起動の指定の作業の場所（cwd）を、プロジェクトの場所の下の正規化したパスにする。渡されなければ null（プロジェクトの場所で起動する）。
   * 相対パスと、プロジェクトの場所の外は 400 で断る。実在は precheck が確かめる。
   */
  private workDir(projectPath: string, raw: string | undefined): string | null {
    if (raw === undefined || raw.trim() === '') return null;
    const dir = path.isAbsolute(raw.trim()) ? normalizeDir(raw.trim()) : null;
    if (dir === null || !isUnder(dir, normalizeDir(projectPath))) throw new RunError(400, msg('run.launch.cwdOutside', { path: raw }));
    return dir;
  }

  /** scratch ではないときの起動先。projectId は必須である。 */
  private namedProject(projectId: string | undefined): ProjectInfo {
    if (!projectId) throw new RunError(400, msg('run.launch.projectRequired'));
    return this.project(projectId);
  }

  /** この端末のクイックセッションの擬似プロジェクト。無ければ作る。 */
  private scratchProject(): ProjectInfo {
    return this.project(ensureScratchProject(this.db, this.deps.deviceId, this.deps.home));
  }

  private session(sessionId: string): SessionRow {
    const s = this.db.prepare('select * from sessions where id = ? and deleted_at is null').get(sessionId) as SessionRow | undefined;
    if (!s) throw new RunError(404, msg('session.error.notFound'));
    return s;
  }

  private hasBody(sessionId: string): boolean {
    return !!this.db.prepare('select 1 from transcript_files where session_id = ? and agent_id is null limit 1').get(sessionId);
  }

  /**
   * 再開できる状態かを確かめる。本文の有無、hangar の run、hangar の外で動いている Claude は、どれも別の原因である。
   * strayCheck が真なら、終わった扱いの run の claude が動き続けているか（strayPid）も見て、残っていれば pid を添えて 409 で断る。
   * 見るのは同じ会話を続ける再開だけで、新しい会話になるフォークは見ない。
   */
  private assertResumable(s: SessionRow, stray: 'off' | 'check' | 'ignore' = 'off'): void {
    if (!this.hasBody(s.id)) throw new RunError(400, msg('run.resume.noTranscript'));
    if (aliveRunForSession(this.db, s.id, this.deps.deviceId, this.now())) throw new RunError(409, msg('run.error.sessionRunning'));
    const strayError = (pid: number) => new RunError(409, msg('run.error.strayProcess', { pid }), { code: 'stray_process', pid });
    if (this.deps.live?.isLive(s.provider_session_id)) {
      // 登録に載っていても、その pid が終わった扱いの run の claude なら、hangar の外ではなく見失った自分の claude である（issue #258 の場面そのもの）。
      // 止めた後も登録はしばらく残りうるので、ignore（止めた後の再開も含む）はそれで断らない。
      if (stray === 'off' || !this.ownLive(s)) throw new RunError(409, msg('run.error.runningOutside'));
      if (stray === 'ignore') return;
      const pid = this.strayPid(s);
      throw pid === null ? new RunError(409, msg('run.error.runningOutside')) : strayError(pid);
    }
    if (stray !== 'check') return;
    const pid = this.strayPid(s);
    if (pid !== null) throw strayError(pid);
  }

  /** 登録に載っているそのセッションの claude が、この端末の最も新しい終わった扱い（exited か lost）の run の claude（pid が同じ）か。 */
  private ownLive(s: SessionRow): boolean {
    const r = latestRunForSession(this.db, s.id, this.deviceId);
    if (!r || r.endedAt === null || (r.endReason !== 'exited' && r.endReason !== 'lost') || r.pid === null) return false;
    return (this.deps.live?.current() ?? []).some((l) => l.sessionId === s.provider_session_id && l.pid === r.pid);
  }

  /**
   * hangar では終わった扱い（exited か lost）なのに、その run の claude がまだ動いているときの pid。無ければ null。
   * 監視が一覧の読み違いで run を閉じたとき（issue #258）に起きる。このまま再開すると、2 つの claude が同じ会話を進める。
   * 見るのは、この端末のそのセッションの最も新しい run だけである。
   * pid は使い回されるので、そのプロセスの起動時刻が、run の起動の少し前（STRAY_SLACK_MS）から終わりまでの間にあるときだけ、同じ claude と見る。
   * 起動時刻が読めなければ、同じとは言えないので null にする（関係の無いプロセスを止めないため）。
   */
  private strayPid(s: SessionRow): number | null {
    const r = latestRunForSession(this.db, s.id, this.deviceId);
    if (!r || r.endedAt === null || (r.endReason !== 'exited' && r.endReason !== 'lost') || r.pid === null) return null;
    if (!(this.deps.pidAlive ?? isAlive)(r.pid)) return null;
    const raw = this.procs().startTimeOf(r.pid);
    const at = raw === null ? null : parseProcStart(raw);
    if (at === null || at < r.startedAt - STRAY_SLACK_MS || at > r.endedAt) return null;
    return r.pid;
  }

  /**
   * 画面の「再開」。終わった扱いの run の claude が動き続けていたときの選び方（stray）を受ける。
   * 付けなければ、残っていれば 409（run.error.strayProcess）で断り、画面が確認を出す。
   * stop は、その claude を止め、止まったのを確かめてから再開する。止められなければ 409（run.error.strayNotStopped）で断り、再開しない。
   * ignore は、この判定を飛ばして再開する（2 つの claude が同じ会話を進めることを、利用者が承知している）。
   */
  async resumeWith(sessionId: string, o: { stray?: ResumeStray; prepKey?: string; account?: string } = {}): Promise<LaunchResult> {
    const target = this.session(sessionId);
    // hangar からの再開は、新しい起動と同じく接続先の準備を走らせる。進みは prepKey の鍵で配る（無ければ hangar が鍵を作る）。
    if (this.agentOf(target).launch.materialize) return this.resumeMaterialized(target, o.account !== undefined ? { account: o.account } : {}, { key: o.prepKey });
    if (o.stray !== 'stop') return this.resume(sessionId, { stray: o.stray, ...(o.account !== undefined ? { account: o.account } : {}) });
    const s = this.session(sessionId);
    this.assertCan(s, 'resume');
    this.assertResumable(s, 'ignore');
    const pid = this.strayPid(s);
    if (pid !== null && !(await this.procs().terminate(pid, TERMINATE_MS))) throw new RunError(409, msg('run.error.strayNotStopped', { pid }));
    return this.resume(sessionId, { stray: 'ignore', ...(o.account !== undefined ? { account: o.account } : {}) });
  }

  /**
   * 下ごしらえの要る driver（opencode）の会話を再開する（docs/design.md「opencode の寿命」）。
   * 1. 設定、動いている run、実行ファイル、作業の場所、画面の口を確かめる。設定が切なら断る（新しい起動と同じ）。
   * 2. 新しい run の MCP の秘密で、driver の materialize（serve の再起動、追記の PUT、MCP の接続、状態とトランスクリプトの面への載せ直し）を待つ。
   * 3. 既にある会話へ -s でつなぐ TUI を tmux の中に起動する（kind = 'resume'）。
   * 本文の有無は見ない。会話は opencode の記録のディレクトリにあり、本文がまだ写っていなくても -s でつなげるからである。
   * 初期プロンプトと自動承認は持ち越さない（Claude の再開と同じく、起動の指定を引き継がない）。
   * 外のターミナルで -s と一緒に打った --prompt と --auto だけは、その再開の指定として extra で受ける（startOpencodeFromTerminal）。
   * 失敗したら serve を止め、秘密を無効にして 400 で断る。会話の行は消さない。
   * prep を渡されたら（hangar の画面、スマホ、同期の再開）、起動前の準備（接続先の準備のコマンド）を走らせる。外のターミナルからの再開は渡さない。
   */
  private async resumeMaterialized(s: SessionRow, extra: { prompt?: string; autoApprove?: boolean; model?: string; effort?: string; permissionMode?: string; account?: string } = {}, prepOf: { key?: string } | null = null): Promise<LaunchResult> {
    const driver = this.agentOf(s);
    const agent = driver.kind;
    if (!(this.deps.agentEnabled?.(agent) ?? false)) throw new RunError(400, agentMsg.disabled(agent));
    if (aliveRunForSession(this.db, s.id, this.deps.deviceId, this.now())) throw new RunError(409, msg('run.error.sessionRunning'));
    const bin = this.agentBin(agent);
    const { path: cwd, createsFolder } = this.cwdFor(s);
    // serve と会話の場所が要るので、ほかの PC のクイックセッションのフォルダは下ごしらえの前に作る。
    this.precheck(cwd, { agent, create: createsFolder });
    const id = s.provider_session_id;
    // 指定が無ければ最後に動かしたアカウント。リンクの確かめは app-server を起動する前に済ませる。
    const account = extra.account !== undefined ? this.accounts.resolve(extra.account, agent) : this.accounts.lastUsed(s.id, agent);
    const accountEnv = this.accounts.envFor(account, agent);
    const fail = async (e: unknown): Promise<never> => {
      await Promise.resolve(driver.launch.release({ sessionId: s.id, providerSessionId: id, cwd }, 'killed')).catch(() => false);
      revokeMcpSecret(this.db, s.id);
      if (e instanceof RunError) throw e;
      throw new RunError(400, agentMsg.launchFailed(agent, this.safeError(e)));
    };
    let base: Omit<LaunchSpec, 'env'>;
    const prep = prepOf ? this.deps.preps?.begin(prepOf.key, s.id) ?? null : null;
    try {
      base = this.baseInput(s.id, s.project_id, cwd, extra, s.id, undefined, agent);
      await driver.launch.materialize!({ kind: 'resume', id }, { ...base, env: accountEnv, ...(prep ? { prep: { run: prep, choice: {} } } : {}) });
      prep?.finish();
    } catch (e) {
      return fail(this.prepError(prep, e, agent));
    }
    try {
      return this.launch({ sessionId: s.id, cwd, kind: 'resume', agent, plan: (env) => driver.launch.plan(bin, { kind: 'resume', id }, { ...base, env }), params: { projectId: s.project_id ?? undefined, agent, ...(extra.autoApprove ? { autoApprove: true } : {}) }, account });
    } catch (e) {
      return fail(e);
    }
  }

  /**
   * 同じ cwd で claude -r <uuid> を実行し、同じセッションに kind = 'resume' の run を付ける。
   * Claude のバックグラウンドのサービスが持っていたセッション（止まったもの、1 時間つながれずに止まったもの）は、
   * claude -r ではなく `claude attach` で起動する。-r で hangar の tmux に開くと、元のターミナルから attach で戻れなくなる。
   * 終わった扱いの run の claude が動き続けていれば 409 で断る（strayPid）。stray が ignore なら、その判定を飛ばす。
   */
  resume(sessionId: string, extra: { args?: string[]; env?: Record<string, string>; account?: string; stray?: 'ignore' } = {}): LaunchResult {
    const s = this.session(sessionId);
    this.assertCan(s, 'resume');
    this.assertResumable(s, extra.stray === 'ignore' ? 'ignore' : 'check');
    // ほかの PC のクイックセッションのフォルダは、アカウント、バックグラウンドの一覧、起動の確かめが通ってから launch が作る。
    const { path: cwd, createsFolder: createFolder } = this.cwdFor(s);
    const account = extra.account !== undefined ? this.accounts.resolve(extra.account) : this.accounts.lastUsed(s.id);
    const bin = this.claudeBin();
    const job = this.procs().listJobs(bin)?.find((j) => j.sessionId === s.provider_session_id) ?? null;
    if (job) return this.launch({ sessionId: s.id, cwd, kind: 'resume', plan: (env) => this.claude.attachPlan(bin, job.id, env, this.attachRespawn(s, cwd, job.id, env)), params: { projectId: s.project_id ?? undefined }, env: extra.env, account, createFolder });
    // claude -r <uuid> は、cwd が前と違っても、どのプロジェクトのディレクトリにある本文でも見つけて、その本文に書き足す（Claude Code 2.1 で確かめた）。
    const base = this.baseInput(s.id, s.project_id, cwd, {}, s.id, { account, env: extra.env, userArgs: extra.args });
    const driver = this.agentOf(s);
    const plan = (env: Record<string, string>): LaunchPlan => {
      const p = driver.launch.plan(bin, { kind: 'resume', id: s.provider_session_id }, { ...base, env });
      return { ...p, argv: [...p.argv, ...(extra.args ?? [])] };
    };
    return this.launch({ sessionId: s.id, cwd, kind: 'resume', plan, params: { projectId: s.project_id ?? undefined }, env: extra.env, account, createFolder });
  }

  /**
   * ターミナルの包み方からの起動。ターミナルで打った claude を、バックグラウンドではなく hangar の tmux の中で動かす。
   * Claude Code は、バックグラウンドのセッションには利用上限の後に自動で続ける予約を入れないからである。
   * 作業ディレクトリを含むルートのうち最も深いプロジェクトに紐づけ、無ければ未分類にする。
   * 利用者の引数は hangar が組み立てる引数の後ろに足す。環境変数は端末に固有のものを落として tmux に渡す。
   * `-r <id>` の会話の run が動いていれば、新しく起動せずにその run を返す（attached が真）。包み方はその tmux につなぐだけにする。
   * 断ったとき（RunError）は、包み方が素の claude を起動する。
   */
  startFromTerminal(req: TerminalRequest): LaunchResult & { attached: boolean } {
    const { resume, rest } = splitTerminalArgs(req.args);
    const env = terminalEnv(req.env);
    // 空文字は付けていないのと同じに扱う。渡すと、いまのアカウントのディレクトリを空文字で上書きして既定のディレクトリで動いてしまう。
    if (env.CLAUDE_CONFIG_DIR === '') delete env.CLAUDE_CONFIG_DIR;
    // 利用者が自分でディレクトリを付けたら、それを優先する。登録済みのディレクトリならそのアカウントとして記録し、未登録なら記録しない。
    const account = env.CLAUDE_CONFIG_DIR ? this.accounts.byDir(env.CLAUDE_CONFIG_DIR) : this.accounts.resolve(undefined);
    if (resume) {
      const id = findSession(this.db, resume);
      if (!id) throw new RunError(404, msg('run.terminal.notInHangar'));
      const alive = aliveRunForSession(this.db, id, this.deps.deviceId, this.now());
      if (alive) return { run: alive, sessionId: id, tabs: listTabs(this.db, alive.id), attached: true };
      // 以前の包み方や `claude --bg` で起動したものはバックグラウンドで動いている。素の claude -r はコピーを作るので、attach でつなぐ。
      const provider = (this.db.prepare('select provider_session_id from sessions where id = ?').get(id) as { provider_session_id: string }).provider_session_id;
      if (this.liveOf(provider)?.background) return { ...this.attach(id), attached: false };
      return { ...this.resume(id, { args: rest, env, account: env.CLAUDE_CONFIG_DIR ? account?.id : undefined }), attached: false };
    }
    this.precheck(req.cwd);
    // リンクの確かめは行を作る前に済ませる。利用者が自分でディレクトリを付けたときは、アカウントのディレクトリを使わないので確かめない。
    if (!env.CLAUDE_CONFIG_DIR) this.accounts.envFor(account);
    const driver = this.agents.of(DEFAULT_AGENT);
    const sessionUuid = this.newSessionId(driver);
    const sessionId = ensureSession(this.db, sessionUuid, req.cwd, this.deps.deviceId);
    const projectId = assignSession(this.db, this.deps.deviceId, sessionId);
    const now = this.now();
    const cur = this.db.prepare('select * from sessions where id = ?').get(sessionId) as Record<string, unknown>;
    upsertShared(this.db, 'sessions', { ...cur, started_at: now, last_activity_at: now }, this.deps.deviceId);
    const base = this.baseInput(sessionId, projectId, req.cwd, {}, undefined, { account, env, userArgs: rest });
    const bin = this.claudeBin();
    const plan = (runEnv: Record<string, string>): LaunchPlan => {
      const p = driver.launch.plan(bin, { kind: 'start', id: sessionUuid }, { ...base, env: runEnv });
      return { ...p, argv: [...p.argv, ...rest] };
    };
    return { ...this.launch({ sessionId, cwd: req.cwd, kind: 'start', plan, params: { projectId: projectId ?? undefined }, env, account }), attached: false };
  }

  /**
   * 外のターミナルで打った opencode（シェルの包みの opencode()、docs/design.md「外のターミナルの opencode」）。
   * 引数は許可リストで読む（splitOpencodeTerminalArgs）。端末の環境変数は使わない。serve も TUI も、hangar の画面から起動するときと同じく hangar が組む環境で起動する。
   * -s の会話が hangar の opencode の会話なら、動いている run にはつなぐだけにし（attached が真）、止まっていれば再開する（resumeMaterialized）。
   * それ以外は、作業ディレクトリ（ディレクトリの引数があればそこ）で新しい会話を生成する。会話の ID は opencode が振ったものを記録する（startMaterialized）。
   * 設定の opencode かコマンドの横取りが切なら断り、包み方は素の opencode を起動する。
   */
  async startOpencodeFromTerminal(req: TerminalRequest): Promise<LaunchResult & { attached: boolean }> {
    const agent: AgentKind = 'opencode';
    if (!(this.deps.agentEnabled?.(agent) ?? false)) throw new RunError(400, agentMsg.disabled(agent));
    if (!(this.deps.terminalIntercept?.(agent) ?? false)) throw new RunError(400, msg('run.terminal.interceptOff', { label: msg(AGENT_ENTRY[agent].interceptLabelKey ?? 'settings.label.opencodeIntercept') }));
    const a = splitOpencodeTerminalArgs(req.args);
    const params = { ...(a.prompt !== null ? { prompt: a.prompt } : {}), ...(a.autoApprove ? { autoApprove: true } : {}) };
    if (a.session !== null) {
      const id = findSession(this.db, a.session, agent);
      if (!id) throw new RunError(404, msg('run.terminal.notInHangar'));
      const alive = aliveRunForSession(this.db, id, this.deps.deviceId, this.now());
      if (alive) return { run: alive, sessionId: id, tabs: listTabs(this.db, alive.id), attached: true };
      return { ...(await this.resumeMaterialized(this.session(id), params)), attached: false };
    }
    // ディレクトリの引数は作業ディレクトリからの相対で読み、シンボリックリンクを解く（包み方が送る作業ディレクトリと同じ形にする）。無いディレクトリは precheck が断る。
    let cwd = req.cwd;
    if (a.dir !== null) {
      const dir = path.resolve(req.cwd, a.dir);
      try { cwd = fs.realpathSync(dir); } catch { cwd = dir; }
    }
    return { ...(await this.startMaterialized(agent, { ...params, agent }, { cwd })), attached: false };
  }

  /**
   * 外のターミナルで打った codex（シェルの包みの codex()、docs/design.md「外のターミナルの codex」）。
   * 引数は許可リストで読む（splitCodexTerminalArgs）。端末の環境変数は使わない。app-server も TUI も、hangar の画面から起動するときと同じく hangar が組む環境で起動する。
   * resume <ID> が hangar の codex の会話なら、動いている run にはつなぐだけにし（attached が真）、止まっていれば再開する（resumeMaterialized）。
   * それ以外は、作業ディレクトリで新しい会話を生成する（startMaterialized。会話の ID は codex が振ったものを記録する）。
   * 設定の Codex を有効にするかコマンドの横取りが切なら断り、包み方は素の codex を起動する。
   */
  async startCodexFromTerminal(req: TerminalRequest): Promise<LaunchResult & { attached: boolean }> {
    const agent: AgentKind = 'codex';
    if (!(this.deps.agentEnabled?.(agent) ?? false)) throw new RunError(400, agentMsg.disabled(agent));
    if (!(this.deps.terminalIntercept?.(agent) ?? false)) throw new RunError(400, msg('run.terminal.interceptOff', { label: msg(AGENT_ENTRY[agent].interceptLabelKey ?? 'settings.label.codexIntercept') }));
    const a = splitCodexTerminalArgs(req.args);
    const params = {
      ...(a.prompt !== null ? { prompt: a.prompt } : {}),
      ...(a.model !== null ? { model: a.model } : {}),
      ...(a.effort !== null ? { effort: a.effort } : {}),
      ...(a.permission !== null ? { permissionMode: a.permission } : {}),
    };
    if (a.resume !== null) {
      const id = findSession(this.db, a.resume, agent);
      if (!id) throw new RunError(404, msg('run.terminal.notInHangar'));
      const alive = aliveRunForSession(this.db, id, this.deps.deviceId, this.now());
      if (alive) return { run: alive, sessionId: id, tabs: listTabs(this.db, alive.id), attached: true };
      return { ...(await this.resumeMaterialized(this.session(id), params)), attached: false };
    }
    return { ...(await this.startMaterialized(agent, { ...params, agent }, { cwd: req.cwd })), attached: false };
  }

  /** 新しい sessions 行を作り、claude -r <uuid> --fork-session --session-id <new> で起動する。名前は Claude が本文から引き継ぐ（索引が sessions.custom_title に取り込む）ので、hangar の名前は付けない。 */
  fork(sessionId: string, params: LaunchParams = {}): LaunchResult {
    const s = this.session(sessionId);
    this.assertCan(s, 'fork');
    this.assertResumable(s);
    // 続きから始めるときも、アカウントは元の会話を最後に動かしたもの（本文のディレクトリがそのアカウントにある）。
    const account = this.accounts.lastUsed(s.id);
    // リンクの確かめも行を作る前に済ませる。壊れていると、本文の無い行が残る。
    this.accounts.envFor(account);
    this.addDirs(params);
    // 新しい行を作る前に起動できるかを確かめる。失敗しても本文の無いセッションが残らないようにするため。
    // フォークした本文はこの PC の cwd のディレクトリに生まれるので、新しい行の cwd は読み替えた方にする。
    // ほかの PC のクイックセッションのフォルダは、この確かめが通ってから作る（precheck の create）。
    const { path: cwd, createsFolder } = this.cwdFor(s);
    this.precheck(cwd, { create: createsFolder });
    const driver = this.agentOf(s);
    const newUuid = this.newSessionId(driver);
    const newSessionId = ensureSession(this.db, newUuid, cwd, this.deps.deviceId);
    const now = this.now();
    const cur = this.db.prepare('select * from sessions where id = ?').get(newSessionId) as Record<string, unknown>;
    upsertShared(this.db, 'sessions', { ...cur, project_id: s.project_id, started_at: now, last_activity_at: now }, this.deps.deviceId);
    // 利用者が移した会話なら、新しい会話にも移した印を写す（sessions/move.ts）。写さないと、索引の自動の振り分けが cwd から元のプロジェクトへ戻す。
    const pin = pinnedProjectOf(this.db, s.id);
    if (pin !== null) setSessionPlacement(this.db, this.deps.deviceId, newSessionId, pin);
    // 続きから始めるときに渡せるのは、名前、本文、モデル、effort、権限、追加ディレクトリ。
    // worktree は cwd を替えるので、元の本文を探せなくなる。プロジェクトと cwd も元の会話のままにする。
    const { name, prompt, model, effort, permissionMode, addDirs } = params;
    const given = { ...(name ? { name } : {}), ...(prompt ? { prompt } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(permissionMode ? { permissionMode } : {}), ...(addDirs ? { addDirs } : {}) };
    const base = this.baseInput(newSessionId, s.project_id, cwd, given, s.id, { account });
    const readDirs = this.dropsReadDirs(prompt, base.addDirs);
    if (name?.trim()) setSessionName(this.db, this.deps.deviceId, newSessionId, name.trim());
    const bin = this.claudeBin();
    return this.launch({ sessionId: newSessionId, cwd, kind: 'fork', plan: (env) => driver.launch.plan(bin, { kind: 'fork', id: s.provider_session_id, newId: newUuid }, { ...base, ...readDirs, env }), params: { projectId: s.project_id ?? undefined, ...given }, account });
  }

  /** fork が materialize（ID を後から受ける）の道を通る会話か。http の入口が fork と forkMaterialized を呼び分ける。 */
  forksMaterialized(sessionId: string): boolean {
    return !!this.agentOf(this.session(sessionId)).launch.materialize;
  }

  /**
   * ID を後から受ける driver（Codex）で会話を分岐する（docs/design.md「Codex の起動」）。
   * 1. 設定、実行ファイル、作業の場所、画面の口を、行を作る前に確かめる。
   * 2. 新しい会話の ID はまだ無いので、仮の ID（pending:…）で sessions の行を作る。MCP の秘密は hangar の会話の ID で決まるので先に要る。
   * 3. driver の materialize（kind = 'fork'。app-server を起動して thread/fork）を待ち、返った ID を行に書く。
   * 4. その ID を resume でつなぐ TUI を tmux の中に起動する（kind = 'fork' の run）。
   * 元の会話の行と run は変えない。rollout の無い会話は driver が断る。失敗したら app-server を止め、仮の行と秘密を消して 400 で断る。
   */
  async forkMaterialized(sessionId: string): Promise<LaunchResult> {
    const s = this.session(sessionId);
    this.assertCan(s, 'fork');
    const driver = this.agentOf(s);
    const agent = driver.kind;
    if (!(this.deps.agentEnabled?.(agent) ?? false)) throw new RunError(400, agentMsg.disabled(agent));
    const bin = this.agentBin(agent);
    // フォークは元の会話を最後に動かしたアカウントで起動する。リンクの確かめは行を作る前に済ませる。
    const account = this.accounts.lastUsed(s.id, agent);
    const accountEnv = this.accounts.envFor(account, agent);
    const { path: cwd, createsFolder } = this.cwdFor(s);
    this.precheck(cwd, { agent, create: createsFolder });
    const newSessionId = newId();
    const now = this.now();
    upsertShared(this.db, 'sessions', { id: newSessionId, provider: agent, provider_session_id: `pending:${newId()}`, cwd, home_device: this.deps.deviceId, project_id: s.project_id, started_at: now, last_activity_at: now }, this.deps.deviceId);
    // 利用者が移した会話なら、新しい会話にも移した印を写す（fork の Claude の道と同じ）。
    const pin = pinnedProjectOf(this.db, s.id);
    if (pin !== null) setSessionPlacement(this.db, this.deps.deviceId, newSessionId, pin);
    const discard = () => {
      revokeMcpSecret(this.db, newSessionId);
      softDeleteShared(this.db, 'sessions', newSessionId, this.deps.deviceId);
    };
    let providerSessionId: string;
    let base: Omit<LaunchSpec, 'env'>;
    try {
      base = this.baseInput(newSessionId, s.project_id, cwd, {}, s.id, undefined, agent);
      const r = await driver.launch.materialize!({ kind: 'fork', id: s.provider_session_id, newId: '' }, { ...base, env: accountEnv });
      if (!r?.providerSessionId) throw new Error(`agent ${agent} did not return a session id`);
      providerSessionId = r.providerSessionId;
      const cur = this.db.prepare('select * from sessions where id = ?').get(newSessionId) as Record<string, unknown>;
      upsertShared(this.db, 'sessions', { ...cur, provider_session_id: providerSessionId }, this.deps.deviceId);
      if (r.lateSessionId) void r.lateSessionId.then((id) => this.recordLateSessionId(newSessionId, r.providerSessionId, id), () => undefined);
    } catch (e) {
      await Promise.resolve(driver.launch.release({ sessionId: newSessionId, providerSessionId: '', cwd }, 'killed')).catch(() => false);
      discard();
      throw e instanceof RunError ? e : new RunError(400, agentMsg.launchFailed(agent, this.safeError(e)));
    }
    try {
      return this.launch({ sessionId: newSessionId, cwd, kind: 'fork', agent, plan: (env) => driver.launch.plan(bin, { kind: 'fork', id: s.provider_session_id, newId: providerSessionId }, { ...base, env }), params: { projectId: s.project_id ?? undefined, agent }, account });
    } catch (e) {
      await Promise.resolve(driver.launch.release({ sessionId: newSessionId, providerSessionId, cwd }, 'killed')).catch(() => false);
      discard();
      throw e;
    }
  }

  /**
   * アカウントの切り替えで止めた run の id。自動の Done（sessions/autoDone.ts）は、最後の run がこれに当たる会話を Done にしない。
   * 止めてすぐ再開するもので、利用者が止めたものではないためである。再開に失敗したときも残す（利用者は続けるつもりだった）。
   * サーバの再起動で消える。
   */
  private switchedRuns = new Set<string>();

  /** アカウントの切り替えで止めた run の id（自動の Done が除く）。 */
  heldRuns(): ReadonlySet<string> {
    return this.switchedRuns;
  }

  /** 開いているセッションを、別のアカウントで再開し直す。手順と断る理由は runs/accounts.ts にある。ここは run の寿命の側の手を渡すだけである。 */
  switchAccount(sessionId: string, accountId: string): Promise<LaunchResult> {
    try {
      this.assertCan(this.session(sessionId), 'accounts');
    } catch (e) {
      return Promise.reject(e);
    }
    return switchAccount(this.accounts, {
      session: (id) => this.session(id),
      hasBody: (id) => this.hasBody(id),
      // 共有の行の cwd ではなく、再開に使う cwd（ほかの PC のパスをこの PC へ読み替えた後）で確かめる。
      // ほかの PC のクイックセッションのフォルダがまだ無ければ、ここでは作らず、再開（launch）が確かめの後に作る。
      precheck: (id) => { const s = this.session(id); const t = this.cwdFor(s); this.precheck(t.path, { mayCreate: t.createsFolder, agent: s.provider as AgentKind }); },
      isBackground: (providerSessionId) => !!this.liveOf(providerSessionId)?.background,
      isLive: (providerSessionId) => !!this.deps.live?.isLive(providerSessionId),
      aliveRun: (id) => aliveRunForSession(this.db, id, this.deps.deviceId, this.now()),
      kill: (runId) => { this.switchedRuns.add(runId); this.kill(runId); },
      // Codex など下ごしらえの要る会話は非同期の再開（app-server を再起動する）、Claude は同期の再開。
      resume: (id, extra) => {
        if (this.agentOf(this.session(id)).launch.materialize) return this.resumeMaterialized(this.session(id), extra);
        // 次の起動で、会話の持ち主の問いに答える（watchOwner）。起動に失敗したら印を残さない。
        this.accountMoves.add(id);
        try { return this.resume(id, extra); } finally { this.accountMoves.delete(id); }
      },
      sleep: this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
    }, sessionId, accountId);
  }

  /** レジストリのうち、Claude の UUID が一致する項目。 */
  private liveOf(providerSessionId: string): LiveSession | null {
    return this.deps.live?.current().find((l) => l.sessionId === providerSessionId) ?? null;
  }

  private procs(): ProcOps {
    return this.deps.procs ?? (this.realProcs ??= realProcOpsWith(this.deps.compat ?? NO_COMPAT));
  }

  /**
   * Claude のバックグラウンドのサービスが持つセッションを、hangar の tmux の中の `claude attach` で開く。
   * claude の本体はバックグラウンドのサービスの側で動き続け、この run が持つのは画面をつなぐ口だけである。
   * 同じセッションに他のターミナルが同時につないでいてもよい。
   * run の種類は resume にする。種類を増やすと、同期で行を受け取る古い版の端末が DB の制約で取り込めなくなる。
   * 注入する指示と MCP の設定は付けない。`claude attach` はそれを受け取らないからである。
   * 代わりに、ジョブの起動し直しの引数が指す設定ファイルへ今の会話の設定を書く（attachRespawn）。
   */
  attach(sessionId: string): LaunchResult {
    const s = this.session(sessionId);
    this.assertCan(s, 'attachExternal');
    if (aliveRunForSession(this.db, s.id, this.deps.deviceId, this.now())) throw new RunError(409, msg('run.error.sessionRunning'));
    const l = this.liveOf(s.provider_session_id);
    if (!l?.background) throw new RunError(409, msg('run.attach.notBackground'));
    const bin = this.claudeBin();
    const jobId = l.background.jobId;
    const { path: cwd, createsFolder: createFolder } = this.cwdFor(s);
    return this.launch({ sessionId: s.id, cwd, kind: 'resume', plan: (env) => this.claude.attachPlan(bin, jobId, env, this.attachRespawn(s, cwd, jobId, env)), params: { projectId: s.project_id ?? undefined }, account: this.accounts.lastUsed(s.id), createFolder });
  }

  /**
   * hangar の外のターミナル（VS Code など）で動く claude を引き取り、hangar で開く。
   * 外のターミナルの画面は、そのターミナルのアプリしか持っていないので、横からはつなげない。
   * そこで元の claude を SIGTERM で終わらせ、レジストリから消えるのを待ってから、同じ id のまま hangar の tmux の中で再開する（resume と同じ run になる）。
   *
   * 作業中は引き取らない。止めた時点の作業が途中で切れるからである。
   * ターミナルの CLI（entrypoint が cli）の claude だけを引き取る。VS Code の拡張やアプリの中の claude を止めると、その画面の側が壊れる。
   * 止める前に、本文があるか（再開できるか）を確かめる。止めた後で再開できないと、会話はあるのに claude が居ない状態で終わる。
   * 入力待ちで止めると、答えを待っていた問いは「答えなかった」として閉じる。会話は続けられ、文で答え直せばよい。
   * 止める前に、pid の起動時刻がレジストリの記録と合うかを確かめる。pid が使い回されていたら別のプロセスを止めてしまう。
   */
  async adopt(sessionId: string): Promise<LaunchResult> {
    const s = this.session(sessionId);
    this.assertCan(s, 'attachExternal');
    if (aliveRunForSession(this.db, s.id, this.deps.deviceId, this.now())) throw new RunError(409, msg('run.error.sessionRunning'));
    const l = this.liveOf(s.provider_session_id);
    if (!l) throw new RunError(409, msg('run.adopt.notRunning'));
    if (l.background) return this.attach(s.id);
    // 裏だけが動く間も、動いている事実として引き取りを断る。
    if (isTurnWorking(turnPhaseOf(l))) throw new RunError(409, msg('run.adopt.busy'));
    if (l.entrypoint !== 'cli') throw new RunError(409, msg('run.adopt.notCli'));
    if (this.adopting.has(s.id)) throw new RunError(409, msg('run.adopt.inProgress'));
    const target = this.cwdFor(s);
    this.precheck(target.path, { mayCreate: target.createsFolder });
    // 止めた後で再開できないと、会話はあるのに claude が居ない状態で終わる。本文の有無は止める前に確かめる。
    if (!this.db.prepare('select 1 from transcript_files where session_id = ? and agent_id is null limit 1').get(s.id)) throw new RunError(400, msg('run.adopt.noTranscript'));
    const started = this.procs().startTimeOf(l.pid);
    if (!l.procStart || !started || !sameStartTime(started, l.procStart)) throw new RunError(409, msg('run.adopt.processUnverified'));
    this.adopting.add(s.id);
    try {
      if (!(await this.procs().terminate(l.pid, TERMINATE_MS))) throw new RunError(409, msg('run.adopt.notTerminated'));
      // ここから先で失敗しても、元の claude はもう居ない。会話は残っているので、開き直す手（claude --resume）を文に添える。
      // レジストリから消える前に再開すると、hangar の外で動いていると見て断ってしまう。
      if (!(await this.waitForGone(s.provider_session_id))) throw new RunError(409, msg('run.adopt.recordRemained', { id: s.provider_session_id }));
      try {
        return this.resume(s.id);
      } catch (e) {
        if (e instanceof RunError) throw new RunError(e.status, msg('run.adopt.resumeFailed', { reason: e.text ?? e.message, id: s.provider_session_id }));
        throw e;
      }
    } finally {
      this.adopting.delete(s.id);
    }
  }

  /** その会話がレジストリから消えるのを待つ。消えたら true を返す。 */
  private async waitForGone(providerSessionId: string): Promise<boolean> {
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const until = this.now() + GONE_WAIT_MS;
    for (;;) {
      if (!(this.deps.live?.current() ?? []).some((l) => l.sessionId === providerSessionId)) return true;
      if (this.now() >= until) return false;
      await sleep(100);
    }
  }

  /** 監視するものがあるか。無ければ tmux を呼ばない。 */
  private hasWatched(): boolean {
    return this.openShellTabs().length > 0 || listAliveRuns(this.db, this.deviceId).length > 0 || this.now() < this.reviveWatchUntil;
  }

  /** tmux の一覧を 1 回読み、消えた run とタブを閉じ、古い heartbeat を更新する。 */
  tick(listedNow?: string[] | null): { ended: RunDto[]; closedTabs: TabDto[] } {
    this.sweepStalePending();
    // tmux が無いのも、tmux を呼べなかったのも「観測できない」であって「動いていない」ではない。
    // ここで一覧を空と見なすと、設定から tmuxPath を外した瞬間や、
    // tmux のバイナリが一瞬消えた隙に、実際には動いている run が全部 exited になって二度と戻らない。
    // 監視するものが無ければ tmux を呼ばない。一覧の読み取りは子プロセスを 1 つ起動する。
    // 閉じたばかりの run があれば、しばらくは読み続ける。戻ってきたら生き返らせる（revive）。
    if (!this.hasWatched()) return { ended: [], closedTabs: [] };
    const shellTabs = this.openShellTabs();
    const now = this.now();
    const listed = listedNow !== undefined ? listedNow : this.deps.panes?.list() ?? null;
    if (listed === null) return { ended: [], closedTabs: [] };
    const names = new Set(listed);
    const ended: RunDto[] = [];
    const closedTabs: TabDto[] = [];
    // 消えたタブを先に閉じる。run を閉じるときの後始末が、既に死んだシェルタブを
    // 「まだ動いている」と読み違えないようにするため。
    for (const t of shellTabs) {
      if (!names.has(t.tmuxName)) {
        const c = this.closeTabRow(t.id);
        if (c) closedTabs.push(c);
      }
    }
    const alive = listAliveRuns(this.db, this.deviceId);
    // 止めにいっていない run は、一覧から 1 回抜けただけでは閉じない（MISSES_TO_END）。
    // psmux は CPU を使い切っているセッションの返事が遅れて、一覧から一瞬抜けることがある（issue #258）。
    // tmux のサーバごと消えた（一覧が空になり、止めにいっていない生きた run が 2 件以上まとめて抜けた）なら、利用者が終わらせたのではなく中断である。
    // この見分けは、run が抜け始めた見回りで行い、閉じるときまで覚えておく。猶予の間に抜けた順がずれても、まとめて消えたものだけを lost にするためである。
    // 1 件だけなら、最後の 1 本が終わって tmux のサーバも終わったのと見分けられないので、これまでどおり exited にする。
    const newlyVanished = alive.filter((r) => !names.has(r.tmuxName) && !this.parking.has(r.id) && !this.misses.has(r.id));
    const muxGone = listed.length === 0 && newlyVanished.length >= 2;
    const lost: RunDto[] = [];
    for (const run of alive) {
      if (!names.has(run.tmuxName)) {
        const parkedAs = this.parking.get(run.id);
        if (parkedAs) {
          const e = this.end(run.id, parkedAs);
          if (e) ended.push(e);
          continue;
        }
        const miss = this.misses.get(run.id) ?? { count: 0, mux: muxGone };
        miss.count++;
        this.misses.set(run.id, miss);
        if ((miss.count < MISSES_TO_END && !this.wrappersGone.has(run.id)) || this.stillRunning(run)) continue;
        const e = this.end(run.id, miss.mux ? 'lost' : 'exited');
        if (e) ended.push(e);
        if (e && e.endReason === 'lost') lost.push(e);
        continue;
      }
      this.misses.delete(run.id);
      this.wrapperPids.delete(run.id);
      // 落としにいったのに残っているなら、落とせていない。後で自分で終わったときに parked と書かないよう、印を外す。
      this.parking.delete(run.id);
      // heartbeat はローカルだけの書き込みで、共有の changes に積まない（同期の版 6）。
      // 他の PC はこの PC の生存を、Worker が見た最終接続（pull の応答の peers）で見るので、この列を読まない。
      // 版 5 までは 30 秒ごとに共有の行を書き直し、端末が送る変更の 6 割を占めていた。
      // updated_at も変えない。起動、生き返り、終了の共有の書き込みは、そのときの値を行ごと運ぶ。
      // 画面へは配らない。配ると、待機中も 30 秒ごとに run の数だけ画面が描き直される。
      if (now - run.heartbeatAt >= HEARTBEAT_MS) {
        this.db.prepare('update runs set heartbeat_at = ? where id = ?').run(now, run.id);
      }
    }
    if (lost.length) this.interrupted(lost, 'mux', now);
    if (ended.length) pruneLastLive(this.db, listAliveRuns(this.db, this.deviceId).map((r) => r.id));
    if (ended.some((e) => e.endReason === 'exited' || e.endReason === 'lost')) this.reviveWatchUntil = now + REVIVE_WATCH_MS;
    this.revive(names, shellTabs.map((t) => t.tmuxName), now);
    return { ended, closedTabs };
  }

  /**
   * 一覧に無い run の claude が、まだ動いているか。
   * pid が生きていて、Claude の登録にそのセッションがその pid で載っているときだけ真にする。
   * pid だけで見ると、OS が pid を別のプロセスに使い回したとき、永久に閉じなくなる。登録を読む口が無ければ、pid の生存だけで決める。
   */
  private stillRunning(run: RunDto): boolean {
    if (run.pid === null) return this.servedByHangar(this.providerOf(run.sessionId)) && this.wrapperAlive(run);
    if (!(this.deps.pidAlive ?? isAlive)(run.pid)) return false;
    if (!this.deps.live) return true;
    const s = this.db.prepare('select provider, provider_session_id from sessions where id = ?').get(run.sessionId) as { provider: string; provider_session_id: string } | undefined;
    return !!s && this.agents.of(s.provider).live.isRunning(s.provider_session_id, run.pid);
  }

  /**
   * hangar が持つ serve につながる画面（opencode の TUI）を起動した包みが、まだ動いているか。
   * その run には pid が無い（linkRegistry が serve の pid を書かない）ので、包み（hangar-run.sh、hangar-run.mjs）が run のログの頭に書く `start pid=` を読む。
   * Windows の psmux は、混んだときに一覧からセッションが一瞬抜ける（issue #258）。
   * 閉じると serve も止める（release の tui-gone）ので、抜けた間も包みが動いていれば、TUI は閉じていないと見る。
   * 包みは TUI が終わると自分も終わる（異常終了のときは Enter を待つが、その間は画面が一覧に残る）。
   * pid は使い回されるので、包みの起動時刻が run の起動の少し前（STRAY_SLACK_MS）より後のときだけ使う。
   * 起動時刻は Windows では PowerShell に聞くので、run ごとに 1 回だけ聞いて覚える。
   */
  private wrapperAlive(run: RunDto): boolean {
    let pid = this.wrapperPids.get(run.id);
    if (pid === undefined) {
      pid = this.wrapperPidOf(run);
      this.wrapperPids.set(run.id, pid);
    }
    return pid !== null && (this.deps.pidAlive ?? isAlive)(pid);
  }

  private wrapperPidOf(run: RunDto): number | null {
    const pid = readWrapperPid(runLogPath(this.deps.home, run.id));
    if (pid === null || !(this.deps.pidAlive ?? isAlive)(pid)) return null;
    const raw = this.procs().startTimeOf(pid);
    const at = raw === null ? null : parseProcStart(raw);
    if (at === null || at < run.startedAt - STRAY_SLACK_MS) return null;
    return pid;
  }

  /**
   * 一覧にある tmux 名のうち、生きた run もシェルタブも持たないものについて、閉じた run を同じ run として開き直す。
   * 選ぶのは、この端末の run で、同じ tmux 名、exited か lost で閉じ、そのセッションに生きた run が他に無い、最も新しい行である。
   * killed と parked は hangar が止めにいったものなので、画面が残っていても生き返らせない。
   * ほかの PC から止めてほしいと頼まれた run（取り下げられていない takeovers の宛先）と、ほかの PC が後から始めた会話の古い run も生き返らせない。引き継がれた会話をローカルで動かし直すと、二つの PC で同じ会話が動くためである。
   * 閉じたときに MCP の設定と秘密は消している。秘密は作り直せないので、生き返った claude からは hangar の MCP を使えない（受け入れる）。
   * 画面には起動と同じ知らせ（runStarted）を出し、ターミナルと入力欄を戻す。
   */
  private revive(names: Set<string>, tabNames: string[], now: number): RunDto[] {
    const taken = new Set([...listAliveRuns(this.db, this.deviceId).map((r) => r.tmuxName), ...tabNames]);
    const candidates = [...names].filter((n) => !taken.has(n));
    if (candidates.length === 0) return [];
    const rows = this.db.prepare(`select r.* from runs r join sessions s on s.id = r.session_id and s.deleted_at is null
      where r.deleted_at is null and r.device_id = ? and r.ended_at is not null and r.end_reason in ('exited', 'lost')
        and r.tmux_name in (${candidates.map(() => '?').join(',')})
        and not exists (select 1 from takeovers t where t.run_id = r.id and t.cancelled_at is null and t.deleted_at is null)
        and not exists (select 1 from runs o where o.session_id = r.session_id and o.device_id <> r.device_id and o.deleted_at is null and o.started_at > r.started_at)
      order by r.started_at desc`).all(this.deviceId, ...candidates) as Record<string, unknown>[];
    const seen = new Set<string>();
    const out: RunDto[] = [];
    let forgot = false;
    for (const row of rows) {
      const name = row.tmux_name as string;
      if (seen.has(name)) continue;
      seen.add(name);
      // hangar が持つ serve につながる画面は、run を閉じたときに serve を止めているので、生き返らせても使えない。残った画面を閉じる。
      if (this.servedByHangar(this.providerOf(row.session_id as string))) {
        this.deps.panes?.close(name);
        continue;
      }
      if (aliveRunForSession(this.db, row.session_id as string, this.deps.deviceId, this.now())) continue;
      upsertShared(this.db, 'runs', { ...row, ended_at: null, end_reason: null, heartbeat_at: now }, this.deviceId);
      if (forgetInterruption(this.db, row.id as string)) forgot = true;
      const run = getRun(this.db, row.id as string)!;
      out.push(run);
      this.emit('runStarted', { run, sessionId: run.sessionId, tabs: listTabs(this.db, run.id) });
    }
    if (forgot) this.emit('interrupted', interruptedGroup(this.db));
    if (out.length) console.log(`[runs] tmux セッションが残っていた run を ${out.length} 件生き返らせました`);
    return out;
  }

  /** その hangar の会話の provider。行が無ければ Claude Code と見る。 */
  private providerOf(sessionId: string): string {
    return (this.db.prepare('select provider from sessions where id = ?').get(sessionId) as { provider: string } | undefined)?.provider ?? DEFAULT_AGENT;
  }

  /** 中断の束を記録し、新しい群を知らせる。 */
  private interrupted(runs: RunDto[], cause: InterruptCause, at: number): void {
    recordInterruption(this.db, runs, cause, at);
    this.emit('interrupted', interruptedGroup(this.db));
  }

  /**
   * Claude の登録から、生きた run ごとの最後の状態を覚える（中断の群の並びと行の文に使う）。
   * linkRegistry が登録の変化のたびに呼ぶ。最初の読み取りは onChange を通らないので、起動の組み立ても一度呼ぶ。
   */
  noteLastLive(live: LiveSessionDto[]): void {
    const byUuid = new Map(live.map((l) => [l.sessionId, l]));
    const now = this.now();
    for (const run of listAliveRuns(this.db, this.deviceId)) {
      const s = this.db.prepare('select provider_session_id from sessions where id = ?').get(run.sessionId) as { provider_session_id: string } | undefined;
      const l = s ? byUuid.get(s.provider_session_id) : undefined;
      if (l) noteLastLive(this.db, run.id, l.status, now);
    }
    this.shareLive(live, byUuid, now);
  }

  /** 生きた run の状態と止まっている理由と裏だけの印を、共有の行へ載せる（変わったときだけ、liveShare.ts）。 */
  private shareLive(live: LiveSessionDto[], byUuid: Map<string, LiveSessionDto>, now: number): void {
    const alive = listAliveRuns(this.db, this.deviceId);
    if (alive.length === 0) return;
    const reasons = stopReasonsOf(this.db, live, now);
    for (const run of alive) {
      const s = this.db.prepare('select provider_session_id from sessions where id = ?').get(run.sessionId) as { provider_session_id: string } | undefined;
      const l = s ? byUuid.get(s.provider_session_id) : undefined;
      if (l) this.liveShare.observe(run.id, l.status, reasons.reason(l.sessionId), l.aside ?? null);
    }
  }

  /**
   * サーバ起動時に、生きているはずの run のうち tmux セッションが無いものを lost で閉じる。
   * tmux の設定が無いときは、そのセッションにはもう繋げないので閉じてよい。
   * tmux を呼べなかったときは観測できていないので、何も閉じない。
   */
  recoverAtStartup(): RunDto[] {
    const listed = this.deps.panes ? this.deps.panes.list() : [];
    if (listed === null) return [];
    const names = new Set(listed);
    const out: RunDto[] = [];
    // tick と同じく、消えたタブを先に閉じる。
    for (const t of this.openShellTabs()) if (!names.has(t.tmuxName)) this.closeTabRow(t.id);
    for (const run of listAliveRuns(this.db, this.deviceId)) {
      // hangar が持つ serve につながる画面（opencode の TUI）は、前の hangar から引き継いだ serve につなぎ直す（hangar を閉じても会話は続く）。
      // serve を失っていれば（hangar が落ちて Windows で道連れになった、前の版が止めた）画面を閉じ、中断として lost で閉じる。
      // 開いていない会話の serve は起動しない。続けるときは利用者が「再開」で serve を再起動する。
      if (names.has(run.tmuxName) && this.servedByHangar(this.providerOf(run.sessionId)) && !this.reattach(run)) {
        this.deps.panes?.close(run.tmuxName);
        names.delete(run.tmuxName);
      }
      if (!names.has(run.tmuxName)) {
        const e = this.end(run.id, 'lost');
        if (e) out.push(e);
      }
    }
    // lost で閉じた run は、ホームのバナーの「前回実行中」の群になる。無ければ前の群を残す。
    if (out.length) {
      this.interrupted(out, 'restart', this.now());
      this.reviveWatchUntil = this.now() + REVIVE_WATCH_MS;
    }
    // 前のサーバが閉じたが、tmux の画面は残っている run を生き返らせる（tick の revive と同じ）。
    this.revive(names, this.openShellTabs().map((t) => t.tmuxName), this.now());
    pruneLastLive(this.db, listAliveRuns(this.db, this.deviceId).map((r) => r.id));
    // 前回サーバが落ちた拍子に残った設定と秘密も、ここで落とす。
    // tmux の上で生き残った run の分は残る。その claude は再起動後も同じ秘密で繋ぎに来る。
    const alive = listAliveRuns(this.db, this.deviceId);
    // 信頼の確認の監視は起動したときにしか付かない。確認が出たまま hangar を再起動すると、誰も見ずに止まったままになるので付け直す。
    // 登録がまだ無い Claude Code の run だけが対象で、監視は登録が現れたら自分で止まる。
    const panes = this.deps.panes;
    if (panes) {
      // ログイン成功の画面の監視は、登録の有無によらず、生きた Claude Code の run すべてに付け直す。
      for (const run of alive) {
        if (names.has(run.tmuxName) && this.providerOf(run.sessionId) === DEFAULT_AGENT) this.watchLoginEnter(run.id, run.sessionId, run.tmuxName, panes);
      }
      const registered = new Set(this.deps.claude.live.current().map((l) => l.sessionId));
      for (const run of alive) {
        if (this.trustWatches.has(run.id) || !names.has(run.tmuxName) || this.providerOf(run.sessionId) !== DEFAULT_AGENT) continue;
        const s = this.db.prepare('select id, provider_session_id, cwd, project_id from sessions where id = ?').get(run.sessionId) as { id: string; provider_session_id: string; cwd: string; project_id: string | null } | undefined;
        if (!s || registered.has(s.provider_session_id)) continue;
        this.watchTrust(run.id, run.sessionId, resumeTarget(this.db, this.deps.deviceId, s)?.path ?? s.cwd, run.tmuxName, panes);
      }
    }
    this.pruneMcpConfigs(alive.map((r) => r.sessionId));
    this.pruneSecretEnvs(alive.map((r) => r.id));
    return out;
  }

  /** 生きている run のもの以外の秘密の環境のファイルを落とす（launch/secretEnv.ts）。掃除の失敗で起動を止めない。 */
  private pruneSecretEnvs(aliveRunIds: string[]): void {
    try {
      pruneSecretEnvs(this.deps.home, aliveRunIds);
    } catch (e) {
      console.error('[runs] 秘密の環境のファイルの掃除に失敗しました', e instanceof Error ? e.message : e);
    }
  }

  /**
   * attach の前に書く起動し直しの設定（driver の AttachRespawn）。書く先が無ければ undefined で、今までどおり attach する。
   * Claude Code のバックグラウンドのサービスは、/bg の時の起動の引数（respawnFlags）のまま claude を起動し直す。
   * そこには前の会話（付け替える前の hangar の ID）の設定のパスが入っていて、そのファイルは消えているか、鍵が無効になっている。
   * そこで、そのパスのうち hangar の MCP の置き場の中を指すものに、今の会話の宛先と新しい鍵を書く。
   * ジョブの記録はアカウントのディレクトリ（env の CLAUDE_CONFIG_DIR、最初のアカウントは claudeDir）の jobs にある。
   * 読めない、形が違うときは、compat の cli のずれとして記録する。
   */
  private attachRespawn(s: { id: string; project_id: string | null }, cwd: string, jobId: string, env: Record<string, string>): AttachRespawn | undefined {
    const r = readJobState(env.CLAUDE_CONFIG_DIR || this.deps.claudeDir, jobId);
    if ('drift' in r) {
      this.deps.compat?.note({ contract: 'cli', value: r.drift, version: null });
      return undefined;
    }
    const targets = mcpRespawnTargets(r.job.respawnFlags, this.deps.home);
    if (!targets.mcpConfig && !targets.settings) return undefined;
    // 宛先、鍵、統括の permissions は、通常の起動と同じ組み立て（baseInput）から取る。鍵はここで新しく発行する。
    const spec = this.baseInput(s.id, s.project_id, cwd, {});
    return { targets, spec: { hangarSessionId: spec.hangarSessionId, mcp: spec.mcp, ...(spec.permissions ? { permissions: spec.permissions } : {}) } };
  }

  /** どのアカウントのディレクトリでも、終わっていないバックグラウンドのジョブ。読めなければ空にする。 */
  private unfinishedJobs(): JobState[] {
    try {
      return listUnfinishedJobs(this.accounts.claudeConfigDirs());
    } catch (e) {
      console.error('[runs] could not read background job records', e instanceof Error ? e.message : e);
      return [];
    }
  }

  /** その Claude Code の会話が、終わっていないバックグラウンドのジョブとして動いているか。 */
  private hasUnfinishedJob(sessionId: string): boolean {
    if (this.providerOf(sessionId) !== DEFAULT_AGENT) return false;
    const psid = (this.db.prepare('select provider_session_id from sessions where id = ?').get(sessionId) as { provider_session_id: string } | undefined)?.provider_session_id;
    return !!psid && this.unfinishedJobs().some((j) => j.sessionId === psid);
  }

  /**
   * 生きている run のもの以外の MCP 設定と秘密を落とす。掃除の失敗で起動を止めない。
   * 終わっていないバックグラウンドのジョブが起動し直しに使う設定ファイル（respawnFlags の指す名前）と、そのジョブの会話の秘密は残す。
   */
  private pruneMcpConfigs(aliveSessionIds: string[]): void {
    const jobs = this.unfinishedJobs();
    const jobFileIds = jobs.flatMap((j) => Object.values(mcpRespawnTargets(j.respawnFlags, this.deps.home)).map((p) => path.basename(p).split('.')[0]!));
    const jobSessionIds = jobs.flatMap((j) => (j.sessionId ? (this.db.prepare('select id from sessions where provider_session_id = ?').all(j.sessionId) as { id: string }[]).map((r) => r.id) : []));
    try {
      pruneMcpConfigs(this.deps.home, [...aliveSessionIds, ...jobFileIds]);
    } catch (e) {
      console.error('[runs] MCP 設定の掃除に失敗しました', e instanceof Error ? e.message : e);
    }
    try {
      pruneMcpSecrets(this.db, [...aliveSessionIds, ...jobSessionIds]);
    } catch (e) {
      console.error('[runs] MCP の秘密の掃除に失敗しました', e instanceof Error ? e.message : e);
    }
  }

  private get deviceId(): string {
    return this.deps.deviceId;
  }

  /** レジストリ（~/.claude/sessions）の項目を Claude の UUID で run に結びつけ、pid を書く。 */
  linkRegistry(live: LiveSessionDto[]): void {
    // 登録が変わった（claude が終わった、動き出した）。終わった claude の画面が閉じるのを、しばらく短い周期で見る。
    this.stir();
    this.noteLastLive(live);
    const byUuid = new Map(live.map((l) => [l.sessionId, l]));
    for (const run of listAliveRuns(this.db, this.deviceId)) {
      const s = this.db.prepare('select provider, provider_session_id from sessions where id = ?').get(run.sessionId) as { provider: string; provider_session_id: string } | undefined;
      const l = s ? byUuid.get(s.provider_session_id) : undefined;
      // 信頼の確認の行（pid が無い）は、claude の登録ではない。pid を書かない。
      if (!l || l.pid === run.pid || isFolderTrustRow(l)) continue;
      // opencode の行の pid は serve の pid で、run のプロセス（TUI）ではない。書くと、TUI が閉じても serve が生きている間は stillRunning が真のままになり、run を閉じられない。
      if (this.servedByHangar(s!.provider)) continue;
      const row = this.db.prepare('select * from runs where id = ?').get(run.id) as Record<string, unknown>;
      upsertShared(this.db, 'runs', { ...row, pid: l.pid }, this.deviceId);
      this.emit('runUpdated', getRun(this.db, run.id)!);
    }
  }

  /** そのセッションの生きた run（どの PC のものでも）。MCP の stop_session と resume_session が、止める・再開する前に引く。 */
  aliveRun(sessionId: string): RunDto | null {
    return aliveRunForSession(this.db, sessionId, this.deps.deviceId, this.now());
  }

  /** run を止める。タブも閉じ、killed で終わらせる。ほかの PC に引き継ぐために止めたときは taken_over で終わらせる。 */
  kill(runId: string, reason: 'killed' | 'taken_over' = 'killed'): RunDto {
    const run = getRun(this.db, runId);
    if (!run) throw new RunError(404, msg('run.error.notFound'));
    if (run.endedAt !== null) throw new RunError(409, msg('run.error.alreadyEnded'));
    for (const t of listTabs(this.db, runId)) if (t.kind === 'shell') this.closeTab(t.id);
    this.release(run.sessionId, 'killed');
    const panes = this.deps.panes;
    panes?.close(run.tmuxName);
    // 落とせたことを一覧で確かめてから閉じる（park と同じ）。まだ残っているなら、見回りが消えたのを見てから閉じる。
    // 確かめずに閉じると、動いている画面を hangar が見失い、同じセッションの二重起動を許してしまう。
    if (panes && reason === 'killed') {
      const listed = panes.list();
      if (listed !== null && listed.includes(run.tmuxName)) {
        this.parking.set(runId, 'killed');
        return run;
      }
    }
    return this.end(runId, reason) ?? run;
  }

  /**
   * 区切り（Done・Archived）を付けたセッションの Claude を止める。止めるものがあれば true を返す。
   * kill と違い、シェルのタブは残す。利用者がそこで動かしているサーバなどを、印を付けただけで落とさないためである。
   * この端末の生きた run は、tmux から消えたのを確かめてから parked で終わらせる。hangar の run が無いバックグラウンドのセッションは、本体だけを止める。
   * 外のターミナルや VS Code で動く claude には触らない（run もバックグラウンドの id も無いので、ここでは何も起きない）。
   */
  park(sessionId: string): boolean {
    const run = listAliveRuns(this.db, this.deviceId).filter((r) => r.sessionId === sessionId).at(-1) ?? null;
    const background = this.release(sessionId, 'parked');
    const panes = this.deps.panes;
    // tmux が無ければ run には触らない。止められていないのに run を閉じると、動いている claude を hangar が見失う。
    if (!run || !panes) return background;
    panes.close(run.tmuxName);
    this.parking.set(run.id, 'parked');
    // 落とせたことを一覧で確かめてから閉じる。確かめられなければ、次の見回り（tick）に任せる。
    // すぐ閉じるのは、claude が登録から消えてから見回りが来るまでの間、画面に「起動しています」と出さないためである。
    const listed = panes.list();
    if (listed !== null && !listed.includes(run.tmuxName)) this.end(run.id, 'parked');
    return true;
  }

  /**
   * 止めにいくときに、エージェントの側で要る後始末を driver に頼む（agent/types.ts の release）。止めにいったら true を返す。
   * Claude は、バックグラウンドのサービスが持つセッションなら、その本体も止める。
   * attach の run の tmux を落としても画面の口が閉じるだけで、claude は動き続けるからである。
   * 止め終わるのは待たない。失敗しても run は閉じ、ログにだけ残す。
   */
  private release(sessionId: string, cause: 'killed' | 'parked' | 'tui-gone'): boolean {
    const s = this.db.prepare('select provider, provider_session_id, cwd from sessions where id = ?').get(sessionId) as { provider: string; provider_session_id: string; cwd: string } | undefined;
    if (!s) return false;
    const r = this.agents.of(s.provider).launch.release({ sessionId, providerSessionId: s.provider_session_id, cwd: s.cwd }, cause);
    if (typeof r === 'boolean') return r;
    r.catch((e) => console.error('[runs] release failed', this.safeError(e)));
    return true;
  }

  /**
   * 周期の見回りの 1 回。一覧は psmux を起動するので、Windows では 1 回に数十 ms かかる（issue #534）。その間サーバを止めないよう、待たずに読む。
   * 読んでいる間に画面を作るか閉じたら、その一覧は古いので捨てて次の回に任せる。作ったばかりのシェルタブは、古い一覧に無いだけで閉じてしまう。
   */
  private poll(): void | Promise<void> {
    const panes = this.deps.panes;
    if (!panes?.listAsync || !this.hasWatched()) {
      this.tick();
      return;
    }
    const changes = this.paneChanges;
    return panes.listAsync().then((listed) => {
      if (this.pacer === null || changes !== this.paneChanges) return;
      this.tick(listed);
    });
  }

  /**
   * 終了検知の周期起動。tick の失敗でサーバが落ちないよう、必ず捕まえる。
   * stir の後 RUN_STIR_MS の間は intervalMs ごとに、それ以外は idleMs ごとに見る（2026-10-14、0.6.1）。
   * tmux の一覧の読み取りは子プロセスを 1 つ起動するので、待機中（何も出入りしない間）は間を空ける。
   * claude が終わると登録が変わり（linkRegistry）、そこで stir するので、claude の終わりは今までどおり数秒で検出する。
   * idleMs が検出するのは、見ていないシェルタブで exit したことと、tmux のサーバごと落ちたことである。
   */
  startPolling(intervalMs = 2000, idleMs = intervalMs): void {
    if (this.pacer) return;
    this.pacer = new Pacer({
      run: () => this.poll(),
      fastMs: intervalMs,
      slowMs: idleMs,
      fast: () => this.now() - this.stirredAt < RUN_STIR_MS,
      onError: (e) => console.error('[runs]', e instanceof Error ? e.message : e),
    });
    this.pacer.start();
    const timers = this.deps.timers ?? { setInterval, clearInterval };
    this.wrapperWatch = timers.setInterval(() => {
      try {
        this.watchWrappers();
      } catch (e) {
        console.error('[runs]', e instanceof Error ? e.message : e);
      }
    }, WRAPPER_WATCH_MS);
    (this.wrapperWatch as { unref?: () => void }).unref?.();
  }

  /**
   * hangar が持つ serve につながる生きた run（opencode。pid が無い）の、TUI の包みが終わったかを見る（WRAPPER_WATCH_MS ごと）。
   * 終わっていたら、次の見回りをすぐに回す。見回りは、一覧から 1 回抜けただけでその run を閉じ、serve を止める（release の tui-gone）。
   * 包みの pid は run のログの `start pid=` から読む。ログは run ごとで、包み自身が起動時に書くので、起動時刻は確かめない。
   * pid が使い回されて生きて見えるだけなら、これまでどおりの見回り（wrapperAlive は起動時刻も確かめる）に任せる。
   * 新しく終わったと見た run の ID を返す（試験のため）。
   */
  watchWrappers(): string[] {
    const gone: string[] = [];
    for (const run of listAliveRuns(this.db, this.deviceId)) {
      if (run.pid !== null || this.wrappersGone.has(run.id) || !this.servedByHangar(this.providerOf(run.sessionId))) continue;
      let pid = this.watchedWrappers.get(run.id);
      if (pid === undefined) {
        const read = readWrapperPid(runLogPath(this.deps.home, run.id));
        if (read === null) continue;
        pid = read;
        this.watchedWrappers.set(run.id, pid);
      }
      if ((this.deps.pidAlive ?? isAlive)(pid)) continue;
      this.wrappersGone.add(run.id);
      gone.push(run.id);
    }
    if (gone.length) {
      this.stirredAt = this.now();
      this.pacer?.kick(0);
    }
    return gone;
  }

  /** 画面が閉じそうなことが起きた（run の出入り、登録の変化、端末の中継の終わり）。しばらく短い周期で見る。 */
  stir(): void {
    this.stirredAt = this.now();
    this.pacer?.kick();
  }

  stop(): void {
    this.pacer?.stop();
    this.pacer = null;
    if (this.wrapperWatch) (this.deps.timers ?? { setInterval, clearInterval }).clearInterval(this.wrapperWatch);
    this.wrapperWatch = null;
    for (const stop of this.remoteWatches.values()) stop();
    this.remoteWatches.clear();
    for (const w of this.trustWatches.values()) { w.stop(); this.deps.trustLive?.clear(w.providerSessionId); }
    this.trustWatches.clear();
    for (const stop of this.loginWatches.values()) stop();
    this.loginWatches.clear();
  }

  /** 開いているシェルタブ。Claude が終了した run のタブも含める。 */
  private openShellTabs(): TabDto[] {
    return listActiveRuns(this.db, this.deviceId)
      .flatMap((r) => listTabs(this.db, r.id))
      .filter((t) => t.kind === 'shell');
  }

  /** run_tabs の行を閉じる。tmux は触らない。 */
  private closeTabRow(tabId: string): TabDto | null {
    const row = this.db.prepare('select * from run_tabs where id = ? and deleted_at is null').get(tabId) as Record<string, unknown> | undefined;
    if (!row || row.closed_at !== null) return null;
    const now = this.now();
    upsertShared(this.db, 'run_tabs', { ...row, closed_at: now }, this.deviceId);
    const run = this.db.prepare('select session_id from runs where id = ?').get(row.run_id) as { session_id: string };
    const tab: TabDto = { id: row.id as string, runId: row.run_id as string, sessionId: run.session_id, kind: 'shell', title: (row.title as string | null) ?? this.tr('run.tab.shell'), tmuxName: row.tmux_name as string, createdAt: row.created_at as number, closedAt: now };
    this.emit('tabChanged', tab);
    return tab;
  }

  /**
   * 同じ cwd で利用者のログインシェルを起動した独立の tmux セッションをタブとして足す。
   * opts.then はシェルより先に起動するコマンドで、ターミナルの中で動くエディタ（任意のコマンドの「シェルタブで開く」）に使う。title はそのタブの名前。
   */
  openTab(runId: string, opts: { then?: string[]; title?: string } = {}): TabDto {
    const run = getRun(this.db, runId);
    if (!run) throw new RunError(404, msg('run.error.notFound'));
    const s = this.session(run.sessionId);
    // ほかの PC で作った会話の sessions.cwd は、その PC のパスのままである。再開と同じ読み替えを通す。
    const { path: cwd } = this.cwdFor(s);
    const panes = this.precheck(cwd);
    // 番号は閉じた行も数えて振る。閉じたタブの番号は再利用しない。
    const n = (this.db.prepare('select count(*) c from run_tabs where run_id = ?').get(runId) as { c: number }).c + 1;
    const tmuxName = `${run.tmuxName}-t${n}`;
    // タブも tmux サーバの全体の環境を継ぐ。別のセッションの印を持ったシェルで claude を打たせない。
    const command = shellTabCommand({ shell: this.deps.shell, unset: RUN_DROPPED_ENV, then: opts.then });
    try {
      panes.open({ name: tmuxName, cwd, command, env: withUtf8Locale() });
    } catch (e) {
      throw new RunError(400, msg('run.tab.shellFailed', { reason: this.safeError(e) }));
    }
    const id = newId();
    upsertShared(this.db, 'run_tabs', { id, run_id: runId, tmux_name: tmuxName, title: opts.title ?? this.tr('run.tab.shellTitle', { n }), created_at: this.now(), closed_at: null }, this.deviceId);
    const tab = getTab(this.db, id)!;
    this.emit('tabChanged', tab);
    return tab;
  }

  /** シェルタブを閉じる。Claude のタブは run の停止でしか閉じられない。 */
  closeTab(tabId: string): TabDto {
    const t = getTab(this.db, tabId);
    if (!t) throw new RunError(404, msg('run.tab.notFound'));
    if (t.kind === 'agent') throw new RunError(400, msg('run.tab.agentNotClosable'));
    this.deps.panes?.close(t.tmuxName);
    return this.closeTabRow(tabId) ?? t;
  }

  /** 生きた run と、開いたシェルタブが残る run。UI の bootstrap と GET /api/runs が使う。 */
  listAlive(): { runs: RunDto[]; tabs: TabDto[] } {
    const runs = listActiveRuns(this.db, this.deps.deviceId);
    return { runs, tabs: runs.flatMap((r) => listTabs(this.db, r.id)) };
  }

  getRun(id: string): RunDto | null {
    return getRun(this.db, id);
  }

  getTab(id: string): TabDto | null {
    return getTab(this.db, id);
  }

  /**
   * 端末として繋いでよいタブ。繋げないものは null にする。
   * 終了した run の Claude のタブは繋ぎ先の tmux セッションがもう無い。
   * そこへ attach しようとすると tmux の前方一致で同じ run のシェルタブに落ち、
   * 利用者は Claude のペインのつもりで自分のシェルに打鍵してしまう。
   * シェルタブは run が終わった後も残るので、そちらは繋いでよい。
   */
  attachTarget(tabId: string): TabDto | null {
    const t = this.getTab(tabId);
    if (!t) return null;
    if (t.kind === 'agent' && this.getRun(t.runId)?.endedAt != null) return null;
    return t;
  }

  /** run ごとの跳ぶ操作の列。続けて押されても、前の操作のキーと混ざらないように 1 つずつ流す。 */
  private paneOps = new Map<string, Promise<unknown>>();

  private agentPane(runId: string): PaneIo {
    const run = this.getRun(runId);
    if (!run) throw new RunError(404, msg('run.error.notFound'));
    if (run.endedAt !== null) throw new RunError(409, msg('run.error.alreadyEnded'));
    const panes = this.panes();
    return {
      capture: () => panes.capture(run.tmuxName),
      // ctrl+o だけはキーの名前で送り、ほかは 1 文字として送る。{ や q をキーの名前として読ませない。
      send: (key) => (key === 'C-o' ? panes.sendKey(run.tmuxName, 'ctrl+o') : panes.sendText(run.tmuxName, key)),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    };
  }

  /**
   * tmux の名前の画面にいま見えている文字（MCP の read_session_screen が使う）。
   * 在る画面の名前に無ければ null。一覧が観測できなかったときは、確かめずに読む。
   */
  readScreen(tmuxName: string): string | null {
    const panes = this.panes();
    const names = panes.list();
    if (names !== null && !names.includes(tmuxName)) return null;
    return panes.capture(tmuxName);
  }

  /** tmux の名前の画面の入力欄が空か（MCP の send_to_session が貼る前に使う）。読めなければ空と言わない。 */
  async inputEmpty(tmuxName: string, agent: string): Promise<boolean> {
    const cap = await this.panes().captureStyled?.(tmuxName);
    return cap != null && inputEmptyFor(agent, cap);
  }

  /**
   * tmux の名前の画面へ、text を 1 つの入力として送信し、submit なら Enter で確定する（MCP の send_to_session が使う）。
   * 複数行は 1 回の貼り付けで送信する。send-keys は 1 行ごとに Enter を打つのと変わらず、入力が行ごとに確定してしまう。
   * 貼れない裏（psmux が貼り付けを断ったときなど）では、1 行の text に限って素の文字で打ち込む。複数行は投げる。
   * Enter の前に短い間を置く。TUI が貼り付けを入力欄へ取り込み終えてから確定するためである。
   */
  async sendInput(tmuxName: string, text: string, submit: boolean): Promise<void> {
    const panes = this.panes();
    const names = panes.list();
    if (names !== null && !names.includes(tmuxName)) throw new Error(`pane not found: ${tmuxName}`);
    try {
      if (!panes.pasteText) throw new Error('paste is not supported by this multiplexer');
      panes.pasteText(tmuxName, text);
    } catch (e) {
      if (text.includes('\n')) throw e;
      panes.sendText(tmuxName, text);
    }
    if (!submit) return;
    await new Promise((r) => setTimeout(r, SEND_SUBMIT_DELAY_MS));
    panes.sendKey(tmuxName, 'enter');
  }

  private queuePane<T>(runId: string, op: () => Promise<T>): Promise<T> {
    const next = (this.paneOps.get(runId) ?? Promise.resolve()).catch(() => {}).then(op);
    this.paneOps.set(runId, next);
    void next.finally(() => { if (this.paneOps.get(runId) === next) this.paneOps.delete(runId); }).catch(() => {});
    return next;
  }

  /**
   * Claude のタブを transcript の中の指示へ跳ばす。手順と送るキーの制限は promptJump.ts にある。
   * 跳べないエージェント（caps.promptJump が偽の opencode）は、画面を読む前に 400 で断る。キーを送らず、互換のずれとしても数えない。
   */
  jumpToPrompt(runId: string, heads: string[], index: number, from: JumpFrom): Promise<JumpResult> {
    const io = this.agentPane(runId);
    this.assertCan(this.session(this.getRun(runId)!.sessionId), 'promptJump');
    // 画面の目印が続けて見つからなかったら、Claude Code との互換のずれとして記録する（provider/claude-code/compat/screen.ts）。
    // 1 回の見落としは描き直しの遅れなどでも起きるので、門を通して数える。跳び方そのものは変えない。
    return this.queuePane(runId, async () => {
      const missing: ScreenMark[] = [];
      const result = await jumpToPrompt(io, heads, index, from, (mark) => missing.push(mark));
      for (const mark of this.screenMisses.observe(missing, result)) this.deps.compat?.note(screenDrift(mark));
      return result;
    });
  }

  /**
   * Claude のタブが transcript を開いていれば閉じて、入力欄のある画面へ戻す。
   * 跳べないエージェントは transcript に入れていないので、画面に触らずに何もしなかったと返す（「最新へ」で呼ばれても断らない）。
   */
  leaveTranscript(runId: string): Promise<{ left: boolean }> {
    const io = this.agentPane(runId);
    if (!this.agentOf(this.session(this.getRun(runId)!.sessionId)).caps.promptJump) return Promise.resolve({ left: false });
    return this.queuePane(runId, async () => ({ left: await leaveTranscript(io) }));
  }
}

/** 包みのログの頭だけを読む長さ。`start pid=` は包みが最初に書く行である。 */
const WRAPPER_LOG_HEAD_BYTES = 4096;

/** run のログの頭から、包みが書いた `start pid=` の pid を読む。無ければ null。 */
function readWrapperPid(log: string): number | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(log, 'r');
    const buf = Buffer.alloc(WRAPPER_LOG_HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const m = /\bstart pid=(\d+)\b/.exec(buf.subarray(0, n).toString('utf8'));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}
