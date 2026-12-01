import type { IBufferRange, IDecoration, IDecorationOptions, IDisposable, IMarker } from '@xterm/xterm';
import { acceptedLength, pathCandidates,pathSegments, readTermLine, type BufferLike, type PathCache } from './terminalLinks.ts';

/**
 * 端末の中の、在ると分かったローカルのパスを、常に青い文字で描く（試作 term-path-card で選んだ形）。
 * 下線は付けない。⌘ を押して重ねたときだけ、リンク（terminalLinks.ts）の下線が出る。
 *
 * 色は xterm の飾り（decoration）で塗る。飾りは、いま使っている画面（通常か代替）の行の印（marker）に付く。
 * hangar の tmux のペインは、Claude Code を含めて代替の画面で動く（2026-11-30 に実物の alternate_on で確かめた）ので、代替の画面でも塗る。
 * Claude Code は画面をその場で描き直すので、描くたびに見えている行を読み直し、文字が変わった所の飾りは外す。
 * 画面が通常と代替で切り替わったら、前の画面の飾りは全部外す。
 */
export type PathMarksTerm = {
  readonly rows: number;
  readonly buffer: { readonly active: BufferLike & { readonly type: 'normal' | 'alternate'; readonly baseY: number; readonly cursorY: number; readonly viewportY: number } };
  registerMarker(cursorYOffset?: number): IMarker | undefined;
  registerDecoration(o: IDecorationOptions): IDecoration | undefined;
  onRender(cb: () => void): IDisposable;
  onWriteParsed(cb: () => void): IDisposable;
};

/** 端末の地（--term-bg）の上で読める青。飾りは #RRGGBB だけを受ける。 */
export const PATH_COLOR = '#8fb3ff';
/** 右クリックのメニューを出している間、そのパスに敷く地の色（試作 cmd-rightclick の案 B）。 */
export const HELD_BG = '#33406e';

/**
 * 右クリックしたパスのマス（リンクの範囲。1 始まり、終わりを含む）に、メニューを出している間だけ地の色を敷く。
 * どのパスのメニューかを分からせるため。折り返したパスは行ごとに敷く。返す関数で外す。
 */
export function holdRange(term: Pick<PathMarksTerm, 'buffer' | 'registerMarker' | 'registerDecoration'>, range: IBufferRange, cols: number): () => void {
  const buf = term.buffer.active;
  const out: { dec: IDecoration; marker: IMarker }[] = [];
  for (let y = range.start.y; y <= range.end.y; y++) {
    const x0 = (y === range.start.y ? range.start.x : 1) - 1;
    const x1 = y === range.end.y ? range.end.x : cols;
    if (x1 <= x0) continue;
    const marker = term.registerMarker(y - 1 - (buf.baseY + buf.cursorY));
    if (!marker) continue;
    const dec = term.registerDecoration({ marker, x: x0, width: x1 - x0, backgroundColor: HELD_BG, layer: 'bottom' });
    if (!dec) { marker.dispose(); continue; }
    out.push({ dec, marker });
  }
  return () => { for (const m of out.splice(0)) { m.dec.dispose(); m.marker.dispose(); } };
}

/** 描いた後に読み直すまでの間。流れている間は描くたびに来るので、まとめて 1 回にする。 */
const SCAN_MS = 120;

type Mark = { key: string; y: number; dec: IDecoration; marker: IMarker; screen: 'normal' | 'alternate' };

/** 見えている行で、青くしたい区間の一覧。key は行・位置・幅・文字で、文字が変われば key も変わる。 */
export function wantedMarks(term: PathMarksTerm, cache: PathCache): { wanted: Map<string, { y: number; x: number; width: number }>; unknown: string[] } {
  const buf = term.buffer.active;
  const wanted = new Map<string, { y: number; x: number; width: number }>();
  const unknown: string[] = [];
  const seen = new Set<number>();
  for (let r = 0; r < term.rows; r++) {
    const row = buf.viewportY + r + 1;
    const line = readTermLine(buf, row);
    const first = line.at[0]?.y ?? row;
    if (seen.has(first)) continue;
    seen.add(first);
    for (const c of pathCandidates(line.text)) {
      const dto = cache.get(c.path);
      if (dto === undefined) { unknown.push(c.path); continue; }
      if (!dto) continue;
      const length = acceptedLength(line, c.start, c.path.length, dto);
      if (length === null) continue;
      const text = c.path.slice(0, length);
      for (const s of pathSegments(line, c.start, length)) wanted.set(`${s.y}:${s.x}:${s.width}:${text}`, s);
    }
  }
  return { wanted, unknown };
}

export function createPathMarks(term: PathMarksTerm, cache: PathCache, o: { color?: string; schedule?: (fn: () => void, ms: number) => unknown } = {}): IDisposable {
  const color = o.color ?? PATH_COLOR;
  const schedule = o.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const marks = new Map<string, Mark>();
  let queued = false;
  let disposed = false;
  const drop = (m: Mark) => { marks.delete(m.key); m.dec.dispose(); m.marker.dispose(); };
  const scan = () => {
    queued = false;
    if (disposed) return;
    const buf = term.buffer.active;
    for (const m of [...marks.values()]) if (m.screen !== buf.type) drop(m);
    const { wanted, unknown } = wantedMarks(term, cache);
    const top = buf.viewportY;
    const bottom = top + term.rows - 1;
    // 見えている行の飾りのうち、もう要らない（文字が変わった）ものを外す。見えていない行（スクロールの外）は触らない。
    for (const m of [...marks.values()]) if (m.y >= top && m.y <= bottom && !wanted.has(m.key)) drop(m);
    for (const [key, s] of wanted) {
      if (marks.has(key)) continue;
      const marker = term.registerMarker(s.y - (buf.baseY + buf.cursorY));
      if (!marker) continue;
      const dec = term.registerDecoration({ marker, x: s.x, width: s.width, foregroundColor: color, layer: 'top' });
      if (!dec) { marker.dispose(); continue; }
      const m: Mark = { key, y: s.y, dec, marker, screen: buf.type };
      marks.set(key, m);
      // 行が履歴から押し出されると印が消える。そのときは控えからも外す。
      marker.onDispose(() => { if (marks.get(key) === m) marks.delete(key); });
    }
    if (unknown.length > 0) void cache.fetch(unknown).then(queue);
  };
  function queue() {
    if (queued || disposed) return;
    queued = true;
    schedule(scan, SCAN_MS);
  }
  // 書き込みで文字が変わったら、描く前に読み直す。飾りは行の位置に付くので、tmux のスクロールや Claude Code の描き直しで
  // 文字だけが上下にずれると、読み直すまで隣の行の文字を青く塗ってしまう（2026-11-30、1 コマずつ撮って確かめた）。
  // 書き込みの解析が終わった後のマイクロタスクで読むと、同じ処理の中の書き込みはまとまり、xterm が次のフレームで描く前に済む。
  let parsedQueued = false;
  const parsed = term.onWriteParsed(() => {
    if (parsedQueued || disposed) return;
    parsedQueued = true;
    queueMicrotask(() => { parsedQueued = false; scan(); });
  });
  const sub = term.onRender(queue);
  queue();
  return { dispose() { disposed = true; sub.dispose(); parsed.dispose(); for (const m of [...marks.values()]) drop(m); } };
}
