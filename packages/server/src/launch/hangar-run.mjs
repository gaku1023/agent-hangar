// agent-hangar: claude を包んで、終了コードと標準エラーをログに残す。hangar-run.sh の Windows 版。
// 使い方: node hangar-run.mjs <logfile> <command> [args...]
// tmux で claude を直に起動すると、異常終了のときの出力がペインごと消える。
// 標準エラーをログに複コピー、終了コードを記録し、異常終了のときは Enter を待ってから閉じる。
// 依存を持たない。hangar が置いた 1 ファイルだけで動く。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [log, ...given] = process.argv.slice(2);
// HANGAR_ARGV_FILE があれば、起動するコマンドと引数は NUL 区切りでそのファイルから読んで消す。
// 長い最初の指示を tmux の引数に入れないためである（launch/command.ts の ARGV_INLINE_MAX）。
const argvFile = process.env.HANGAR_ARGV_FILE;
delete process.env.HANGAR_ARGV_FILE;
let argvMissing = false;
let argv = given;
if (argvFile) {
  try {
    argv = fs.readFileSync(argvFile, 'utf8').split('\0').slice(0, -1);
  } catch {
    argv = [];
  }
  argvMissing = argv.length === 0;
  try { fs.rmSync(argvFile, { force: true }); } catch { /* 残った分は hangar の掃除が消す。 */ }
}
const [cmd, ...args] = argv;
if (!log || (!cmd && !argvMissing)) {
  process.stderr.write('usage: hangar-run.mjs <logfile> <command> [args...]\n');
  process.exit(2);
}

const stamp = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
// ログを書けなくても claude は起動する。書けないことは 1 度だけ画面に出す。
let warned = false;
const cannotLog = (e) => {
  if (warned) return;
  warned = true;
  process.stderr.write(`[agent-hangar] ログを書けません（${e.message}）。このまま続けます。\n`);
};
try { fs.mkdirSync(path.dirname(log), { recursive: true }); } catch (e) { cannotLog(e); }
const append = (text) => {
  try { fs.appendFileSync(log, text); } catch (e) { cannotLog(e); }
};
append(`${stamp()} start pid=${process.pid} cmd=${cmd ?? ''}\n`);

const finish = (code) => {
  append(`${stamp()} exit=${code}\n`);
  if (code === 0) process.exit(0);
  process.stdout.write(`\n[agent-hangar] 終了コード ${code} で終了しました。ログ: ${log}\nEnter でこの画面を閉じます。`);
  process.stdin.resume();
  process.stdin.once('data', () => process.exit(code));
  // 入力が閉じている（つなぐ端末が無い）ときは待たずに終わる。
  process.stdin.once('end', () => process.exit(code));
};

// HANGAR_SECRET_ENV は秘密の環境（opencode の TUI のパスワードなど）を書いた 0600 のファイル。
// 1 行に 1 つの 名前=値 を読んで環境に入れ、起動する前に消す。値を tmux の環境に載せないためである（launch/secretEnv.ts）。
const secretFile = process.env.HANGAR_SECRET_ENV;
delete process.env.HANGAR_SECRET_ENV;
if (secretFile) {
  try {
    for (const line of fs.readFileSync(secretFile, 'utf8').split('\n')) {
      const i = line.indexOf('=');
      if (i > 0) process.env[line.slice(0, i)] = line.slice(i + 1);
    }
  } catch {
    append(`${stamp()} secret env missing\n`);
  }
  try { fs.rmSync(secretFile, { force: true }); } catch { /* 残った分は hangar の掃除が消す。 */ }
}

// HANGAR_UNSET_ENV に ; 区切りで挙げた変数は、claude に渡さない。tmux のセッションはサーバの環境を継ぐので、足さないだけでは外れない（launch/command.ts）。
for (const name of (process.env.HANGAR_UNSET_ENV ?? '').split(';').filter(Boolean)) delete process.env[name];
delete process.env.HANGAR_UNSET_ENV;

// 引数のファイルを読めなければ起動しない。引数の欠けたエージェントを起動すると、指示の無い会話が始まって気づきにくい。
if (argvMissing) {
  append(`${stamp()} argv file missing\n`);
  process.stderr.write('[agent-hangar] 起動の引数のファイルを読めませんでした。\n');
  finish(127);
} else {
  // 標準入力と標準出力は端末をそのまま渡す。標準エラーだけ受け取って、画面とログの両方へ流す。
  const child = spawn(cmd, args, { stdio: ['inherit', 'inherit', 'pipe'], windowsHide: false });
  child.stderr.on('data', (d) => {
    process.stderr.write(d);
    append(d);
  });
  child.on('error', (e) => {
    append(`${stamp()} spawn failed: ${e.message}\n`);
    process.stderr.write(`[agent-hangar] 起動できませんでした: ${e.message}\n`);
    finish(127);
  });
  child.on('close', (code, signal) => finish(code ?? (signal ? 1 : 0)));
  // Ctrl+C は子が受けて自分で終わる。包みが先に死ぬと終了コードを記録できない。
  process.on('SIGINT', () => {});
}
