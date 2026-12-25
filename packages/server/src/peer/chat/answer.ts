import { FOLDER_TRUST_TOOL, type PeerChatAsk, type PeerChatRefusal } from '@agent-hangar/shared';
import { typeLoginCode } from '../../provider/claude-code/screen/loginCode.ts';
import { parseTrustDialog, trustMoves } from '../../provider/claude-code/screen/trustDialog.ts';
import { stripControl, type PaneKey, type PaneOps } from '../../tmux/pane.ts';
import type { HookChoice } from '../../sessions/hookDecisions.ts';
import { hookChoiceOf } from './hookAnswer.ts';

/**
 * ほかの PC からの答えと割り込みを、この PC の Claude Code の画面（tmux か psmux のペイン）へ打つ。
 *
 * 方式はペインへのキー入力である。
 * PermissionRequest hook で決定を返す方式も実機で確かめた（PR の説明を見る）。
 * こちらを選んだのは、どの会話にも効き（hook は起動時の設定にしか載らない）、hook の作りを変えずに済み、画面の確認を消さないからである。
 * 確認は 1 つの事実で、先に打った方が勝つ。
 * 利用者がこの PC で先に答えれば、画面の確認は変わり、ここは打たずに断る。
 *
 * 安全のために、打つ前に必ず画面を取り込む。
 * 出ている確認が ask と同じか（許可はツールと主な引数、質問は質問の文と選択肢のラベル）を確かめ、違えば何も打たずに ask-mismatch を返す。
 * 行は番号でなくラベルで当てる。
 * 番号は固定でない（自動のモードの行があるかで変わる）。
 * 打った後はもう一度取り込み、確認が閉じたことを確かめる。
 * 数字は押した瞬間に効くので、許可の答えは 1 回のキーで済む。
 * 複数の手順にわたる答え（自由入力、複数選択）は、手順の間で画面を確かめる。
 *
 * 同じ askId への 2 度目は already-answered で、キーを打たない。
 * 答えは run ごとに 1 つずつ流すので、2 台から同時に来ても 1 回しか打たれない。
 *
 * PeerChatAsk の kind が question のとき、input は質問の文である（許可のときは主な引数）。
 * 数字と本文は sendText で、Enter と Escape と Down は sendKey で送る。
 * tmux と psmux は同じキー名で通る。
 */

/**
 * 打った後に確認が閉じるのを待つ長さと間隔。
 */
const CLOSE_WAIT_MS = 4000;
const CLOSE_STEP_MS = 100;
/** ログインのコードを送ってから、画面が変わる（受け付けられるか、誤りが出る）のを待つ長さ。サーバとのやり取りがあるので長めにする。 */
const LOGIN_WAIT_MS = 15000;
/**
 * hook で答えを決めてから、スクリプトが受け取る（または確認が閉じる）のを待つ長さ。
 * 過ぎたら決めた答えを取り下げて、画面のキーで打つ。
 */
const HOOK_DELIVER_MS = 1500;
/**
 * 複数選択で、確認の画面が出るのを待つ長さ。
 */
const REVIEW_WAIT_MS = 2000;
/**
 * 答えた askId を覚えておく長さと数。
 */
export const ANSWERED_TTL_MS = 10 * 60_000;
export const ANSWERED_MAX = 256;
/** 走っているターンの印を探す、画面の末尾の行数。 */
const RUNNING_TAIL_LINES = 8;

export type AnswerPane = {
  capture(): string;
  sendKey(key: PaneKey): void;
  sendText(text: string): void;
};

export type AnswerRefusal = Extract<PeerChatRefusal, 'ask-mismatch' | 'already-answered' | 'session-unknown' | 'code-rejected'>;
/**
 * 断りの理由は計画の一覧のままにし、sent だけを足す。
 * sent が真は、キーを打った後に断ったこと（確認が閉じなかった、確認の画面が出なかった）。
 * 偽か無しは、何も打っていないこと。
 * sent が真の断りは、答えが画面に到着したかもしれない。呼び手は「打っていない断り」と同じに扱わない。
 * 残る危険：古い ask への答えが、同じ見た目の新しい確認に当たりうる。
 * 照合は画面の文字だけなので、同じ命令の確認が続けて出れば区別できない。
 * この期間は、頼みの期限（60 秒）と、答えた askId の記録（ANSWERED_TTL_MS）で抑える。
 */
export type AnswerResult = { ok: true; label: string } | { ok: false; reason: AnswerRefusal; sent?: boolean };
/**
 * sent が偽は、止める相手（走っているターン）がいなかったこと。
 */
export type InterruptResult = { ok: true; sent: boolean } | { ok: false; reason: Extract<AnswerRefusal, 'ask-mismatch' | 'session-unknown'> };

export type PeerAnswererDeps = {
  /**
   * run の画面。
   * run が無い、終わっている、画面が無いときは null。
   */
  pane: (runId: string) => AnswerPane | null;
  /**
   * run の作業ディレクトリ（Claude Code を起動した場所）。
   * ファイルのツールの確認は、cwd からの相対のパスを出すので、絶対の ask と突き合わせるのに使う。
   * 分からなければ null（相対と絶対は突き合わせられず、同じ文字のときだけ通す）。
   */
  cwd?: (runId: string) => string | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * PermissionRequest の hook で答える口（sessions/hookDecisions.ts）。
   * 待ちがあり、答えが hook の形で言えるとき（hookAnswer.ts）は、画面にキーを打たずにこれで答える。
   * 無い、または言えない答えは、今までどおり画面のキーで打つ。
   */
  hook?: {
    decide(runId: string, ask: PeerChatAsk & { screenChecked?: boolean }, choice: HookChoice): { id: string } | null;
    delivered(id: string): boolean;
    withdraw(id: string): void;
  };
  answeredTtlMs?: number;
  maxAnswered?: number;
};

export type PeerAnswerer = {
  /**
   * 画面の確認が ask と同じと確かめてから、keys（ask.options の key）と text で答える。
   * */
  answerAsk(runId: string, ask: PeerChatAsk, keys: string[], text?: string): Promise<AnswerResult>;
  /**
   * 走っているターンにだけ Escape を打つ。
   * 確認が出ているときの Escape は断りになるので、打たずに断る。
   */
  interruptRun(runId: string): Promise<InterruptResult>;
};

/**
 * PaneOps の tmuxName の画面を、AnswerPane として見る。
 */
export function answerPaneOf(panes: Pick<PaneOps, 'capture' | 'sendKey' | 'sendText'>, tmuxName: string): AnswerPane {
  return {
    capture: () => panes.capture(tmuxName),
    sendKey: (key) => panes.sendKey(tmuxName, key),
    sendText: (text) => panes.sendText(tmuxName, text),
  };
}

// ---- 画面の読み取り ----

export type DialogOption = {
  /**
   * 画面の番号。
   * */
  n: number;
  /**
   * 1 行目のラベル（チェックの箱は除く）。
   * */
  first: string;
  /**
   * 折り返した続きの行をつないだラベル。
   * */
  full: string;
  /**
   * 1 行目の下の続きの行をつないだ文（無ければ空）。
   * 質問では選択肢の説明（description）の行である（hostView.ts が説明として見せる）。
   */
  rest: string;
  /**
   * 複数選択の箱の印。
   * 箱の無い行は null。
   */
  checked: boolean | null;
};

export type DialogFile = {
  /**
   * 題がさすツール。
   * Edit file は Edit と MultiEdit、Create file と Overwrite file は Write。
   */
  tools: string[];
  /**
   * 画面に出ているパス。
   * cwd からの相対のことがあり、長いと左が … で切れる。
   * 読めなければ空。
   */
  path: string;
  /**
   * 問いの文の頭（ファイル名の前まで）。
   * 問いがファイル名を含まない確認（Read）は null。
   */
  lead: string | null;
};

export type DialogStep = { index: number | null; total: number; submit: boolean };

