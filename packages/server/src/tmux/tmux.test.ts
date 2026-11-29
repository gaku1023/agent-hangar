import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { TMUX, removeTestSocket, testSocketPath, waitFor } from '../../test/tmux.ts';
import { extractRemoteUrl } from '../mobile/remoteUrl.ts';
import { Tmux, type TmuxExec } from './tmux.ts';

const socketPath = testSocketPath();
const tmux = TMUX ? new Tmux({ tmuxPath: TMUX, socketPath }) : null;
afterAll(() => {
  tmux?.killServer();
  removeTestSocket(socketPath);
});

describe('Tmux.args', () => {
  it('ソケットの指定を先頭に付ける', () => {
    expect(new Tmux({ tmuxPath: '/x/tmux', socketName: 's' }).args('ls')).toEqual(['-L', 's', 'ls']);
    expect(new Tmux({ tmuxPath: '/x/tmux', socketPath: '/tmp/d/tmux.sock' }).args('ls')).toEqual(['-S', '/tmp/d/tmux.sock', 'ls']);
    expect(new Tmux({ tmuxPath: '/x/tmux' }).args('ls')).toEqual(['ls']);
  });
  it('attach の target も完全一致にする', () => {
    // 素の名前だと tmux が前方一致に落ちて、終了した run の Claude タブがシェルタブに繋がる。
    expect(new Tmux({ tmuxPath: '/x/tmux', socketName: 's' }).attachArgs('n')).toEqual(['-L', 's', 'attach', '-t', '=n']);
  });
});

describe('Tmux の環境変数', () => {
  // psmux は PSMUX_DATA_DIR でディレクトリを分けられる。試験が利用者のセッションに触れないために使う。
  it('env を渡すと、tmux を起動するときの環境に足す', () => {
    const t = new Tmux({ tmuxPath: process.execPath, env: { HANGAR_TMUX_ENV_TEST: '値' } });
    expect(t.run('-e', 'process.stdout.write(process.env.HANGAR_TMUX_ENV_TEST ?? "none")').stdout).toBe('値');
    expect(new Tmux({ tmuxPath: process.execPath }).run('-e', 'process.stdout.write(process.env.HANGAR_TMUX_ENV_TEST ?? "none")').stdout).toBe('none');
  });

  // psmux はセッションのサーバを起動すると、次の new-session のための控えのサーバ（__warm__）を、そのセッションの cwd のまま起動する。
  // 控えは最後のセッションを止めた後も残り、そのフォルダを掴み続ける（Windows ではフォルダを消せない）。
  // hangar の new-session は -c と -x と -y と -e とコマンドを渡すので、控えを引き取る条件に当たらず、控えは使われない。
  // だから hangar が起動する psmux には PSMUX_NO_WARM=1 を渡して、控えも予備のシェルも作らせない。
  const warmOf = (t: Tmux): string => t.run('-e', 'process.stdout.write(process.env.PSMUX_NO_WARM ?? "none")').stdout;
  it('Windows（psmux）では、控えのサーバを起動させない PSMUX_NO_WARM=1 を足す', () => {
    expect(warmOf(new Tmux({ tmuxPath: process.execPath, platform: 'win32' }))).toBe('1');
    // 呼び手の env（試験の PSMUX_DATA_DIR など）とも合わせて渡す。
    const both = new Tmux({ tmuxPath: process.execPath, platform: 'win32', env: { HANGAR_TMUX_ENV_TEST: '値' } });
    expect(warmOf(both)).toBe('1');
    expect(both.run('-e', 'process.stdout.write(process.env.HANGAR_TMUX_ENV_TEST ?? "none")').stdout).toBe('値');
  });
  it('macOS と Linux の tmux には足さない', () => {
    expect(warmOf(new Tmux({ tmuxPath: process.execPath, platform: 'darwin' }))).toBe('none');
    expect(warmOf(new Tmux({ tmuxPath: process.execPath, platform: 'linux' }))).toBe('none');
  });
});

