import { contextGaugeOf, type ContextGauge } from './contextGauge.ts';
import { asideOf } from '../lib/aside.ts';
import { agentIconsOn, agentOfSession } from './agentIcon.ts';
import { presentSessionMenu, type SessionMenuProps } from './sessionMenu.ts';
import { isReturnOn, isReturnTime, overdueDays, type AgentIconKind, type AgentUsageDto, type IndexProgressDto, type LiveStatus, type Route, type SessionDto, type SessionLockDto, type StopReason, type SyncStateKind, type SyncStatusDto, type Translate, type UsageDto, liveWithLimit, quietLive, resetAtText, stopReasonOf, usageAt } from '@agent-hangar/shared';
import type { State } from '../mediator/types.ts';
import { heldUnseen } from '../mediator/heldSeen.ts';
import { accountList, accountOfSession, currentAccount, hotSessions, isOrchestratorSession, interruptedSessionIds, liveSessionIds, remoteLockOf, runningSessionIds, sidebarOtherPcsOn, remoteAsideOf, remoteLiveOf, remoteReasonOf, shownReason, unreadOf, unreadSessionIds, waitingAnywhereIds, type Store } from '../store/store.ts';
import { codexAccountIdOfSession, presentAccounts, presentAgentUsage, presentCodexAccounts, type AccountGauge, type AccountView, type AgentUsageView } from './accounts.ts';
import { durationLabel, indexProgressLabel, relativeTime, resetsLabel } from './format.ts';
import { interruptMark } from './interrupted.ts';
import { returnsNow } from './home.ts';
import { returnKey, returnOnLabel } from './row.ts';
import { translatorOf, storeLanguage } from './i18n.ts';
import { presentOverlap } from './overlap.ts';
import { descendantsEnd, nestOrder, spawnFoldKey, spawnParentOf, type NestDot } from './spawnTree.ts';
import { projectDisplayName } from './projectName.ts';
import { presentAway, type AwayProps } from './away.ts';
import { newSessionTarget, type NewSessionTarget } from './newSession.ts';
import { presentOrchestrator, presentOrchestratorNav, type OrchestratorNavProps, type OrchestratorPillarProps } from './orchestrator.ts';
import { isPeerChatCandidate } from './peerChat.ts';
import { presentPeerOrigin, type PeerOriginProps } from './peerOrigin.ts';
import { presentNotices, type NoticesProps } from './notices.ts';
import { presentSyncBadges } from './configKinds.ts';
import { limitedWord, syncStateWord } from './syncLabel.ts';
import { HIDDEN_OPEN_KEY, hiddenOwnerOf, isPinnedMark } from './sidebarHidden.ts';

/**
 * count は項目に添える数で、今はホームの入力待ちの数に未読の合計（unreadBadge が入りのとき）を足したものだけに使う。
 * 0 なら添えない。
 */
export type NavItem = { route: Route; label: string; current: boolean; count: number; /** count の内訳。入力待ちの数と未読の合計（読み上げが分けて言う）。無ければ count を入力待ちの数と読む。 */ waiting?: number; unread?: number };
/**
 * fiveHourResets と sevenDayResets は、Claude の利用上限の枠が戻る時刻の文で、到着していなければ null である。
 * fiveHourLimit と sevenDayLimit は、その枠の使用制限でセッションが止まっているときのリセットの時刻の文（試作 stop-reason-proto の H2）。
 * 止まっていなければ持たない。ゲージは砂時計の色にして、% の代わりにこの時刻を出す。
 */
export type UsageProps = { fiveHour: number | null; sevenDay: number | null; fiveHourResets: string | null; sevenDayResets: string | null; updatedLabel: string | null; fiveHourLimit?: string; sevenDayLimit?: string;
  /** 頭のラベル。Codex の枠が到着しているときだけ付く（Claude の枠でも Claude と言う）。無ければラベルを出さず、見た目は今のまま。 */
  agent?: { key: 'claude' | 'codex' } };
/**
 * ヘッダのアカウントの切り替え。アカウントが 1 件以下なら null で、ヘッダは今までのまま。
 * shown は計器を出すアカウントで、セッション画面ではそのセッションのアカウント、ほかではいまのアカウントである。
 * list は全アカウント（並びと current はいまのアカウントを基準にする）。
 * sessionId は、セッション画面で開いているセッションの id で、ほかでは null。選ぶとそのセッションの切り替えになる。
 * working は、そのセッションが動いていて作業中か。session.kill に添える値（SessionScreen.tsx）と同じ出どころである。
 * codex は、面の Codex の節に出す枠。値が未着か設定で切なら null（無いのと同じ）で、面は Claude の項目だけになる。here は Codex の会話を開いているか。
 */
/**
 * codex は、Codex の枠だけが到着している（AccountsDto.codex が無い）ときの押せないチップ。
 * codexAccounts は、Codex のアカウントの組が到着しているときの節で、あればこちらを使う。
 * shownId は Codex の節でいまの項目（Codex の会話の画面ならその会話のアカウント）、claudeShownId は Claude の節でいまの項目、
 * sessionId は Codex の会話の画面で開いている会話（ホームと Claude の会話では null）。
 */
export type HeaderCodexAccounts = { list: AccountView[]; shownId: string; claudeShownId: string; sessionId: string | null; working: boolean };
export type HeaderAccountProps = { shown: AccountView; /** 顔に出すアカウントのエージェント。顔の印になる。無ければ claude。 */ agent?: 'claude' | 'codex'; list: AccountView[]; sessionId: string | null; working: boolean; /** sessionId がほかの PC の会話（チャットで続ける）か。真なら切り替えを元の PC へ名前で頼む。 */ peer?: boolean; codex?: { usage: AgentUsageView; here: boolean } | null; codexAccounts?: HeaderCodexAccounts | null } | null;
/**
 * 同期の一行は状態を示すだけで、操作は持たない。今すぐ同期、一時停止、PC を追加は設定の同期の群にある。
 * label は状態の語、title は label と件数を並べた全文で、狭いヘッダーで折りたたんだ部品もここから読める。
 * pending、sweepPending、skipped は件数の文で、0 件のときは null にする（ヘッダーは 0 件を描かない約束で、「分からない」と「無い」を同じ扱いにしてよい）。
 * pending は未送信の変更、sweepPending はまだ上げていないトランスクリプト、skipped は送信に失敗したトランスクリプトである。
 * visible が偽なのは、状態がまだ到着していない間だけである。同期を使っていない端末は、state が off で「同期オフ」と言う。
 */
