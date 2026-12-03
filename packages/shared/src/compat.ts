/**
 * 互換の版番号（作り替えの全体計画の D10）。
 *
 * hangar の部品のうち、別々に上がりうるのは、端末どうし（同期で Worker を挟む）、端末と Worker、Rust 側と 4177 のサーバである。
 * それぞれが 1 つの整数を名乗り、接続先に下限を持つ（Rust 側と既存のサーバだけは、下限ではなく一致で比べる）。下限より古い接続先とは話さずに、理由を出して止まる。
 * UI とサーバと CLI は同じ束で配るので、この番号を持たない。
 *
 * 上げるのは、同期の形、Worker の API、Rust 側とサーバの合図を、古い接続先と話せない形で変えるときだけである。
 * 項目を足すだけで古い接続先も読める変更では上げない（docs/design.md「互換の版番号」）。
 * 版 2（段 2 の PR 11）：セッションの名前とメモを、sessions の payload ではなく session_notes の行で運ぶ。
 * 版 1 の端末は session_notes を知らずに捨て、名前とメモを sessions の payload に載せるので、混ざると名前とメモが消える。
 *
 * 版 3（段 4 の PR 15）：Worker が、設定の同期の束の行（共有テーブル config_snapshots）を受け取れる。
 * 版 2 までの Worker は、この表の行を含む push を 400 で丸ごと断る。端末は、Worker が名乗る版が CONFIG_BUNDLE_MIN_WORKER_COMPAT に到達するまで束の行を送らない。
 * 版 2 の端末は束の行を送らず、ほかの表は今までどおり運ぶので、混ざっても困らない（Worker の下限 MIN_DEVICE_COMPAT は 2 のまま）。
 *
 * 版 4（段 4 の PR 18）：旧実装の設定の同期（項目ごとに R2 の config/<端末>/<相対パス> へ置く方式）を消した。
 * 版 3 までの端末は旧実装を積んでいて、同じ Worker の旧い保存先を使い続ける。版 4 の Worker は、旧い保存先を掃除し、版 4 未満の端末を 426 で断る（MIN_DEVICE_COMPAT を 4 に上げた）。
 *
 * 版 5（0.4.0）：Worker が PC の一覧（GET /devices）と解除（POST /devices/:id/revoke）を持ち、解除した PC の端末トークンを 401 の revoked で断る。
 * Rust 側は、参加と解除の命令（cloud_join_plan、cloud_join、cloud_revoke、cloud_leave）を持ち、UI がそれを呼ぶ。
 * 版 4 の端末は一覧と解除を呼ばないので、混ざっても困らない（MIN_DEVICE_COMPAT は 4 のまま）。端末は、Worker が名乗る版が DEVICE_ADMIN_MIN_WORKER_COMPAT に到達するまで、一覧と解除を「Worker の更新が要る」と出す。
 * 版を上げたのは Rust 側とサーバの合図のためでもある。版 4 の Rust 側が版 5 のサーバを採ると、画面が Rust 側に無い命令を呼ぶ。
 *
 * 版 6（同期の版 6、2026-10-16）：Worker の変更ログ（changes）と圧縮と 410 をやめ、rows に連番を持たせて差分を引く。
 * pull の応答に、解除していない PC の最終確認（peers）と Worker の時刻（now）を添え、端末は他の PC の生存をこれで見る。
 * 端末は runs.heartbeat_at を共有の行に書かなくなる。版 5 の端末は heartbeat で生存を見るので、混ざると 2 分で「応答がありません」になり、二重に起動しうる。
 * そこでこの版だけは、MIN_DEVICE_COMPAT と MIN_WORKER_COMPAT を同時に 6 へ上げ、一斉に切り替える（docs/design.md「互換の版番号」）。
 * 同じ版 6（0.7.1 で一緒に出す）で、Worker は引き継ぎの頼みと応答の行（共有表 takeovers と takeover_answers）も受け取る。
 * 「この PC で再開」が、ほかの PC で動いている会話を止めて引き継ぐ操作になるための表である。
 * 版 5 までの Worker は、この 2 表の行を含む push を 400 で丸ごと断るが、両方の下限が 6 なので、版 6 の端末がそうした Worker と話すことはない。
 *
 * 版 7（スマホ版 PWA、2026-10-17）：Worker が、スマホ向けの口（/m/）と専用の表（mobile_feeds、launch_requests、mobile_pairings）を持つ。
 * 共有表（rows）には足さないので、版 6 の端末が同期から締め出されることはない（MIN_DEVICE_COMPAT は 6 のまま）。
 * 端末は、Worker が名乗る版が MOBILE_MIN_WORKER_COMPAT に到達するまで、スマホ向けの書き込みも依頼の処理もしない。
 *
 * 版 8（スマホ版 0.8.0-rc.2、2026-10-17）：Worker が、常時接続（Durable Object。PC と WebSocket でつなぎっぱなし）と、問い合わせの口（POST /m/ask）、画像の口（/m/blobs/）を持つ。
 * 共有表にも MIN_DEVICE_COMPAT にも触れないので、版 6 と 7 の端末は今までどおり同期できる（MIN_DEVICE_COMPAT は 6 のまま）。
 * 端末は、Worker が名乗る版が MOBILE_BELL_MIN_WORKER_COMPAT に到達するまで常時接続を張らず、起動は今までどおり 30 秒の pull で動く。
 *
 * 版 9（E2E の作り直し）：Worker の表を作り直し、行とファイルのメタを PC が封じた BLOB で持つ。参加用の秘密をやめ、参加コードと承認で参加する。
 * 古い表は読まず、版 8 以下の PC とは話せないので、MIN_DEVICE_COMPAT を 9 に上げ、版 8 以下の PC を 426 で断る。
 * 常時接続と問い合わせと画像の口（版 8）はそのまま持つ。
 *
 * 版 10（別の PC への起動の頼み）：Worker が、PC どうしの頼みの口（/launches）と専用の表（peer_launches、peer_results）、常時接続の知らせ（{ t: 'peer' }）、pull の peerLaunches を持つ。
 * 共有表にも MIN_DEVICE_COMPAT にも触れないので、版 9 の端末は今までどおり同期できる（MIN_DEVICE_COMPAT は 9 のまま）。
 * 端末は、Worker が名乗る版が PEER_LAUNCH_MIN_WORKER_COMPAT に到達するまで、別の PC への頼みを置かず、「Worker の更新が要る」ことを返す。
 *
 * 版 11（ほかの PC の会話をチャットで見て続ける）：Worker が、PC どうしの会話の問い合わせの口（POST /peer/ask、/peer/blobs/）を持ち、常時接続の知らせに、頼みを封のまま載せた { t: 'chat', id, from, epoch, sealed } の枠と、その答えの { t: 'chat-reply', id, from, sealed } の枠が増える（{ t: 'peer' } の種類は増えない）。
 * 中身は PC どうしの鍵で封じ（packages/shared/src/peerChat.ts）、Worker は読まない。D1 にも永続の行にも書かない（画像だけ、封をしたまま 24 時間で消える保存先に置く）。
 * 共有表にも MIN_DEVICE_COMPAT にも触れないので、版 10 の端末は今までどおり同期できる（MIN_DEVICE_COMPAT は 9 のまま）。
 * 端末は、接続先の PC が版 11 以上を名乗るときだけチャットの画面を出し、それ未満の接続先には読み取り専用のトランスクリプトのままにする。
 *
 * 版 12（外からの webhook を受け箱で保留する、#563）：Worker が、受け箱の口（/inboxes、PC の端末トークンが要る）と、外から無認証で受ける口（POST /hooks/:inboxId）、専用の表（event_inboxes、event_parcels）、常時接続の知らせの種類 event を持つ。
 * 荷物は受け箱の公開鍵で封じて置き、Worker は読まない（e2e/inbox.ts）。
 * 共有表にも MIN_DEVICE_COMPAT にも触れないので、版 11 の端末は今までどおり同期できる（MIN_DEVICE_COMPAT は 9 のまま）。
 * 端末は、Worker が名乗る版が EVENT_INBOX_MIN_WORKER_COMPAT に到達するまで、イベントの種類を出さない。
 *
 * 版 13（スマホから会話を見て続ける、RB-35）：Worker が、スマホから PC の会話への問い合わせの口（POST /m/chat、スマホのトークンが要る）を持ち、常時接続の知らせに { t: 'phone-chat', id, from, epoch, sealed } の枠と、その答えの { t: 'phone-chat-reply', id, from, sealed } の枠が増える。
 * 中身はスマホ用の鍵で封じ、Worker は読まない。D1 にも書かない。
 * 共有表にも MIN_DEVICE_COMPAT にも触れないので、版 12 の端末は今までどおり同期できる（MIN_DEVICE_COMPAT は 9 のまま）。
 * PC は、Worker が名乗る版が PHONE_CHAT_MIN_WORKER_COMPAT に到達するまで、受信箱の素の caps に chat を載せない。スマホは chat の無い PC の会話を今までどおり Remote Control で開く。
 *
 * 版 14（スマホの会話の送信に画像を添える）：Worker の画像の口（/m/blobs）に、PC が依頼の行なしでスマホの画像を読む `GET /m/blobs/:id/:n?from=<スマホの ID>` と、読んだ後に消す `DELETE /m/blobs/:id?from=` が増える。
 * 画像はスマホ用の鍵で封じたままで、Worker は読まない。D1 には書かない。
 * 共有表にも MIN_DEVICE_COMPAT にも触れないので、版 13 の端末は今までどおり同期できる（MIN_DEVICE_COMPAT は 9 のまま）。
 * PC は、Worker が名乗る版が PHONE_CHAT_IMAGES_MIN_WORKER_COMPAT に到達するまで、受信箱の素の caps.chat に images を載せない。スマホは images の無い PC の会話のページに添付の ＋ を出さない。
 *
 * Rust 側は同梱するサーバと同じ版を名乗るコピーを持つ（apps/desktop/src-tauri/src/health.rs の COMPAT_VERSION）。apps/desktop/test/config.test.ts がこの値と突き合わせる。
 * Rust 側は 4177 の既存のサーバと下限ではなく一致で比べるので、この版を上げると、上げた Rust 側は上げる前のサーバを採らず、上げる前の Rust 側は上げた後のサーバを採らない。
 */
