// Windows で、外のアプリ（ターミナル、エディタ、ブラウザ）を Hangar のジョブの外で起こす。
//
// Windows の Rust 側は、サーバとその孫をジョブオブジェクトに入れ、Hangar を閉じるとジョブごと止める（apps/desktop/src-tauri/src/winjob.rs）。
// サーバがそのまま起こしたものはジョブに入るので、Hangar を閉じると、開いた Windows Terminal や VS Code のウィンドウまで止まる。
// Node は子を起こすときに CREATE_BREAKAWAY_FROM_JOB を付けられない。
// そこで Rust 側の実行ファイルを起こし役にする。Rust 側は `--hangar-breakaway <起こすもの> <引数の 1 行>` で起こされると、ウィンドウを出さずに、
// 印を付けて子を起こし、子の終わりを待ってその終了コードで降りる（src-tauri/src/breakaway.rs）。
// 起こされた子とその子孫はジョブの外にいるので、Hangar を閉じても残る（macOS の open で開いたアプリと同じ）。
import type { Exec } from './open.ts';

/** Rust 側が起こし役として振る舞う印。正本は src-tauri/src/breakaway.rs の FLAG で、一致は試験で縛る。 */
export const BREAKAWAY_FLAG = '--hangar-breakaway';

/**
 * Windows の規則（CommandLineToArgvW と MSVC の C 実行時）で読み戻せるように 1 つの語を引用する。
 * Node（libuv の quote_cmd_arg）と同じ規則である。空白も引用符も無ければそのまま、空なら ""。
 * 引用するときは、" の前の \ と、末尾の \ を倍にし、" を \" にする。
 */
export function quoteWindowsArg(arg: string): string {
  if (arg === '') return '""';
  if (!/[\s"]/.test(arg)) return arg;
  let out = '"';
  let slashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      slashes++;
      continue;
    }
    if (ch === '"') {
      out += '\\'.repeat(slashes * 2 + 1) + '"';
    } else {
      out += '\\'.repeat(slashes) + ch;
    }
    slashes = 0;
  }
  return `${out}${'\\'.repeat(slashes * 2)}"`;
}

/**
 * Exec を、Rust 側の起こし役越しに起こす形へ包む。
 * 起こし役は受け取った 1 行を、起こすものの名前の後ろにそのまま付けて CreateProcess に渡す。
 * なので、引数の引用はここで Node と同じに済ませる。
 * - verbatim：cmd.exe へ自前で組んだ 1 行なので、引用せずに並べる（Node の windowsVerbatimArguments と同じ）。
 * - shell：Node と同じく `cmd.exe /d /s /c "<コマンドと引数を空白でつないだもの>"` に組み直す。
 * 起こし役の終了コードは子の終了コードなので、結果はそのまま返す。
 * 起こし役へは timeoutMs と untilExit だけを渡す（verbatim と shell は 1 行に組み込み済み）。
 *
 * 起こし役そのものを起こせなかったら（Smart App Control が署名の無い Rust 側を止めたときなど、#615）、同じ呼び出しを直に起こす。
 * 直に起こしたアプリはジョブの中にいるので、Hangar を閉じると一緒に止まるが、開けないよりはよい。
 * 止められるたびに Windows セキュリティの通知が出るので、一度起こせなかった起こし役は、このサーバが動いている間はもう試さない。
 */
export function breakawayExec(inner: Exec, launcher: string, o: { comspec?: string; onLauncherFailed?: (reason: string) => void } = {}): Exec {
  let usable = true;
  return async (cmd, args, opts) => {
    if (!usable) return inner(cmd, args, opts);
    let file = cmd;
    let line: string;
    if (opts?.shell) {
      file = o.comspec ?? process.env.ComSpec ?? 'cmd.exe';
      line = `/d /s /c "${[cmd, ...args].join(' ')}"`;
    } else if (opts?.verbatim) {
      line = args.join(' ');
    } else {
      line = args.map(quoteWindowsArg).join(' ');
    }
    // 起こし役は子の終わりを待って降りるが、子が起こしたウィンドウは起こし役の管も受け継ぐ。untilExit も起こし役の呼び出しへ渡す。
    const outer = { ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}), ...(opts?.untilExit ? { untilExit: true } : {}) };
    const r = await inner(launcher, [BREAKAWAY_FLAG, file, line], Object.keys(outer).length === 0 ? undefined : outer);
    if (r.spawnError === undefined) return r;
    usable = false;
    o.onLauncherFailed?.(r.spawnError);
    return inner(cmd, args, opts);
  };
}
