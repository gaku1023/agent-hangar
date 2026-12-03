import { Hono } from 'hono';
import { MOBILE_IMAGE_MAX_BYTES, MOBILE_IMAGES_PER_LAUNCH, PEER_CHAT_BLOB_MAX_BYTES, MOBILE_IMAGES_PER_PHONE, isSafeKeyId } from '@agent-hangar/shared';
import { authMiddleware, LIVE_PHONE_SQL, requireKind } from './auth.ts';
import type { Env, Vars } from './env.ts';

/**
 * スマホの画像の保存先（互換の版 8）。mobile.ts が `/m/blobs` に載せる。
 *
 * 画像はスマホが封をしたバイト列のまま R2 の `mobile/<スマホの ID>/<依頼の ID>/<番号>` に置く。Worker は中身を読まない。
 * 今の `files` の口（validKey）は変えない。`mobile/` の鍵はその口からは読めも書けもしない。
 * スマホのトークンで触れるのは、自分の ID の下に置くことだけである。
 * PC のトークンで触れるのは、自分宛てで、受け取った（claimed）依頼の画像を読むことだけである。鍵は依頼の行の `from_device` から組む。
 *
 * 消す時期は 3 つ。
 * PC が答えを返したとき（started でも failed でも）に、その依頼の画像を消す（deleteLaunchImages）。
 * 答えが来ないままの画像は、スマホが画像を置くときと依頼を出すときに、そのスマホの下の 24 時間より古いものを消す（sweepImages）。cron は足さない。
 * 解除したスマホの画像は、孤児の掃除（sweep.ts の sweepBodies）が 24 時間より古いものを消す。
 */

/** 依頼の ID の文字数の上限。スマホは UUID（36 字）を振る。 */
export const MAX_LAUNCH_ID_CHARS = 64;
/** 封（AES-GCM の nonce 12 バイトと tag 16 バイト）の分。 */
export const SEAL_OVERHEAD_BYTES = 28;
/** 置く本文の上限。画像 1 枚の上限に封の分を足したもの。 */
export const MAX_BLOB_BYTES = MOBILE_IMAGE_MAX_BYTES + SEAL_OVERHEAD_BYTES;
/** 置いたままの画像を残す時間。 */
export const IMAGE_KEEP_MS = 24 * 60 * 60_000;

const phonePrefix = (phoneId: string) => `mobile/${phoneId}/`;
const launchPrefix = (phoneId: string, launchId: string) => `mobile/${phoneId}/${launchId}/`;

/** 依頼の ID の形。R2 の鍵に入るので、スラッシュと `..` と先頭のドットを通さない（isSafeKeyId）。 */
export const isBlobLaunchId = (id: string): boolean => id.length <= MAX_LAUNCH_ID_CHARS && isSafeKeyId(id);

/** 番号は 0 から MOBILE_IMAGES_PER_LAUNCH 未満の整数（先頭のゼロなし）。 */
const parseIndex = (s: string): number | null => {
  if (!/^(0|[1-9]\d*)$/.test(s)) return null;
  const n = Number(s);
  return n < MOBILE_IMAGES_PER_LAUNCH ? n : null;
};