export const COMPAT_VERSION = 14;

/**
 * PC の一覧と解除の口（GET /devices、POST /devices/:id/revoke）を持つ Worker の版。
 * 版 4 までの Worker はこの経路を 404 で返す。端末は Worker を入れ替えるよう案内する。
 */
export const DEVICE_ADMIN_MIN_WORKER_COMPAT = 5;

/**
 * 設定の同期の束の行（共有テーブル config_snapshots）を受け取れる Worker の版（段 4 の PR 14 で決めた定数）。
 * 配備済みの Worker は、この表の行を含む push を 400 で丸ごと断るので、他の表の同期まで止まる。
 * 端末は、Worker が名乗る版がこの値に到達するまで、スイッチが入っていても束の行を書かず、状態に「Worker の更新待ち」を出す。
 * PR 15 が、この表を知る Worker の COMPAT_VERSION をこの値に上げた（Worker を配備すると、端末にこの版が見える）。
 * 端末に求める下限（MIN_DEVICE_COMPAT）と MIN_WORKER_COMPAT は、これでは上げない。上げると配備前の Worker を使う端末が全部止まる。
 */
export const CONFIG_BUNDLE_MIN_WORKER_COMPAT = 3;

/**
 * 引き継ぎの頼みと応答の行（共有表 takeovers と takeover_answers）を受け取れる Worker の版。
 * 版 5 までの Worker は、この 2 表の行を含む push を 400 で丸ごと断るので、他の表の同期まで止まる。
 * 端末は、Worker が名乗る版がこの値に到達するまで、この 2 表の行を書かない（CONFIG_BUNDLE_MIN_WORKER_COMPAT と同じ扱い）。
 * 版 6 で MIN_WORKER_COMPAT も 6 に上げたので、話せる Worker ではいつも到達している。それでも、確かめる口と定数は残す。
 */
