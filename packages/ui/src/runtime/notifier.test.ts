import { describe, expect, it, vi } from 'vitest';
import { createBrowserNotifier, createDesktopNotifier, holdPageAwake, pickNotifier, type BrowserEnv, type DesktopEnv } from './notifier.ts';

function doc(visible: boolean, focused: boolean) {
  return { visibilityState: visible ? 'visible' : 'hidden', hasFocus: () => focused };
}

describe('デスクトップの常駐の入力待ち', () => {
  it('入力待ちの一覧をRust 側の resident_waiting へ渡す。失敗は握る', async () => {
    const invoke = vi.fn(async () => { throw new Error('unknown command'); });
    const n = createDesktopNotifier({ __TAURI_INTERNALS__: { invoke }, document: { visibilityState: 'visible', hasFocus: () => true } });
    n.waiting?.([{ sessionId: 's1', title: '題名' }]);
    expect(invoke).toHaveBeenCalledWith('resident_waiting', { items: [{ sessionId: 's1', title: '題名' }] });
    await Promise.resolve();
  });
  it('ブラウザの notifier は持たない', () => {
    const n = createBrowserNotifier({ navigator: {}, document: { visibilityState: 'visible', hasFocus: () => true }, focus: () => {} });
    expect(n.waiting).toBeUndefined();
  });
});

describe('Windows のタスクバーのバッジ', () => {
  const win = (platform: 'darwin' | 'win32' | 'linux') => {
    const invoke = vi.fn(async () => null);
    const n = createDesktopNotifier({ __TAURI_INTERNALS__: { invoke }, document: doc(true, true), platform });
    return { n, invoke };
  };
  it('Windows では数を set_taskbar_badge へ渡し、0 でも渡す（外すのは Rust 側）', () => {
    const { n, invoke } = win('win32');
    n.badge(3);
    expect(invoke).toHaveBeenCalledWith('set_taskbar_badge', { count: 3 });
    n.badge(0);
    expect(invoke).toHaveBeenLastCalledWith('set_taskbar_badge', { count: 0 });
  });
  it('Windows でない PC では呼ばない', () => {
    for (const p of ['darwin', 'linux'] as const) {
      const { n, invoke } = win(p);
      n.badge(3);
      expect(invoke).not.toHaveBeenCalledWith('set_taskbar_badge', expect.anything());
    }
  });
  it('命令の失敗は握る', async () => {
    const invoke = vi.fn(async () => { throw new Error('unknown command'); });
    const n = createDesktopNotifier({ __TAURI_INTERNALS__: { invoke }, document: doc(true, true), platform: 'win32' });
    expect(() => n.badge(1)).not.toThrow();
    await Promise.resolve();
  });
});

