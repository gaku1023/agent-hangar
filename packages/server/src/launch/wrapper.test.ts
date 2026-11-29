import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readArgs, writeFakeClaude } from '../../test/fake-claude.ts';
import { TMUX, removeTestSocket, testSocketPath, waitFor } from '../../test/tmux.ts';
import { which } from '../config/tools.ts';
import { Tmux } from '../tmux/tmux.ts';
import { ensureWrapperScript, MAX_RUN_LOGS, pruneRunLogs, runLogPath, wrapperScript, wrapperScriptWin } from './wrapper.ts';
import { expectMode, posixDescribe, posixIt } from '../../test/platform.ts';
import { writeArgvFile, writeSecretEnv } from './secretEnv.ts';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-wrap-'));
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('ensureWrapperScript', () => {
  // Windows では hangar-run.mjs を置く（下の ensureWrapperScript（Windows）が見る）。
  posixIt('bin/hangar-run.sh を実行可能で書き、同じ内容なら書き直さない', () => {
    const p = ensureWrapperScript(home);
    expect(p).toBe(path.join(home, 'bin', 'hangar-run.sh'));
    expectMode(p, 0o755);
    expect(fs.readFileSync(p, 'utf8')).toBe(wrapperScript());
    const before = fs.statSync(p).mtimeMs;
    ensureWrapperScript(home);
    expect(fs.statSync(p).mtimeMs).toBe(before);
    expect(runLogPath(home, 'r1')).toBe(path.join(home, 'logs', 'run-r1.log'));
  });

  posixIt('中身が変わったときは、別のファイルに書いてから rename で入れ替える', () => {
    // bash はスクリプトを読みながら走る。走っている run の包みをその場で書き換えると、claude が終わったあと
    // 残りを新しい中身の途中から読み、構文の誤りで落ちる（exit= も残らない）。rename なら古い中身を最後まで読める。
    const p = ensureWrapperScript(home);
    fs.writeFileSync(p, '#!/usr/bin/env bash\n# 古い版\n');
    const before = fs.statSync(p).ino;
    ensureWrapperScript(home);
    expect(fs.statSync(p).ino).not.toBe(before);
    expect(fs.readFileSync(p, 'utf8')).toBe(wrapperScript());
    expectMode(p, 0o755);
    // 書きかけの一時ファイルを残さない。
    expect(fs.readdirSync(path.dirname(p))).toEqual(['hangar-run.sh']);
  });
});

describe('pruneRunLogs', () => {
  const logs = () => path.join(home, 'logs');
  /** run-<id>.log を、番号が大きいほど新しい日時で置く。 */
  const writeLog = (runId: string, mtime: number) => {
    fs.mkdirSync(logs(), { recursive: true });
    const f = runLogPath(home, runId);
    fs.writeFileSync(f, 'x');
    fs.utimesSync(f, mtime, mtime);
    return f;
  };

  it('新しいものから上限の件数だけ残し、古いものを落とす', () => {
    for (let i = 0; i < 5; i++) writeLog(`r${i}`, 1000 + i);
    expect(pruneRunLogs(home, [], 3).sort()).toEqual(['run-r0.log', 'run-r1.log']);
    expect(fs.readdirSync(logs()).sort()).toEqual(['run-r2.log', 'run-r3.log', 'run-r4.log']);
    // 上限に足りていれば何も消さない。
    expect(pruneRunLogs(home, [], 3)).toEqual([]);
  });

  it('動いている run のログは、いくら古くても残す', () => {
    // ここで消すと、走っている claude が書き込んでいるログが途中で消える。
    writeLog('alive', 1);
    for (let i = 0; i < 4; i++) writeLog(`r${i}`, 1000 + i);
    expect(pruneRunLogs(home, ['alive'], 2).sort()).toEqual(['run-r0.log', 'run-r1.log']);
    expect(fs.readdirSync(logs()).sort()).toEqual(['run-alive.log', 'run-r2.log', 'run-r3.log']);
  });

  it('run のログでないファイルには触らず、ログのディレクトリが無くても投げない', () => {
    expect(pruneRunLogs(home, [], 1)).toEqual([]);
    fs.mkdirSync(logs(), { recursive: true });
    fs.writeFileSync(path.join(logs(), 'notes.txt'), 'x');
    fs.mkdirSync(path.join(logs(), 'run-dir.log'));
    writeLog('r1', 1000);
    writeLog('r2', 2000);
    expect(pruneRunLogs(home, [], 1)).toEqual(['run-r1.log']);
    expect(fs.readdirSync(logs()).sort()).toEqual(['notes.txt', 'run-dir.log', 'run-r2.log']);
  });

  it('既定の上限は 1 件以上である', () => {
    expect(MAX_RUN_LOGS).toBeGreaterThan(0);
  });
});

