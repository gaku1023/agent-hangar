// 実機（Claude Code 2.1.332、tmux、Mac、幅 120）の capture-pane -p から、MCP のツールの許可の確認とその周りだけを切り出したサンプル。
// 2026-11-30 に、引数を 1 つ取るツール（set_turn_intent、text）と、引数の無いツール（list_things）を、MCP のサーバー probe で出した。
// 確認は、題（Tool use）、「サーバー — ツールの表示名 Tool: (MCP)」の行、罫線に挟まれた引数（引数が無ければ罫線ごと出ない）、ツールの説明（About …）、問いの順に出る。
// 作業の場所は /Users/dev/work/proj に置き換えた（画面の幅で切れた形のまま）。

/** 引数を 1 つ取るツール（mcp__probe__set_turn_intent、text: "hello world"）。 */
export const MCP_WITH_ARGS = `
  Calling probe…

────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 Tool use
 probe — Set Turn Intent Tool: (MCP)
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 text: "hello world"
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 About the probe — Set Turn Intent Tool:
 │ Record intent

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for probe — Set Turn Intent commands in /Users/dev/work/proj…
   3. No

 Esc to cancel · Tab to amend
`;

/** 引数の無いツール（mcp__probe__list_things）。罫線が出ない。 */
export const MCP_NO_ARGS = `
  Calling probe…

────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 Tool use
 probe — List Things Tool: (MCP)

 About the probe — List Things Tool:
 │ List things (no args)

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for probe — List Things commands in /Users/dev/work/proj…
   3. No

 Esc to cancel · Tab to amend
`;