export type Dialog = {
  kind: 'permission' | 'question';
  options: DialogOption[];
  /**
   * 選択肢の上の行（質問の文、または Do you want…）。
   * */
  question: string;
  /**
   * 確認の上の一続きの文字（空白を除く）。
   * 引数の照合に使う。
   */
  above: string;
  /**
   * 許可の確認の、2 本の罫線に挟まれた文字（命令や引数の本体）。
   * 罫線が 2 本見つからなければ null。
   */
  ruled: string | null;
  /**
   * 確認の頭の見出し（ツールの題名を含む行）の文字。
   * 小文字。
   */
  header: string;
  /**
   * 確認の題（罫線で挟んだ本体の上の見出しの 1 行目）。
   * 小文字で、空白の連なりは 1 つにする。
   * 罫線で挟んだ本体が読めなければ null。
   * 題の後ろの出どころ（「· from the 〜 agent」など）は除く（fromAgent が立つ）。
   */
  title: string | null;
  /**
   * 子エージェントやワークフローの許可の確認（題の後ろに出どころが付く）か。
   * この確認は PermissionRequest の hook を通らないので、登録の許可の中身（親の hook）を当てない。
   * 罫線で挟んだ本体が読めず title が null のときも、枠の 1 行目の出どころで立つ。
   */
  fromAgent: boolean;
  /**
   * 画面の確認の枠の文字（確認の頭の実線の下から、最後の選択肢まで）。照合用の形にそろえる（screenBlockOf）。
   * 頭の実線が見つからなければ null。
   */
  screen: string | null;
  /**
   * ファイルのツール（Edit、Write、NotebookEdit、Read）の確認のとき、その中身。
   * 見出しの題で決める（Bash などの命令の確認は null）。
   * 罫線の間は差分で引数ではないので、パスは見出しの 2 行目（Read は罫線の間の Read(パス)）から読む。
   */
  file: DialogFile | null;
  /**
   * MCP のツールの許可の確認のとき、その中身（mcpDialogOf）。ほかの確認は null。
   */
  mcp: DialogMcp | null;
  /**
   * 1 回の呼び出しに質問が複数ある確認か（step が null でないこと）。
   * */
  manyQuestions: boolean;
  /**
   * 質問が複数ある確認の、今のタブ。問いが 1 つの確認は null。
   * total は問いの数（Submit のタブを数えない）。
   * submit は最後の確認のタブ（Submit answers と Cancel の行）。そのとき index は null。
   * index は 1 始まりで、頭の行の最初の ☐（まだ答えていない問い）である。
   * 今のタブは色で示され、文字の取り込みには出ないので、答えた順に進むと見なしている。
   * ☐ が無いのに確認のタブでもなければ（答えた問いへ戻った）、null。
   */
  step: DialogStep | null;
  /**
   * 質問が複数ある確認の、まだ答えていない問いの数（頭の行の ☐ の数。Submit の箱は数えない）。
   * 問いが 1 つの確認は 0。
   */
  unanswered: number;
  /**
   * 選択肢に箱がある（複数選択）か。
   * */
  multi: boolean;
  /**
   * カーソル（❯）のある行の番号。
   * 番号の行に ❯ が無ければ null（番号の無い Next や Submit の行にいるか、読めない）。
   */
  cursor: number | null;
};

/**
 * MCP のツールの許可の確認の中身。
 * server は画面のサーバーの名前、name はツールの表示名（set_turn_intent なら Set Turn Intent）。
 * args は 2 本の罫線に挟まれた引数の行（引数の無いツールは罫線が出ず、空）。
 */
export type DialogMcp = { server: string; name: string; args: string };

const OPTION_RE = /^\s*([❯>›]\s*)?(\d{1,2})\.\s+(?:\[([ ✔✓xX]?)\]\s*)?(\S.*?)\s*$/;
/**
 * 罫線の行。
 * 本物の罫線は左端（列 0）から始まる。
 * 命令や差分の本文の行は、先頭に空白か行番号が付くので、本文に罫線の文字を並べても罫線とは読まない。
 */
const RULE_RE = /^[╌─┄━]{8,}\s*$/;
/**
 * 罫線の幅。
 * 画面の幅いっぱいなので、同じ確認の罫線は同じ幅になる。
 */
const ruleWidth = (l: string): number => l.trimEnd().length;
const FOOTER_RE = /esc to cancel|enter to (?:select|confirm)/i;
const CHIP_RE = /[☐☒☑✔✓]/g;
const CHIP_ONE_RE = /[☐☒☑✔✓]/;
const DO_YOU_WANT_RE = /^\s*do you want\b/i;
/**
 * 質問で、折り返す長い問いの各行の頭に付く縦線（2.1.325 の実機、questionDialogs.fixtures.ts）。
 * 2.1.357 は確認の枠全体を 2 字下げて描くので、縦線の前の空白も許す（questionDialogs.2357.fixtures.ts）。
 * 当てるのは選択肢のすぐ上の問いの行から上だけである。許可の確認ではその行が「Do you want …」なので、
 * 命令や MCP の説明の本文の縦線（ │ cd …）は問いとして読まない。
 */
const QUOTE_BAR_RE = /^\s*│ ?/;
/**
 * 下の破線と問いの間に出る、決まった案内の行（2.1.319 の命令の確認）。
 * 決まった文だけを許し、ほかの行が挟まれば本体を読まない。
 */
const GAP_NOTICE_RE = /^\s*this command requires approval\s*$/i;
/**
 * auto mode が続けて止めたあとの確認（2.1.357）で、下の罫線と問いの間に出る案内の塊。
 * 頭の行は決まった文で、続く行は縦線（│）で始まる。頭の行のない縦線の塊は許さない。
 */
const ESCALATION_HEAD_RE = /^\s*│\s*auto mode needs your confirmation for this tool\.\s*$/i;
const BAR_LINE_RE = /^\s*│/;

/** 下の罫線と問いの間が、空行と決まった案内の行と auto mode の案内の塊だけか。 */
function gapIsNotice(gap: string[]): boolean {
  let inEscalation = false;
  for (const l of gap) {
    if (l.trim() === '') { inEscalation = false; continue; }
    if (GAP_NOTICE_RE.test(l)) { inEscalation = false; continue; }
    if (ESCALATION_HEAD_RE.test(l)) { inEscalation = true; continue; }
    if (inEscalation && BAR_LINE_RE.test(l)) continue;
    return false;
  }
  return true;
}
/**
 * 確認の見出しは、画面いっぱいの実線（─）の下に始まり、差分や引数を挟む破線（╌）の上で終わる。
 * 3 本の罫線は左端から始まり、同じ幅である。
 */
const SOLID_RE = /^─{8,}\s*$/;
const DASHED_RE = /^╌{8,}\s*$/;
/** 折り返した問いの上の行を探す行数。 */
const WRAP_LINES = 3;
/** 見出しの塊の行数の上限（題とパスと、NotebookEdit の説明の行）。 */
const HEAD_MAX = 5;
/** 題を探す行数の上限（題、Tip、モデルの書いた説明の行）。 */
const TITLE_LINES = 8;
/**
 * 命令の確認の題。
 * hook の許可が無いとき、答えてよいのはこの題の確認だけである（ほかの確認は、画面の本体を input にして答えさせない）。
 * 2.1.319 の実機で確かめたのは Bash command だけ。
 */
const COMMAND_TITLES = new Set(['bash command']);
export const isCommandTitle = (title: string): boolean => COMMAND_TITLES.has(title);
/**
 * 子エージェントが Agent ツールで別のエージェントを立てる確認（題は Tool use に出どころ、罫線の間は Agent(説明) の 1 行）。
 * 子エージェントの許可は hook が来ないので、ツールと input はこの形のときだけ画面から組む。
 * 2.1.357 の実機（Windows）で確かめた。
 */
const AGENT_LAUNCH_RE = /^Agent\([^\n]*\)$/;
export const agentLaunchOf = (d: Dialog): string | null => {
  if (!d.fromAgent || d.title !== 'tool use' || d.ruled === null) return null;
  const body = d.ruled.trim();
  return AGENT_LAUNCH_RE.test(body) ? body : null;
};
/**
 * 見出しの範囲の行数（確認の最初の罫線の上）。
 */
const HEADER_WINDOW = 4;
/**
 * 確認の上を読む行数。
 */
const ABOVE_LINES = 40;

export const strip = (s: string): string => s.replace(/\s+/g, '');
/** 端末に打つ本文を整える（tmux/pane.ts の stripControl）。 */
export { stripControl };

/**
 * ファイルのツールの確認の題。
 * 見出しの 1 行目がこれと等しいときだけ、ファイルの確認と読む（知らない題は読まず、照合は断る）。
 * lead は問いの文の頭で、null は問いが Do you want to proceed? の確認（罫線の間が ツール名(引数) の 1 行になる Read）。
 * 2.1.319 の実機で確かめた（fileDialogs.fixtures.ts）。
 * MultiEdit のツールはこの版には無く、Edit file に MultiEdit の名も当てておく。
 */