describe('Tmux.killServer', () => {
  // psmux の kill-server は -L の別の名前空間のセッションまで落とす（2026-10-05 実測）。
  it('Windows では呼ばずに投げる', () => {
    const calls: string[][] = [];
    const t = new Tmux({ tmuxPath: '/x/tmux', socketName: 's', platform: 'win32', exec: (_f, a) => { calls.push(a); return { status: 0, stdout: '', stderr: '' }; } });
    expect(() => t.killServer()).toThrow(/kill-server/);
    expect(calls).toEqual([]);
  });
  it('macOS と Linux では名指しのサーバへ送る', () => {
    const calls: string[][] = [];
    const t = new Tmux({ tmuxPath: '/x/tmux', socketName: 's', platform: 'darwin', exec: (_f, a) => { calls.push(a); return { status: 0, stdout: '', stderr: '' }; } });
    t.killServer();
    expect(calls).toEqual([['-L', 's', 'kill-server']]);
  });
});

describe('Tmux.captureUnwrapped（偽の tmux）', () => {
  /** -J を受けて 0 で終わるが、つながずに折り返したまま返す裏（psmux 3.3.8 の実物の振る舞い）。 */
  const fake = (platform: NodeJS.Platform) => {
    const calls: string[][] = [];
    const exec: TmuxExec = (_f, a) => {
      calls.push(a);
      if (a[2] === 'display-message') return { status: 0, stdout: '40\n', stderr: '' };
      return { status: 0, stdout: 'https://claude.ai/code/session_01AbCdEfG\r\nhIjKlMnOpQrStUv\r\n', stderr: '' };
    };
    return { t: new Tmux({ tmuxPath: '/x/tmux', socketName: 's', platform, exec }), calls };
  };

  // psmux は -J を受けても行の末尾の空白を落とすだけで、折り返しをつながない（connection.rs の capture-pane）。
  // 0 で終わるので断られたとは分からず、幅を渡さないと URL が 2 行に割れたまま読み取れなかった（CI の windows で時間切れ）。
  it('Windows（psmux）では -J を付けず、折り返したままの画面とペインの幅を返す', async () => {
    const { t, calls } = fake('win32');
    expect(await t.captureUnwrapped('hangar-a')).toEqual({ text: 'https://claude.ai/code/session_01AbCdEfG\nhIjKlMnOpQrStUv\n', width: 40 });
    expect(calls.some((a) => a.includes('-J'))).toBe(false);
  });

  it('macOS と Linux（tmux）では -J でつないだ画面を、幅なしで返す', async () => {
    const { t, calls } = fake('darwin');
    expect((await t.captureUnwrapped('hangar-a')).width).toBeNull();
    expect(calls).toEqual([['-L', 's', 'capture-pane', '-p', '-J', '-t', '=hangar-a:']]);
  });

  it('-J を断る裏では、付けずに読み直して幅を添え、断られたことを覚える。画面そのものが読めなかったときは覚えない', async () => {
    const calls: string[][] = [];
    let gone = true;
    const exec: TmuxExec = (_f, a) => {
      calls.push(a);
      if (gone) return { status: 1, stdout: '', stderr: "can't find session\n" };
      if (a.includes('-J')) return { status: 1, stdout: '', stderr: 'unknown flag -J\n' };
      if (a[2] === 'display-message') return { status: 0, stdout: '80\n', stderr: '' };
      return { status: 0, stdout: 'b\n', stderr: '' };
    };
    const t = new Tmux({ tmuxPath: '/x/tmux', socketName: 's', platform: 'linux', exec });
    expect(await t.captureUnwrapped('hangar-a')).toEqual({ text: '', width: null });
    gone = false;
    const joined = ['-L', 's', 'capture-pane', '-p', '-J', '-t', '=hangar-a:'];
    const plain = ['-L', 's', 'capture-pane', '-p', '-t', '=hangar-a:'];
    const width = ['-L', 's', 'display-message', '-p', '-t', '=hangar-a:', '#{pane_width}'];
    expect(await t.captureUnwrapped('hangar-a')).toEqual({ text: 'b\n', width: 80 });
    expect(await t.captureUnwrapped('hangar-a')).toEqual({ text: 'b\n', width: 80 });
    expect(calls).toEqual([joined, plain, joined, plain, width, plain, width]);
  });
});

describe('Tmux.enableClipboard（偽の tmux）', () => {
  it('tmux を呼べなくても投げない', () => {
    expect(() => new Tmux({ tmuxPath: '/nonexistent/tmux' }).enableClipboard()).not.toThrow();
  });
});

