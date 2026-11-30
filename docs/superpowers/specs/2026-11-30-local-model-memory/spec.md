# RAM の節（ローカル AI の使用量と上限）

試作：`options.html`（案 A の置き場所と見せ方を採用。名前は「RAM」）。

## 決定（2026-11-30、利用者と決めた）

1. 数える範囲：hangar が起動したもの（plamo-translate のサーバー、hangar が LM Studio にロードしたモデル、hangar-voice）と、外のもの（手で LM Studio にロードしたモデル、VOICEVOX・AivisSpeech のエンジン）を全部数え、所有で 2 段に分けて並べる。
2. 表示：設定に新しい節「RAM」を足す（目次の「使用量」の次）。目次の 2 行目は数字だけ（`28.3 GB` か `28.3 GB / 32 GB`）。ヘッダーには出さない。
3. PC ごとの値。同期しない。
4. 上限：GB で指定。既定は「なし」。「なし」の間は、今の opencode の起動前の準備の目安（物理メモリの 80%、LM Studio のモデルだけ）をそのまま使う。上限を入れたら、その値で 80% を置き換え、翻訳と音声も数える。
5. 読み込む前：大きさを見積もり、超えるなら hangar のもののうち、使用中でないものを最後に使ったのが古い順に止める（LM Studio はアンロード、翻訳と音声は停止）。足りなければ断る。外すのは足りるときだけで、足りないなら何も外さずに断る。
6. 動作中：30 秒ごとに測り、上限を超えていれば、使用中でない hangar のものを古い順に止める。
7. 断ったとき：起動した場所の失敗として出す（会話の起動のエラー、訳の欄）。上限と合計を添え、［設定を開く］で RAM の節へ。通知は増やさない。
8. 手で止める：一覧の hangar のものの行に操作（LM Studio は「アンロード」、ほかは「停止」）。使用中は押せない。外のものは表示だけ。
9. 手でロードしたモデルが邪魔なときの既存の確認（launchPrep の unload-manual）は残す。自動では触らない。
10. 外す順は、既存の起動前の準備（大きい順）も古い順にそろえる。

## 文言（Gemini と /kouetsu で決めた）

- 節の名前：RAM
- 上限の行：上限 ／ 値：なし、{n} GB
- ボタン：アンロード（LM Studio の行）、停止（ほかの行）
- 失敗：RAM の上限（{limit}）を超えるため、{model} をロードしませんでした。／RAM の上限（{limit}）を超えるため、翻訳のサーバーを起動しませんでした。／操作：設定を開く
- 「メモリ」は用語集で Claude の memory を指すので、RAM の意味で単独では使わない。

## インタフェース

shared（`packages/shared/src/ram.ts` と `api.ts`）：

```
RamItemKind = 'translate' | 'lmstudio' | 'voice' | 'engine'
RamItem = { id: string; kind: RamItemKind; name: string; source: string; bytes: number;
            owned: boolean; busy: boolean; lastUsedAt: number | null }
RamSnapshot = { physicalBytes: number; limitBytes: number | null; items: RamItem[]; at: number }
```

- 設定：`ramLimitGb: number | null`（既定 null）。PC ごと。MCP の get_settings・update_settings からも読み書きできる。
- HTTP：`GET /api/ram` → RamSnapshot。`POST /api/ram/stop { id }` → 止めた後の RamSnapshot。busy または owned でない id は 409。
- 断りの型：`{ code: 'ram-limit', limitBytes, totalBytes, needBytes, model?: string }`。会話の起動（launchPrep）と翻訳の応答で同じ形を返す。

## 測り方

- Mac：`footprint -p <pid>` の phys_footprint（Metal のバッファを含む）。LM Studio は `~/.lmstudio/bin/lms ps --json` の大きさ。推論の子プロセスの footprint ではなく、モデルごとの大きさを使う。
- Windows：プロセスの作業セット。LM Studio は `lms ps --json`。
- Linux：/proc/<pid>/status の VmRSS。
- エンジン（VOICEVOX 50021、AivisSpeech 10101）：待ち受けのポートから pid を引く。見つからなければ行を出さない。
- 測れないものは行に出さない（推測の数字を出さない）。

## 受け入れの試験

- 古い順：使用中でない hangar のものを lastUsedAt の古い順に選び、足りた所で止める。使用中と外のものは選ばない。足りないなら空の選択と断り。
- 上限なし：既存の plan.ts の動き（80%）が変わらない（外す順だけ古い順）。
- 上限あり：plan.ts の上限は「上限 − LM Studio 以外の合計」。
- 翻訳：上限ありで足りないとき、サーバーを起動せず ram-limit を返す。
- 動作中：上限を超えたスナップショットで、使用中でないものを古い順に止める。
- 画面：節の表示、2 段、目次の 2 行目、上限のスイッチとスライダー、帯の上限の線、行の操作、使用中で押せない、超過で数字が赤。
