import type { IBufferRange, ILink, ILinkProvider } from '@xterm/xterm';
import type { LocalPathDto } from '@agent-hangar/shared';
import { isMacClient } from '../keys.ts';
import { splitLocalPaths } from '../presenters/markdown.ts';
import { hangarLinkOf, type HangarLink } from './hangarLink.ts';

/**
 * ターミナルのリンク。
 * 地の文の URL（@xterm/addon-web-links）と、Claude Code が出す OSC 8 のハイパーリンク（xterm の linkHandler）の両方を、
 * ふつうのターミナルと同じく修飾キー付きのクリック（mac は ⌘、ほかは Ctrl）でだけ開く。
 * 素のクリックは今までどおり文字の選択とフォーカスに使う。
 */

/** 開くクリックか。mac は ⌘、ほかは Ctrl。mac の Ctrl+クリックは右クリックなので使わない。 */
export function isLinkClick(e: Pick<MouseEvent, 'metaKey' | 'ctrlKey'>, mac: boolean = isMacClient()): boolean {
  return mac ? e.metaKey : e.ctrlKey;
}

/** 開いてよい URL なら整えた形を、そうでなければ null を返す。http と https だけで、file: などは開かない。 */
export function openableUrl(text: string): string | null {
  try {
    const u = new URL(text);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

/** 開く先。デスクトップ版は Rust 側が既定のブラウザで開き、ブラウザで開いた UI では新しいタブで開く。 */
export function linkOpener(desktop: { openLink(url: string): Promise<void> } | null, open: (url: string, target: string, features: string) => unknown = (u, t, f) => window.open(u, t, f)): (url: string) => void {
  if (desktop) return (url) => { desktop.openLink(url).catch(() => {}); };
  return (url) => { open(url, '_blank', 'noopener,noreferrer'); };
}

/**
 * リンクが押されたとき。修飾キー付きで、開いてよい URL のときだけ開き、開いたかを返す。
 * hangar 自身のリンク（hangarLink.ts）は、hangar があれば open へは出さず、いまのペインで開く。
 */
export function activateLink(e: Pick<MouseEvent, 'metaKey' | 'ctrlKey'>, text: string, open: (url: string) => void, mac: boolean = isMacClient(), hangar?: (link: HangarLink) => void): boolean {
  if (!isLinkClick(e, mac)) return false;
  const mine = hangar ? hangarLinkOf(text) : null;
  if (mine) {
    hangar!(mine);
    return true;
  }
  const url = openableUrl(text);
  if (!url) return false;
  open(url);
  return true;
}

/**
 * xterm の内側にあるリンクの提供元の一覧。OSC 8 の組み込みの提供元は公開の API では差し替えられず、飾りがいつも出るので、ここから包む。
 * 内側の置き場なので、xterm を上げて見つからなくなれば null を返す。そのときは xterm の既定の飾りのまま（開くのは修飾キー付きだけのまま）。
 * 置き場は views/xtermLinkProviders.test.ts が監視する。
 */
export function linkProvidersOf(term: unknown): ILinkProvider[] | null {
  const list = (term as { _core?: { _linkProviderService?: { linkProviders?: unknown } } } | null)?._core?._linkProviderService?.linkProviders;
  return Array.isArray(list) ? (list as ILinkProvider[]) : null;
}

const WRAPPED = Symbol('hangar.linkGate');

/**
 * 下線とポインタを、修飾キーを押している間だけ出す（試作 terminal-links の案 A）。
 * xterm はリンクの上に置いただけで下線とポインタを出すので、リンクの提供元を包み、提供するリンクの decorations を押し下げに合わせる。
 * xterm は置いている最中のリンクの decorations を監視していて、書き換えるとその場で描き直す。
 * mac は ⌘、ほかは Ctrl の押し下げを数える。
 */
export function createLinkGate(mac: boolean = isMacClient()) {
  let held = false;
  let hovered: ILink | null = null;
  const apply = (link: ILink) => {
    if (!link.decorations) return;
    link.decorations.underline = held;
    link.decorations.pointerCursor = held;
  };
  const gateLink = (orig: ILink): ILink => {
    const link: ILink = {
      ...orig,
      decorations: { underline: held, pointerCursor: held },
      hover: (e, text) => {
        // 押したまま入ってきたときは keydown が来ないので、入ったときの押し下げで合わせる。
        held = isLinkClick(e, mac);
        hovered = link;
        apply(link);
        orig.hover?.(e, text);
      },
      leave: (e, text) => {
        if (hovered === link) hovered = null;
        orig.leave?.(e, text);
      },
      // xterm はボタンを見ずに mouseup で開くので、⌘ を押したままの右クリックでも開いてしまう。左のボタンだけ通し、右クリックはメニューに任せる。
      activate: (e, text) => {
        if ((e.button ?? 0) !== 0) return;
        orig.activate(e, text);
      },
    };
    return link;
  };
  const wrap = (p: ILinkProvider): ILinkProvider => {
    if ((p as { [WRAPPED]?: true })[WRAPPED]) return p;
    const w: ILinkProvider & { [WRAPPED]: true } = {
      [WRAPPED]: true,
      provideLinks: (y, cb) => p.provideLinks(y, (links) => cb(links?.map(gateLink))),
    };
    return w;
  };
  return {
    /** 一覧の提供元をその場で包む。包み済みは包み直さない。 */
    wrapAll(list: ILinkProvider[]): ILinkProvider[] {
      for (let i = 0; i < list.length; i++) list[i] = wrap(list[i]!);
      return list;
    },
    /** 修飾キーを押した、離した。置いているリンクがあれば、その場で飾りを変える。 */
    setHeld(v: boolean) {
      if (held === v) return;
      held = v;
      if (hovered) apply(hovered);
    },
    held: () => held,
    /** その打鍵が開く修飾キーそのものか（keydown と keyup で見る）。 */
    isModifierKey: (key: string) => key === (mac ? 'Meta' : 'Control'),
  };
}
export type LinkGate = ReturnType<typeof createLinkGate>;

/** xterm のバッファのうち、行を読むのに使う所だけ（試験では偽物を渡す）。 */
export type BufferCellLike = { getChars(): string; getWidth(): number };
export type BufferLineLike = { readonly isWrapped: boolean; readonly length: number; getCell(x: number): BufferCellLike | undefined };
export type BufferLike = { getLine(y: number): BufferLineLike | undefined };

/**
 * 端末の 1 行を文字にしたもの。at[i] は text の i 文字目があるマス（xterm のリンクの範囲と同じ 1 始まり）と、そのマスの幅（全角は 2）。
 * joins は、Claude Code が自分で改行した所をつないだ位置（text の中の添字。つないだ後ろの行の最初の文字）。
 */
export type TermLine = { text: string; at: { x: number; y: number; w: number }[]; joins: number[] };

/** 右端から何マスの内で終わる行を、右端まで続いた行と見るか。全角の文字が入らないと、右端に 1 マスの空きが残る。 */
const EDGE_SLACK = 1;

/**
 * row（1 始まり）を含む行を読む。端末の幅で折り返された行（isWrapped）は前後をつなぐ。
 * 全角の文字は 2 マスを使い、後ろのマスは幅 0 の空のセルなので飛ばす。
 *
 * Claude Code は長い行を端末の幅で自分で改行し、次の行を字下げして続ける。この改行は isWrapped にならないので、
 * 右端まで文字が続いた行と、字下げしてすぐ文字が始まる次の行は、字下げを除いてつなぐ（joins に位置を残す）。
 * つないだ所をまたぐパスは、改行で切れたファイル名を取り戻すためのもので、扱いは acceptedLength が決める。
 */
export function readTermLine(buf: BufferLike, row: number): TermLine {
  let first = logicalStart(buf, row - 1);
  while (first > 0) {
    const prev = logicalStart(buf, first - 1);
    if (!hardWrapsInto(buf, readLogical(buf, prev), readLogical(buf, first))) break;
    first = prev;
  }
  let cur = readLogical(buf, first);
  const out: TermLine = { text: cur.text, at: cur.at, joins: [] };
  for (;;) {
    const next = buf.getLine(cur.last + 1) ? readLogical(buf, cur.last + 1) : null;
    if (!next || !hardWrapsInto(buf, cur, next)) break;
    const keep = out.text.trimEnd().length;
    const indent = next.text.length - next.text.trimStart().length;
    out.text = out.text.slice(0, keep) + next.text.slice(indent);
    out.at = [...out.at.slice(0, keep), ...next.at.slice(indent)];
    out.joins.push(keep);
    cur = next;
  }
  return out;
}

/** y（0 始まり）を含む論理行（isWrapped でつながる行）の最初の行。 */
function logicalStart(buf: BufferLike, y: number): number {
  let first = y;
  while (first > 0 && buf.getLine(first)?.isWrapped) first--;
  return first;
}

/** prev の後ろに、Claude Code が自分で改行した続きとして next が来ているか。 */
function hardWrapsInto(buf: BufferLike, prev: Logical, next: Logical): boolean {
  const keep = prev.text.trimEnd().length;
  const end = prev.at[keep - 1];
  const cols = end ? buf.getLine(end.y - 1)?.length : undefined;
  if (!end || cols === undefined || end.x + end.w - 1 < cols - EDGE_SLACK) return false;
  // 右端の語がパスらしい（/ か \ を含む）ときだけつなぐ。地の文の語の後ろにパスが来る行をつなぐと、語に付いたパスは候補にならない。
  const word = prev.text.slice(0, keep).split(/\s/).pop() ?? '';
  return /[/\\]/.test(word) && /^ +\S/.test(next.text);
}

type Logical = { text: string; at: TermLine['at']; last: number };

/** first（0 始まり）から始まる論理行を読む。last はその論理行の最後の行（0 始まり）。 */
function readLogical(buf: BufferLike, first: number): Logical {
  let text = '';
  const at: TermLine['at'] = [];
  let last = first;
  for (let y = first; ; y++) {
    const line = buf.getLine(y);
    if (!line || (y > first && !line.isWrapped)) break;
    last = y;
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x);
      if (!cell || cell.getWidth() === 0) continue;
      const ch = cell.getChars() || ' ';
      const w = cell.getWidth();
      for (let k = 0; k < ch.length; k++) { text += ch[k]; at.push({ x: x + 1, y: y + 1, w }); }
    }
  }
  return { text, at, last };
}

