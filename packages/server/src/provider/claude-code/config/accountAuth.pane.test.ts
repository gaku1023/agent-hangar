import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountAuth, loginPaneCommand, type RunClaude } from './accountAuth.ts';
import type { Account } from '../../../config/accounts.ts';
import type { PaneOps } from '../../../tmux/pane.ts';

const primary: Account = { id: 'primary', name: '会社', dir: '/h/.claude', color: '#2a57b8' };
const univ: Account = { id: 'a1', name: '大学', dir: '/h/.claude-2', color: '#7a4a9e' };
const OK = JSON.stringify({ loggedIn: true, email: 'taro@example.com', subscriptionType: 'max' });
const OUT = JSON.stringify({ loggedIn: false });
// claude auth login の画面（URL は架空の値）。
const URL_ = 'https://claude.ai/oauth/authorize?z-EXAMPLEexampleEXAMPLEexample0123456789abcdefgh';
const SCREEN = ['Opening browser to sign in…', "If the browser didn't open, visit:", URL_, 'Paste code here if prompted >'].join('\n');
const REJECTED = [" ✘ OAuth error: That code wasn't accepted.", ' Press Enter to retry (Esc to continue without logging in)'].join('\n');

/** 画面の名前ごとに、いまの画面の文字を持つ偽の PaneOps。 */
function fakePanes() {
  const screens = new Map<string, string>();
  const opened: { name: string; cwd: string; command: string[] }[] = [];
  const typed: string[] = [];
  const panes: PaneOps = {
    open: (o) => { opened.push(o); screens.set(o.name, ''); },
    close: vi.fn((name: string) => { screens.delete(name); }),
    list: () => [...screens.keys()],
    capture: (name) => screens.get(name) ?? '',
    sendText: (name, text) => { typed.push(`${name}:text:${text}`); },
    sendKey: (name, key) => { typed.push(`${name}:key:${key}`); },
    prepareForOutsideTerminals: () => {},
  };
  return { panes, screens, opened, typed };
}