// hangar-run.sh は macOS と Linux の包み。Windows の包みは hangar-run.mjs の試験が見る。
posixDescribe('ラッパーの引用（bash を直接呼ぶ）', () => {
  it('空白と引用符を含むログのパスとコマンドの引数を、そのまま渡す', () => {
    // 引用が抜けると、ログは別々のファイルに散り、引数は単語に割れて claude に到達する。
    const wrapper = ensureWrapperScript(home);
    const log = path.join(home, 'ログ の ディレクトリ', 'run "x" it\'s.log');
    const fake = writeFakeClaude(home, { sleepSec: 0, exitCode: 0 });
    const args = ['a b', "it's", '"quoted"', '$HOME', '*', 'tab\there'];
    const r = spawnSync('bash', [wrapper, log, fake.bin, ...args], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    // 記録された最後の要素は HANGAR_RUN_ID（ここでは未設定なので空）である。
    expect(readArgs(fake.argsFile).slice(0, -1)).toEqual(args);
    expect(fs.existsSync(log)).toBe(true);
    const body = fs.readFileSync(log, 'utf8');
    expect(body).toContain(`cmd=${fake.bin}`);
    expect(body).toMatch(/exit=0/);
    // ログのディレクトリが単語に割れていれば、別の名前のファイルが増える。
    expect(fs.readdirSync(path.dirname(log))).toEqual([path.basename(log)]);
  });

  it('空白を含むログのパスでも、標準エラーを 1 つのファイルに複写する', async () => {
    const wrapper = ensureWrapperScript(home);
    const log = path.join(home, 'ログ dir', 'run 1.log');
    const r = spawnSync('bash', [wrapper, log, 'sh', '-c', 'echo "駄目でした" >&2; exit 0'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    // bash は tee が書き終えるのを待つが、待つのは 2 秒までなので、ここでも待つ。
    await waitFor(() => fs.readFileSync(log, 'utf8').includes('駄目でした'));
  });

  // 秘密（opencode の TUI のパスワード）は argv にも tmux の環境にも載せず、0600 のファイルから包みが読む（launch/secretEnv.ts）。
  it('HANGAR_SECRET_ENV のファイルを読んで環境に入れ、起動する前に消し、HANGAR_SECRET_ENV そのものは渡さない', () => {
    const wrapper = ensureWrapperScript(home);
    const file = writeSecretEnv(home, 'r1', { OPENCODE_PASSWORD: "p a$s 'q' \"w\" =x", OTHER: '' });
    const log = runLogPath(home, 'r1');
    const script = `printf '%s|%s|%s|' "$OPENCODE_PASSWORD" "\${OTHER-unset}" "\${HANGAR_SECRET_ENV-unset}"; [ -e ${JSON.stringify(file)} ] && printf exists || printf gone`;
    const r = spawnSync('env', [`HANGAR_SECRET_ENV=${file}`, 'bash', wrapper, log, 'sh', '-c', script], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("p a$s 'q' \"w\" =x||unset|gone");
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(log, 'utf8')).not.toContain('p a$s');
  });

  it('HANGAR_SECRET_ENV のファイルが無くても、コマンドは起動し、そのことをログに残す', () => {
    const wrapper = ensureWrapperScript(home);
    const log = runLogPath(home, 'r2');
    const r = spawnSync('env', [`HANGAR_SECRET_ENV=${path.join(home, 'run-env', 'none.env')}`, 'bash', wrapper, log, 'sh', '-c', 'printf "%s" "${HANGAR_SECRET_ENV-unset}"'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('unset');
    expect(fs.readFileSync(log, 'utf8')).toContain('secret env missing');
  });

  // 長い最初の指示は tmux の引数に入れず、ファイルから包みが読む（#817）。
  it('HANGAR_ARGV_FILE のファイルから引数を読んで起動し、ファイルを消し、HANGAR_ARGV_FILE そのものは渡さない', () => {
    const wrapper = ensureWrapperScript(home);
    const long = 'あ'.repeat(8000);
    const args = ['sh', '-c', 'printf "%s|" "$@" "${HANGAR_ARGV_FILE-unset}"', 'x', "1 行目\n2 行目 'q' \"w\" $HOME", '', long];
    const file = writeArgvFile(home, 'ra', args);
    const log = runLogPath(home, 'ra');
    const r = spawnSync('env', [`HANGAR_ARGV_FILE=${file}`, 'bash', wrapper, log], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`1 行目\n2 行目 'q' "w" $HOME||${long}|unset|`);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(log, 'utf8')).toMatch(/start pid=\d+ cmd=sh$/m);
  });

  it('HANGAR_ARGV_FILE のファイルが無ければ、起動せずに 127 で終わり、そのことをログに残す', () => {
    const wrapper = ensureWrapperScript(home);
    const log = runLogPath(home, 'rb');
    const r = spawnSync('env', [`HANGAR_ARGV_FILE=${path.join(home, 'run-env', 'none.argv')}`, 'bash', wrapper, log], { encoding: 'utf8', input: '\n' });
    expect(r.status).toBe(127);
    expect(fs.readFileSync(log, 'utf8')).toContain('argv file missing');
    expect(fs.readFileSync(log, 'utf8')).toMatch(/exit=127$/m);
  });

  it('HANGAR_SECRET_ENV が無ければ、今までどおり何も足さない', () => {
    const wrapper = ensureWrapperScript(home);
    const log = runLogPath(home, 'r3');
    const env = { ...process.env };
    delete env.OPENCODE_PASSWORD;
    delete env.HANGAR_SECRET_ENV;
    const r = spawnSync('bash', [wrapper, log, 'sh', '-c', 'printf "%s" "${OPENCODE_PASSWORD-unset}"'], { encoding: 'utf8', env });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('unset');
    expect(fs.readFileSync(log, 'utf8')).not.toContain('secret env');
  });
});

describe.skipIf(!TMUX)('ラッパー（tmux 上）', () => {
  const socketPath = testSocketPath();
  const tmux = new Tmux({ tmuxPath: TMUX ?? 'tmux', socketPath });
  afterAll(() => {
    tmux.killServer();
    removeTestSocket(socketPath);
  });

  it('正常終了ではすぐ閉じ、ログに exit=0 と引数が残る', async () => {
    const wrapper = ensureWrapperScript(home);
    const fake = writeFakeClaude(home, { sleepSec: 0, exitCode: 0 });
    const log = runLogPath(home, 'ok');
    tmux.newSession({
      name: 'hangar-wrap-ok',
      cwd: home,
      command: ['env', 'HANGAR_RUN_ID=ok', 'bash', wrapper, log, fake.bin, '--session-id', 'u1', 'prompt'],
    });
    await waitFor(() => !tmux.hasSession('hangar-wrap-ok'));
    expect(fs.readFileSync(log, 'utf8')).toMatch(/exit=0/);
    // 偽の claude は引数と HANGAR_RUN_ID を NUL 区切りで記録し、readArgs が配列に戻す。
    expect(readArgs(fake.argsFile)).toEqual(['--session-id', 'u1', 'prompt', 'ok']);
  });

  it('異常終了では Enter を待ってから閉じる', async () => {
    const wrapper = ensureWrapperScript(home);
    const fake = writeFakeClaude(home, { sleepSec: 0, exitCode: 3 });
    const log = runLogPath(home, 'bad');
    tmux.newSession({ name: 'hangar-wrap-bad', cwd: home, command: ['bash', wrapper, log, fake.bin] });
    await waitFor(() => fs.existsSync(log) && /exit=3/.test(fs.readFileSync(log, 'utf8')));
    expect(tmux.hasSession('hangar-wrap-bad')).toBe(true);
    tmux.sendKeys('hangar-wrap-bad', 'Enter');
    await waitFor(() => !tmux.hasSession('hangar-wrap-bad'));
  });

  it('標準エラーをログに複写する', async () => {
    const wrapper = ensureWrapperScript(home);
    const log = runLogPath(home, 'err');
    tmux.newSession({
      name: 'hangar-wrap-err',
      cwd: home,
      command: ['bash', wrapper, log, 'sh', '-c', 'echo oops >&2; exit 0'],
    });
    await waitFor(() => !tmux.hasSession('hangar-wrap-err'));
    await waitFor(() => /oops/.test(fs.readFileSync(log, 'utf8')));
  });

  it('tee が遅れても、標準エラーを書き終えてからセッションを閉じる', async () => {
    // 込んだ機械では tee が後回しになり、正常終了した bash が先に抜けると、
    // ペインのプロセス群へ到着する SIGHUP で書きかけの tee が落ちて、終わり際の標準エラーが消えていた。
    // 眠ってから本物の tee になる tee を PATH の先頭に置き、その遅れを毎回起動する。
    const realTee = which('tee');
    expect(realTee).not.toBeNull();
    const bin = path.join(home, 'slow-bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'tee'), `#!/bin/sh\nsleep 0.3\nexec "${realTee}" "$@"\n`, { mode: 0o755 });
    const wrapper = ensureWrapperScript(home);
    const log = runLogPath(home, 'slow-tee');
    tmux.newSession({
      name: 'hangar-wrap-slow-tee',
      cwd: home,
      command: ['env', `PATH=${bin}:${process.env.PATH}`, 'bash', wrapper, log, 'sh', '-c', 'echo oops >&2; exit 0'],
    });
    await waitFor(() => !tmux.hasSession('hangar-wrap-slow-tee'));
    // 閉じた時点で書き終えていて、exit= の行は標準エラーの後に来る。
    expect(fs.readFileSync(log, 'utf8')).toMatch(/oops\n[^\n]* exit=0\n$/);
  });

  it('標準エラーを握ったまま残る子がいても、待ちすぎずに閉じる', async () => {
    // tee は書き手が全部閉じるまで終わらない。claude の残した子が握り続けても、ペインは見切って閉じる。
    const wrapper = ensureWrapperScript(home);
    const log = runLogPath(home, 'linger');
    tmux.newSession({
      name: 'hangar-wrap-linger',
      cwd: home,
      command: ['bash', wrapper, log, 'sh', '-c', 'sleep 30 & echo oops >&2; exit 0'],
    });
    await waitFor(() => !tmux.hasSession('hangar-wrap-linger'), 15_000);
    expect(fs.readFileSync(log, 'utf8')).toMatch(/oops\n[^\n]* exit=0\n$/);
  }, 20_000);

  it('秘密はファイルから包みが読み、tmux のセッションの環境にも new-session の引数にも残らない', async () => {
    const wrapper = ensureWrapperScript(home);
    const file = writeSecretEnv(home, 'sec', { OPENCODE_PASSWORD: 'pw-0123456789abcdef' });
    const out = path.join(home, 'seen.txt');
    const command = ['env', `HANGAR_SECRET_ENV=${file}`, 'bash', wrapper, runLogPath(home, 'sec'), 'sh', '-c', `printf '%s' "$OPENCODE_PASSWORD" > ${JSON.stringify(out)}; sleep 30`];
    tmux.newSession({ name: 'hangar-wrap-sec', cwd: home, command });
    try {
      await waitFor(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8').length > 0);
      expect(fs.readFileSync(out, 'utf8')).toBe('pw-0123456789abcdef');
      expect(fs.existsSync(file)).toBe(false);
      expect(command.join(' ')).not.toContain('pw-0123456789abcdef');
      const shown = tmux.run('show-environment', '-t', 'hangar-wrap-sec');
      expect(shown.stdout).not.toContain('pw-0123456789abcdef');
      expect(shown.stdout).not.toContain('OPENCODE_PASSWORD');
    } finally {
      tmux.killSession('hangar-wrap-sec');
    }
  });
});

/** その試験の home の下に、新しいディレクトリを作る。home は afterEach が消す。 */
const tmpHome = (): string => fs.mkdtempSync(path.join(home, 'h-'));

const RUN_MJS = fileURLToPath(new URL('./hangar-run.mjs', import.meta.url));

describe('ensureWrapperScript（Windows）', () => {
  it('Windows では bin/hangar-run.mjs を置き、同じ内容なら書き直さない', () => {
    const h = tmpHome();
    const file = ensureWrapperScript(h, 'win32');
    expect(path.basename(file)).toBe('hangar-run.mjs');
    expect(fs.readFileSync(file, 'utf8')).toBe(wrapperScriptWin());
    const before = fs.statSync(file).mtimeMs;
    ensureWrapperScript(h, 'win32');
    expect(fs.statSync(file).mtimeMs).toBe(before);
  });
});

describe('hangar-run.mjs（Node の包み）', () => {
  const run = (log: string, args: string[], input = '') =>
    spawnSync(process.execPath, [RUN_MJS, log, ...args], { encoding: 'utf8', input, env: { ...process.env, HANGAR_RUN_ID: 'run-9' } });
  const child = (code: string) => [process.execPath, '-e', code];

  it('正常に終われば、開始と exit=0 をログに書き、同じ終了コードで終わる', () => {
    const home = tmpHome();
    const log = path.join(home, 'logs 空白', 'run-1.log');
    const r = run(log, child('console.log("出力")'));
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('出力');
    const text = fs.readFileSync(log, 'utf8');
    expect(text).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ start pid=\d+ cmd=/m);
    expect(text).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ exit=0$/m);
  });

  it('標準エラーを画面にもログにも出す', () => {
    const log = path.join(tmpHome(), 'run-2.log');
    const r = run(log, child('console.error("駄目でした")'));
    expect(r.stderr).toContain('駄目でした');
    expect(fs.readFileSync(log, 'utf8')).toContain('駄目でした');
  });

  it('異常終了なら、理由を出して Enter を待ち、同じ終了コードで終わる', () => {
    const log = path.join(tmpHome(), 'run-3.log');
    const r = run(log, child('process.exit(3)'), '\n');
    expect(r.status).toBe(3);
    expect(r.stdout).toContain('終了コード 3 で終了しました');
    expect(fs.readFileSync(log, 'utf8')).toMatch(/exit=3$/m);
  });

  // hangar-run.sh は、ログを開けなくても claude を起動する。ログのために claude が起きないのは本末転倒である。
  it('ログのディレクトリを作れなくても、コマンドは起動して同じ終了コードで終わる', () => {
    const h = tmpHome();
    const blocker = path.join(h, 'not-a-dir');
    fs.writeFileSync(blocker, 'x');
    const r = run(path.join(blocker, 'logs', 'run-x.log'), child('console.log("動いた")'));
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('動いた');
    expect(r.stderr).toContain('ログを書けません');
  });

  it('HANGAR_UNSET_ENV に挙げた変数を消してから起動し、HANGAR_UNSET_ENV そのものも渡さない', () => {
    const log = path.join(tmpHome(), 'run-6.log');
    const r = spawnSync(process.execPath, [RUN_MJS, log, ...child('console.log(JSON.stringify([process.env.CLAUDE_CONFIG_DIR ?? null, process.env.KEEP ?? null, process.env.HANGAR_UNSET_ENV ?? null]))')], {
      encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: '/elsewhere', KEEP: 'k', HANGAR_UNSET_ENV: 'CLAUDE_CONFIG_DIR' },
    });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout.trim())).toEqual([null, 'k', null]);
  });

  it('HANGAR_SECRET_ENV のファイルを読んで環境に入れ、起動する前に消し、HANGAR_SECRET_ENV そのものは渡さない', () => {
    const h = tmpHome();
    const file = writeSecretEnv(h, 'r7', { OPENCODE_PASSWORD: 'p a=ss "q"', OTHER: '' });
    const log = path.join(h, 'run-7.log');
    const code = `console.log(JSON.stringify([process.env.OPENCODE_PASSWORD ?? null, process.env.OTHER ?? null, process.env.HANGAR_SECRET_ENV ?? null, require('fs').existsSync(${JSON.stringify(file)})]))`;
    const r = spawnSync(process.execPath, [RUN_MJS, log, ...child(code)], { encoding: 'utf8', env: { ...process.env, HANGAR_SECRET_ENV: file } });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout.trim())).toEqual(['p a=ss "q"', '', null, false]);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(log, 'utf8')).not.toContain('p a=ss');
  });

  it('HANGAR_SECRET_ENV のファイルが無くても、コマンドは起動し、そのことをログに残す', () => {
    const h = tmpHome();
    const log = path.join(h, 'run-8.log');
    const r = spawnSync(process.execPath, [RUN_MJS, log, ...child('console.log(process.env.HANGAR_SECRET_ENV ?? "unset")')], { encoding: 'utf8', env: { ...process.env, HANGAR_SECRET_ENV: path.join(h, 'none.env') } });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('unset');
    expect(fs.readFileSync(log, 'utf8')).toContain('secret env missing');
  });

  it('HANGAR_ARGV_FILE のファイルから引数を読んで起動し、ファイルを消し、HANGAR_ARGV_FILE そのものは渡さない', () => {
    const h = tmpHome();
    const out = path.join(h, 'args.json');
    const script = path.join(h, 'echo-args.cjs');
    fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify([process.argv.slice(2), process.env.HANGAR_ARGV_FILE ?? null]))`);
    const args = ['--append-system-prompt', '1 行目\n2 行目 "引用"', '', 'あ'.repeat(8000)];
    const file = writeArgvFile(h, 'r10', [process.execPath, script, ...args]);
    const log = path.join(h, 'run-10.log');
    const r = spawnSync(process.execPath, [RUN_MJS, log], { encoding: 'utf8', env: { ...process.env, HANGAR_ARGV_FILE: file } });
    expect(r.status).toBe(0);
    expect(JSON.parse(fs.readFileSync(out, 'utf8'))).toEqual([args, null]);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('HANGAR_ARGV_FILE のファイルが無ければ、起動せずに 127 で終わり、そのことをログに残す', () => {
    const h = tmpHome();
    const log = path.join(h, 'run-11.log');
    const r = spawnSync(process.execPath, [RUN_MJS, log], { encoding: 'utf8', input: '\n', env: { ...process.env, HANGAR_ARGV_FILE: path.join(h, 'none.argv') } });
    expect(r.status).toBe(127);
    expect(fs.readFileSync(log, 'utf8')).toContain('argv file missing');
  });

  it('起動できないコマンドは 127 で終わり、理由をログに残す', () => {
    const log = path.join(tmpHome(), 'run-4.log');
    const r = run(log, [path.join(tmpHome(), 'no-such-command.exe')], '\n');
    expect(r.status).toBe(127);
    expect(fs.readFileSync(log, 'utf8')).toMatch(/spawn failed/);
  });

  // 注入するシステムプロンプトは改行と引用符を含む。空白を含むパスの claude（C:\Program Files）も起こせる。
  it('空白、引用符、改行を含む引数を、そのまま渡す', () => {
    const home = tmpHome();
    const out = path.join(home, 'args.json');
    const args = ['--append-system-prompt', '1 行目\n2 行目 "引用" \'単\'', '-p', 'C:\\Program Files\\x y'];
    // node -e の後ろに -- で始まる引数を置くと Node 自身のオプションと読まれるので、スクリプトのファイルにする。
    const script = path.join(home, 'echo-args.cjs');
    fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify([process.argv.slice(2), process.env.HANGAR_RUN_ID]))`);
    const r = run(path.join(home, 'run-5.log'), [process.execPath, script, ...args]);
    expect(r.status).toBe(0);
    expect(JSON.parse(fs.readFileSync(out, 'utf8'))).toEqual([args, 'run-9']);
  });
});
