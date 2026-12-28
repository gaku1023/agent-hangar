# リリースの手順

タグを打つと `.github/workflows/release.yml` が走り、macOS の dmg と zip、Windows のインストーラ、自動更新のマニフェストを GitHub の Release に添付する。
ここにはバージョンの決まり、RC 版のタグを打って確認してから削除するまでの手順、正式版のリリースノートの書き方、リリース前後の確認事項を書く。
署名は `docs/signing.md`、仕組みは `docs/design.md` の「配布と運用」にある。

## バージョンの決まり

バージョンはリポジトリのファイルで上げ、タグはそのバージョンを指定するだけにする。
タグからバージョンを決定して build に渡すことはしない。
バージョンを記載するファイルは次の 5 つで、`apps/desktop/scripts/release-plan.ts` の `VERSION_FILES` が正本である。

- `apps/desktop/src-tauri/tauri.conf.json` の `version`（アプリが報告するバージョンで、更新の比較にもこれを使う）
- `apps/desktop/package.json` の `version`
- `apps/desktop/src-tauri/Cargo.toml` の `[package]` の `version`
- `apps/desktop/src-tauri/Cargo.lock` の `hangar-desktop` の項
- `package-lock.json` の `apps/desktop` の項

5 つは `npm run set-version -w apps/desktop -- <バージョン>` でまとめて書き換える。
5 つがそろっていなければ、ふだんの試験（`apps/desktop/test/release-plan.test.ts`）が落ちる。
release.yml の最初の plan ジョブが、タグと 5 つを照合し、1 つでも違えば何も作らずに止まる。

## release.yml の流れ

ジョブは plan、macos と macos-test と windows、windows-upload、publish、channel の順に実行される（macos と macos-test と windows は並列で実行される）。

- plan は次のどれかに当たれば何も作らずに止まる。
  - タグと、バージョンを記載する 5 つのファイルのどれかが食い違う。
  - タグのコミットが `origin/main` の祖先でない。
  - そのコミットへの main の push で走った ci（`ci.yml`）のいちばん新しい run が、成功で終わっていない。実行中でも止まる。
  - 公式リポジトリで、署名の secret（`HANGAR_SIGN_P12_BASE64` か `TAURI_SIGNING_PRIVATE_KEY`）が無い。正式版も RC 版も止まる（`docs/signing.md`）。fork では警告を出して、署名せずに続ける。
  - 正式版で、Release の本文（`docs/release-notes/<バージョン>.md`）が無いか空である（下の「正式版を出す」）。
- macos ジョブが Release を下書き（draft）で作り、最新にしない。windows-upload が Windows のインストーラを、publish が更新ファイルと署名とマニフェスト（`latest.json`）を、その下書きに添付する。
- macos-test は Mac で型検査と試験（`npm run typecheck` と `npm test`）を実行する。publish はこれも待ち、落ちれば公開しない。
  リポジトリの変数 `CI_RUNNER_MAC` が `self` のときは、ローカルの Mac の VM で実行する（macos も同じ）。Mac を使用できないときは `gh variable set CI_RUNNER_MAC --body hosted` で GitHub の実行機に切り替え、release を Re-run する。
- publish は最後の段階で、アーティファクトがそろったことを確認してから Release を公開し、正式版なら Release の最新にする。
  途中のジョブが失敗したら、Release は下書きのまま残り、ユーザーには見えない。直してから、Actions の画面で失敗したジョブを Re-run すれば、続きから公開される。
- channel は公開の後で RC チャンネルのマニフェストを置き換える（下の「RC 版」）。
  タグの run が重なっても、channel ジョブは 1 本ずつ実行される。3 本以上重なると、待っていた古いほうは取り消されるので、そのときは取り消された run の channel ジョブだけを Re-run する。

### ci の結果で停止したとき

plan が ci の結果で止まったら、次の順で回復する。

1. 止まった理由が `cancelled` か `failure` なら、Actions の ci の画面で、そのコミットへの main の push の run を開き、Re-run する（`failure` なら失敗したジョブだけでよい）。
   不安定な試験で失敗したのでなければ、修正する PR をマージしてから、その新しいコミットにタグを打ち直す。
2. その run が緑になるのを待つ。plan は同じコミットの run のうち、いちばん新しいもの（再実行したものを含む）を見る。
3. release の run を開き、失敗したジョブ（plan）を Re-run する。plan が通れば、続きのジョブが走る。

