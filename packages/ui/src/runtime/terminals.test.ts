import { describe, expect, it, vi } from 'vitest';
import { ACK_CHARS, createTerminalHost, GPU_KEEP_LEFT, GPU_MAX, WRITE_IDLE_MS, WRITE_MAX_WAIT_MS, type TerminalLike } from './terminals.ts';

class FakeWs {
  static all: FakeWs[] = [];
  readyState = 0; sent: string[] = [];
  onopen: (() => void) | null = null; onmessage: ((m: { data: string }) => void) | null = null; onclose: ((e?: { code: number; reason: string }) => void) | null = null; onerror: (() => void) | null = null;
  constructor(public url: string) { FakeWs.all.push(this); }
  send(d: string) { this.sent.push(d); }
  close(code?: number, reason?: string) { this.readyState = 3; this.onclose?.(code === undefined ? undefined : { code, reason: reason ?? '' }); }
  open() { this.readyState = 1; this.onopen?.(); }
  receive(m: unknown) { this.onmessage?.({ data: JSON.stringify(m) }); }
}
type FakeTerm = TerminalLike & { fontSize: number | null; written: string[]; opened: HTMLElement | null; fitted: number; focused: number; disposed: boolean; gpu: boolean; gpuBeforeOpen: boolean; pasted: string[]; type(d: string): void; resizeTo(c: number, r: number): void; detachHost(): void };
function fakeTerm(): FakeTerm {
  const data: ((d: string) => void)[] = []; const resize: ((s: { cols: number; rows: number }) => void)[] = [];
  // 画面を離れると React が枠ごと外すので、要素の親は残ったまま文書から外れる。isConnected はそれを表す。
  const node = { parentElement: null as HTMLElement | null, hostDetached: false, get isConnected() { return node.parentElement !== null && !node.hostDetached; }, remove() { node.parentElement = null; } };
  const t: FakeTerm = {
    cols: 80, rows: 24, element: null, fontSize: null, written: [], opened: null, fitted: 0, focused: 0, disposed: false, gpu: false, gpuBeforeOpen: false, pasted: [],
    open(el) { t.opened = el; node.parentElement = el; t.element = node as unknown as HTMLElement; },
    detachHost() { node.hostDetached = true; },
    write(d, done) { t.written.push(d); done?.(); },
    onData(cb) { data.push(cb); return { dispose() {} }; },
    onResize(cb) { resize.push(cb); return { dispose() {} }; },
    fit() { t.fitted++; }, focus() { t.focused++; }, dispose() { t.disposed = true; },
    paste(d) { t.pasted.push(d); },
    // xterm の input と同じく、打ったものとして onData へ流す。
    input(d) { for (const cb of data) cb(d); },
    setFontSize(px) { t.fontSize = px; },
    setGpu(on) { if (on && !t.opened) t.gpuBeforeOpen = true; t.gpu = on; },
    type(d) { for (const cb of data) cb(d); }, resizeTo(c, r) { for (const cb of resize) cb({ cols: c, rows: r }); },
  };
  return t;
}
function make(fontSize?: { load(): unknown; save(px: number): void }, alive?: (tabId: string) => boolean, front?: { held: () => boolean; nextFrame: (cb: () => void) => void }) {
  FakeWs.all = [];
  const terms: FakeTerm[] = [];
  const host = createTerminalHost({ wsUrl: (id) => `ws://x/ws/pty?tab=${id}`, createTerminal: () => { const t = fakeTerm(); terms.push(t); return t; }, wsFactory: (u) => new FakeWs(u) as unknown as WebSocket, fontSize, alive, ...front });
  return { host, terms };
}

describe('createTerminalHost の ack', () => {
  const sent = (ws: FakeWs) => (ws as unknown as { sent: string[] }).sent.map((s) => JSON.parse(s) as { t: string; n?: number }).filter((m) => m.t === 'ack');
  it('描き終えた文字数が ACK_CHARS に達するごとに、まとめて返す', () => {
    const { host } = make();
    host.connect('t1');
    const ws = FakeWs.all[0]!;
    ws.open();
    ws.receive({ t: 'data', d: 'a'.repeat(ACK_CHARS - 1) });
    expect(sent(ws)).toEqual([]);
    vi.useFakeTimers();
    try {
      ws.receive({ t: 'data', d: 'bb' });
      ws.receive({ t: 'data', d: 'c'.repeat(ACK_CHARS) });
      vi.advanceTimersByTime(WRITE_MAX_WAIT_MS + 1);
    } finally { vi.useRealTimers(); }
    const total = sent(ws).reduce((a, m) => a + (m.n ?? 0), 0);
    expect(total).toBeGreaterThanOrEqual(ACK_CHARS);
    expect(sent(ws).every((m) => (m.n ?? 0) >= ACK_CHARS)).toBe(true);
  });
});