export type SyncProps = { visible: boolean; state: SyncStateKind; label: string; title: string; pending: string | null; sweepPending: string | null; skipped: string | null; /** quota は Cloudflare の上限で退いている、user は利用者が止めた。 */ reason: 'quota' | 'user' | null; /** 一時停止のまま、押した 1 回の同期が進んでいる最中。 */ once?: boolean; /** 設定の同期のバッジ（確認の件数）。0 件のバッジは null。 */ badge?: SyncBadgeProps };
/** 切れているあいだだけ出すバナー。つながっている間は visible が false で、文言も空である。 */
/**
 * 切断のバナー。
 * hard は再接続が続けて失敗し、待っても戻らないと見た状態で、バナーは同じ場所のまま濃い赤にして再起動を促す。
 * desktop はデスクトップアプリの中かどうかで、デスクトップアプリがあれば「ログを開く」「再起動」を、無ければログの場所のコピーと文を出す。
 */
export type ConnProps = { visible: boolean; staleLabel: string; retryLabel: string; hard: boolean; desktop: boolean };
/** Rust 側とサーバがともに書くログ。デスクトップアプリの中でもブラウザでも同じ場所を言う。 */
export const DESKTOP_LOG_PATH = '~/.agent-hangar/desktop.log';
/** バナーを強い形に切り替えるまでに許す、再接続の失敗の回数。 */
export const HARD_AFTER_FAILURES = 3;
/**
 * newSession はヘッダーの新規ボタンで開くダイアログの、最初の選択である。
 * wide は本文の幅の上限（--main-w）を外す画面か。
 * セッション画面だけ外し、ターミナルに幅と高さを渡す（UX 刷新 2 の案 b）。
 */
/** 保留も通知も無い行は peerIn を持たない（行の形を今までと同じに保つ）。 */
const peerInOf = (store: Store, id: string, t: Translate): { peerIn?: PeerOriginProps } => { const p = presentPeerOrigin(store, id, t); return p ? { peerIn: p } : {}; };

/**
 * サイドバーの「実行中」の 1 行。waited は入力待ちのときだけ（「待ち 4 分」）。current はいま見ているセッション。
 * reason は止まっている理由で、点を盾（許可待ち）か砂時計（使用制限）に替える。waited も「許可待ち 4 分」、リセットの時刻（16:50）、「リセット済み」に替える。
 * aside は裏だけ動いていること。丸を薄いオレンジにするだけで、名前の横に語は添えない（利用者の決定）。
 * menu は行の右クリックと . で開くセッションのメニュー（1A）。一覧とホームのバナーと同じものである。
 */
export type SideLiveRow = {
  /** ほかの PC で動いている会話で、その PC が黙っている（lock.stale）。点を輪にする。 */
  stale?: true;
  /** ほかの PC で動いている会話の行の title。「<PC 名> で実行中」か「<PC 名> から応答がありません」。 */
  lockTitle?: string;
  id: string; name: string; live: LiveStatus | null; aside: boolean; reason: StopReason | null; waited: string | null; current: boolean; menu: SessionMenuProps;
  /** waited のうち待った時間だけ（「2分」）。狭い行は語を外してこれだけを出す。時間を持たない語（リセットの時刻、リセット済み）には無い。 */
  waitedTime?: string;
  /** 未読の数（notify_user で知らせた数）。無いか、設定 unreadBadge が切なら 0。 */
  unread?: number;
  /**
   * できごとで Paused から起動したばかりの会話。
   * 真の行は、Active に入るときに 1 度だけ光る（#563 の E4、mediator/wakeGlow.ts）。
   */
  wake?: true;
  /** ほかの PC から来た文の保留と、渡した直後の通知（presenters/peerOrigin.ts）。無ければ null か無し。 */
  peerIn?: PeerOriginProps | null;
  /** 同じファイルを別のセッションと編集していること。行末の印に乗せたときの文（相手の名前）。無ければ null か無し。 */
  overlap?: string | null;
  /** 名前の右端のエージェントのアイコン（一覧の行と同じ、agentIcon.ts）。出さないときは持たない。 */
  agent?: AgentIconKind | null;
  /** 入れ子の深さ（MCP の create_session で起動した子は起動元の下に並ぶ）。起動元が無い行は 0 か無し。 */
  depth?: number;
  /** 子の動きがあるだけで、自分は止まっている起動元。薄く出し、数にも並べ替えの並びにも入れない。 */
  dim?: boolean;
  /** 並べ替えで使う id。薄い起動元は、動いている最初の子孫の id を持つ（覚えた並びに載っているのは動いているものだけだから）。無ければ id。 */
  rep?: string;
  /** この行が、別の PC で動く子（呼び出し元の下に入れ子になる）のとき、その PC の名前のラベル（案 3A）。ended は結び付きが終わったこと（線を破線にして灰色にする）。同じ PC の子と、他の PC から見た子は持たない。 */
  peer?: { name: string; ended: boolean };
  /** 戻る時点が来た Paused の行。点は止まった点（Paused の色）、右端に戻る日の語（「今日 10:00」）を出す。実行中の行は持たない。 */
  returning?: { label: string };
  /** 中断した会話（PC の再起動や tmux の停止で落ちたもの）の行。点は白抜き、名前は薄く、右に「中断」を出す。実行中の行は持たない。 */
  interrupted?: { label: string; title: string };
  /** 今の context の量。状態の点のまわりの輪になる。量の無い行は持たない。 */
  ctx?: ContextGauge;
  /** 子を持つ行だけが持つ。open は子の列を開いているか、dots は子孫ごとの状態の丸（折りたたんだときに名前の右へ並べる）。 */
  nest?: { open: boolean; dots: NestDot[] };
  /** 見ていない仮に進んだ質問（held）。self はこの会話が持つ（名前を紫にする）、kid は畳んだ子孫が持つ（名前を淡い紫にする）。無ければ持たない。 */
  held?: 'self' | 'kid' };