describe('デスクトップの通知', () => {
  function env(over: Partial<DesktopEnv> = {}) {
    const invoke = vi.fn(async (cmd: string) => (cmd === 'notify_request' ? true : cmd === 'notify_status' ? 'denied' : null));
    const e: DesktopEnv = { __TAURI_INTERNALS__: { invoke }, document: doc(true, true), ...over };
    return { e, invoke };
  }
  it('既定で受け取り、許可は OS が持つので尋ねる前から出せるとみなす', () => {
    const n = createDesktopNotifier(env().e);
    expect(n.defaultOn).toBe(true);
    expect(n.available()).toBe(true);
    expect(n.granted()).toBe(true);
  });
  it('通知とバッジは Rust 側のコマンドへ渡す', () => {
    const { e, invoke } = env();
    const n = createDesktopNotifier(e);
    n.show({ sessionId: 's1', title: '名前', body: '問い', kind: 'waiting' });
    expect(invoke).toHaveBeenCalledWith('notify_waiting', { sessionId: 's1', title: '名前', body: '問い', kind: 'waiting', bare: false });
    // 問いの文の無い入力待ちは、Rust 側が問いの文を少し待てるよう印を付けて渡す。
    n.show({ sessionId: 's2', title: '名前', body: '入力待ちです', kind: 'waiting', bare: true });
    expect(invoke).toHaveBeenCalledWith('notify_waiting', { sessionId: 's2', title: '名前', body: '入力待ちです', kind: 'waiting', bare: true });
    n.badge(3);
    expect(invoke).toHaveBeenCalledWith('plugin:window|set_badge_count', { value: 3 });
    n.badge(0);
    expect(invoke).toHaveBeenLastCalledWith('plugin:window|set_badge_count', { value: null });
  });
  // 種類ごとに Rust 側が通知の枠を分ける。戻る時刻の知らせが、同じセッションの入力待ちの知らせを置き換えて問いの文を消さないためである。
  it('戻る時刻の知らせは、種類を添えて Rust 側へ渡す', () => {
    const { e, invoke } = env();
    createDesktopNotifier(e).show({ sessionId: 's1', title: '名前', body: '13:30 を過ぎました', kind: 'return' });
    expect(invoke).toHaveBeenCalledWith('notify_waiting', { sessionId: 's1', title: '名前', body: '13:30 を過ぎました', kind: 'return', bare: false });
  });
  it('残してよい知らせの顔ぶれを Rust 側へ渡し、ほかを通知センターから外させる', async () => {
    const { e, invoke } = env();
    createDesktopNotifier(e).prune({ waiting: ['s1'], returning: ['s2'], limited: ['s3'] });
    expect(invoke).toHaveBeenCalledWith('notify_prune', { waiting: ['s1'], returning: ['s2'], limited: ['s3'] });
    const failing = createDesktopNotifier({ __TAURI_INTERNALS__: { invoke: vi.fn(async () => { throw new Error('not allowed'); }) }, document: doc(true, true) });
    expect(() => failing.prune({ waiting: [], returning: [], limited: [] })).not.toThrow();
    await Promise.resolve();
  });
  // 入力待ちと使用制限の通知は、サーバが決めて Rust 側が読みに行く。ページが背面で止まっていても出るようにするためである。
  it('入力待ちの通知はサーバから Rust 側へ到着するので、ページは受け取るかどうかだけを Rust 側に伝える', () => {
    const { e, invoke } = env();
    const n = createDesktopNotifier(e);
    expect(n.serverFed).toBe(true);
    n.feed?.(true);
    expect(invoke).toHaveBeenCalledWith('notify_feed', { on: true });
    n.feed?.(false);
    expect(invoke).toHaveBeenLastCalledWith('notify_feed', { on: false });
  });
  it('許可を求めると Rust 側が OS に尋ね、その答えを返す', async () => {
    const { e, invoke } = env();
    const n = createDesktopNotifier(e);
    await expect(n.request()).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenLastCalledWith('notify_request', undefined);
    // 起動したときに前もって尋ねる口（prepare）は持たない。尋ねるのは、利用者が「許可する」を押したときだけである（9c）。
    expect('prepare' in n).toBe(false);
  });
  // 許可は OS が持つ。システム設定で切られていれば、Rust 側が UNUserNotificationCenter の状態を読んで返す。
  it('許可の状態は Rust 側が OS から読んで返す。読めなければまだ決まっていないとみなす', async () => {
    const { e, invoke } = env();
    await expect(createDesktopNotifier(e).status()).resolves.toBe('denied');
    expect(invoke).toHaveBeenLastCalledWith('notify_status', undefined);
    for (const answer of ['granted', 'undetermined', 'unsupported'] as const) {
      const n = createDesktopNotifier({ __TAURI_INTERNALS__: { invoke: vi.fn(async () => answer) }, document: doc(true, true) });
      await expect(n.status()).resolves.toBe(answer);
    }
    // Rust 側の命令が失敗したとき（権限で断られた、Rust 側が答えない）や、知らない答えのときは、これまでどおり出せるとみなす。
    const failing = createDesktopNotifier({ __TAURI_INTERNALS__: { invoke: vi.fn(async () => { throw new Error('not allowed'); }) }, document: doc(true, true) });
    await expect(failing.status()).resolves.toBe('undetermined');
    const odd = createDesktopNotifier({ __TAURI_INTERNALS__: { invoke: vi.fn(async () => 42) }, document: doc(true, true) });
    await expect(odd.status()).resolves.toBe('undetermined');
  });
  it('Rust 側のコマンドが失敗しても、投げ出さない', async () => {
    const invoke = vi.fn(async () => { throw new Error('not allowed'); });
    const n = createDesktopNotifier({ __TAURI_INTERNALS__: { invoke }, document: doc(true, true) });
    expect(() => n.show({ sessionId: 's1', title: 't', body: 'b', kind: 'waiting' })).not.toThrow();
    expect(() => n.badge(1)).not.toThrow();
    await expect(n.request()).resolves.toBe(false);
  });
  it('通知を押したときは、Rust 側が __hangarOpenWaiting を呼ぶ', () => {
    const { e } = env();
    const n = createDesktopNotifier(e);
    const cb = vi.fn();
    const off = n.onOpen(cb);
    e.__hangarOpenWaiting?.('s1');
    expect(cb).toHaveBeenCalledWith('s1');
    off();
    expect(e.__hangarOpenWaiting).toBeUndefined();
  });
  it('参加リクエストの通知を押したときは、Rust 側が引数なしで __hangarOpenJoin を呼ぶ', () => {
    const { e } = env();
    const n = createDesktopNotifier(e);
    const cb = vi.fn();
    const off = n.onOpenJoin!(cb);
    e.__hangarOpenJoin?.();
    expect(cb).toHaveBeenCalledTimes(1);
    off();
    expect(e.__hangarOpenJoin).toBeUndefined();
  });
  it('ウィンドウが前にあるかはページでは決めず、Rust 側に任せる（ページの見え方は WebView が最小化や背面で絞られると当てにならない）', () => {
    // Rust 側の notify_waiting が、ウィンドウの実物の様子（見えている、最小化していない、フォーカスがある）を見て、前にあれば出さない。
    expect(createDesktopNotifier(env({ document: doc(true, true) }).e).background()).toBe(true);
    expect(createDesktopNotifier(env({ document: doc(true, false) }).e).background()).toBe(true);
    expect(createDesktopNotifier(env({ document: doc(false, true) }).e).background()).toBe(true);
  });
});

