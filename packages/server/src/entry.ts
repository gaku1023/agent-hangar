import { clearBootError, writeBootError } from './boot/bootError.ts';
import { installShutdown } from './server.ts';

type Started = { close(): Promise<void> };

export type MainDeps = {
  /** サーバを起動する。入口（main.ts）は startServer を渡す。 */
  start: () => Promise<Started>;
  /** hangar の保存先（boot-error.json を置く所）。渡すと、起動する前に古い失敗を消し、起動が転んだら理由を書く。 */
  home?: string;
  /** Tauri などの親の pid。あれば、親が消えたときに自分も終わる。 */
  parentPid?: number;
  /**
   * 閉じたら止める読み口。Windows の Rust 側がつないだ標準入力の管を渡す（HANGAR_STOP_ON_STDIN_END）。
   * Windows には SIGTERM が無いので、Rust 側は管を閉じることで止める合図を送る（apps/desktop/src-tauri/src/server.rs）。
   * 渡さなければ監視しない。端末から起動したサーバの標準入力は端末なので、監視すると Ctrl+D で降りてしまう。
   */
  stdin?: NodeJS.ReadableStream & { unref?: () => void };
  /** 以下は試験が差し替える。既定は process と console である。 */
  exit?: (code: number) => void;
  error?: (e: unknown) => void;
  shutdown?: Parameters<typeof installShutdown>[1];
};

/**
 * サーバのプロセスの入口の本体。起動し、止める受け口を立て、起動が転んだら理由を出して終了コード 1 で終わる。
 * DB の控えが取れないとき（DbBackupError）と、起点より古い版の DB のとき（DbTooOldError）は、ここで文が出てプロセスが止まる。
 * 理由は Rust 側にも渡す。起動する前に前回の boot-error.json を消し、転んだら理由を書いてから終わる（boot/bootError.ts）。
 * 書き込みの失敗は元の失敗を隠さない。
 * main.ts から切り出したのは、この「理由を出して 1 で終わる」を、子プロセスを起動せずに試験で確かめるためである。
 */
export function runMain(d: MainDeps): Promise<void> {
  const exit = d.exit ?? ((code: number) => process.exit(code));
  const error = d.error ?? ((e: unknown) => console.error(e));
  // 前の起動の失敗を残さない。ここで消せば、Rust 側が見るのは今回の失敗だけになる（起動が転ぶ前に落ちたときも、古い理由は読み取らない）。
  if (d.home) clearBootError(d.home);
  const startup = d.start();
  // 受け口は起動の解決を待たずに立てる。
  // /health は listen した時点で 200 を返し、.app はそれを準備完了の合図にしている。
  // 待ってから立てると、その間に到着した SIGTERM が既定の扱いでプロセスを即座に殺し、close() が 1 行も走らない。
  const stop = installShutdown(startup, d.shutdown);
  // 読み口の終わりも、信号と同じく起動の解決を待たずに監視する。起動の途中で閉じられたら、起動が終わってから閉じる。
  // 管が壊れたとき（Rust 側が落ちた）も止める。unref して、この監視だけのためにイベントループを生かさない。
  if (d.stdin) {
    d.stdin.once('end', () => stop('stdin closed'));
    d.stdin.once('error', () => stop('stdin closed'));
    d.stdin.resume();
    d.stdin.unref?.();
  }
  return startup
    .then(() => {
      // Tauri などの親が消えたら自分も終わる。
      const ppid = d.parentPid;
      if (ppid) {
        setInterval(() => { try { process.kill(ppid, 0); } catch { stop('parent gone'); } }, 5000).unref();
      }
    })
    .catch((e: unknown) => {
      error(e);
      if (d.home) writeBootError(d.home, e);
      exit(1);
    });
}
