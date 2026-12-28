import { codexEnabledOf, opencodeEnabledOf, opencodeFallbackModel, type NewSessionSeed, type OpencodeOptionsDto, type PeerDeviceDto, type ProjectStatus, type SessionDto, type Translate } from '@agent-hangar/shared';
import type { LaunchPrefs, NewSessionDraft, State } from '../mediator/types.ts';
import { hasMultipleAccounts, type CodexOptionsState, type OpencodeOptionsState, type Store } from '../store/store.ts';
import type { FolderInspectState } from '../store/folderInspect.ts';
import { SCRATCH_PREFS } from '../mediator/launch.ts';
import { approveText, isPickableAccount, loggedOutText, presentAccounts, presentCodexAccounts, type AccountView } from './accounts.ts';
import { relativeTime } from './format.ts';
import { translatorOf } from './i18n.ts';
import { presentLaunchPrep, type LaunchPrepView } from './launchPrep.ts';
import { defaultPeerPick } from './peerChoice.ts';
import { headerAccount } from './shell.ts';

export type NewSessionProject = { id: string; name: string; path: string | null; status: ProjectStatus; lastActivity: string };
export type NewSessionProps = {
  projects: NewSessionProject[];
  /** この PC にディレクトリの無いプロジェクト。別の PC を選んだときだけ、その PC にディレクトリがあれば候補に混ぜる。省けば無し。 */
  away?: NewSessionProject[];
  recentIds: string[];
  /** 別の PC を選んだときの「最近」。この PC と ほかの PC のプロジェクトを合わせて数える。省けば recentIds。 */
  recentAnywhere?: string[]; projectId: string | null; submitting: boolean; error: string | null; /** 失敗が、リンクの場所のファイルの衝突だけのとき、修復のダイアログへ進める先。 */ errorRepair?: { agent: 'claude-code' | 'codex'; accountId: string } | null; scratch: boolean;
  /** 前に閉じたときの書きかけ。開いたときの名前と初期プロンプトにする。 */
  draft: NewSessionDraft | null;
  /** 埋めて開いたときの種（「エージェントで調査…」）。あれば下書きを読まず、閉じても書かない。 */
  seed?: NewSessionSeed | null;
  /** 詳細のプロジェクトごとの前回値。鍵はプロジェクトの id で、クイックセッションは ':scratch' である。 */
  prefs: Record<string, LaunchPrefs>;
  /** ワークスペース直下の未登録のフォルダ。store のプロジェクトのパスは除いてある（作った直後に残らないように）。 */
  dirs: { name: string; path: string }[];
  /**
   * store のプロジェクトのフォルダ名（小文字）。アーカイブも含む。
   * 同じ名前のフォルダは作れない（409）ので、「『語』を新しいフォルダとして作る」をこの名前には出さない。
   * APFS は大文字小文字を区別しないので、小文字でそろえて比べる。
   */
  takenNames: string[];
  /** 新しいフォルダの作り先の表示に使う。設定が読めていなければ null。 */
  workspaceRoot: string | null;
  /** デスクトップアプリの中か。Finder の操作はデスクトップアプリの中だけで出す。 */
  desktop: boolean;
  /** Finder で選んだフォルダ。n は選んだ回数で、開いた時点より新しいものだけをダイアログが使う。 */
  picked: { path: string; n: number } | null;
  /** 作ってから起動する送信で、作れた後に起動だけ失敗したときのプロジェクト。ダイアログはこれを選び直す。 */
  createdProjectId: string | null;
  /** どのアカウントで起動するかのチップ。アカウントが 1 件以下なら null で、段ごと出さず、起動の params にも account を入れない。 */
  accounts: NewSessionAccounts | null;
  /** Codex を選んだときのアカウントのチップ。決まりは accounts と同じ（2 件以上のときだけ）。opencode にはチップを出さない。 */
  codexAccounts?: NewSessionAccounts | null;
  /** 前回値にモデルが無いときのモデルのチップの初めの値（設定の既定のモデル）。null と省略は Claude Code の既定。 */
  defaultModel?: string | null;
  /** worktree のチップをオンにして開くか（同じファイルの編集の警告の「worktree で新しいセッション」から開いたとき）。名前はダイアログが付ける。 */
  worktree?: boolean;
  /** はじめに選んでおくフォルダ（作成のダイアログから、登録済みのプロジェクトの下のフォルダで始めるとき）。無ければ null。 */
  dir?: string | null;
  /** 開いたときのエージェント（起動後にモデルが無かった通知カードの「別のモデルでやり直す」から opencode で開く）。無ければ前回値に従う。 */
  agent?: 'opencode';
  /** opencode のモデルのポップオーバーを開いた状態で出すか（同じ通知カードから開いたとき）。 */
  pickModel?: boolean;
  /**
   * 選んだフォルダの事前の問い合わせ（0.6.1）。登録済みのプロジェクトの下か、ほかの PC から到着した同じプロジェクトがあるか。
   * ダイアログは path が選んだフォルダと同じときだけ使う。無ければ null で、今までどおり登録して始める。
   */
  inspect?: FolderInspectState | null;
  /**
   * opencode（ベータ）。設定で有効にしたときだけ渡し、ダイアログはチップの先頭に「エージェント」を出す。null と省略は無効で、ダイアログは今のまま。
   * options は opencode を選んだときに読むモードとモデル（最後に頼んだ場所の 1 件）。ダイアログは dir が自分の場所と同じときだけ使う。
   */
  opencode?: NewSessionOpencode | null;
  /**
   * Codex（ベータ）。設定で有効にしたときだけ渡し、ダイアログはエージェントの一覧に Codex を足す。null と省略は無効で、一覧に出さない。
   * options は Codex を選んだときに読むモデルと推論の段階（場所に依らない）。
   */
  codex?: NewSessionCodex | null;
  /**
   * 送った起動の準備の進み（起動前の準備、docs/design.md）。段の無い準備と、まだ何も到着しないうちは null で、今までどおりの見た目になる。
   * 進みの箱、問いのカード、失敗のカードは今後出す。
   */
  prep?: LaunchPrepView | null;
  /**
   * ほかの PC（GET /api/peers）。1 台以上あるときだけ、ダイアログは見出しの右に PC のメニューを出す（案 1C）。無い、または省いたときは今までの見た目のまま。
   * つないだ時点で先に読み、ダイアログを開いたときにも読み直す（api.peers）。
   */
  peers?: PeerDeviceDto[];
  /**
   * 開いたときに選んでおく PC（peerChoice.ts の defaultPeerPick）。null はこの PC。
   * 一覧が後から到着して値が変わったときは、利用者が PC のメニューに触れていなければ、ダイアログが選び直す。
   */
  defaultPeer?: string | null;
  /** Worker が最後に名乗った互換値（分からなければ null）。Worker が古い PC を選んだときの断りの文に添える。 */
  workerCompat?: number | null;
};
/**
 * プロジェクトのチップとエージェント、アカウントのチップの中身。新しいセッションのダイアログと予定のフォームが同じ形で使う（views/useLaunchChoice.tsx）。
 * 予定は prefs を空にして渡し、前回値を持ち込まない。
 */
