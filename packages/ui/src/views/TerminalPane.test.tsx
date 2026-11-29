import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeMotionTokens } from '../test/motion.ts';
import { createTerminalHost, type TerminalHost, type TerminalLike } from '../runtime/terminals.ts';
import { TerminalHostContext, TerminalPane } from './TerminalPane.tsx';
import { TranslateContext } from './translateMsg.tsx';
import { LAYOUT_MOVING_ATTR, LAYOUT_REFLOW, LAYOUT_SETTLED } from './primitives/layoutMotion.ts';

type FakeHost = TerminalHost & { mount: ReturnType<typeof vi.fn> };

function fakeHost(): FakeHost {
  return { connect: vi.fn(), disconnect: vi.fn(), mount: vi.fn(), status: () => null, fit: vi.fn(), focus: vi.fn(), remote: () => null, retry: () => {}, paste: vi.fn(), input: vi.fn(), zoom: vi.fn(), fontSize: () => 13, painted: () => true, subscribe: () => () => {}, dispose: vi.fn(), link: () => ({ retryAt: null, dropped: false, gaveUp: false, detached: false }), reconnect: vi.fn() } as FakeHost;
}

describe('TerminalPane', () => {
  it('マウント先の要素を Host に渡し、案内と状態を出す', () => {
    // 接続の様子は枠ごとに Host から読む。
    const host = { ...fakeHost(), status: (id: string) => (id === 't2' ? 'closed' as const : 'connected' as const) };
    const { rerender } = render(<TerminalHostContext.Provider value={host}><TerminalPane tabId="t1" hint="待っています" live={null} /></TerminalHostContext.Provider>);
    expect(host.mount).toHaveBeenCalledTimes(1);
    expect(host.mount.mock.calls[0]![0]).toBe('t1');
    expect((host.mount.mock.calls[0]![1] as HTMLElement).dataset.tab).toBe('t1');
    expect(screen.getByRole('status')).toHaveTextContent('待っています');
    rerender(<TerminalHostContext.Provider value={host}><TerminalPane tabId="t2" hint={null} live={null} /></TerminalHostContext.Provider>);
    expect(host.mount).toHaveBeenCalledTimes(2);
    expect(screen.getByText('未接続')).toBeInTheDocument();
  });
  it('タブを替えても枠の中のターミナルは 1 つだけ', () => {
    // 前のタブの要素が残ると、見えている端末と入力先がずれる。
    const host = domHost();
    const pane = (tabId: string) => <TerminalHostContext.Provider value={host}><TerminalPane tabId={tabId} hint={null} live={null} /></TerminalHostContext.Provider>;
    const { rerender } = render(pane('a'));
    const termsIn = () => [...document.querySelectorAll('.term-pane [data-term]')].map((n) => n.getAttribute('data-term'));
    expect(termsIn()).toEqual(['1']);
    rerender(pane('b'));
    expect(termsIn()).toEqual(['2']);
    rerender(pane('a'));
    expect(termsIn()).toEqual(['1']);
  });
  // サイドバーの開閉の間は本文の幅が毎コマ変わる。そのたびに合わせ直すと、端末の寸法をサーバへ送り続ける。
  it('左右の欄が動いている間は寸法を合わせず、止まったら一度だけ合わせる', () => {
    const observers: (() => void)[] = [];
    vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { observers.push(cb); } observe() {} disconnect() {} });
    const host = fakeHost();
    render(<div className="shell"><TerminalHostContext.Provider value={host}><TerminalPane tabId="t1" hint={null} live={null} /></TerminalHostContext.Provider></div>);
    const shell = document.querySelector<HTMLElement>('.shell')!;
    shell.setAttribute(LAYOUT_MOVING_ATTR, '');
    observers[0]!();
    expect(host.fit).not.toHaveBeenCalled();
    shell.removeAttribute(LAYOUT_MOVING_ATTR);
    window.dispatchEvent(new Event(LAYOUT_SETTLED));
    expect(host.fit).toHaveBeenCalledTimes(1);
    observers[0]!();
    expect(host.fit).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });
  // 右の欄は、先に端末を最終の幅で組み直し、そのあと欄の幅が動く（案 A2）。動きの途中では組み直さない。
  it('動きを始める前の知らせで 1 度組み直し、動きの間は寸法を合わせない', () => {
    const observers: (() => void)[] = [];
    vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { observers.push(cb); } observe() {} disconnect() {} });
    const host = fakeHost();
    render(<div className="shell"><TerminalHostContext.Provider value={host}><TerminalPane tabId="t1" hint={null} live={null} /></TerminalHostContext.Provider></div>);
    const shell = document.querySelector<HTMLElement>('.shell')!;
    window.dispatchEvent(new Event(LAYOUT_REFLOW));
    expect(host.fit).toHaveBeenCalledTimes(1);
    shell.setAttribute(LAYOUT_MOVING_ATTR, '');
    for (let i = 0; i < 10; i++) observers[0]!();
    expect(host.fit).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
  it('組み直しの知らせは、動かす箱の印だけは数えず、ほかの箱が動いていれば合わせない', () => {
    const host = fakeHost();
    render(<div className="outer"><div className="inner"><TerminalHostContext.Provider value={host}><TerminalPane tabId="t1" hint={null} live={null} /></TerminalHostContext.Provider></div></div>);
    const outer = document.querySelector<HTMLElement>('.outer')!;
    const inner = document.querySelector<HTMLElement>('.inner')!;
    outer.setAttribute(LAYOUT_MOVING_ATTR, '');
    window.dispatchEvent(new CustomEvent(LAYOUT_REFLOW, { detail: inner }));
    expect(host.fit).not.toHaveBeenCalled();
    window.dispatchEvent(new CustomEvent(LAYOUT_REFLOW, { detail: outer }));
    expect(host.fit).toHaveBeenCalledTimes(1);
  });
  it('ほかの箱の動きが止まった知らせでも、まだ自分の外側の箱が動いている間は合わせない', () => {
    const host = fakeHost();
    render(<div className="outer"><div className="inner"><TerminalHostContext.Provider value={host}><TerminalPane tabId="t1" hint={null} live={null} /></TerminalHostContext.Provider></div></div>);
    const outer = document.querySelector<HTMLElement>('.outer')!;
    outer.setAttribute(LAYOUT_MOVING_ATTR, '');
    // 別の箱（たとえば案内のバナー）の動きが止まった。
    window.dispatchEvent(new Event(LAYOUT_SETTLED));
    expect(host.fit).not.toHaveBeenCalled();
    outer.removeAttribute(LAYOUT_MOVING_ATTR);
    window.dispatchEvent(new Event(LAYOUT_SETTLED));
    expect(host.fit).toHaveBeenCalledTimes(1);
  });
  // 画面の分割では、操作中でないペインの端末もペインの幅に合わせる（右端が欠けないように）。
  it('並べた 2 つのペインは、境目のドラッグや最大化の動きが止まると両方とも合わせ直し、ウィンドウの大きさが変わっても両方合わせる', () => {
    const observers: { cb: () => void; el: Element | null }[] = [];
    vi.stubGlobal('ResizeObserver', class { o: { cb: () => void; el: Element | null }; constructor(cb: () => void) { this.o = { cb, el: null }; observers.push(this.o); } observe(el: Element) { this.o.el = el; } disconnect() {} });
    const host = fakeHost();
    render(
      <div className="pane-node">
        <div className="pane" data-pane="p1"><TerminalHostContext.Provider value={host}><TerminalPane tabId="a" hint={null} live={null} /></TerminalHostContext.Provider></div>
        <div className="pane" data-pane="p2"><TerminalHostContext.Provider value={host}><TerminalPane tabId="b" hint={null} live={null} /></TerminalHostContext.Provider></div>
      </div>,
    );
    const fit = host.fit as ReturnType<typeof vi.fn>;
    const fitted = () => fit.mock.calls.map((c) => c[0] as string).sort();
    const node = document.querySelector<HTMLElement>('.pane-node')!;
    // 境目のドラッグ（PaneDivider は節に印を付ける）の間は合わせない。
    node.setAttribute(LAYOUT_MOVING_ATTR, '');
    for (const o of observers) o.cb();
    expect(host.fit).not.toHaveBeenCalled();
    node.removeAttribute(LAYOUT_MOVING_ATTR);
    window.dispatchEvent(new Event(LAYOUT_SETTLED));
    expect(fitted()).toEqual(['a', 'b']);
    fit.mockClear();
    // ウィンドウの大きさの変更や右パネルの開閉は、どちらの枠の大きさも変える。
    for (const o of observers) o.cb();
    expect(fitted()).toEqual(['a', 'b']);
    vi.unstubAllGlobals();
  });
  it('最初のデータが到着するまで、端末の面は data-painted="false" で透明にしておく', () => {
    const host = { ...fakeHost(), painted: () => false };
    render(<TerminalHostContext.Provider value={host}><TerminalPane tabId="t1" hint={null} live={null} /></TerminalHostContext.Provider>);
    expect(document.querySelector('.term-host')).toHaveAttribute('data-painted', 'false');
  });
  it('描けているタブには data-painted を付けない', () => {
    render(<TerminalHostContext.Provider value={fakeHost()}><TerminalPane tabId="t1" hint={null} live={null} /></TerminalHostContext.Provider>);
    expect(document.querySelector('.term-host')).not.toHaveAttribute('data-painted');
  });
  it('案内が消えたら、動かない環境ではすぐ外す', () => {
    const host = fakeHost();
    const { rerender } = render(<TerminalHostContext.Provider value={host}><TerminalPane tabId="t1" hint="待っています" live={null} /></TerminalHostContext.Provider>);
    rerender(<TerminalHostContext.Provider value={host}><TerminalPane tabId="t1" hint={null} live={null} /></TerminalHostContext.Provider>);
    expect(screen.queryByRole('status')).toBeNull();
  });
  describe('バナーの出入り（動く環境）', () => {
    let restore = () => {};
    afterEach(() => { restore(); delete (HTMLElement.prototype as unknown as { animate?: unknown }).animate; delete (HTMLElement.prototype as unknown as { getAnimations?: unknown }).getAnimations; });
    const install = () => {
      restore = fakeMotionTokens(undefined, { everywhere: true });
      let resolve!: () => void;
      const finished = new Promise<void>((r) => { resolve = r; });
      const calls: Keyframe[][] = [];
      (HTMLElement.prototype as unknown as { animate: unknown }).animate = function (f: Keyframe[]) { calls.push(f); return { finished, cancel: vi.fn() }; };
      return { resolve, calls };
    };
    const pane = (host: TerminalHost, hint: string | null, transcript: { when: string; onLatest: () => void } | null = null) => <TerminalHostContext.Provider value={host}><TerminalPane tabId="t1" agent hint={hint} live={null} transcript={transcript} /></TerminalHostContext.Provider>;
    it('案内が消えるときは、折りたたみ終わるまで描き続け、その間は寸法を合わせず、終わったら外す', async () => {
      const { resolve, calls } = install();
      const host = fakeHost();
      const { rerender } = render(pane(host, '待っています'));
      rerender(pane(host, null));
      expect(calls).toHaveLength(1);
      expect(screen.getByText('待っています')).toBeInTheDocument();
      // 出ている間は読み上げの通知にしない。
      expect(screen.queryByRole('status')).toBeNull();
      expect(document.querySelector('.term-pane')).toHaveAttribute(LAYOUT_MOVING_ATTR);
      await act(async () => { resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(screen.queryByText('待っています')).toBeNull();
      expect(document.querySelector('.term-pane')).not.toHaveAttribute(LAYOUT_MOVING_ATTR);
    });
    it('出る途中で案内が戻ったら、取り消された折りたたみの後始末では印が外れず、伸び直しが終わってから外れる', async () => {
      restore = fakeMotionTokens(undefined, { everywhere: true });
      const anims: { resolve: () => void; reject: () => void }[] = [];
      const live: { cancel: () => void }[] = [];
      (HTMLElement.prototype as unknown as { animate: unknown }).animate = function () {
        let resolve!: () => void; let reject!: () => void;
        const finished = new Promise<void>((res, rej) => { resolve = res; reject = () => rej(new Error('cancelled')); });
        const i = anims.push({ resolve, reject }) - 1;
        const a = { finished, cancel: () => anims[i]!.reject() };
        live.push(a);
        return a;
      };
      // usePresence は戻ったときに部分木の動きを取り消す。jsdom に getAnimations は無いので、作った動きを返す。
      (HTMLElement.prototype as unknown as { getAnimations: unknown }).getAnimations = () => live;
      const host = fakeHost();
      const { rerender } = render(pane(host, '待っています'));
      rerender(pane(host, null));
      rerender(pane(host, '待っています'));
      // 折りたたみが取り消され、伸び直しが始まっている。
      expect(anims).toHaveLength(2);
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(document.querySelector('.term-pane')).toHaveAttribute(LAYOUT_MOVING_ATTR);
      await act(async () => { anims[1]!.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(document.querySelector('.term-pane')).not.toHaveAttribute(LAYOUT_MOVING_ATTR);
    });
    it('transcript のバナーが消えるときは、折りたたむ間も「いつのターンか」を読み続ける', async () => {
      const { resolve } = install();
      const host = fakeHost();
      const { rerender } = render(pane(host, null, { when: '10:30', onLatest: () => {} }));
      rerender(pane(host, null, null));
      const band = document.querySelector('.term-band')!;
      expect(band).toHaveTextContent('10:30');
      expect(band).toHaveAttribute('aria-hidden', 'true');
      await act(async () => { resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(document.querySelector('.term-band')).toBeNull();
    });
    it('案内が後から出るときは伸ばして入れ、最初の描画では動かさない', () => {
      const { calls } = install();
      const host = fakeHost();
      const first = render(pane(host, '待っています'));
      expect(calls).toHaveLength(0);
      first.unmount();
      const { rerender } = render(pane(host, null));
      rerender(pane(host, '待っています'));
      expect(calls).toHaveLength(1);
      expect(document.querySelector('.term-pane')).toHaveAttribute(LAYOUT_MOVING_ATTR);
    });
  });
  it('思いがけず切れたら、中央のカードで言い、次に試すまでの秒数と再接続を出す', () => {
    const reconnect = vi.fn();
    const at = Date.now() + 4200;
    const host = { ...fakeHost(), reconnect, status: () => 'closed' as const, link: () => ({ retryAt: at, dropped: true, gaveUp: false, detached: false }) };
    const { container, rerender } = render(<TerminalHostContext.Provider value={host}><TerminalPane tabId="r1" agent hint={null} live="busy" /></TerminalHostContext.Provider>);
    expect(screen.getByText('ターミナルとの接続が切れました')).toBeInTheDocument();
    expect(screen.getByText('Claude は実行を続けています。5 秒後に再接続します。')).toBeInTheDocument();
    // パネルは暗く沈め、枠線の灯も消す。
    expect(container.querySelector('.term-pane')).toHaveAttribute('data-off', 'true');
    fireEvent.click(screen.getByRole('button', { name: '再接続' }));
    expect(reconnect).toHaveBeenCalledWith('r1');
    // つなぎ直している間は秒ではなく、そうしていると言う。
    const trying = { ...host, status: () => 'connecting' as const, link: () => ({ retryAt: null, dropped: true, gaveUp: false, detached: false }) };
    rerender(<TerminalHostContext.Provider value={trying}><TerminalPane tabId="r1" agent hint={null} live="busy" /></TerminalHostContext.Provider>);
    expect(screen.getByText('Claude は実行を続けています。再接続しています。')).toBeInTheDocument();
  });
  it('切れた印が残っていても、つながっている間はカードを出さない', () => {
    // つながった瞬間に Host が知らせる前の 1 コマでも、つながっている端末を覆わない。
    const host = { ...fakeHost(), status: () => 'connected' as const, link: () => ({ retryAt: null, dropped: true, gaveUp: false, detached: true }) };
    const { container } = render(<TerminalHostContext.Provider value={host}><TerminalPane tabId="r1" agent hint={null} live="busy" /></TerminalHostContext.Provider>);
    expect(screen.queryByRole('button', { name: /再接続|再接続/ })).toBeNull();
    expect(container.querySelector('.term-pane')).not.toHaveAttribute('data-off');
  });
  it('何度試してもつながらなかったら、動き続けているとは言わず、手動の再接続に任せる', () => {
    const reconnect = vi.fn();
    const host = { ...fakeHost(), reconnect, status: () => 'closed' as const, link: () => ({ retryAt: null, dropped: true, gaveUp: true, detached: false }) };
    render(<TerminalHostContext.Provider value={host}><TerminalPane tabId="r1" agent hint={null} live="busy" /></TerminalHostContext.Provider>);
    expect(screen.getByText('接続できませんでした。')).toBeInTheDocument();
    expect(screen.queryByText(/動き続けています/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '再接続' }));
    expect(reconnect).toHaveBeenCalledWith('r1');
  });
  it('tmux から抜けて閉じたが run が生きているときは、カードに「つなぎ直す」を出す', () => {
    const reconnect = vi.fn();
    const host = { ...fakeHost(), reconnect, status: () => 'closed' as const, link: () => ({ retryAt: null, dropped: false, gaveUp: false, detached: true }) };
    const { container } = render(<TerminalHostContext.Provider value={host}><TerminalPane tabId="r1" agent hint={null} live="busy" /></TerminalHostContext.Provider>);
    expect(screen.getByText('ターミナルから切り離されました')).toBeInTheDocument();
    expect(screen.getByText('Claude は実行を続けています。')).toBeInTheDocument();
    expect(container.querySelector('.term-pane')).toHaveAttribute('data-off', 'true');
    expect(screen.queryByText('未接続')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '再接続' }));
    expect(reconnect).toHaveBeenCalledWith('r1');
  });
  it('サーバが断ったときもカードで言い、再接続を出す。最初のつなぎ中と、自分で切った後はカードを出さない', () => {
    const host = { ...fakeHost(), status: () => 'error' as const };
    const { rerender } = render(<TerminalHostContext.Provider value={host}><TerminalPane tabId="t1" hint={null} live={null} /></TerminalHostContext.Provider>);
    expect(screen.getByText('ターミナルに接続できませんでした')).toBeInTheDocument();
    // ボタンと同じことを言い直す本文は置かない。
    expect(document.querySelector('.term-off-card p')).toBeNull();
    expect(screen.getByRole('button', { name: '再接続' })).toBeInTheDocument();
    rerender(<TerminalHostContext.Provider value={{ ...host, status: () => 'connecting' as const }}><TerminalPane tabId="t1" hint={null} live={null} /></TerminalHostContext.Provider>);
    expect(screen.queryByRole('button', { name: '再接続' })).toBeNull();
    expect(screen.getByText('接続中…')).toBeInTheDocument();
  });
  it('Host が無ければ描くだけで落ちない', () => {
    render(<TerminalPane tabId="t1" hint={null} live={null} />);
    expect(document.querySelector('.term-host')).not.toBeNull();
  });
  it('セッションの状態を枠線の印にする。状態が無ければ終了として灯さない', () => {
    const host = fakeHost();
    const pane = (live: 'busy' | 'waiting' | 'idle' | null) => <TerminalHostContext.Provider value={host}><TerminalPane tabId="t1" hint={null} live={live} /></TerminalHostContext.Provider>;
    const { rerender, container } = render(pane('busy'));
    const mark = () => container.querySelector('.term-pane')!.getAttribute('data-live');
    expect(mark()).toBe('busy');
    rerender(pane('waiting'));
    expect(mark()).toBe('waiting');
    rerender(pane('idle'));
    expect(mark()).toBe('idle');
    rerender(pane(null));
    expect(mark()).toBe('ended');
  });

  it('英語の返答を渡されたら、その返答の頭の行の右端に原文と訳を切り替えるアイコンを付ける。渡されなければ付けない', async () => {
    const reply = 'The build passed on all five jobs, and the branch is ready to merge now.';
    const decorate = vi.fn(() => ({ isDisposed: false, onRender: () => ({ dispose() {} }), dispose() {} }));
    const lines = ['⏺ The build passed on all five jobs, and the branch is', '  ready to merge now.'];
    const term = {
      cols: 60, lines: () => lines, cellsFrom: (l: number, x: number) => (lines[l] ?? '').slice(x).trimEnd(), cellsRange: (l: number, a: number, b: number) => (lines[l] ?? '').slice(a, b),
      width: (s: string) => s.length, shades: () => [], style: () => '', snapshot: () => '', paint: () => false, setCopyMap() {},
      mark: (line: number) => ({ line, isDisposed: false, dispose() {} }), decorate, onChange: () => ({ dispose() {} }),
    };
    const host = { ...fakeHost(), rewrite: () => term };
    const api = { cached: () => null, translate: async () => null };
    const pane = (replies: string[] | null) => <TranslateContext.Provider value={api}><TerminalHostContext.Provider value={host}><TerminalPane tabId="t1" hint={null} live="idle" agent replies={replies} /></TerminalHostContext.Provider></TranslateContext.Provider>;
    const { rerender } = render(pane(null));
    await act(async () => { await Promise.resolve(); });
    expect(decorate).not.toHaveBeenCalled();
    rerender(pane([reply]));
    await act(async () => { await Promise.resolve(); });
    expect(decorate).toHaveBeenCalledWith(expect.objectContaining({ line: 0 }), { x: 58, width: 2 });
  });
});

/** 実 DOM に要素を足す xterm の偽物を持つ本物の Host。data-term で何番目の端末かが分かる。 */
function domHost(): TerminalHost {
  let n = 0;
  return createTerminalHost({
    wsUrl: () => 'ws://x',
    wsFactory: () => ({ close() {} }) as unknown as WebSocket,
    createTerminal: () => {
      const node = document.createElement('div');
      node.dataset.term = String(++n);
      const t: TerminalLike = {
        cols: 80, rows: 24, element: null,
        open(el) { el.appendChild(node); t.element = node; },
        write() {}, onData: () => ({ dispose() {} }), onResize: () => ({ dispose() {} }),
        fit() {}, focus() {}, dispose() {}, setGpu() {}, paste() {}, input() {}, setFontSize() {},
      };
      return t;
    },
  });
}
