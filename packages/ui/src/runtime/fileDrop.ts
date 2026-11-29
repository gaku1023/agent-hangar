import { quotePath } from '@agent-hangar/shared';

/** パスの囲み方は shared にある（スマホの起動を受けるサーバと同じ規則）。既存の呼び出しのために、ここからも出す。 */
export { quotePath };

/**
 * Hangar.app の Rust 側から到着する、ファイルを落とした知らせ（`hangar:drop`）。
 * Rust 側は落とされたファイルを `~/.agent-hangar/drops/` にコピーし、コピー先のパスと落とした位置（CSS の px）を送ってくる。
 * 撮影直後のスクリーンショットは保護された一時フォルダにあり、落とした先のアプリにしか読めないので、コピー先を渡す。
 */
export const FILE_DROP_EVENT = 'hangar:drop';

/** Hangar.app の Rust 側から到着する、ファイルをウィンドウの上で運んでいる知らせ。detail は位置（CSS の px）で、ウィンドウから出たら null。 */
export const FILE_DRAG_EVENT = 'hangar:drag';

/** 運んでいる位置の形を確かめる。出たとき（null）と形の合わないものは null。 */
export function parseDrag(detail: unknown): { x: number; y: number } | null {
  if (typeof detail !== 'object' || detail === null) return null;
  const d = detail as { x?: unknown; y?: unknown };
  if (typeof d.x !== 'number' || typeof d.y !== 'number' || !Number.isFinite(d.x) || !Number.isFinite(d.y)) return null;
  return { x: d.x, y: d.y };
}

export type Drop = { paths: string[]; x: number; y: number };

/** Rust 側の知らせの形を確かめる。形の合わないものは null（欄からも端末からも無視する）。 */
export function parseDrop(detail: unknown): Drop | null {
  if (typeof detail !== 'object' || detail === null) return null;
  const d = detail as { paths?: unknown; x?: unknown; y?: unknown };
  if (!Array.isArray(d.paths) || d.paths.length === 0 || !d.paths.every((p) => typeof p === 'string' && p !== '')) return null;
  if (typeof d.x !== 'number' || typeof d.y !== 'number' || !Number.isFinite(d.x) || !Number.isFinite(d.y)) return null;
  return { paths: d.paths as string[], x: d.x, y: d.y };
}

/** 端末にファイルを落としたときと同じく、パスを空白で区切って末尾に空白を 1 つ付ける。 */
export function dropText(paths: string[]): string {
  return `${paths.map(quotePath).join(' ')} `;
}

/** 落とした位置にある端末へパスを貼り付ける。端末の外に落としたときは何もしない。 */
export function handleFileDrop(detail: unknown, deps: { hit: (x: number, y: number) => Element | null; paste: (tabId: string, text: string) => void; focus: (tabId: string) => void }): boolean {
  const d = parseDrop(detail);
  if (!d) return false;
  const tabId = deps.hit(d.x, d.y)?.closest<HTMLElement>('.term-host')?.dataset.tab;
  if (!tabId) return false;
  deps.paste(tabId, dropText(d.paths));
  deps.focus(tabId);
  return true;
}