`ci.yml` の concurrency は、main への push を 1 つの group（ref ごと）にし、走っている run は打ち切らない（`cancel-in-progress` は `false`）。
GitHub は、`cancel-in-progress` が `false` でも、同じ group で待っている run を新しい run が来たときに取り消すので、続けてマージしたコミットのうち、途中のものの ci は `cancelled` になる。
タグは ci が緑になった main のコミットに打つ。`cancelled` のコミットに打つときは、上の 1 から実行する。

タグは `v<semver>` で、ビルドメタデータ（`+`）は付けない。
更新の比較（semver）は `+` を無視するので、`+` だけが異なるバージョンは更新として検出されないためである。

## RC 版

タグに `-` が入っていれば（`v0.2.0-rc.1` など）RC 版である。
プレリリースの部分は `rc.1`、`rc.2` のように点で区切った数にする（`rc.10` が `rc.9` より新しくなる）。

- Release は prerelease で作り、Release の最新（Latest）にしない。
- アプリには更新マニフェストの取得先を「RC チャンネル」に切り替えて埋め込む（`apps/desktop/src-tauri/tauri.prerelease.conf.json`）。
- RC チャンネルは固定のタグ `updater-prerelease` の Release（prerelease）に配置した `latest.json` である。
  release.yml は RC 版でも正式版でも、そのバージョンが現在のマニフェストより新しいか同じときだけ、このマニフェストを置き換える。
- 安定版チャンネルは Release の最新の `latest.json` である。prerelease は Release の最新に入らないので、安定版のユーザーに RC 版は配信されない。
- RC 版のユーザーは、次の RC 版も、その後の正式版も、RC チャンネルから受け取る。
  正式版を受け取った時点で RC チャンネルから外れ、以後は RC 版を受け取らない。

macOS の `Info.plist` のバージョンは `0.2.0-rc.1` のまま入る（2026-10-10 にローカルの build で確認した）。
Windows のインストーラのファイルのバージョン（`VIProductVersion`）は数字の 4 つ組なので `0.2.0.0` になる。
アプリの設定の更新の節の表示と、更新の比較は、どちらの OS でも `0.2.0-rc.1` である。

## RC 版のタグを打つ

1. バージョンを上げる PR を作る。
   `npm run set-version -w apps/desktop -- 0.2.0-rc.1` を実行し、5 つのファイルの差分だけをコミットして PR にする。
   CI が緑になったらマージする。
2. main のそのコミットの ci が緑になってから、そのコミットにタグを打って push する。
   ci が実行中のうちに打つと plan が止まる。そのときは ci が緑になってから release を Re-run する。
   ci の並走（`check (hosted)` と `check (self)` など）で負けた側が取り消されたり待ち続けたりして、実行全体が赤や実行中のままでも、並走の 2 本を除いたジョブ（判定のジョブ、Windows など）が全部成功していれば plan は通す。

   ```bash
   git fetch origin
   git tag v0.2.0-rc.1 origin/main
   git push origin v0.2.0-rc.1
   ```

3. Actions の release が、plan、macos、macos-test、windows、windows-upload、publish、channel のすべてで緑になるのを待つ。
   plan がバージョンの食い違いで失敗したら、バージョンを上げる PR がマージされていない。
   plan の前に Release は作られないので、`gh release delete` ではなくリモートのタグを直接削除する（`git push origin :refs/tags/v0.2.0-rc.1`）。ローカルのタグは `git tag -d` で削除する。
   PR をマージしてから打ち直す。

## 確認する

- Release に Pre-release の表示があり、Latest でないこと。
  `gh api repos/<owner>/<repo>/releases/latest -q .tag_name` が、前の正式版のままであること。
- 成果物がそろっていること：`Hangar-v0.2.0-rc.1-macos-arm64.dmg` と `.zip`（それぞれ `.sha256`）、`Hangar-v0.2.0-rc.1-windows-x64-setup.exe`（`.sha256`）。
  署名鍵の secret があれば、`.app.tar.gz` と各 `.sig` と `latest.json` も。
- `updater-prerelease` の Release の `latest.json` の `version` が `0.2.0-rc.1` で、その Release も Pre-release であること。
- 実機で、Mac は dmg から、Windows 11 はインストーラでインストールし、設定の更新の節のバージョンが `0.2.0-rc.1` であること。
- 自動更新：rc.1 をインストールした環境をそのままにして、同じ手順で rc.2 をリリースする。
  設定の「更新を確認」で `0.2.0-rc.2` が検出され、ダウンロードしてインストールし、再起動のあとのバージョンが `0.2.0-rc.2` であること。
  tmux（Windows は psmux）の中のセッションが停止していないことも確認する。

