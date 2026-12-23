# Hangar.app の署名

Hangar.app は Apple の Developer ID では署名せず、自己署名証明書で署名する。
目的は、入れ替えても macOS の許可（ローカルネットワークなど）が失われないようにすることである。
設計の位置づけは `docs/design.md` の「配布と運用」の節にある。

## なぜ署名するのか

macOS のローカルネットワークの許可は、アプリの署名の識別子（signing identifier）をキーに管理される。
署名しない Tauri の build は、識別子が `hangar_desktop-<ハッシュ>` で build ごとに変わる。
入れ替えるたびに別のアプリとして扱われ、許可が失われていた。
署名の識別子を `tauri.conf.json` の `identifier`（`dev.agent-hangar.hangar`）に固定すると、許可は保たれる。

ファイルなど他の許可は、designated requirement（DR）で管理される。
そこで DR もリーフ証明書のフィンガープリント（SHA-1）で固定する。

```
designated => certificate leaf = H"<葉の証明書の SHA-1（小文字 40 桁）>"
```

証明書を再作成すると身元が変わり、ユーザーの許可は一度だけ失われる。
そのため証明書は 10 年以上の有効期間で作り、秘密鍵は 2 か所（保守者のパスワードマネージャーと CI の secret）にだけ保管する。

## 2 つの方式

| 方式 | 使う場面 | 固定されるもの | 保たれる許可 |
|---|---|---|---|
| 証明書 | 配布物と、証明書を持つ開発者のローカル環境 | 識別子と DR | 全部 |
| ad-hoc（`--adhoc`） | 証明書の無い開発者のローカル環境 | 識別子だけ（DR は build ごとに変わる） | ローカルネットワークだけ（見込み） |

ad-hoc で識別子だけ固定できることは、一時ディレクトリの小さな .app で確認してある（`codesign -dvv` が `Identifier=dev.agent-hangar.hangar`、`Signature=adhoc` を示し、`--verify --deep --strict` が通る）。
ローカルネットワークの許可が実際に保たれるかは、ad-hoc では実測していない。

## 署名する

build のあと、build の出力の .app に署名する。
`/Applications` の中の .app には直接署名しない（スクリプトが拒否する）。

```bash
npm run tauri -w apps/desktop -- build
APP=apps/desktop/src-tauri/target/release/bundle/macos/Hangar.app
```

証明書で署名する。

```bash
export HANGAR_SIGN_KEYCHAIN=<秘密鍵の入ったキーチェーンのパス>
export HANGAR_SIGN_CERT_SHA1=<フィンガープリント>        # 省略すると apps/desktop/signing/certificate-sha1.txt を読む
npm run sign-macos -w apps/desktop -- "$PWD/$APP"
```

キーチェーンが閉じているときは、`security` がターミナルでパスワードの入力を求める。
CI のように対話できない環境では、環境変数 `HANGAR_SIGN_KEYCHAIN_PASSWORD` で渡す（`security unlock-keychain -p` ではパスワードが引数に現れるので、1 人しか使わないマシンでだけこの方法を採る）。

ad-hoc で識別子だけ固定する。

```bash
npm run sign-macos -w apps/desktop -- "$PWD/$APP" --adhoc
```

証明書のフィンガープリントが無いとき、スクリプトは通知なしに ad-hoc へ切り替えず、停止して `--adhoc` を案内する（署名の身元の強度が下がるので、明示的な指定を求める）。

ローカル環境で build から署名までを 1 回で行うときは、次のスクリプトを使う。

```bash
npm run build-mac-local -w apps/desktop
```

スクリプトは `sign-macos.ts --local` で署名する。
専用のキーチェーン（`~/.agent-hangar/signing/hangar-signing.keychain-db`、または `HANGAR_SIGN_KEYCHAIN`）があれば証明書で、無ければ警告を出して ad-hoc で署名する。
ad-hoc の build は DR が cdhash になり、build ごとに変わる。入れ替えるたびに画面収録やアクセシビリティの許可が失われ、設定画面では ON のまま機能しなくなる（tccd のログに `Failed to match existing code requirement` が出る）。