describe('createTerminalHost', () => {
  it('最初のデータが到着するまで painted は偽で、到着したら真になって知らせる', () => {
    const { host } = make();
    const cb = vi.fn();
    host.subscribe(cb);
    host.connect('t1');
    expect(host.painted('t1')).toBe(false);
    cb.mockClear();
    FakeWs.all[0]!.open();
    expect(host.painted('t1')).toBe(false);
    cb.mockClear();
    FakeWs.all[0]!.receive({ t: 'data', d: 'hi' });
    expect(host.painted('t1')).toBe(true);
    expect(cb).toHaveBeenCalled();
    cb.mockClear();
    FakeWs.all[0]!.receive({ t: 'data', d: 'again' });
    expect(cb).not.toHaveBeenCalled();
  });
  it('知らないタブは描けている扱いにする', () => {
    const { host } = make();
    expect(host.painted('nope')).toBe(true);
  });
  it('接続すると resize を送り、入出力を中継する', () => {
    const { host, terms } = make();
    const changes = vi.fn();
    host.subscribe(changes);
    host.connect('t1');
    expect(FakeWs.all[0]!.url).toBe('ws://x/ws/pty?tab=t1');
    expect(host.status('t1')).toBe('connecting');
    FakeWs.all[0]!.open();
    expect(host.status('t1')).toBe('connected');
    expect(JSON.parse(FakeWs.all[0]!.sent[0]!)).toEqual({ t: 'resize', cols: 80, rows: 24 });
    FakeWs.all[0]!.receive({ t: 'data', d: 'hello' });
    expect(terms[0]!.written).toEqual(['hello']);
    terms[0]!.type('ls\r');
    terms[0]!.resizeTo(100, 30);
    expect(FakeWs.all[0]!.sent.slice(1).map((s) => JSON.parse(s))).toEqual([{ t: 'data', d: 'ls\r' }, { t: 'resize', cols: 100, rows: 30 }]);
    host.connect('t1');
    expect(FakeWs.all).toHaveLength(1);
    expect(changes).toHaveBeenCalled();
  });
  it('切断は WebSocket だけ閉じ、xterm は残す。エラーは本文に書く', () => {
    const { host, terms } = make();
    host.connect('t1');
    FakeWs.all[0]!.open();
    host.disconnect('t1');
    expect(FakeWs.all[0]!.readyState).toBe(3);
    expect(host.status('t1')).toBe('closed');
    expect(terms[0]!.disposed).toBe(false);
    host.connect('t1');
    expect(FakeWs.all).toHaveLength(2);
    expect(terms).toHaveLength(1);
    FakeWs.all[1]!.receive({ t: 'error', message: 'pty spawn failed' });
    expect(terms[0]!.written.at(-1)).toContain('pty spawn failed');
    expect(host.status('t1')).toBe('error');
    expect(host.status('nope')).toBeNull();
  });
  it('同じ枠に別のタブを mount したら、前のタブの要素を外す', () => {
    // 1 つの枠に xterm の要素が積み上がると、見えている端末と入力先がずれる。
    const { host, terms } = make();
    const el = { appendChild: vi.fn() } as unknown as HTMLElement;
    host.mount('t1', el);
    host.mount('t2', el);
    expect(terms[0]!.element?.parentElement).toBeNull();
    expect(terms[1]!.opened).toBe(el);
    host.mount('t1', el);
    expect(terms[1]!.element?.parentElement).toBeNull();
    expect((el as unknown as { appendChild: ReturnType<typeof vi.fn> }).appendChild).toHaveBeenCalledWith(terms[0]!.element);
  });
  it('WebGL の描画は、見えているタブと、直近に離れた GPU_KEEP_LEFT 枚だけが持つ', () => {
    // WebGL の描画文脈はブラウザ全体で 16 個まで。隠れたタブが持ち続けると、古い順に失われる。
    // 直近に離れたタブは、戻ったときに作り直して空の描画面を見せないように保つ。
    const { host, terms } = make();
    const el = { appendChild: vi.fn() } as unknown as HTMLElement;
    host.mount('t1', el);
    expect(terms[0]!.gpu).toBe(true);
    host.mount('t2', el);
    expect(terms[0]!.gpu).toBe(true);
    expect(terms[1]!.gpu).toBe(true);
    host.mount('t1', el);
    expect(terms[0]!.gpu).toBe(true);
    expect(terms[1]!.gpu).toBe(true);
    // WebGL は open で描画先の要素ができてからでないと付けられない。
    expect(terms.some((t) => t.gpuBeforeOpen)).toBe(false);
  });
  it('並べたペインの端末は、別の枠に mount しても WebGL を保つ。画面から外れた端末だけ外す', () => {
    // 見えている端末を DOM の描画へ落とすと、ペインごとに描画が揃わない。
    const { host, terms } = make();
    const a = { appendChild: vi.fn() } as unknown as HTMLElement;
    const b = { appendChild: vi.fn() } as unknown as HTMLElement;
    host.mount('t1', a);
    host.mount('t2', b);
    expect(terms[0]!.gpu).toBe(true);
    expect(terms[1]!.gpu).toBe(true);
    host.mount('t1', a);
    expect(terms[1]!.gpu).toBe(true);
    // 画面を離れて枠ごと外れた端末は、直近の GPU_KEEP_LEFT 枚だけ WebGL を保ち、それより古いものを外す。
    terms[1]!.detachHost();
    host.mount('t3', { appendChild: vi.fn() } as unknown as HTMLElement);
    expect(terms[1]!.gpu).toBe(true);
    expect(terms[0]!.gpu).toBe(true);
    expect(terms[2]!.gpu).toBe(true);
    const lefts = [terms[1]!];
    for (let i = 0; i < GPU_KEEP_LEFT; i++) {
      host.mount(`x${i}`, { appendChild: vi.fn() } as unknown as HTMLElement);
      const t = terms.at(-1)!; t.detachHost(); lefts.push(t);
    }
    host.mount('last', { appendChild: vi.fn() } as unknown as HTMLElement);
    expect(terms[1]!.gpu).toBe(false);
    expect(terms.at(-2)!.gpu).toBe(true);
  });
  it('会話を切り替えて戻っても、離れた端末の WebGL を作り直さない（戻ったときに 1〜2 コマ空になる）', () => {
    const { host, terms } = make();
    const calls: boolean[] = [];
    const el = { appendChild: vi.fn() } as unknown as HTMLElement;
    host.mount('t1', el);
    const t1 = terms[0]!;
    const set = t1.setGpu.bind(t1);
    t1.setGpu = (on) => { calls.push(on); set(on); };
    t1.detachHost();
    host.mount('t2', { appendChild: vi.fn() } as unknown as HTMLElement);
    terms[1]!.detachHost();
    host.mount('t1', el);
    expect(calls).not.toContain(false);
    expect(t1.gpu).toBe(true);
  });
  it('見えている端末が多すぎるときは、新しく mount した順に GPU_MAX 枚までが WebGL を持つ', () => {
    const { host, terms } = make();
    for (let i = 0; i < GPU_MAX + 3; i++) host.mount(`t${i}`, { appendChild: vi.fn() } as unknown as HTMLElement);
    expect(terms.filter((t) => t.gpu)).toHaveLength(GPU_MAX + 3);
    for (let i = GPU_MAX + 3; i < GPU_MAX + GPU_KEEP_LEFT + 6; i++) host.mount(`t${i}`, { appendChild: vi.fn() } as unknown as HTMLElement);
    // 見えているものが GPU_MAX を超えると、古い順に外れる。
    expect(terms.filter((t) => t.gpu).length).toBeLessThan(16);
    expect(terms.at(-1)!.gpu).toBe(true);
    expect(terms[0]!.gpu).toBe(false);
    expect(GPU_MAX + GPU_KEEP_LEFT).toBeLessThan(16);
  });
  it('文字の拡大縮小は、並べたペインの見えている端末を全部合わせ直す', () => {
    const { host, terms } = make();
    host.mount('t1', { appendChild: vi.fn() } as unknown as HTMLElement);
    host.mount('t2', { appendChild: vi.fn() } as unknown as HTMLElement);
    const before = terms.map((t) => t.fitted);
    host.zoom('in');
    expect(terms.map((t) => t.fitted - before[terms.indexOf(t)]!)).toEqual([1, 1]);
    host.fit('t1');
    expect(terms[0]!.fitted - before[0]!).toBe(2);
  });
  it('paste は開いた端末にだけ貼り付けとして渡す', () => {
    // xterm の paste は括弧付き貼り付けで送るので、Claude Code は落とされたパスを画像として受け取れる。
    const { host, terms } = make();
    host.paste('t1', '/a.png ');
    host.mount('t1', { appendChild: vi.fn() } as unknown as HTMLElement);
    host.paste('t1', '/a.png ');
    host.paste('nope', '/b.png ');
    expect(terms[0]!.pasted).toEqual(['/a.png ']);
  });
  it('input は開いてつながっている端末にだけ打鍵として渡してサーバへ送り、送れたかを返す', () => {
    // 会話の画面の Ctrl+B（Root.tsx）は、この口でターミナルへ ^B を送る。送れなければ開閉に戻す。
    const { host } = make();
    const sentData = () => FakeWs.all[0]!.sent.map((m) => JSON.parse(m) as { t: string }).filter((m) => m.t === 'data');
    host.connect('t1');
    FakeWs.all[0]!.open();
    expect(host.input('t1', '\x02')).toBe(false);
    host.mount('t1', { appendChild: vi.fn() } as unknown as HTMLElement);
    expect(host.input('t1', '\x02')).toBe(true);
    expect(host.input('nope', '\x02')).toBe(false);
    expect(sentData()).toEqual([{ t: 'data', d: '\x02' }]);
    // 切れている間は渡さない。
    FakeWs.all[0]!.close(1006);
    expect(host.input('t1', '\x02')).toBe(false);
    expect(sentData()).toEqual([{ t: 'data', d: '\x02' }]);
  });
  it('input はつなぐ途中の端末には渡さない', () => {
    const { host, terms } = make();
    host.connect('t1');
    host.mount('t1', { appendChild: vi.fn() } as unknown as HTMLElement);
    const typed = vi.fn();
    terms[0]!.onData(typed);
    expect(host.input('t1', '\x02')).toBe(false);
    expect(typed).not.toHaveBeenCalled();
  });
  it('open の前に来た focus は mount のあとに当てる', () => {
    const { host, terms } = make();
    host.connect('t1');
    host.focus('t1');
    expect(terms[0]!.focused).toBe(0);
    host.mount('t1', { appendChild: vi.fn() } as unknown as HTMLElement);
    expect(terms[0]!.focused).toBe(1);
    // 当て終わった保留は消えるので、別の枠に移しただけでは当たらない。
    host.mount('t1', { appendChild: vi.fn() } as unknown as HTMLElement);
    expect(terms[0]!.focused).toBe(1);
  });
  it('一度開いたあと枠ごと外れた端末への focus は、次の mount で当てる', () => {
    // セッション画面を離れて戻ると、focus の効果は新しい枠が付く前に走る。外れた入力欄に当てても効かない。
    const { host, terms } = make();
    host.connect('t1');
    host.mount('t1', { appendChild: vi.fn() } as unknown as HTMLElement);
    terms[0]!.detachHost();
    host.focus('t1');
    expect(terms[0]!.focused).toBe(0);
    const next = { appendChild: vi.fn((c: { parentElement: unknown; hostDetached: boolean }) => { c.parentElement = next; c.hostDetached = false; }) } as unknown as HTMLElement;
    host.mount('t1', next);
    expect(terms[0]!.focused).toBe(1);
  });
  describe('ダイアログやメニューが前にある間はフォーカスを奪わない', () => {
    const setup = () => {
      let held = true;
      const frames: (() => void)[] = [];
      const m = make(undefined, undefined, { held: () => held, nextFrame: (cb) => { frames.push(cb); } });
      const tick = () => { const f = frames.splice(0); for (const cb of f) cb(); return f.length; };
      return { ...m, release: () => { held = false; }, tick };
    };
    it('mount のときに前にあれば、保留の focus を捨てる', () => {
      const { host, terms, release } = setup();
      host.connect('t1');
      host.focus('t1');
      host.mount('t1', { appendChild: vi.fn() } as unknown as HTMLElement);
      expect(terms[0]!.focused).toBe(0);
      // 閉じた後に枠を移しても、捨てた focus は当て直さない。
      release();
      host.mount('t1', { appendChild: vi.fn() } as unknown as HTMLElement);
      expect(terms[0]!.focused).toBe(0);
    });
    it('開いている端末への focus は、閉じる途中（次の描画で消える）なら閉じたあとに当てる', () => {
      // パレットから開くと、Mediator はパレットを閉じた状態で focus を出すが、DOM からはまだ消えていない。
      const { host, terms, release, tick } = setup();
      host.mount('t1', { appendChild: vi.fn() } as unknown as HTMLElement);
      host.focus('t1');
      expect(terms[0]!.focused).toBe(0);
      tick();
      expect(terms[0]!.focused).toBe(0);
      release();
      tick();
      expect(terms[0]!.focused).toBe(1);
      expect(tick()).toBe(0);
    });
    it('ずっと前にあるなら、何枚か待ってあきらめる', () => {
      const { host, terms, tick } = setup();
      host.mount('t1', { appendChild: vi.fn() } as unknown as HTMLElement);
      host.focus('t1');
      let n = 0;
      while (tick() > 0) n++;
      expect(n).toBeGreaterThan(0);
      expect(n).toBeLessThanOrEqual(10);
      expect(terms[0]!.focused).toBe(0);
    });
  });
  it('壊れた本文では落ちず、dispose は購読も捨てる', () => {
    const { host, terms } = make();
    const changes = vi.fn();
    host.subscribe(changes);
    host.connect('t1');
    expect(() => FakeWs.all[0]!.onmessage!({ data: 'null' })).not.toThrow();
    expect(() => FakeWs.all[0]!.onmessage!({ data: '"x"' })).not.toThrow();
    expect(terms[0]!.written).toEqual([]);
    host.dispose();
    changes.mockClear();
    host.connect('t1');
    expect(changes).not.toHaveBeenCalled();
  });
  it('mount は初回に open し、2 回目は要素を移す', () => {
    const { host, terms } = make();
    const a = { appendChild: vi.fn() } as unknown as HTMLElement;
    const b = { appendChild: vi.fn() } as unknown as HTMLElement;
    host.mount('t1', a);
    expect(terms[0]!.opened).toBe(a);
    expect(terms[0]!.fitted).toBe(1);
    host.mount('t1', b);
    expect((b as unknown as { appendChild: ReturnType<typeof vi.fn> }).appendChild).toHaveBeenCalledWith(terms[0]!.element);
    host.focus('t1');
    expect(terms[0]!.focused).toBe(1);
    host.dispose();
    expect(terms[0]!.disposed).toBe(true);
  });
});

