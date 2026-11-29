import { ARGV_FILE_VAR, SECRET_ENV_VAR } from './secretEnv.ts';

// tmux のセッションの中で起動するコマンドの組み立て。OS で変わるのは、包みの起動方法と、シェルのタブの中身である。

/**
 * claude を包みで起動するコマンドと、セッションに足す環境変数。
 * macOS と Linux は bash の包み。プロセス置換を使うので sh ではなく bash で起動し、HANGAR_RUN_ID は env コマンドで渡す。
 * Windows は Node の包み。ペインの中の PATH に頼らないよう、サーバを動かしている Node の絶対パスで起動し、HANGAR_RUN_ID はセッションの環境で渡す。
 * unset は claude に渡さない変数の名前（Claude Code の印など。launch/env.ts の RUN_DROPPED_ENV）。
 * tmux の新しいセッションは、tmux サーバを起動したシェルの環境を継ぐので、足さないだけでは外れない。
 * macOS と Linux は env -u で外し、Windows は名前を HANGAR_UNSET_ENV で包みに渡して、包みが起動する前に消す（hangar-run.mjs）。
 * secretEnvFile は秘密の環境を書いた 0600 のファイル（launch/secretEnv.ts）。場所だけを HANGAR_SECRET_ENV で包みに渡し、包みが読んで消す。
 * 値そのものは argv にも tmux のセッションの環境にも載せない。
 */
export function runCommand(o: { runId: string; wrapper: string; log: string; command: string[]; platform?: NodeJS.Platform; node?: string; unset?: readonly string[]; secretEnvFile?: string; argvFile?: string }): { command: string[]; env: Record<string, string> } {
  const unset = o.unset ?? [];
  const secret: Record<string, string> = {
    ...(o.secretEnvFile ? { [SECRET_ENV_VAR]: o.secretEnvFile } : {}),
    ...(o.argvFile ? { [ARGV_FILE_VAR]: o.argvFile } : {}),
  };
  // argvFile があれば、エージェントの引数は包みがそのファイルから読む。ここには並べない。
  const agent = o.argvFile ? [] : o.command;
  if ((o.platform ?? process.platform) === 'win32') {
    return { command: [o.node ?? process.execPath, o.wrapper, o.log, ...agent], env: { HANGAR_RUN_ID: o.runId, ...(unset.length > 0 ? { HANGAR_UNSET_ENV: unset.join(';') } : {}), ...secret } };
  }
  return { command: ['env', ...unset.flatMap((n) => ['-u', n]), `HANGAR_RUN_ID=${o.runId}`, ...Object.entries(secret).map(([k, v]) => `${k}=${v}`), 'bash', o.wrapper, o.log, ...agent], env: {} };
}

/**
 * tmux のコマンドに引数を並べてよい長さの上限（UTF-8 のバイト）。
 * tmux のクライアントからサーバへ送る 1 通は約 16KB（MAX_IMSGSIZE）で、コマンドのほかに作業の場所と -e の環境も同じ 1 通に入る。
 * 注入の文を含む Claude のいつもの起動は 7KB ほどなので、それは今までどおり並べ、残りの 8KB を環境と作業の場所に空けておく。
 * 最初の指示や注入の文で超えると、tmux は「command too long」で断る（#817）。
 * これを超える起動は、エージェントの引数をファイルに書いて包みに読ませる（launch/secretEnv.ts の writeArgvFile）。
 */
export const ARGV_INLINE_MAX = 8192;

/** コマンドの長さ。UTF-8 のバイトに、引数の区切りを 1 つずつ足す。 */
export function commandBytes(command: readonly string[]): number {
  return command.reduce((n, a) => n + Buffer.byteLength(a, 'utf8') + 1, 0);
}

/**
 * シェルのタブで起動するコマンド。
 * macOS と Linux は利用者のログインシェル。Windows は PowerShell で、Git Bash が立てる SHELL は見ない。
 * unset はシェルに渡さない変数の名前。タブも tmux サーバの環境を継ぐので、macOS と Linux は env -u で外してからシェルを起動する。
 * Windows は PowerShell の前に置ける env コマンドが無いので外さない（claude の run は包みが外す）。
 */
export function shellTabCommand(o: { shell?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; unset?: readonly string[]; then?: readonly string[] } = {}): string[] {
  const env = o.env ?? process.env;
  // then は、シェルより先に起動するコマンド（任意のエディタの「シェルタブで開く」）。閉じたらそのシェルに戻す。
  const then = o.then ?? [];
  if ((o.platform ?? process.platform) === 'win32') {
    const ps = o.shell ?? 'powershell.exe';
    return then.length > 0 ? [ps, '-NoLogo', '-NoExit', '-Command', `& ${then.map(psQuote).join(' ')}`] : [ps, '-NoLogo'];
  }
  const unset = o.unset ?? [];
  const shell = o.shell ?? env.SHELL ?? '/bin/zsh';
  const head = [...(unset.length > 0 ? ['env', ...unset.flatMap((n) => ['-u', n])] : []), shell, '-l'];
  return then.length > 0 ? [...head, '-c', `${then.map(shQuote).join(' ')}; exec ${shQuote(shell)} -l`] : head;
}

/** sh の単一引用。 */
const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
/** PowerShell の単一引用。中の ' は 2 つ重ねる。 */
const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;
