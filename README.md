# agent-hangar

[![release](https://img.shields.io/github/v/release/gaku1023/agent-hangar)](https://github.com/gaku1023/agent-hangar/releases/latest)
[![platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-lightgrey)](#インストール)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Claude Code、Codex、opencode のセッションを、プロジェクトごとにまとめて管理するデスクトップアプリです。
複数の会話を同時に実行し、対応が必要なものにだけ戻れます。

![会話を開くと、ターミナルの出力と右パネルの「現在」が進んでいく](docs/images/hero.webp)

**インストール**：[Releases](https://github.com/gaku1023/agent-hangar/releases/latest) から macOS の dmg か Windows のインストーラをダウンロードします。
先に Node 22.14 以上と tmux（Windows は psmux）が必要です。
手順は「[インストール](#インストール)」の節のとおりです。

## 始める

<table>
  <tr>
    <td width="60%"><img src="docs/images/new-session.webp" alt="新しいセッションのダイアログで、/ と @ を使ってプロンプトを書き、起動する"></td>
    <td>
      <b>どの会話も同じ画面から起動する</b><br><br>
      プロジェクトとエージェントを選び、初期プロンプトを書いて起動します。
      <code>/</code> でスキルやコマンドを、<code>@</code> でファイルを挿入できます。
    </td>
  </tr>
  <tr>
    <td>
      <b>3 つのエージェントを並べる</b><br><br>
      Claude Code、Codex、opencode の会話を、同じ画面で並べて実行できます。
      Codex と opencode はベータで、設定の「連携」で有効にすると使えます。
    </td>
    <td width="60%"><img src="docs/images/agents.webp" alt="Claude Code、Codex、opencode の 3 つのターミナルが並んで動作する"></td>
  </tr>
  <tr>
    <td width="60%"><img src="docs/images/drop.webp" alt="スクリーンショットをターミナルにドロップすると、パスが入力され、そのまま依頼できる"></td>
    <td>
      <b>画像をドロップして依頼する</b><br><br>
      スクリーンショットをターミナルにドロップすると、そのパスが入力されます。
      続けて依頼を書けば、エージェントが画像を読み込んで修正します。
    </td>
  </tr>
</table>

## 見渡す

<table>
  <tr>
    <td>
      <b>対応が必要なものだけ通知する</b><br><br>
      会話が許可を求めて停止すると、ホームの「要対応」とサイドバーにマークが表示されます。
      開いて回答すれば、会話が再開します。
    </td>
    <td width="60%"><img src="docs/images/attention.webp" alt="3 本のうち 1 本が許可待ちで停止し、要対応に表示される。開いて許可すると再開する"></td>
  </tr>
  <tr>
    <td width="60%"><img src="docs/images/split.webp" alt="2 つの会話を左右に並べ、境界をドラッグして幅を変更する"></td>
    <td>
      <b>並べて実行する</b><br><br>
      サイドバーの会話を ⌥ を押しながら開くと、画面を分割して並べられます。
      境界はドラッグで移動できます。
    </td>
  </tr>
  <tr>
    <td>
      <b>使用量を見る</b><br><br>
      Claude Code と Codex の、5 時間と週の期間ごとの使用量をヘッダーで見られます。
      Claude Code も Codex も、アカウントを複数登録して切り替えられます。
    </td>
    <td width="60%"><img src="docs/images/usage.webp" alt="ヘッダーの使用量を開くと、Claude Code と Codex の期間ごとの残量が表示される"></td>
  </tr>
</table>

## さかのぼる

<table>
  <tr>
    <td width="60%"><img src="docs/images/search.webp" alt="検索欄に語を入力すると一致箇所が強調され、会話を開いてターンの目次で移動できる"></td>
    <td>
      <b>過去の会話を検索する</b><br><br>
      名前、要約、トランスクリプトの中身から検索でき、結果は一致順と新しい順を切り替えられます。
      開いた会話は、右パネルのターンの目次で読みたい箇所へ移動できます。
    </td>
  </tr>
  <tr>
    <td>
      <b>⌘K で移動する</b><br><br>
      会話の名前を数文字入力すれば、そこへ移動できます。
      新しいセッションや設定などの操作も、同じ画面から実行できます。
    </td>
    <td width="60%"><img src="docs/images/palette.webp" alt="⌘K のパレットで会話の名前を入力し、選択して移動する"></td>
  </tr>
</table>

## 片付ける

hangar を MCP サーバとして登録すると、Claude Code 自身が会話の要約や状態を書き込みます。

<table>
  <tr>
    <td width="60%"><img src="docs/images/wrap-up.webp" alt="Claude が要約を書いて Done を提案し、会話が止まると Done の段に移る"></td>
    <td>
      <b>終わった会話を Done にする</b><br><br>
      作業を完了した Claude Code が、要約を書いて Done を提案します。
      会話が止まると、提案どおりプロジェクトの Done の段に移ります。
    </td>
  </tr>
  <tr>
    <td>
      <b>TODO を消し込む</b><br><br>
      プロジェクトの TODO を Claude Code が「済んだ」と提案し、根拠を添えます。
      チェックを入れるのはユーザーです。
    </td>
    <td width="60%"><img src="docs/images/todo.webp" alt="Claude が TODO の 1 件を済んだと提案し、チェックを入れる"></td>
  </tr>
</table>

![プロジェクトの画面。会話が Active、Paused、Done に分かれて並ぶ](docs/images/projects.png)

## 外から頼む

<table>
  <tr>
    <td width="60%"><img src="docs/images/mobile.webp" alt="スマホから新しい会話を依頼すると、PC で会話が始まる"></td>
    <td>
      <b>スマホから会話を起動する</b><br><br>
      自分の Cloudflare アカウントで PC 間の同期を設定すると、スマホのブラウザで受信箱を見て、PC に新しい会話を依頼できます。
      同期は上級者向けのベータです。
      手順は <a href="docs/cloud-sync.md">docs/cloud-sync.md</a> に記載しています。
    </td>
  </tr>
  <tr>
    <td>
      <b>決まった時刻に実行する</b><br><br>
      1 回だけ、曜日、N 分おきの予定で、新しい会話か既存の会話へ指示を送信します。
      予定は作成した PC で実行されます。
      閉じていた間の回は、次の起動で最新の 1 回だけ実行します。
    </td>
    <td width="60%"><img src="docs/images/schedules.webp" alt="予定に指示と曜日を入力して作成し、一覧の行を開いて一時停止する"></td>
  </tr>
</table>

## インストール

配布物は [Releases](https://github.com/gaku1023/agent-hangar/releases/latest) で公開しています。
画面は英語にも切り替えられます。

| | macOS | Windows |
|---|---|---|
| 対象 | macOS 13 以降、Apple silicon | Windows 11（x64） |
| 配布物 | `Hangar-vX.Y.Z-macos-arm64.dmg` | `Hangar-vX.Y.Z-windows-x64-setup.exe` |
| 先にインストールするもの | Node 22.14 以上、tmux、`claude` | Node 22.14 以上、psmux、`claude` |

アプリは Node を同梱していないので、先にインストールしておいてください。
macOS では Homebrew で Node と tmux をまとめてインストールできます。

```sh
brew install node tmux
```

`claude` のインストール方法は Claude Code の案内に従ってください。

アプリを開いたら、ホームの「セットアップの確認」にある「エージェントで診断…」をクリックします。
エージェントが環境を診断し、会話のディレクトリの登録や連携、不足しているツールのインストールを、承認を得ながら進めます。

macOS では自己署名証明書で署名しているので、初めて開くときに「"Hangar" は開いていません」という警告が表示されます。
Windows のインストーラは署名していないので、SmartScreen にブロックされます。
Smart App Control がオンの PC では、オフにしないとインストールできないことがあります。
警告の回避方法、psmux のインストール方法、Node の検出方法は [docs/install.md](docs/install.md) にあります。

## 詳しい文書

- [docs/install.md](docs/install.md)：インストール方法の詳細、v0.1.0 からの移行、zip からインストールする手順、psmux。
- [docs/linux.md](docs/linux.md)：Linux にサーバだけ常駐させる手順（画面なし。Mac やスマホから操作する）。
- [docs/usage.md](docs/usage.md)：初日にすること、使い方、ショートカット。
- [docs/cloud-sync.md](docs/cloud-sync.md)：クラウド同期の始め方と制約、スマホ。
- [docs/files-and-network.md](docs/files-and-network.md)：hangar が書くファイルと、hangar の通信先。
- [docs/troubleshooting.md](docs/troubleshooting.md)：トラブルシューティング。
- [docs/development.md](docs/development.md)：clone して実行する手順、テスト、インストーラを作成する手順。README の画像の撮影方法は [scripts/readme-shots/README.md](scripts/readme-shots/README.md)。
- [docs/verification.md](docs/verification.md)：実物で確認した範囲の記録。
- [docs/release.md](docs/release.md)：リリースの手順。
- [docs/signing.md](docs/signing.md)：署名の仕組み。
- [docs/code-signing-policy.md](docs/code-signing-policy.md)：Code signing policy（Windows の署名の規定とプライバシー、英語）。
- [docs/design.md](docs/design.md)：設計。実装計画は `docs/plans/` にあります。

## Code signing policy

Windows のリリースは、今は署名していません。
SignPath Foundation の無料のコード署名に申請しましたが、今回は承認されませんでした。
署名の対象、ビルドの方法、役割（Committers and reviewers と Approvers は、どちらも [gaku1023](https://github.com/gaku1023)）、プライバシーの方針は、[Code signing policy](docs/code-signing-policy.md) にあります。

## 商標

agent-hangar は非公式のツールです。
Anthropic からも、opencode の開発元からも、OpenAI からも、承認や支援を受けていません。
Claude、Claude Code と、その起動画面のキャラクター（Clawd）は Anthropic に帰属します。
opencode の名前とロゴは、opencode の開発元に帰属します。
OpenAI と Codex の名前とアイコンは OpenAI に帰属します。
その他の商標は、それぞれの権利者に帰属します。
一覧、サイドバー、ターミナルのタブのアイコンは、どのエージェントの会話かを識別するためだけに使っています。
