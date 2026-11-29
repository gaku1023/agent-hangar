import os from 'node:os';
import path from 'node:path';
import type { Settings } from './paths.ts';
import { findInDirs, knownDirs, MUX_NAMES, resolveCodexNpmShim, resolveNpmExeShim, splitPathEnv } from '../platform/exec.ts';

/** PATH を読む。Windows の環境変数は大文字小文字を区別しないが、試験が渡す素のオブジェクトは区別する。 */
const pathOf = (env: NodeJS.ProcessEnv): string | undefined => env.PATH ?? env.Path;

/**
 * PATH だけからコマンドの絶対パスを探す。
 * 名前だけの設定（tmux など）は、起動のときに子プロセスが PATH から探すので、確かめるときも同じ所だけを見る。
 */
export function findOnPath(cmd: string, pathEnv: string | undefined = pathOf(process.env)): string | null {
  return findInDirs(cmd, splitPathEnv(pathEnv));
}

/**
 * 子プロセスを起動せずにコマンドの絶対パスを探す。
 * macOS の .app を Finder から起動すると PATH は `/usr/bin:/bin:/usr/sbin:/sbin` だけになるので、既知のインストール先も自分で見に行く。
 */
export function which(cmd: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return findInDirs(cmd, [...splitPathEnv(pathOf(env)), ...knownDirs(env)], env);
}

/**
 * 設定の codexPath と opencodePath。設定にあれば、findCodex と findOpencode は探さずにこれを返す（claudePath と同じく、利用者が決めた場所を優先する）。
 * 探す側は設定を持たない関数なので、設定を読んだ時と書き替えた時に、ここへ写す。空と null は「探す」に戻す。
 */
let binPaths: { codexPath?: string; opencodePath?: string } = {};
export function setAgentBinPaths(s: Pick<Settings, 'codexPath' | 'opencodePath'>): void {
  const clean = (v: string | null | undefined): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
  binPaths = { codexPath: clean(s.codexPath), opencodePath: clean(s.opencodePath) };
}

/**
 * opencode を探す（ベータ）。PATH の次に公式の install のスクリプトのインストール先（~/.opencode/bin）を見て、最後に既知のインストール先を見る。
 * スクリプトはシェルの rc で PATH の先頭に足すだけなので、Finder から起動した .app の PATH には入らない。
 * スクリプトで入れた人のシェルでは Homebrew より先に引かれるので、既知のインストール先（/opt/homebrew/bin など）より前に置く。
 * 設定には場所を埋めない。見つけた場所は、版を読むたびと起動のたびにこれで引き直す。
 * Windows で npm の .cmd の包みを見つけたら、包みが指す .exe を返す（platform/exec.ts の resolveNpmExeShim）。
 */
export function findOpencode(env: NodeJS.ProcessEnv = process.env): string | null {
  if (binPaths.opencodePath) return binPaths.opencodePath;
  const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) ?? os.homedir();
  const found = findInDirs('opencode', [...splitPathEnv(pathOf(env)), path.join(home, '.opencode', 'bin'), ...knownDirs(env)], env);
  // Windows で npm で入れた opencode は、PATH に opencode.cmd（npm の包み）が置かれる。包みが指す opencode.exe を直に起動する。
  return found === null ? null : resolveNpmExeShim(found);
}

/**
 * codex を探す（ベータ）。PATH と既知のインストール先だけを見る。ChatGPT.app の同梱の codex は使わない（版が利用者の入れたものと別で、hangar の確かめた版を持てないため）。
 * 設定には場所を埋めない。見つけた場所は、版を読むたびと起動のたびにこれで引き直す。
 * Windows で npm で入れた Codex の codex.cmd は node のスクリプトを指すので、本体の codex.exe へ読み替える（platform/exec.ts の resolveCodexNpmShim）。
 */
export function findCodex(env: NodeJS.ProcessEnv = process.env): string | null {
  if (binPaths.codexPath) return binPaths.codexPath;
  const found = which('codex', env);
  return found === null ? null : resolveCodexNpmShim(resolveNpmExeShim(found));
}

/** tmux の役を担うツールを探す。Windows では psmux を先に見る。 */
export function whichMux(whichFn: (cmd: string) => string | null = which): string | null {
  for (const name of MUX_NAMES()) {
    const found = whichFn(name);
    if (found) return found;
  }
  return null;
}

/**
 * 設定に無いツールのパスを探して埋める。既に入っている値は変えない。
 * 探すのは最初の一度だけにする。毎回埋め直すと、利用者が Settings で空にした tmuxPath が
 * 次の起動で which の結果に戻ってしまい、「tmux を使わない」設定が固定できない。
 *
 * 後から足した項目は `toolsResolved` では止めない。
 * 既に使っている settings.json には `toolsResolved: true` が入っているので、
 * 一括で止めると新しい項目が永久に埋まらないからである。
 * 「まだ探していない」は項目が無いこと（undefined）で表し、
 * 利用者が Settings で空にした null とは区別する。
 */
export function resolveToolPaths(s: Settings, whichFn: (cmd: string) => string | null = which): Settings {
  const claudePath = s.claudePath === undefined ? whichFn('claude') : s.claudePath;
  if (s.toolsResolved) return s.claudePath === undefined ? { ...s, claudePath } : s;
  // エディタは設定に場所を埋めない。開くたびに表の場所から探す（external/editors.ts）。
  return { ...s, tmuxPath: s.tmuxPath ?? whichMux(whichFn), claudePath, toolsResolved: true };
}
