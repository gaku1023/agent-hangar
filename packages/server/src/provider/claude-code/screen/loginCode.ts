// ログイン切れで /login に入った Claude Code の、コード入力の画面を読む。
// 対話の /login は「Paste code here if prompted」の上に URL、下に枠の入力欄が出る（2.1.332）。
// claude auth login は同じ語の行末に > が付く。どちらも URL は表示の文字がそのまま URL で、1 行（画面の幅が狭ければ折り返される）。
// 違うコードを送ると誤りの画面になり、Enter で方法の選択へ戻る。

import { loginUrlValid } from '@agent-hangar/shared';

export type LoginCodeScreen = { url: string };

const PASTE = /Paste code here if prompted/i;
const URL_START = /^\s*(https:\/\/\S+)\s*$/;
const WRAPPED = /^\s*(\S+)\s*$/;
const ERROR = /OAuth error/;
const RETRY = /Press Enter to retry/i;
/** URL の行は「Paste code」の行の何行上までを探すか。 */
const REACH = 6;

/** 画面からコード入力の画面を読む。そうでなければ null。「Paste code here if prompted」と、その上の許したホストの https の URL がそろったときだけ。 */
export function parseLoginCode(screen: string): LoginCodeScreen | null {
  const lines = screen.replace(/\r/g, '').split('\n');
  let paste = -1;
  for (let i = lines.length - 1; i >= 0 && paste === -1; i--) if (PASTE.test(lines[i]!)) paste = i;
  if (paste === -1) return null;
  for (let i = paste - 1; i >= Math.max(0, paste - REACH); i--) {
    const m = URL_START.exec(lines[i]!);
    if (!m) continue;
    // 折り返された続きの行（空白を含まない行）をつなぐ。
    let url = m[1]!;
    for (let j = i + 1; j < paste; j++) {
      const w = WRAPPED.exec(lines[j]!);
      if (!w) break;
      url += w[1]!;
    }
    return loginUrlValid(url) ? { url } : null;
  }
  return null;
}

/** claude auth login は違うコードで、この行を出して終了コード 1 で終わる（やり直しの画面は出ない）。 */
const AUTH_LOGIN_FAILED = /^Couldn't log in: .*code wasn't accepted/;

/**
 * 違うコードを送った後の画面か。画面の末尾だけを見る。
 * 対話の /login は誤りと Enter でやり直す案内がそろった画面、claude auth login は「Couldn't log in: …」の行（行頭）。
 */
export function loginCodeRejected(screen: string): boolean {
  const tail = screen.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter((l) => l !== '').slice(-6);
  return (tail.some((l) => ERROR.test(l)) && tail.some((l) => RETRY.test(l))) || tail.some((l) => AUTH_LOGIN_FAILED.test(l));
}

const SUCCESS = /Login successful/i;
const CONTINUE = /Press Enter to continue/i;
/** 末尾の何行（空行を除く）を、ログイン成功の画面の判定に使うか。 */
const SUCCESS_TAIL = 6;

const tailOf = (screen: string, n: number): string[] => screen.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter((l) => l !== '').slice(-n);

/**
 * ログインが済んだ後の「Login successful. Press Enter to continue」の画面か。
 * 画面の末尾だけを見る。上に会話の本文が残っていても、末尾が違えば一致しない。
 * 対話の /login は、成功しても Enter を待ち、その間は入力待ち（waitingFor が other）のまま止まる。
 */
export function parseLoginSuccess(screen: string): boolean {
  const tail = tailOf(screen, SUCCESS_TAIL);
  return tail.some((l) => SUCCESS.test(l)) && tail.some((l) => CONTINUE.test(l));
}

const RUN_LOGIN = /Please run \/login/i;
const METHOD = /Select login method/i;
/** ログインを求める画面の判定に使う末尾の行数（空行を除く）。 */
const REQUIRED_TAIL = 12;

/**
 * 画面がログインを求めているか。末尾だけを見る。
 * 「Please run /login」の行、/login の方法の選択、コード入力の画面のどれか。成功の画面（Enter 待ち）は含めない。
 */
export function parseLoginRequired(screen: string): boolean {
  if (parseLoginSuccess(screen)) return false;
  const tail = tailOf(screen, REQUIRED_TAIL);
  return tail.some((l) => RUN_LOGIN.test(l) || METHOD.test(l)) || parseLoginCode(tail.join('\n')) !== null;
}

/** コードを打つ画面。gone は画面が閉じたか（分からなければ持たない）。 */
export type LoginCodePane = { capture(): string; sendText(text: string): void; sendKey(key: 'enter'): void; gone?(): boolean };
/**
 * コードを打った結果。
 * accepted は画面がログインの画面でなくなったこと、rejected は誤りの画面が出たこと、gone は画面が閉じたこと。
 * mismatch は打つ前の画面が同じ URL のコード入力の画面でなかったこと（何も打っていない）、timeout は打ったあと画面が変わらなかったこと。
 */
export type LoginCodeOutcome = 'accepted' | 'rejected' | 'gone' | 'mismatch' | 'timeout';

/**
 * コード入力の画面にコードを打つ（会話の /login と設定のログインで共用する）。
 * 画面を読み直し、url と同じ URL の画面のときだけ、コードを打って Enter を送る。
 * code は呼び手が制御文字を除いたもの。コードはログに残さない。
 * 誤りの画面のあとの Enter（やり直し）は送らない。どう戻すかは呼び手が決める。
 */
export async function typeLoginCode(pane: LoginCodePane, url: string, code: string, o: { waitMs: number; stepMs: number; sleep: (ms: number) => Promise<void>; beforeType?: () => void }): Promise<LoginCodeOutcome> {
  const d = parseLoginCode(pane.capture());
  if (!d || d.url !== url) return 'mismatch';
  o.beforeType?.();
  pane.sendText(code);
  pane.sendKey('enter');
  for (let waited = 0; ; waited += o.stepMs) {
    if (pane.gone?.()) return 'gone';
    const screen = pane.capture();
    if (loginCodeRejected(screen)) return 'rejected';
    if (parseLoginCode(screen) === null) return 'accepted';
    if (waited >= o.waitMs) return 'timeout';
    await o.sleep(o.stepMs);
  }
}
