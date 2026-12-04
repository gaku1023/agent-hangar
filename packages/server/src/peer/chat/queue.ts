import type { PeerBlobRef, PeerChatDevice, PeerChatQueued } from '@agent-hangar/shared';

/**
 * ほかの PC から来た文のキュー（U4、U11）。
 *
 * 作業中の会話に送られた文は、ターンが止まり、この PC の入力欄が空になるまでキューに入れる。
 * ただし、作業中でも入力を受け付ける会話（deliverWhileBusy。Claude Code）は、ターンを待たずに入力欄が空なら渡す。
 * 裏の作業（シェル、サブエージェント）だけが動いている間は、本体が入力を受け付けているので止まっているのと同じに扱う（host.ts の turnState が idle を返す）。
 * 待たずに渡したいときは rush を使う。呼び手（host.ts）が Escape でターンを中断してから呼び、PEER_QUEUE_RUSH_MS の間は作業中でも渡す。
 * 入力欄に打ちかけがあれば渡さない（人が打っている最中に、ほかの PC の文が混ざらないように）。
 * ターンが止まってから 10 分たっても渡せなければ、キューを捨てて送り主に知らせる（queue-expired）。
 * キューはメモリだけに持ち、再起動では残さない。
 *
 * 外のものは全部、口から入れる。
 * turnState は会話のターンの状態、inputEmpty は入力欄が空か、deliver は入力欄へ送ってよいか確かめたうえで送る処理である。
 *
 * 渡すか捨てるかの確認は、キューのある間だけ回る時計（pollMs ごと）と、notifyTurnChanged（ターンの状態が変わった知らせ）で行う。
 * 時計はキューが空になれば止まる。
 *
 * 10 分の数え方。
 * 数えるのは、ターンが止まっている（idle か stopped）間だけで、作業中（busy）と確認が出ている間（waiting）は数えない。
 * 途中でターンがまた始まれば、数え直す。
 * キューに入れた時刻ではなく、止まった時刻から数える。作業が 30 分続いたあとに止まっても、そこから 10 分待つ。
 * 止まっている会話へ、打ちかけのまま来た文は、キューに入れた時刻から数える（止まって何時間もたつ会話で、すぐ捨てないため）。
 *
 * 1 度に 1 件だけ渡す。
 * 渡した直後は、ターンの状態の更新が遅れて、まだ idle に見えることがある。
 * そこで、渡したあとは、ターンが動き出す（idle でなくなる）のを一度見るか、settleMs がたつまで、次を渡さない。
 */

/** 止まってから渡せないままのキューを捨てるまでの長さ（U11）。 */
export const PEER_QUEUE_EXPIRE_MS = 10 * 60_000;
/** キューがある間の確認の間隔。 */
export const PEER_QUEUE_POLL_MS = 1500;
/** 1 つの会話にキューに入れられる件数の上限。超えた add は null を返す（T5b は rate で断る）。 */
export const PEER_QUEUE_MAX_PER_RUN = 20;
/**
 * 急がせ（rush）が効く長さ。
 * 中断（Escape）の直後は登録の状態が遅れて busy に見えるので、この間はターンが止まるのを待たずに渡す。
 * 入力欄に打ちかけがあるなどで、この間に渡せなければ、いつもの待ちに戻る。
 */
export const PEER_QUEUE_RUSH_MS = 10_000;
/** 渡したあと、ターンが動き出すのを待つ長さ。動き出さない指示（スラッシュコマンドなど）のあとに、次を渡せなくならないための上限。 */
export const PEER_QUEUE_SETTLE_MS = 20_000;

/** 会話のターンの状態。PeerChatState.status と同じ語。 */
export type TurnState = 'busy' | 'idle' | 'waiting' | 'stopped';