export type LaunchChoiceData = Pick<NewSessionProps, 'projects' | 'away' | 'recentIds' | 'recentAnywhere' | 'prefs' | 'dirs' | 'takenNames' | 'workspaceRoot' | 'desktop' | 'picked' | 'createdProjectId' | 'accounts' | 'codexAccounts' | 'defaultModel' | 'inspect' | 'opencode' | 'codex'>;
export type NewSessionOpencode = { options: OpencodeOptionsState | null };
export type NewSessionCodex = { options: CodexOptionsState | null };
/** currentId はチップのはじめの選択。いまのアカウントで、新しいセッションのダイアログではヘッダに出ているアカウント（onHeaderAccount）。 */
export type NewSessionAccounts = { list: AccountView[]; currentId: string };

/**
 * チップのはじめの選択。currentId が選べればそれ、選べなければ選べる最初の 1 件。
 * 1 件も選べなければ、currentId のまま（起動はサーバが断る）。
 */
export function defaultAccountChoice(accounts: NewSessionAccounts): string {
  const current = accounts.list.find((a) => a.id === accounts.currentId);
  if (current && isPickableAccount(current)) return current.id;
  return accounts.list.find(isPickableAccount)?.id ?? accounts.currentId;
}

/**
 * 利用者が選んだ id（まだ選んでいなければ null）から、いまチップで選んでいる id を決める。
 * 選んだ id が一覧から消えた、または選べなくなったときは、はじめの選択に戻す。
 */
