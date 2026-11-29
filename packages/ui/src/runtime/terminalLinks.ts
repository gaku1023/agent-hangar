import type { ILink, ILinkProvider } from '@xterm/xterm';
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

/** 端末の 1 行を文字にしたもの。at[i] は text の i 文字目があるマス（xterm のリンクの範囲と同じ 1 始まり）。 */
export type TermLine = { text: string; at: { x: number; y: number }[] };

/**
 * row（1 始まり）を含む論理行を読む。端末の幅で折り返された行（isWrapped）は前後をつなぐ。
 * 全角の文字は 2 マスを使い、後ろのマスは幅 0 の空のセルなので飛ばす。
 */
export function readTermLine(buf: BufferLike, row: number): TermLine {
  let first = row - 1;
  while (first > 0 && buf.getLine(first)?.isWrapped) first--;
  let text = '';
  const at: TermLine['at'] = [];
  for (let y = first; ; y++) {
    const line = buf.getLine(y);
    if (!line || (y > first && !line.isWrapped)) break;
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x);
      if (!cell || cell.getWidth() === 0) continue;
      const ch = cell.getChars() || ' ';
      for (let k = 0; k < ch.length; k++) { text += ch[k]; at.push({ x: x + 1, y: y + 1 }); }
    }
  }
  return { text, at };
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
  return { start: a, end: b };
}

const PATH_TTL_MS = 15_000;

/**
 * 端末の中のローカルのパスのリンク。在るかどうかは会話の PC に聞き（本文と同じ口）、在るものだけをリンクにする。
 * 開くのは URL と同じく修飾キー付きのクリックだけで（下線とポインタも createLinkGate が押している間だけ出す）、何をするかは onActivate が決める。
 */
export function createPathLinkProvider(deps: {
  buffer: () => BufferLike;
  resolve: (paths: string[]) => Promise<LocalPathDto[]>;
  onActivate: (e: MouseEvent, dto: LocalPathDto, target: string) => void;
  now?: () => number;
}): ILinkProvider {
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { dto: LocalPathDto | null; at: number }>();
  return {
    provideLinks(row, cb) {
      const line = readTermLine(deps.buffer(), row);
      const cands = pathCandidates(line.text).filter((c) => pathRange(line, c.start, c.path.length, row));
      if (cands.length === 0) { cb(undefined); return; }
      const ask = [...new Set(cands.map((c) => c.path))].filter((p) => { const e = cache.get(p); return !e || (e.dto === null && now() - e.at >= PATH_TTL_MS); });
      const done = () => {
        const links: ILink[] = [];
        for (const c of cands) {
          const dto = cache.get(c.path)?.dto;
          if (!dto) continue;
          const range = pathRange(line, c.start, dto.length, row);
          if (!range) continue;
          const target = c.path.slice(0, dto.length);
          links.push({ range, text: target, decorations: { underline: true, pointerCursor: true }, activate: (e) => { deps.onActivate(e, dto, target); } });
        }
        cb(links.length > 0 ? links : undefined);
      };
      if (ask.length === 0) { done(); return; }
      deps.resolve(ask).then((found) => {
        const byPath = new Map(found.map((d) => [d.path, d]));
        for (const p of ask) cache.set(p, { dto: byPath.get(p) ?? null, at: now() });
      }, () => { for (const p of ask) cache.set(p, { dto: null, at: now() }); }).finally(done);
    },
  };
}

/** 端末のパスを押したときに何をするか。修飾キーが無ければ何もしない。⌥（Alt）なら表示、実行ファイルは確かめる。 */
export function pathClickMode(e: Pick<MouseEvent, 'metaKey' | 'ctrlKey' | 'altKey'>, kind: LocalPathDto['kind'], mac: boolean = isMacClient()): 'open' | 'reveal' | 'ask' | null {
  if (!isLinkClick(e, mac)) return null;
  if (e.altKey) return 'reveal';
  return kind === 'exec' ? 'ask' : 'open';
}