## RC 版を削除する

確認が完了した RC 版の Release は、タグと一緒に削除する。

```bash
gh release delete v0.2.0-rc.1 --cleanup-tag --yes
```

RC チャンネルのマニフェストが削除した RC 版を参照したままだと、RC 版のユーザーの更新は取得で失敗する。
RC 版をすべて削除するときは、RC チャンネルの Release も削除する（次の release が再作成する）。

```bash
gh release delete updater-prerelease --cleanup-tag --yes
```

ローカルに残ったタグは `git tag -d v0.2.0-rc.1` で削除する。
main のバージョンは RC 版のままでよく、正式版を出すときに `npm run set-version -w apps/desktop -- 0.2.0` の PR をマージしてから `v0.2.0` を打つ（次の節）。

## 正式版を出す

RC 版と同じ手順で、バージョンを上げる PR をマージしてから `v0.2.0` を打つ。
Release の本文は `docs/release-notes/<バージョン>.md`（`0.2.0.md` など）で、ファイルの中身がそのまま本文になる。
タグを打つ前に、この本文を仕上げて main にマージしておく（バージョンを上げる PR に含めてよい）。
macos ジョブが下書きの Release を作るときに、plan が決めたこのファイルを本文にする（`softprops/action-gh-release` の `body_path`）。
GitHub の自動生成の変更の一覧は付けない。
RC 版の本文は従来どおり GitHub の自動生成である。

正式版で、このファイルが無いか空なら、plan が何も作らずに止まる。
自動生成に切り替えず停止するのは、正式版は公開と同時に Release の最新になり、PR の一覧がそのまま本文としてユーザーに表示されてしまうからである。
停止したら、本文の PR をマージし、そのコミットにタグを打ち直す（上の「RC 版のタグを打つ」の手順 3 と同じく、リモートのタグを直接削除してから）。
本文はタグのコミットから読むので、タグを打ち直さずに release を Re-run しても通らない。

同じファイルはアプリの中の 3 か所にも表示される（設計書の「リリースノート」）。

- ビルドのときにアプリへ同梱し、設定の「更新」の節の履歴と、更新したあとの「更新しました」の通知カードに表示する。
- publish ジョブがマニフェスト（`latest.json`）の `notes` にも含め、更新前の「更新あり」の通知カードに表示する。

書き方は次の「リリースノートを書く」、タグの前後に確認するものは「出す前の確認」と「出した後の確認」にある。

### 公開した後に直せるもの、直せないもの

- Release の本文は、手動で差し替えられる。

  ```bash
  gh release edit v0.2.0 --notes-file docs/release-notes/0.2.0.md
  ```

- アプリに同梱した本文は、そのバージョンのアプリの中では修正されない。修正した md は、次のバージョンのアプリに含まれる。
- マニフェストの `notes` は、publish が作った時点のまま残る。差し替えるには、マニフェストを再生成して添付し直すしかない。
- そのため、注意（下の「更新の前に」）を書き漏らすと、公開した後では、更新前のユーザーに伝えられない。タグを打つ前に「出す前の確認」を実施する。

## リリースノートを書く

### 読み手と長さ

- 読み手は hangar を使っている人であり、開発者ではない。何ができるようになったか、何が直ったか、更新の前に何をするかを、使う側の言葉で書く。
- アプリは開いたバージョンの注意と要点だけを表示し、本文は「全文を読む」で表示する。そのため、要点だけを読んで分かるように書く。
- 長さの目安は 1 項目が見出しと 2〜3 行、全体で 60 行ほどまでである。0.6.1 は 210 行あり、アプリの中で読むと長すぎた（2026-10-17）。
- 細部（設定画面の細かい操作手順、例の全部、直した仕組みの説明）は、必要なものだけに絞る。仕組みは設計書に書き、ノートには書かない。

### 形

アプリは次の形を前提に、注意と要点を抽出する（`packages/ui/src/lib/releaseNotes.ts`）。

```md
# Hangar 0.2.0

## 更新の前に

他の PC や Worker とそろえる必要があることを、最初の段落に一言で書く。

1. 手順は番号付きで続ける。

## 追加したこと

### 一つの機能を、ユーザーに見える形で一言（見出しが要点になる）

- 細部を 2〜3 行。

## 直したこと

- 何が起きていたかを、最初の 1 文で言い切る。続けて、いまはどうなるか。

---

[Code signing policy](https://github.com/gaku1023/agent-hangar/blob/main/docs/code-signing-policy.md): Free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).
```