/**
 * 在ると分かったパスのうち、リンクにする長さ。リンクにしないなら null。
 * Claude Code の改行（joins）をまたぐ候補で、在るのが改行の手前で止まるなら、ファイル名の途中で切れたものなので、
 * 手前のフォルダへのリンクにはしない（開きたいのはファイルで、フォルダを開くと意図と違う）。
 */
export function acceptedLength(line: TermLine, start: number, pathLength: number, dto: LocalPathDto): number | null {
  const cut = line.joins.find((j) => j > start && j < start + pathLength);
  if (cut !== undefined && dto.length < cut - start) return null;
  return dto.length;
}

/** 論理行の中のパスの候補と、その text の中の位置。 */
export function pathCandidates(text: string): { path: string; start: number }[] {
  const out: { path: string; start: number }[] = [];
  let i = 0;
  for (const n of splitLocalPaths(text)) {
    const s = (n as { text: string }).text;
    if (n.t === 'path') out.push({ path: s, start: i });
    i += s.length;
  }
  return out;
}

/** 在ると分かったパスの、端末のマスの範囲（両端を含む）。row に掛からないものは返さない。 */
export function pathRange(line: TermLine, start: number, length: number, row: number): ILink['range'] | null {
  const a = line.at[start];
  const b = line.at[start + length - 1];
  if (!a || !b || b.y < row || a.y > row) return null;
  return { start: { x: a.x, y: a.y }, end: { x: b.x + b.w - 1, y: b.y } };
}