describe('文字の大きさ', () => {
  const mem = (initial?: unknown) => { const m = { value: initial, saved: [] as number[], load: () => m.value, save: (px: number) => { m.saved.push(px); m.value = px; } }; return m; };
  const el = () => ({}) as HTMLElement;

  it('既定は 13 で、作る端末にはいまの大きさを渡す', () => {
    const { host, terms } = make(mem());
    host.connect('t1');
    expect(terms[0]!.fontSize).toBe(13);
    expect(host.fontSize()).toBe(13);
  });

  it('覚えておいた大きさで始める', () => {
    const { host, terms } = make(mem(16));
    host.connect('t1');
    expect(host.fontSize()).toBe(16);
    expect(terms[0]!.fontSize).toBe(16);
  });

  it('覚えていた値が壊れていたら既定に戻し、範囲の外なら端に寄せる', () => {
    expect(make(mem('big')).host.fontSize()).toBe(13);
    expect(make(mem(Number.NaN)).host.fontSize()).toBe(13);
    expect(make(mem(3)).host.fontSize()).toBe(8);
    expect(make(mem(99)).host.fontSize()).toBe(32);
    expect(make({ load: () => { throw new Error('storage blocked'); }, save: () => {} }).host.fontSize()).toBe(13);
  });

  it('大きさを変えると全部の端末に効かせ、開いている端末は合わせ直し、覚えておく', () => {
    const store = mem();
    const { host, terms } = make(store);
    host.connect('t1'); host.mount('t1', el());
    host.connect('t2');
    const fitted = terms[0]!.fitted;
    host.zoom('in');
    expect(terms.map((t) => t.fontSize)).toEqual([14, 14]);
    // 開いていない端末は寸法が取れないので、合わせ直すのは mount のときに任せる。
    expect(terms[0]!.fitted).toBe(fitted + 1);
    expect(terms[1]!.fitted).toBe(0);
    expect(store.saved).toEqual([14]);
    host.zoom('out'); host.zoom('out');
    expect(host.fontSize()).toBe(12);
    host.zoom('reset');
    expect(terms.map((t) => t.fontSize)).toEqual([13, 13]);
    expect(store.saved).toEqual([14, 13, 12, 13]);
  });

  it('端では止まり、変わらなければ書き込まない', () => {
    const store = mem(32);
    const { host } = make(store);
    host.zoom('in');
    expect(host.fontSize()).toBe(32);
    expect(store.saved).toEqual([]);
  });

  it('覚える先が無くても、書き込みに失敗しても大きさは変わる', () => {
    const { host } = make();
    host.zoom('in');
    expect(host.fontSize()).toBe(14);
    const failing = make({ load: () => undefined, save: () => { throw new Error('quota'); } }).host;
    failing.zoom('in');
    expect(failing.fontSize()).toBe(14);
  });
});