const FILE_TITLES: Record<string, { tools: string[]; lead: string | null }> = {
  'edit file': { tools: ['Edit', 'MultiEdit'], lead: 'Do you want to make this edit to ' },
  'create file': { tools: ['Write'], lead: 'Do you want to create ' },
  'overwrite file': { tools: ['Write'], lead: 'Do you want to overwrite ' },
  'edit notebook': { tools: ['NotebookEdit'], lead: 'Do you want to make this edit to ' },
  'read file': { tools: ['Read'], lead: null },
};
const CALL_RE = /^([A-Za-z_]\w*)\(([\s\S]*)\)$/;

/** MCP のツールの確認の題（2.1.332 の実機、mcpDialogs.fixtures.ts）。 */
const MCP_TITLE_RE = /^\s*tool use\s*$/i;
/** 題の下の「サーバー — ツールの表示名 Tool: (MCP)」の行。 */
const MCP_HEAD_RE = /^\s*(\S+) — (\S.*?) Tool: \(MCP\)\s*$/;
/** 罫線の下の、サーバーが書いたツールの説明。「About the … Tool:」の行と、頭に縦線の付いた本文の行が続く。 */
const MCP_ABOUT_RE = /^\s*About the \S+ — .+ Tool:\s*$/;
const MCP_ABOUT_BODY_RE = /^\s+│/;
/** 説明が長くて切ったときに、説明の下に出る決まった案内の行（2.1.332 の実機）。 */
const MCP_EXPAND_RE = /^\s*\(ctrl\+o to expand description\)\s*$/i;

/**
 * 問い（qTop 行から）の上にある、MCP のツールの許可の確認を読む。
 * 実線、題（Tool use）、サーバーとツールの行、（破線、引数、破線）、（ツールの説明、（切ったときの案内の行））、問いの順でなければ null。
 * 罫線は左端から始まり、破線は 2 本とも実線と同じ幅でなければならない。
 * 説明の本文の行は頭に縦線が付くので、サーバーが説明に見出しや罫線を書いても、確認の行の偽物にならない。
 */
function mcpDialogOf(lines: string[], qTop: number): DialogMcp | null {
  let k = qTop - 1;
  const skipBlank = (): void => { while (k >= 0 && lines[k]!.trim() === '') k--; };
  skipBlank();
  // ツールの説明（無いこともある）。長い説明は切られ、下に決まった案内の行が出る。
  if (k >= 0 && MCP_EXPAND_RE.test(lines[k]!)) k--;
  let body = k;
  while (body >= 0 && MCP_ABOUT_BODY_RE.test(lines[body]!)) body--;
  if (body >= 0 && MCP_ABOUT_RE.test(lines[body]!)) { k = body - 1; skipBlank(); }
  else if (body !== k) return null;
  // 引数（引数の無いツールは罫線ごと出ない）。
  let args = '';
  let dashed = -1;
  if (k >= 0 && DASHED_RE.test(lines[k]!)) {
    const bottom = k;
    let top = bottom - 1;
    while (top >= 0 && !RULE_RE.test(lines[top]!)) top--;
    if (top < 0 || !DASHED_RE.test(lines[top]!) || ruleWidth(lines[top]!) !== ruleWidth(lines[bottom]!)) return null;
    args = lines.slice(top + 1, bottom).map((l) => l.trim()).filter((l) => l !== '').join('\n');
    dashed = top;
    k = top - 1;
    skipBlank();
  }
  const head = k >= 0 ? MCP_HEAD_RE.exec(lines[k]!) : null;
  if (!head) return null;
  k--;
  skipBlank();
  if (k < 0 || !MCP_TITLE_RE.test(lines[k]!)) return null;
  k--;
  skipBlank();
  if (k < 0 || !SOLID_RE.test(lines[k]!)) return null;
  if (dashed >= 0 && ruleWidth(lines[k]!) !== ruleWidth(lines[dashed]!)) return null;
  return { server: head[1]!, name: head[2]!, args };
}

/**
 * 問い（qTop 行から）の上にある、実線、見出し、破線、中身、破線の確認を、ファイルの確認として読む。
 * 実線、題、パス、（説明の行）、破線、差分、破線、問いの順でなければ null。
 * 3 本の罫線は左端から始まり、同じ幅でなければならない。
 * 本文の行は先頭に空白か行番号が付くので、見出しや罫線の偽物は作れない。
 * Read は、罫線の間が Read(パス) の 1 行だけであること。
 */
function fileDialogOf(lines: string[], qTop: number): DialogFile | null {
  let bottom = qTop - 1;
  while (bottom >= 0 && lines[bottom]!.trim() === '') bottom--;
  if (bottom < 0 || !DASHED_RE.test(lines[bottom]!)) return null;
  let top = bottom - 1;
  while (top >= 0 && !RULE_RE.test(lines[top]!)) top--;
  if (top < 0 || !DASHED_RE.test(lines[top]!) || ruleWidth(lines[top]!) !== ruleWidth(lines[bottom]!)) return null;
  const head: string[] = [];
  let solid = -1;
  for (let k = top - 1; k >= 0 && head.length <= HEAD_MAX; k--) {
    const l = lines[k]!;
    if (RULE_RE.test(l)) {
      if (SOLID_RE.test(l) && ruleWidth(l) === ruleWidth(lines[top]!)) solid = k;
      break;
    }
    if (l.trim() !== '') head.unshift(l.trim());
  }
  if (solid < 0 || head.length === 0) return null;
  // 子エージェントの確認は、題の後ろに出どころ（「· from the 〜 agent」）が付くので、除いてから引く。
  const spec = FILE_TITLES[splitSource(titleKey(head[0]!)).title!];
  if (!spec) return null;
  if (spec.lead === null) {
    const body = lines.slice(top + 1, bottom).filter((l) => l.trim() !== '');
    const m = body.length === 1 ? CALL_RE.exec(body[0]!.trim()) : null;
    return { tools: spec.tools, lead: null, path: m && m[1] === spec.tools[0] ? m[2]!.trim().replace(READ_PAGES_RE, '') : '' };
  }
  return { tools: spec.tools, lead: spec.lead, path: head[1] ?? '' };
}

/**
 * 上の罫線（topAbs 行）の上にある見出しの 1 行目を、確認の題として返す。
 * 左端の罫線（確認の頭の実線）か画面の頭までを見出しとし、行が多すぎるときは null にする。
 */
/**
 * 題の後ろの出どころ（2.1.336。子エージェント、ワークフロー、クラウドの担い手、プラグイン）。
 * 題は小文字にしてから当てる。担い手の名前は空白を含まない。
 */
const SOURCE_SUFFIX_RE = / · from (?:the \S+ agent|a subagent|the ".+" workflow|a workflow|a remote cloud agent|the \S+ plugin|a plugin)$/;

/**
 * 題の行の右端に出る、題ではない文字（2.1.357）。
 * 確認が複数並ぶときの並びの数（「1 of 4」）と、報告の案内（「ctrl+x r to report unwanted prompt」）で、両方が並ぶこともある。
 */
const TITLE_RIGHT_RE = /(?:\s+(?:\d+ of \d+|ctrl\+x r to report unwanted prompt))+\s*$/i;
/** 題の行を比較用の形（小文字、空白をつめ、右端の題ではない文字を除く）にする。 */
const titleKey = (line: string): string => line.replace(TITLE_RIGHT_RE, '').trim().replace(/\s+/g, ' ').toLowerCase();
/**
 * PDF の Read の確認で、パスの後ろに出るページの範囲（「 · pages 1-4」）。
 * この形だけを外し、ほかの後ろの文字はパスに残す（照合が断る）。
 */
const READ_PAGES_RE = / · pages \d+(?:-\d+)?$/;

/** 題から出どころを除いたものと、出どころが付いていたか。 */
function splitSource(title: string | null): { title: string | null; fromAgent: boolean } {
  if (title === null) return { title, fromAgent: false };
  const bare = title.replace(SOURCE_SUFFIX_RE, '');
  return { title: bare, fromAgent: bare !== title };
}

function titleAbove(lines: string[], topAbs: number): string | null {
  const head: string[] = [];
  for (let k = topAbs - 1; k >= 0; k--) {
    const l = lines[k]!;
    if (RULE_RE.test(l)) break;
    if (l.trim() === '') continue;
    head.unshift(l.trim());
    if (head.length > TITLE_LINES) return null;
  }
  return head.length > 0 ? titleKey(head[0]!) : null;
}