- 1 行目は `# Hangar <バージョン>`。アプリはこの行を除いて表示する。
- 注意の節の見出しは `## 更新の前に` にする。通知カードはその最初の段落を黄色い背景で先頭に表示するので、最初の段落だけで何をすればよいかが分かるようにする。
- 追加したことと直したことは `## 追加したこと`、`## 直したこと` などの節に分け、項目を `### 見出し` か箇条書きにする。
  通知カードは小見出しか、箇条書きの各項目の最初の 1 文を、上から 3 つ抽出する。大事なものから並べ、各項目の最初の 1 文で言い切る。
  見出しが文になっている節（「〜できるようになりました」）は、見出しそのものが要点になる。
- 最初の見出しより前の段落（前書き）は、要点にも注意にも使わない。前書きは 1〜2 行にとどめる。
- ファイルの冒頭に、作業用のメモ（「これは下書きです」など）を残さない。そのまま公開される。
- 末尾に、区切り線と [Code signing policy](code-signing-policy.md) の 1 行を置く。
  SignPath Foundation の条件で、配布のページにもこの語と謝辞が必要なためである。
  Release の本文はリポジトリの外で読まれるので、リンクは絶対 URL で書く。
  Windows の署名を SignPath で始めたバージョンから付ける。それまでのバージョンには付けない。

### 「更新の前に」を書くとき

次のどれかに当たるバージョンには、必ず `## 更新の前に` を書く。

- 互換のバージョン番号（`packages/shared/src/compat.ts` の `COMPAT_VERSION`、Worker の `MIN_DEVICE_COMPAT`、PC の `MIN_WORKER_COMPAT`）を上げた。
  下限を上げたなら、古い相手とは同期が止まる。どの順で更新すればよいか、止まっている間に何が出るかを書く。
- Worker の再配備（clone したディレクトリでの `setup cloud` の再実行）が必要である。
  再配備しなくても PC と同期が動き、スマホの新しい画面など一部が表示されないだけなら、注意ではなく別の節（「スマホの新しい画面を使うには」など）に任意として書く（0.9.2 の例）。
- DB のバージョン（`packages/server/src/db/migrations.ts`）が上がる。上げた後は前のバージョンに戻せないことを書く。
- 同期しているすべての PC を同じバージョンにそろえないと、データの一部がクラウドから失われることがある（0.7.0 の例）。
- ユーザーによる手動の操作が必要である（権限の再取得、設定の修正など）。

マニフェストの `notes` には最新のバージョンのノートしか入らないので、バージョンを飛ばして更新する人には、間のバージョンの「更新の前に」が更新前には表示されない。
前のバージョンの注意がまだ有効であるなら、新しいバージョンの「更新の前に」にも短く繰り返すか、前のバージョンのノートへのリンクを置く（0.7.2 の例）。

### 書かないもの

- PR の番号、コミット、作業の経緯。使う側には不要である。
- 公開リポジトリなので、ローカル環境の名前やパス、実際の使用量や費用、他のプロジェクトの名前、個人の統計。

## 出す前の確認

タグを打つ前に、バージョンを上げる PR の中で次を確認する。

- 前の正式版以降にマージされた PR を洗い出し、ユーザーに見える変更が全部ノートにあること（`git log v<前のバージョン>..origin/main --merges --oneline`）。
- 上の「更新の前に」を書くときに当たる変更が無いか。互換のバージョン、DB のバージョン、Worker の変更は、前のバージョンのタグからの差分で該当のファイルを見る。
- Worker の再配備が必要なら、Worker の側の変更も同じタグに含まれていること（Worker は `apps/desktop/package.json` のバージョンを報告する）。
- ノートの形（上の「形」）が守られていて、通知カードに抽出させたい要点が、各節の上から 3 つに入っていること。
- 画面が変わった場面の README の画像を撮り直したか（`npm run readme-shots -- --stale`）。

## 出した後の確認

- Release が Latest で、本文がノートのとおりであること。
- 安定版チャンネルと RC チャンネルの `latest.json` の `version` が新しいバージョンで、`notes` にノートが入っていること。

  ```bash
  gh release download v0.2.0 -p latest.json -O - | node -e 'const m = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log(m.version, m.notes.split("\n")[0])'
  ```

- 前のバージョンのアプリで「更新を確認」すると、「更新あり」の通知カードに要点と（あれば）注意が表示されること。更新後に初めて開いたときに、「更新しました」の通知カードが表示されること。
