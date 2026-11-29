import type { RemoteShellStatusMsg } from '@agent-hangar/shared';
import type { RewriteTerm } from './termRewrite.ts';
/** SSH のシェルタブの、この PCのサーバと相手のあいだの様子（WS の {t:'remote'} のメッセージから t を除いたもの）。 */
export type RemoteLink = Omit<RemoteShellStatusMsg, 't'>;
export type TerminalStatus = 'connecting' | 'connected' | 'closed' | 'error';
export type TerminalLike = { cols: number; rows: number; element: HTMLElement | null; open(el: HTMLElement): void; write(d: string, done?: () => void): void; onData(cb: (d: string) => void): { dispose(): void }; onResize(cb: (s: { cols: number; rows: number }) => void): { dispose(): void }; fit(): void; focus(): void; dispose(): void;
  /** WebGL の描画を付け外しする。外すと DOM の描画に戻る。open のあとにだけ呼ぶ。 */
  setGpu(on: boolean): void;
  /** 貼り付けとして送る。xterm は括弧付き貼り付けが有効なら括弧で包む。 */
  paste(text: string): void;
  /** 打鍵として送る（xterm の input）。利用者が打ったのと同じく onData へ流れる。 */
  input(data: string): void;
  /** 文字の大きさ（px）を変える。合わせ直しは呼び手が fit で行う。 */
  setFontSize(px: number): void;
  /** 返答のマスを訳で上書きするための口（runtime/termRewrite.ts）。開く前と、偽物の端末では無い。 */
  rewrite?(): RewriteTerm | null };
/**
 * タブの接続の様子。
 * dropped は、つながっていた（またはつなごうとしていた）接続が思いがけず切れ、まだつなぎ直せていないこと。
 * retryAt は次に自動でつなぎ直す時刻で、待っていないときは null。
 * gaveUp は、続けて RETRY.attempts 回つながらず、自動のつなぎ直しをやめたこと。
 * detached は、サーバが 1000 と 'exited' で閉じたのに、その run とタブがまだ生きていること。
 * xterm の中で tmux から抜けた（C-b d）ときに起きる。
 * 自動ではつながず、利用者のつなぎ直しを待つ。
 */
export type TerminalLink = { retryAt: number | null; dropped: boolean; gaveUp: boolean; detached: boolean };
export type TerminalHost = { connect(tabId: string): void; paste(tabId: string, text: string): void;
  /**
   * 打鍵として送る。利用者がそのターミナルで打ったのと同じ経路（xterm の onData からサーバ）を通る。
   * 会話の画面のターミナルの外で打った Ctrl+B を、ターミナルへ渡すのに使う（Root.tsx）。
   * 開いてつながっている端末に渡せたときだけ true を返す。false なら呼び手は打鍵を別の用に戻す。
   */
  input(tabId: string, data: string): boolean;
  disconnect(tabId: string): void; mount(tabId: string, el: HTMLElement): void; status(tabId: string): TerminalStatus | null; fit(tabId: string): void; focus(tabId: string): void;
  /**
   * 切れたタブのつなぎ直しの様子。
   * 知らないタブは切れていない扱いにする。
   */
  link(tabId: string): TerminalLink;
  /**
   * 待たずに今つなぎ直す（「再接続」のボタン）。
   * 間隔は最初に戻す。
   */
  reconnect(tabId: string): void;
  /**
   * SSH のシェルタブの様子（最後に到着した {t:'remote'} のメッセージ）。メッセージがまだ無いタブと、知らないタブは null。
   * failed の間は自動でつなぎ直さない。つなぎ直すのは retry。
   */
  remote(tabId: string): RemoteLink | null;
  /** failed の SSH のシェルタブを、この PCのサーバにつなぎ直させる（WS の {t:'retry'}）。WS が閉じていれば新しくつなぐ。 */
  retry(tabId: string): void;
  /** 最初のデータが到着したか。知らないタブは true（隠さない）。 */
  painted(tabId: string): boolean;
  /** 全部の端末の文字を 1px ずつ大きく、小さく、または既定に戻す。 */
  zoom(step: 'in' | 'out' | 'reset'): void;
  /** いまの文字の大きさ（px）。 */
  fontSize(): number;
  /** 開いている端末の、返答のマスを訳で上書きするための口（runtime/termRewrite.ts）。開いていなければ null。 */
  rewrite?(tabId: string): RewriteTerm | null;
  subscribe(cb: () => void): () => void; dispose(): void };