/** 照合用にそろえた罫線の行。 */
const SCREEN_RULE = '╌'.repeat(8);
/** 選択肢の行のカーソル（❯）。押す前に矢印で動くので、照合では空白にする。 */
const CURSOR_RE = /^(\s*)❯ /;

/**
 * 画面の確認の枠の文字を、照合と表示の形にして返す。
 * 確認の頭の実線（最初の選択肢から ABOVE_LINES 行以内）の下から、最後の選択肢とその続きの行までを取る。
 * 各行の右の空白を除き、罫線の行は短い罫線に、カーソルは空白にし、題の行の右端の並びの数と報告の案内（TITLE_RIGHT_RE）は除く。
 * 前後の空行は除く。頭の実線が無ければ null。
 */
function screenBlockOf(lines: string[], firstOption: number, lastOption: number): string | null {
  let top = -1;
  for (let k = firstOption - 1; k >= Math.max(0, firstOption - ABOVE_LINES); k--) {
    if (SOLID_RE.test(lines[k]!)) { top = k; break; }
  }
  if (top < 0) return null;
  let end = lastOption + 1;
  while (end < lines.length && /^ {3,}\S/.test(lines[end]!) && !RULE_RE.test(lines[end]!) && !FOOTER_RE.test(lines[end]!)) end++;
  const out = lines.slice(top + 1, end).map((l) => (RULE_RE.test(l) ? SCREEN_RULE : l.trimEnd().replace(CURSOR_RE, '$1  ')));
  const firstText = out.findIndex((l) => l.trim() !== '');
  if (firstText < 0) return null;
  out[firstText] = out[firstText]!.replace(TITLE_RIGHT_RE, '');
  while (out.length > 0 && out[out.length - 1]!.trim() === '') out.pop();
  return out.slice(firstText).join('\n');
}

/**
 * 画面から、出ている確認（番号つきの選択肢と下の案内の行がある塊）を読む。
 * 無ければ null。
 */
export function parseDialog(screen: string): Dialog | null {
  const lines = screen.replace(/\r/g, '').split('\n');
  // 問いの縦線を外す前の行（画面の枠の文字に使う）。
  const orig = lines.slice();
  const optionAt: { i: number; n: number; text: string; checked: boolean | null; here: boolean }[] = [];
  lines.forEach((line, i) => {
    const m = OPTION_RE.exec(line);
    if (m) optionAt.push({ i, n: Number(m[2]), text: m[4]!, checked: m[3] === undefined ? null : m[3].trim() !== '', here: m[1] !== undefined });
  });
  // 最後の 1 番から、番号が 1 つずつ増える行を選択肢とする。
  // 罫線や説明の行が間に入ってもよい。
  let start = -1;
  for (let k = optionAt.length - 1; k >= 0; k--) if (optionAt[k]!.n === 1) { start = k; break; }
  if (start < 0) return null;
  const group = [optionAt[start]!];
  for (let k = start + 1; k < optionAt.length; k++) {
    if (optionAt[k]!.n !== group[group.length - 1]!.n + 1) break;
    group.push(optionAt[k]!);
  }
  const last = group[group.length - 1]!;
  // アシスタントの番号つきの箇条書きと見分ける。
  // 確認の下には、必ず案内の行（Esc to cancel など）がある。
  // ただし問いが複数ある質問の最後の確認のタブ（Ready to submit your answers? と Submit answers・Cancel）には、
  // 実機（2.1.326）で案内の行が出ない。その形だけは案内の行なしで確認とみなす。
  // 2.1.332 では「Ready to submit your answers?」の行も出ない。そのときは、頭の行（← … ✔ Submit →）の下に「Review your answers」の見出しがあることで見分ける。
  const submitTab = group.length === 2 && SUBMIT_ROW_RE.test(group[0]!.text) && /^cancel$/i.test(group[1]!.text.trim())
    && (lines.slice(Math.max(0, group[0]!.i - 4), group[0]!.i).some((l) => /ready to submit your answers\?/i.test(l)) || reviewBelowTabs(lines, group[0]!.i));
  if (!submitTab && !lines.slice(last.i + 1, last.i + 9).some((l) => FOOTER_RE.test(l))) return null;

  const first = group[0]!;
  // 2.1.339 の問いが複数ある質問のタブの行（Ask  …  Submit）。答えた問いへ戻ったタブでは、選んだ行の後ろに「 ✔」が付くので外す。
  const askTabs = askTabLineAt(lines.slice(Math.max(0, first.i - ABOVE_LINES), first.i));
  const options: DialogOption[] = group.map((g, k) => {
    const end = k + 1 < group.length ? group[k + 1]!.i : lines.length;
    const text = askTabs !== undefined ? g.text.replace(PICKED_MARK_RE, '') : g.text;
    const rest: string[] = [];
    for (let j = g.i + 1; j < end; j++) {
      const l = lines[j]!;
      if (!/^ {3,}\S/.test(l) || RULE_RE.test(l) || FOOTER_RE.test(l)) break;
      rest.push(l.trim());
    }
    return { n: g.n, first: text, full: [text, ...rest].join(' '), rest: rest.join(' '), checked: g.checked };
  });

  let q = first.i - 1;
  while (q >= 0 && (lines[q]!.trim() === '' || RULE_RE.test(lines[q]!))) q--;
  // 長いファイル名の問い（Do you want to create …）は 2 行に折り返す。
  // 最後の行は文の続きなので、すぐ上に続く行に Do you want… の頭があるときは、つないで 1 つの問いとして読む。
  // つなぐのは、その問いがファイルの確認として読めるときだけにする（質問を許可の確認に変えない）。
  let qTop = q;
  // 折り返す長い質問の問いは、各行の頭に縦線（│ ）が付く（2.1.325）。
  // 左端から続く縦線の行を 1 つの問いとして読み、縦線を外す（見出しの範囲の照合にも外した文を使う）。
  const barred = q >= 0 && QUOTE_BAR_RE.test(lines[q]!);
  if (barred) {
    while (qTop > 0 && QUOTE_BAR_RE.test(lines[qTop - 1]!)) qTop--;
    for (let k = qTop; k <= q; k++) lines[k] = lines[k]!.replace(QUOTE_BAR_RE, '');
  }
  let file = barred ? null : fileDialogOf(lines, q);
  const mcp = barred || file ? null : mcpDialogOf(lines, qTop);
  if (!barred && q >= 0 && !DO_YOU_WANT_RE.test(lines[q]!)) {
    for (let k = q - 1; k >= 0 && q - k <= WRAP_LINES; k--) {
      const l = lines[k]!;
      if (l.trim() === '' || RULE_RE.test(l) || CHIP_ONE_RE.test(l)) break;
      if (DO_YOU_WANT_RE.test(l)) {
        const f = fileDialogOf(lines, k);
        if (f) { qTop = k; file = f; }
        break;
      }
    }
  }
  const question = q >= 0 ? lines.slice(qTop, q + 1).map((l) => l.trim()).join(' ') : '';
  const aboveLines = lines.slice(Math.max(0, first.i - ABOVE_LINES), first.i);
  // 確認の最初の罫線（許可の確認は命令を 2 本の罫線で挟む）の上の数行を、見出しの範囲にする。
  const rules = aboveLines.map((l, i) => (RULE_RE.test(l) ? i : -1)).filter((i) => i >= 0);
  const top = rules.length >= 2 ? rules[rules.length - 2]! : aboveLines.length;
  // 罫線で挟んだ本体は、2 本が同じ幅で、下の罫線のすぐ下が問いの行（間は空行か決まった案内の行だけ）のときだけ読む。
  // 命令の本文に罫線の文字を並べても、本文の行は左端から始まらないので罫線にならない。
  let ruled: string | null = null;
  if (rules.length >= 2) {
    const rt = rules[rules.length - 2]!;
    const rb = rules[rules.length - 1]!;
    const base = Math.max(0, first.i - ABOVE_LINES);
    const gap = lines.slice(base + rb + 1, qTop);
    if (ruleWidth(aboveLines[rt]!) === ruleWidth(aboveLines[rb]!) && gapIsNotice(gap)) {
      ruled = aboveLines.slice(rt + 1, rb).join('\n');
    }
  }
  const source = splitSource(ruled === null ? null : titleAbove(lines, Math.max(0, first.i - ABOVE_LINES) + top));
  const title = source.title;
  const frame = screenBlockOf(orig, first.i, last.i);
  // 本体が読めない確認（罫線と問いの間に、許可を求める理由の塊などが挟まる）でも、出どころだけは枠の 1 行目から読む。
  // 見落とすと、子エージェントの確認に、登録にある親の別の確認を当ててしまう。
  const fromAgent = source.fromAgent || (ruled === null && frame !== null && splitSource(titleKey(frame.split('\n')[0]!)).fromAgent);
  const headerLines = aboveLines.slice(Math.max(0, top - HEADER_WINDOW), top).filter((l) => l.trim() !== '');
  const body = rules.length >= 2 ? aboveLines.slice(Math.max(0, top - HEADER_WINDOW)) : aboveLines;

  // 質問の頭の「← ☐ 質問 ✔ Submit →」の行（2.1.339 は「Ask  質問 ✔   質問   Submit」の行）。
  // Submit を除いたタブの数が 2 以上なら、質問が複数ある。
  const chipLine = askTabs ?? aboveLines.find((l) => (l.match(CHIP_RE)?.length ?? 0) > 0 && !OPTION_RE.test(l));
  const step = chipLine ? stepOf(chipLine, options) : null;

  return {
    kind: /^do you want\b/i.test(question) ? 'permission' : 'question',
    options,
    question,
    above: strip(body.join('\n')),
    ruled,
    file,
    mcp,
    header: headerLines.join(' ').toLowerCase(),
    title,
    fromAgent,
    screen: frame,
    manyQuestions: step !== null,
    step,
    unanswered: chipLine && step ? questionTabs(chipLine).filter((t) => t.mark === '☐').length : 0,
    multi: options.some((o) => o.checked !== null),
    cursor: group.find((g) => g.here)?.n ?? null,
  };
}

