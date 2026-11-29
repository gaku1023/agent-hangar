import { describe, expect, it } from 'vitest';
import { loginCodeRejected, parseLoginCode } from './loginCode.ts';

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