/** 「実行中」のグループ。key はプロジェクトの id で、未分類は空の文字列。waiting は入力待ちの行の数（折りたたんだ見出しに出す）。 */
/**
 * seats は、覚えた並びにあるこのプロジェクトの会話の id を並びの順にしたもの（止まった会話も含む）。
 * グループを動かすときは、これをグループの順につないで覚え直す。止まった会話の位置も動かさないと、グループの順が戻ってしまうからである。
 * 無ければ（試験の形など）、動いている行だけを動かす。
 */
export type SideLiveGroup = { key: string; name: string; open: boolean; waiting: number; rows: SideLiveRow[]; seats?: string[] };
/**
 * 起動した印を使う長さ。
 * 行が出ないまま残った印で、あとの普通の再開が光らないようにする。
 */
const WAKE_GLOW_MS = 60_000;
const wokenFresh = (state: State, id: string, now: number): boolean => state.wakeGlow.some((g) => g.id === id && now - g.at < WAKE_GLOW_MS);

/**
 * サイドバーの「実行中」。
 * count は動いているセッションの全数、ids と rows は見えている順（グループをつないだ順）の全部の並びと行（ids は並べ替えの計算に使う）、groups はプロジェクトごとのグループである。
 */
export type SideLiveProps = { count: number; ids: string[]; rows: SideLiveRow[]; groups: SideLiveGroup[];
  /** ピン留めした会話（留めた順）。止まっていても並べ、グループと count と ids には入れない。一覧の上の固定の段に置く。 */
  pins: SideLiveRow[];
  /** 完了までスヌーズ中の会話の id。サイドバーは前の描画と比べ、戻った行を 1 度だけ光らせる（presenters/snoozeReturn.ts）。持たなければ空と同じ。 */
  snoozed?: string[];
  /**
   * サイドバーで非表示にした会話の欄。一覧の下端、スクロールの外に固定する。count が 0 なら欄ごと出さない。
   * count は非表示の会話の数（見出しの件数）、open は開いているか（既定は畳む）。
   * rows は欄に出す行で、開いていれば全部（hiddenAt の古い順の平らな列。起動元の下は depth で入れ子）、畳んでいれば入力待ちと今開いている会話だけ。
   * 持たなければ空と同じ。
   */
  hidden?: SideHiddenProps };
export type SideHiddenProps = { count: number; open: boolean; rows: SideLiveRow[] };
export type ShellProps = { /** 統括のパネル。統括が無効か、会話がまだ無ければ null か無し。 */ orchestrator?: OrchestratorPillarProps | null; /** サイドバーの上の「統括」の行。無効か会話がまだ無ければ null。 */ orchNav?: OrchestratorNavProps | null; live: SideLiveProps; /** サイドバーの戻る・進む。行けないほうを薄くする。 */ history: { back: boolean; forward: boolean }; sidebarCollapsed: boolean; sidebarWidth: number; /** 開いた統括のパネルの幅（px）。 */ orchestratorWidth?: number; wide: boolean; nav: NavItem[]; foot: NavItem[]; conn: ConnProps; index: IndexProgressDto; indexLabel: string | null; usage: UsageProps; account: HeaderAccountProps; sync: SyncProps; notices: NoticesProps; newSession: NewSessionTarget; /** ヘッダーの「任せる」。状態が読めていないか、設定が切なら null か無し。 */ away?: AwayProps | null };

/**
 * 切れているあいだのバナー。
 * connecting では出さない。最初の接続は読み込み中の画面が担っていて、そこにバナーを重ねても言うことが増えないからである。
 * 言うのは「WebSocket の状態」ではなく、その結果である「画面がいつのまま止まっているか」と「次にいつ試すか」の 2 つにする。
 */
function connProps(state: State, store: Store, now: number): ConnProps {
  const desktop = store.desktop;
  const t = translatorOf(store);
  if (state.connection !== 'disconnected') return { visible: false, staleLabel: '', retryLabel: '', hard: false, desktop };
  const left = state.nextRetryAt === null ? 0 : Math.ceil((state.nextRetryAt - now) / 1000);
  // 1 分未満は「1 分未満前のまま」と読みにくいので、時刻を言わずに止まったことだけを言う。
  const justNow = state.staleSince === null || now - state.staleSince < 60_000;
  return {
    visible: true,
    staleLabel: justNow ? t('conn.stale.stopped') : t('conn.stale.since', { time: relativeTime(t, state.staleSince, now) }),
    // 待ち時間が尽きたあとは、秒を 0 と出さずに、試している最中だと言う。
    retryLabel: left > 0 ? t('conn.retry.in', { n: left }) : t('conn.retry.now'),
    // reconnectAttempt は最初の切断で 1 になり、再接続に失敗するたびに 1 ずつ増える。
    hard: state.reconnectAttempt - 1 >= HARD_AFTER_FAILURES,
    desktop,
  };
}

/**
 * ヘッダーに出す同期の一行。
 * 状態がまだ到着していない間（Store の sync が null）は何も出さない。到着した off は「同期オフ」と言い、押せば設定の同期の群へ行ける。
 * 一度も往復していない間は時刻が無いので、時刻の代わりに準備中と出す。
 * Cloudflare の上限で退いている間（state は paused で、戻る時刻 limitedUntil がある）は、手で止めたのと分けて、いつ戻るかを言う。
 * 語は設定の同期の群の「状態」と同じ表（syncLabel.ts）から、設定の言語で引く。
 * tz は端末の時差で、試験でだけ決めて渡す。
 */
/** 同期の見え方。サーバの SyncStatusDto を、ヘッダーが描く形にコピーしたもの。 */
type SyncView = { kind: 'off' } | { kind: 'idle'; lastAt: number | null } | { kind: 'pushing' } | { kind: 'pulling' } | { kind: 'paused' } | { kind: 'error'; message: string | null };

/** サーバの同期状態を写す。まだ到着していない間（null）は、同期を設定していないのと同じに扱う。 */
function toSyncView(s: SyncStatusDto | null): SyncView {
  if (s === null) return { kind: 'off' };
  switch (s.state) {
    case 'off': return { kind: 'off' };
    case 'pushing': return { kind: 'pushing' };
    case 'pulling': return { kind: 'pulling' };
    case 'paused': return { kind: 'paused' };
    case 'error': return { kind: 'error', message: s.error };
    case 'idle': return { kind: 'idle', lastAt: s.lastPullAt ?? s.lastPushAt };
  }
}