/**
 * 行 at の上（ABOVE_LINES 行まで）に、2.1.339 の頭の行（Ask … Submit）があるか、
 * 頭の行（← … ✔ Submit →）と、その下の「Review your answers」の見出しがあるか。
 * 見出しは左端から始まる 1 行だけを見る（会話の本文の引用は頭に空白か記号が付く）。
 */
function reviewBelowTabs(lines: string[], at: number): boolean {
  // 2.1.339 の頭の行（Ask … Submit）は「Review your answers」の見出しを出さない。頭の行（すぐ上が確認の頭の実線のもの）があれば確認のタブとみなす。
  if (askTabLineAt(lines.slice(Math.max(0, at - ABOVE_LINES), at)) !== undefined) return true;
  let review = false;
  for (let k = at - 1; k >= Math.max(0, at - ABOVE_LINES); k--) {
    const l = lines[k]!;
    if (/^review your answers\s*$/i.test(l)) review = true;
    else if (CHIP_ONE_RE.test(l) && /✔\s*submit/i.test(l) && !OPTION_RE.test(l)) return review;
  }
  return false;
}

/** 頭の行の 1 つの箱と、その後ろの見出し。 */
const TAB_RE = /([☐☒☑✔✓])\s*([^☐☒☑✔✓←→]*)/g;
/** 最後の確認のタブの、送る行。 */
const SUBMIT_ROW_RE = /^submit answers\b/i;

/**
 * 2.1.339 の問いが複数ある質問の頭の行（`  Ask  色 ✔   数   Submit`）。
 * 箱の印は無く、今のタブは反転（文字の取り込みには出ない）、答えた問いは見出しの後ろに ✔ が付く。
 * 見出しの間は 2 つ以上の空白で区切られる。
 */
const ASK_TABS_RE = /^\s*Ask {2,}(\S.*?) {2,}Submit\s*$/;
/** 答えた問いへ戻ったタブで、選んだ行の後ろに付く印。 */
const PICKED_MARK_RE = /\s+✔$/;

/**
 * 確認の上の行（lines）から、2.1.339 の頭の行を探す。
 * 会話の本文の偽物と見分けるため、すぐ上（空行を除く）が左端からの実線（確認の頭）であるものだけにする。
 */
function askTabLineAt(lines: string[]): string | undefined {
  for (let k = lines.length - 1; k >= 0; k--) {
    if (!ASK_TABS_RE.test(lines[k]!)) continue;
    let up = k - 1;
    while (up >= 0 && lines[up]!.trim() === '') up--;
    if (up >= 0 && SOLID_RE.test(lines[up]!)) return lines[k]!;
  }
  return undefined;
}

/**
 * 頭の行の、問いのタブ（見出しが Submit の箱を除く）。
 * 2.1.339 の形は、✔ の付いたタブを答えた（✔）、付かないタブをまだ答えていない（☐）として、以前の形と同じ印にそろえる。
 */
function questionTabs(chipLine: string): { mark: string; label: string }[] {
  const ask = ASK_TABS_RE.exec(chipLine);
  if (ask) return ask[1]!.split(/ {2,}/).map((t) => (PICKED_MARK_RE.test(t) ? { mark: '✔', label: t.replace(PICKED_MARK_RE, '') } : { mark: '☐', label: t.trim() }));
  return [...chipLine.matchAll(TAB_RE)].map((m) => ({ mark: m[1]!, label: m[2]!.trim() })).filter((t) => !/^submit$/i.test(t.label));
}

/**
 * 頭の行（`← ☒ voicebox ☐ 進め方 ✔ Submit →`）から、今のタブを読む。
 * 見出しが Submit の箱は問いに数えない。
 * 問いが 2 つ以上でなければ null。
 */
function stepOf(chipLine: string, options: DialogOption[]): DialogStep | null {
  const tabs = questionTabs(chipLine);
  if (tabs.length < 2) return null;
  if (options.some((o) => SUBMIT_ROW_RE.test(o.first))) return { index: null, total: tabs.length, submit: true };
  const open = tabs.findIndex((t) => t.mark === '☐');
  return { index: open >= 0 ? open + 1 : null, total: tabs.length, submit: false };
}

/**
 * ツール名の題名への現れ方。
 * 見出しがこの語のどれかを含めば、同じツールとみなす。
 */
const TOOL_WORDS: Record<string, string[]> = {
  Bash: ['bash'],
  Edit: ['edit'],
  MultiEdit: ['edit'],
  Write: ['write', 'create', 'overwrite'],
  Read: ['read'],
  NotebookEdit: ['notebook'],
  WebFetch: ['fetch'],
  WebSearch: ['search'],
  Glob: ['glob', 'search'],
  Grep: ['grep', 'search'],
};

function toolMatches(ask: PeerChatAsk, d: Dialog): boolean {
  // 質問のツールは AskUserQuestion で、題名がない。
  // MCP のツールは題名の形が決まらないので、引数の照合に任せる。
  if (!ask.tool || ask.kind !== 'permission' || ask.tool.startsWith('mcp__')) return true;
  const words = TOOL_WORDS[ask.tool] ?? [ask.tool.toLowerCase()];
  return words.some((w) => d.header.includes(w));
}

/**
 * 主な引数（許可）か質問の文（質問）が、画面と同じか。
 * input が無い、または空なら、何とも照合できないので通さない（どの確認にも当たってしまう）。
 * 許可は、2 本の罫線に挟まれた文字と、空白を除いて等しいことを求める。
 * 部分一致にしない（短い ask が長い命令に当たる）。
 * モデルが書く説明の行は罫線の外なので、照合に入らない。
 * 画面が長い命令を省略記号（… か ...）で切っているときだけ、見えている頭が ask の頭と同じなら通す。
 */
function inputMatches(ask: PeerChatAsk, d: Dialog): boolean {
  const want = strip(ask.input ?? '');
  if (want === '') return false;
  if (ask.kind === 'question') return d.above.includes(want);
  if (d.ruled === null) return false;
  const got = strip(d.ruled);
  if (got === want) return true;
  const elided = /(?:…|\.\.\.)$/.test(got);
  const head = got.replace(/(?:…|\.\.\.)$/, '');
  return elided && head !== '' && want.startsWith(head);
}

// ---- ファイルのパス ----

const TRUNC_RE = /^(?:…|\.\.\.)/;
/**
 * パスの比較用の形。
 * 前後の空白だけを除き、内側の空白は残す（my file.txt と myfile.txt は別のファイルである）。
 * 区切りは / にそろえる。
 */
const slashed = (p: string): string => p.trim().replace(/\\/g, '/');
const isAbsolute = (p: string): boolean => /^(?:[A-Za-z]:)?\//.test(p);
/** 空白の連なりを 1 つにする（折り返した問いの文の比較に使う）。 */
const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();

/**
 * パスを、cwd を根にした絶対のパス（区切りは /、. と .. は正規化する）にする。
 * ドライブ文字つきは大小を無視する（Windows）。
 * 相対なのに cwd が無いとき、左が … で切れているとき、~ で始まるとき、.. が根より上へ出るときは null。
 */