### ローカルの build を証明書で署名する（一度だけ）

1. 保守者のパスワードマネージャーから p12 を取得し、リポジトリの外に保存する。
2. デフォルトのパスへインポートする（下の「既存の p12 をローカルへインポートする」）。

   ```bash
   mkdir -p -m 700 ~/.agent-hangar/signing
   bash apps/desktop/scripts/import-signing-cert.sh --p12 <取り出した p12> --keychain ~/.agent-hangar/signing/hangar-signing.keychain-db
   ```

3. キーチェーンのパスワード（p12 と同じ）を、ログインのキーチェーンに登録する。build はこれを読んで対話なしで開く。登録しなければ、build のたびにターミナルで入力を求める。

   ```bash
   security add-generic-password -s dev.agent-hangar.signing-keychain -a "$USER" -w
   ```

4. 取得した p12 を保存先から削除する。
5. 証明書で署名した build を初めてインストールしたら、画面収録とアクセシビリティの許可を一度だけ付与し直す（`tccutil reset ScreenCapture dev.agent-hangar.hangar` のあと、システム設定の「＋」で Hangar を追加する）。以後は入れ替えても保たれる。

ローカルの build は署名せずに `/Applications` へインストールしてはいけない。
署名しない Tauri の build は、メインの実行ファイルにリンカが付けた仮の署名があるだけで、.app としての署名（Info.plist とリソースの封印）が無く、`codesign --verify` が通らない。
macOS 27 はそういう .app からの通知の許可の要求を、システム設定で許可していても、ダイアログを表示せずにエラーで拒否する。その結果、通知も Dock のバッジも表示されなくなる（2026-10-24 に実測）。
ad-hoc で署名し直すと、同じ .app で許可の要求が成功した。
インストールする前に `codesign --verify --deep --strict <.app>` が通ることを確認する。

スクリプトは次を行う。

1. 内側の Mach-O（`.node`、`spawn-helper`、メインの実行ファイル）を、階層の深いものから先に署名する。`--deep` は使わない。ハードンドランタイムは有効にしない（公証をしないので不要）。
2. 最後に .app を、識別子と DR を指定して署名する。
3. `codesign -dvv` の識別子、`codesign -d -r-` の DR、`codesign --verify --deep --strict` を確認し、違えば非 0 で終了する。

## 署名する機械の前提（macOS 26 の CI で実測）

自己署名証明書は Gatekeeper の信頼チェーンに含まれない。
macOS 27 のローカル環境では、そのまま `codesign -s <フィンガープリント>` が通った。
macOS 26 の CI のランナーでは、そのままだと `no identity found` で失敗した。
`security find-identity -p codesigning` は識別を表示するが、`CSSMERR_TP_NOT_TRUSTED` で「有効な識別」には数えられなかった。

次の 3 つを組み合わせると成功した（それぞれ単独の効果までは切り分けていない）。

1. 証明書をコード署名用に信頼する（`sudo security add-trusted-cert -d -r trustRoot -p codeSign -k /Library/Keychains/System.keychain <cer>`）。
2. 秘密鍵の入ったキーチェーンをユーザーの検索リストに追加する。
3. `codesign -s` に渡すフィンガープリントは大文字の 16 進にする（スクリプトが変換する）。

1 と 2 は `apps/desktop/scripts/prepare-signing-keychain.sh --cer <cer> --keychain <キーチェーン>` が行う。
1 はマシン全体の信頼設定を書き換えるため、使い捨ての CI のランナーで実行する想定である。
macOS 27 以降では、スクリプトは 1 を実行しない。27 では信頼なしで署名でき、信頼の変更は sudo でも認可のダイアログを求めるため、画面のある CI の VM ではダイアログを待って停止する（2026-12-24 に Tart の VM で実測）。
ローカルの Mac で実行したときは、Keychain Access でその証明書の信頼設定を「システムデフォルトを使用」に戻すか、証明書をキーチェーンごと削除する。
署名スクリプトは、`no identity found` で失敗したときに、`prepare-signing-keychain.sh` を案内する。

