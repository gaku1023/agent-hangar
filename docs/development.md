# 開発の手順

README と、[install.md](install.md)、[usage.md](usage.md) は、インストールして使う人のための手引きです。
ここには、このリポジトリを clone して動かす人と、配布物を作る人のための手順を記載します。
配布版の `hangar` は、clone 先では `npm run hangar --` と入力します。
署名とリリースの手順は [signing.md](signing.md) と [release.md](release.md) にあります。

## clone して動かす

Node 22.14 以上が必要です（`package.json` の `engines`）。
同梱のネイティブモジュール（better-sqlite3、node-pty）が Node-API 10 を使うためで、Node 24 など新しいバージョンでも動きます。

```sh
npm install
npm run hangar -- setup     # ~/.agent-hangar を作成し、tmux と claude と git の有無を報告する
npm run dev                 # サーバ（4177）と UI の開発サーバ（5173）を起動する
```

[usage.md](usage.md) の「使い方」の例は配布版の `hangar` の形で書いてあります。
clone したディレクトリでは、`hangar` を `npm run hangar --` に読み替えてください（`npm run hangar -- mcp install`、`npm run hangar -- statusline install` のように）。
`npm install` と `npm run dev` は開発用で、配布版だけをインストールした人には不要です。

### UI の開き方（開発時）

開発時は `npm run dev` を使い、ブラウザで `http://127.0.0.1:5173/` を開きます（`packages/server` の dev スクリプトが `HANGAR_DEV=1` を設定します）。
サーバを直接起動して 5173 から使うときは、自分で `HANGAR_DEV=1` を指定してください。
この変数が無いと 5173 からの書き込みは 403 になります。
本番ビルドは `npm run build` の後に `npm run hangar -- start` で、4177 から UI を配信します。
npm には無関係の `hangar` という別のパッケージがあるので、`npx hangar` は使いません。

### API を呼び出す

API を `curl` から呼び出すときは、本文を送る要求に `-H 'Content-Type: application/json'` が必要です。
付いていない要求は 415 で拒否します。

### 初回のマイグレーション

初回の起動でマイグレーションのバージョン 6 を実行し、日別の使用量を再集計します。
すべてのトランスクリプトの索引を再構築するので、実際の DB で約 35 秒かかり、その間だけ日別の表に欠落が生じます。

## Windows でソースから動かす

1. Node 22.14 以上、Git for Windows、Claude Code をインストールします。
2. psmux をインストールします（[install.md](install.md) の「[psmux をインストールする](install.md#psmux-をインストールする)」）。
3. `npm ci --ignore-scripts` のあと `npm run dev` で起動し、ブラウザで `http://127.0.0.1:5173/` を開きます。
   `--ignore-scripts` を付けないと、`better-sqlite3` が C++ のビルドを開始して、ビルドツールが無い PC では失敗します。ネイティブモジュールは同梱の prebuild で動きます。

終了するときは Ctrl+C です。

## Windows のインストーラを作る

Rust と Node 22（22.14 以上）が必要です。
配布物を作る Node は 22 の系列に限ります（下の「開発」）。

```powershell
npm ci --ignore-scripts
npm run build
npm run tauri -w apps/desktop -- build --bundles nsis
```

`apps/desktop/src-tauri/target/release/bundle/nsis/` に `Hangar_<バージョン>_x64-setup.exe` が生成されます。
管理者権限は不要で、`%LOCALAPPDATA%\Hangar` にインストールされます。
`server\bin\hangar.cmd` が同梱の `hangar` コマンドです。
インストーラがこのディレクトリをユーザーの PATH に追加するので、インストール後に新しく開いたターミナルで `hangar start` のように実行できます（アンインストールで削除します）。
インストール前から開いていたターミナルでは、再度開くか、`%LOCALAPPDATA%\Hangar\server\bin\hangar.cmd` をフルパスで入力します。

Node の探索方法は、[install.md](install.md) の「[Node の探索方法](install.md#node-の探索方法)」にあります。

## 開発

```sh
npm run typecheck
npm test
```

試験と `npm run dev` は Node 22.14 以上ならどのバージョンでも動きます。
配布物は Node 22（22.14 以上）で build します（`bundle-server` と `tauri build` は、22 の系列でなければエラーで終了します）。
リポジトリのルートの `.nvmrc` が 22 なので、`nvm use` で切り替えられます。

デスクトップ版のビルドには Xcode Command Line Tools と Rust が必要です。

```sh
npm install                           # 先に済ませる。tauri build が better-sqlite3 と node-pty の実体をコピーするため
npm run build                         # UI をビルドする
cd apps/desktop && npx tauri build    # server-dist を作り、.app を src-tauri/target/release/bundle/macos に出力する
```

`.app` に含まれるのは、esbuild でバンドルした `server.mjs` と `cli.mjs`、UI、`better-sqlite3` と `node-pty` の darwin-arm64 の prebuild（Windows のバンドルは win32-x64 の prebuild で、`.pdb` は含めません）、`bin/hangar`、Worker を 1 本にバンドルした `cloud/worker.mjs` とそのバインディング定義 `cloud/metadata.json`、`manifest.json` です。
`cloud/` は将来のバージョンでアプリから Cloudflare へ Worker をデプロイするための基盤で、現時点ではどこからも参照していません。
UI の sourcemap は含めません。
UI の同梱物の 68 パーセント（実測 2.19MB）が `.map` で、ユーザーに不要なためです。
同梱するサーバのディレクトリの大きさは、実測で 6.5MB でした。

配布はバージョンを上げる PR をマージしてから `git tag vX.Y.Z && git push origin vX.Y.Z` で行います。
バージョンの記載箇所は 5 つ（`apps/desktop/src-tauri/tauri.conf.json`、`apps/desktop/package.json`、`apps/desktop/src-tauri/Cargo.toml`、`apps/desktop/src-tauri/Cargo.lock` の `hangar-desktop` の項、`package-lock.json` の `apps/desktop` の項）で、`npm run set-version -w apps/desktop -- <バージョン>` がまとめて書き換えます。
詳しい手順は [release.md](release.md) にあります。
GitHub Actions が型検査とテストを実行し、`.app` から作った dmg と zip を、それぞれ checksum 付きで Releases に公開します。
dmg は `apps/desktop/scripts/make-dmg.sh` が、出来上がった `.app` と `/Applications` へのリンクを格納して作成します。
ローカルでも `bash apps/desktop/scripts/make-dmg.sh <Hangar.app> <出力の .dmg>` で作れます。
`tauri.conf.json` の bundle の targets に dmg を含めないのは、tauri の dmg が build の途中の `.app` を格納するので、build の後で署名した `.app` が含まれないためです。
タグと 5 つの記載箇所のバージョンのどれかが一致しないと、何も作成せずに終了します。