/** 端末の文字の大きさを覚えておく localStorage の鍵。値は px の数そのもの。 */
export const FONT_SIZE_KEY = 'terminal.fontSize';

/** 端末の文字の大きさ（px）。既定と、⌘+ と ⌘− で動ける範囲。 */
export const FONT_SIZE = { default: 13, min: 8, max: 32 } as const;

/** 覚えておいた値を範囲に収める。数でなければ既定に戻す。 */
function clampFontSize(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return FONT_SIZE.default;
  return Math.min(FONT_SIZE.max, Math.max(FONT_SIZE.min, Math.round(v)));
}

/**
 * つなぎ直しの間隔と回数。
 * 1 秒から倍ずつ延ばし、30 秒で頭打ちにする。
 * 続けて attempts 回つながらなければ、自動ではやめる。
 * upgrade を HTTP で断られた（404 や 401）タブは、ブラウザでは 1006 で閉じるだけで、待ってもつながらないからである。
 */
export const RETRY = { first: 1000, max: 30_000, attempts: 5 } as const;

/**
 * WebGL の描画を同時に持たせる端末の数の上限。
 * ブラウザ全体の上限は 16 個で、超えると古い文脈から失われるので、余裕を残す。
 * 並べたペインの数は現実にはこれを超えない。
 */
export const GPU_MAX = 8;
/**
 * 画面を離れた（文書から外れた）端末のうち、WebGL を保つ直近の枚数。
 * 会話を切り替えて戻るたびに作り直すと、戻った端末の描画面が空の状態で 1〜2 コマ見える。
 * 見えている分と合わせても 16 個に届かないように、GPU_MAX と足して 16 未満にする。
 */
export const GPU_KEEP_LEFT = 4;

/**
 * 到着した出力を貯めておく上限の時間（ミリ秒）。
 * 通常は次の描画の前に書くが、隠れたページでは描画が止まるので、この時間でも書く。
 * 通数が多いと term.write の回数が増えて描画の負荷が上がるので、1 フレームに 1 回にまとめる。
 */
export const WRITE_MAX_WAIT_MS = 50;
/** 描き終えた量を、これだけ溜まるごとにサーバへ返す（ack）。サーバの下限（FLOW_LOW_CHARS）より十分小さい。 */
export const ACK_CHARS = 4096;
/** 前に書いてからこの時間（ミリ秒）より空いて到着した出力は、貯めずにその場で書く。打鍵の返りを 1 フレーム遅らせないため。 */
export const WRITE_IDLE_MS = 16;

/** 前にあるダイアログが閉じるのを待つ描画の枚数。View Transitions で描き替えが 1 から 2 枚遅れても間に合う数にしてある（focusSoon と同じ）。 */
const FOCUS_FRAMES = 10;

/**
 * want は利用者の側がつないでおきたいタブか（connect の後、disconnect の前）。
 * 思いがけず切れたときだけつなぎ直すために持つ。
 * fails は続けて失敗した回数で、次の間隔を決める。
 * painted は最初のデータが到着したか（それまで画面は透明にしておく）。
 * timer と retryAt は待っている自動の試し。
 */
type Entry = { term: TerminalLike; ws: WebSocket | null; status: TerminalStatus; opened: boolean; subs: { dispose(): void }[]; want: boolean; fails: number; dropped: boolean; gaveUp: boolean; detached: boolean; painted: boolean; remote: RemoteLink | null; timer: ReturnType<typeof setTimeout> | null; retryAt: number | null; pending: string; cancelWrite: (() => void) | null; lastWrite: number; unacked: number };