describe('loginPaneCommand', () => {
  it('macOS と Linux は env -u で認証の変数を外し、2 つ目以降のアカウントはディレクトリを渡す', () => {
    expect(loginPaneCommand('/bin/claude', univ, 'darwin')).toEqual(['env', '-u', 'CLAUDE_CONFIG_DIR', '-u', 'ANTHROPIC_API_KEY', '-u', 'ANTHROPIC_AUTH_TOKEN', '-u', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR=/h/.claude-2', '/bin/claude', 'auth', 'login']);
    expect(loginPaneCommand('/bin/claude', primary, 'linux')).toEqual(['env', '-u', 'CLAUDE_CONFIG_DIR', '-u', 'ANTHROPIC_API_KEY', '-u', 'ANTHROPIC_AUTH_TOKEN', '-u', 'CLAUDE_CODE_OAUTH_TOKEN', '/bin/claude', 'auth', 'login']);
  });
  it('Windows は PowerShell で変数を外してから起動する。引用符は重ねる', () => {
    const c = loginPaneCommand("C:\\Users\\o'k\\claude.cmd", { ...univ, dir: 'C:\\h\\.claude-2' }, 'win32');
    expect(c.slice(0, 4)).toEqual(['powershell.exe', '-NoLogo', '-NoProfile', '-Command']);
    expect(c[4]).toBe("Remove-Item -ErrorAction SilentlyContinue Env:CLAUDE_CONFIG_DIR,Env:ANTHROPIC_API_KEY,Env:ANTHROPIC_AUTH_TOKEN,Env:CLAUDE_CODE_OAUTH_TOKEN; $env:CLAUDE_CONFIG_DIR = 'C:\\h\\.claude-2'; & 'C:\\Users\\o''k\\claude.cmd' auth login");
    expect(loginPaneCommand('claude', primary, 'win32')[4]).not.toContain('$env:CLAUDE_CONFIG_DIR =');
  });
});

describe('AccountAuth のペインのログイン', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const setup = (stdout = OK) => {
    const f = fakePanes();
    const run = vi.fn<RunClaude>(async () => ({ code: 0, stdout }));
    const onChange = vi.fn();
    const auth = new AccountAuth({ claudeBin: () => '/bin/claude', run, now: () => 9, onChange, panes: () => f.panes, home: '/h', platform: 'darwin', sleep: async () => {} });
    return { ...f, run, onChange, auth };
  };

  it('専用のペインで auth login を動かし、画面の URL を状態に載せる', async () => {
    const s = setup();
    expect(s.auth.login(univ)).toBe('started');
    expect(s.opened).toHaveLength(1);
    expect(s.opened[0]!.name).toMatch(/^hangar-login-/);
    expect(s.opened[0]!.cwd).toBe('/h');
    expect(s.opened[0]!.command.slice(-3)).toEqual(['/bin/claude', 'auth', 'login']);
    expect(s.run).not.toHaveBeenCalled();
    expect(s.auth.loginRunning('a1')).toBe(true);
    expect(s.auth.loginOf('a1')).toEqual({ method: 'code' });
    expect(s.auth.login(univ)).toBe('running');
    s.screens.set(s.opened[0]!.name, SCREEN);
    s.onChange.mockClear();
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.auth.loginOf('a1')).toEqual({ method: 'code', verificationUrl: URL_ });
    expect(s.onChange).toHaveBeenCalledTimes(1);
    // 同じ URL では知らせ直さない。
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.onChange).toHaveBeenCalledTimes(1);
  });

  it('ペインが閉じたら（claude が終わったら）状態を読み直し、ログインを終える', async () => {
    const s = setup();
    s.auth.login(univ);
    s.screens.delete(s.opened[0]!.name);
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.run).toHaveBeenCalledWith('/bin/claude', ['auth', 'status', '--json'], expect.objectContaining({ CLAUDE_CONFIG_DIR: '/h/.claude-2' }), 10_000);
    expect(s.auth.loginRunning('a1')).toBe(false);
    expect(s.auth.loginOf('a1')).toBeNull();
    expect(s.auth.get('a1')?.loggedIn).toBe(true);
  });

  it('cancelLogin はペインを閉じ、認証は読み直さない', async () => {
    const s = setup();
    s.auth.login(univ);
    const name = s.opened[0]!.name;
    expect(s.auth.cancelLogin('a1')).toBe(true);
    expect(s.panes.close).toHaveBeenCalledWith(name);
    expect(s.auth.loginRunning('a1')).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.run).not.toHaveBeenCalled();
  });

  it('10 分を過ぎたらペインを閉じて読み直す', async () => {
    const s = setup(OUT);
    s.auth.login(univ);
    s.screens.set(s.opened[0]!.name, SCREEN);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(s.panes.close).toHaveBeenCalledWith(s.opened[0]!.name);
    expect(s.auth.loginRunning('a1')).toBe(false);
    expect(s.run).toHaveBeenCalledTimes(1);
  });

  it('ペインを作れなければ、ログインを終えて読み直す', async () => {
    const s = setup(OUT);
    s.panes.open = () => { throw new Error('tmux new-session failed'); };
    expect(s.auth.login(univ)).toBe('started');
    await vi.advanceTimersByTimeAsync(0);
    expect(s.auth.loginRunning('a1')).toBe(false);
    expect(s.run).toHaveBeenCalledTimes(1);
  });

  it('tmux が使えなければ、今までどおり子プロセスで起動する', async () => {
    const run = vi.fn<RunClaude>(async () => ({ code: 0, stdout: OK }));
    const auth = new AccountAuth({ claudeBin: () => '/bin/claude', run, panes: () => null });
    expect(auth.login(univ)).toBe('started');
    expect(run).toHaveBeenCalledWith('/bin/claude', ['auth', 'login'], expect.anything(), 600_000, expect.any(AbortSignal));
    expect(auth.loginOf('a1')).toBeNull();
  });

  describe('submitCode', () => {
    const ready = async () => {
      const s = setup();
      s.auth.login(univ);
      const name = s.opened[0]!.name;
      s.screens.set(name, SCREEN);
      await vi.advanceTimersByTimeAsync(1000);
      return { ...s, name };
    };

    it('ログインが走っていなければ not-running、空や URL が違えば mismatch で、何も打たない', async () => {
      const s = await ready();
      expect(await s.auth.submitCode('primary', 'abc')).toBe('not-running');
      expect(await s.auth.submitCode('a1', ' \n\t ')).toBe('mismatch');
      expect(await s.auth.submitCode('a1', 'abc', `${URL_}x`)).toBe('mismatch');
      expect(s.typed).toEqual([]);
    });

    it('URL が読めるまでは mismatch', async () => {
      const s = setup();
      s.auth.login(univ);
      expect(await s.auth.submitCode('a1', 'abc')).toBe('mismatch');
    });

    it('同じ URL の画面に、制御文字を除いたコードを打って Enter を送る。画面が変われば ok', async () => {
      const s = await ready();
      const p = s.auth.submitCode('a1', 'abc\x1b#def\n');
      s.screens.set(s.name, 'Login successful');
      expect(await p).toBe('ok');
      expect(s.typed).toEqual([`${s.name}:text:abc#def`, `${s.name}:key:enter`]);
      expect(s.auth.loginRunning('a1')).toBe(true);
    });

    it('誤りの画面なら rejected を返し、ペインを閉じて新しいログインを始める。断りの数を載せ、URL は次が読めるまで前のまま', async () => {
      const s = await ready();
      s.panes.sendKey = (name, key) => { s.typed.push(`${name}:key:${key}`); s.screens.set(name, REJECTED); };
      expect(await s.auth.submitCode('a1', 'bad')).toBe('rejected');
      expect(s.panes.close).toHaveBeenCalledWith(s.name);
      expect(s.opened).toHaveLength(2);
      expect(s.opened[1]!.name).not.toBe(s.name);
      expect(s.auth.loginRunning('a1')).toBe(true);
      expect(s.auth.loginOf('a1')).toEqual({ method: 'code', verificationUrl: URL_, rejected: 1 });
      expect(s.run).not.toHaveBeenCalled();
    });

    it('打ったあとペインが閉じ、ログイン済みなら ok でログインを終える', async () => {
      const s = await ready();
      s.panes.sendKey = (name) => { s.screens.delete(name); };
      expect(await s.auth.submitCode('a1', 'good')).toBe('ok');
      expect(s.auth.loginRunning('a1')).toBe(false);
      expect(s.auth.get('a1')?.loggedIn).toBe(true);
      expect(s.opened).toHaveLength(1);
    });

    it('打ったあとペインが閉じ、未ログインなら rejected で新しいログインを始める', async () => {
      const s = await ready();
      s.run.mockResolvedValue({ code: 0, stdout: OUT });
      s.panes.sendKey = (name) => { s.screens.delete(name); };
      expect(await s.auth.submitCode('a1', 'bad')).toBe('rejected');
      expect(s.opened).toHaveLength(2);
      expect(s.auth.loginOf('a1')?.rejected).toBe(1);
    });
  });
});
