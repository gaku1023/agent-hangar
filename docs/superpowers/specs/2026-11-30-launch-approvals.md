# 起動の承認待ち（#882）

MCP の `create_session`（予定・統括・別 PC を指定した起動を含む）で、opencode の起動前の準備が利用者への問い（`LaunchPrepAsk`）で止まったとき、起動を失敗にせず承認待ちとして保存する。
利用者が画面の右下のカードかスマホで答えたら、保存した引数に答え（`prepChoice`）を添えて起動し直し、結果を呼び出し元の会話に文で送る。
形は削除の承認待ち（`sessions/deleteApprovals.ts`）にそろえる。

## 決めたこと（2026-11-30、利用者と）

- 保存先は DB の表（ローカル、同期しない）。期限は 24 時間で、過ぎたら破棄し、呼び出し元に「期限切れ」を文で送る。
- 答えを待つ間、作りかけの会話の行は今と同じく消す。答えて起動した後に作る。MCP には `session_id` を返さない。
- 結果（起動した `session_id` と `url`、または失敗の理由、中止）は、呼び出し元の会話が入力待ちになったときに文として打つ（`peer/outbox.ts` の `peer_deliveries` の仕組みを使う）。呼び出し元の無い起動（予定など、共通の URL）は文を送らず、知らせ（ask の出し先）だけにする。
- 「中止」で断っても、同じ引数の再度の依頼は断ったままにしない（新しい問いとして出す）。
- 答え待ちの間に同じ呼び出し元から同じ引数の起動が来たら、既存の承認待ちにまとめる（行を増やさず、同じ `approval_id` を返す）。
- 画面は右下の通知カード（試作の案 B）。新規ダイアログの問いのカード（`LaunchPrepAsk`、黄色）と同じ見出し・本文・答え＋「中止」。依頼元の会話の名前、別 PC なら PC のピルを頭に出す。答えたら起動中の 1 行（スピナー）にし、終われば消える。出入りは右下のカードの決まった動き。
- スマホは受信箱の「答えを待っています」に、削除の承認待ちと同じく出す。
- 別 PC を指定した起動は、起動先の PC に承認待ちを作り、送った側の PC にも同じ問いを出す。先に答えた方の答えで起動し、もう一方のカードは消える。
- 1 本の PR にまとめる。
- 補助のラベル・説明文は足さない（CLAUDE.local.md の決まり）。

## インタフェース

### shared

- `LaunchApprovalDto`：`id`、`from`（依頼元の会話の題名、無ければ null）、`fromSessionId`、`device`（起動先が別 PC ならその PC の名前、手元なら null）、`agent`、`model`（起動のモデル。1 モデルに寄せる答えに使う）、`ask: LaunchPrepAsk`、`requestedAt`、`state: 'pending' | 'launching'`。
- イベント `launchApprovals.update { approvals }`、`BootstrapDto.launchApprovals?`（古いサーバは返さないので、読む側は空）。
- 答えは `{ choice: LaunchPrepChoice } | { cancel: true }`。

### server

- `sessions/launchApprovals.ts`（新規）：依頼（同じ呼び出し元・同じ引数をまとめる。上限は削除と同じ 20）、一覧、答え、24 時間の掃除。
- 移行で表 `launch_approvals` を足す（引数と問いは JSON、依頼元、起動先の PC、別 PC から受けた頼みならその ID）。
- `runs/manager.ts` の `prepError` は、409 の `RunError` に問いを載せる。
- `mcp/tools.ts` の `createSessionTool`：409 prep-ask を受けたら承認待ちを作り、`{ status: 'pending_approval', approval_id, question, note }` を返す。`question` は問いの要旨の 1 文。答えた後の起動は同じ経路を `prepChoice` 付きで通す（silent、spawn の記録、announce をそろえる）。
- HTTP：`POST /api/launch-approvals/:id/answer`。
- 知らせは削除の承認待ちと同じ決まり（ask の出し先、依頼元の未読、即時）。
- 結果の文は `PeerOutbox` に、任意の文を呼び出し元へ積む公開の口を足して送る。
- 別 PC：起動先の `PeerLaunchInbox` は prep-ask を `launch-failed` にせず承認待ちを作り、起動の答えを保留する（送る側の頼みは `requested` のまま、24 時間の期限内）。送った側への問いの通知と、送った側からの答えの転送は、既存の通信の形を調べたうえで最小の追加にする。

### ui

- `presenters/toasts.ts` に承認待ちのカードを足し、views にカード（`LaunchPrepAsk` の見た目を流用）を足す。答えは `actionTable` から HTTP へ。

### mobile

- `mobile/feed.ts` の承認待ちに起動の承認待ちを載せ、`mobile/asks.ts` に `kind: 'launch-approval'` の答えを足す。

### 文言

- MCP の `note`・`question`、呼び出し元への文（起動した、失敗した、中止された、期限切れ）、カードの「中止」を i18n に足す。既存の問いの文（`launchPrep.ask.*`）はそのまま使う。用語集と `forbiddenJa.ts` に従う。

## 受け入れの試験

1. MCP の `create_session`（opencode）で準備が問いを出すと、`pending_approval` と `approval_id` が返り、承認待ちが 1 行でき、会話の行は残らない。
2. 同じ呼び出し元・同じ引数で 2 回呼ぶと、同じ `approval_id` が返り、行は 1 つのまま。
3. 答えを送ると `prepChoice` を添えて起動し、呼び出し元に `session_id` を含む文が積まれ、承認待ちが消える。
4. 起動し直して別の問いが出たら、同じ承認待ちの問いが新しいものに替わる。
5. 起動し直して失敗したら、理由を含む文が積まれ、承認待ちが消える。
6. 「中止」で中止の文が積まれ、承認待ちが消える。同じ引数の依頼は再び承認待ちになる。
7. 24 時間を過ぎた承認待ちは掃除され、期限切れの文が積まれる。
8. 呼び出し元の無い起動（予定）は文を積まず、知らせだけを出す。
9. 画面：イベントで右下にカードが出て、答えると起動中の行になり、消えると出ていく。
10. スマホ：受信箱に出て、答えると 3 と同じになる。
11. 別 PC：起動先に承認待ちができ、送った側にも同じ問いが出る。どちらで答えても起動し、もう一方の問いが消える。結果は送った側の呼び出し元に文で届く。

## タスクの分割

1. server の芯（表、`launchApprovals.ts`、`prepError`、`createSessionTool`、HTTP、イベント、bootstrap、結果の文、知らせ、文言、design.md）。試験 1〜8。
2. 画面のカード（試験 9）。
3. スマホ（試験 10）。
4. 別 PC（試験 11）。1 の後に、通信の形を調べてから。