export type PeerQueueDeps = {
  now(): number;
  /** runId の会話のいまの状態。idle のときだけ渡す。waiting は許可か質問の確認が出ている。stopped は Claude が動いていない。 */
  turnState(runId: string): TurnState;
  /** この PC の入力欄が空か。読めなかったら投げるか false を返す（渡さない側に倒れる）。 */
  inputEmpty(runId: string): Promise<boolean>;
  /**
   * 入力欄へ送る。送れたら true。偽や投げたときはキューに戻し、次の確認で試す。
   * 呼ばれる直前に、キューは inputEmpty を読み直し、打ちかけがあれば呼ばない。
   * それでも、読んでから貼り付けるまでの間に人が打ち始める余地は残る。
   * だから実装は、貼り付ける直前にもう一度、入力欄が空であることを確かめ、空でなければ送らずに false を返す。
   */
  deliver(runId: string, text: string, images: PeerBlobRef[], queueId: string, from: string): Promise<boolean>;
  /** キューの ID を作る。 */
  newId(): string;
  /**
   * その送り主（端末の ID）からの送信を受ける設定が入っているか。
   * 偽になったら、確認のたびに、その送り主のキューに入れていた文を渡さずに捨てる（expired、reason は queue-expired）。
   * 送り主には、文が戻る知らせ（gone）として到着する。省けば常に受ける。
   */
  accepting?(from: string): boolean;
  /**
   * 作業中（busy）でも入力欄へ渡してよい会話か。
   * Claude Code は作業中に打った文を受け付け、ターンを切らずに次のツールの区切りで本体に読ませる（queued_command）。
   * 手元で打つのと同じに、ほかの PC の文もターンの終わりを待たずに渡す（2026-12-05 の利用者の決定）。
   * 確認が出ている間（waiting）と打ちかけがあるときは、これが真でも渡さない。省けば偽（ターンが止まるまで保留）。
   */
  deliverWhileBusy?(runId: string): boolean;
  pollMs?: number;
  expireMs?: number;
  settleMs?: number;
  rushMs?: number;
};

/**
 * キューの変化。T5b が送り主への返事に、T8 が画面のバナーと「{device} から送信しました」のラベルに使う。
 * item は、そのときのコピー（text を含む）。
 * - queued：キューに入れた。
 * - delivering：入力欄へ送り始めた。
 * - delivered：送れて、キューから消えた。from は送り主。
 * - expired：渡せないまま捨てた。reason は常に queue-expired。送り主へ返し、文は送り主の入力欄に戻す。
 * - cancelled：送り主が取り消した。
 * - dropped：会話が消えたなどで、dropRun が消した。T5b は送り主へ session-unknown を返し、文は送り主の入力欄に戻す。
 */
export type PeerQueueEvent =
  | { type: 'queued'; runId: string; item: PeerChatQueued }
  | { type: 'delivering'; runId: string; item: PeerChatQueued }
  | { type: 'delivered'; runId: string; item: PeerChatQueued; from: PeerChatDevice }
  | { type: 'expired'; runId: string; item: PeerChatQueued; reason: 'queue-expired' }
  | { type: 'cancelled'; runId: string; item: PeerChatQueued }
  | { type: 'dropped'; runId: string; item: PeerChatQueued };

export type PeerQueueCancel = { ok: true; text: string } | { ok: false; reason: 'not-found' | 'not-sender' | 'delivering' };
export type PeerQueueRush = { ok: true } | { ok: false; reason: 'not-found' | 'not-sender' | 'delivering' };

type Item = { queueId: string; from: PeerChatDevice; text: string; images: PeerBlobRef[]; at: number; state: 'waiting' | 'delivering' };
type RunState = {
  items: Item[];
  /** 止まって（idle か stopped）から続けて確かめた最初の時刻。ターンが動けば null。 */
  idleSince: number | null;
  /** 渡した直後の監視。ターンが動くのを見るまでは次を渡さない。 */
  settle: { at: number; sawNonIdle: boolean } | null;
  /** 急がせた時刻。PEER_QUEUE_RUSH_MS の間は、作業中でも先頭を渡す。渡したら消す。 */
  rushAt: number | null;
  /** 確認の最中。重ならないようにする。 */
  ticking: boolean;
};

const snap = (i: Item): PeerChatQueued => ({ queueId: i.queueId, from: i.from, text: i.text, images: i.images.length, at: i.at, state: i.state });

