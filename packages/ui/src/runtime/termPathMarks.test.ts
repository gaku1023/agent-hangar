import { describe, expect, it, vi } from 'vitest';
import type { IDecorationOptions } from '@xterm/xterm';
import type { LocalPathDto } from '@agent-hangar/shared';
import { createPathCache, type BufferLineLike } from './terminalLinks.ts';
import { createPathMarks, HELD_BG, holdRange, PATH_COLOR, type PathMarksTerm } from './termPathMarks.ts';

/** 行を差し替えられる偽の端末。飾りと印の出入りを記録する。 */
function fakeTerm(rows: string[], type: 'normal' | 'alternate' = 'normal') {
  let lines = rows;
  const toLine = (s: string): BufferLineLike => {
    const cells = [...s].map((c) => ({ getChars: () => c, getWidth: () => 1 }));
    return { isWrapped: false, length: cells.length, getCell: (x) => cells[x] };
  };
  const decs: { o: IDecorationOptions; line: number; disposed: boolean }[] = [];
  const render: (() => void)[] = [];
  const parsed: (() => void)[] = [];
  const buf = { type, baseY: 0, cursorY: rows.length - 1, viewportY: 0, getLine: (y: number) => (lines[y] === undefined ? undefined : toLine(lines[y]!)) };
  const term: PathMarksTerm & { setLines(l: string[]): void; render(): void; parsed(): void } = {
    rows: rows.length,
    buffer: { active: buf },
    registerMarker: (off = 0) => ({ id: 0, line: buf.baseY + buf.cursorY + off, isDisposed: false, dispose: () => {}, onDispose: () => ({ dispose: () => {} }) }),
    registerDecoration: (o) => {
      const d = { o, line: o.marker.line, disposed: false };
      decs.push(d);
      return { marker: o.marker, element: undefined, options: {}, isDisposed: false, dispose: () => { d.disposed = true; }, onDispose: () => ({ dispose: () => {} }), onRender: () => ({ dispose: () => {} }) } as never;
    },
    onRender: (cb) => { render.push(cb); return { dispose: () => {} }; },
    onWriteParsed: (cb) => { parsed.push(cb); return { dispose: () => {} }; },
    setLines: (l) => { lines = l; },
    render: () => { for (const cb of render) cb(); },
    parsed: () => { for (const cb of parsed) cb(); },
  };
  return { term, decs, live: () => decs.filter((d) => !d.disposed) };
}

describe('createPathMarks', () => {
  const resolve = async (paths: string[]) => paths.filter((p) => p !== '/no/such').map((p) => ({ path: p, length: p.length, kind: 'file' as const }));
  const run = async (jobs: (() => void)[]) => { while (jobs.length) { jobs.shift()!(); await new Promise((r) => setTimeout(r, 0)); } };

  it('在るパスだけを青い文字で塗る', async () => {
    const { term, live } = fakeTerm(['see /Users/a/x.md and /no/such', 'plain']);
    const jobs: (() => void)[] = [];
    createPathMarks(term, createPathCache(resolve), { schedule: (fn) => jobs.push(fn) });
    await run(jobs);
    expect(live().map((d) => ({ line: d.line, x: d.o.x, width: d.o.width, fg: d.o.foregroundColor }))).toEqual([{ line: 0, x: 4, width: 13, fg: PATH_COLOR }]);
  });

  it('Claude Code が改行したパスは、つないで両方の行を塗る。改行の手前で止まるフォルダは塗らない', async () => {
    const lookup = async (paths: string[]) => paths.flatMap((p): LocalPathDto[] =>
      p.startsWith('/Users/a/Note.md') ? [{ path: p, length: '/Users/a/Note.md'.length, kind: 'file' as const }]
        : p.startsWith('/Users/b/') ? [{ path: p, length: '/Users/b/'.length, kind: 'dir' as const }] : []);
    const { term, live } = fakeTerm(['  /Users/a/No', '  te.md 見る', '  /Users/b/Gone.h', '  tml']);
    const jobs: (() => void)[] = [];
    createPathMarks(term, createPathCache(lookup), { schedule: (fn) => jobs.push(fn) });
    await run(jobs);
    expect(live().map((d) => ({ line: d.line, x: d.o.x, width: d.o.width }))).toEqual([{ line: 0, x: 2, width: 11 }, { line: 1, x: 2, width: 5 }]);
  });

  it('描き直しで文字が変わった所の飾りは外し、同じ所は付け直さない', async () => {
    const { term, decs, live } = fakeTerm(['see /Users/a/x.md', 'x']);
    const jobs: (() => void)[] = [];
    createPathMarks(term, createPathCache(resolve), { schedule: (fn) => jobs.push(fn) });
    await run(jobs);
    term.render();
    await run(jobs);
    expect(decs).toHaveLength(1);
    term.setLines(['now something else', 'x']);
    term.render();
    await run(jobs);
    expect(live()).toHaveLength(0);
  });

  it('代替の画面（hangar のペインの Claude Code）でも塗り、画面が切り替わったら前の画面の飾りを外す', async () => {
    const { term, live } = fakeTerm(['see /Users/a/x.md'], 'alternate');
    const jobs: (() => void)[] = [];
    const fetch = vi.fn(resolve);
    createPathMarks(term, createPathCache(fetch), { schedule: (fn) => jobs.push(fn) });
    await run(jobs);
    expect(live()).toHaveLength(1);
    (term.buffer.active as { type: string }).type = 'normal';
    term.setLines(['plain']);
    term.render();
    await run(jobs);
    expect(live()).toHaveLength(0);
  });

  it('書き込みで文字が上下にずれたら、描く前（同じ書き込みのすぐ後）に飾りを付け替える。間をおいた読み直しを待たない', async () => {
    const { term, live } = fakeTerm(['see /Users/a/x.md', 'plain text here']);
    const jobs: (() => void)[] = [];
    createPathMarks(term, createPathCache(resolve), { schedule: (fn) => jobs.push(fn) });
    await run(jobs);
    expect(live().map((d) => d.line)).toEqual([0]);
    // tmux のスクロールのように、同じ画面の中で文字だけが 1 行上へずれる。
    term.setLines(['plain text here', 'see /Users/a/x.md']);
    term.parsed();
    await Promise.resolve();
    expect(jobs).toHaveLength(0);
    expect(live().map((d) => d.line)).toEqual([1]);
  });
});

describe('holdRange', () => {
  it('メニューを出している間、右クリックしたパスのマスに地の色を敷く。折り返したパスは行ごとに敷き、外すと消える', () => {
    const { term, live } = fakeTerm(['a', 'b', 'c']);
    const off = holdRange(term, { start: { x: 5, y: 1 }, end: { x: 3, y: 2 } }, 10);
    expect(live().map((d) => ({ line: d.line, x: d.o.x, width: d.o.width, bg: d.o.backgroundColor }))).toEqual([
      { line: 0, x: 4, width: 6, bg: HELD_BG },
      { line: 1, x: 0, width: 3, bg: HELD_BG },
    ]);
    off();
    expect(live()).toEqual([]);
  });
});
