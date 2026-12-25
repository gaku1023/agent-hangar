// 子エージェントの許可の確認のサンプル。
// 子エージェント（Agent ツールで起動した裏の担い手、チームの担い手）が出す許可は、親の画面に出る。
// 題の後ろに出どころ（「· from the 〜 agent」）が付き、PermissionRequest の hook は来ない（登録の permission も空のまま）。
// BG_AGENT_BASH は実機（Claude Code 2.1.336、tmux、Mac、幅 120）の capture-pane -p から、確認とその周りだけを切り出した。
// 作業の場所は /Users/dev/work/proj に、親の返答の行は英語の文に置き換えた。
// TEAM_AGENT_BASH は、チームの担い手の許可（親が受け取って出し直す確認）の形。
// 本体（2.1.336）の処理では、選択肢が Yes と No だけになる（yesOrNoOnly）。題と罫線の並びは BG_AGENT_BASH と同じ部品で描く。

const RULE = '╌'.repeat(120);
const SOLID = '─'.repeat(120);

/** 裏の子エージェント probe の Bash の許可（実機）。 */
export const BG_AGENT_BASH = `
⏺ Started the background agent probe.

✻ Waiting for 1 background agent to finish

${SOLID}
 Bash command · from the probe agent

 Tip: auto mode handles these prompts for you — choose "switch to auto mode" below

 Create probe file and print done
${RULE}
 touch ./probe-a.txt && echo done
${RULE}

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and always allow access to /Users/dev/work/proj from this project
   3. Yes, and switch to auto mode · auto mode handles these prompts for you
   4. No

 Esc to cancel · Tab to amend · ctrl+x ctrl+k twice to stop background agents · ctrl+x r to report unwanted prompt
`;

/** チームの担い手 s1-wing の Bash の許可（Yes と No だけ）。 */
export const TEAM_AGENT_BASH = `
${SOLID}
 Bash command · from the s1-wing agent

 Commit the study
${RULE}
 cd /d/work; git add studies && git commit -m "wing ratio"
${RULE}

 Do you want to proceed?
 ❯ 1. Yes
   2. No

 Esc to cancel · Tab to amend
`;

/**
 * 子エージェント recompute の Read の許可（実機、Claude Code、psmux、Windows、幅 120）。
 * NAS のパスは \\\\nas\\share\\work に、親の返答の行は英語の文に置き換えた。
 * ファイルの確認なので、罫線の間は Read(パス) である。
 */
export const AGENT_READ_NAS = `
● The fetch agent is still waiting for its list.

${SOLID}
 Read file · from the recompute agent
${RULE}
 Read(\\\\nas\\share\\work\\pdfs\\3227_2015-07-22.pdf)
${RULE}
 Do you want to proceed?
 ❯ 1. Yes
   2. No

 Tab to amend · ctrl+x r to report unwanted prompt · Esc to cancel
`;

/** 子エージェント writer の Edit の許可（手元の Edit の実機の形に、出どころを足した）。 */
export const AGENT_EDIT = `
${SOLID}
 Edit file · from the writer agent
 notes\\a.txt
${RULE}
 1  alpha
 2 -beta
 2 +BETA
${RULE}
 Do you want to make this edit to a.txt?
 ❯ 1. Yes
   2. No

 Esc to cancel · Tab to amend
`;

// AGENT_LAUNCH_ESCALATED は実機（Claude Code 2.1.357、psmux、Windows、幅 120）の capture-pane -p から切り出した。
// 子エージェントが Agent ツールで孫エージェントを立てようとし、auto mode が 3 回続けて止めたあとに出る確認である。
// 下の罫線と問いの間に、auto mode の案内の塊（縦線つきの数行）が挟まる。依頼の名前と作業の場所は置き換えた。
/** 子エージェント general-purpose の Agent の許可（auto mode の止めが続いたあと、実機）。 */
export const AGENT_LAUNCH_ESCALATED = `
● The background agents are still running.

${SOLID}
 Tool use · from the general-purpose agent
 │ Launch a new agent
${RULE}
 Agent(probe F)
${RULE}
 │ Auto mode needs your confirmation for this tool.
 │ 3 consecutive actions were blocked. Please review the transcript before continuing.
 │
 │ Latest blocked action: [Unauthorized Access]

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for Agent commands in D:\\work\\proj
   3. No

 tab to amend · ctrl+x ctrl+k twice to stop background agents · esc to cancel
`;

