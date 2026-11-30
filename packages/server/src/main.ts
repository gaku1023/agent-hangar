import { hangarHome } from './config/paths.ts';
import { runMain } from './entry.ts';
import { takeServerEnv } from './launch/env.ts';
import { startServer } from './server.ts';

// 受け渡しの値を読んでから、受け継いだ Claude Code の印と hangar の受け渡しの変数を自分の環境から消す（launch/env.ts）。
// ほかの何よりも先に行う。サーバが起動する tmux サーバと claude は、この環境を継ぐ。
const handoff = takeServerEnv();
// 止める受け口、親の監視、起動が転んだときの終わり方は entry.ts の runMain にある。
// Windows の Rust 側は標準入力の管を閉じて止める合図を送る。そのときだけ、標準入力の終わりを監視する。
void runMain({
  start: () => startServer({ port: handoff.port, uiDist: handoff.uiDist, launcher: handoff.launcher, profileBoot: true }),
  parentPid: handoff.parentPid,
  home: hangarHome(),
  stdin: handoff.stopOnStdinEnd ? process.stdin : undefined,
});
