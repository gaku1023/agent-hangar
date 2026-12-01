import fs from 'node:fs';
import path from 'node:path';
import type { ShellHookDto } from '@agent-hangar/shared';
import { cachedShellProfiles, type ShellProfile } from './powershellProfile.ts';
import { ensureShellScript, type ShellCodexOptions, type ShellOpencodeOptions, shellHookLine, shellHookState, shellInstallCommand, shellKindFor, shellWrapOsSupported, shellWrapSupported, zshrcPath } from './shellHook.ts';
import { which } from './tools.ts';

/**
 * 同梱の hangar。アプリの中では server.mjs の隣の bin/hangar（Windows は bin\hangar.cmd）にある。リポジトリから動かすときは無い。
 * serverDir はサーバの入口のファイルがある場所である。
 */
export function bundledHangarIn(serverDir: string, platform: NodeJS.Platform = process.platform): string | null {
  const p = path.join(serverDir, 'bin', platform === 'win32' ? 'hangar.cmd' : 'hangar');
  return fs.existsSync(p) ? p : null;
}

export type ShellWrapDeps = {
  home: string;
  /** 待ち受けているホストとポート。包みの本体に埋め込む。 */
  host: string; port: number;
  /** いまの tmux のパス。設定は書き替わるので、呼ばれた時点の値を読む。 */
  tmuxPath: () => string | null;
  /** 包みがそのまま渡すサブコマンド。 */
  subcommands: () => readonly string[];
  /** opencode の包み（ベータ）。設定で opencode とコマンドの横取りの両方が入りのときだけ一覧を返し、ほかは null（opencode() を書かない）。渡さなければ書かない。 */
  opencode?: () => ShellOpencodeOptions | null;
  /** codex の包み（ベータ）。設定で Codex とコマンドの横取りの両方が入りのときだけ一覧を返し、ほかは null（codex() を書かない）。渡さなければ書かない。 */
  codex?: () => ShellCodexOptions | null;
  bundledHangar: string | null;
  /** 試験が ~/.zshrc の場所を差し替える口。 */
  zshrc?: () => string;
  /** 試験が PowerShell の profile を差し替える口。Windows だけが使う。 */
  profiles?: () => ShellProfile[];
  /** 動いている OS。試験が差し替える。Windows は PowerShell の包みを作る。 */
  platform?: NodeJS.Platform;
  errorLog?: (...a: unknown[]) => void;
};

/**
 * 外のターミナルで起動した claude を hangar で開けるようにする包みの、サーバの側の持ち場。
 * 包み方の本体は hangar の版と揃える。~/.zshrc の 1 行はこのファイルを読むだけなので、更新はここで行き渡る。
 * 本体には実際に待ち受けているポートと tmux のパスを埋め込むので、listen の後に書き、tmux のパスが変われば書き直す。
 * ~/.zshrc（Windows は PowerShell の profile）は読むだけで、書き換えない。
 */
export function createShellWrap(deps: ShellWrapDeps): { write(): void; installCommand(): string; hook(): ShellHookDto } {
  const platform = deps.platform ?? process.platform;
  const installCommand = (): string => shellInstallCommand({ hangarOnPath: which('hangar'), bundledHangar: deps.bundledHangar, platform });
  const osSupported = shellWrapOsSupported(platform);
  const kind = shellKindFor(platform);
  const profiles = (): ShellProfile[] => (deps.profiles ?? (() => cachedShellProfiles()))();
  return {
    write() {
      if (!osSupported) return;
      try {
        const host = deps.host === '0.0.0.0' || deps.host === '::' ? '127.0.0.1' : deps.host;
        ensureShellScript(deps.home, { url: `http://${host}:${deps.port}`, tokenFile: path.join(deps.home, 'token'), tmuxPath: deps.tmuxPath(), kind, subcommands: deps.subcommands(), opencode: deps.opencode?.() ?? null, codex: deps.codex?.() ?? null });
      } catch (e) {
        (deps.errorLog ?? console.error)('[shell] 包み方の本体を書けませんでした', e instanceof Error ? e.message : e);
      }
    },
    installCommand,
    // 包めるかは tmux を実行できるかで見る。ファイルを見るだけなので、毎回測る。
    // Windows は、PowerShell が 1 つも見つからなければ使えない。profile は 5.1 と 7 の両方で、すべてに行があるときだけ on。
    hook() {
      let shellSupported = shellWrapSupported(deps.tmuxPath(), platform);
      let files: string[];
      if (kind === 'powershell') {
        files = profiles().map((p) => p.file);
        if (files.length === 0) shellSupported = false;
      } else files = [(deps.zshrc ?? zshrcPath)()];
      return { state: shellHookState(files, shellSupported), zshrc: files[0] ?? '', line: shellHookLine(deps.home, undefined, kind), command: installCommand(), osSupported };
    },
  };
}