describe('Tmux.listSessions（偽の実行）', () => {
  const tmuxWith = (r: { status: number | null; stdout?: string; stderr?: string; error?: Error }) =>
    new Tmux({ tmuxPath: 'tmux', exec: () => ({ status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error }) });
  it('tmux を呼べなければ null を返す', () => {
    expect(tmuxWith({ status: null, error: new Error('ENOENT') }).listSessions()).toBeNull();
  });
  it('サーバが動いていないだけなら空配列を返す', () => {
    expect(tmuxWith({ status: 1, stderr: 'no server running on /tmp/tmux-501/default\n' }).listSessions()).toEqual([]);
  });
  // psmux は、サーバが無いときに何も出さず exit 0 で終わる（2026-10-05 実測）。
  it('何も出さずに成功したら空配列を返す', () => {
    expect(tmuxWith({ status: 0 }).listSessions()).toEqual([]);
  });
  // OS を再起動するとソケットのディレクトリごと消えるので、tmux は「no server running」ではなく、つなぐ先が無いと言う（2026-10-12 実測、tmux 3.6a）。
  // これを「観測できない」と読むと、起動の見回りも周期の見回りも run を閉じず、実行中のまま残る。
  it('ソケットが無い、つなぎ先が応えないときも、サーバが無いとして空配列を返す', () => {
    expect(tmuxWith({ status: 1, stderr: 'error connecting to /private/tmp/tmux-501/default (No such file or directory)\n' }).listSessions()).toEqual([]);
    expect(tmuxWith({ status: 1, stderr: 'error connecting to /tmp/tmux-501/default (Connection refused)\n' }).listSessions()).toEqual([]);
  });
  it('つなぎ先の失敗でも、権限などほかの理由は null を返す', () => {
    expect(tmuxWith({ status: 1, stderr: 'error connecting to /tmp/tmux-501/default (Permission denied)\n' }).listSessions()).toBeNull();
  });
  it('それ以外の失敗は null を返す。観測できないことと動いていないことは違う', () => {
    expect(tmuxWith({ status: 1, stderr: 'lost server\n' }).listSessions()).toBeNull();
  });
  it('成功したらセッション名を返す。改行が CRLF でも名前に \\r を残さない', () => {
    expect(tmuxWith({ status: 0, stdout: 'hangar-a\r\nhangar-b\r\n' }).listSessions()).toEqual(['hangar-a', 'hangar-b']);
  });
});

describe('Tmux.ensureTerminalOptions（偽の実行）', () => {
  const recorder = (answers: Record<string, string>) => {
    const calls: string[][] = [];
    const exec: TmuxExec = (_f, a) => {
      calls.push(a);
      const key = a.join(' ');
      return { status: 0, stdout: answers[key] ?? '', stderr: '' };
    };
    return { calls, exec };
  };
  // pbcopy は macOS のコマンド。extended-keys と S-Enter の割り当ては、iTerm2 などの外の端末から tmux へつなぐための調整である。
  // Windows の psmux には入れない。hangar の画面の端末は、Shift+Enter を自分で ESC CR にして送る（ui の xtermSetup.ts）ので、割り当てが無くても改行になる。
  // Windows Terminal から psmux へ直につないだときの Shift+Enter は、まだ実機で確かめていない。
  it('Windows では、サーバの設定を何も書き換えない', () => {
    const { calls, exec } = recorder({});
    new Tmux({ tmuxPath: 'psmux', platform: 'win32', exec }).ensureTerminalOptions();
    expect(calls.filter((a) => a.includes('set-option') || a.includes('bind-key'))).toEqual([]);
  });
  it('OSC 8 のハイパーリンクを通す hyperlinks を足し、どこかの項目にもうあれば足さない', () => {
    const add = ['set-option', '-as', 'terminal-features', 'xterm*:hyperlinks'];
    const a = recorder({ 'show-options -s -v extended-keys': 'on', 'show-options -s -v terminal-features': 'xterm*:clipboard:title\nxterm*:extkeys' });
    new Tmux({ tmuxPath: 'tmux', platform: 'darwin', exec: a.exec }).ensureTerminalOptions();
    expect(a.calls).toContainEqual(add);
    const b = recorder({ 'show-options -s -v extended-keys': 'on', 'show-options -s -v terminal-features': 'xterm*:clipboard:hyperlinks:title\nxterm*:extkeys' });
    new Tmux({ tmuxPath: 'tmux', platform: 'darwin', exec: b.exec }).ensureTerminalOptions();
    expect(b.calls).not.toContainEqual(add);
  });
  it('macOS では、空の copy-command に pbcopy を入れる', () => {
    const { calls, exec } = recorder({ 'show-options -s -v extended-keys': 'on' });
    new Tmux({ tmuxPath: 'tmux', platform: 'darwin', exec }).ensureTerminalOptions();
    expect(calls).toContainEqual(['set-option', '-s', 'copy-command', 'LC_CTYPE=UTF-8 pbcopy']);
  });
});

