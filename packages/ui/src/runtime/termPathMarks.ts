import type { IDecoration, IDecorationOptions, IDisposable, IMarker } from '@xterm/xterm';
import { pathCandidates, pathSegments, readTermLine, type BufferLike, type PathCache } from './terminalLinks.ts';

/**
 * 端末の中の、在ると分かったローカルのパスを、常に青い文字で描く（試作 term-path-card で選んだ形）。
 * 下線は付けない。⌘ を押して重ねたときだけ、リンク（terminalLinks.ts）の下線が出る。
 *
 * 色は xterm の飾り（decoration）で塗る。飾りは行の印（marker）に付くので、通常の画面だけで塗り、代替の画面（vim など）では塗らない。
 * Claude Code は下の方の行をその場で描き直すので、描くたびに見えている行を読み直し、文字が変わった所の飾りは外す。
 */
export type PathMarksTerm = {
  readonly rows: number;
  readonly buffer: { readonly active: BufferLike & { readonly type: 'normal' | 'alternate'; readonly baseY: number; readonly cursorY: number; readonly viewportY: number } };
  registerMarker(cursorYOffset?: number): IMarker | undefined;
  registerDecoration(o: IDecorationOptions): IDecoration | undefined;
  onRender(cb: () => void): IDisposable;
};

/** 端末の地（--term-bg）の上で読める青。飾りは #RRGGBB だけを受ける。 */
export const PATH_COLOR = '#8fb3ff';
/** 描いた後に読み直すまでの間。流れている間は描くたびに来るので、まとめて 1 回にする。 */
const SCAN_MS = 120;

type Mark = { key: string; y: number; dec: IDecoration; marker: IMarker };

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
      const text = c.path.slice(0, dto.length);
      for (const s of pathSegments(line, c.start, dto.length)) wanted.set(`${s.y}:${s.x}:${s.width}:${text}`, s);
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
    if (buf.type !== 'normal') { for (const m of [...marks.values()]) drop(m); return; }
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
      const m: Mark = { key, y: s.y, dec, marker };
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
  const sub = term.onRender(queue);
  queue();
  return { dispose() { disposed = true; sub.dispose(); for (const m of [...marks.values()]) drop(m); } };
}
