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


// 以下は hangar が起動した会話（Claude Code 2.1.332、tmux、Mac、幅 120）の、hangar の MCP のツールの確認（2026-11-30）。

/** 説明が長いツール（mcp__hangar__get_usage、引数なし）。説明の下に「(ctrl+o to expand description)」の行が出る。 */
export const MCP_LONG_DESCRIPTION = `
⏺ Calling hangar…

────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 Tool use
 hangar — Get Usage Tool: (MCP)

 About the hangar — Get Usage Tool:
 │ agent-hangar: Claude の 5 時間と 7
 │ 日の使用制限の使用率と最終更新時刻。ステータスラインから受信した最新の値。上の 3…
 (ctrl+o to expand description)

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for hangar — Get Usage commands in /Users/dev/work/proj
   3. No

 Esc to cancel · Tab to amend
`;

/** 引数の文が長いツール（mcp__hangar__set_turn_intent）。引数は「text:」の下に縦線つきで出る。 */
export const MCP_ARG_BLOCK = `
⏺ Calling hangar…

────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 Tool use
 hangar — Set Turn Intent Tool: (MCP)
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 text:
   │ 確かめ用に hangar の get_usage を引数なしで 1 回だけ呼び、結果を報告する。
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 About the hangar — Set Turn Intent Tool:
 │ agent-hangar: このターンで何のために何をするかを 1〜2 文(200
 │ 字まで)で書く。ターンを始めたときと方針を変えたときに呼ぶ。hangar の右パネルに表示される。

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for hangar — Set Turn Intent commands in /Users/dev/work/proj
   3. No

 Esc to cancel · Tab to amend
`;
