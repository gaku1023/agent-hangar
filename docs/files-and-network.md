# ファイルと通信

hangar がどのファイルに書き、何を追加して claude と tmux を起動し、どこへ通信するかを、ここに記載します。

## ファイルの扱い

hangar は Claude Code の設定とデータを原則として読むだけで、書き換えません。
`~/.claude/` の中に書く例外は 4 つです。

1. statusline スクリプトへの追記（「[使用量のゲージ](usage.md#使用量のゲージ)」の節、承認を求めてバックアップを作成します。アプリのボタンからは「書き込みの確認」ダイアログで承認します）。
2. 他の PC のセッションを「この PC で再開」したときのトランスクリプトのコピー。
3. Settings で有効にした Claude Code 設定の適用（デフォルトは off、適用する内容を確認してから書きます）。
4. Settings の保持期間の変更。
   `~/.claude/settings.json` の `cleanupPeriodDays` の 1 か所だけを書き換えます。

2、3、4 は、上書きの前に必ず `~/.agent-hangar/backups/` へバックアップを作成し、作成できなければ 1 バイトも書きません。
このほかに、`~/.claude/` の外にある `~/.claude.json` の `mcpServers.hangar` を `hangar mcp install` と `uninstall` が書き換え、`~/.zshrc` の 1 行を `hangar shell install` と `uninstall` が書き換えます。
サーバはどのファイルも書きません。書くのは CLI と、承認ダイアログを経たアプリだけです。
索引は `~/.agent-hangar/hangar.db` に保存します。

保持期間は Claude Code が古い会話のトランスクリプトを何日で消すかを決める設定です（Claude Code のデフォルトは 30 日）。
Claude Code は期間を過ぎたトランスクリプトを、セッションを始めたあとのクリーンアップで通知なしに削除します。
そのため hangar は設定の「一般」の節に、現在の日数と、その日数がどこで決まっているかを表示します。
期間を変えるときは、書き換える差分とバックアップの保存先（`~/.agent-hangar/backups/claude-config/<時刻>/`）を表示してから、確認のうえで書きます。
読むのはユーザー設定と組織の設定だけで、プロジェクトの設定と `--settings` は参照しません。
組織の設定（macOS は `/Library/Application Support/ClaudeCode/` など）で日数が決まっているとき、ファイルが UTF-8 として読めないとき、書式を読み取れないときは書きません。

複数のアカウントを追加すると、2 つ目以降のディレクトリ（例：`~/.claude-2`）を hangar が作成し、その中に `~/.claude` の項目（`CLAUDE.md`、`settings.json`、`skills`、`projects`、`history.jsonl` など）へのリンクを作成します。
リンクを作成するのは追加したほうのディレクトリの中だけで、`~/.claude` の中は書き換えません。
認証（Keychain の項目と `.claude.json`）は共有せず、hangar はトークンを読みません。
リンクの位置に実ファイルがあるとき（`claude doctor` などが置き換えたとき）は、中身が `~/.claude` の側と同じならリンクに戻します。
違うときは削除せずに通知します。ユーザーはアカウントの行の「修復…」で、ファイルごとに差分を見て、どちらを使うかを選べます。選ばなかったほうは `<名前>.bak-hangar-<日時>` としてバックアップします。

## hangar が起動する claude に適用する設定

hangar は自分が起動、再開、フォークする `claude` に、次の 3 つを追加します。
追加するのは起動時の引数だけで、`~/.claude/` の設定ファイルは書きません。
`claude --bg` で動いている会話へ attach するときと、ターミナルから直接 Claude Code を起動したときは、追加しません。
Settings の「連携」の「起動時に Claude Code へ適用する設定」に、3 つの一覧と、追加する指示の全文があります。
MCP の設定と hook は hangar の基本なので無効にできません。
システムプロンプトの追記のうち、区切りの問いと、ターンの意図と操作の短い説明の 2 つは、そこのスイッチで無効にできます（次に起動・再開した会話から反映されます）。

1. `--mcp-config`。
   hangar の MCP サーバ（`search_sessions`、`get_transcript`、`set_session_summary`、`update_project`、`propose_session_status`、`set_turn_intent` など）を、その会話だけに登録します。
   設定ファイルは `~/.agent-hangar/mcp/<セッション ID>.json`（権限 0600）で、中の Bearer トークンはその会話専用の秘密です。
   本体のトークンは含めません。
   トークンが `ps` に表示されないよう、引数に指定するのはファイルのパスだけです。
   会話が終わると削除します。
2. `--settings`。
   hook の設定を `~/.agent-hangar/mcp/<セッション ID>.settings.json` に配置して指定します。
   `AskUserQuestion` の前後（`PreToolUse`、`PostToolUse`、`PostToolUseFailure`）と、許可を求める画面（`PermissionRequest`、全ツール）で、hangar のスクリプトをバックグラウンド（`async`）で実行します。
   入力待ちの質問文と、許可待ちのツールとコマンドを、この PC の hangar に通知するためです。
   スクリプトは許可の判断には関与せず、何も出力しません。
3. `--append-system-prompt`。
   短い指示を、Claude Code が自分で構成するシステムプロンプトの末尾に追加します。
   中身は、プロジェクトの名前とパス、未完の TODO（最大 10 件）、過去のセッションを MCP の `search_sessions` と `get_transcript` で参照できること、そして次の指示です。
   - 依頼を終えたときと、方針が変わったとき、中断するときに、`set_session_summary` で題名、要約、進捗、次のステップを更新する。
   - TODO が完了したと判断したら、`update_project` で根拠を添えて提案する（完了にするのはユーザーです）。
   - ユーザーが終了を示したとき、CI やレビューなど外部のイベントを待つと言ったとき、このセッションでやることが残っていないとエージェントが判断したときに、ターンの終わりに `AskUserQuestion` で「このセッションをどうしますか」と聞く（Done、Paused、まだ続ける）。
     自分で全部完了したと判断しただけのときは聞かず、ステータスの提案だけを出す。一部の作業が完了しただけのときや、修正のやり取りの途中でも聞かない。
     予定やイベント、別の会話から起動した会話では聞かず、質問で待機せずに要約と提案で終える。
     設定の「作業の区切りで Done／Paused を確認する」で無効にできます。無効にしても、ステータスの提案と自動の Done は続きます。
   - ターンの始めと方針を変えたときに、`set_turn_intent` でそのターンの意図を書く。
   - Bash と Agent の `description` を短く（20 字程度）書く。
     この 2 つは設定の「ターンの意図と操作の短い説明を送る」で無効にできます。無効にすると、右パネルの「現在」のカードには意図の代わりにプロンプトの冒頭が表示されます。

   全文は `packages/shared/src/i18n/ja/launch.ts` の `launch.injection.body`、`launch.injection.status`、`launch.injection.live` にあり、設定の画面でも読めます（画面を英語にしているときは `en/launch.ts` の同じキーの英語版を使います）。
   プロジェクトのノートは含めません。
   Claude Code が `CLAUDE.md` と自動メモリを自分で読むためです。

そのほかに、起動した会話には、`--session-id`、`-r`、`--model` などのユーザーが選んだ値と、新しいセッションの初期プロンプトが付加されます。
新しいセッションのモデルの初期値は、プロジェクトの前回の値、無ければ設定の「デフォルトのモデル」（空なら Claude Code のデフォルトで、`--model` を付けません）です。
会話は tmux の中で、標準エラーと終了コードを `~/.agent-hangar/` のログへ出力する小さなラッパー（`hangar-run.sh`、Windows は `hangar-run.mjs`）を介して起動します。
Claude Code が子プロセスに設定する変数（`CLAUDECODE`、`CLAUDE_CODE_SESSION_ID` など）と、hangar の受け渡し用の変数は、起動前に環境から削除します。

## tmux に追加する設定

セッションはユーザーがふだん使う tmux とは別の、hangar 専用の tmux サーバ（`tmux -L hangar`）で動かします。
Windows の psmux も、同じく `-L hangar` の名前空間を使います。

- hangar のセッションは `tmux ls` には表示されず、`tmux -L hangar ls`（Windows は `psmux -L hangar ls`）で表示されます。
  ターミナルから直接接続するときは `tmux -L hangar attach -t =<名前>` です。
- ユーザーの tmux の設定（`~/.tmux.conf`）は、この専用のサーバが起動するときにも読まれます。
- 後述のサーバ全体の設定は専用のサーバにだけ適用し、ユーザー自身の tmux のサーバには適用しません。
- 0.6.0 に更新した時点で、前のバージョンがユーザーのデフォルトのサーバで実行していたセッションは、終了するまでそのサーバで管理します。新しく起動するセッションから、専用のサーバで動きます。
- シェル連携（`hangar shell install`）を使っているなら、更新する前から開いていたターミナルは開き直してください。
  古いラッパーを読み込んだ状態なので、そこで実行した `claude` は起動しても、そのターミナルからは接続できません（セッションは hangar から開けます）。
- ユーザー自身の tmux の中で `claude` を実行すると、hangar でラップせず素の claude を起動します（hangar のシェルタブの中なら、そのまま hangar のセッションへ移ります）。

hangar が設定するものは次のとおりです。

- セッションの名前。
  会話は `hangar-<id>`、会話の中のシェルタブは `hangar-<id>-t<n>` です。
  名前の指定は `=` を付けた完全一致で、ユーザー自身のセッションには影響しません。
- 各セッションの `status off`。
  画面は UI のターミナルに組み込むので、ステータス行を表示しません。
- `set-clipboard on`（サーバ全体）。
  中のアプリが OSC 52 でコピーしたものを、UI のターミナルへ中継します。
  ユーザーが `on` か `off` を選んでいるときは変更しません。
- `focus-events on`（サーバ全体）。
  中の Claude Code に、ターミナルがフォーカスを得たか失ったかを通知します。
  `off`（デフォルトのまま）のときだけ `on` にします。Windows の psmux には設定しません。
- macOS だけ、外部ターミナル（iTerm2 など）から attach する人のために、次を追加します（Windows の psmux には設定しません）。
  - `copy-command`：空か素の `pbcopy` のときだけ、`LC_CTYPE=UTF-8 pbcopy` にします。
    マウスで選んだ範囲を日本語のままクリップボードへコピーするためです。
  - `extended-keys`：`off` のとき（デフォルトのまま）だけ `on` にします（tmux 3.5 以降は `extended-keys-format` を `csi-u` にします）。
  - `terminal-features`：`xterm*:extkeys` を追加します。
  - `S-Enter` のキー割り当て（`bind-key -n`）。
    hangar の会話でだけ Shift+Enter を改行（ESC と Enter）として送り、それ以外のセッションにはそのまま転送します。
    ユーザーが自分で `S-Enter` に割り当てているときは変更しません。

セッションを閉じるときは、名前を指定した `kill-session` だけを使い、サーバごと停止する `kill-server` は実行しません。
この設定は、サーバの実行中に、会話の起動と UI のターミナルへの attach のたびに確認します。

## 通信先

hangar が自分で通信するのは、次の宛先だけです。
ローカルの hangar サーバへの通信（`127.0.0.1` の 4177）は含みません。

| 通信先 | いつ | 送るもの |
| --- | --- | --- |
| GitHub（このリポジトリの Releases の `latest.json`） | デスクトップアプリが、起動時とその後 6 時間ごとに、更新を確認します。設定の更新の節で「更新を通知する」をオフにすると、自動の確認は停止します。起動に失敗したときにも 1 度だけ確認します。 | 更新のマニフェストを取得する要求だけです。更新ファイルは署名を確認してから適用します。 |
| GitHub の検索 API（`api.github.com`） | 作者への報告の下書き（MCP の `draft_issue_report`）を作成するとき。重複する issue が開いていないかを確認します。 | 伏せ字にした後の題名の語で、最大 6 語です。ログインは使わず、issue は作成しません。issue は、あなたが全文を確認してから送る `submit_issue_report` で作成し、通信は `gh` かブラウザが行います。 |
| GitHub（`ggml-org/llama.cpp` の Releases）と Hugging Face（`pfnet/plamo-3-translate-2b-GGUF`） | Windows だけ。返答の翻訳を有効にするため、「同意してダウンロード」を押したとき。 | llama.cpp と翻訳モデルを取得する要求だけです。ファイルはハッシュを確認してから使い、`~/.agent-hangar/translate/` に保存します。翻訳はこの PC の中で行い、会話の内容は送りません。 |
| あなたの Cloudflare アカウントの Worker | クラウド同期を設定した PC と、接続したスマホ（Worker が配信する画面）だけ。 | 「[クラウド同期](cloud-sync.md#クラウド同期上級者向けのベータ)」の節に記載した内容（トランスクリプトもメタデータも暗号化。平文はキー名、時刻、サイズなどだけ）。 |
| Cloudflare の API（`api.cloudflare.com`） | 使用量の API トークンを設定した場合に、Worker が読み取り専用で使用量と料金を問い合わせます。`hangar setup cloud` も Worker などを作成するときに wrangler を経由して使い、使用量のトークンの確認でも呼びます。 | 使用量と料金の問い合わせ。会話の内容は送りません。 |
| GitHub の API（`gh api`）と、あなたの Worker の webhook 受信用エンドポイント | 予定の画面で「イベント」を作成したとき、またはエージェントが下書きしたイベントを承認したときだけ。クラウド同期が必要です。GitHub のイベントでは選んだ repo に webhook を `gh` で登録し、イベントを削除すると解除します。その repo の CI が終わったときは、コミットの check suite を `gh` で読みます。 | webhook の登録（宛先はあなたの Worker の webhook 受信用エンドポイントの URL）と、check suite の読み取り。GitHub や外部のサービスが webhook 受信用エンドポイントへ送った内容は、Worker が PC の webhook 受信用の鍵で暗号化してから保存するので、Worker は読み取れません。 |
| 要約の宛先（OpenAI 互換の URL） | 設定の要約エンジンで「OpenAI 互換の URL」を選んでいて、事後の要約を作成するときだけ。デフォルトの要約エンジンは「使わない」で、どこへも送りません。 | 会話のトランスクリプトと、設定していれば API キー。次の 2 項を参照してください。 |
| Claude Code（Anthropic） | 設定の要約エンジンで「Claude」を選んだとき、または「OpenAI 互換の URL」で「接続できないときは Claude を使う」を有効にしていて接続できないとき（デフォルトは無効）、`claude -p --model <設定のモデル。デフォルト haiku>` を起動します。 | 会話のトランスクリプトが、あなたの Claude Code の経路で Anthropic へ送信され、使用制限の対象になります。1 時間に 20 件までで（設定で変えられます）、7 日の使用率が 80% を超えると停止します。 |
| Claude Code の Remote Control（Anthropic） | デフォルトで有効です。hangar が起動する claude に `--remote-control` を付け、スマホの Claude アプリや claude.ai/code から会話を続けられるようにします。付けるのは claude.ai でログインしたアカウントだけです。設定 › Claude Code の「Remote Control を付けて起動する」で無効にできます。 | 通信するのは hangar ではなく Claude Code です。会話のやり取りが Remote Control の経路で Anthropic を通ります。 |

要約の宛先はデフォルトでローカル（`127.0.0.1`、`localhost`、`::1`）だけです。
ローカル外の URL を使うには、設定の「外部の要約エンジンを許可」を有効にします。
有効にしている間は、会話のトランスクリプトがその宛先へ送られることを画面に表示します。

テレメトリはありません。
hangar は利用状況やクラッシュを収集して送信する仕組みを持たず、広告や解析のサービスにも接続しません。
画面の文字のフォントも外部のサービスから読み込みません。
上の表に無い通信は、`claude` や `wrangler`、`git` など、hangar が起動する別のプログラムが自分で行うもので、各プログラムの設定に従います。