## 証明書を作る（開発者のローカル環境で、一度だけ）

自己署名のコード署名証明書を作る。
有効期間はデフォルトで 20 年（7300 日）で、10 年（3653 日）より短い指定はスクリプトが拒否する。

```bash
bash apps/desktop/scripts/make-signing-cert.sh --out <リポジトリの外のディレクトリ>
```

出力先がリポジトリの中ならスクリプトが拒否する（秘密鍵を commit しないため）。
パスワードは引数で受け取らない。環境変数 `HANGAR_SIGN_P12_PASSWORD` か、ターミナルでの入力で指定する。

出力は次の 3 つである。

| ファイル | 中身 | 保管先 |
|---|---|---|
| `hangar-signing.p12` | 秘密鍵と証明書 | 非公開。手順 3 と 4 の 2 か所だけ |
| `hangar-signing.cer` | 公開の証明書（DER） | リポジトリに置いてよい |
| `certificate-sha1.txt` | リーフ証明書のフィンガープリント | リポジトリに置いてよい |

ローカルで署名するために専用のキーチェーンも作るときは、`--keychain <新しいパス>` を付ける。
検索リストには追加せず、ログインのキーチェーンは変更しない。

## 手順

1. 上のスクリプトで証明書を作成する。
2. フィンガープリントを `apps/desktop/signing/certificate-sha1.txt` に 1 行で記述し、公開の証明書（`hangar-signing.cer`）と一緒に PR に含める。
3. p12 とそのパスワードを、保守者のパスワードマネージャーに保管する（p12 は添付、パスワードは別の項目）。
4. 同じ p12 の base64 とパスワードを、GitHub のリポジトリの secret（`HANGAR_SIGN_P12_BASE64` と `HANGAR_SIGN_P12_PASSWORD`）に登録する。登録手順は下の「CI の secret を登録する」にある。
5. 作業用のディレクトリから p12 を削除する。秘密鍵は保守者のパスワードマネージャーと CI の 2 か所だけが保持する。
6. ローカルで署名する開発者は、保守者のパスワードマネージャーから p12 とパスワードを取得し、専用のキーチェーンへインポートする（下の「既存の p12 をローカルへインポートする」）。

## 既存の p12 をローカルへインポートする

手順 6 はすでにある p12 を使う。
**`make-signing-cert.sh` で代用してはいけない。**
`make-signing-cert.sh` は新しい証明書を作成するため、フィンガープリントが変わり、DR も変わる。その結果、ユーザーの許可（ローカルネットワークなど）が全員分失われる。

インポートは `apps/desktop/scripts/import-signing-cert.sh` が行う。

```bash
# 1. パスワードマネージャーから p12 を、リポジトリの外の作業ディレクトリへ取得する（スクリプトは、リポジトリの中の p12 を拒否する）
# 2. インポートする。パスワードは環境変数 HANGAR_SIGN_P12_PASSWORD か、ターミナルでの入力で指定する
bash apps/desktop/scripts/import-signing-cert.sh --p12 <取り出した p12> --keychain <新しいキーチェーンのパス>
# 3. 作業ディレクトリから p12 を削除する
```

スクリプトは、p12 のリーフ証明書のフィンガープリントが `apps/desktop/signing/certificate-sha1.txt` と一致するときだけ、新しいキーチェーンを作成して p12 をインポートする。
違えば何も作成せずに停止する（別の p12 を取得したか、再作成した証明書が混在している）。
検索リストには追加せず、ログインのキーチェーンは変更しない。
インポートしたあとは、上の「証明書で署名する」の `HANGAR_SIGN_KEYCHAIN` にそのパスを渡す。
macOS 26 では、署名の前に `prepare-signing-keychain.sh` が必要である（上の「署名する機械の前提」）。
試験は `apps/desktop/test/import-signing-cert.test.ts` にある。