export type SyncBadgeProps = { ask: { n: number; label: string } | null };
/** ヘッダのバッジ。設定の同期が入っているときだけ出す。確認の件数は askCount と競合の和、自動で入った件数は autoUnseen（P1）。 */
export function syncBadgeOf(store: Store, t: Translate): SyncBadgeProps {
  const c = store.configSync;
  if (!c || !c.enabled) return { ask: null };
  const b = presentSyncBadges(c);
  return { ask: b.ask === null ? null : { n: b.ask, label: t('configKindsUi.badge.ask', { n: b.ask }) } };
}

function syncProps(store: Store, now: number, tz?: string): SyncProps {
  // 同期の状態と未送信の数は、Store の sync だけから読む。
  const t = translatorOf(store);
  const language = storeLanguage(store);
  const badge = syncBadgeOf(store, t);
  const s = toSyncView(store.sync);
  const limitedUntil = s.kind === 'paused' ? (store.sync?.limitedUntil ?? null) : null;
  const reason = s.kind === 'paused' ? (limitedUntil !== null ? 'quota' : 'user') : null;
  // 一時停止のまま押した 1 周の最中。状態は paused のままなので、付録の印で見分ける。
  const once = s.kind === 'paused' && store.sync?.oncePass === true;
  // 版で止まると state は error になり、一時停止していることが state だけでは読めない。印でも見る。
  // 上限で退いている間は利用者が止めたのではないので、一時停止とは見なさない。
  const paused = (s.kind === 'paused' && limitedUntil === null) || store.sync?.paused === true;
  const label =
    store.sync === null ? ''
    : once ? t('header.sync.once')
    : limitedUntil !== null ? limitedWord(t, language, limitedUntil, tz)
    : s.kind === 'error' ? t(paused ? 'header.sync.pausedError' : 'header.sync.errorDetail', { message: s.message ?? t('header.sync.failed') })
    : s.kind !== 'idle' ? syncStateWord(t, s.kind)
    : s.lastAt === null ? t('header.sync.preparing')
    : t('header.sync.synced', { time: relativeTime(t, s.lastAt, now) });
  const count = (n: number | undefined, key: 'header.sync.pending' | 'header.sync.sweepPending' | 'header.sync.skipped') => (n !== undefined && n > 0 ? t(key, { n }) : null);
  const pending = count(store.sync?.pending, 'header.sync.pending');
  const sweepPending = count(store.sync?.sweepPending ?? undefined, 'header.sync.sweepPending');
  const skipped = count(store.sync?.skipped.length, 'header.sync.skipped');
  const text = [label, pending, sweepPending, skipped].filter((x): x is string => x !== null && x !== '').join(t('header.sync.separator'));
  return { visible: store.sync !== null, state: s.kind, label, title: store.sync === null ? '' : t('header.sync.title', { text }), pending, sweepPending, skipped, reason, once, ...(badge.ask ? { badge } : {}) };
}

type NavDef = { route: Route; label: string; matches: string[] };
/** サイドバーの上の組。セッションの一覧の画面は無くなったので、項目はこの 2 つと、その下の「実行中」の節である（設計書 2.1）。 */
const navDefs = (t: Translate): NavDef[] => [
  { route: { name: 'home' }, label: t('sidebar.nav.home'), matches: ['home', 'booting'] },
  { route: { name: 'projects' }, label: t('sidebar.nav.projects'), matches: ['projects', 'project'] },
  { route: { name: 'schedules' }, label: t('sidebar.nav.schedules'), matches: ['schedules'] },
];
/** 下端の組。設定だけを置く。 */
const footDefs = (t: Translate): NavDef[] => [
  { route: { name: 'settings' }, label: t('sidebar.nav.settings'), matches: ['settings'] },
];

/**
 * サイドバーの「実行中」。
 * セッション画面にいる間、ほかのセッションのどれが待っているかを横目で見て、1 押しで移るための場所である。
 * 並びは覚えた順（state.sidebarOrder）だけで決め、状態や最後の活動では並べ直さない。動かすのは利用者の手だけである。
 * 覚えた並びにまだ無いもの（いま動き始めたもの）は、始めた順で末尾に置く。Mediator が同じ順で並びに書き足すので（sidebar.ts の sidebarLiveStep）、書き足す前と後で行は動かない。
 * 入力待ちになっても行は動かさない。待ちは色と太字と待った時間で知らせる。
 * 行はプロジェクトごとのグループに分ける。グループの中は並びの順である。
 * グループの順は、覚えた並びの中でそのプロジェクトの会話が先に出てくる順で、止まった会話の位置も数える。
 * 動いている行だけで決めると、先頭の会話を止めたときに、グループが次の行の位置まで下がってほかのグループと入れ替わるためである（再開すると戻る）。
 * グループの順を別に持たない。グループを動かしたときは、止まった会話の位置も含めてつないだ並び（seats）を sidebar.order で覚え直す（views/Sidebar.tsx）。
 * 行の数に上限は無く、入りきらない分は節の中でスクロールする。
 */