const PATH_TTL_MS = 15_000;

/**
 * 端末 1 枚の、パスが在るかの控え。リンク（createPathLinkProvider）と青い文字（termPathMarks.ts）が同じ答えを使う。
 * 聞いている途中のパスは重ねて聞かない。無かったパスは PATH_TTL_MS の後にもう一度聞ける。
 */
export type PathCache = {
  /** 控えの答え。聞いていない・聞いている途中なら undefined、無ければ null。 */
  get(path: string): LocalPathDto | null | undefined;
  /** 控えに無いものだけを聞く。答えが入ったら解決する。 */
  fetch(paths: string[]): Promise<void>;
};

export function createPathCache(resolve: (paths: string[]) => Promise<LocalPathDto[]>, now: () => number = Date.now): PathCache {
  const cache = new Map<string, { dto: LocalPathDto | null; at: number }>();
  const pending = new Map<string, Promise<void>>();
  return {
    get: (p) => cache.get(p)?.dto,
    fetch(paths) {
      const wait: Promise<void>[] = [];
      const ask: string[] = [];
      for (const p of new Set(paths)) {
        const inflight = pending.get(p);
        if (inflight) { wait.push(inflight); continue; }
        const e = cache.get(p);
        if (!e || (e.dto === null && now() - e.at >= PATH_TTL_MS)) ask.push(p);
      }
      if (ask.length > 0) {
        const job = resolve(ask).then((found) => {
          const byPath = new Map(found.map((d) => [d.path, d]));
          for (const p of ask) cache.set(p, { dto: byPath.get(p) ?? null, at: now() });
        }, () => { for (const p of ask) cache.set(p, { dto: null, at: now() }); }).finally(() => { for (const p of ask) pending.delete(p); });
        for (const p of ask) pending.set(p, job);
        wait.push(job);
      }
      return Promise.all(wait).then(() => undefined);
    },
  };
}