/** BG_AGENT_BASH に、auto mode の止めが続いたあとの案内の塊を挟んだ形（題と罫線は実機と同じ部品）。 */
export const BG_AGENT_BASH_ESCALATED = BG_AGENT_BASH.replace(
  ` touch ./probe-a.txt && echo done\n${RULE}\n`,
  ` touch ./probe-a.txt && echo done\n${RULE}\n │ Auto mode needs your confirmation for this tool.\n │ 3 consecutive actions were blocked. Please review the transcript before continuing.\n │\n │ Latest blocked action: [Data Exfiltration]\n`,
);

/**
 * 子エージェント general-purpose の Read の許可が 4 件並んだときの 1 件目（実機、Claude Code 2.1.357、psmux、Windows、幅 120）。
 * 題の行の右端に並びの数（1 of 4）が付き、PDF の Read は罫線の間のパスの後ろに「 · pages 1-4」が付く。
 * NAS のパスは \\\\nas\\share\\work に置き換えた。
 */
export const AGENT_READ_PAGES_QUEUED = `
✻ Waiting for 4 background agents to finish

${SOLID}
 Read file · from the general-purpose agent                                                                      1 of 4
${RULE}
 Read(\\\\nas\\share\\work\\pdfs\\9252_2025-06-20_board.pdf · pages 1-4)
${RULE}
 Do you want to proceed?
 ❯ 1. Yes
   2. No

 tab to amend · ctrl+x ctrl+k twice to stop background agents · esc to cancel
`;

/**
 * 子エージェント general-purpose の Read の許可（実機、Claude Code 2.1.357、psmux、Windows、幅 198）。
 * 題の行の右端に「ctrl+x r to report unwanted prompt」の案内が付き、罫線の間は縦線つきの、引数の名前を書いた形になる。
 * 親の AskUserQuestion が後ろで待っているときに出た。NAS のパスは \\\\nas\\share\\work に置き換えた。
 */
export const AGENT_READ_REPORT_HINT = `
● The background agents are still running.

${'─'.repeat(198)}
 Read file · from the general-purpose agent${' '.repeat(120)}ctrl+x r to report unwanted prompt

${'╌'.repeat(198)}
 │ Read(file_path: "\\\\nas\\share\\work\\CATALOG.md", allow_large: true)
${'╌'.repeat(198)}

 Do you want to proceed?
 ❯ 1. Yes
   2. No

 tab to amend · ctrl+x ctrl+k twice to stop background agents · esc to cancel
`;

/**
 * 子エージェント worker の Bash の許可（実機、Claude Code 2.1.358、psmux、Windows、幅 120）。
 * 下の罫線と問いの間に、許可を求める理由（保護されたファイル、シンボリックリンクの行き先）の縦線の塊が挟まる。
 * 済んだ親の AskUserQuestion の登録が残っているときに出ていた。パスと命令は置き換えた。
 */
export const AGENT_BASH_SENSITIVE = `
● The dashboard is ready.

${SOLID}
 Bash command · from the worker agent
 Look at the list in the saved output

${RULE}
 │ F="C:/Users/dev/.claude-2/projects/D--work/tool-results/out.txt"
 │ ; grep -E "^--- list" "$F" | cut -c1-200; date
${RULE}

 │ Claude requested permissions to edit
 │ C:\\Users\\dev\\.claude\\projects\\D--work\\tool-results\\out.txt which
 │ is a sensitive file.
 │ C:/Users/dev/.claude-2/projects/D--work/tool-results/out.txt
 │ resolves through a symlink to
 │ C:\\Users\\dev\\.claude\\projects\\D--work\\tool-results\\out.txt,
 │ which is outside the allowed working directories.

 Do you want to proceed?
 ❯ 1. Yes
   2. No

 tab to amend · ctrl+x r to report unwanted prompt · esc to cancel
`;