describe('タブごとのつなぎ直し（F1）', () => {
  // 画面の外から閉じられたとき（サーバの再起動、スリープからの復帰）は、タブごとに間隔を延ばしながらつなぎ直す。
  it('思いがけず切れたら、1 秒、2 秒、4 秒と間を延ばしてつなぎ直し、つながったら間を戻す', () => {
    vi.useFakeTimers();
    try {
      const { host } = make();
      host.connect('t1');
      FakeWs.all[0]!.open();
      expect(host.link('t1')).toEqual({ retryAt: null, dropped: false, gaveUp: false, detached: false });
      FakeWs.all[0]!.close();
      expect(host.status('t1')).toBe('closed');
      expect(host.link('t1')).toEqual({ retryAt: Date.now() + 1000, dropped: true, gaveUp: false, detached: false });
      vi.advanceTimersByTime(999);
      expect(FakeWs.all).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(FakeWs.all).toHaveLength(2);
      expect(host.status('t1')).toBe('connecting');
      expect(host.link('t1')).toEqual({ retryAt: null, dropped: true, gaveUp: false, detached: false });
      // 繋がらないまま閉じたら、次は倍の間を空ける。
      FakeWs.all[1]!.close();
      expect(host.link('t1').retryAt).toBe(Date.now() + 2000);
      vi.advanceTimersByTime(2000);
      FakeWs.all[2]!.close();
      expect(host.link('t1').retryAt).toBe(Date.now() + 4000);
      vi.advanceTimersByTime(4000);
      FakeWs.all[3]!.open();
      expect(host.link('t1')).toEqual({ retryAt: null, dropped: false, gaveUp: false, detached: false });
      FakeWs.all[3]!.close();
      expect(host.link('t1').retryAt).toBe(Date.now() + 1000);
    } finally { vi.useRealTimers(); }
  });
  // upgrade を HTTP で断られた（404 や 401）タブは、ブラウザでは 1006 で閉じるだけで、待ってもつながらない。
  it('5 回続けてつながらなければ自動ではやめ、手動に任せる。再接続と connect でまた試す', () => {
    vi.useFakeTimers();
    try {
      const { host } = make();
      host.connect('t1');
      FakeWs.all[0]!.open();
      FakeWs.all[0]!.close();
      const waits: number[] = [];
      for (let i = 0; i < 5; i++) { waits.push(host.link('t1').retryAt! - Date.now()); vi.advanceTimersByTime(waits.at(-1)!); FakeWs.all.at(-1)!.close(); }
      expect(waits).toEqual([1000, 2000, 4000, 8000, 16_000]);
      expect(FakeWs.all).toHaveLength(6);
      expect(host.link('t1')).toEqual({ retryAt: null, dropped: true, gaveUp: true, detached: false });
      vi.advanceTimersByTime(600_000);
      expect(FakeWs.all).toHaveLength(6);
      // 画面に戻ったとき（bootstrap の後）の connect は 1 回だけ試す。だめならまた手動に任せる。
      host.connect('t1');
      expect(FakeWs.all).toHaveLength(7);
      expect(host.link('t1').gaveUp).toBe(false);
      FakeWs.all[6]!.close();
      expect(host.link('t1')).toEqual({ retryAt: null, dropped: true, gaveUp: true, detached: false });
      // 再接続は待たずに試し、間を最初に戻す。だめならまた待つ。
      host.reconnect('t1');
      expect(FakeWs.all).toHaveLength(8);
      expect(host.link('t1').gaveUp).toBe(false);
      FakeWs.all[7]!.close();
      expect(host.link('t1')).toEqual({ retryAt: Date.now() + 1000, dropped: true, gaveUp: false, detached: false });
    } finally { vi.useRealTimers(); }
  });
  it('つなぎ直す前に、そのタブがまだ生きているかを確かめ、無ければつなぎ直さない', () => {
    vi.useFakeTimers();
    try {
      let alive = true;
      const { host } = make(undefined, () => alive);
      host.connect('t1');
      FakeWs.all[0]!.open();
      FakeWs.all[0]!.close();
      alive = false;
      vi.advanceTimersByTime(1000);
      expect(FakeWs.all).toHaveLength(1);
      // 終わったタブなので、切れたとは言わない。
      expect(host.link('t1')).toEqual({ retryAt: null, dropped: false, gaveUp: false, detached: false });
      expect(host.status('t1')).toBe('closed');
    } finally { vi.useRealTimers(); }
  });
  it('自分で切ったとき（画面を離れた、run が終わった）はつなぎ直さない', () => {
    vi.useFakeTimers();
    try {
      const { host } = make();
      host.connect('t1');
      FakeWs.all[0]!.open();
      FakeWs.all[0]!.close();
      host.disconnect('t1');
      expect(host.link('t1')).toEqual({ retryAt: null, dropped: false, gaveUp: false, detached: false });
      vi.advanceTimersByTime(60_000);
      expect(FakeWs.all).toHaveLength(1);
      expect(host.status('t1')).toBe('closed');
    } finally { vi.useRealTimers(); }
  });
  // tmux の中の端末が終わると、サーバは 1000 と 'exited' で閉じる（pty/relay.ts）。
  // 切れたのではなく終わったので、つなぎ直さない。
  it('中の端末が終わって閉じたときはつなぎ直さず、切れたとも言わない', () => {
    vi.useFakeTimers();
    try {
      const { host } = make(undefined, () => false);
      host.connect('t1');
      FakeWs.all[0]!.open();
      FakeWs.all[0]!.close(1000, 'exited');
      expect(host.status('t1')).toBe('closed');
      expect(host.link('t1')).toEqual({ retryAt: null, dropped: false, gaveUp: false, detached: false });
      vi.advanceTimersByTime(60_000);
      expect(FakeWs.all).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });
  // xterm の中で tmux から抜ける（C-b d）と、端末は動いたまま、サーバは同じく 1000 と 'exited' で閉じる。
  it('exited で閉じても run とタブが生きていれば、自動ではつながずに手動のつなぎ直しを待つ', () => {
    vi.useFakeTimers();
    try {
      const { host } = make(undefined, () => true);
      host.connect('t1');
      FakeWs.all[0]!.open();
      FakeWs.all[0]!.close(1000, 'exited');
      expect(host.status('t1')).toBe('closed');
      expect(host.link('t1')).toEqual({ retryAt: null, dropped: false, gaveUp: false, detached: true });
      vi.advanceTimersByTime(60_000);
      expect(FakeWs.all).toHaveLength(1);
      host.reconnect('t1');
      expect(FakeWs.all).toHaveLength(2);
      expect(host.link('t1').detached).toBe(false);
      // 自分で切ったら（run が終わった）、もう言わない。
      FakeWs.all[1]!.open();
      FakeWs.all[1]!.close(1000, 'exited');
      expect(host.link('t1').detached).toBe(true);
      host.disconnect('t1');
      expect(host.link('t1').detached).toBe(false);
    } finally { vi.useRealTimers(); }
  });
  it('サーバが断ったとき（エラーの知らせ）は待ってもつながらないので、自動ではつなぎ直さない', () => {
    vi.useFakeTimers();
    try {
      const { host } = make();
      host.connect('t1');
      FakeWs.all[0]!.receive({ t: 'error', message: 'gone' });
      FakeWs.all[0]!.close();
      expect(host.status('t1')).toBe('error');
      expect(host.link('t1').retryAt).toBeNull();
      vi.advanceTimersByTime(60_000);
      expect(FakeWs.all).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });
  it('「再接続」は待たずにすぐつなぎ、間を最初に戻す。エラーの後でもつなぐ', () => {
    vi.useFakeTimers();
    try {
      const { host } = make();
      const changes = vi.fn();
      host.subscribe(changes);
      host.connect('t1');
      FakeWs.all[0]!.close();
      vi.advanceTimersByTime(1000);
      FakeWs.all[1]!.close();
      expect(host.link('t1').retryAt).toBe(Date.now() + 2000);
      changes.mockClear();
      host.reconnect('t1');
      expect(FakeWs.all).toHaveLength(3);
      expect(host.link('t1').retryAt).toBeNull();
      expect(changes).toHaveBeenCalled();
      // 待っていた分の自動の試しは消える。
      vi.advanceTimersByTime(2000);
      expect(FakeWs.all).toHaveLength(3);
      FakeWs.all[2]!.close();
      expect(host.link('t1').retryAt).toBe(Date.now() + 1000);
      host.reconnect('t1');
      FakeWs.all[3]!.receive({ t: 'error', message: 'x' });
      FakeWs.all[3]!.close();
      expect(host.status('t1')).toBe('error');
      host.reconnect('t1');
      expect(FakeWs.all).toHaveLength(5);
      expect(host.status('t1')).toBe('connecting');
    } finally { vi.useRealTimers(); }
  });
  it('待っている間に外から connect が来たら、待たずにつなぐ', () => {
    vi.useFakeTimers();
    try {
      const { host } = make();
      host.connect('t1');
      FakeWs.all[0]!.close();
      host.connect('t1');
      expect(FakeWs.all).toHaveLength(2);
      expect(host.link('t1').retryAt).toBeNull();
      vi.advanceTimersByTime(1000);
      expect(FakeWs.all).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });
  it('知らないタブと、片付けた後', () => {
    vi.useFakeTimers();
    try {
      const { host } = make();
      expect(host.link('nope')).toEqual({ retryAt: null, dropped: false, gaveUp: false, detached: false });
      host.connect('t1');
      FakeWs.all[0]!.close();
      host.dispose();
      vi.advanceTimersByTime(60_000);
      expect(FakeWs.all).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });
});

describe('到着した出力のまとめ書き', () => {
  function makeFrames() {
    FakeWs.all = [];
    const terms: FakeTerm[] = [];
    const frames: (() => void)[] = [];
    const host = createTerminalHost({ wsUrl: (id) => `ws://x/ws/pty?tab=${id}`, createTerminal: () => { const t = fakeTerm(); terms.push(t); return t; }, wsFactory: (u) => new FakeWs(u) as unknown as WebSocket, frame: (cb) => { frames.push(cb); return () => { const i = frames.indexOf(cb); if (i >= 0) frames.splice(i, 1); }; } });
    host.connect('t1');
    const ws = FakeWs.all[0]!; ws.open();
    ws.receive({ t: 'data', d: 'first' });
    return { host, term: terms[0]!, ws, frames };
  }
  it('最初の 1 通はその場で書き、続く分は 1 フレームに 1 回で書く', () => {
    const { term, ws, frames } = makeFrames();
    expect(term.written).toEqual(['first']);
    ws.receive({ t: 'data', d: 'a' }); ws.receive({ t: 'data', d: 'b' }); ws.receive({ t: 'data', d: 'c' });
    expect(term.written).toEqual(['first']);
    frames.shift()!();
    expect(term.written).toEqual(['first', 'abc']);
  });
  it('しばらく静かだったあとの先頭は、その場で書く（打鍵の返りを遅らせない）', () => {
    vi.useFakeTimers();
    try {
      const { term, ws, frames } = makeFrames();
      vi.advanceTimersByTime(WRITE_IDLE_MS);
      ws.receive({ t: 'data', d: 'x' });
      expect(term.written).toEqual(['first', 'x']);
      ws.receive({ t: 'data', d: 'y' });
      expect(term.written).toEqual(['first', 'x']);
      frames.shift()!();
      expect(term.written).toEqual(['first', 'x', 'y']);
    } finally { vi.useRealTimers(); }
  });
  it('描画が止まっていても、上限の時間で書く', () => {
    vi.useFakeTimers();
    try {
      const { term, ws } = makeFrames();
      ws.receive({ t: 'data', d: 'a' }); ws.receive({ t: 'data', d: 'b' });
      vi.advanceTimersByTime(WRITE_MAX_WAIT_MS - 1);
      expect(term.written).toEqual(['first']);
      vi.advanceTimersByTime(1);
      expect(term.written).toEqual(['first', 'ab']);
    } finally { vi.useRealTimers(); }
  });
  it('フレームで書いたあとは、上限の時間で二重に書かない', () => {
    vi.useFakeTimers();
    try {
      const { term, ws, frames } = makeFrames();
      ws.receive({ t: 'data', d: 'a' });
      frames.shift()!();
      vi.advanceTimersByTime(WRITE_MAX_WAIT_MS * 2);
      expect(term.written).toEqual(['first', 'a']);
    } finally { vi.useRealTimers(); }
  });
  it('error の文の前に、貯めを書く。順番は崩れない', () => {
    const { term, ws } = makeFrames();
    ws.receive({ t: 'data', d: 'a' });
    ws.receive({ t: 'error', message: 'gone' });
    expect(term.written).toEqual(['first', 'a', '\r\n[agent-hangar] gone\r\n']);
  });
  it('接続が閉じたとき、disconnect のときは貯めを書き、dispose では捨てる', () => {
    const a = makeFrames();
    a.ws.receive({ t: 'data', d: 'a' });
    a.ws.close(1006, '');
    expect(a.term.written).toEqual(['first', 'a']);
    const b = makeFrames();
    b.ws.receive({ t: 'data', d: 'b' });
    b.host.disconnect('t1');
    expect(b.term.written).toEqual(['first', 'b']);
    const c = makeFrames();
    c.ws.receive({ t: 'data', d: 'c' });
    c.host.dispose();
    expect(c.term.written).toEqual(['first']);
    expect(c.frames).toHaveLength(0);
  });
});
