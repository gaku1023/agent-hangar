import type { LiveStatus } from './api.ts';
import type { SessionStatus, StateSetBy } from './sessionState.ts';

/**
 * 画面で数えるときのセッションの状態。
 * 実行中は作業中と休みと起動中（hangar の run は生きているが、Claude の一覧にまだ載っていない）を指す。
 * 入力待ちは実行中に含めず、どの画面でも別に数える。
 * どちらでもなければ終了である。
 */
export type LiveFilter = 'running' | 'waiting' | 'ended';

/**
 * 利用者の注意を求める数や印に使う、セッションの動き。
 * Done、Archived、Paused にしたセッションは、問いで待っている最中に区切りを付けても Claude は止まらず（休みではないので）、live が waiting のまま残る。
 * 利用者はもう答えないと決めているので、入力待ちには数えず、休み（idle）として扱う。動いている事実は変わらないので、実行中の側には残る。
 * Paused も静かにする（2026-10-31 の利用者の決定。それまでは戻ってくるものとして入力待ちのままにしていた）。
 * ただし、状態を付けた後に休みから動き出したもの（woke、SessionDto の同じ欄）は、そのまま入力待ちにする。監視（CI の待ちなど）の終わりで動き出した会話の問いは、利用者が待っていたものである。
 * 入力待ちの件数、要対応、バッジ、「入力待ち」のラベルや色は、すべてこの値から決める（liveFilterOf に渡す live も、これを通す）。
 */
export function quietLive(live: LiveStatus | null, status: SessionStatus | null | undefined, woke = false): LiveStatus | null {
  return live === 'waiting' && isQuietStatus(status) && !woke ? 'idle' : live;
}

/** 知らせを止める状態（Done、Archived、Paused）か。notify_user と入力待ちの通知が見る。 */
export function isQuietStatus(status: SessionStatus | null | undefined): boolean {
  return status === 'done' || status === 'archived' || status === 'paused';
}

/**
 * Claude の一覧の状態と、hangar の run が生きているかから、画面で数える状態を決める。
 * parked（Done か Archived を付けて休みのまま残っているもの、isParked）は、プロセスが残っていても終了に数える。
 */
export function liveFilterOf(live: LiveStatus | null, hasAliveRun: boolean, parked = false): LiveFilter {
  if (parked) return 'ended';
  if (live === 'waiting') return 'waiting';
  if (live !== null || hasAliveRun) return 'running';
  return 'ended';
}

/** 起動時刻の粗さ。Claude の登録の起動時刻は秒までしか持たない。 */
const START_PRECISION_MS = 1000;

/**
 * 区切り（Done・Archived）を付けたのに、プロセスが休みのまま残っているか。
 * 真なら実行中に数えず、hangar が止められるものは止める。
 * Paused は偽にする。戻ってくる会話なので止めず、実行中のまま出す（2026-10-13 の決定。それまでは Paused も止めていた）。
 * 作業中と入力待ちは偽にする。本当に動いているものと答えを待つものは、印が付いていても見失わせない。
 * ただし、本体が空いていて裏（シェル、サブエージェント）だけが動いているもの（aside）は休みと同じに扱う（2026-11-26 の決定）。
 * Done・Archived は裏の作業も要らないと決めた印で、裏を残したいときは Paused にする。それまでは裏が 1 本残るだけで止まらず、サイドバーに残り続けた。
 * 導入時の一括 Done（setBy が import）は偽にする。利用者が区切ると決めたものではないので、動いている会話を巻き込まない。
 * 印より後に起動したプロセスは偽にする。再開して開いたものは、最初の発言で印が外れるまで動いているものとして扱う。
 * 起動時刻は秒に切り捨てて到着するので、印の 1 秒以上前に起動したものだけを「前」と言う。
 * 起動時刻が取れないときも偽にする。印を外す側（サーバの stateClears）と同じく、分からないときは今のままにする。
 * 使用制限で止まっている間（limited、リセットの猶予の内）も偽にする。
 * 止めると、Claude Code が予約した自動の続きごと消えるからである。休みに見えても、リセットを待っている。
 */
export function isParked(o: { status: SessionStatus | null; setBy: StateSetBy | null; setAt: number | null; live: LiveStatus | null; processStartedAt: number | null; limited?: boolean; aside?: boolean }): boolean {
  const resting = o.live === 'idle' || (o.live === 'busy' && o.aside === true);
  if ((o.status !== 'done' && o.status !== 'archived') || o.setBy === 'import' || o.setAt === null || !resting || o.limited) return false;
  return o.processStartedAt !== null && o.processStartedAt + START_PRECISION_MS <= o.setAt;
}

/**
 * セッションの段階。画面が Paused・Done・準備中を見分けるのと同じ決め方を、MCP のツールにも渡すための共有の関数である。
 * preparing は、会話の ID がまだ決まっていない起動中の行（pending:…）で、プロセスもまだ無いもの。
 * running は作業中か、状態の無い休み。waiting は入力待ち（quietLive を通すので、Paused や Done を付けた会話の問いは含めない）。
 * paused と done は、状態を付けて休んでいるもの。Archived は done に含める。プロセスが残っていても、休みなら状態の側に揃える。
 * 作業中は、状態が付いていても running のままにする（動いている事実を見失わせない）。
 * ended は、動いておらず状態も無いもの。
 */
export type SessionPhase = 'preparing' | 'running' | 'waiting' | 'paused' | 'done' | 'ended';

export function sessionPhaseOf(o: { live: LiveStatus | null; status: SessionStatus | null | undefined; parked: boolean; woke?: boolean; providerSessionId: string }): SessionPhase {
  const settled: SessionPhase | null = o.status === 'paused' ? 'paused' : o.status === 'done' || o.status === 'archived' ? 'done' : null;
  if (o.parked) return 'done';
  if (o.live === null) {
    if (o.providerSessionId.startsWith('pending:')) return 'preparing';
    return settled ?? 'ended';
  }
  const live = quietLive(o.live, o.status, o.woke ?? false);
  if (live === 'busy') return 'running';
  if (live === 'waiting') return 'waiting';
  return settled ?? 'running';
}

/**
 * ターンの段階。登録の busy・waiting・idle と、裏だけの印（aside）を 1 か所で読み分ける。
 * running は本体が動いている。aside は本体が入力を受け付けていて、裏の作業だけが動いている（登録の status は busy のまま）。
 * waiting は入力待ち、idle は休み、none は登録に居ない。
 * server がターンの始まりと終わりを推すときは、status を直に見ず、この関数を通す。
 */
export type TurnPhase = 'running' | 'aside' | 'waiting' | 'idle' | 'none';

export function turnPhaseOf(o: { status: LiveStatus | null | undefined; aside?: unknown }): TurnPhase {
  if (o.status === 'busy') return o.aside ? 'aside' : 'running';
  if (o.status === 'waiting') return 'waiting';
  if (o.status === 'idle') return 'idle';
  return 'none';
}

/** 動いている事実があるか。裏だけの作業も含む（止める、引き取る、の判断で見失わない）。 */
export const isTurnWorking = (p: TurnPhase): boolean => p === 'running' || p === 'aside';
/** 本体が返答を書いている最中か。裏だけの間は含まない（ターンの終わりを待つ側が使う）。 */
export const isTurnRunning = (p: TurnPhase): boolean => p === 'running';
/** 本体が入力を受け付けているか。休みと、裏だけの間。 */
export const acceptsInput = (p: TurnPhase): boolean => p === 'idle' || p === 'aside';
