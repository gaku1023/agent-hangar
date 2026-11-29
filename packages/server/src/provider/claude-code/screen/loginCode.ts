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

/** 違うコードを送った後の画面（誤りと、Enter でやり直す案内がそろった画面）か。画面の末尾だけを見る。 */
export function loginCodeRejected(screen: string): boolean {
  const tail = screen.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter((l) => l !== '').slice(-6);
  return tail.some((l) => ERROR.test(l)) && tail.some((l) => RETRY.test(l));
}