export function accountChoice(accounts: NewSessionAccounts, picked: string | null): string {
  const chosen = picked === null ? undefined : accounts.list.find((a) => a.id === picked);
  return chosen && isPickableAccount(chosen) ? chosen.id : defaultAccountChoice(accounts);
}

/** アカウントのチップの一覧の 1 行。選べない行（未ログイン、初めてのログインの途中）は disabled で、理由を tag に持つ。 */
export type NewSessionAccountOption = { value: string; label: string; color: string; disabled: boolean; tag?: string };

/** チップから開く一覧の行。色の点はチップの中のアカウントの色で、選べるかどうかは isPickableAccount が決める。 */
export function accountOptions(t: Translate, accounts: NewSessionAccounts): NewSessionAccountOption[] {
  return accounts.list.map((a) => {
    const reason = a.auth === 'out' ? loggedOutText(t) : a.auth === 'running' && !a.loggedIn ? approveText(t) : undefined;
    return { value: a.id, label: a.name, color: a.color, disabled: !isPickableAccount(a), ...(reason ? { tag: reason } : {}) };
  });
}

const baseName = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';

/**
 * ダイアログのプロジェクトの一覧で、クイックセッションの行に当てる値。
 * 前回値（prefs）の鍵と同じ綴りなので、選んだ値でそのまま前回値を引ける。プロジェクトの id とは重ならない。
 */
export const SCRATCH_CHOICE = SCRATCH_PREFS;

/** 一覧の「最近」に置く件数。 */
export const RECENT_COUNT = 5;

/** 新規セッションのダイアログを開くときに、最初から選んでおくもの。session.new.open にそのまま載せる。 */
export type NewSessionTarget = { projectId?: string; scratch?: boolean };

/**
 * ⌘N とヘッダーの新規ボタンで開くダイアログの、最初の選択。
 * プロジェクトの画面ならそのプロジェクト、セッションの画面ならそのセッションのプロジェクトを選ぶ。
 * クイックセッションの擬似プロジェクトは選べないので、その画面の「新規」と同じくクイックセッションで開く。
 * ほかの画面とプロジェクトの無いセッションでは何も選ばない。
 */
export function newSessionTarget(state: State, store: Store): NewSessionTarget {
  const s = state.screen;
  const projectId = s.name === 'project' ? s.id : s.name === 'session' ? store.sessions[s.id]?.projectId ?? null : null;
  if (!projectId) return {};
  return store.projects[projectId]?.isScratch ? { scratch: true } : { projectId };
}