/**
 * タブごとの xterm と WebSocket を React の外で持つ。
 * xterm とバッファとスクロール位置は残したまま、run の終了とタブを閉じたときとセッション画面を離れたときに接続を切る。
 */
export function createTerminalHost(deps: { wsUrl: (tabId: string) => string; createTerminal: (tabId: string) => TerminalLike; wsFactory?: (url: string) => WebSocket;
  /** 文字の大きさを覚えておく先。読めなくても書けなくても、大きさはその場では変わる。 */
  fontSize?: { load(): unknown; save(px: number): void };
  /**
   * そのタブの run とタブが、ストアの上でまだ生きているか。
   * 自動でつなぎ直す前に確かめ、生きていなければつなぎ直さない。
   * 渡さなければ生きているとみなす。
   */
  alive?: (tabId: string) => boolean;
  /** ダイアログやメニューが前に出ているか。その間はフォーカスを奪わない。渡さなければ DOM の aria-modal と role="menu" を見る。 */
  held?: () => boolean;
  /** 次の描画を待つ。閉じる途中のダイアログが DOM から消えるのを待つのに使う。 */
  nextFrame?: (cb: () => void) => void;
  /** 貯めた出力を書く次の描画を待つ。取り消す関数を返す。渡さなければ requestAnimationFrame。描画が無ければ上限の時間だけが頼り。 */
  frame?: (cb: () => void) => () => void }): TerminalHost {
  const entries = new Map<string, Entry>();
  const frame = deps.frame ?? ((cb: () => void) => { if (typeof requestAnimationFrame === 'undefined') return () => {}; const id = requestAnimationFrame(cb); return () => cancelAnimationFrame(id); });
  const held = deps.held ?? (() => typeof document !== 'undefined' && document.querySelector('[aria-modal="true"], [role="menu"]') !== null);
  const nextFrame = deps.nextFrame ?? ((cb: () => void) => { if (typeof requestAnimationFrame !== 'undefined') requestAnimationFrame(cb); });
  /**
   * 開いている端末へのフォーカス。前にダイアログやメニューがあれば当てない。
   * パレットから開いたときのように、閉じたことになっていても DOM からまだ消えていないことがあるので、何枚かの描画のあいだ当て直しを試す。
   * 待つ間に次の focus が来たら、前の試しはやめる。
   */
  let focusTry = 0;
  const focusWhenFree = (e: Entry, tries = FOCUS_FRAMES) => {
    const my = ++focusTry;
    const attempt = (left: number) => {
      if (my !== focusTry) return;
      if (!held()) { e.term.focus(); return; }
      if (left > 0) nextFrame(() => attempt(left - 1));
    };
    attempt(tries);
  };
  let fontSize: number = FONT_SIZE.default;
  try { fontSize = clampFontSize(deps.fontSize?.load() ?? FONT_SIZE.default); } catch { /* 読めなければ既定のまま */ }
  const listeners = new Set<() => void>();
  /**
   * mount の前に来た focus。open していない xterm には入力欄がなく、画面を離れて枠ごと外れた xterm の入力欄に当てても効かないので、mount のあとに当て直す。
   */
  let pendingFocus: string | null = null;
  /** mount した順のタブ（新しいものが後ろ）。WebGL を持たせる端末を選ぶのに使う。 */
  const gpuOrder: string[] = [];
  const notify = () => { for (const l of listeners) l(); };
  const setStatus = (e: Entry, s: TerminalStatus) => { if (e.status !== s) { e.status = s; notify(); } };
  const ensure = (tabId: string): Entry => {
    let e = entries.get(tabId);
    if (!e) {
      const term = deps.createTerminal(tabId);
      term.setFontSize(fontSize);
      e = { term, ws: null, status: 'closed', opened: false, subs: [], want: false, fails: 0, dropped: false, gaveUp: false, detached: false, painted: false, remote: null, timer: null, retryAt: null, pending: '', cancelWrite: null, lastWrite: -Infinity, unacked: 0 };
      entries.set(tabId, e);
    }
    return e;
  };
  /** 貯めた出力を 1 回で書く。待っている予約は取り消す。 */
  const flushWrite = (e: Entry) => {
    e.cancelWrite?.(); e.cancelWrite = null;
    if (e.pending === '') return;
    const d = e.pending; e.pending = '';
    // xterm が描き終えた量を、ACK_CHARS ずつサーバへ返す。サーバはこれが遅れると出力を止める（pty/relay.ts の FLOW_HIGH_CHARS）。
    e.term.write(d, () => {
      e.unacked += d.length;
      if (e.unacked >= ACK_CHARS) { send(e, { t: 'ack', n: e.unacked }); e.unacked = 0; }
    });
    e.lastWrite = Date.now();
  };
  /** 貯めた出力を捨てる（dispose のとき）。 */
  const dropWrite = (e: Entry) => { e.cancelWrite?.(); e.cancelWrite = null; e.pending = ''; };
  /** 次の描画か上限の時間のどちらか早いほうで書く。 */
  const queueWrite = (e: Entry, d: string) => {
    e.pending += d;
    if (e.pending === d && !e.cancelWrite && Date.now() - e.lastWrite >= WRITE_IDLE_MS) { flushWrite(e); return; }
    if (e.cancelWrite) return;
    const cancelFrame = frame(() => flushWrite(e));
    const t = setTimeout(() => flushWrite(e), WRITE_MAX_WAIT_MS);
    e.cancelWrite = () => { cancelFrame(); clearTimeout(t); };
  };
  const send = (e: Entry, m: unknown) => { if (e.ws && e.ws.readyState === 1) e.ws.send(JSON.stringify(m)); };
  const stopRetry = (e: Entry) => { if (e.timer !== null) clearTimeout(e.timer); e.timer = null; e.retryAt = null; };
  /**
   * 思いがけず切れたタブを、間を延ばしながらつなぎ直す。
   * 本体の WebSocket が戻るのを待たないのは、ターミナルの接続だけが切れることがあるからである（スリープからの復帰、tmux attach の落ち）。
   */
  const scheduleRetry = (tabId: string, e: Entry) => {
    stopRetry(e);
    const wait = Math.min(RETRY.first * 2 ** e.fails, RETRY.max);
    e.fails++;
    e.retryAt = Date.now() + wait;
    e.timer = setTimeout(() => {
      e.timer = null; e.retryAt = null;
      if (!e.want) return;
      // 待つ間に run が終わったりタブが閉じたりしていたら、つなぎ直さない。
      // サーバの再起動中に終わった run には run.ended が到着しないので、bootstrap の後のストアで確かめる。
      if (deps.alive && !deps.alive(tabId)) { e.want = false; e.fails = 0; e.dropped = false; notify(); return; }
      open(tabId, e);
    }, wait);
  };
  const open = (tabId: string, e: Entry) => {
    stopRetry(e);
    if (e.ws && (e.ws.readyState === 0 || e.ws.readyState === 1)) return;
    const ws = (deps.wsFactory ?? ((u) => new WebSocket(u)))(deps.wsUrl(tabId));
    e.ws = ws;
    setStatus(e, 'connecting');
    notify();
    ws.onopen = () => { e.unacked = 0; e.fails = 0; e.dropped = false; e.gaveUp = false; e.detached = false; setStatus(e, 'connected'); send(e, { t: 'resize', cols: e.term.cols, rows: e.term.rows }); };
    ws.onmessage = (m) => {
      let parsed: unknown;
      try { parsed = JSON.parse(String(m.data)); } catch { return; }
      if (typeof parsed !== 'object' || parsed === null) return;
      const msg = parsed as { t?: unknown; d?: unknown; message?: unknown };
      if (msg.t === 'remote') { const { t: _t, ...link } = parsed as RemoteShellStatusMsg; e.remote = link; notify(); return; }
      if (msg.t === 'data' && typeof msg.d === 'string') {
        // 最初の 1 通は待たずに書く。画面を見せる（painted）ときに、文字がもう書かれているようにするため。
        if (!e.painted) { queueWrite(e, msg.d); flushWrite(e); e.painted = true; notify(); }
        else queueWrite(e, msg.d);
      }
      else if (msg.t === 'error') { flushWrite(e); e.term.write(`\r\n[agent-hangar] ${String(msg.message)}\r\n`); setStatus(e, 'error'); }
    };
    // 自分で閉じた接続（disconnect）は e.ws を先に外しているので、ここには来ない。
    // サーバが断った（error）ときは、待っても同じ答えなので自動ではつながず、「再接続」のボタンに任せる。
    // 中の端末が終わったとき（Claude の終了、タブを閉じた）は、サーバが 1000 と 'exited' で閉じる（server の pty/relay.ts）。
    // 切れたのではないので、つなぎ直さない。
    // ただし tmux から抜けた（C-b d）ときも同じ閉じ方になる。
    // そのとき run とタブはまだ生きているので、自動ではつながずに、つなぎ直す手を出す（detached）。
    // 本当に終わったときは、続いて到着する run.ended か tab.upsert が disconnect で消す。
    ws.onclose = (ev?: { code?: number; reason?: string }) => {
      if (e.ws !== ws) return;
      e.ws = null;
      flushWrite(e);
      if (e.status === 'error') { notify(); return; }
      setStatus(e, 'closed');
      // SSH のシェルタブが failed のまま切れたときは、待っても同じ答えなので自動ではつながず、retry に任せる。
      if (e.remote?.phase === 'failed') { notify(); return; }
      const exited = ev?.code === 1000 && ev.reason === 'exited';
      if (e.want && exited && (deps.alive?.(tabId) ?? true)) e.detached = true;
      if (e.want && !exited) {
        e.dropped = true;
        // 続けて何度もつながらなければ、自動ではやめて「再接続」に任せる。
        if (e.fails >= RETRY.attempts) e.gaveUp = true;
        else scheduleRetry(tabId, e);
      }
      notify();
    };
    ws.onerror = () => { /* onclose が続く */ };
    if (e.subs.length === 0) {
      e.subs.push(e.term.onData((d) => send(e, { t: 'data', d })));
      e.subs.push(e.term.onResize((s) => send(e, { t: 'resize', cols: s.cols, rows: s.rows })));
    }
  };

  return {
    connect(tabId) {
      const e = ensure(tabId);
      e.want = true;
      e.gaveUp = false;
      e.detached = false;
      open(tabId, e);
    },
    reconnect(tabId) {
      const e = ensure(tabId);
      e.want = true;
      e.fails = 0;
      e.gaveUp = false;
      e.detached = false;
      if (e.status === 'error') e.status = 'closed';
      open(tabId, e);
    },
    remote: (tabId) => entries.get(tabId)?.remote ?? null,
    retry(tabId) {
      const e = ensure(tabId);
      e.want = true;
      e.fails = 0; e.gaveUp = false; e.detached = false;
      if (e.status === 'error') e.status = 'closed';
      if (e.ws && e.ws.readyState === 1) { e.remote = { phase: 'connecting' }; send(e, { t: 'retry' }); notify(); return; }
      // 閉じた WS にはメッセージを送れない。新しくつなぐと、サーバが最初から試す。
      e.remote = null;
      open(tabId, e);
    },
    link(tabId) {
      const e = entries.get(tabId);
      return e ? { retryAt: e.retryAt, dropped: e.dropped, gaveUp: e.gaveUp, detached: e.detached } : { retryAt: null, dropped: false, gaveUp: false, detached: false };
    },
    disconnect(tabId) {
      const e = entries.get(tabId);
      if (!e) return;
      e.want = false; e.fails = 0; e.dropped = false; e.gaveUp = false; e.detached = false; e.remote = null;
      stopRetry(e);
      flushWrite(e);
      const ws = e.ws; e.ws = null;
      ws?.close();
      setStatus(e, 'closed');
      notify();
    },
    mount(tabId, el) {
      const e = ensure(tabId);
      // 同じ枠に別のタブの要素が残っていると、見えている端末と入力先がずれる。
      for (const [id, other] of entries) if (id !== tabId && other.term.element?.parentElement === el) other.term.element.remove();
      if (!e.opened) { e.term.open(el); e.opened = true; }
      else if (e.term.element && e.term.element.parentElement !== el) el.appendChild(e.term.element);
      // WebGL の描画文脈はブラウザ全体で 16 個までなので、文書に付いている（見えている）端末だけに持たせ、隠れたタブは DOM の描画に戻す。
      // 並べたペインの端末は操作中でなくても見えているので、外さない。
      // 見えている端末が多すぎるときは、新しく mount した順に GPU_MAX 枚までにする。
      const at = gpuOrder.indexOf(tabId);
      if (at >= 0) gpuOrder.splice(at, 1);
      gpuOrder.push(tabId);
      const opened = gpuOrder.filter((id) => !!entries.get(id)?.opened);
      const keep = new Set(opened.filter((id) => !!entries.get(id)!.term.element?.isConnected).slice(-GPU_MAX));
      for (const id of opened.filter((i) => !keep.has(i)).slice(-GPU_KEEP_LEFT)) keep.add(id);
      keep.add(tabId);
      for (const [id, other] of entries) if (id !== tabId && other.opened) other.term.setGpu(keep.has(id));
      e.term.setGpu(true);
      e.term.fit();
      // 描き終えた後の mount なので、前にダイアログやメニューがあれば、それは本当に開いている。当てずに捨てる。
      if (pendingFocus === tabId) { pendingFocus = null; if (!held()) e.term.focus(); }
    },
    paste(tabId, text) {
      const e = entries.get(tabId);
      if (e?.opened) e.term.paste(text);
    },
    input(tabId, data) {
      const e = entries.get(tabId);
      // 開いていない端末や、つなぐ途中と切れている端末へは渡さない。渡しても onData の先で捨てられるだけである。
      if (!e?.opened || !e.ws || e.ws.readyState !== 1) return false;
      e.term.input(data);
      return true;
    },
    zoom(step) {
      const next = step === 'reset' ? FONT_SIZE.default : clampFontSize(fontSize + (step === 'in' ? 1 : -1));
      if (next === fontSize) return;
      fontSize = next;
      // 隠れたタブの端末にも効かせる。寸法の合わせ直しは、開いていない端末では mount のときに行われる。
      for (const e of entries.values()) { e.term.setFontSize(next); if (e.opened) e.term.fit(); }
      try { deps.fontSize?.save(next); } catch { /* 覚えられなくても、いまの画面には効いている */ }
    },
    fontSize: () => fontSize,
    painted: (tabId) => entries.get(tabId)?.painted ?? true,
    status: (tabId) => entries.get(tabId)?.status ?? null,
    rewrite(tabId) {
      const e = entries.get(tabId);
      if (!e?.opened) return null;
      return e.term.rewrite?.() ?? null;
    },
    fit: (tabId) => entries.get(tabId)?.term.fit(),
    focus(tabId) {
      const e = entries.get(tabId);
      // 画面に戻ったときの focus は、新しい枠が付く前に走る。文書から外れた要素には当てずに mount を待つ。
      if (!e?.opened || !e.term.element?.isConnected) { pendingFocus = tabId; return; }
      if (pendingFocus === tabId) pendingFocus = null;
      focusWhenFree(e);
    },
    subscribe(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
    dispose() {
      for (const e of entries.values()) { e.want = false; stopRetry(e); dropWrite(e); e.ws?.close(); for (const s of e.subs) s.dispose(); e.term.dispose(); }
      entries.clear(); listeners.clear(); pendingFocus = null; gpuOrder.length = 0;
    },
  };
}
