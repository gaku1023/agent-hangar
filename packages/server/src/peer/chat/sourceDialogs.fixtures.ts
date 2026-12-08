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