export function resolvePath(p: string, cwd: string | null): string | null {
  const s = slashed(p);
  if (s === '' || TRUNC_RE.test(s) || s.startsWith('~')) return null;
  let full = s;
  if (!isAbsolute(s)) {
    if (cwd === null || cwd === '') return null;
    full = `${slashed(cwd)}/${s}`;
    if (!isAbsolute(full)) return null;
  }
  const drive = /^[A-Za-z]:/.exec(full)?.[0] ?? '';
  const segs: string[] = [];
  for (const seg of full.slice(drive.length).split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (segs.length === 0) return null;
      segs.pop();
    } else segs.push(seg);
  }
  const out = `${drive}/${segs.join('/')}`;
  return drive ? out.toLowerCase() : out;
}

/**
 * ask のパス（hook が送信した絶対パス）が、確認に出ているパスと同じファイルか。
 * 確認のパスは cwd からの相対で出ることがあるので、cwd を根にして絶対にしてから比べる。
 * 確認のパスは長いと左が … で切れる。
 * 切れていれば、ask の絶対パスがその末尾で終わることを求める（切れ目は区切りの途中でもよい）。
 * ask も切れていれば、同じ文字であることだけを求める。
 * 内側の空白は残して比べる。
 */
export function samePath(want: string, shown: string, cwd: string | null): boolean {
  const w = slashed(want);
  const s = slashed(shown);
  if (w === '' || s === '') return false;
  if (w === s) return true;
  const wCut = TRUNC_RE.test(w);
  const sCut = TRUNC_RE.test(s);
  if (wCut && sCut) return false;
  if (!wCut && !sCut) {
    const rw = resolvePath(w, cwd);
    return rw !== null && rw === resolvePath(s, cwd);
  }
  const full = resolvePath(wCut ? s : w, cwd);
  const tail = (wCut ? w : s).replace(TRUNC_RE, '');
  if (full === null || tail === '') return false;
  return full.endsWith(/^[A-Za-z]:/.test(full) ? tail.toLowerCase() : tail);
}

const baseName = (p: string): string => slashed(p).split('/').filter(Boolean).pop() ?? '';

/**
 * ファイルの確認が ask と同じか。
 * ask のツールが題のさすツールで、パスが同じファイルで、問いの文が期待どおりであること。
 * 問いの文は、題ごとの決まった形に ask のファイル名を入れたものと、空白の連なりを 1 つにして等しいことを求める。
 * Read の問いは Do you want to proceed? に等しいこと。
 * 罫線の間の差分は見ない（ask は差分を持たない）。
 */
function fileMatches(ask: PeerChatAsk, f: DialogFile, d: Dialog, cwd: string | null): boolean {
  if (!ask.tool || !f.tools.includes(ask.tool)) return false;
  if (!ask.input || f.path === '' || !samePath(ask.input, f.path, cwd)) return false;
  if (f.lead === null) return collapse(d.question) === 'Do you want to proceed?';
  const base = baseName(ask.input);
  if (base === '' || TRUNC_RE.test(base)) return false;
  return collapse(d.question) === collapse(`${f.lead}${base}?`);
}

/**
 * 画面の確認が ask と同じか（種類、ツールと主な引数または質問の文、複数選択か）。
 * 選択肢のラベルは行を当てるときに見る。
 * ファイルのツールの確認は、差分でなくパスで照合する（cwd は相対のパスを絶対にするのに使う）。
 */
export function dialogMatches(ask: PeerChatAsk, d: Dialog, cwd: string | null = null): boolean {
  if (d.kind !== ask.kind || d.multi !== ask.multi) return false;
  // 中身を読み取れなかった確認は、画面の枠の文字が一字一句同じときだけ当てる。
  if (ask.screen !== undefined) return d.screen !== null && d.screen === ask.screen;
  if (d.step) return stepMatches(ask, d, d.step);
  if (d.file) return ask.kind === 'permission' && fileMatches(ask, d.file, d, cwd);
  if (d.mcp) return ask.kind === 'permission' && mcpMatches(ask, d.mcp);
  // hook の許可が無い ask（ツールが無い）は、命令の確認にだけ当てる。
  // 知らない題の確認は、画面の本体を input にしても答えさせない。
  if (ask.kind === 'permission' && !ask.tool && !(d.title !== null && isCommandTitle(d.title))) return false;
  // Agent の許可は、子エージェントの Agent の起動の形の確認にだけ当てる（題の語の部分一致には頼らない）。
  if (ask.kind === 'permission' && ask.tool === 'Agent' && agentLaunchOf(d) === null) return false;
  return toolMatches(ask, d) && inputMatches(ask, d);
}

/** 名前の比較用の形。小文字にし、英数字のほかを除く（set_turn_intent と Set Turn Intent が同じになる）。 */
const nameKey = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * MCP のツールの確認は、hook の許可のツール（mcp__サーバー__ツール）が画面のサーバーと表示名に合い、ask の input が画面の引数と空白を除いて等しいときだけ通す。
 * 画面の表示名からツールの名前は戻せないので、hook の許可の無い ask（ツールが無い）は通さない。
 * 引数の無いツールは、input も画面の引数も空で等しい（ツールの名前の一致だけで当てる）。
 */
function mcpMatches(ask: PeerChatAsk, d: DialogMcp): boolean {
  const m = ask.tool ? /^mcp__(.+?)__(.+)$/.exec(ask.tool) : null;
  if (!m) return false;
  if (nameKey(m[1]!) !== nameKey(d.server) || nameKey(m[2]!) !== nameKey(d.name)) return false;
  return strip(ask.input ?? '') === strip(d.args);
}

/**
 * 質問が複数ある確認は、今のタブの問いだけに当てる（1 問ずつ答える）。
 * 確認の上には前の問いの文（会話の本文や、確認のタブの答えの一覧）が残りうるので、上の一続きの文字でなく、今のタブの問いの文と、空白を除いて等しいことを求める。
 * 確認のタブかどうかも ask の step と合わせる。
 * タブの中の複数選択も答える（進み方は answer の multi の手順。2.1.332 の実機で確かめた）。
 */
function stepMatches(ask: PeerChatAsk, d: Dialog, step: DialogStep): boolean {
  if (ask.kind !== 'question') return false;
  if (ask.step && (ask.step.submit === true) !== step.submit) return false;
  const want = strip(ask.input ?? '');
  return want !== '' && strip(d.question) === want;
}

/**
 * ラベルが完全に一致する行。
 * ちょうど 1 つのときだけ返す（0 や複数は null）。
 */
function rowByLabel(d: Dialog, label: string): DialogOption | null {
  const want = strip(label);
  const hits = d.options.filter((o) => strip(o.first) === want || strip(o.full) === want);
  return hits.length === 1 ? hits[0]! : null;
}

/**
 * 自由入力の行（「Type something.」か「Other」）。
 */
function otherRow(d: Dialog): DialogOption | null {
  const hits = d.options.filter((o) => /^(?:type something|other)\b/i.test(o.first));
  return hits.length === 1 ? hits[0]! : null;
}

/**
 * 走っているターンの印（案内に「esc to interrupt」が出る）。
 */
const RUNNING_RE = /esc to interrupt/i;
/**
 * 走っているターンのもう一つの印（動いている間の行。`✢ Roosting… (9s · ↓ 451 tokens)`）。
 * 案内の行を自前の表示（statusline や mode の行）が占めると、「esc to interrupt」は出ない（2.1.319 の実機）。
 * 終わったあとの行（`✻ Brewed for 15s · done 17:46`）は … と括弧を持たないので当たらない。
 */
