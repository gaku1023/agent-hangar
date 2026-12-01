import type { ILink, ILinkProvider } from '@xterm/xterm';
import { describe, expect, it, vi } from 'vitest';
import { activateLink, createLinkGate, createPathCache, createPathLinkProvider, pathSegments, isLinkClick, linkOpener, openableUrl, pathClickMode, readTermLine, type BufferLike, type BufferLineLike } from './terminalLinks.ts';

/** 偽の端末のバッファ。全角の文字は 2 マス（後ろは幅 0 の空のセル）。wrapped の行は前の行の折り返し。 */
function fakeBuffer(rows: { s: string; wrapped?: boolean }[], cols?: number): BufferLike {
  const lines: BufferLineLike[] = rows.map(({ s, wrapped }) => {
    const cells: { c: string; w: number }[] = [];
    for (const ch of s) { const wide = /[　-鿿＀-￯]/.test(ch); cells.push({ c: ch, w: wide ? 2 : 1 }); if (wide) cells.push({ c: '', w: 0 }); }
    while (cols !== undefined && cells.length < cols) cells.push({ c: '', w: 1 });
    return { isWrapped: !!wrapped, length: cells.length, getCell: (x) => (cells[x] ? { getChars: () => cells[x]!.c, getWidth: () => cells[x]!.w } : undefined) };
  });
  return { getLine: (y) => lines[y] };
}