function sideLive(state: State, store: Store, now: number): SideLiveProps {
  const t = translatorOf(store);
  const pinned = hotSessions(store.sessions).filter((s) => isPinnedMark(s) && !isOrchestratorSession(s)).sort((a, b) => a.pinnedAt! - b.pinnedAt! || a.id.localeCompare(b.id)).map((s) => s.id);
  const pinnedSet = new Set(pinned);
  // 設定が切なら、ロックで足したほかの PC の行を出さない（この PC の親の下の別 PC の子は、下の remoteKids が今のまま出す）。
  const otherPcs = sidebarOtherPcsOn(store);
  const localRuns = runningSessionIds(store);
  const live = liveSessionIds(store).filter((id) => !pinnedSet.has(id) && (otherPcs || remoteLockOf(store.sessions[id]!, localRuns) === null));
  // 中断した会話は、動いていなくてもグループの元の席に残す（覚えた席が無ければ、そのグループの末尾）。
  const cutIds = new Set(interruptedSessionIds(store).filter((id) => !pinnedSet.has(id)));
  live.push(...cutIds);
  // 戻る時点が来た Paused（ホームの今日戻ると同じ集合、home.ts の returnsNow）は、動いている行に無ければ、グループの末尾に足す。
  const liveNow = new Set(live);
  const returning = hotSessions(store.sessions).filter((s) => !pinnedSet.has(s.id) && !liveNow.has(s.id) && !isOrchestratorSession(s) && returnsNow(store, s, now)).sort((a, b) => returnKey({ returnOn: a.state?.returnOn ?? null, returnTime: a.state?.returnTime ?? null }).localeCompare(returnKey({ returnOn: b.state?.returnOn ?? null, returnTime: b.state?.returnTime ?? null })) || a.id.localeCompare(b.id)).map((s) => s.id);
  const returningSet = new Set(returning);
  live.push(...returning);
  const here = new Set([...live, ...pinned]);
  // 別の PC で動かしている子は、この PC の run も live も持たない。親がここで動いている間だけ、親の下に出す。
  // 子の動きは分からないので動きの印は持たせず、PC のラベルで示す。結び付きが終わった子も、切り離していなければ出す。
  // 子だけが動いていても、止まった親は引き出さない（動いているかを、この PC は知らないため）。
  const remoteKids = hotSessions(store.sessions).filter((s) => {
    const parent = spawnParentOf(store.sessions, s.id);
    return s.spawnPeer?.child && parent !== null && here.has(parent) && !here.has(s.id) && s.state?.status !== 'done' && s.state?.status !== 'archived' && s.state?.status !== 'paused';
  }).sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity) || a.id.localeCompare(b.id)).map((s) => s.id);
  live.push(...remoteKids);
  // 非表示の会話（親に印があれば子孫も）は、主の一覧に置かず別の欄へ回す。
  // 席の記録（liveSessionIds）からは外さない。外すと、解除したときに元の席へ戻れない。
  const hiddenOwner = new Map<string, string>();
  for (const id of live) { const o = hiddenOwnerOf(store.sessions, id); if (o !== null) hiddenOwner.set(id, o); }
  const hiddenLive = live.filter((id) => hiddenOwner.has(id));
  live.splice(0, live.length, ...live.filter((id) => !hiddenOwner.has(id)));
  // 留めた起動元は段に、非表示の起動元は欄にあるので、子はグループの根の行にする（起動元を薄い行で二重に出さない）。
  const hiddenHere = (id: string): boolean => hiddenOwnerOf(store.sessions, id) !== null;
  const parentOf = (id: string): string | null => { const p = spawnParentOf(store.sessions, id); return p !== null && (pinnedSet.has(p) || hiddenHere(p)) ? null : p; };
  const on = new Set(live);
  const known = new Set(state.sidebarOrder);
  // 戻る行は覚えた席があっても末尾に置く（上の行を動かさない）。
  const order = [...state.sidebarOrder.filter((id) => on.has(id) && !returningSet.has(id)), ...live.filter((id) => !known.has(id) && !returningSet.has(id)), ...returning];
  const current = state.screen.name === 'session' ? state.screen.id : null;
  const icons = agentIconsOn(store);
  const local = runningSessionIds(store);
  const heldIds = heldUnseen(state, store);
  const rowOf = (id: string): SideLiveRow => {
    const r = baseRowOf(id);
    return heldIds.has(id) ? { ...r, held: 'self' } : r;
  };
  const baseRowOf = (id: string): SideLiveRow => {
    const s = store.sessions[id]!;
    // ほかの PC で動いている会話。点と待ちの時間は、その PC が共有の行に載せた状態（lock.live）で決める。
    // 未知（null）と黙った PC（stale）は、状態が分からない灰の点（idle）にして、待ちの時間も出さない。
    // 裏だけが動いている（その PC が載せた印）ときは、この PC の行と同じ薄い点にする。
    const lock = remoteLockOf(s, local);
    if (lock) {
      const shown = quietLive(remoteLiveOf(lock), s.state?.status, s.woke);
      const reason = remoteReasonOf(lock, shown);
      return { id, name: s.name ?? t('common.label.noName'), live: shown, aside: asideOf(shown, remoteAsideOf(lock)) !== null, reason, ...waitedOf(remoteWaited(t, lock, shown, reason, now)), current: id === current, menu: presentSessionMenu(store, s, t), unread: unreadOf(store, id)?.count ?? 0, lockTitle: t(lock.stale ? 'session.lock.stale' : 'session.lock.running', { device: lock.deviceName }), ...(lock.stale ? { stale: true as const } : {}), ...(icons ? { agent: agentOfSession(store, s) } : {}), ...peerInOf(store, id, t), peer: { name: lock.deviceName, ended: lock.stale }, ...ctxOf(store, s) };
    }
    if (returningSet.has(id)) {
      const on = s.state?.returnOn ?? null;
      const r = on !== null && isReturnOn(on) ? on : null;
      const time = r !== null && typeof s.state?.returnTime === 'string' && isReturnTime(s.state.returnTime) ? s.state.returnTime : null;
      // 語はホームの今日戻ると同じ（returnOnLabel）。分で変わる「N 分過ぎ」は使わず、戻る時刻のままにする。
      return { id, name: s.name ?? t('common.label.noName'), live: null, aside: false, reason: null, waited: null, current: id === current, menu: presentSessionMenu(store, s, t), unread: unreadOf(store, id)?.count ?? 0, returning: { label: returnOnLabel(t, r, r ? overdueDays(r, now) : null, time) }, ...(icons ? { agent: agentOfSession(store, s) } : {}), ...ctxOf(store, s) };
    }
    const aside = asideOf(s.live, s.liveAside);
    // 点と「待ち N 分」は、入力待ちの数え方と同じ規則（shownLive）で決める。Done と Archived にした入力待ちは、行は残すが休みとして出す。
    // 停止の確認（stop.working）は本当の動きで決める。答えを待つ会話は、止めると問いが消える。
    const shown = quietLive(liveWithLimit(s.live, s.limit), s.state?.status, s.woke);
    const reason = shownReason(s, shown);
    return { id, name: s.name ?? t('common.label.noName'), live: shown, aside: aside !== null, reason, ...waitedOf(sideWaited(t, s, shown, reason, now)), current: id === current, menu: presentSessionMenu(store, s, t), unread: unreadOf(store, id)?.count ?? 0, ...(s.interrupted && cutIds.has(id) ? { interrupted: interruptMark(t, s.interrupted, now) } : {}), ...(wokenFresh(state, id, now) ? { wake: true as const } : {}), overlap: presentOverlap(store, id, now)?.sidebarTitle ?? null, ...(icons ? { agent: agentOfSession(store, s) } : {}), ...peerInOf(store, id, t), ...(s.spawnPeer?.child ? { peer: { name: s.spawnPeer.child, ended: s.spawnPeer.closed } } : {}), ...ctxOf(store, s) };
  };
  const folded = new Set(state.sidebarFolded);
  /**
   * members を起動元の下に入れ子で並べた行にする。order は並びの順（子の列の兄弟もこの順）、parentOf は列の根を決める起動元。
   * key は行が属するプロジェクトの id（根の行が決める）で、グループ分けに使う。
   * 子が動いている起動元は、止まっていても薄い行として出す（子の列の根に要る）。起動元の連なりを上までたどる。
   */
  const layout = (members: string[], order: string[], parentOf: (id: string) => string | null): { row: SideLiveRow; key: string }[] => {
    const on = new Set(members);
    const rank = new Map<string, number>();
    order.forEach((id, i) => {
      rank.set(id, i);
      const seen = new Set<string>([id]);
      for (let p = parentOf(id); p !== null && !seen.has(p); p = parentOf(p)) {
        seen.add(p);
        if (!on.has(p)) rank.set(p, Math.min(rank.get(p) ?? i, i));
      }
    });
    const shown = [...rank.keys()].sort((a, b) => rank.get(a)! - rank.get(b)!);
    const nested = nestOrder(shown, parentOf);
    const made = new Map<string, SideLiveRow>();
    const liveRow = (id: string): SideLiveRow => { let r = made.get(id); if (!r) { r = rowOf(id); made.set(id, r); } return r; };
    const dotOf = (id: string): NestDot => {
      if (!on.has(id)) return { live: null, aside: false, reason: null };
      const r = liveRow(id);
      return { live: r.live, aside: r.aside, reason: r.reason };
    };
    const dimRow = (id: string): SideLiveRow => {
      const s = store.sessions[id]!;
      return { id, name: s.name ?? t('common.label.noName'), live: null, aside: false, reason: null, waited: null, current: id === current, menu: presentSessionMenu(store, s, t), dim: true, ...(icons ? { agent: agentOfSession(store, s) } : {}) };
    };
    let key = '';
    return nested.map((n, i) => {
      const kids = nested.slice(i + 1, descendantsEnd(nested, i));
      if (n.depth === 0) key = store.sessions[n.id]!.projectId ?? '';
      const row = on.has(n.id) ? liveRow(n.id) : dimRow(n.id);
      if (n.depth > 0) row.depth = n.depth;
      if (row.dim) { const first = kids.find((k) => on.has(k.id)); if (first) row.rep = first.id; }
      if (kids.length > 0) row.nest = { open: !folded.has(spawnFoldKey(n.id)), dots: kids.map((k) => dotOf(k.id)) };
      if (row.nest && !row.nest.open && !row.held && kids.some((k) => heldIds.has(k.id))) row.held = 'kid';
      return { row, key };
    });
  };
  const byKey = new Map<string, SideLiveRow[]>();
  for (const { row, key } of layout(live, order, parentOf)) byKey.set(key, [...byKey.get(key) ?? [], row]);
  // 覚えた並びを、会話のプロジェクトごとに分ける（消えた会話は数えない）。
  const seatsOf = new Map<string, string[]>();
  for (const id of state.sidebarOrder) {
    const s = store.sessions[id];
    if (!s) continue;
    const k = s.projectId ?? '';
    seatsOf.set(k, [...seatsOf.get(k) ?? [], id]);
  }
  const firstSeat = (key: string): number => { const id = seatsOf.get(key)?.[0]; return id === undefined ? Infinity : state.sidebarOrder.indexOf(id); };
  const groups = [...byKey].map(([key, rows]): SideLiveGroup => {
    const p = store.projects[key];
    const name = key === '' ? t('common.label.uncategorized') : p ? projectDisplayName(p, t) : t('common.label.noName');
    const seats = seatsOf.get(key) ?? [];
    return { key, name, open: !folded.has(key), waiting: rows.filter((r) => r.live === 'waiting').length, rows, seats };
  }).map((g, i) => ({ g, i, at: firstSeat(g.key) })).sort((a, b) => a.at - b.at || a.i - b.i).map((x) => x.g);
  const rows = groups.flatMap((g) => g.rows);
  const alive = rows.filter((r) => !r.dim);
  // 非表示の欄。並びは、印を持つ祖先の hiddenAt の古い順（同時刻は id の順）。起動元の下は入れ子のまま。
  const markAt = (id: string): number => store.sessions[hiddenOwner.get(id)!]!.hiddenAt!;
  const hiddenOrder = [...hiddenLive].sort((a, b) => markAt(a) - markAt(b) || a.localeCompare(b));
  const hiddenParentOf = (id: string): string | null => { const p = spawnParentOf(store.sessions, id); return p !== null && hiddenHere(p) ? p : null; };
  const hiddenAll = layout(hiddenLive, hiddenOrder, hiddenParentOf).map((x) => x.row);
  const hiddenOpen = folded.has(HIDDEN_OPEN_KEY);
  // 畳んでいる間は、入力待ちと今開いている会話の行だけを欄に残す。起動元の行を伴わないので、入れ子は外して平らにする。
  // 折りたたんだ細いサイドバーでも同じ規則で出す（見出しが無く、開閉できないため）。
  const hiddenRows = hiddenOpen && !state.sidebarCollapsed ? hiddenAll : hiddenAll.filter((r) => r.live === 'waiting' || r.current).map(({ depth: _d, nest: _n, ...r }) => r);
  return { count: alive.filter((r) => !r.interrupted && !r.returning).length, ids: alive.map((r) => r.id), rows, groups, pins: pinned.map(rowOf), hidden: { count: hiddenLive.length, open: hiddenOpen, rows: hiddenRows }, snoozed: Object.values(store.sessions).filter((s) => (s.snoozedAt ?? null) !== null).map((s) => s.id).sort() };
}