/** プロジェクトのチップと、エージェントとアカウントのチップの中身。prefs と createdProjectId は呼び手が決める。 */
export function presentLaunchChoice(store: Store, now: number, prefs: Record<string, LaunchPrefs>, createdProjectId: string | null): LaunchChoiceData {
  const t = translatorOf(store);
  // クイックセッションの擬似プロジェクトは選ばせない。
  const resolved = Object.values(store.projects).filter((p) => !p.isScratch && p.resolved);
  const live = resolved.filter((p) => p.status !== 'archived');
  // アーカイブは後ろに置き、ダイアログが検索したときだけ出す。
  const byName = (list: typeof resolved) => [...list].sort((a, b) => a.name.localeCompare(b.name));
  const row = (p: (typeof resolved)[number]): NewSessionProject => ({ id: p.id, name: p.name, path: p.path, status: p.status, lastActivity: p.lastActivityAt === null ? '' : relativeTime(t, p.lastActivityAt, now) });
  const ordered = (list: typeof resolved) => [...byName(list.filter((p) => p.status !== 'archived')), ...byName(list.filter((p) => p.status === 'archived'))];
  const projects = ordered(resolved).map(row);
  // この PC にディレクトリの無いプロジェクト（ほかの PC から到着したもの）。別の PC を選んだときだけ、その PC にディレクトリがあれば候補に混ぜる。
  const elsewhere = Object.values(store.projects).filter((p) => !p.isScratch && !p.resolved);
  const away = ordered(elsewhere).map((p) => ({ ...row(p), path: null }));
  // 最近は最後に使った時刻の新しい順。使ったことのないプロジェクトは入れない。
  const recentOf = (list: typeof resolved) => list.filter((p) => p.status !== 'archived' && p.lastActivityAt !== null).sort((a, b) => b.lastActivityAt! - a.lastActivityAt!).slice(0, RECENT_COUNT).map((p) => p.id);
  const recentIds = recentOf(live);
  // 別の PC を選んだときの最近。両方の PC のプロジェクトから数える（選んだ PC にディレクトリの無いものは、ダイアログが除く）。
  const recentAnywhere = recentOf([...resolved, ...elsewhere]);
  const taken = new Set(Object.values(store.projects).map((p) => p.path).filter((p): p is string => !!p));
  const dirs = (store.workspaceDirs ?? []).filter((d) => !taken.has(d.path));
  // クイックセッションはワークスペースの外に置くので、その名前で作っても重ならない。
  const takenNames = [...new Set(Object.values(store.projects).filter((p) => !p.isScratch && p.path).map((p) => baseName(p.path!).toLowerCase()))];
  return {
    projects, away, recentIds, recentAnywhere, prefs, dirs, takenNames, workspaceRoot: store.settings?.workspaceRoot ?? null, desktop: store.desktop, picked: store.pickedFolder, createdProjectId,
    accounts: newSessionAccounts(store, now), codexAccounts: newSessionCodexAccounts(store, now), defaultModel: store.settings?.defaultModel ?? null,
    inspect: store.folderInspect,
    opencode: opencodeEnabledOf(store.settings ?? {}) ? { options: store.opencodeOptions } : null,
    codex: codexEnabledOf(store.settings ?? {}) ? { options: store.codexOptions } : null,
  };
}

/**
 * 新規のダイアログで選んでおく PC。会話の画面から、その会話のプロジェクト（クイックセッションならクイックセッション）で開いたときは、その会話の PC を先に見る。
 * 動いていればロックの PC、止まっていれば最後に動いた PC（SessionDto.lastDevice）。この PC で動いている会話は、この PC である。
 * 依頼の文やフォルダを埋めて開いたとき（調査、複製、フォルダから）は、この PC のまま。
 */
export function newSessionDefaultPeer(state: State, store: Store): string | null {
  const o = state.overlay;
  if (o.kind !== 'newSession' || o.seed || o.dir) return null;
  const peers = store.peers ?? [];
  if (peers.length === 0) return null;
  const deviceOf = (s: SessionDto): string | null => s.live ? null : s.lock?.deviceId ?? s.lastDevice ?? null;
  const screen = state.screen;
  const here = store.sessions[screen.name === 'session' ? screen.id : ''];
  const sameTarget = here && (o.scratch ? here.projectId === null || store.projects[here.projectId]?.isScratch === true : here.projectId === o.projectId);
  const project = o.projectId ? store.projects[o.projectId] : undefined;
  const projectDevices = o.projectId && !o.scratch
    ? Object.values(store.sessions).filter((s) => s.projectId === o.projectId).sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)).map(deviceOf)
    : [];
  return defaultPeerPick({ peers, projectId: o.projectId, scratch: o.scratch, here: !project || project.resolved, sessionDevice: sameTarget ? deviceOf(here) : null, projectDevices });
}

/**
 * はじめの選択を、ヘッダに出ているアカウント（会話の画面ではその会話のアカウント）にする。
 * 一覧に無い（ほかの PC にしか無い名前）か、選べない（未ログイン）ときは、いまのアカウントのまま。
 */
function onHeaderAccount(accounts: NewSessionAccounts | null | undefined, shownId: string | undefined): NewSessionAccounts | null {
  if (!accounts) return null;
  const shown = accounts.list.find((a) => a.id === shownId);
  return shown && isPickableAccount(shown) ? { ...accounts, currentId: shown.id } : accounts;
}

