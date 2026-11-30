import { describe, expect, it } from 'vitest';
import { loginCodeRejected, parseLoginCode, parseLoginRequired, parseLoginSuccess, typeLoginCode, type LoginCodePane } from './loginCode.ts';

// Claude Code 2.1.332 の /login のコード入力の画面（URL は架空の値）。
const LOGIN_URL = 'https://claude.ai/oauth/authorize?z-EXAMPLEexampleEXAMPLEexample0123456789abcdefgh';
const URL_ = LOGIN_URL;

const INTERACTIVE = [
  " Browser didn't open? Use the URL below to sign in (c to copy)",
  URL_,
  ' Paste code here if prompted',
  ' ╭─────────────────────────────────────────────────────────────────────────────────────────────────╮',
  ' │                                                                                                 │',
  ' ╰─────────────────────────────────────────────────────────────────────────────────────────────────╯',
  ' Esc to go back',
].join('\n');

const TYPING = INTERACTIVE.replace('│                                                                                                 │', '│ ******#bogus                                                                                    │').replace('Esc to go back', 'Esc to clear');

const AUTH_LOGIN = ['Opening browser to sign in…', "If the browser didn't open, visit:", URL_, 'Paste code here if prompted >'].join('\n');

const REJECTED = [
  " ✘ OAuth error: That code wasn't accepted. It may be incomplete, expired, already used, or from an",
  '   earlier sign-in attempt. Sign in again to get a new code.',
  ' Press Enter to retry (Esc to continue without logging in)',
].join('\n');

describe('parseLoginCode', () => {
  it('対話の /login の画面から URL を読む', () => {
    expect(parseLoginCode(INTERACTIVE)).toEqual({ url: URL_ });
  });
  it('コードを打っている途中の画面も同じ URL を返す', () => {
    expect(parseLoginCode(TYPING)).toEqual({ url: URL_ });
  });
  it('claude auth login の画面（Paste code here if prompted >）も読む', () => {
    expect(parseLoginCode(AUTH_LOGIN)).toEqual({ url: URL_ });
  });
  it('画面の幅で URL が折り返されても 1 つにつなぐ', () => {
    const wrapped = INTERACTIVE.replace(URL_, `${URL_.slice(0, 60)}\n${URL_.slice(60)}`);
    expect(parseLoginCode(wrapped)).toEqual({ url: URL_ });
  });
  it('同じ形の別のホスト（anthropic.com の下）の URL も読む', () => {
    const u = 'https://console.anthropic.com/oauth/authorize?code=true&client_id=EXAMPLE';
    expect(parseLoginCode(INTERACTIVE.replace(URL_, u))).toEqual({ url: u });
  });
  it('「Paste code here if prompted」が無ければ null（本文に URL があるだけの画面）', () => {
    expect(parseLoginCode(`● ${URL_}\n\n❯ `)).toBeNull();
    expect(parseLoginCode(`${URL_}\n\n❯ `)).toBeNull();
  });
  it('URL が無い、または知らないホスト・http の URL なら null', () => {
    expect(parseLoginCode(INTERACTIVE.replace(URL_, ''))).toBeNull();
    expect(parseLoginCode(INTERACTIVE.replace(URL_, 'https://evil.example/oauth/authorize?x=1'))).toBeNull();
    expect(parseLoginCode(INTERACTIVE.replace(URL_, 'http://claude.ai/oauth/authorize?x=1'))).toBeNull();
  });
  it('誤りの画面と方法の選択の画面は null', () => {
    expect(parseLoginCode(REJECTED)).toBeNull();
    expect(parseLoginCode(' Select login method:\n ❯ 1. Claude account with subscription\n   2. Anthropic Console account')).toBeNull();
  });
});

describe('loginCodeRejected', () => {
  it('claude auth login が違うコードで終わる直前の画面（Couldn\'t log in）も見分ける（2.1.332 の実物、終了コード 1 で終わる）', () => {
    const authLoginRejected = [
      AUTH_LOGIN.replace('Paste code here if prompted >', 'Paste code here if prompted > abc#bogus'),
      'Signing in…',
      "Couldn't log in: That code wasn't accepted. It may be incomplete, expired, already used, or from an earlier sign-in atte",
      'mpt. Sign in again to get a new code.',
    ].join('\n');
    expect(loginCodeRejected(authLoginRejected)).toBe(true);
    expect(loginCodeRejected("● Couldn't log in という語を本文で話している\n❯ ")).toBe(false);
  });
  it('違うコードの後の画面を見分ける', () => {
    expect(loginCodeRejected(REJECTED)).toBe(true);
    expect(loginCodeRejected(INTERACTIVE)).toBe(false);
    expect(loginCodeRejected('● OAuth error という語を本文で話している\n❯ ')).toBe(false);
  });
});

// 会話の中で /login を打ったときの画面（2.1.332 の実物。URL は架空の値）。URL と入力欄の間に、コピーの案内の行が入る。
const IN_SESSION = [
  '  Login',
  "  Browser didn't open? Use the URL below to sign in (c to copy)",
  URL_,
  "  Hold Shift (Option in iTerm2, Fn in Terminal.app) while selecting to use your terminal's native copy",
  '  Paste code here if prompted',
  '  ╭────────────────────────────────────────────────────────────────────────────────────────────────────────╮',
  '  │                                                                                                        │',
  '  ╰────────────────────────────────────────────────────────────────────────────────────────────────────────╯',
  '  Esc to cancel',
].join('\n');