/** サイドバーの行の右端の語。入力待ちと許可待ちは待った時間、使用制限はリセットの時刻、リセット済みはその語。 */
function sideWaited(t: Translate, s: SessionDto, shown: LiveStatus | null, reason: StopReason | null, now: number): Waited {
  if (reason === 'limit' && s.limit) return { text: resetAtText(t, s.limit.resetsAt, now) };
  if (reason === 'reset') return { text: t('stop.state.reset') };
  if (shown !== 'waiting') return null;
  return waitedWord(t, reason, durationLabel(t, now - (s.lastActivityAt ?? now)));
}

/** 右端の語と、そのうちの待った時間。 */
type Waited = { text: string; time?: string } | null;

function waitedWord(t: Translate, reason: StopReason | null, time: string): Waited {
  return { text: reason === 'permission' ? t('stop.waited.permission', { time }) : t('sidebar.live.waited', { time }), time };
}

function waitedOf(w: Waited): { waited: string | null; waitedTime?: string } {
  return w?.time !== undefined ? { waited: w.text, waitedTime: w.time } : { waited: w?.text ?? null };
}

/**
 * ほかの PC の行の右端の語。sideWaited と同じ文言で、待った時間はその PC が入力待ちになった時刻（lock.liveAt）から数える。
 * 使用制限は、リセットの時刻がこの PC に到着しないので出さない。黙った PC には出さない。
 */