const SPINNER_RE = /^[·✢✳✶✻✽*]\s+\S[^(\n]*…\s+\(\d/m;

// ---- 答える ----

/**
 * 答える手順の途中で、画面が思っていた形でなくなったことを表す。
 * それ以上は打たない。
 */
class Stop extends Error {}

export function createPeerAnswerer(deps: PeerAnswererDeps): PeerAnswerer {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const ttl = deps.answeredTtlMs ?? ANSWERED_TTL_MS;
  const max = deps.maxAnswered ?? ANSWERED_MAX;
  /**
   * 答えた askId と、覚えておく期限。
   * Map は入れた順なので、古い順に捨てられる。
   */
  const answered = new Map<string, number>();
  const queues = new Map<string, Promise<unknown>>();

  const remember = (askId: string): void => {
    answered.delete(askId);
    answered.set(askId, now() + ttl);
    while (answered.size > max) answered.delete(answered.keys().next().value!);
  };
  const isAnswered = (askId: string): boolean => {
    const t = now();
    for (const [id, until] of answered) if (until <= t) answered.delete(id);
    return answered.has(askId);
  };

  /**
   * run ごとに 1 つずつ流す。
   * 2 台からの答えや、答えと割り込みが、キーを混ぜない。
   */
  function queued<T>(runId: string, op: () => Promise<T>): Promise<T> {
    const next = (queues.get(runId) ?? Promise.resolve()).catch(() => {}).then(op);
    queues.set(runId, next);
    void next.finally(() => { if (queues.get(runId) === next) queues.delete(runId); }).catch(() => {});
    return next;
  }

  async function waitUntil(pane: AnswerPane, ok: (screen: string) => boolean, ms: number): Promise<boolean> {
    for (let waited = 0; ; waited += CLOSE_STEP_MS) {
      if (ok(pane.capture())) return true;
      if (waited >= ms) return false;
      await sleep(CLOSE_STEP_MS);
    }
  }

  /**
   * ask の確認が、もう画面に無いこと。
   * 別の確認に替わっていても、ask の確認は閉じたとみなす。
   */
  const closed = (ask: PeerChatAsk, cwd: string | null) => (screen: string): boolean => {
    const d = parseDialog(screen);
    return d === null || !dialogMatches(ask, d, cwd);
  };

  /**
   * hook に決めた答えをスクリプトが受け取る（または、確認がもう閉じた）のを待つ。受け取らなければ false。
   * pane が null は、画面から確認が読めないとき（閉じたかどうかを画面では見られない）で、受け取りだけを見る。
   */
  async function waitHookDelivered(pane: AnswerPane | null, ask: PeerChatAsk, cwd: string | null, id: string): Promise<boolean> {
    for (let waited = 0; ; waited += CLOSE_STEP_MS) {
      if (deps.hook!.delivered(id) || (pane !== null && closed(ask, cwd)(pane.capture()))) return true;
      if (waited >= HOOK_DELIVER_MS) return false;
      await sleep(CLOSE_STEP_MS);
    }
  }

  async function answer(runId: string, ask: PeerChatAsk, keys: string[], rawText: string | undefined): Promise<AnswerResult> {
    // 本文は send-keys -l で打つので、制御文字（CR、ESC など）が入ると、途中で確定したり次の入力に落ちたりする。
    // 改行とタブは空白にし、ほかの制御文字は除く（stripControl）。
    // 空白しか残らない本文は、何も打たずに断る。
    const text = rawText === undefined ? undefined : stripControl(rawText);
    if (text !== undefined && rawText !== '' && text.trim() === '') return { ok: false, reason: 'ask-mismatch' };
    const refuse = (reason: AnswerRefusal, sent = false): AnswerResult => (sent ? { ok: false, reason, sent: true } : { ok: false, reason });
    if (isAnswered(ask.askId)) return refuse('already-answered');
    const pane = deps.pane(runId);
    if (!pane) return refuse('session-unknown');

    const hasText = text !== undefined && text !== '';
    // 入力の形そのものが、確認の種類と合わなければ、画面を見るまでもなく断る。
    if (ask.kind === 'permission' && (keys.length !== 1 || hasText)) return refuse('ask-mismatch');
    if (ask.kind === 'question' && !ask.multi && (hasText ? keys.length !== 0 : keys.length !== 1)) return refuse('ask-mismatch');
    if (ask.kind === 'question' && ask.multi && keys.length === 0 && !hasText) return refuse('ask-mismatch');
    if (hasText && !ask.allowText) return refuse('ask-mismatch');
    if (new Set(keys).size !== keys.length) return refuse('ask-mismatch');
    const chosen = keys.map((k) => ask.options.find((o) => o.key === k));
    if (chosen.some((o) => !o)) return refuse('ask-mismatch');
    const labels = chosen.map((o) => o!.label);

    // 会話の前に出るフォルダの信頼の確認は、番号が無い形があり、hook も無い。専用の道で答える。
    // ログイン切れの /login のコード入力の画面。選択肢は無く、コードの文を打つ。
    if (ask.loginUrl !== undefined) return answerLoginCode(pane, ask, hasText ? text! : '', refuse);
    if (ask.tool === FOLDER_TRUST_TOOL) return answerTrust(pane, ask, keys[0]!, labels[0]!, refuse);

    const dialog = parseDialog(pane.capture());
    const cwd = deps.cwd?.(runId) ?? null;
    if (!dialog || !dialogMatches(ask, dialog, cwd)) {
      // 画面の枠で見せた確認は、画面が変わっていれば断る（hook の待ちには当てない）。
      if (ask.screen !== undefined) return refuse('ask-mismatch');
      // 画面から読めない確認（ファイルのツールの確認など）は、hook の待ちが同じ確認なら、hook で答える。待ちが無ければ断る。
      // 待ちはツールと主な引数（質問は問いの文）で確認と突き合わせる。待ちは登録が許可の待ちを抜けたら閉じるので、古い確認には合わない。
      const choice = deps.hook ? hookChoiceOf(ask, labels, hasText ? text : undefined) : null;
      const hooked = choice ? deps.hook!.decide(runId, ask, choice) : null;
      if (!hooked) return refuse('ask-mismatch');
      if (!(await waitHookDelivered(null, ask, cwd, hooked.id))) {
        deps.hook!.withdraw(hooked.id);
        return refuse('ask-mismatch');
      }
      remember(ask.askId);
      return { ok: true, label: [...labels, ...(hasText ? [text!] : [])].join(', ') };
    }
    // 質問は、ask が見せた選択肢がすべて画面にあるときだけ通す（別の質問に取り違えない）。
    if (ask.kind === 'question' && ask.options.some((o) => !rowByLabel(dialog, o.label))) return refuse('ask-mismatch');
    const rows = labels.map((l) => rowByLabel(dialog, l));
    if (rows.some((r) => !r)) return refuse('ask-mismatch');
    const other = hasText ? otherRow(dialog) : null;
    if (hasText && !other) return refuse('ask-mismatch');
    // hook の待ちがあり、答えが hook で言えるなら、キーを打たずに hook で答える。
    const choice = deps.hook && !dialog.step && ask.screen === undefined ? hookChoiceOf(ask, labels, hasText ? text : undefined) : null;
    // ここでは画面の確認と照合済みなので、MCP のツールは hook の待ちにツールの名前で当ててよい（sessions/hookDecisions.ts の screenChecked）。
    const hooked = choice ? deps.hook!.decide(runId, { ...ask, screenChecked: true }, choice) : null;
    if (hooked) {
      const settled = await waitHookDelivered(pane, ask, cwd, hooked.id);
      if (settled) {
        remember(ask.askId);
        if (!(await waitUntil(pane, closed(ask, cwd), CLOSE_WAIT_MS))) return refuse('ask-mismatch', true);
        return { ok: true, label: [...labels, ...(hasText ? [text!] : [])].join(', ') };
      }
      // スクリプトが来ない。決めた答えを取り下げて、画面のキーで打つ。
      deps.hook!.withdraw(hooked.id);
    }
    // 番号は数字 1 つで打つ。2 桁の行は 2 回のキーになり、別の行に当たるので断る。
    if (rows.some((r) => r!.n > 9) || (other && other.n > 9)) return refuse('ask-mismatch');
    // 問いが複数ある質問のタブの中の複数選択は、打つ前に手順を決める（決められなければ打たずに断る）。
    const tabPlan = ask.kind === 'question' && ask.multi && dialog.step ? multiTabPlan(dialog, rows as DialogOption[]) : undefined;
    if (tabPlan === null) return refuse('ask-mismatch');

    // ここから先は打つ。
    // 途中で止まっても、同じ確認に 2 度は打たせない。
    remember(ask.askId);
    try {
      if (tabPlan) {
        for (const n of tabPlan.toggles) pane.sendText(String(n));
        if (hasText) {
          for (let i = 0; i < tabPlan.toOther; i++) pane.sendKey('down');
          pane.sendText(text!);
          pane.sendKey('down');
        } else {
          for (let i = 0; i < tabPlan.toOther + 1; i++) pane.sendKey('down');
        }
        // 自由入力の下の行（Next か Submit）で Enter を押すと、次のタブか確認のタブへ進む。
        pane.sendKey('enter');
      } else if (ask.kind === 'permission' || !ask.multi) {
        if (hasText) {
          pane.sendText(String(other!.n));
          pane.sendText(text!);
          pane.sendKey('enter');
        } else {
          pane.sendText(String(rows[0]!.n));
        }
      } else {
        for (const r of rows) pane.sendText(String(r!.n));
        const stepsToOther = other ? other.n - 1 : null;
        const otherRowN = otherRow(dialog)?.n;
        if (stepsToOther !== null) {
          for (let i = 0; i < stepsToOther; i++) pane.sendKey('down');
          pane.sendText(text!);
          pane.sendKey('down');
        } else {
          // Submit の行は Other の次にある。
          // Other の行までの数だけ下ると着く。
          if (otherRowN === undefined) throw new Stop();
          for (let i = 0; i < otherRowN; i++) pane.sendKey('down');
        }
        pane.sendKey('enter');
        // 確認の画面（Submit answers と Cancel）を確かめてから、もう一度 Enter で確定する。
        if (!(await waitUntil(pane, (s) => /submit answers/i.test(s), REVIEW_WAIT_MS))) throw new Stop();
        pane.sendKey('enter');
      }
    } catch (e) {
      if (e instanceof Stop) return refuse('ask-mismatch', true);
      throw e;
    }
    // 確認が閉じたことを確かめる。
    // 閉じなければ、打ったキーは受け付けられていない。
    if (!(await waitUntil(pane, closed(ask, cwd), CLOSE_WAIT_MS))) return refuse('ask-mismatch', true);
    // 質問が複数ある確認の問いに答えたら、確認のタブが出たときだけ続けて送る。
    if (dialog.step && !dialog.step.submit) await submitWhenAllAnswered(pane);
    return { ok: true, label: [...labels, ...(hasText ? [text!] : [])].join(', ') };
  }

  /**
   * フォルダの信頼の確認に答える。画面を読み直し、確認が同じフォルダのもので、選んだ行がそこにあるときだけ打つ。
   * カーソルのある行と選んだ行の差だけ up か down を送り、カーソルが選んだ行に着いたのを確かめてから Enter を送る。
   * 番号の無い画面があるので、番号のキーは使わない。確認が画面から消えたら答えたことにする（No は claude が終わる）。
   * カーソルが読めないときは、何も打たずに断る（No に当たると claude が終わる）。
   */
  async function answerTrust(pane: AnswerPane, ask: PeerChatAsk, key: string, label: string, refuse: (r: AnswerRefusal, sent?: boolean) => AnswerResult): Promise<AnswerResult> {
    const d = parseTrustDialog(pane.capture());
    if (!d || strip(d.path) !== strip(ask.input ?? '')) return refuse('ask-mismatch');
    const row = d.options.find((o) => o.key === key);
    const to = d.options.findIndex((o) => o.key === key);
    if (!row || strip(row.label) !== strip(label)) return refuse('ask-mismatch');
    const moves = trustMoves(d, key);
    if (!moves) return refuse('ask-mismatch');
    remember(ask.askId);
    for (let i = 0; i < moves.count; i++) pane.sendKey(moves.key);
    if (moves.count > 0 && !(await waitUntil(pane, (s) => parseTrustDialog(s)?.cursor === to, CLOSE_WAIT_MS))) return refuse('ask-mismatch', true);
    pane.sendKey('enter');
    // 確認が閉じたことを確かめる。No で claude が終わると画面も無くなるので、読めなくなったことも閉じたとみなす。
    for (let waited = 0; ; waited += CLOSE_STEP_MS) {
      let screen = '';
      try { screen = pane.capture(); } catch { return { ok: true, label }; }
      if (parseTrustDialog(screen) === null) return { ok: true, label };
      if (waited >= CLOSE_WAIT_MS) return refuse('ask-mismatch', true);
      await sleep(CLOSE_STEP_MS);
    }
  }

  /**
   * ログインのコード入力の画面に答える。画面を読み直し、同じ URL の画面のときだけコードを打って Enter を送る。
   * 打ったあと、画面がログインの画面でなくなれば成功。誤りの画面（OAuth error）が出たら、Enter を 1 回送って方法の選択へ戻し、code-rejected で断る。
   * コードはログにも答えの記録（label）にも残さない。
   */
  async function answerLoginCode(pane: AnswerPane, ask: PeerChatAsk, code: string, refuse: (r: AnswerRefusal, sent?: boolean) => AnswerResult): Promise<AnswerResult> {
    if (code.trim() === '' || ask.loginUrl === undefined) return refuse('ask-mismatch');
    const outcome = await typeLoginCode(pane, ask.loginUrl, code, { waitMs: LOGIN_WAIT_MS, stepMs: CLOSE_STEP_MS, sleep, beforeType: () => remember(ask.askId) });
    if (outcome === 'mismatch') return refuse('ask-mismatch');
    if (outcome === 'timeout') return refuse('ask-mismatch', true);
    if (outcome === 'rejected') {
      pane.sendKey('enter');
      return refuse('code-rejected', true);
    }
    return { ok: true, label: '' };
  }

  /**
   * 問いが複数ある質問の、タブの中の複数選択に答える手順を決める。
   * 2.1.332 の実機（Mac の tmux と Windows の psmux）で確かめた動き：
   * 数字のキーはその行の箱を付け外しし、カーソルは動かさない。
   * 自由入力の行（Type something）は、カーソルをそこに置いて文字を打つと箱が付く。
   * その下の番号の無い行（Next、最後の問いは Submit）で Enter を押すと、次のタブへ進む。
   * toggles は打つ数字（選んだ行の箱が付き、ほかの行の箱が外れるように、今の印と違う行だけ）。
   * toOther はカーソルから自由入力の行までの Down の数。
   * カーソルが読めない、自由入力の行が無い、自由入力の行にこの PC の文字が入っている（箱が付いている）ときは null。
   */
  function multiTabPlan(d: Dialog, chosen: DialogOption[]): { toggles: number[]; toOther: number } | null {
    const other = otherRow(d);
    if (!other || other.checked !== false || d.cursor === null || d.cursor > other.n) return null;
    const want = new Set(chosen.map((r) => r.n));
    const toggles = d.options.filter((o) => o !== other && o.checked !== null && o.checked !== want.has(o.n)).map((o) => o.n);
    if (toggles.some((n) => n > 9)) return null;
    return { toggles, toOther: other.n - d.cursor };
  }

  /**
   * 質問が複数ある確認の問いに答えた後、最後の確認のタブが出たら「Submit answers」を選ぶ。
   * 利用者は問いに答え終えた時点で送るつもりなので、確認のタブを改めて聞かない。
   * 次の問いのタブや別の確認が出たら、何もしない。
   * REVIEW_WAIT_MS のうちに確認のタブが出なければ、何もしない。
   * 確認のタブに ☐（まだ答えていない問い）が残るとき（利用者が手で飛ばした等）は押さず、確認のタブを確認として残す。
   * 押すのは、行のラベルを照合したうえで、その行の番号のキー 1 つである。
   */
  async function submitWhenAllAnswered(pane: AnswerPane): Promise<void> {
    for (let waited = 0; ; waited += CLOSE_STEP_MS) {
      const d = parseDialog(pane.capture());
      if (d?.step?.submit) {
        if (d.unanswered > 0) return;
        const row = rowByLabel(d, 'Submit answers');
        if (row && row.n <= 9) pane.sendText(String(row.n));
        return;
      }
      if (d) return;
      if (waited >= REVIEW_WAIT_MS) return;
      await sleep(CLOSE_STEP_MS);
    }
  }

  async function interrupt(runId: string): Promise<InterruptResult> {
    const pane = deps.pane(runId);
    if (!pane) return { ok: false, reason: 'session-unknown' };
    const screen = pane.capture();
    // 確認が出ているときの Escape は、断ると同じ。
    // 答えのつもりのない断りを打たない。
    if (parseDialog(screen)) return { ok: false, reason: 'ask-mismatch' };
    // 印は画面の末尾（案内の行）に出る。
    // 本文やアシスタントの出力に同じ語があっても、走っているとは見なさない。
    const tail = screen.replace(/\r/g, '').split('\n').filter((l) => l.trim() !== '').slice(-RUNNING_TAIL_LINES).join('\n');
    if (!RUNNING_RE.test(tail) && !SPINNER_RE.test(tail)) return { ok: true, sent: false };
    pane.sendKey('escape');
    return { ok: true, sent: true };
  }

  return {
    answerAsk: (runId, ask, keys, text) => queued(runId, () => answer(runId, ask, keys, text)),
    interruptRun: (runId) => queued(runId, () => interrupt(runId)),
  };
}