/**
 * 端末の中のローカルのパスのリンク。在るかどうかは会話の PC に聞き（本文と同じ口）、在るものだけをリンクにする。
 * 開くのは URL と同じく修飾キー付きのクリックだけで（下線とポインタも createLinkGate が押している間だけ出す）、何をするかは onActivate が決める。
 */
export function createPathLinkProvider(deps: {
  buffer: () => BufferLike;
  cache: PathCache;
  onActivate: (e: MouseEvent, dto: LocalPathDto, target: string) => void;
  /** いま置いているパスのリンク（右クリックのメニューが読む）。xterm はリンクの上でないと右クリックの位置を教えないので、置いた・離れたで控える。 */
  hovered?: { current: { dto: LocalPathDto; target: string; range: IBufferRange } | null };
}): ILinkProvider {
  const { cache } = deps;
  return {
    provideLinks(row, cb) {
      const line = readTermLine(deps.buffer(), row);
      const cands = pathCandidates(line.text).filter((c) => pathRange(line, c.start, c.path.length, row));
      if (cands.length === 0) { cb(undefined); return; }
      void cache.fetch(cands.map((c) => c.path)).then(() => {
        const links: ILink[] = [];
        for (const c of cands) {
          const dto = cache.get(c.path);
          if (!dto) continue;
          const length = acceptedLength(line, c.start, c.path.length, dto);
          if (length === null) continue;
          const range = pathRange(line, c.start, length, row);
          if (!range) continue;
          const target = c.path.slice(0, length);
          links.push({ range, text: target, decorations: { underline: true, pointerCursor: true }, activate: (e) => { deps.onActivate(e, dto, target); },
            hover: () => { if (deps.hovered) deps.hovered.current = { dto, target, range }; },
            leave: () => { if (deps.hovered?.current?.target === target) deps.hovered.current = null; } });
        }
        cb(links.length > 0 ? links : undefined);
      });
    },
  };
}

/**
 * 在ると分かったパスが占めるマスを、行ごとの区間にする（折り返したパスは 2 行以上に分かれる）。
 * y と x は 0 始まり（xterm の印と飾りの数え方）。全角の文字は 2 マスに数える。
 */
export function pathSegments(line: TermLine, start: number, length: number): { y: number; x: number; width: number }[] {
  const out: { y: number; x: number; width: number }[] = [];
  for (let i = start; i < start + length; i++) {
    const c = line.at[i];
    if (!c) break;
    const last = out[out.length - 1];
    const end = c.x - 1 + c.w;
    if (last && last.y === c.y - 1) last.width = end - last.x;
    else out.push({ y: c.y - 1, x: c.x - 1, width: c.w });
  }
  return out;
}

/** 端末のパスを押したときに何をするか。修飾キーが無ければ何もしない。⌥（Alt）なら表示、実行ファイルは確かめる。 */
export function pathClickMode(e: Pick<MouseEvent, 'metaKey' | 'ctrlKey' | 'altKey'>, kind: LocalPathDto['kind'], mac: boolean = isMacClient()): 'open' | 'reveal' | 'ask' | null {
  if (!isLinkClick(e, mac)) return null;
  if (e.altKey) return 'reveal';
  return kind === 'exec' ? 'ask' : 'open';
}
