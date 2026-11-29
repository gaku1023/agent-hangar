# Linux にインストールする（サーバだけ常駐）

Linux にはデスクトップアプリを提供していません。
サーバだけを Linux に置いて常駐させ、Mac やスマホの Hangar から操作します。
VM、クラウドの機械、自前の常時稼働の PC などに向きます。
画面（TUI）はありません。

対象は x64 と arm64 の glibc の Linux です（Debian、Ubuntu、Fedora など）。
Alpine のような musl は対象外です。
Node 22 は同梱しているので、事前に必要なものは tmux と、使うエージェントだけです。

## 1. インストールする

root 以外のユーザーで実行します。root では実行を拒否します。
専用のユーザーを作るなら、先に `sudo useradd -m hangar` を実行し、そのユーザーになってください。

```sh
curl -fsSL https://github.com/gaku1023/agent-hangar/releases/latest/download/install.sh | sh
```

- インストール先は `~/.local/share/agent-hangar/versions/<タグ>`、`current` がそのバージョンを指します。`~/.local/bin/hangar` が起動用のコマンドです（PATH に無ければ追加してください）。
- バージョンを指定するときは `HANGAR_VERSION=v0.23.0` をコマンドの前に付けます。
- ダウンロードしたファイルは、同じタグの `.sha256` と照合します。

## 2. 常駐させる

```sh
hangar service install
```

- デフォルトはユーザーのユニットです。再起動後もログインなしで起動するよう linger を有効にします（`loginctl enable-linger`）。
- 機械全体のユニットにするなら `hangar service install --system` です（sudo を使います）。
- サーバは 127.0.0.1 だけで待ち受けます。外部には公開しません。
- ユニットは再起動しても、実行中の会話（tmux）を維持します。
- 解除は `hangar service uninstall`（`--system` でインストールした場合は `--system` を付けます）。

画面をローカルで見たいときは、トークン付きの URL を `hangar url` で出します。
URL はジャーナルには出ません。

### 再起動で消える使い捨ての機械

`hangar service install --ephemeral` にすると、データの保存先を再起動で消える領域（`/run` 以下）にします。
使い終えたら、機械ごと削除する前に `hangar cloud leave` で参加を解除してください。
解除せずに削除した機械は、他の PC から `hangar cloud revoke <id>` で解除します。id は `hangar cloud devices` で確認します。

### Windows の WSL2 で動かすとき

先に、ディストリビューションの `/etc/wsl.conf` で systemd を有効にします（`[boot]` に `systemd=true`）。

WSL2 は、Windows 側で `wsl` のプロセスが 1 つも無くなると、約 1 分で VM ごと停止します。
常駐のユニットをインストールしていても停止し、停止している間はサーバも会話も動きません。
次に `wsl` を起動すると、linger によってサーバはログインなしで復帰します。
停止させないためには、`wsl -d <ディストリビューション名> --exec sleep infinity` のように、`wsl` のプロセスを Windows 側に 1 つ常駐させてください（ログオン時に実行するタスクとして登録するなど）。

## 3. エージェントをインストールしてログインする

必要なものだけで構いません。ログインはそのユーザーとして一度実行します。

### Claude Code

インストール方法は Claude Code の案内に従います。
ログインは `claude auth login` で、表示される URL をブラウザで開き、返ってきたコードを貼り付けます。

初めて動かすと、テーマ（theme）の選択と、ディレクトリを信頼するかの確認が表示されます。
ここで止まると、Hangar から送った会話が進みません。
**一度だけ、作業ディレクトリで `claude` を手動で起動し、両方に回答してください。**
Hangar は `~/.claude.json` を書き換えません。

### Codex

```sh
codex login --device-auth
```

ChatGPT のセキュリティ設定で、Codex のデバイスコードによるサインインを有効にしていないと、このコマンドは拒否されます。
先に ChatGPT の設定で有効にしてから、もう一度実行します。

Hangar 側では、設定の「Enable Codex」をオンにします（`~/.agent-hangar/settings.json` の `codexEnabled`）。

### opencode

公式の案内でインストールすると、古い 1.x がインストールされることがあります。
Hangar は 2 系で動作を確認しています。インストール後に更新してください。

```sh
opencode upgrade 2.2.0 --major
```

Hangar 側では、設定の「Enable opencode」をオンにします（`opencodeEnabled`）。
モデルはサインインなしで使える Zen の無料モデルから試せます。

どちらの設定も変えたあとはサーバを再起動します（`systemctl --user restart hangar`）。

## 4. 動作を確認する

作業ディレクトリをプロジェクトに登録してから、そこで 1 本だけ実行します。
登録していないディレクトリで `hangar run` を実行すると、プロジェクトが見つからないというエラーになります。

```sh
mkdir -p ~/work
hangar project add ~/work
cd ~/work
hangar run --agent claude-code "reply with just: pong"
```

`--agent` は `claude-code`、`codex`、`opencode` から選びます。

## 5. 最後に：クラウドに参加させる

Mac やスマホから操るには、この機械をクラウドの Worker に参加させます。
インストール作業とは分けて、ここで行います。

```sh
hangar cloud join <クラウドの URL>
```

参加コードの入力を求められます。
参加コードは、すでに参加している Mac や Windows の Hangar で発行します。
確認コードが出たら、発行した側で承認します。
仕組みと制約は [docs/cloud-sync.md](cloud-sync.md) にあります。

## 更新と削除

```sh
hangar update --check      # 新しいバージョンがあるか
hangar update              # 更新して、ユニットを再起動
hangar update --version v0.23.0
```

削除するときは、先に `hangar service uninstall`、そのあと `~/.local/share/agent-hangar` と `~/.local/bin/hangar` を削除します。
データは `~/.agent-hangar` にあり、そのまま残ります。不要な場合は、`hangar cloud leave` で参加を解除してから削除してください。

## 確かめた範囲

Debian 12（arm64、root 以外、Docker 上の systemd）で、次を実物で確認しています。

- インストール、起動、画面の応答、サーバだけのメモリ約 190MB。
- ユニットの再起動後も会話が残ること（ユーザーのユニット、system、ephemeral、root の拒否）。
- Claude Code、Codex、opencode の 3 つで 1 ターンが返ること。

Windows の WSL2 の Ubuntu 24.04（x64、root 以外）で、RC 版の Release から次を確認しています。

- `install.sh` でインストールし、`hangar service install` で常駐させる。
- `wsl --shutdown` のあと、ログインなしでサーバが戻ること。
- opencode で 1 ターンが返り、サーバの再起動のあとも会話が残って続きが返ること。

未確認：実物のクラウドへの参加、WSL 以外の機械の再起動後の再開。
