/**
 * 会話の利用者の文から、PC が末尾に足した添付の画像のパスの行（appendPaths）を外す。
 * PC は、届いた画像を drops に `<時刻>-<番号>-<名前>` で置き、文の後に空行を挟んでパスを 1 行ずつ足す。
 * 会話のページは、そのパスの行を出さずに、画像の印を枚数だけ出す（試作の案 A、2026-12-04）。
 * 名前はスマホの会話の送信（phone-chat-N）、ほかの PC の送信（peer-N）、スマホの起動（phone-N）の画像。
 */

const DROP_IMAGE = /[\\/]drops[\\/]\d+-\d+-(?:phone-chat|peer|phone)-\d+\.(?:jpe?g|png|webp)$/i;

/** 1 行が drops の画像のパスか。quotePath の包み（' と "）を外して見る。 */
function isDropImageLine(line: string): boolean {
  let s = line.trim();
  if (s.length >= 2 && (s[0] === "'" || s[0] === '"') && s.at(-1) === s[0]) s = s.slice(1, -1);
  return DROP_IMAGE.test(s);
}

export function splitSentImages(text: string): { body: string; images: number } {
  const at = text.lastIndexOf('\n\n');
  const head = at < 0 ? '' : text.slice(0, at);
  const tail = at < 0 ? text : text.slice(at + 2);
  const lines = tail.split('\n').filter((l) => l.trim() !== '');
  if (lines.length === 0 || !lines.every(isDropImageLine)) return { body: text, images: 0 };
  return { body: head.trim(), images: lines.length };
}
