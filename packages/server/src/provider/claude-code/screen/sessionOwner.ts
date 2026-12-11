// 会話の持ち主のアカウントを問う画面（Claude Code 2.1.336 以降）。
// 別のアカウントで始めた会話を、今のログインのディレクトリで再開すると、会話の前にこの画面で止まる。
//
//   This session belongs to another account
//   Started as    another account
//   Logged in as  someone@example.com
//   ❯ Exit Claude Code
//     Change login
//     Copy to someone@example.com and continue
//   enter to confirm · esc to exit     （2.1.344 までは Enter・Esc と大文字）
//
// 組織が同じなら「Continue this session as …」（同じ ID のまま続ける）と「Continue, and don't ask again …」も出る。
// 「Copy to … and continue」は、続けて「Copy this session to …?」で Continue と Go Back を問う（2.1.345 の実物で確認。足もとの行も同じく小文字）。
// 会話を新しい ID の本文へ写して（Branch）その ID で続ける。元の本文は始めたアカウントに残る。

/**
 * stage は問いの段（owner は持ち主の問い、confirm は写す前の確かめ）。
 * cursor は今の選択（❯）の位置、target は選ぶ選択肢の位置（どちらも選択肢の並びの 0 始まり）。
 * copies は、選ぶと会話が新しい ID へ写ること（同じ ID のまま続ける選択肢を選ぶときは false）。
 */
export type SessionOwnerScreen = { stage: 'owner' | 'confirm'; cursor: number; target: number; copies: boolean };

const OWNER_TITLE = /^This session belongs to another account$/;
const CONFIRM_TITLE = /^Copy this session to .+\?$/;
// 2.1.345 で小文字（enter to confirm · esc to exit）に変わった。大小を区別しない。
const FOOTER = /^enter to confirm/i;
const CONTINUE_AS = /^Continue this session as /;
const COPY = /^Copy to .+ and continue$/;
const CONTINUE = /^Continue$/;
/** 問いの見出しを、画面の末尾から何行（空行を除く）までに探すか。履歴に流れた古い問いは読まない。 */
const TAIL = 16;

/** 画面の末尾から、会話の持ち主の問いを読む。続ける選択肢が無いとき、ほかの画面では null。 */
export function parseSessionOwner(screen: string): SessionOwnerScreen | null {
  const tail = screen.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter((l) => l !== '').slice(-TAIL);
  let title = -1;
  let stage: SessionOwnerScreen['stage'] | null = null;
  for (let i = tail.length - 1; i >= 0 && title === -1; i--) {
    if (OWNER_TITLE.test(tail[i]!)) { title = i; stage = 'owner'; } else if (CONFIRM_TITLE.test(tail[i]!)) { title = i; stage = 'confirm'; }
  }
  if (title === -1 || stage === null) return null;
  const footer = tail.findIndex((l, i) => i > title && FOOTER.test(l));
  if (footer === -1) return null;
  // 選択肢は、足もとの行の直前に並ぶ。見出しと選択肢の間の行（Started as、説明の文）は、❯ を持つ行より前に来る。
  const body = tail.slice(title + 1, footer);
  const first = body.findIndex((l) => l.startsWith('❯'));
  if (first === -1) return null;
  // ❯ の行が先頭でない（上に別の選択肢がある）ときのため、説明の行を除いた連続する行を選択肢と見る。
  let start = first;
  while (start > 0 && isOption(body[start - 1]!, stage)) start--;
  const options = body.slice(start).map((l) => l.replace(/^❯\s*/, ''));
  const cursor = first - start;
  const pick = (re: RegExp): number => options.findIndex((o) => re.test(o));
  if (stage === 'confirm') {
    const target = pick(CONTINUE);
    return target === -1 ? null : { stage, cursor, target, copies: true };
  }
  const inPlace = pick(CONTINUE_AS);
  if (inPlace !== -1) return { stage, cursor, target: inPlace, copies: false };
  const copy = pick(COPY);
  return copy === -1 ? null : { stage, cursor, target: copy, copies: true };
}

/** ❯ より上の行が選択肢か（説明の行でないか）。 */
function isOption(line: string, stage: SessionOwnerScreen['stage']): boolean {
  if (stage === 'confirm') return CONTINUE.test(line) || /^Go Back$/.test(line);
  return /^(Exit Claude Code|Change login|Continue\b|Copy to )/.test(line);
}