公開リポジトリに含めてよいのは、公開の証明書とフィンガープリントだけである。
秘密鍵、p12、パスワードは、どのファイルにも、コミットにも、ログにも書かない。

## CI で署名する

タグで実行される `release.yml` の macOS のジョブが、tauri build のあとに `apps/desktop/scripts/ci-sign-macos.sh` で .app に署名する。
スクリプトが使う secret は次の 2 つである。

| secret の名前 | 中身 |
|---|---|
| `HANGAR_SIGN_P12_BASE64` | p12（秘密鍵と証明書）を base64 にしたもの |
| `HANGAR_SIGN_P12_PASSWORD` | p12 のパスワード |

スクリプトは次を行う。

1. secret が 2 つとも無いとき、公式リポジトリなら停止し、fork なら警告を表示して未署名のまま続行する。片方だけなら、設定の誤りとして停止する。
   公式リポジトリかどうかは release.yml の plan ジョブが判定し、`HANGAR_SIGN_REQUIRED=true` でスクリプトに渡す（plan 自身も、公式リポジトリで secret が無ければ先に停止する）。
   公式リポジトリでは、正式版だけでなく RC 版でも secret が無ければ停止する。RC 版は正式版のリハーサルで、テストする人の許可も同じ証明書で保たれなければならないからである。
2. p12 の証明書のフィンガープリントが `apps/desktop/signing/certificate-sha1.txt` と一致するかを確認する。違えば、署名せずに停止する。secret があるのにフィンガープリントの保存先が空なら、それも停止する。
3. その場で設定したパスワードで、使い捨てのキーチェーンを作成し、p12 をインポートする。
4. GitHub Actions のランナーの中でだけ、`prepare-signing-keychain.sh` で証明書をコード署名用に信頼し、キーチェーンを検索リストへ追加する（上の「署名する機械の前提」）。開発者のローカル環境ではこの処理を実行しない。
5. `sign-macos.ts` で署名し、識別子、DR、verify を確認する。
6. 署名に使われたリーフ証明書を取り出し、フィンガープリントをもう一度 `certificate-sha1.txt` と比較する。違えば停止する。
7. 成否にかかわらず、キーチェーン、取り出した p12、追加した信頼設定と System のキーチェーンの証明書を削除し、検索リストを元に戻す。クリーンアップの sudo が認可待ちでハングしないよう、タイムアウトを設ける。

スクリプトのリグレッションは、ci の desktop ジョブの試験（`apps/desktop/test/ci-sign-macos.test.ts`）が検出する。
試験は `make-signing-cert.sh` でテスト用の証明書をその場で作成し、`HANGAR_SIGN_FINGERPRINT_FILE` でそのフィンガープリントを期待値として渡して、同じスクリプトで署名する。
本物の secret は使わない。

## 自動更新用アーティファクトを作成する

tauri build の更新用アーティファクトの生成（`createUpdaterArtifacts`）は使わない。
この機能は build の中で、署名前の .app からパッケージする。そのまま配布すると、更新でインストールされる .app が自己署名証明書の署名を持たず、更新のたびに許可が失われる。
また、build は npm の script（`beforeBuildCommand`）や依存パッケージのコードを実行するので、そこへ更新用の署名鍵（`TAURI_SIGNING_PRIVATE_KEY`）を渡したくない。

そこで release の macOS のジョブは、署名鍵なしで build し、「署名する」のステップの後で `apps/desktop/scripts/repack-updater-macos.sh` を 2 回実行する。
署名鍵を受け取るのは `pack` のステップだけである。
Windows も同じく署名鍵なしで build し、生成したインストーラに、署名鍵を受け取る別のステップで `tauri signer sign` により `.sig` を付与する（`.github/actions/windows-installer`）。