describe.skipIf(!TMUX)('Tmux（実物）', () => {
  it('ソケットは一時ディレクトリの中に置き、消せる', () => {
    const p = testSocketPath();
    const t = new Tmux({ tmuxPath: TMUX!, socketPath: p });
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-tmux-'));
    t.newSession({ name: 'hangar-test-sock', cwd, command: ['sh', '-c', 'sleep 30'] });
    expect(fs.existsSync(p)).toBe(true);
    t.killServer();
    removeTestSocket(p);
    expect(fs.existsSync(p)).toBe(false);
    expect(fs.existsSync(path.dirname(p))).toBe(false);
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('セッションを作り、見つけ、オプションを変え、消す', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-tmux-'));
    const name = 'hangar-test-a';
    tmux!.newSession({ name, cwd, command: ['sh', '-c', 'sleep 30'] });
    expect(tmux!.hasSession(name)).toBe(true);
    expect(tmux!.listSessions()).toContain(name);
    tmux!.setOption(name, 'status', 'off');
    expect(tmux!.run('show-options', '-t', name, 'status').stdout.trim()).toBe('status off');
    tmux!.killSession(name);
    await waitFor(() => !tmux!.hasSession(name));
    expect(tmux!.listSessions()).not.toContain(name);
    tmux!.killSession(name); // 無くても投げない
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('存在しない cwd では失敗を投げる', () => {
    expect(() => tmux!.newSession({ name: 'hangar-test-b', cwd: '/nonexistent/dir', command: ['sh'] })).toThrow();
  });

  it('send-keys で入力を送れる', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-tmux-'));
    const out = path.join(cwd, 'out.txt');
    tmux!.newSession({ name: 'hangar-test-c', cwd, command: ['sh', '-c', `read -r line; echo "$line" > ${out}`] });
    tmux!.sendKeys('hangar-test-c', 'hello', 'Enter');
    await waitFor(() => fs.existsSync(out));
    expect(fs.readFileSync(out, 'utf8').trim()).toBe('hello');
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('前方一致の名前を取り違えない', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-tmux-'));
    const out = path.join(cwd, 'out.txt');
    const long = 'hangar-test-d-long';
    tmux!.newSession({ name: long, cwd, command: ['sh', '-c', `read -r line; echo "$line" > ${out}`] });

    // 短い名前では見つからず、オプションも入力も到着しない。
    expect(tmux!.hasSession('hangar-test-d')).toBe(false);
    expect(tmux!.hasSession(long)).toBe(true);
    tmux!.setOption('hangar-test-d', 'status', 'off');
    tmux!.sendKeys('hangar-test-d', 'wrong', 'Enter');
    expect(tmux!.run('show-options', '-t', `${long}:`, 'status').stdout.trim()).toBe('');

    tmux!.killSession('hangar-test-d');
    expect(tmux!.hasSession(long)).toBe(true);

    // 完全一致の名前なら到着する。
    tmux!.setOption(long, 'status', 'off');
    expect(tmux!.run('show-options', '-t', `${long}:`, 'status').stdout.trim()).toBe('status off');
    tmux!.sendKeys(long, 'ok', 'Enter');
    await waitFor(() => fs.existsSync(out));
    expect(fs.readFileSync(out, 'utf8').trim()).toBe('ok');

    tmux!.killSession(long);
    await waitFor(() => !tmux!.hasSession(long));
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('attach の target はシェルタブに落ちない', async () => {
    // run が終わってシェルタブだけが残った状態。素の名前だと tmux が前方一致でこれに当てる。
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-tmux-'));
    const shellTab = 'hangar-test-f-t1';
    tmux!.newSession({ name: shellTab, cwd, command: ['sh', '-c', 'sleep 30'] });
    const target = tmux!.attachArgs('hangar-test-f').at(-1)!;
    expect(target).toBe('=hangar-test-f');
    // 素の名前は前方一致でシェルタブに当たる。attach は tty が無いところまで進む。
    expect(tmux!.run('has-session', '-t', 'hangar-test-f').code).toBe(0);
    expect(tmux!.run('attach', '-t', 'hangar-test-f').stderr).toContain('not a terminal');
    // 完全一致ならセッションそのものが見つからない。
    expect(tmux!.run('has-session', '-t', target).code).not.toBe(0);
    expect(tmux!.run('attach', '-t', target).stderr).toContain("can't find session");
    tmux!.killSession(shellTab);
    await waitFor(() => !tmux!.hasSession(shellTab));
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('enableClipboard は set-clipboard を on にし、アプリの OSC 52 を外の端末へ通させる', () => {
    const p = testSocketPath();
    const t = new Tmux({ tmuxPath: TMUX!, socketPath: p });
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-tmux-'));
    t.newSession({ name: 'hangar-test-clip', cwd, command: ['sh', '-c', 'sleep 30'] });
    // 既定の external では、tmux のコピーモードのコピーだけが外へ出て、アプリの OSC 52 は捨てられる。
    // 利用者の ~/.tmux.conf に左右されないよう、既定の値に揃えてから試す。
    t.run('set-option', '-s', 'set-clipboard', 'external');
    t.enableClipboard();
    expect(t.run('show-options', '-s', '-v', 'set-clipboard').stdout.trim()).toBe('on');
    t.killServer();
    removeTestSocket(p);
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('enableClipboard は利用者が off にしたものを覆さない', () => {
    const p = testSocketPath();
    const t = new Tmux({ tmuxPath: TMUX!, socketPath: p });
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-tmux-'));
    t.newSession({ name: 'hangar-test-clip-off', cwd, command: ['sh', '-c', 'sleep 30'] });
    t.run('set-option', '-s', 'set-clipboard', 'off');
    t.enableClipboard();
    expect(t.run('show-options', '-s', '-v', 'set-clipboard').stdout.trim()).toBe('off');
    t.killServer();
    removeTestSocket(p);
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('enableClipboard は tmux サーバが動いていなければ何もせず、起動もしない', () => {
    const p = testSocketPath();
    const t = new Tmux({ tmuxPath: TMUX!, socketPath: p });
    expect(() => t.enableClipboard()).not.toThrow();
    // サーバが起きればソケットができる。
    expect(fs.existsSync(p)).toBe(false);
    removeTestSocket(p);
  });

  it('newSession の env は、もう動いているサーバでも新しいセッションに到着する', async () => {
    // tmux の新しいセッションは、起動したシェルではなくサーバの環境を継ぐ。-e で渡したものだけが到着する。
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-tmux-'));
    const out = path.join(cwd, 'env.txt');
    tmux!.newSession({ name: 'hangar-test-env-first', cwd, command: ['sh', '-c', 'sleep 30'] });
    tmux!.newSession({ name: 'hangar-test-env', cwd, command: ['sh', '-c', `printf '%s|%s' "$HANGAR_TEST_A" "$HANGAR_TEST_B" > ${out}`], env: { HANGAR_TEST_A: 'a b', HANGAR_TEST_B: "c'd=e" } });
    await waitFor(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8') !== '');
    expect(fs.readFileSync(out, 'utf8')).toBe("a b|c'd=e");
    tmux!.killSession('hangar-test-env-first');
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('captureUnwrapped は、幅で折り返した行を 1 行につないで返す。-J なしの画面も、ペインの幅でつなげば URL を取り出せる', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-tmux-'));
    const name = 'hangar-test-wrap';
    const url = 'https://claude.ai/code/session_01AbCdEfGhIjKlMnOpQrStUv';
    tmux!.newSession({ name, cwd, command: ['sh', '-c', `printf 'or at %s\\n' '${url}'; sleep 30`], width: 30, height: 10 });
    await waitFor(() => tmux!.capturePane(name).includes('or at'));
    expect(tmux!.capturePane(name).split('\n').some((l) => l.includes(url))).toBe(false);
    expect(await tmux!.captureUnwrapped(name)).toEqual({ text: expect.stringContaining(`or at ${url}\n`), width: null });
    // -J の無い裏（psmux）のために、折り返したままの画面からも URL を取り出せる。
    expect(await tmux!.paneWidth(name)).toBe(30);
    expect(extractRemoteUrl(tmux!.capturePane(name), 30)).toBe(url);
    tmux!.killSession(name);
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  describe('ensureTerminalOptions', () => {
    /** 既定の値に揃えた専用のサーバを起動する。利用者の ~/.tmux.conf に左右されないようにする。 */
    function fresh(): { t: Tmux; cwd: string; done: () => void } {
      const p = testSocketPath();
      const t = new Tmux({ tmuxPath: TMUX!, socketPath: p });
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-tmux-'));
      t.newSession({ name: 'hangar-test-opt-keep', cwd, command: ['sh', '-c', 'sleep 30'] });
      t.run('set-option', '-s', 'copy-command', '');
      t.run('set-option', '-s', 'extended-keys', 'off');
      t.run('set-option', '-s', 'extended-keys-format', 'xterm');
      t.run('set-option', '-s', 'focus-events', 'off');
      t.run('set-option', '-su', 'terminal-features');
      t.run('unbind-key', '-n', 'S-Enter');
      return { t, cwd, done: () => { t.killServer(); removeTestSocket(p); fs.rmSync(cwd, { recursive: true, force: true }); } };
    }
    const show = (t: Tmux, key: string) => t.run('show-options', '-s', '-v', key).stdout.trim();
    // copy-command に入れる pbcopy は macOS にしか無い。ほかの OS では hangar は copy-command に触らない。
    const MAC = process.platform === 'darwin';
    // extended-keys-format は tmux 3.5 から在る。3.4 までは show-options も set-option も invalid option で断る。
    // CI の Ubuntu に入る tmux は 3.4 なので、版を読んで期待を分ける。
    // tmux が無い場所ではこの describe ごと飛ぶが、ここは集める段で走るので null を踏まないようにする。
    const HAS_FORMAT = Number(/(\d+\.\d+)/.exec(tmux?.run('-V').stdout ?? '')?.[1] ?? 0) >= 3.5;

    it('copy-command、extended-keys、extended-keys-format、focus-events、terminal-features、S-Enter を入れる', () => {
      const { t, done } = fresh();
      t.ensureTerminalOptions();
      // Claude Code は focus-events が off の tmux の中で、画面の下に「tmux focus-events off」の注意を出す。
      expect(show(t, 'focus-events')).toBe('on');
      // tmux サーバの環境には LANG が無いことが多い。素の pbcopy は UTF-8 を読めず、日本語を写すとクリップボードを空にする。
      expect(show(t, 'copy-command')).toBe(MAC ? 'LC_CTYPE=UTF-8 pbcopy' : '');
      expect(show(t, 'extended-keys')).toBe('on');
      if (HAS_FORMAT) expect(show(t, 'extended-keys-format')).toBe('csi-u');
      expect(show(t, 'terminal-features')).toContain('xterm*:extkeys');
      // 無いと tmux は中のプログラムの OSC 8 のハイパーリンクを捨て、hangar の画面のリンクにならない。
      expect(show(t, 'terminal-features')).toContain('xterm*:hyperlinks');
      expect(t.run('list-keys', '-T', 'root', 'S-Enter').stdout).toContain('hangar-');
      done();
    });

    it('前の版が入れた素の pbcopy は、UTF-8 を読める形に置き換える', () => {
      const { t, done } = fresh();
      t.run('set-option', '-s', 'copy-command', 'pbcopy');
      t.ensureTerminalOptions();
      // macOS の外では置き換えない。そこの pbcopy は hangar が入れたものではない。
      expect(show(t, 'copy-command')).toBe(MAC ? 'LC_CTYPE=UTF-8 pbcopy' : 'pbcopy');
      done();
    });

    it('何度呼んでも terminal-features を重ねない', () => {
      const { t, done } = fresh();
      t.ensureTerminalOptions();
      t.ensureTerminalOptions();
      expect(show(t, 'terminal-features').split('\n').filter((l) => l.includes('xterm*:extkeys'))).toHaveLength(1);
      expect(show(t, 'terminal-features').split('\n').filter((l) => l.includes('hyperlinks'))).toHaveLength(1);
      done();
    });

    it('利用者が決めた値は覆さない', () => {
      const { t, done } = fresh();
      t.run('set-option', '-s', 'copy-command', 'my-copy');
      t.run('set-option', '-s', 'extended-keys', 'always');
      t.run('set-option', '-s', 'extended-keys-format', 'xterm');
      t.run('bind-key', '-n', 'S-Enter', 'send-keys', 'X');
      t.ensureTerminalOptions();
      expect(show(t, 'copy-command')).toBe('my-copy');
      expect(show(t, 'extended-keys')).toBe('always');
      // extended-keys を利用者が既に入れているなら、その書式も利用者のものである。
      if (HAS_FORMAT) expect(show(t, 'extended-keys-format')).toBe('xterm');
      expect(t.run('list-keys', '-T', 'root', 'S-Enter').stdout).not.toContain('hangar-');
      done();
    });

    it('tmux サーバが動いていなければ何もせず、起動もしない', () => {
      const p = testSocketPath();
      const t = new Tmux({ tmuxPath: TMUX!, socketPath: p });
      expect(() => t.ensureTerminalOptions()).not.toThrow();
      expect(fs.existsSync(p)).toBe(false);
      removeTestSocket(p);
    });

    it('外の端末の Shift+Enter は、run では ESC CR、シェルタブでは CR として中に到着する', async () => {
      const { nodePtySpawn } = await import('../pty/nodePty.ts');
      const { t, cwd, done } = fresh();
      t.ensureTerminalOptions();
      // 中のプログラムは端末を生のまま読み、到着したバイトを 16 進で書き出す。
      const dump = (out: string) => ['sh', '-c', `stty raw -echo; dd bs=1 count=2 2>/dev/null | od -An -tx1 | tr -d ' \\n' > ${out}; sleep 5`];
      for (const [name, want] of [['hangar-abc12345', '1b0d'], ['hangar-abc12345-t1', '0d']] as const) {
        const out = path.join(cwd, `${name}.hex`);
        t.newSession({ name, cwd, command: dump(out) });
        const client = nodePtySpawn(TMUX!, t.attachArgs(name), { name: 'xterm-256color', cols: 80, rows: 24, cwd, env: { ...process.env, TERM: 'xterm-256color', TMUX: '' } });
        await new Promise((r) => setTimeout(r, 800));
        // iTerm2 などが送る CSI u の Shift+Enter。シェルタブでは 2 バイト目を待つので、続けて a を送る。
        client.write('\x1b[13;2u');
        if (want === '0d') client.write('a');
        await waitFor(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8') !== '');
        expect(fs.readFileSync(out, 'utf8')).toBe(want === '0d' ? '0d61' : want);
        client.kill();
      }
      done();
    });
  });

  it('存在しない cwd では tmux を呼ばずに投げる', () => {
    expect(() => tmux!.newSession({ name: 'hangar-test-e', cwd: '/nonexistent/dir', command: ['sh'] })).toThrow(/cwd not found/);
    expect(tmux!.hasSession('hangar-test-e')).toBe(false);
  });
});

describe.skipIf(!TMUX)('Tmux.listSessions（ソケットの無い tmux）', () => {
  it('再起動の後のようにソケットのディレクトリが無ければ、空配列を返す', () => {
    // UNIX ソケットのパスは 104 バイトまでなので、短いディレクトリを使う。作らないので片付けも要らない。
    const gone = path.join('/tmp', `hangar-nosock-${process.pid}`, 'default');
    expect(fs.existsSync(gone)).toBe(false);
    expect(new Tmux({ tmuxPath: TMUX!, socketPath: gone }).listSessions()).toEqual([]);
  });
});