describe('端末の中のローカルのパス', () => {
  it('全角の文字の後ろのパスを、正しいマスの範囲で読む', () => {
    const line = readTermLine(fakeBuffer([{ s: '置き場所：/Users/a/x' }]), 1);
    expect(line.text).toBe('置き場所：/Users/a/x');
    expect(line.at[5]).toEqual({ x: 11, y: 1, w: 1 });
  });

  it('折り返した行をつなぎ、在ると分かったパスだけを、押した行に掛かる範囲でリンクにする', async () => {
    const buf = fakeBuffer([{ s: '⏺ 素材は /Users/a/本番' }, { s: '_v1/ にあります /no/such', wrapped: true }]);
    const resolve = vi.fn(async (paths: string[]) => paths.filter((p) => p.startsWith('/Users')).map((p) => ({ path: p, length: p.length, kind: 'dir' as const })));
    const onActivate = vi.fn();
    const p = createPathLinkProvider({ buffer: () => buf, cache: createPathCache(resolve), onActivate });
    const links = await new Promise<ILink[] | undefined>((r) => p.provideLinks(2, r));
    expect(resolve).toHaveBeenCalledWith(['/Users/a/本番_v1/', '/no/such']);
    expect(links).toHaveLength(1);
    expect(links![0]!.text).toBe('/Users/a/本番_v1/');
    expect(links![0]!.range).toEqual({ start: { x: 10, y: 1 }, end: { x: 4, y: 2 } });
    links![0]!.activate(click({ metaKey: true }), '');
    expect(onActivate).toHaveBeenCalledWith(expect.anything(), { path: '/Users/a/本番_v1/', length: 15, kind: 'dir' }, '/Users/a/本番_v1/');
    // 2 回目は控えから答え、聞き直さない。
    await new Promise((r) => p.provideLinks(1, r));
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('置いているパスのリンクを控え、離れたら外す（右クリックのメニューが読む）', async () => {
    const resolve = vi.fn(async (paths: string[]) => paths.map((p) => ({ path: p, length: p.length, kind: 'file' as const })));
    const hovered: { current: { dto: unknown; target: string } | null } = { current: null };
    const p = createPathLinkProvider({ buffer: () => fakeBuffer([{ s: 'out /d/a.pdf' }]), cache: createPathCache(resolve), onActivate: () => {}, hovered: hovered as never });
    const links = await new Promise<ILink[] | undefined>((r) => p.provideLinks(1, r));
    links![0]!.hover?.(click({}), '');
    expect(hovered.current?.target).toBe('/d/a.pdf');
    expect(hovered.current).toMatchObject({ range: { start: { x: 5, y: 1 }, end: { x: 12, y: 1 } } });
    links![0]!.leave?.(click({}), '');
    expect(hovered.current).toBeNull();
  });

  it('パスの区間は行ごとに分かれ、全角は 2 マスに数える（0 始まり）', () => {
    const line = readTermLine(fakeBuffer([{ s: '⏺ 素材は /Users/a/本番' }, { s: '_v1/ にあります', wrapped: true }]), 1);
    const start = line.text.indexOf('/Users');
    expect(pathSegments(line, start, '/Users/a/本番_v1/'.length)).toEqual([{ y: 0, x: 9, width: 13 }, { y: 1, x: 0, width: 4 }]);
  });

  it('控えは、聞いている途中のパスを重ねて聞かない', async () => {
    let done!: (v: never[]) => void;
    const resolve = vi.fn(() => new Promise<never[]>((r) => { done = r; }));
    const c = createPathCache(resolve);
    const a = c.fetch(['/a/b']);
    const b = c.fetch(['/a/b']);
    expect(resolve).toHaveBeenCalledTimes(1);
    done([]);
    await Promise.all([a, b]);
    expect(c.get('/a/b')).toBeNull();
  });

  it('候補の無い行は聞かない', async () => {
    const resolve = vi.fn(async () => []);
    const p = createPathLinkProvider({ buffer: () => fakeBuffer([{ s: 'hello and/or 1/2' }]), cache: createPathCache(resolve), onActivate: () => {} });
    expect(await new Promise((r) => p.provideLinks(1, r))).toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
  });

  describe('Claude Code が自分で改行したパス（isWrapped でない）', () => {
    // Claude Code は長い行を自分で改行し、次の行を字下げして続ける。パスは 1 行目の 27 マス目で終わり、端末の幅は 28 マス。
    const rows = [{ s: '  - p：/Users/a/本番/Note.h' }, { s: '  tml を見る' }];
    const exists = (have: string[]) => vi.fn(async (paths: string[]) => paths.flatMap((p) => {
      const hit = have.filter((h) => p.startsWith(h)).sort((a, b) => b.length - a.length)[0];
      return hit ? [{ path: p, length: hit.length, kind: hit.endsWith('/') ? 'dir' as const : 'file' as const }] : [];
    }));
    const linksAt = async (have: string[], row: number) => {
      const resolve = exists(have);
      const p = createPathLinkProvider({ buffer: () => fakeBuffer(rows, 28), cache: createPathCache(resolve), onActivate: () => {} });
      return { links: await new Promise<ILink[] | undefined>((r) => p.provideLinks(row, r)), resolve };
    };

    it('右端まで続いたパスに、字下げした次の行の続きをつなぎ、どちらの行からもファイルのリンクにする', async () => {
      const have = ['/Users/a/本番/', '/Users/a/本番/Note.html'];
      for (const row of [1, 2]) {
        const { links, resolve } = await linksAt(have, row);
        expect(resolve).toHaveBeenCalledWith(['/Users/a/本番/Note.html']);
        expect(links?.map((l) => [l.text, l.range])).toEqual([['/Users/a/本番/Note.html', { start: { x: 8, y: 1 }, end: { x: 5, y: 2 } }]]);
      }
    });

    it('つないでも在るのが改行の手前のフォルダまでなら、フォルダのリンクにしない', async () => {
      const { links } = await linksAt(['/Users/a/本番/'], 1);
      expect(links).toBeUndefined();
    });

    it('改行の手前でちょうど在るパスが終わるなら、そこまでをリンクにする', async () => {
      const buf = fakeBuffer([{ s: '  - p：/Users/a/本番/' }, { s: '  に置いた' }], 22);
      const p = createPathLinkProvider({ buffer: () => buf, cache: createPathCache(exists(['/Users/a/本番/'])), onActivate: () => {} });
      const links = await new Promise<ILink[] | undefined>((r) => p.provideLinks(1, r));
      expect(links?.map((l) => l.text)).toEqual(['/Users/a/本番/']);
    });

    it('右端に届いていない行や、字下げの無い次の行はつながない', () => {
      expect(readTermLine(fakeBuffer([{ s: '  /Users/a/x' }, { s: '  y' }], 30), 1).text.trimEnd()).toBe('  /Users/a/x');
      expect(readTermLine(fakeBuffer([{ s: '  /Users/a/x' }, { s: 'y' }], 12), 1).text.trimEnd()).toBe('  /Users/a/x');
      // 右端の語がパスでなければつながない（つなぐと、次の行の頭のパスが語に付いて候補から外れる）。
      expect(readTermLine(fakeBuffer([{ s: '  see the file' }, { s: '  /Users/a/x' }], 14), 2).text.trimEnd()).toBe('  /Users/a/x');
    });
  });

  it('押し方：修飾キーなしは何もしない、⌥ は表示、実行ファイルは確かめる', () => {
    expect(pathClickMode(click(), 'dir', true)).toBeNull();
    expect(pathClickMode(click({ metaKey: true }), 'dir', true)).toBe('open');
    expect(pathClickMode(click({ metaKey: true, altKey: true }), 'exec', true)).toBe('reveal');
    expect(pathClickMode(click({ metaKey: true }), 'exec', true)).toBe('ask');
    expect(pathClickMode(click({ ctrlKey: true }), 'file', false)).toBe('open');
  });
});

const click = (over: Partial<MouseEvent> = {}) => ({ metaKey: false, ctrlKey: false, ...over }) as MouseEvent;

describe('ターミナルのリンク', () => {
  it('開く修飾キーは、mac では ⌘、ほかでは Ctrl', () => {
    expect(isLinkClick(click({ metaKey: true }), true)).toBe(true);
    expect(isLinkClick(click({ ctrlKey: true }), true)).toBe(false);
    expect(isLinkClick(click({ ctrlKey: true }), false)).toBe(true);
    expect(isLinkClick(click({ metaKey: true }), false)).toBe(false);
    expect(isLinkClick(click(), true)).toBe(false);
  });
  it('http と https だけを開き、file: や javascript: は開かない', () => {
    expect(openableUrl('https://example.com/a b')).toBe('https://example.com/a%20b');
    expect(openableUrl('http://127.0.0.1:4177/x')).toBe('http://127.0.0.1:4177/x');
    for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'hangar://session/1', 'mailto:a@b.c', 'not a url', '']) expect(openableUrl(bad)).toBeNull();
  });
  it('修飾キー付きのクリックだけで開き、素のクリックは何もしない（選択とフォーカスのまま）', () => {
    const open = vi.fn();
    expect(activateLink(click(), 'https://example.com', open, true)).toBe(false);
    expect(activateLink(click({ metaKey: true }), 'file:///etc/passwd', open, true)).toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(activateLink(click({ metaKey: true }), 'https://example.com', open, true)).toBe(true);
    expect(open).toHaveBeenCalledWith('https://example.com/');
  });
  it('hangar 自身のリンクは、修飾キー付きのクリックで hangar に渡し、Rust 側にも新しいタブにも出さない', () => {
    const open = vi.fn();
    const hangar = vi.fn();
    expect(activateLink(click(), 'http://127.0.0.1:4177/#/session/s1', open, true, hangar)).toBe(false);
    expect(activateLink(click({ metaKey: true }), 'http://127.0.0.1:4177/#/session/s1?device=d2', open, true, hangar)).toBe(true);
    expect(hangar).toHaveBeenCalledWith({ kind: 'session', id: 's1', deviceId: 'd2' });
    expect(activateLink(click({ metaKey: true }), 'hangar://project/p1', open, true, hangar)).toBe(true);
    expect(hangar).toHaveBeenLastCalledWith({ kind: 'project', id: 'p1' });
    expect(open).not.toHaveBeenCalled();
  });
  it('hangar の渡し先が無いときは、これまでどおり開く', () => {
    const open = vi.fn();
    expect(activateLink(click({ metaKey: true }), 'http://127.0.0.1:4177/#/session/s1', open, true)).toBe(true);
    expect(open).toHaveBeenCalledWith('http://127.0.0.1:4177/#/session/s1');
  });
  it('デスクトップ版は Rust 側に開かせ、ブラウザで開いた UI では新しいタブで開く', () => {
    const desktop = { openLink: vi.fn(async () => {}) };
    const win = vi.fn();
    linkOpener(desktop, win)('https://example.com/');
    expect(desktop.openLink).toHaveBeenCalledWith('https://example.com/');
    expect(win).not.toHaveBeenCalled();
    linkOpener(null, win)('https://example.com/');
    expect(win).toHaveBeenCalledWith('https://example.com/', '_blank', 'noopener,noreferrer');
  });

  describe('下線とポインタは修飾キーを押している間だけ（案 A）', () => {
    const base = (): ILink => ({ text: 'https://example.com', range: { start: { x: 1, y: 1 }, end: { x: 19, y: 1 } }, activate: vi.fn() });
    const provider = (links: ILink[]): ILinkProvider => ({ provideLinks: (_y, cb) => cb(links) });
    const provided = (p: ILinkProvider): ILink[] => { let out: ILink[] = []; p.provideLinks(1, (l) => { out = l ?? []; }); return out; };
    it('提供元を包み、押していなければ下線もポインタも出さない', () => {
      const gate = createLinkGate(true);
      const list = [provider([base()]), provider([base()])];
      gate.wrapAll(list);
      for (const p of list) expect(provided(p)[0]!.decorations).toEqual({ underline: false, pointerCursor: false });
      gate.setHeld(true);
      expect(provided(list[0]!)[0]!.decorations).toEqual({ underline: true, pointerCursor: true });
    });
    it('置いている最中に押したり離したりすると、そのリンクの飾りを切り替える', () => {
      const gate = createLinkGate(true);
      const [p] = gate.wrapAll([provider([base()])]);
      const link = provided(p!)[0]!;
      link.hover!(click(), link.text);
      gate.setHeld(true);
      expect(link.decorations).toEqual({ underline: true, pointerCursor: true });
      gate.setHeld(false);
      expect(link.decorations).toEqual({ underline: false, pointerCursor: false });
      // 離れたあとは触らない。
      link.leave!(click(), link.text);
      gate.setHeld(true);
      expect(link.decorations).toEqual({ underline: false, pointerCursor: false });
    });
    it('⌘ を押したまま入ってきたら、入ったときの押し下げで飾る', () => {
      const gate = createLinkGate(true);
      const [p] = gate.wrapAll([provider([base()])]);
      const link = provided(p!)[0]!;
      link.hover!(click({ metaKey: true }), link.text);
      expect(gate.held()).toBe(true);
      expect(link.decorations).toEqual({ underline: true, pointerCursor: true });
    });
    it('元の hover・leave・activate はそのまま呼ぶ', () => {
      const gate = createLinkGate(false);
      const orig = { ...base(), hover: vi.fn(), leave: vi.fn() };
      const [p] = gate.wrapAll([provider([orig])]);
      const link = provided(p!)[0]!;
      link.hover!(click(), 'x'); link.leave!(click(), 'x'); link.activate(click({ ctrlKey: true }), 'x');
      expect(orig.hover).toHaveBeenCalled();
      expect(orig.leave).toHaveBeenCalled();
      expect(orig.activate).toHaveBeenCalled();
    });
    it('左以外のボタン（⌘ を押したままの右クリック）では開かない。右クリックはメニューに任せる', () => {
      const gate = createLinkGate(true);
      const orig = base();
      const [p] = gate.wrapAll([provider([orig])]);
      const link = provided(p!)[0]!;
      link.activate(click({ metaKey: true, button: 2 }), 'x');
      link.activate(click({ metaKey: true, button: 1 }), 'x');
      expect(orig.activate).not.toHaveBeenCalled();
      link.activate(click({ metaKey: true, button: 0 }), 'x');
      expect(orig.activate).toHaveBeenCalledTimes(1);
    });
    it('2 度包まない', () => {
      const gate = createLinkGate(true);
      const list = [provider([base()])];
      gate.wrapAll(list);
      const once = list[0];
      gate.wrapAll(list);
      expect(list[0]).toBe(once);
    });
  });
});