/** 接頭辞の下の鍵を全部挙げる（uploaded つき）。 */
async function listAll(bucket: R2Bucket, prefix: string): Promise<{ key: string; uploaded: number }[]> {
  const out: { key: string; uploaded: number }[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
    for (const o of page.objects) out.push({ key: o.key, uploaded: o.uploaded.getTime() });
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out;
}

async function removeKeys(bucket: R2Bucket, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
}

/** そのスマホの下で、24 時間より古い画像を消し、残った鍵を返す。 */
export async function sweepImages(bucket: R2Bucket, phoneId: string, now: number): Promise<{ deleted: number; kept: string[] }> {
  const all = await listAll(bucket, phonePrefix(phoneId));
  const old = all.filter((o) => o.uploaded <= now - IMAGE_KEEP_MS).map((o) => o.key);
  await removeKeys(bucket, old);
  const oldSet = new Set(old);
  return { deleted: old.length, kept: all.map((o) => o.key).filter((k) => !oldSet.has(k)) };
}

/** 消した枚数だけを返す（試験と、数えなくてよい呼び手のため）。 */
export async function sweepOldImages(bucket: R2Bucket, phoneId: string, now: number): Promise<number> {
  return (await sweepImages(bucket, phoneId, now)).deleted;
}

/** 1 件の依頼の画像を全部消す。 */
export async function deleteLaunchImages(bucket: R2Bucket, phoneId: string, launchId: string): Promise<void> {
  if (!isBlobLaunchId(launchId)) return;
  await removeKeys(bucket, (await listAll(bucket, launchPrefix(phoneId, launchId))).map((o) => o.key));
}

/**
 * PC から PC への画像（互換の版 11、会話の送信に添える画像。peerAsk.ts）。
 *
 * 画像は送り手の PC が封をしたバイト列のまま R2 の `mobile/<送り手の ID>/<宛先の ID>/<頼みの ID>/<番号>` に置く。Worker は中身を読まない。
 * 頭を `mobile/` にそろえるのは、24 時間の掃除（sweepImages と sweep.ts の sweepPhoneImages）をそのまま効かせるためである。
 * 端末の ID は devices の主キーで、PC とスマホで重ならない。だから PC の ID の下の鍵が、スマホの鍵（`mobile/<スマホの ID>/<依頼の ID>/<番号>`）と混ざることはない。
 * 宛先の PC が読めるのは、自分の ID を宛先にして置かれた画像だけである（鍵に宛先を入れ、読む側の鍵は端末トークンの ID で組む）。
 * D1 には何も書かず、頼みの行も持たない。読む側は送り手の ID を `from` で名乗る。
 * 置いたままの枚数の上限は PEER_IMAGES_PER_PC で、スマホより広く取る（会話の送信は何度も続くため）。
 */
export const PEER_IMAGES_PER_PC = 100;

const peerPrefix = (from: string, to: string, askId: string) => `${phonePrefix(from)}${to}/${askId}/`;

/** 端末の ID の形。R2 の鍵に入るので、スラッシュと `..` と先頭のドットを通さない。 */
const isBlobDeviceId = (id: string | undefined): id is string => id !== undefined && id.length > 0 && id.length <= 128 && isSafeKeyId(id);

export const peerBlobsApp = new Hono<{ Bindings: Env; Variables: Vars }>();

/**
 * 送り手の PC が、封をした画像を宛先 `?to=` に向けて置く。本文は封をしたバイト列そのまま。
 * 封は世代の 4 バイトがつくので、スマホの封（MAX_BLOB_BYTES）より 4 バイト大きい。
 * 長さを名乗らない本文は 411、上限（PEER_CHAT_BLOB_MAX_BYTES）を超える名乗りは本文を読まずに 413 で断る。
 * 置いたままの画像が PEER_IMAGES_PER_PC 枚に達していたら、新しい鍵は 429 で断る（同じ鍵の置き直しは通る）。
 * 数える前に 24 時間より古いものを消す。認証と PC だけの検査は app.ts の一覧が付ける。
 */
peerBlobsApp.put('/:id/:n', async (c) => {
  const id = c.req.param('id');
  const n = parseIndex(c.req.param('n'));
  const to = c.req.query('to');
  const from = c.get('device').id;
  if (!isBlobLaunchId(id) || n === null || !isBlobDeviceId(to) || to === from) return c.json({ error: 'invalid key' }, 400);
  const declaredText = c.req.header('content-length');
  if (declaredText === undefined || !/^\d+$/.test(declaredText)) return c.json({ error: 'length required' }, 411);
  const declared = Number(declaredText);
  if (declared > PEER_CHAT_BLOB_MAX_BYTES) return c.json({ error: 'payload too large', limit: PEER_CHAT_BLOB_MAX_BYTES }, 413);
  const body = c.req.raw.body;
  if (declared === 0 || !body) return c.json({ error: 'empty body' }, 400);
  const key = `${peerPrefix(from, to, id)}${n}`;
  const { kept } = await sweepImages(c.env.BUCKET, from, Date.now());
  if (kept.length >= PEER_IMAGES_PER_PC && !kept.includes(key)) return c.json({ error: 'too many images' }, 429);
  await c.env.BUCKET.put(key, body);
  return c.json({ ok: true }, 201);
});

/**
 * 宛先の PC が画像を読む。送り手は `?from=` で名乗り、鍵の宛先は端末トークンの ID から組む。
 * 自分宛てでない画像、無い画像、掃除で消えた画像は 404 である。
 */
peerBlobsApp.get('/:id/:n', async (c) => {
  const id = c.req.param('id');
  const n = parseIndex(c.req.param('n'));
  const from = c.req.query('from');
  if (!isBlobLaunchId(id) || n === null || !isBlobDeviceId(from)) return c.json({ error: 'invalid key' }, 400);
  const obj = await c.env.BUCKET.get(`${peerPrefix(from, c.get('device').id, id)}${n}`);
  if (!obj) return c.json({ error: 'not found' }, 404);
  return new Response(obj.body, { status: 200, headers: { 'content-type': 'application/octet-stream', 'content-length': String(obj.size) } });
});

export const blobsApp = new Hono<{ Bindings: Env; Variables: Vars }>();

/** 解除されていないスマホの ID か。会話の送信の画像（?from=）を読む、消すときの確かめ。 */
async function isLivePhone(db: D1Database, id: string): Promise<boolean> {
  const now = Date.now();
  return !!(await db.prepare(`select id from devices where id = ? and ${LIVE_PHONE_SQL}`).bind(id, now, now).first());
}

function blobResponse(obj: R2ObjectBody | null): Response {
  if (!obj) return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
  return new Response(obj.body, { status: 200, headers: { 'content-type': 'application/octet-stream', 'content-length': String(obj.size) } });
}

/**
 * スマホが封をした画像を置く。本文は封をしたバイト列そのまま（application/octet-stream）。
 * 長さを名乗らない本文は 411、上限（MAX_BLOB_BYTES）を超える名乗りは本文を読まずに 413 で断る。
 * 置いたままの画像が MOBILE_IMAGES_PER_PHONE 枚に達していたら、新しい鍵は 429 で断る（同じ鍵の置き直しは通る）。
 * 数える前に 24 時間より古いものを消すので、置きっぱなしの分で詰まらない。
 */
blobsApp.put('/:id/:n', authMiddleware(), requireKind('mobile'), async (c) => {
  const id = c.req.param('id');
  const n = parseIndex(c.req.param('n'));
  if (!isBlobLaunchId(id) || n === null) return c.json({ error: 'invalid key' }, 400);
  const declaredText = c.req.header('content-length');
  if (declaredText === undefined || !/^\d+$/.test(declaredText)) return c.json({ error: 'length required' }, 411);
  const declared = Number(declaredText);
  if (declared > MAX_BLOB_BYTES) return c.json({ error: 'payload too large', limit: MAX_BLOB_BYTES }, 413);
  const body = c.req.raw.body;
  if (declared === 0 || !body) return c.json({ error: 'empty body' }, 400);
  const phoneId = c.get('device').id;
  const key = `${launchPrefix(phoneId, id)}${n}`;
  const { kept } = await sweepImages(c.env.BUCKET, phoneId, Date.now());
  if (kept.length >= MOBILE_IMAGES_PER_PHONE && !kept.includes(key)) return c.json({ error: 'too many images' }, 429);
  await c.env.BUCKET.put(key, body);
  return c.json({ ok: true }, 201);
});

/**
 * 宛先の PC が画像を読む。
 * 依頼の行が自分宛て（target_device が自分）で、受け取った（claimed）ときだけ読め、鍵は行の from_device から組む。
 * それ以外（ほかの PC、受け取る前、答えた後、無い依頼）は 404 である。スマホのトークンは 403。
 * `?from=<スマホの ID>` を付けると（互換の版 14、会話の送信の画像）、依頼の行を見ずに、解除されていないそのスマホの下の画像を読む。
 * 中身はスマホ用の鍵で封じてあり、その鍵は全部の PC が持つので、どの PC が読んでも守る境界は変わらない。
 */
blobsApp.get('/:id/:n', authMiddleware(), requireKind('pc'), async (c) => {
  const id = c.req.param('id');
  const n = parseIndex(c.req.param('n'));
  const from = c.req.query('from');
  if (!isBlobLaunchId(id) || n === null || (from !== undefined && !isBlobDeviceId(from))) return c.json({ error: 'invalid key' }, 400);
  if (from !== undefined) {
    if (!(await isLivePhone(c.env.DB, from))) return c.json({ error: 'not found' }, 404);
    return blobResponse(await c.env.BUCKET.get(`${launchPrefix(from, id)}${n}`));
  }
  const row = await c.env.DB.prepare("select from_device from launch_requests where id = ? and target_device = ? and status = 'claimed'").bind(id, c.get('device').id).first<{ from_device: string }>();
  if (!row) return c.json({ error: 'not found' }, 404);
  return blobResponse(await c.env.BUCKET.get(`${launchPrefix(row.from_device, id)}${n}`));
});

/**
 * 会話の送信の画像（互換の版 14）を、受け取った PC が消す（DELETE /m/blobs/<ID>?from=<スマホの ID>）。
 * 消すのはその ID の下の画像だけで、無くても 200 である。from が解除されていないスマホでなければ 404 で、何も消さない。
 * 取り込みに失敗した画像も含め、消しそびれは 24 時間の掃除に任せる。
 */
blobsApp.delete('/:id', authMiddleware(), requireKind('pc'), async (c) => {
  const id = c.req.param('id');
  const from = c.req.query('from');
  if (!isBlobLaunchId(id) || !isBlobDeviceId(from)) return c.json({ error: 'invalid key' }, 400);
  if (!(await isLivePhone(c.env.DB, from))) return c.json({ error: 'not found' }, 404);
  await deleteLaunchImages(c.env.BUCKET, from, id);
  return c.json({ ok: true });
});
