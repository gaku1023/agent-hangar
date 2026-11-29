import { Hono } from 'hono';
import { COMPAT_VERSION } from '@agent-hangar/shared';
import { authMiddleware, requireKind } from './auth.ts';
import { changesApp, rowsApp } from './changes.ts';
import { compatMiddleware } from './compat.ts';
import { devicesApp } from './devices.ts';
import type { AppType, Env, Vars } from './env.ts';
import { blobsApp, filesApp } from './files.ts';
import { hooksApp, inboxApp } from './inbox.ts';
import { bootstrapHandler, joinApp, joinCodesApp } from './join.ts';
import { keysApp } from './keys.ts';
import { d1LimitOfError, limitBody } from './limits.ts';
import { mobileApp } from './mobile.ts';
import { peerAskApp } from './peerAsk.ts';
import { peerApp } from './peerLaunch.ts';
import { phoneChatApp } from './phoneChat.ts';
import { noticesApp, pushApp } from './push.ts';
import { ensureSchema } from './schema.ts';
import { collectUsage } from './usage.ts';
import { VERSION } from './util.ts';

/**
 * 記録に残す経路から、資格になる ID を伏せる。
 * 受け箱の URL（/hooks/<受け箱の ID>）は、知っているだけで荷物を置ける資格なので、記録に残さない。
 * 管理の口（/inboxes/<受け箱の ID>）も同じ ID を運ぶ。
 * /inboxes/pending と /inboxes/ack は ID ではないのでそのまま残す。
 */
export function redactedPath(pathname: string): string {
  return pathname.replace(/^\/hooks\/[^/]+/, '/hooks/:id').replace(/^\/inboxes\/(?!pending$|ack$)[^/]+/, '/inboxes/:id');
}

/** 記録に残す文言の上限である。長い SQL や本文の断片を垂れ流さない。 */
const MAX_LOG_LEN = 200;

/**
 * クラウド Worker を組み立てる。端末ごとのトークンで認証し、変更ログとファイルを保管する。中身の暗号化は端末側で行う。
 *
 * 端末に求める互換の版の下限を引数で受けるのは、試験が下限を上げた Worker を起動するためである（test/harness.ts）。
 * 配備される Worker は、入口（index.ts）の既定の輸出だけを使う（下限は MIN_DEVICE_COMPAT）。
 */
export function createApp(o: { minDeviceCompat: number }): AppType {
  const app = new Hono<{ Bindings: Env; Variables: Vars }>();

  // 版の関所は最初に通す。断る要求で、スキーマの用意（D1 への問い合わせ）も認証も走らせない。
  app.use('*', compatMiddleware(o.minDeviceCompat));
  app.use('*', async (c, next) => {
    await ensureSchema(c.env);
    await next();
  });
  // cloudId は表を作ったときに 1 度だけ置いた印で、PC はこれで作り直しを見分ける。isolate ごとに用意の結果を覚えているので、D1 を読み直さない。
  app.get('/health', async (c) => c.json({ ok: true, version: VERSION, compat: COMPAT_VERSION, cloudId: await ensureSchema(c.env) }));

  // ここから下は PC の端末トークンが要る。経路を足すときは必ずこの一覧にも足す。
  // スマホのトークン（kind = 'mobile'）は 403 で断る。スマホが通れるのは /m/ のスマホ用の口だけである（互換の版 7）。
  for (const path of ['/changes', '/changes/*', '/rows', '/rows/*', '/files', '/files/*', '/blobs', '/usage', '/devices', '/devices/*', '/join-codes', '/join-codes/*', '/roster', '/keyboxes', '/phone-keyboxes', '/notices', '/launches', '/launches/*', '/peer', '/peer/*', '/inboxes', '/inboxes/*']) {
    app.use(path, authMiddleware(), requireKind('pc'));
  }

  app.route('/changes', changesApp);
  app.route('/rows', rowsApp);
  app.route('/files', filesApp);
  // PC が決めた本文の削除（互換の版 9）。ゴミ箱の 30 日の判定は PC が行う。
  app.route('/blobs', blobsApp);
  app.route('/devices', devicesApp);
  // PC の参加（互換の版 9）。発行と承認（/join-codes）は PC の端末トークンが要る。
  // 新しい PC の口（/join）と、最初の PC の /bootstrap はトークンなしで、照合は join.ts の中で行う。
  app.route('/join-codes', joinCodesApp);
  app.route('/join', joinApp);
  app.post('/bootstrap', bootstrapHandler);
  // 封じた名簿と keybox と、スマホ用の鍵の keybox（互換の版 9）。PC の端末トークンが要る。
  app.route('/', keysApp);
  // スマホの参加と受信箱。認証と種類の検査は経路ごとに mobile.ts の中で付ける（参加の口だけはトークンなし）。
  // スマホから PC の会話への問い合わせ（互換の版 13）。スマホのトークンを phoneChat.ts の中で求める。D1 には書かない。
  app.route('/m/chat', phoneChatApp);
  app.route('/m', mobileApp);
  // スマホのプッシュ通知（0.9.1）。購読の口（/m/push）はスマホのトークンを push.ts の中で求め、PC が送る口（/notices）は上の一覧で PC のトークンを求める。
  app.route('/m/push', pushApp);
  app.route('/notices', noticesApp);
  // PC から PC への起動の頼み（互換の版 10）。PC の端末トークンが要る（上の一覧）。
  app.route('/launches', peerApp);
  // PC から PC への会話の問い合わせと画像（互換の版 11）。PC の端末トークンが要る（上の一覧）。D1 には書かない。
  app.route('/peer', peerAskApp);
  // 受け箱（互換の版 12）。
  // 管理の口（/inboxes）は PC の端末トークンが要る（上の一覧）。
  app.route('/inboxes', inboxApp);
  // 外のサービスが webhook を置く口。
  // 端末トークンも互換の版の見出しも求めない（compat.ts が通す）。
  // 受け箱の ID が資格である。
  app.route('/hooks', hooksApp);

  // 使用量と費用。トークンの secret が無ければ外へ出ずに configured: false を返す。D1 には書かない。
  app.get('/usage', async (c) => {
    const token = c.env.USAGE_API_TOKEN?.trim();
    const accountId = c.env.CF_ACCOUNT_ID?.trim();
    if (!token || !accountId) return c.json({ configured: false });
    return c.json(await collectUsage({ token, accountId, fetch: (input, init) => fetch(input, init), now: Date.now() }));
  });

  app.notFound((c) => c.json({ error: 'not found' }, 404));

  /**
   * 想定していない例外である。
   * 外へ返すのは一般化した 1 語だけにする。
   * D1 と R2 の文言には表と列と束縛の様子が出るので、そのまま返すと内側の作りを教えてしまう。
   * 詳しい内容は記録にだけ残す。記録に載るのは方式と経路と例外の名前と 1 行目で、
   * 端末トークンも本文も問い合わせ文字列も載せない。
   * D1 の 1 日の上限に当たった失敗だけは、待てば通るので 429 で返す（limits.ts）。
   */
  app.onError((e, c) => {
    const limit = d1LimitOfError(e);
    if (limit) {
      console.error('worker limit', c.req.method, redactedPath(new URL(c.req.url).pathname), limit);
      return c.json(limitBody(limit, Date.now()), 429);
    }
    const name = e instanceof Error ? e.name : typeof e;
    const line = (e instanceof Error ? e.message : '').split('\n')[0]!.trim().slice(0, MAX_LOG_LEN);
    console.error('worker error', c.req.method, redactedPath(new URL(c.req.url).pathname), name, line);
    return c.json({ error: 'internal error' }, 500);
  });

  return app;
}
