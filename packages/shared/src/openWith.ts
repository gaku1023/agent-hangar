/**
 * パスの開き先（拡張子ごと）。会話の本文と端末の中のローカルのパスを、OS の既定のアプリ以外で開くための表である。
 * 表に無い拡張子は OS の既定で開く。値は browser（この PC の既定のブラウザ）だけで、OS の既定は表に書かない。
 * 画面が送るのは名前だけで、ブラウザの場所はサーバがこの PC で特定する。
 */
export const OPEN_WITH_TARGETS = ['browser'] as const;
export type OpenWithTarget = (typeof OPEN_WITH_TARGETS)[number];
/** 鍵は小文字の拡張子（`.pdf`）。 */
export type OpenWithTable = Record<string, OpenWithTarget>;

const EXT_SHAPE = /^\.[a-z0-9][a-z0-9_-]{0,15}$/;

export const isOpenWithExt = (v: unknown): v is string => typeof v === 'string' && EXT_SHAPE.test(v);
export const isOpenWithTarget = (v: unknown): v is OpenWithTarget => (OPEN_WITH_TARGETS as readonly unknown[]).includes(v);

/** 表を読む。形の悪い鍵と知らない値の項目は捨てる。 */
export function openWithOf(v: unknown): OpenWithTable {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: OpenWithTable = {};
  for (const [ext, to] of Object.entries(v)) if (isOpenWithExt(ext) && isOpenWithTarget(to)) out[ext] = to;
  return out;
}

/** 表として全部の項目が正しいか。同期の受け入れで使う。 */
export function isOpenWithTable(v: unknown): v is OpenWithTable {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  return Object.entries(v).every(([ext, to]) => isOpenWithExt(ext) && isOpenWithTarget(to));
}

/** パスの最後の拡張子（小文字）。無ければ null。先頭が点だけのファイル名（.bashrc）は拡張子とみなさない。 */
export function extOfPath(p: string): string | null {
  const base = p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
  const i = base.lastIndexOf('.');
  if (i <= 0 || i === base.length - 1) return null;
  return base.slice(i).toLowerCase();
}

/** 表を引く。無ければ null（OS の既定）。 */
export function openWithFor(table: OpenWithTable, p: string): OpenWithTarget | null {
  const ext = extOfPath(p);
  return ext !== null && Object.hasOwn(table, ext) ? table[ext]! : null;
}