export const TAKEOVER_MIN_WORKER_COMPAT = 6;

/**
 * スマホ向けの口（/m/）と専用の表を持つ Worker の版。
 * 版 6 までの Worker はこの口を 404 で返す。端末は、Worker が名乗る版がこの値に到達するまで、スマホ向けの書き込みも依頼の処理もせず、
 * 設定の画面で「Worker を更新すると使えます」と案内する。端末に求める下限（MIN_DEVICE_COMPAT）は上げない。
 */
export const MOBILE_MIN_WORKER_COMPAT = 7;

/**
 * 常時接続（Durable Object）と、問い合わせ（/m/ask）、画像（/m/blobs/）の口を持つ Worker の版。
 * 版 7 までの Worker はこの口を 404 で返す。端末は、Worker が名乗る版がこの値に到達するまで常時接続を張らない。
 * 端末に求める下限（MIN_DEVICE_COMPAT）は上げない。
 */
export const MOBILE_BELL_MIN_WORKER_COMPAT = 8;

/**
 * PC どうしの頼みの口（/launches）を持つ Worker の版。
 * 版 9 までの Worker はこの口を 404 で返す。端末は、Worker が名乗る版がこの値に到達するまで別の PC への頼みを置かない。
 * 端末に求める下限（MIN_DEVICE_COMPAT）は上げない。
 */
