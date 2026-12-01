import { clientPlatform } from '../keys.ts';
/**
 * 通知の許可の状態。
 * granted は出せる、denied は OS（デスクトップならシステム設定）かブラウザで切られている、undetermined はまだ尋ねていない、unsupported は尋ねられない環境である。
 */
export type NotifyPermission = 'granted' | 'denied' | 'undetermined' | 'unsupported';
const PERMISSIONS: readonly string[] = ['granted', 'denied', 'undetermined', 'unsupported'];

/**
 * 知らせの種類。入力待ちと、Paused の戻る時刻を過ぎた知らせと、使用制限の知らせである（使用制限はデスクトップの Rust 側だけが出す）。
 * 種類ごとに通知の枠（macOS の識別子、Windows のタグと組、ブラウザの tag）を分ける。
 * 同じ枠に入れると、後から来た戻る時刻の知らせが、同じセッションの入力待ちの知らせを置き換えて問いの文を消すからである。
 */
export type NotifyKind = 'waiting' | 'return' | 'limit';

/**
 * 通知センターに残してよい知らせの顔ぶれ（mediator/notify.ts の notifyKeep）。
 * waiting はいま入力待ちのセッション、returning は今日の戻る時刻を過ぎてまだ Paused のセッション、limited は使用制限でリセットを待っているセッションである。
 */
export type NotifyKeep = { waiting: string[]; returning: string[]; limited?: string[] };

/**
 * ウィンドウの外へ入力待ちを知らせる口。
 * デスクトップの Rust 側（Tauri）では macOS の通知と Dock のバッジ、ブラウザでは Web Notification とアプリのバッジを使う。
 * どちらも無い環境では、ランタイムは通知を出さず、右下のカードとサイドバーの数だけで知らせる。
 */
export type Notifier = {
  /**
   * 選んでいないときに受け取るか。
   * デスクトップは受け取る、ブラウザは受け取らない。
   */
  defaultOn: boolean;
  /**
   * 通知を出せる環境か。
   * ブラウザで拒まれた後は false になる。
   */
  available(): boolean;
  /**
   * いま許可が出ているか。
   * OS が許可を持つデスクトップでは、尋ねる前も true とみなす。
   */
  granted(): boolean;
  /**
   * 許可を求める。
   * ブラウザでは利用者の操作の中から呼ばないとダイアログが出ない。
   */
  request(): Promise<boolean>;
  /**
   * いまの許可の状態を読む。
   * 尋ねはしないので、ダイアログは出ない。
   * デスクトップでは Rust 側が UNUserNotificationCenter から読む。
   */
  status(): Promise<NotifyPermission>;
  /**
   * ウィンドウが背面にあるか。
   * 前にあるときは右下のカードで足りるので、通知を出さない。
   * デスクトップではページでは決めず、いつも true を返す。Rust 側の notify_waiting がウィンドウの実物の様子を見て決める。
   */
  background(): boolean;
  /**
   * 知らせを出す。
   * bare は、問いの文が取れず代わりの文で出す入力待ちの印である。
   * デスクトップの Rust 側はこれを少し保留、問いの文が到着したら 1 回にまとめて出す（notify::hold）。
   * ブラウザは同じ tag の知らせを黙って置き換える（renotify が既定で false）ので、印を使わない。
   */
  show(n: { sessionId: string; title: string; body: string; kind: NotifyKind; bare?: boolean }): void;
  /**
   * 入力待ちと使用制限の通知を、ページではなくサーバが決めて Rust 側が出すか（デスクトップ）。
   * 真なら、ページは入力待ちの通知を呼ばない（呼ぶと 2 回出る）。背面でページの JS が止まっても通知が出るよう、きっかけをサーバに置いた（0.5.0）。
   */
  serverFed?: boolean;
  /**
   * 利用者が通知を受け取ると選んでいるかを Rust 側へ伝える（serverFed のときだけ意味を持つ）。
   * Rust 側はサーバから到着した通知を、これが真のときだけ出す。
   */
  feed?(on: boolean): void;
  /**
   * 残してよい顔ぶれに無い知らせを、通知センターから外す。
   * 答えた入力待ちや、前の起動の間に出した知らせが残り続けないようにする。
   */
  prune(keep: NotifyKeep): void;
  /**
   * 入力待ちの会話の一覧（id と題名）をRust 側へ渡す（デスクトップアプリの Rust 側だけ。resident_waiting）。
   * 常駐のトレイのメニューと印の元で、Rust 側は渡されるたびに作り直す。メニューから会話を開く道はRust 側が持つ。
   */
  waiting?(items: { sessionId: string; title: string }[]): void;
  /**
   * 入力待ちの数をバッジに出す。
   * 0 で消す。
   */
  badge(count: number): void;
  /**
   * 通知が押されたら、そのセッションの id で呼ぶ。
   * 返り値で購読を外す。
   */
  onOpen(cb: (sessionId: string) => void): () => void;
  /**
   * 参加リクエストの通知が押されたときの受け口（デスクトップの Rust 側だけ）。Rust 側はページの window.__hangarOpenJoin を引数なしで呼ぶ。
   * 受け口が無ければ、Rust 側は #/settings?at=cloud へ移る。
   */
  onOpenJoin?(cb: () => void): () => void;
};