const IN_SESSION_REJECTED = [
  '  Login',
  "  ✘ OAuth error: That code wasn't accepted. It may be incomplete, expired, already used, or from an earlier",
  '    sign-in attempt. Sign in again to get a new code.',
  '  Press Enter to retry',
  '  Esc to cancel',
].join('\n');

describe('会話の中の /login', () => {
  it('URL と入力欄の間に案内の行があっても URL を読む', () => {
    expect(parseLoginCode(IN_SESSION)).toEqual({ url: URL_ });
  });
  it('誤りの画面（括弧の付かない Press Enter to retry）を見分け、コード入力の画面とは読まない', () => {
    expect(loginCodeRejected(IN_SESSION_REJECTED)).toBe(true);
    expect(parseLoginCode(IN_SESSION_REJECTED)).toBeNull();
  });
});

describe('typeLoginCode', () => {
  /** 画面を順に返す偽のペイン。打ったものを記録する。 */
  function fakePane(screens: string[], gone?: () => boolean): LoginCodePane & { sent: string[] } {
    const sent: string[] = [];
    let i = 0;
    return {
      sent,
      capture: () => screens[Math.min(i++, screens.length - 1)]!,
      sendText: (t) => { sent.push(`text:${t}`); },
      sendKey: (k) => { sent.push(`key:${k}`); },
      ...(gone ? { gone } : {}),
    };
  }
  const o = { waitMs: 300, stepMs: 100, sleep: async () => {} };

  it('同じ URL の画面のときだけ打ち、画面がログインでなくなれば accepted', async () => {
    const pane = fakePane([AUTH_LOGIN, AUTH_LOGIN, 'Login successful']);
    expect(await typeLoginCode(pane, URL_, 'abc#def', o)).toBe('accepted');
    expect(pane.sent).toEqual(['text:abc#def', 'key:enter']);
  });
  it('URL が違う、またはログインの画面でなければ何も打たずに mismatch', async () => {
    const other = fakePane([AUTH_LOGIN.replace(URL_, `${URL_}x`)]);
    expect(await typeLoginCode(other, URL_, 'abc', o)).toBe('mismatch');
    expect(other.sent).toEqual([]);
    const none = fakePane(['$ ']);
    expect(await typeLoginCode(none, URL_, 'abc', o)).toBe('mismatch');
    expect(none.sent).toEqual([]);
  });
  it('誤りの画面が出れば rejected。Enter は呼び手が決める', async () => {
    const pane = fakePane([INTERACTIVE, REJECTED]);
    expect(await typeLoginCode(pane, URL_, 'bad', o)).toBe('rejected');
    expect(pane.sent).toEqual(['text:bad', 'key:enter']);
  });
  it('打つ前に beforeType を呼ぶ', async () => {
    const order: string[] = [];
    const pane = fakePane([AUTH_LOGIN, 'done']);
    pane.sendText = () => { order.push('text'); };
    await typeLoginCode(pane, URL_, 'c', { ...o, beforeType: () => { order.push('before'); } });
    expect(order).toEqual(['before', 'text']);
  });
  it('画面が閉じれば gone、変わらないまま待ちを過ぎれば timeout', async () => {
    let closed = false;
    const pane = fakePane([AUTH_LOGIN], () => closed);
    pane.sendKey = () => { closed = true; };
    expect(await typeLoginCode(pane, URL_, 'c', o)).toBe('gone');
    expect(await typeLoginCode(fakePane([AUTH_LOGIN]), URL_, 'c', o)).toBe('timeout');
  });
});

const SUCCESS_SCREEN = [
  '● Login reached its time limit · Please run /login',
  '  Login',
  '  Logged in as someone@example.com',
  '  ✔ Login successful. Press Enter to continue',
  '',
].join('\n');

describe('parseLoginSuccess', () => {
  it('末尾の「Login successful」と「Press Enter to continue」で一致する', () => {
    expect(parseLoginSuccess(SUCCESS_SCREEN)).toBe(true);
    expect(parseLoginSuccess(`${'本文\n'.repeat(40)}${SUCCESS_SCREEN}`)).toBe(true);
  });
  it('上に残った本文には一致せず、末尾が違えば一致しない', () => {
    const after = `${SUCCESS_SCREEN}${'❯ \n'.repeat(1)}${'本文の行\n'.repeat(8)}`;
    expect(parseLoginSuccess(after)).toBe(false);
    expect(parseLoginSuccess('Login successful\n')).toBe(false);
    expect(parseLoginSuccess('Press Enter to continue\n')).toBe(false);
    expect(parseLoginSuccess('')).toBe(false);
  });
});

describe('parseLoginRequired', () => {
  it('「Please run /login」の行、方法の選択、コード入力の画面は、ログインを求める画面', () => {
    expect(parseLoginRequired('● Login reached its time limit · Please run /login\n❯ \n')).toBe(true);
    expect(parseLoginRequired(' Select login method:\n ❯ 1. Claude account\n')).toBe(true);
    expect(parseLoginRequired(INTERACTIVE)).toBe(true);
  });
  it('成功の画面、会話の本文、末尾から遠い行は、ログインを求める画面ではない', () => {
    expect(parseLoginRequired(SUCCESS_SCREEN)).toBe(false);
    expect(parseLoginRequired('普通の会話\n❯ \n')).toBe(false);
    expect(parseLoginRequired(`Please run /login\n${'本文の行\n'.repeat(20)}`)).toBe(false);
  });
});