export class PeerQueue {
  private readonly runs = new Map<string, RunState>();
  private readonly listeners = new Set<(e: PeerQueueEvent) => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(private readonly deps: PeerQueueDeps) {}

  /** 変化の知らせを受ける。戻り値で外す。受ける側が投げても、キューは壊れない。 */
  subscribe(fn: (e: PeerQueueEvent) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  /**
   * 文をキューに入れる。ID を返す。すぐに渡せるか確かめる。
   * キューに入れられなかったら null を返す。dispose のあと、または、その会話のキューが PEER_QUEUE_MAX_PER_RUN 件に達しているとき。
   */
  add(runId: string, from: PeerChatDevice, text: string, images: PeerBlobRef[]): string | null {
    if (this.disposed) return null;
    let rs = this.runs.get(runId);
    if (rs && rs.items.length >= PEER_QUEUE_MAX_PER_RUN) return null;
    const item: Item = { queueId: this.deps.newId(), from, text, images, at: this.now(), state: 'waiting' };
    if (!rs) this.runs.set(runId, (rs = { items: [], idleSince: null, settle: null, rushAt: null, ticking: false }));
    rs.items.push(item);
    this.emit({ type: 'queued', runId, item: snap(item) });
    this.startTimer();
    this.kick(runId);
    return item.queueId;
  }

  /**
   * 会話が消えたなどで、その会話のキューを全部消す。消した件数を返す。
   * 1 件ごとに dropped を出す（送り主へ早く返すため）。渡している最中の 1 件には触らない。
   */
  dropRun(runId: string): number {
    const rs = this.runs.get(runId);
    if (!rs) return 0;
    const gone = rs.items.filter((i) => i.state === 'waiting');
    rs.items = rs.items.filter((i) => i.state !== 'waiting');
    for (const item of gone) this.emit({ type: 'dropped', runId, item: snap(item) });
    this.cleanup(runId, rs);
    return gone.length;
  }

  /** 全部の会話のキュー（古い順、会話の id ごと）。空の会話は含めない。画面を開き直したときの最初の状態（bootstrap）に使う。 */
  listAll(): Record<string, PeerChatQueued[]> {
    const out: Record<string, PeerChatQueued[]> = {};
    for (const [runId, rs] of this.runs) if (rs.items.length > 0) out[runId] = rs.items.map(snap);
    return out;
  }

  /** runId のキュー（古い順）。PeerChatState.queued に使う。 */
  list(runId: string): PeerChatQueued[] {
    return (this.runs.get(runId)?.items ?? []).map(snap);
  }

  /**
   * 送り主が取り消す。送った PC（deviceId が同じ）だけができる。文を返すので、送り主の入力欄に戻す。
   * 渡している最中（delivering）は取り消せない。渡し終えたキューは無いので not-found になる。
   */
  cancel(queueId: string, byDeviceId: string): PeerQueueCancel {
    for (const [runId, rs] of this.runs) {
      const i = rs.items.findIndex((x) => x.queueId === queueId);
      if (i < 0) continue;
      const item = rs.items[i]!;
      if (item.from.deviceId !== byDeviceId) return { ok: false, reason: 'not-sender' };
      if (item.state === 'delivering') return { ok: false, reason: 'delivering' };
      rs.items.splice(i, 1);
      this.emit({ type: 'cancelled', runId, item: snap(item) });
      this.cleanup(runId, rs);
      return { ok: true, text: item.text };
    }
    return { ok: false, reason: 'not-found' };
  }

  /**
   * 中断して渡す（呼び手が Escape を打ったあとに呼ぶ）。
   * by を渡せば、そのキューを先頭へ移す。送った PC（deviceId が同じ）だけができる。省けば先頭（元の PC のバナー）。
   * PEER_QUEUE_RUSH_MS の間は、作業中（busy）でも先頭を渡す。確認が出ている間（waiting）と、入力欄に打ちかけがあるときは渡さない。
   */
  rush(runId: string, by?: { queueId: string; byDeviceId: string }): PeerQueueRush {
    const rs = this.runs.get(runId);
    if (!rs || rs.items.length === 0) return { ok: false, reason: 'not-found' };
    if (by) {
      const i = rs.items.findIndex((x) => x.queueId === by.queueId);
      if (i < 0) return { ok: false, reason: 'not-found' };
      const item = rs.items[i]!;
      if (item.from.deviceId !== by.byDeviceId) return { ok: false, reason: 'not-sender' };
      if (item.state === 'delivering') return { ok: false, reason: 'delivering' };
      // 渡している最中の先頭は動かさない。その次へ入れる。
      if (i > 0) {
        rs.items.splice(i, 1);
        rs.items.splice(rs.items[0]!.state === 'delivering' ? 1 : 0, 0, item);
      }
    } else if (rs.items[0]!.state === 'delivering') return { ok: false, reason: 'delivering' };
    rs.rushAt = this.now();
    rs.settle = null;
    this.kick(runId);
    return { ok: true };
  }

  /** ターンの状態が変わった知らせ（Stop の hook など）。次の確認を待たずに渡せるか確かめる。 */
  notifyTurnChanged(runId: string): void {
    if (this.runs.has(runId)) this.kick(runId);
  }

  /** 時計を止めて、キューを捨てる。知らせは出さない（終了のときに呼ぶ）。 */
  dispose(): void {
    this.disposed = true;
    this.runs.clear();
    this.stopTimer();
    this.listeners.clear();
  }

  private emit(e: PeerQueueEvent): void {
    for (const fn of [...this.listeners]) {
      try { fn(e); } catch { /* 受ける側の失敗でキューを止めない */ }
    }
  }

  private startTimer(): void {
    if (this.timer || this.disposed) return;
    this.timer = setInterval(() => { for (const runId of [...this.runs.keys()]) this.kick(runId); }, this.deps.pollMs ?? PEER_QUEUE_POLL_MS);
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** キューも監視も無くなった会話を忘れ、会話が 1 つも無ければ時計を止める。 */
  private cleanup(runId: string, rs: RunState): void {
    if (rs.items.length === 0 && !rs.settle && this.runs.get(runId) === rs) this.runs.delete(runId);
    if (this.runs.size === 0) this.stopTimer();
  }

  /** 外の口の失敗は、確認の時計の外へ出さない（呼び手は await しないので、未処理の拒否になってサーバを落としうる）。 */
  private kick(runId: string): void {
    this.tick(runId).catch(() => {});
  }

  /** deps.now が投げたら、システムの時計で代える（渡した直後に投げて、delivering のまま残さないため）。 */
  private now(): number {
    try { return this.deps.now(); } catch { return Date.now(); }
  }

  /** turnState が投げたら stopped とみなす（渡さず、10 分で捨てる側に倒す）。 */
  private turnOf(runId: string): TurnState {
    try { return this.deps.turnState(runId); } catch { return 'stopped'; }
  }

  /** 入力欄が空か。読めなかったら空でないとみなす。 */
  private async emptyOf(runId: string): Promise<boolean> {
    try { return (await this.deps.inputEmpty(runId)) === true; } catch { return false; }
  }

  /** 1 つの会話について、渡せるなら 1 件渡し、10 分たったものを捨てる。 */
  private async tick(runId: string): Promise<void> {
    const rs = this.runs.get(runId);
    if (!rs || rs.ticking || this.disposed) return;
    rs.ticking = true;
    try {
      const { deps } = this;
      this.refuseWaiting(runId, rs);
      const turn = this.turnOf(runId);
      const t0 = this.now();
      if (turn === 'idle' || turn === 'stopped') rs.idleSince ??= t0;
      else rs.idleSince = null;
      if (turn !== 'idle' && rs.settle) rs.settle.sawNonIdle = true;
      if (rs.settle && (rs.settle.sawNonIdle || t0 - rs.settle.at >= (deps.settleMs ?? PEER_QUEUE_SETTLE_MS))) rs.settle = null;

      if (rs.rushAt !== null && t0 - rs.rushAt >= (deps.rushMs ?? PEER_QUEUE_RUSH_MS)) rs.rushAt = null;

      const head = rs.items[0];
      if (this.canDeliver(turn, rs, runId) && head && head.state === 'waiting' && !rs.settle) {
        const empty = await this.emptyOf(runId);
        // 読んでいる間に、取り消しや dispose があるかもしれない
        if (this.disposed || this.runs.get(runId) !== rs || rs.items[0] !== head) return;
        if (empty) await this.deliverHead(runId, rs, head);
      }
      if (this.disposed || this.runs.get(runId) !== rs) return;
      this.expire(runId, rs);
    } finally {
      rs.ticking = false;
      if (!this.disposed) this.cleanup(runId, rs);
    }
  }

  /**
   * 先頭の 1 件を渡す。
   * 渡す直前に、入力欄を読み直し、ターンの状態も見直す。最初に読んでから時間がたつと、人が打ち始めているかもしれない。
   * 空でなくなっていたら、渡さずにキューに残す。
   */
  private async deliverHead(runId: string, rs: RunState, item: Item): Promise<void> {
    const stillEmpty = await this.emptyOf(runId);
    if (this.disposed || this.runs.get(runId) !== rs || rs.items[0] !== item || item.state !== 'waiting') return;
    if (!stillEmpty || !this.canDeliver(this.turnOf(runId), rs, runId)) return;
    item.state = 'delivering';
    this.emit({ type: 'delivering', runId, item: snap(item) });
    let ok = false;
    try { ok = (await this.deps.deliver(runId, item.text, item.images, item.queueId, item.from.deviceId)) === true; } catch { ok = false; }
    if (this.disposed) return;
    if (!ok) {
      item.state = 'waiting';
      return;
    }
    const i = rs.items.indexOf(item);
    if (i >= 0) rs.items.splice(i, 1);
    rs.settle = { at: this.now(), sawNonIdle: false };
    rs.rushAt = null;
    this.emit({ type: 'delivered', runId, item: snap(item), from: item.from });
  }

  /** 渡してよいターンか。止まっていれば渡す。急がせている間と、作業中でも受け付ける会話（deliverWhileBusy）は、確認が出ていなければ作業中でも渡す。 */
  private canDeliver(turn: TurnState, rs: RunState, runId: string): boolean {
    return turn === 'idle' || (turn === 'busy' && (rs.rushAt !== null || this.whileBusy(runId)));
  }

  /** deliverWhileBusy を読む。投げたら偽（保留する側）に倒す。 */
  private whileBusy(runId: string): boolean {
    try { return this.deps.deliverWhileBusy?.(runId) === true; } catch { return false; }
  }

  /** 送り主ごとに受ける設定を読む。読めなければ（投げたら）受けるとみなす（設定の読み出しの失敗で、キューを捨てない）。 */
  private acceptingFrom(from: string): boolean {
    try { return this.deps.accepting ? this.deps.accepting(from) !== false : true; } catch { return true; }
  }

  /** 受けない設定になった送り主の、渡していないキューを捨てる（渡している最中の 1 件には触らない）。ほかの送り主のキューは残す。 */
  private refuseWaiting(runId: string, rs: RunState): void {
    for (const item of [...rs.items]) {
      if (item.state !== 'waiting' || this.acceptingFrom(item.from.deviceId)) continue;
      rs.items.splice(rs.items.indexOf(item), 1);
      this.emit({ type: 'expired', runId, item: snap(item), reason: 'queue-expired' });
    }
  }

  /** 止まってから expireMs たっても渡せないキューを捨てる。数え始めは、止まった時刻とキューに入れた時刻の遅いほう。 */
  private expire(runId: string, rs: RunState): void {
    if (rs.idleSince === null) return;
    const now = this.now();
    const limit = this.deps.expireMs ?? PEER_QUEUE_EXPIRE_MS;
    for (const item of [...rs.items]) {
      if (item.state !== 'waiting' || now - Math.max(rs.idleSince, item.at) < limit) continue;
      rs.items.splice(rs.items.indexOf(item), 1);
      this.emit({ type: 'expired', runId, item: snap(item), reason: 'queue-expired' });
    }
  }
}