type Doc = { visibilityState: string; hasFocus(): boolean };
/**
 * 隠れているか、ウィンドウにフォーカスが無ければ背面とみなす。
 * 別のアプリを前に出したときは後者で分かる。
 */
const inBackground = (d: Doc): boolean => d.visibilityState !== 'visible' || !d.hasFocus();

/**
 * デスクトップの Rust 側がページに置く IPC と、Rust 側が通知を押されたときに呼ぶ受け口。
 * ページは 127.0.0.1:4177 から読む remote のページなので、呼べるコマンドは capabilities/remote-notify.json が許したものだけである。
 */
export type DesktopEnv = {
  __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
  __hangarOpenWaiting?: (sessionId: string) => void;
  __hangarOpenJoin?: () => void;
  document: Doc;
  /** 試験用。無ければ UserAgent から決める。 */
  platform?: 'darwin' | 'win32' | 'linux';
};

/**
 * macOS と Windows の通知と Dock のバッジ（Tauri の set_badge_count）。
 * 入力待ちと使用制限の通知は、サーバが決めて Rust 側が読みに行く（serverFed）。ページは受け取るかどうかを notify_feed で伝えるだけである。
 * 戻る時刻の知らせは、今までどおりページが Rust 側の notify_waiting を呼ぶ。
 * 許可は OS が持つ。
 * 尋ねる前も出せるとみなす。尋ねる（notify_request）のは、利用者が「許可する」かスイッチを押したときだけである（2026-10-13 の決定、9c）。
 * システム設定で切られているかは notify_status で読む。
 * Rust 側の命令が失敗したとき（権限で断られた、Rust 側が答えない）と知らない答えのときは、まだ決まっていないとみなし、これまでどおり出せるものとして扱う。
 * Rust 側の失敗は画面に出さない。
 * 通知が出ないだけで、右下のカードとサイドバーの数は残るからである。
 * ウィンドウが前にあるかは、Rust 側がウィンドウの実物の様子（見えている、最小化していない、フォーカスがある）で決める。
 * ページの visibilityState と hasFocus は、WebView が最小化や背面で絞られている間は当てにならないためである（Windows の実機で、最小化の後に通知が呼ばれなかった）。
 */
export function createDesktopNotifier(env: DesktopEnv): Notifier {
  const invoke = (cmd: string, args?: Record<string, unknown>) => env.__TAURI_INTERNALS__.invoke(cmd, args);
  const ask = () => invoke('notify_request', undefined).then((r) => r === true, () => false);
  return {
    defaultOn: true,
    available: () => true,
    granted: () => true,
    request: ask,
    status: () => invoke('notify_status', undefined).then((r) => (typeof r === 'string' && PERMISSIONS.includes(r) ? (r as NotifyPermission) : 'undetermined'), () => 'undetermined' as const),
    background: () => true,
    serverFed: true,
    feed: (on) => { invoke('notify_feed', { on }).catch(() => {}); },
    show: (n) => { invoke('notify_waiting', { sessionId: n.sessionId, title: n.title, body: n.body, kind: n.kind, bare: n.bare === true }).catch(() => {}); },
    prune: (keep) => { invoke('notify_prune', { waiting: keep.waiting, returning: keep.returning, limited: keep.limited ?? [] }).catch(() => {}); },
    // 命令を知らない古いアプリ本体の失敗は握る。
    waiting: (items) => { invoke('resident_waiting', { items }).catch(() => {}); },
    badge: (count) => {
      invoke('plugin:window|set_badge_count', { value: count > 0 ? count : null }).catch(() => {});
      // tao は Windows の set_badge_count で何も出さない。タスクバーには Rust 側がオーバーレイのアイコンで出す。
      if ((env.platform ?? clientPlatform()) === 'win32') invoke('set_taskbar_badge', { count }).catch(() => {});
    },
    onOpen: (cb) => {
      env.__hangarOpenWaiting = cb;
      return () => { delete env.__hangarOpenWaiting; };
    },
    onOpenJoin: (cb) => {
      env.__hangarOpenJoin = cb;
      return () => { delete env.__hangarOpenJoin; };
    },
  };
}

