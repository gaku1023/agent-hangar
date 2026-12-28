import type { EarlierOf } from '../../../agent/types.ts';
import { readNewLines } from './lines.ts';

// 別のアカウントへの写し（ownerCopy.ts）の、写されなかった前の部分（docs/design.md の「アカウント」）。
// Claude Code は、最後の圧縮より後だけを新しい本文へ写す。圧縮より前のやりとりは元の本文にだけ残るので、写しと合わせて 1 つの会話として索引に積む。

/** 本文の 1 行。path と offset は、行が実際にある本文のもの。 */
export type RawLine = { rec: unknown; path: string; offset: number; length: number };

type Rec = { uuid?: unknown; forkedFrom?: { sessionId?: unknown; messageUuid?: unknown } | null } | null;

/** 本文を from バイト目から読み、JSON の行にする。読めない行は数えて飛ばす。 */
export function readRawLines(path: string, from: number): { lines: RawLine[]; badLines: number; nextByte: number; reset: boolean } {
  const read = readNewLines(path, from);
  const lines: RawLine[] = [];
  let badLines = 0;
  for (const l of read.lines) {
    try { lines.push({ rec: JSON.parse(l.text), path, offset: l.offset, length: l.length }); } catch { badLines++; }
  }
  return { lines, badLines, nextByte: read.nextByte, reset: read.reset };
}

/**
 * 写し（copy は写しの全部の行）の前の部分を、元の本文から返す。写しでない、元の本文が引けない、境目が見つからないときは空にする。
 * 境目は、写しの最初の行の forkedFrom.messageUuid を持つ元の行である。
 * 圧縮の境目より前の行も一部だけ写されることがあるので、写しに同じ uuid がある行は除く（写しても uuid は変わらない）。
 * 元の本文も写しなら、さらに前をたどる。
 */
export function earlierLines(copy: RawLine[], earlierOf: EarlierOf): RawLine[] {
  const known = new Set<string>();
  const seen = new Set<string>();
  let out: RawLine[] = [];
  let lines = copy;
  for (;;) {
    for (const l of lines) { const id = (l.rec as Rec)?.uuid; if (typeof id === 'string') known.add(id); }
    const fork = lines.map((l) => (l.rec as Rec)?.forkedFrom).find((f) => typeof f?.sessionId === 'string' && typeof f.messageUuid === 'string');
    const path = fork ? earlierOf(fork.sessionId as string) : null;
    if (!fork || path === null || seen.has(path)) return out;
    seen.add(path);
    let source: RawLine[];
    // 元の本文が消えている、読めないときは、写しだけを積む。
    try { source = readRawLines(path, 0).lines; } catch { return out; }
    const cut = source.findIndex((l) => (l.rec as Rec)?.uuid === fork.messageUuid);
    if (cut < 0) return out;
    out = [...source.slice(0, cut).filter((l) => { const id = (l.rec as Rec)?.uuid; return typeof id !== 'string' || !known.has(id); }), ...out];
    lines = source;
  }
}