describe('holdPageAwake', () => {
  // WebView2（Chromium）は、隠れたページを凍らせたり捨てたりすることがある。Web Lock を握っているページは凍らせない。
  // 凍ると、WebSocket で入力待ちが到着しても通知を呼べない。握るだけで、時計（timer）の絞りは変えない。
  it('解けない Web Lock を 1 つ握る', () => {
    const request = vi.fn((_name: string, _cb: () => Promise<void>) => new Promise<void>(() => {}));
    holdPageAwake({ locks: { request } });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![0]).toBe('hangar-keep-page-awake');
    let settled = false;
    void request.mock.calls[0]![1]().then(() => { settled = true; });
    return Promise.resolve().then(() => { expect(settled).toBe(false); });
  });
  it('Web Lock が無いか、断られても投げない', () => {
    expect(() => holdPageAwake({})).not.toThrow();
    expect(() => holdPageAwake({ locks: { request: () => Promise.reject(new Error('no')) } })).not.toThrow();
    expect(() => holdPageAwake({ locks: { request: () => { throw new Error('no'); } } })).not.toThrow();
  });
});

describe('ブラウザの通知', () => {
  function fakeNotification(permission: NotificationPermission, answer: NotificationPermission = 'granted') {
    const made: { title: string; opts: NotificationOptions | undefined; onclick: (() => void) | null; close: ReturnType<typeof vi.fn> }[] = [];
    const N = function (this: unknown, title: string, opts?: NotificationOptions) {
      const n = { title, opts, onclick: null as (() => void) | null, close: vi.fn() };
      made.push(n);
      return n;
    } as unknown as BrowserEnv['Notification'] & { permission: NotificationPermission };
    Object.assign(N, { permission, requestPermission: vi.fn(async () => { (N as { permission: NotificationPermission }).permission = answer; return answer; }) });
    return { N, made };
  }
  function env(over: Partial<BrowserEnv> = {}): BrowserEnv {
    return { Notification: fakeNotification('default').N, navigator: {}, document: doc(true, true), focus: vi.fn(), ...over };
  }
  it('既定では受け取らず、許可はまだ無い', () => {
    const n = createBrowserNotifier(env());
    expect(n.defaultOn).toBe(false);
    expect(n.available()).toBe(true);
    expect(n.granted()).toBe(false);
  });
  it('許可の状態はブラウザの permission から読む', async () => {
    await expect(createBrowserNotifier(env({ Notification: fakeNotification('granted').N })).status()).resolves.toBe('granted');
    await expect(createBrowserNotifier(env({ Notification: fakeNotification('denied').N })).status()).resolves.toBe('denied');
    await expect(createBrowserNotifier(env({ Notification: fakeNotification('default').N })).status()).resolves.toBe('undetermined');
    await expect(createBrowserNotifier(env({ Notification: undefined })).status()).resolves.toBe('unsupported');
  });
  it('拒まれた後と、Notification の無いブラウザでは出せない', () => {
    expect(createBrowserNotifier(env({ Notification: fakeNotification('denied').N })).available()).toBe(false);
    expect(createBrowserNotifier(env({ Notification: undefined })).available()).toBe(false);
  });
  it('許可を求めて、許されたかを返す', async () => {
    const { N } = fakeNotification('default', 'granted');
    const n = createBrowserNotifier(env({ Notification: N }));
    await expect(n.request()).resolves.toBe(true);
    expect(n.granted()).toBe(true);
    const denied = createBrowserNotifier(env({ Notification: fakeNotification('default', 'denied').N }));
    await expect(denied.request()).resolves.toBe(false);
  });
  it('通知を押すとウィンドウを前に出し、そのセッションで呼び、通知を閉じる', () => {
    const { N, made } = fakeNotification('granted');
    const e = env({ Notification: N });
    const n = createBrowserNotifier(e);
    const cb = vi.fn();
    n.onOpen(cb);
    n.show({ sessionId: 's1', title: '名前', body: '問い', kind: 'waiting' });
    expect(made[0]).toMatchObject({ title: '名前', opts: { body: '問い', tag: 'hangar-waiting-s1' } });
    made[0]!.onclick?.();
    expect(e.focus).toHaveBeenCalled();
    expect(cb).toHaveBeenCalledWith('s1');
    expect(made[0]!.close).toHaveBeenCalled();
  });
  it('戻る時刻の知らせは、同じセッションの入力待ちの知らせと別の tag にする', () => {
    const { N, made } = fakeNotification('granted');
    const n = createBrowserNotifier(env({ Notification: N }));
    n.show({ sessionId: 's1', title: '名前', body: '問い', kind: 'waiting' });
    n.show({ sessionId: 's1', title: '名前', body: '13:30 を過ぎました', kind: 'return' });
    expect(made.map((m) => m.opts?.tag)).toEqual(['hangar-waiting-s1', 'hangar-return-s1']);
  });
  it('残してよい顔ぶれに無い知らせを閉じる', () => {
    const { N, made } = fakeNotification('granted');
    const n = createBrowserNotifier(env({ Notification: N }));
    n.show({ sessionId: 's1', title: 'a', body: 'b', kind: 'waiting' });
    n.show({ sessionId: 's2', title: 'a', body: 'b', kind: 'waiting' });
    n.show({ sessionId: 's1', title: 'a', body: 'b', kind: 'return' });
    n.prune({ waiting: ['s1'], returning: [] });
    expect(made.map((m) => m.close.mock.calls.length)).toEqual([0, 1, 1]);
    // 一度閉じたものは、もう一度は閉じない。
    n.prune({ waiting: [], returning: [] });
    expect(made.map((m) => m.close.mock.calls.length)).toEqual([1, 1, 1]);
  });
  it('バッジはあれば使い、無ければ何もしない', () => {
    const setAppBadge = vi.fn(async () => {});
    const clearAppBadge = vi.fn(async () => {});
    const n = createBrowserNotifier(env({ navigator: { setAppBadge, clearAppBadge } }));
    n.badge(2);
    expect(setAppBadge).toHaveBeenCalledWith(2);
    n.badge(0);
    expect(clearAppBadge).toHaveBeenCalled();
    expect(() => createBrowserNotifier(env()).badge(2)).not.toThrow();
  });
});

describe('どちらを使うか', () => {
  it('Rust 側の IPC があればデスクトップ、無ければブラウザ', () => {
    const invoke = vi.fn(async () => true);
    expect(pickNotifier({ __TAURI_INTERNALS__: { invoke }, navigator: {}, document: doc(true, true), focus: () => {} }).defaultOn).toBe(true);
    expect(pickNotifier({ navigator: {}, document: doc(true, true), focus: () => {} }).defaultOn).toBe(false);
  });
});