/** 起動ダイアログ。overlay が newSession のときだけ props を作る。 */
export function presentNewSession(state: State, store: Store, now: number): NewSessionProps | null {
  if (state.overlay.kind !== 'newSession') return null;
  const t = translatorOf(store);
  const createdProjectId = state.launch.kind === 'failed' || state.launch.kind === 'submitting' || state.launch.kind === 'halted' ? state.launch.createdProjectId ?? null : null;
  const mark = state.launchPrep;
  const prepDto = mark ? store.launchPreps[mark.key] : undefined;
  const choice = presentLaunchChoice(store, now, state.launchPrefs, createdProjectId);
  // Claude と Codex は別の組なので、ヘッダの顔がどちらでも、それぞれの組で出ているアカウントを引く。
  const header = headerAccount(state, store, now).account;
  return {
    ...choice,
    accounts: onHeaderAccount(choice.accounts, header?.codexAccounts?.claudeShownId ?? header?.shown.id),
    codexAccounts: onHeaderAccount(choice.codexAccounts, header?.codexAccounts?.shownId),
    projectId: state.overlay.projectId, submitting: state.launch.kind === 'submitting', error: state.launch.kind === 'failed' ? state.launch.message : null, errorRepair: state.launch.kind === 'failed' ? state.launch.linkConflict ?? null : null, scratch: state.overlay.scratch, draft: state.newSessionDraft,
    ...(state.overlay.worktree ? { worktree: true } : {}),
    ...(state.overlay.agent ? { agent: state.overlay.agent } : {}),
    ...(state.overlay.pickModel ? { pickModel: true } : {}),
    ...(state.overlay.seed ? { seed: state.overlay.seed } : {}),
    dir: state.overlay.dir ?? null,
    prep: mark && prepDto ? presentLaunchPrep(prepDto, t, mark.model) : null,
    peers: store.peers ?? [],
    defaultPeer: newSessionDefaultPeer(state, store),
    workerCompat: store.sync?.workerCompat ?? null,
  };
}

/**
 * opencode のモデルのチップの値。remembered は前回の値（利用者がいま選んだ値も同じ扱い）で、空はデフォルト。
 * 一覧が到着していて、そこから前回のモデルが消えていたら（無料枠の終わり、別の PC を選んだなど）、デフォルトに戻し、reset を真にする。
 * ただし opencode.json の既定がその PC で動かせない（一覧に無い、ローカルのサーバーに無い）ときは、デフォルトではなく代わりのモデル（opencodeFallbackModel）にする（#698）。
 * reset はダイアログが「デフォルトに戻した」ことをチップの下に 1 行で知らせるための印である。
 * 一覧がまだ無いときは、消えたかどうか分からないので前回のままにする。options はローカルの一覧か、別の PC の一覧（PeerDeviceDto.opencode）。
 */
export function opencodeModelChoice(remembered: string, options: Pick<OpencodeOptionsDto, 'models' | 'defaultModel'> | null): { model: string; reset: boolean } {
  if (!options) return { model: remembered, reset: false };
  const runnable = (id: string) => options.models.some((m) => m.id === id && m.missing !== true);
  if (remembered && runnable(remembered)) return { model: remembered, reset: false };
  // 既定（opencode.json）がその PC で動かせなければ、代わりのモデルを選ぶ（#698）。チップにそのモデルが出るので、戻した知らせは出さない。
  const fallback = opencodeFallbackModel(options);
  if (fallback !== null) return { model: fallback, reset: false };
  return { model: '', reset: remembered !== '' };
}

/** エージェントの一覧の opencode の行に添える「opencode 2.1.4 · 検証済み」。版が分からなければ null。 */
export function opencodeAgentNote(t: Translate, options: OpencodeOptionsDto | null): string | null {
  if (!options?.version) return null;
  return t(options.verified ? 'launch.agent.opencodeVerified' : 'launch.agent.opencodeUnverified', { version: options.version });
}

/** アカウントが 2 件以上のときだけチップの中身を作る。1 件以下の画面は今までと変えない。 */
function newSessionAccounts(store: Store, now: number): NewSessionAccounts | null {
  if (!hasMultipleAccounts(store)) return null;
  const list = presentAccounts(store, now);
  return { list, currentId: list.find((a) => a.current)?.id ?? '' };
}

/** Codex のアカウントが 2 件以上のときだけチップの中身を作る。 */
function newSessionCodexAccounts(store: Store, now: number): NewSessionAccounts | null {
  const list = presentCodexAccounts(store, now);
  if (list.length < 2) return null;
  return { list, currentId: list.find((a) => a.current)?.id ?? '' };
}