1. `pack`：署名済みの .app を、tauri と同じ形式（.app をそのまま 1 つ含む gzip の tar。拡張属性の `._` は含めない）で、.app の隣に `Hangar.app.tar.gz` として圧縮し、`tauri signer sign` で `.sig` を付与する。
2. `verify`：圧縮した tar.gz を展開し、識別子と DR が署名済みの .app と同じで、`codesign --verify --deep --strict` が通ることを確認する。証明書の secret があれば `--expect-signed` を付け、識別子が `dev.agent-hangar.hangar` で、DR が `certificate-sha1.txt` のフィンガープリントに固定されていることも確認する。

dmg と zip も、署名済みの .app から作成する。
試験は `apps/desktop/test/repack-updater-macos.test.ts` で、テスト用の更新署名鍵とテスト用の証明書をその場で作成する。

## CI の secret を登録する（保守者が、パスワードマネージャーから）

秘密情報を画面、ファイル、シェルの履歴に残さないよう、パスワードマネージャーから直接 `gh` へパイプで渡す。
パスワードマネージャーの CLI（ここでは 1Password の `op` を例にする）と GitHub の CLI（`gh`）にサインインしたうえで、リポジトリの checkout の中で次を実行する。
`<保管庫>` と `<項目>` は、手順 3 で p12 を保管した保管庫と項目に置き換える（名前はこの文書に書かない）。

```bash
# p12 の添付を base64 に変換して、そのまま secret へ（ファイルにも画面にも出力しない）
op read "op://<保管庫>/<項目>/hangar-signing.p12" | base64 | gh secret set HANGAR_SIGN_P12_BASE64

# パスワードの欄の値を、そのまま secret へ
op read -n "op://<保管庫>/<項目>/password" | gh secret set HANGAR_SIGN_P12_PASSWORD
```

`gh secret set` は標準入力から値を読むので、値が引数にもシェルの履歴にも残らない。
`op` を使わないときは、パスワードマネージャーの画面から p12 を一時ディレクトリへ保存し、`base64 -i <p12> | gh secret set HANGAR_SIGN_P12_BASE64` で登録してから、その p12 を削除する。
パスワードは `gh secret set HANGAR_SIGN_P12_PASSWORD` を実行し、入力を求められたところへ貼り付ける。
GitHub の画面（Settings の Secrets and variables の Actions）から登録してもよい。

登録したら、`gh secret list` で 2 つの名前があることを確認する（値は表示されない）。
次のタグの release の macOS のジョブで、「署名する」のステップが「指紋はリポジトリの値と一致した」を 2 回出力すれば、署名が有効になっている。
フィンガープリントの保存先（`certificate-sha1.txt`）が空のまま secret だけを登録すると、release は「署名する」のステップで停止する（検証できないまま配布しない）。

## 状態

本番の証明書は作成済みである（自己署名、有効期間 20 年）。
公開の 2 つのファイルをリポジトリに置いている。

- `apps/desktop/signing/certificate-sha1.txt`：リーフ証明書のフィンガープリント。
- `apps/desktop/signing/hangar-signing.cer`：公開の証明書（DER）。

2 つが食い違わないことは、`apps/desktop/test/signing-cert.test.ts` が確認する。

秘密鍵（p12）は 2 か所だけにある。

- 保守者のパスワードマネージャー（p12 は添付、パスワードは別の欄）。
- GitHub のリポジトリの secret `HANGAR_SIGN_P12_BASE64`（p12 の base64）と `HANGAR_SIGN_P12_PASSWORD`（そのパスワード）。

タグの release は、上の「CI で署名する」のとおり、この証明書で .app と更新用の .app に署名する。

## 秘密鍵を失ったとき

秘密鍵を保守者のパスワードマネージャーと CI の両方で失ったら、証明書を再作成する。
身元（DR）が変わるので、ユーザーは許可を一度だけ付与し直す。