export const PEER_LAUNCH_MIN_WORKER_COMPAT = 10;

/**
 * PC どうしの会話の問い合わせ（POST /peer/ask）と、その画像の口（/peer/blobs/）を持つ Worker の版。
 * 版 10 までの Worker はこの口を 404 で返す。端末は、Worker が名乗る版がこの値に到達するまで、ほかの PC の会話をチャットの形では開かない。
 * 端末に求める下限（MIN_DEVICE_COMPAT）は上げない。
 */
export const PEER_CHAT_MIN_WORKER_COMPAT = 11;

/**
 * 受け箱の口（/inboxes、POST /hooks/:inboxId）を持つ Worker の版。
 * 版 11 までの Worker はこの口を 404 で返す。
 * 端末は、Worker が名乗る版がこの値に到達するまで、イベントの種類を出さない。
 * 端末に求める下限（MIN_DEVICE_COMPAT）は上げない。
 */
export const EVENT_INBOX_MIN_WORKER_COMPAT = 12;

/**
 * スマホから PC の会話への問い合わせの口（POST /m/chat）を持つ Worker の版。
 * 版 12 までの Worker はこの口を 404 で返す。
 * PC は、Worker が名乗る版がこの値に到達するまで、スマホに会話のページを出させない（受信箱の素の caps.chat を載せない）。
 * 端末に求める下限（MIN_DEVICE_COMPAT）は上げない。
 */
export const PHONE_CHAT_MIN_WORKER_COMPAT = 13;

/**
 * スマホの会話の送信の画像を PC が読める口（GET /m/blobs/:id/:n?from=、DELETE /m/blobs/:id?from=）を持つ Worker の版。
 * PC は、Worker がこの版を名乗るまで、受信箱の素の caps.chat に images を載せない。
 */
export const PHONE_CHAT_IMAGES_MIN_WORKER_COMPAT = 14;

/**
 * ほかの PC の会話をチャットの形で見て続ける機能（ピア チャット）を持つ、最初の hangar の版。
 * 見る側の PC は、接続先の hangar_version がこの版以上のときだけ、この機能の問い合わせを頼む。
 * 版の比べ方は、前置き（rc など）を見ず、major、minor、patch の順に比べる（server の peer/version.ts）。
 * この機能を載せる最初のリリースの番号が違ったら、この値を直す。
 */
export const PEER_CHAT_MIN_HANGAR_VERSION = '0.20.0-rc.1';

/** 版を運ぶ見出し（X-Hangar-Compat）。端末は要求に、Worker は応答に、自分の版を載せる。 */
export const COMPAT_HEADER = 'x-hangar-compat';

/** 要求に足す見出し。サーバの同期の client、CLI、Worker の試験のツールが同じものを使う。 */
export function compatHeaders(): Record<string, string> {
  return { [COMPAT_HEADER]: String(COMPAT_VERSION) };
}

/**
 * 接続先が名乗った版を読む。
 * 見出しが無いのは、版番号を入れる前の古い接続先である。版 0 として読む。
 * 整数として読めない値（空、負、小数、指数、16 進、桁あふれ）も版 0 にする。接続先の言い分を大きく読む向きには倒さない。
 */
export function parseCompat(v: string | null | undefined): number {
  const t = (v ?? '').trim();
  if (!/^\d+$/.test(t)) return 0;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : 0;
}

/** Worker が、下限より古い端末に 426 で返す本文。minCompat は Worker が求める下限、compat は Worker の版である。 */
export type CompatRefusalBody = { error: 'upgrade required'; minCompat: number; compat: number };

export function compatRefusalBody(minCompat: number): CompatRefusalBody {
  return { error: 'upgrade required', minCompat, compat: COMPAT_VERSION };
}

/** 426 の本文から、接続先が求める下限を読む。形が違えば null を返す（例外を投げない）。 */
export function readCompatRefusal(text: string): number | null {
  try {
    const v = JSON.parse(text) as Partial<CompatRefusalBody> | null;
    if (!v || v.error !== 'upgrade required') return null;
    const n = v.minCompat;
    return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}