function remoteWaited(t: Translate, lock: SessionLockDto, shown: LiveStatus | null, reason: StopReason | null, now: number): Waited {
  if (lock.stale) return null;
  if (reason === 'reset') return { text: t('stop.state.reset') };
  if (shown !== 'waiting' || typeof lock.liveAt !== 'number') return null;
  return waitedWord(t, reason, durationLabel(t, Math.max(0, now - lock.liveAt)));
}

/**
 * 使用制限でリセットを待っているセッション（shared の stopReasonOf が limit のもの）。
 * accountId を渡せば、そのアカウントのものだけにする（アカウントが 2 つ以上あるとき、計器は 1 つのアカウントのものだから）。
 */
function limitedSessions(store: Store, accountId: string | null): SessionDto[] {
  return hotSessions(store.sessions).filter((s) => stopReasonOf(s) === 'limit' && (accountId === null || accountOfSession(store, s.id)?.id === accountId));
}

/** 止まっている枠ごとの、いちばん早いリセットの時刻の文。止まっていない枠は持たない。 */
function limitTimes(t: Translate, list: SessionDto[], now: number): Pick<UsageProps, 'fiveHourLimit' | 'sevenDayLimit'> {
  const earliest = (kind: 'five_hour' | 'weekly') => {
    const at = list.filter((s) => s.limit?.kind === kind).map((s) => s.limit!.resetsAt);
    return at.length ? resetAtText(t, Math.min(...at), now) : null;
  };
  const five = earliest('five_hour');
  const week = earliest('weekly');
  return { ...(five ? { fiveHourLimit: five } : {}), ...(week ? { sevenDayLimit: week } : {}) };
}

const gaugePercent = (g: AccountGauge | null): number | null => g?.percent ?? null;

/** Codex の枠。リセット済みの期間は 0% に読む（usageAt）。使用制限で止まった会話の時刻は Claude の枠のものなので付けない。 */
function codexUsage(t: Translate, c: AgentUsageDto, now: number): UsageProps {
  const u = usageAt(c, now);
  return { fiveHour: u.fiveHour?.usedPercent ?? null, sevenDay: u.sevenDay?.usedPercent ?? null, fiveHourResets: resetsLabel(u.fiveHour?.resetsAt ?? null, now), sevenDayResets: resetsLabel(u.sevenDay?.resetsAt ?? null, now), updatedLabel: u.updatedAt === null ? null : relativeTime(t, u.updatedAt, now), agent: { key: 'codex' } };
}

/**
 * ほかの PC の会話のアカウントで、この PCに同じ名前が無いときの顔。名前を出し、チップの中身は空にする。
 * 計器は、ほかの PC が共有表に書いた使用率（AccountsDto.peerUsage）が到着していればその値で作り、無ければ空にする。
 * id はローカルの一覧のどれとも重ならない値にする（面でどれも選ばれていない形になる）。
 */
function peerOnlyAccount(t: Translate, base: AccountView, name: string, usage: UsageDto | undefined, now: number): AccountView {
  const g = usage ? presentAgentUsage(t, { ...usage, plan: null }, now) : null;
  return { ...base, id: `peer:${name}`, name, color: 'var(--ink-2)', primary: false, current: false, plan: null, email: null, fiveHour: g?.fiveHour ?? null, sevenDay: g?.sevenDay ?? null, updatedLabel: g?.updatedLabel ?? null, note: null, linkProblem: null, linkConflicts: [], login: null };
}

/** 使用率がまだ到着していないときの値。 */
const NO_USAGE: UsageDto = { fiveHour: null, sevenDay: null, updatedAt: null };

/**
 * ヘッダの計器とアカウントの切り替え。
 * アカウントが 1 件でもあれば切り替えを出し、計器は shown の値から作る。1 件のときも 2 件以上と同じ顔と面にする（面でリセットの時刻と「アカウントを追加」が見えるため）。
 * サーバは常にメインのアカウントを返すので、一覧が空なのは、まだ一覧が到着していない間だけである。その間は切り替えを出さず、計器は空にする。
 * 使用率は accounts.update だけで到着する。
 */