type WebNotification = { onclick: (() => void) | null; close(): void };
/**
 * ブラウザの Notification とバッジ。
 * どれも無いブラウザがあるので、すべて省けるようにしておく。
 */
export type BrowserEnv = {
  Notification?: { permission: NotificationPermission; requestPermission(): Promise<NotificationPermission>; new (title: string, options?: NotificationOptions): WebNotification };
  navigator: { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
  document: Doc;
  focus(): void;
};

/**
 * Web Notification とアプリのバッジ（navigator.setAppBadge）。
 * 既定では受け取らない。
 * 許可を求めるのは、利用者が「通知を受け取る」を押したときだけにする（押した操作の中でないとダイアログが出ない）。
 */
export function createBrowserNotifier(env: BrowserEnv): Notifier {
  let open: ((sessionId: string) => void) | null = null;
  const N = env.Notification;
  /** 出した知らせ。tag ごとに最後の 1 つを持ち、残してよい顔ぶれから外れたら閉じる。 */
  const shown = new Map<string, { kind: NotifyKind; sessionId: string; note: WebNotification }>();
  return {
    defaultOn: false,
    available: () => !!N && N.permission !== 'denied',
    granted: () => !!N && N.permission === 'granted',
    request: async () => {
      if (!N) return false;
      if (N.permission === 'granted') return true;
      return (await N.requestPermission()) === 'granted';
    },
    status: async () => (!N ? 'unsupported' : N.permission === 'granted' ? 'granted' : N.permission === 'denied' ? 'denied' : 'undetermined'),
    background: () => inBackground(env.document),
    show: (n) => {
      if (!N || N.permission !== 'granted') return;
      // 同じセッションの同じ種類の知らせは tag で 1 つにまとめる。種類が違えば別の tag にする。
      const tag = `hangar-${n.kind}-${n.sessionId}`;
      const note = new N(n.title, { body: n.body, tag });
      shown.set(tag, { kind: n.kind, sessionId: n.sessionId, note });
      note.onclick = () => { env.focus(); open?.(n.sessionId); note.close(); shown.delete(tag); };
    },
    prune: (keep) => {
      const kept = { waiting: new Set(keep.waiting), return: new Set(keep.returning), limit: new Set(keep.limited ?? []) };
      for (const [tag, s] of shown) {
        if (kept[s.kind].has(s.sessionId)) continue;
        s.note.close();
        shown.delete(tag);
      }
    },
    badge: (count) => {
      const nav = env.navigator;
      const p = count > 0 ? nav.setAppBadge?.(count) : nav.clearAppBadge?.();
      p?.catch(() => {});
    },
    onOpen: (cb) => { open = cb; return () => { open = null; }; },
  };
}

/** Web Lock の口。無いブラウザがあるので省ける。 */
export type LockEnv = { locks?: { request(name: string, cb: () => Promise<void>): Promise<unknown> } };

/**
 * ページが凍らされないよう、解けない Web Lock を 1 つ握る。デスクトップアプリのページで、起動のときに 1 度だけ呼ぶ。
 * WebView2（Chromium）は、隠れたページを凍らせたり捨てたりすることがあり、Tauri の backgroundThrottling も Windows では効かない。
 * Chromium は Web Lock を握っているページを凍らせない。凍らなければ、WebSocket で到着した入力待ちから通知を呼べる。
 * 時計（timer）の絞りは変えないので、電池への響きは小さい。macOS はウィンドウの設定（tauri.conf.json の backgroundThrottling）で止まらないようにしてある。
 * 無いか断られたら何もしない。
 */
export function holdPageAwake(nav: LockEnv): void {
  try {
    nav.locks?.request('hangar-keep-page-awake', () => new Promise<void>(() => {})).catch(() => {});
  } catch {
    // Web Lock を使えないページでは、何もしない。
  }
}

/** Rust 側の IPC があればデスクトップ、無ければブラウザの口を使う。 */
export function pickNotifier(win: Partial<DesktopEnv> & BrowserEnv): Notifier {
  if (typeof win.__TAURI_INTERNALS__?.invoke === 'function') return createDesktopNotifier(win as DesktopEnv & BrowserEnv);
  return createBrowserNotifier(win);
}
