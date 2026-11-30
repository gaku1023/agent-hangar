# 別の PC のアカウントのログイン（遠隔ログイン B-2）

2026-11-30。B-1（PR #903）の続き。設定の Claude Code のアカウントから、別の PC のアカウントのログインを開始し、承認ページのコードを送り、中止する。

## 利用者が決めたこと

- 設定は B2（同じ名前のアカウントの下に、PC ごとの行を並べる）。試作 b2-proto の C1・D1・E1。
- 別の PC の行を出すのは、その PC で未ログインか、ログインの途中のときだけ。ログイン済みの PC の行は出さない。
- 別の PC にしか無い名前も出す（C1）。点を薄くした名前だけの行を置き、その下に PC の行を置く。名前の行には操作もディレクトリも無い。
- 相手の PC が止まっている（offline）、起動を受けない（refusing）、版が古い（outdated）ときも行は出し、「ログイン」を押せなくする。
- 「ログイン」を押すと、ボタンの中が回る印になる（D1）。相手の URL が同期で届いたら、状態が「ログイン中…」、ボタンが「キャンセル」に変わり、行の下にコード欄（LoginCodeFields）が growIn で伸びる。
- 断られたら、その PC の行の下に赤い 1 行（ProblemNote と同じ形）で理由を出し、数秒で折りたたむ（E1）。コードが違うときは欄の赤い縁と揺れ（B-1 と同じ）。
- 受ける側の設定 `peerLaunchAccept` が切なら、開始とコードを断る（refused-by-setting）。中止は常に受ける。

## 共有表 account_logins（版 77）

列を足す：`login_running`（0/1、既定 0）、`login_url`（text）、`login_rejected`（既定 0）。ログイン中だけ値を持ち、終われば 0・null・0 に戻す。コードは載せない。
古い版の PC は知らない列を読み捨てる（sync/apply.ts）。封じた行なので Worker の配り直しは要らない。

- `LoginShare.publish` は認証（無ければ未ログイン扱い）とペインのログインの状態（`AccountAuth.loginOf`）の両方を見て、どれかが表と違うときだけ書く。
- 書く時機：AccountAuth の状態が変わるたび（開始、URL を読んだ、断られてやり直し、終わり、中止）。起動直後は走っているログインが無いので、前回の途中の行（running）は消える。
- 手元でアカウントを外したら、その行に deleted_at を付ける。

## 頼み（Worker の頼み箱、peer/launchInbox）

`PeerLaunchRequest.op` に `login`、`login-code`、`login-cancel` を足す。親の会話は空（画面の頼み）、agent は claude-code、`account` はアカウントの名前、`login-code` の `prompt` はコード、新しい欄 `loginUrl` は画面に出ていた URL。
断りの理由を足す：`code-rejected`、`code-mismatch`、`login-not-running`。名前が無ければ `account-missing`、claude が無ければ `agent-missing`。

- 受ける側：`login` と `login-code` は `peerLaunchAccept` が切なら断る。`login-cancel` は常に受ける。鮮度は wake と同じく作られてからの時間で見る（開始 20 秒、コード 30 秒）。古いコードを後から打たないため。
- 開始の答えは started でも running（すでに走っている）でも ok。コードの答えは SubmitCodeResult を ok か断りの理由に写す。
- 頼む側（peer/screenLogin.ts）：screenWake と同じく置いてから outbox の行を待つ（開始 25 秒、コード 50 秒、中止 25 秒）。送る前に決まる断り（PC が無い、黙っている、版が古い、Worker が古い）は送らずに返す。版の門は wake と同じ（相手の hangar_version がこの版以上）。
- outbox：画面の頼みのうち login 系の断りは通知カードにしない（呼ぶ側が行の下に出す）。

## 口

- `POST /api/peer/account-login`：本文 `{ deviceId, account, op: 'start' | 'code' | 'cancel', code?, url? }`、答え `PeerLoginOutcomeDto`（`{ ok: true } | { ok: false, reason, message }`、message は画面にそのまま出す文）。
- `AccountsDto.peerLogins?: PeerLoginDto[]`：`{ deviceId, deviceName, accountName, loggedIn, email, plan, running, url, rejected, reachable }`。未ログインかログインの途中の行だけ。reachable は相手が online で、起動を受け、版が足りるとき。
- 同期で account_logins の行が届いたら（onRowChange の apply）、accounts.update を配り直す。

## 受け入れの試験

- publish：ログインの開始・URL・rejected・終わりでそれぞれ 1 回だけ書く。同じ状態では書かない。
- 受ける側：設定が切なら login と login-code を断り、login-cancel は受ける。古い頼みは expired。名前の無いアカウントは account-missing。コードの結果の写し。
- 頼む側：送る前の断り、答えの待ち、時間切れ。
- DTO：ログイン済みの PC の行は出ない。手元に無い名前の行も出る。
- 画面：別の PC の行の並び（C1）、押してからの回る印、URL が届くとコード欄、断りの行。
