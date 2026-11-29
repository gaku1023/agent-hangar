# agent-hangar のインストール方法

## インストール（macOS）

対象は macOS 13 以降の Apple silicon と、Windows 11（x64）です。
配布物は GitHub Releases に公開しています（最初のバージョンは `v0.1.0` で、macOS だけでした。Windows のインストーラは `v0.2.0-rc.1` から提供しています）。
v0.1.0 から更新する人は、先に「[v0.1.0 からの移行](#v010-からの移行)」を読んでください。
ふだんは Latest のラベルが付いたバージョンを使ってください。
Pre-release のラベルが付いたバージョン（`v0.2.0-rc.1` など）は RC 版で、確認が済むまでの間だけ公開します。
RC 版をインストールすると、自動更新は次の RC 版と、その後の正式版を通知します（手順は [docs/release.md](release.md)）。

Linux はサーバだけの配布で、手順は [docs/linux.md](linux.md) です。

この節の残りは macOS の手順です。
Windows では「[インストール（Windows）](#インストールwindows)」の節へ進んでください。

macOS の配布物は dmg が主で、zip は予備です。
Apple の Developer ID では署名せず、公証もしません。
代わりに自己署名証明書で署名します（仕組みは [docs/signing.md](signing.md) にあります）。
自己署名証明書は macOS に信頼されていないので、初めて開くときに「"Hangar" は開いていません」という警告が出ます。
その回避手順は、手順 3 に書きました。

### 前提

Hangar を動かすには、次の 3 つが先に必要です。

- Node 22.14 以上。
  Hangar のデータベースとターミナルの部品は Node-API 10 を使うため、それを持つバージョンが必要です（23 の系列では 23.6 以上）。
  Node 24 など新しいバージョンでも動きます。
  アプリは Node を同梱していません。
- tmux。セッションは tmux の中で起動します。
- `claude`（Claude Code 本体）。セッションを起動するのは Claude Code です。

Homebrew なら、Node と tmux はまとめてインストールされます。

```sh
brew install node tmux
```

これだけで足ります。
アプリと `hangar` コマンドは PATH を見ずに、決まったパスから Node を検出し、Node-API 10 以上で同じアーキテクチャのものを使います。

すでに 22.14 より古い Node を使っていて、それを置き換えたくないときは、`brew install node@22` でインストールします。
`node@22` はデフォルトの `node` を置き換えません。
探索先には Homebrew の `node@` のインストール先（`/opt/homebrew/opt/node@22`）が入っているので、`brew link` は不要です。

nvm、fnm、Volta、mise、asdf、nodenv でインストールした Node も、そのまま検出します。
探索順は、Settings で指定したパス、`/opt/homebrew/bin/node`、`/usr/local/bin/node`、Homebrew の `node@` のインストール先、nvm、fnm、Volta、mise、asdf、nodenv（それぞれ新しいバージョンから）です。

これら以外のディレクトリにインストールしたときは、Settings 画面の「Node のパス」か `~/.agent-hangar/settings.json` の `nodePath` に、その `node` の実行ファイルのフルパスを指定します。
読み込み画面に、適合する Node が見つからないと表示されたときは、その画面の「node を選ぶ…」でも指定できます。
`node` のような名前だけや相対のパス、`~` で始まるパスは使えません（`~` は展開しないので、`/Users/名前/...` のように書きます）。
Settings 画面と「node を選ぶ…」は、保存する前にその Node が Node-API 10 以上で同じアーキテクチャかを確認し、合わなければ理由を表示して保存しません。
`hangar` コマンドは、環境変数 `HANGAR_NODE` に `node` のフルパスを設定しておけば、それを先に使います。
アプリは `HANGAR_NODE` を見ません。Finder から開いたアプリにはターミナルの環境変数が引き継がれないので、アプリに指定するときは `nodePath` を使います。
`/opt/homebrew/bin/node` へリンクして検出させる方法もあります（`brew link --overwrite --force node@22`。別の `node` をインストールしていれば置き換わります）。

Homebrew のバージョンによっては `node@22` が keg-only（Homebrew がデフォルトのパスへリンクしないインストール方法）になり、ターミナルで `node` が見つかりません。
そのときは PATH に追加します（zsh の例です）。
アプリの探索には影響しません。

```sh
echo 'export PATH="/opt/homebrew/opt/node@22/bin:$PATH"' >> ~/.zshrc
```

`claude` のインストール方法は Claude Code の案内に従ってください。
どれが入っているかは、手順 4 の `hangar setup` が報告します。

次の 2 つは無くても動きます。

- git。一覧と (i) のブランチと未コミットの件数、変更したファイルの差分に使います。macOS はコマンドライン・デベロッパツール（`xcode-select --install`）、Windows は Git for Windows（`winget install --id Git.Git -e`）でインストールできます。
- エディタ。「<名前> で開く」で使います。VS Code、Cursor、Windsurf、Zed、IntelliJ IDEA、WebStorm を自動で検出し、Settings の「一般」の「エディタ」で選べます。他のエディタは「任意のコマンド」に `subl {path}:{line}` のように書きます。

どちらも、ホームの「セットアップの確認」に任意の行として出ます。

### 手順

1. Releases から `Hangar-vX.Y.Z-macos-arm64.dmg` をダウンロードします。
   checksum を確認するには、同じ Release の `.sha256` もダウンロードして `shasum -a 256 -c Hangar-vX.Y.Z-macos-arm64.dmg.sha256` を実行します。

2. dmg を開き、中の `Hangar.app` を隣の `Applications` へドラッグします。
   インストールしたら、Finder のサイドバーで dmg を取り出してかまいません。

   dmg の中の `Hangar.app` を、そのままダブルクリックして使わないでください。
   読み取り専用のディスクイメージから開くと、macOS が `.app` を別の読み取り専用のディレクトリへ再配置して起動することがあります（App Translocation）。
   再配置されたコピーの中ではアプリが自分の同梱物の検疫属性を削除できないので、同梱サーバを起動できません。
   アプリは自分が再配置されたコピーの中にあると気付くと `/Applications` へ移動するよう案内しますが、その前に macOS の警告が出ることがあります。

3. `/Applications/Hangar.app` を初めて開きます。

   初めて開くと、次の警告が出ます。

   > "Hangar" は開いていません
   > Apple は、"Hangar" に Mac に損害を与えたり、プライバシーを侵害する可能性のあるマルウェアが含まれていないことを検証できませんでした。

   ボタンは「ゴミ箱に入れる」と「完了」だけです。
   Hangar に問題が見つかったという意味ではなく、Apple の公証を受けていないアプリに出る警告です。
   次の順で開きます。

   1. 「完了」を押して、警告を閉じます（「ゴミ箱に入れる」は押しません）。
   2. システム設定を開き、「プライバシーとセキュリティ」を選びます。
   3. 画面を下へスクロールし、「セキュリティ」の欄（見出しが「アプリケーションの実行許可」と出るバージョンもあります）にある、「…"Hangar"がブロックされました。」という行を探して、右の「このまま開く」を押します。
      行の文言は macOS のバージョンによって違うので、「Hangar」と「ブロック」の語を手がかりに探してください。
   4. 「Mac に損害を与えたり、プライバシーを侵害する可能性のあるアプリを開こうとしています」と出て、「プライバシーとセキュリティで続けるには、管理者の名前とパスワードを入力してください。」と求められます。管理者のパスワードを入力すると、Hangar が開きます。

   この行は、警告を一度出した後にだけ現れます。
   警告を出す前に、システム設定を開いても見つかりません。

   Finder での右クリックの「開く」は、実機で試したバージョンの macOS では効きませんでした（同じ警告の画面になり、開くための選択肢は表示されませんでした）。
   そのため、標準の手順には含めていません。
   macOS のバージョンによっては効くことがあります。

   上の手順でも開けないときの最後の手段として、ターミナルから検疫属性を削除する方法もあります。

   ```sh
   xattr -rd com.apple.quarantine /Applications/Hangar.app
   ```

   開いたアプリは、同梱サーバを子プロセスとして起動する前に、同梱物の検疫属性を自分で削除します。
   この処理は Node を検出するより前に実行されるので、前提の Node が未インストールでも実行されます。
   ただし 4177 で既に動いているサーバを検出した場合は、サーバを起動しないのでこの処理も実行されません。
   どちらにしても、これが実行されるのは `/Applications` へ移動した後だけです。

   合う Node（22.14 以上）がインストールされていなければ、読み込み画面にその旨が表示されます。
   その場合は「[前提](#前提)」の手順でインストールしてから開き直すか、画面の「node を選ぶ…」でインストールした Node を選んでください。

4. `hangar` コマンドを使用可能にして、初期設定を実行します。

   ```sh
   sudo mkdir -p /usr/local/bin
   sudo ln -sf /Applications/Hangar.app/Contents/Resources/server/bin/hangar /usr/local/bin/hangar
   hangar setup
   ```

   初期状態の Mac（特に Apple silicon）には `/usr/local/bin` がまだありません。
   1 行目の `mkdir -p` はそのためで、すでにあれば何も変更されません。
   これを省くと、`ln` が「No such file or directory」で失敗します。
   `/usr/local/bin` は macOS の初期状態の `PATH` に入っているので、作れば `hangar` はそのまま呼べます。
   `sudo` を使いたくないときは、Homebrew の `/opt/homebrew/bin` に同じリンクを作成しても構いません（そこが `PATH` にあることが前提です）。

   `bin/hangar` はリンク越しに呼ばれても自分の実体のパスを解決するので、同梱物と Node を正しく検出します。
   `hangar setup` は `~/.agent-hangar` を作成し、tmux と claude と git の有無を報告します。

5. `Hangar.app` を開きます。

   同じ画面はブラウザからも使えますが、アクセスできるのはトークン付きの URL だけです。
   `hangar url` を実行し、出力された `http://127.0.0.1:4177/?t=<トークン>` を開いてください。
   トークンの無い `http://127.0.0.1:4177/` は 401 になり、`hangar url` を案内する画面を返します。
   `/usr/local/bin/hangar` のリンク越しに `hangar url` を実行しても、正しいトークン付きの URL が出ます。
   4177 は同じ機械で動くどのプログラムからもアクセスできるので、トークンが無ければセッションのトランスクリプトを誰からでも読み取れてしまうためです。
   開いた後のトークンの扱いは「[画面を開く](usage.md#画面を開く)」に書いてあります。

   `open hangar://session/<id>` のようなリンクでアプリの画面を直接開けます。
   受け付ける形は `hangar://session/<id>`、`hangar://project/<id>`、`hangar://search?q=<検索語>` の 3 つです。

起動ログは `~/.agent-hangar/desktop.log` に保存されます。
うまく起動しないときは、「[困ったとき](troubleshooting.md#困ったとき)」を見てください。

`.app` のバージョンはタグと同じで、設定の更新の節に出ます。
同梱のサーバも同じバージョンを報告します（サーバのバージョンは `/health` が返します）。

### v0.1.0 からの移行

v0.1.0 には自動更新が無いので、v0.1.0 のアプリは新しいバージョンを通知しません。
v0.2.0 以降の dmg を、上の手順 1 から 3 のとおり手動で再インストールしてください。
Hangar が動いていたら、先に終了してから `/Applications` の `Hangar.app` を置き換えます。
`~/.agent-hangar` の中身（設定、索引、メモ、クラウド同期の設定）は、そのまま引き継がれます。
データベースのバージョンが上がるときは、更新前のバックアップを同じ保存先に作成します。

署名が変わるので、再インストールの初回だけ、次の 2 つが起きます。
v0.1.0 は署名なしの build で、v0.2.0 からは自己署名証明書で署名します。
macOS は署名の違うアプリを別のアプリとして扱います。

- 手順 3 の初回の警告がもう一度出ます。同じ手順で開きます。
- ローカルネットワークや、ファイルとフォルダなどの許可が、一度だけ改めて求められます。
  アプリが確認を表示するので、許可してください。

v0.2.0 からは、更新でも同じ証明書で署名します。
更新のたびに警告や許可が再度表示されることはありません。
v0.2.0 の再インストールのあとは、設定の更新の節が新しいバージョンを通知するので、手動で再インストールする必要はありません。

### zip からインストールする（予備）

dmg を使えないときは、同じ Release の `Hangar-vX.Y.Z-macos-arm64.zip` を使います。
checksum は `shasum -a 256 -c Hangar-vX.Y.Z-macos-arm64.zip.sha256` で確かめます。
Finder でダブルクリックして展開し、展開した `Hangar.app` を `/Applications` へ移動してから、上の手順 3 から続けます。

展開の仕方で、検疫属性が `.app` に引き継がれるかどうかが変わります。
Finder でダブルクリックして展開すると引き継がれ、ターミナルから `unzip` や `tar` で展開すると引き継がれません。
引き継がれなかった場合は、手順 3 の警告が出ないまま開けるはずです。
展開したディレクトリでダブルクリックせず、先に `/Applications` へ移動してください（理由は手順 2 と同じです）。

## インストール（Windows）

対象は Windows 11（x64）だけです。
タグを付与すると、macOS の dmg や zip と同じ Release に Windows のインストーラも追加します。
インストーラを使わずに、ソースから動かして使うこともできます（手順は [docs/development.md](development.md) にあります）。

### Windows の前提

Hangar を動かすには、次の 3 つが先に必要です。

- Node 22.14 以上。
  Hangar のデータベースとターミナルの部品は Node-API 10 を使うため、それを持つバージョンが必要です。
  Node 24 など新しいバージョンでも動きます。
  アプリは Node を同梱していません。
  Node がまだ無ければ、PowerShell で `winget install -e --id OpenJS.NodeJS.LTS` を実行するのが最も簡単な方法です（公式のインストーラでインストールされます）。
  すでに 22.14 より古い Node を使っていて、それを置き換えたくないときは、winget は使いません（公式のインストーラは `C:\Program Files\nodejs` の Node を置き換えます）。
  代わりに nodejs.org から Node 22 の Windows 用 zip をダウンロードし、別のディレクトリ（例 `%LOCALAPPDATA%\Programs\node22`）に展開して、読み込み画面の「node.exe を選ぶ…」か Settings 画面の「Node のパス」でその `node.exe` を指定します。
  nvm-windows の `nvm install 22` でインストールしたバージョンも、fnm、Volta、scoop でインストールした Node も検出します。
- psmux。セッションは tmux の代わりに psmux の中で起動します。インストール方法は下の「[psmux をインストールする](#psmux-をインストールする)」にあります。
- `claude`（Claude Code 本体）。インストール方法は Claude Code の案内に従ってください。

git とエディタは、macOS と同じく無くても動きます（用途は、macOS の「[前提](#前提)」の節にあります）。
git は Git for Windows（`winget install --id Git.Git -e`）でインストールできます。

winget でインストールしたものは、インストール後に新しく開いた PowerShell から PATH に含まれます。

### Node の探索方法

Node は同梱していないので、Node-API が同梱の `manifest.json` の `nodeApi`（10）以上で、アーキテクチャが同じ Node を探索します。
アプリは、`~\.agent-hangar\settings.json` の `nodePath`、公式のインストーラのインストール先、nvm-windows、fnm、Volta、scoop、PATH にあるすべての `node.exe` の順に探索します。
`hangar` コマンドは、その前に環境変数 `HANGAR_NODE` を見ます（アプリは `HANGAR_NODE` を見ません）。
`nodePath` と `HANGAR_NODE` は `node.exe` のフルパスで指定します。
fnm などが古いバージョンを PATH の先頭に置いていても、PATH の後ろやバージョン管理ツールのインストール先に合う Node があればそれを使います。
見つからないときは、調べたパスと、それぞれが合わなかった理由を順に表示します。
Windows では、Node 24.0 から 24.15 を使用しません。
この範囲の Node は、通信を始めるときに Windows でプロセスが異常終了する不具合があり、Hangar のサーバが何も残さず終了することがあるためです。
Node 24.16 以上、または 22.14 以上の 22 系をインストールしてください（macOS と Linux は影響を受けません）。

### インストーラでインストールする

1. 「[Windows の前提](#windows-の前提)」の 3 つをインストールします。
2. Releases から `Hangar-vX.Y.Z-windows-x64-setup.exe` をダウンロードします。
   checksum を確認するには、同じ Release の `.sha256` もダウンロードし、PowerShell の `Get-FileHash Hangar-vX.Y.Z-windows-x64-setup.exe` が出力する値と比べます（大文字と小文字の違いは無視します）。
3. インストーラを開きます。
   署名していないので、SmartScreen が「Windows によって PC が保護されました」と表示します。
   そのときは「詳細情報」を押して「実行」を選びます。
   Smart App Control がオンの PC では、インストーラがブロックされることがあります（下の「[Smart App Control にブロックされたとき](#smart-app-control-にブロックされたとき)」）。
   管理者権限は不要で、`%LOCALAPPDATA%\Hangar` にインストールされます。
4. スタートメニューの Hangar から開きます。
   合う Node が見つからないときは、起動の画面にその旨が表示されます。インストールしてから「もう一度試す」を押すか、「node.exe を選ぶ…」でインストールした Node を選んでください。
   psmux や `claude` が欠けているときは、ホームの「セットアップの確認」に表示されます。インストールしたあとに「再確認」を押すと、開き直さずに検出します。

インストーラは同梱の `hangar` コマンドのディレクトリをユーザーの PATH に追加するので、インストール後に新しく開いたターミナルで `hangar url` のように実行できます。

インストール後は、新しいバージョンが公開されると設定の更新の節と通知カードに表示されます。
「ダウンロードしてインストール」のあと「再起動して更新」を押すと更新されます。
動いているセッションは停止せず、開き直したアプリから再接続できます。

### Smart App Control にブロックされたとき

Hangar の Windows 版は署名していません。
Windows 11 の Smart App Control がオンになっていると、インストーラや自動更新でダウンロードしたインストーラがブロックされ、「Smart App Control がブロックしました」という通知が表示されることがあります。
SmartScreen と違い、Smart App Control には「実行」で進む方法がなく、アプリごとに許可する設定もありません。

- 自動更新がブロックされたときは、設定の更新の節と通知カードにリリースページのリンクが表示されます。時間をおくと成功することもあります。
- インストールするには、Smart App Control をオフにします（Windows セキュリティ → アプリとブラウザーの制御 → Smart App Control の設定）。
  Windows のバージョンによっては、一度オフにするとオンに戻せません。決める前に [Microsoft の説明](https://support.microsoft.com/topic/what-is-smart-app-control-285ea03d-fa88-4d56-882e-6698afdb7003) を読んでください。
- オフにしたくないときは、Windows では Hangar を使えません。

署名の状況は [Code signing policy](code-signing-policy.md) にあります。

### psmux をインストールする

hangar は tmux の代わりに [psmux](https://github.com/psmux/psmux) を使います。
先にインストールしておく必要があります。

```powershell
winget install -e --id marlocarlo.psmux
```

インストール後、新しい PowerShell を開き直して確認します（winget が作成するリンクは、開き直したターミナルから PATH に含まれます）。

```powershell
psmux -V
```

`psmux`、`pmux`、`tmux` の 3 つの名前でインストールされます。hangar は `psmux` を優先して探索します。
hangar のセッションは psmux の専用の名前空間で動くので、`psmux -L hangar ls` で見えます。

psmux は 3.4.0 以上を使ってください。
3.4.0 より前（3.3.5〜3.3.8）は、Claude Code が動いているペインでホイールを操作すると、`↑` キーに変換してアプリへ送信します（[psmux#548](https://github.com/psmux/psmux/issues/548)）。
ターミナルを上へスクロールできず、Claude Code のプロンプトの履歴が呼び出されます。
古いバージョンのときは、ホームの「セットアップの確認」、設定のツールの節、`hangar setup` の出力に表示されます。

#### psmux を更新する

psmux が 1 つでも動いていると、winget は `psmux.exe` を置き換えられずに失敗します（`remove: Access is denied`、0x8a150003）。
失敗すると、別名の `pmux.exe` だけが消えた状態で止まります。
そのため、先に psmux を停止してから更新します。

1. hangar のセッションを全部閉じます。psmux を停止すると、その中で動いているセッションはすべて停止します（hangar を再起動しても psmux の中のセッションは停止しないので、ここで停止します）。
2. hangar のターミナルではなく、外部の PowerShell で次の 1 行を実行します。hangar のセッションを開き直すと psmux がまた起動するので、停止と更新を続けて実行します。

   ```powershell
   Get-Process psmux -ErrorAction SilentlyContinue | Stop-Process -Force; winget upgrade marlocarlo.psmux; tmux -V
   ```

3. 最後に `tmux 3.4.0` 以上が出れば更新されています。hangar の設定のツールの節で「再確認」を押すと、表示が消えます。

winget の id は `marlocarlo.psmux` です。
リポジトリは `psmux/psmux` に移りましたが、winget の id は移っていません（2026-10-10 に winget-pkgs の `manifests/m/marlocarlo/psmux` で 3.3.8 を確かめました。`psmux/psmux` という id はありません）。
ローカルで確認するときは `winget search psmux` を使います。
id が変わっていたら、そこに出る id を `winget install -e --id <id>` に指定してください。
winget を使えない PC では、[リリースのページ](https://github.com/psmux/psmux/releases)の `psmux-v<バージョン>-windows-x64.zip` を展開し、中の `psmux.exe` があるディレクトリを PATH に追加します。

### Windows の制限

Windows では、ターミナルで実行した `claude` を hangar の管理下に置くラッパー（macOS の `hangar shell install`）は作成しません。
セッションは Hangar の画面から起動します。
通知（WinRT のトースト）、外部ターミナルへの引き継ぎ（Windows Terminal）、`hangar open`（トークン付きの URL をデフォルトのブラウザで開きます。トークンはターミナルに表示しません）は Windows でも使えます。
statusline への追記は Windows の実機で確認していないので、対応済みとして記載しません。
