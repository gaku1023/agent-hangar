import fs from 'node:fs';
import path from 'node:path';
import type { LocalPathKind, LocalPathOpenMode } from '@agent-hangar/shared';

/**
 * 返答の本文に出たローカルのパスを、この PC で確かめる。
 * 画面は本文から形だけでパスの候補を拾い（presenters/markdown.ts）、ここで存在を確かめたものだけをリンクにする。
 * 候補の後ろに日本語の文字が続いて切れ目が分からないときは（`…/本番_v1/にあります`）、存在する中でいちばん長い先頭を採る。
 */

/** 押すとプログラムが走るファイルの拡張子。開く前に画面が確かめる。.app は macOS ではフォルダだが、開くと起動する。 */
const EXEC_EXT = new Set(['.app', '.command', '.sh', '.bash', '.zsh', '.tool', '.workflow', '.terminal', '.scpt', '.applescript', '.jar', '.pkg', '.exe', '.bat', '.cmd', '.com', '.ps1', '.vbs', '.msi', '.lnk', '.desktop', '.appimage', '.run']);
const PAGE_EXT = new Set(['.html', '.htm', '.xhtml', '.svg', '.pdf']);
/** 最後の区切りから後ろを、1 文字ずつ削って試す上限。長い日本語の続きでも stat の回数を抑える。 */
const MAX_TRIM = 80;
/** 1 回に確かめる候補の数と、1 つの長さの上限。 */
export const LOCAL_PATHS_MAX = 200;
export const LOCAL_PATH_LEN_MAX = 1024;

export type StatFn = (p: string) => fs.Stats | undefined;
const defaultStat: StatFn = (p) => fs.statSync(p, { throwIfNoEntry: false });

/** `~/` を家に、それ以外はそのまま。絶対パスでなければ null。 */
export function expandLocalPath(raw: string, home: string, platform: NodeJS.Platform = process.platform): string | null {
  if (raw === '~' || raw.startsWith('~/') || (platform === 'win32' && raw.startsWith('~\\'))) return path.join(home, raw.slice(1));
  if (platform === 'win32') return /^[A-Za-z]:[\\/]/.test(raw) ? raw : null;
  return raw.startsWith('/') ? raw : null;
}

export function kindOf(target: string, st: fs.Stats, platform: NodeJS.Platform = process.platform): LocalPathKind {
  const ext = path.extname(target.replace(/[\\/]+$/, '')).toLowerCase();
  if (EXEC_EXT.has(ext)) return 'exec';
  if (st.isDirectory()) return 'dir';
  if (platform !== 'win32' && (st.mode & 0o111) !== 0 && ext === '') return 'exec';
  return PAGE_EXT.has(ext) ? 'page' : 'file';
}

/** 候補 raw を確かめる。存在する先頭の長さ（raw の中の文字数）と種類。どこも無ければ null。 */
export function resolveLocalPath(raw: string, o: { home: string; platform?: NodeJS.Platform; stat?: StatFn }): { length: number; kind: LocalPathKind } | null {
  const platform = o.platform ?? process.platform;
  const stat = o.stat ?? defaultStat;
  const sep = platform === 'win32' ? /[\\/]/ : /\//;
  let lastSep = -1;
  for (let i = raw.length - 1; i >= 0; i--) if (sep.test(raw[i]!)) { if (i < raw.length - 1) { lastSep = i; break; } }
  const floor = Math.max(lastSep + 1, raw.length - MAX_TRIM);
  for (let n = raw.length; n >= floor && n > 1; n--) {
    const cand = raw.slice(0, n);
    const target = expandLocalPath(cand, o.home, platform);
    if (target === null) return null;
    const st = stat(target);
    if (st) return { length: n, kind: kindOf(target, st, platform) };
  }
  return null;
}

/** 開くコマンド。どれもシェルを通さず、パスを 1 つの引数として渡す。 */
export function openPathCommand(target: string, mode: LocalPathOpenMode, platform: NodeJS.Platform = process.platform): { file: string; args: string[] } {
  if (platform === 'darwin') return mode === 'reveal' ? { file: 'open', args: ['-R', target] } : { file: 'open', args: [target] };
  if (platform === 'win32') return mode === 'reveal' ? { file: 'explorer.exe', args: [`/select,${target}`] } : { file: 'explorer.exe', args: [target] };
  return { file: 'xdg-open', args: [mode === 'reveal' ? path.dirname(target.replace(/\/+$/, '')) : target] };
}