export function headerAccount(state: State, store: Store, now: number): { account: HeaderAccountProps; usage: UsageProps } {
  const t = translatorOf(store);
  if (accountList(store).length === 0) {
    const u = usageAt(currentAccount(store)?.usage ?? NO_USAGE, now);
    const limited = limitedSessions(store, null);
    return { account: null, usage: { fiveHour: u.fiveHour?.usedPercent ?? null, sevenDay: u.sevenDay?.usedPercent ?? null, fiveHourResets: resetsLabel(u.fiveHour?.resetsAt ?? null, now), sevenDayResets: resetsLabel(u.sevenDay?.resetsAt ?? null, now), updatedLabel: u.updatedAt === null ? null : relativeTime(t, u.updatedAt, now), ...limitTimes(t, limited, now) } };
  }
  // opencode と Codex の会話には Claude のアカウントが無いので、ホームと同じく、いまのアカウントを出す（決まりは design.md の opencode のチップの節）。
  // 会話のアカウントを引くと、対応に無い会話としてメインのアカウントが出て、いまのアカウントと違う使用量になる。
  // 切り替えも会話の付け替えではなく、いまのアカウントの切り替えにするため、sessionId は null にする。
  const screenId = state.screen.name === 'session' ? state.screen.id : null;
  const screenSession = screenId === null ? undefined : store.sessions[screenId];
  const screenAgent = screenSession ? agentOfSession(store, screenSession) : null;
  // ほかの PC の会話は、この PC では再開できない（場所が無いことも多い）。チャットで続けられる間は元の PC へ頼み（peer）、
  // 読み取り専用に落ちている間（fallback）は頼めないので、会話を指さず、この PC のいまのアカウントの切り替えにする。
  const peerCandidate = isPeerChatCandidate(screenSession);
  const peer = peerCandidate && screenId !== null && store.peerChat[screenId]?.phase !== 'fallback';
  const sessionId = screenAgent === 'opencode' || screenAgent === 'codex' || (peerCandidate && !peer) ? null : screenId;
  // ほかの PC の会話のアカウントは、この PCの対応表には無い。元の PC が知らせた名前で、同じ名前のローカルのアカウントを引く。
  // 名前が未着（読み込み中、古い接続先）なら、いまのアカウント。この PCに同じ名前が無ければ、名前の顔にして、計器は共有表から到着した値（無ければ空）にする。
  const peerName = peer ? store.peerChat[screenId!]?.account ?? null : null;
  const list = presentAccounts(store, now);
  const claudeShown = peerName !== null
    ? list.find((a) => a.name === peerName) ?? peerOnlyAccount(t, list[0]!, peerName, store.accounts?.peerUsage?.[peerName], now)
    : list.find((a) => a.id === ((peer || sessionId === null ? currentAccount(store) : accountOfSession(store, sessionId)) ?? accountList(store)[0]!).id) ?? list[0]!;
  // Codex のアカウントが到着していれば、Codex の会話の画面では顔をその会話の Codex アカウントにする（ホームと Claude の会話はそのまま）。
  const codexList = presentCodexAccounts(store, now);
  const codexSessionId = screenAgent === 'codex' ? screenId : null;
  const codexShownId = codexList.length === 0 ? null : (codexSessionId === null ? null : codexAccountIdOfSession(store, codexSessionId)) ?? codexList.find((a) => a.current)?.id ?? codexList[0]!.id;
  const codexShown = codexSessionId !== null && codexShownId !== null ? codexList.find((a) => a.id === codexShownId) : undefined;
  const shown = codexShown ?? claudeShown;
  const live = (sessionId ?? codexSessionId) === null ? null : store.sessions[(sessionId ?? codexSessionId)!]?.live ?? null;
  const limited = limitedSessions(store, claudeShown.id);
  const claudeUsage: UsageProps = { fiveHour: gaugePercent(claudeShown.fiveHour), sevenDay: gaugePercent(claudeShown.sevenDay), fiveHourResets: claudeShown.fiveHour?.resets ?? null, sevenDayResets: claudeShown.sevenDay?.resets ?? null, updatedLabel: claudeShown.updatedLabel, ...limitTimes(t, limited, now) };
  // Codex の枠が到着しているときだけ、開いている会話のエージェントの枠に切り替える（U1）。値が未着か切なら agents ごと無いので、Claude の枠のままチップも出さない。
  const codex = store.accounts?.agents?.codex;
  const usage: UsageProps = !codex ? claudeUsage
    : screenAgent === 'codex' ? codexUsage(t, codex, now)
    : { ...claudeUsage, agent: { key: 'claude' } };
  // 面には、開いている会話によらず Codex の枠も並べる（Claude Code と Codex の節、AccountSwitcher.tsx）。
  const codexCard = codex ? { usage: presentAgentUsage(t, codex, now), here: screenAgent === 'codex' } : null;
  const working = live === 'busy' || live === 'waiting';
  const codexAccounts: HeaderCodexAccounts | null = codexList.length === 0 ? null : { list: codexList, shownId: codexShownId ?? codexList[0]!.id, claudeShownId: claudeShown.id, sessionId: codexSessionId, working };
  return { account: { shown, agent: codexShown ? 'codex' : 'claude', list, sessionId, working, ...(peer ? { peer: true } : {}), codex: codexCard, ...(codexAccounts ? { codexAccounts } : {}) }, usage };
}

/** tz は日付と時刻を言うときの時差で、省略すると端末の時差になる。 */
export function presentShell(state: State, store: Store, now: number, tz?: string): ShellProps {
  const s = state.screen;
  const idx = store.index;
  const t = translatorOf(store);
  const indexLabel = indexProgressLabel(t, idx);
  // 使用率は Claude が動いている間だけ到着するので、最終更新を添えて古さを見せる。
  const { account, usage } = headerAccount(state, store, now);
  // ホームに入力待ちの数を添える。
  // 数え方は shared の liveFilterOf に従う（waitingAnywhereIds。ほかの PC で入力待ちの会話も数える。Dock のバッジは別で、この PC の入力待ちだけ）。
  // 統括の会話は、統括の行（orchNav）で数えるので、ホームの数からは引く（Dock のバッジは別で、引かない）。
  const notOrch = (id: string) => { const x = store.sessions[id]; return x === undefined || !isOrchestratorSession(x); };
  const waiting = waitingAnywhereIds(store).filter(notOrch).length;
  const unread = unreadSessionIds(store).filter(notOrch).reduce((n, id) => n + store.sessions[id]!.unread!.count, 0);
  const item = (n: NavDef): NavItem => {
    const home = n.route.name === 'home';
    return { route: n.route, label: n.label, current: n.matches.includes(s.name), count: home ? waiting + unread : 0, waiting: home ? waiting : 0, unread: home ? unread : 0 };
  };
  return { orchestrator: presentOrchestrator(store, t), orchNav: presentOrchestratorNav(store, t), history: state.history, sidebarCollapsed: state.sidebarCollapsed, sidebarWidth: state.sidebarWidth, orchestratorWidth: state.orchestratorWidth, wide: s.name === 'session', nav: navDefs(t).map(item), foot: footDefs(t).map(item), conn: connProps(state, store, now), index: idx, indexLabel, usage, account, sync: syncProps(store, now, tz), notices: presentNotices(state, store, now, tz), newSession: newSessionTarget(state, store), away: presentAway(store, now), live: sideLive(state, store, now) };
}

/** 行の ctx。量があるときだけ持たせる。 */
const ctxOf = (store: Store, s: SessionDto): { ctx?: ContextGauge } => {
  const g = contextGaugeOf(s.stats, store.settings ?? {});
  return g ? { ctx: g } : {};
};
