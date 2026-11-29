import { EVENT_INBOX_KEEP_MS } from '@agent-hangar/shared';
import type { Env } from './env.ts';
import { IMAGE_KEEP_MS } from './mobileBlobs.ts';

/**
 * R2 と D1 の食い違いを後から検出する掃除である。
 *
 * `PUT /files/<key>` は R2 に本体を置いてから D1 の索引を書く（順は入れ替えられない。
 * 先に索引を書くと、倒れたときに「索引にあるのにダウンロードできない」になり、ダウンロードする側が永久に 404 を踏む）。
 * 途中で倒れると、索引に無い本体が R2 に残る。倒れた回数だけ R2 の使用量が増える。
 *
 * 掃除そのものが無料枠を食っては本末転倒なので、次の 3 つで抑えている。
 *
 * - 走るのは 6 時間に 1 回だけである（`meta.last_sweep_at` を見て、先に取った 1 本だけが走る）。
 * - 1 回に見るのは R2 の 50 件と索引の 50 行までで、続きは `meta` に控えた続きから読む。
 * - 置いてから 1 時間たっていないものには触らない。書いている最中の 1 本を消さないためである。
 *
 * 猶予と参照の判定は「読んだ時点のスナップショット」なので、読んでから消すまでの間に同じ鍵の `PUT` が着地すると、
 * 生きているものを消しうる（レビューの要修正 2 と 3）。
 * 索引の方は `delete` に猶予の条件を持たせて、消す文そのものが新しい行を外す形にした（空白期間は無い）。
 * R2 の方は条件付きの削除が無いので、消す直前に索引と `head` を取り直して空白期間を 1 往復ぶんまで縮めてある。
 *
 * 1 回の掃除が D1 に書くのは、当番の印と続きの控え 3 行の計 4 行に、消した索引の行を足したものである。
 * 消す索引の行は途中で倒れた分だけで、1 回に 50 行までである。
 * 1 日 4 回でも、ふつうは 16 行ほど、多くても 216 行である（無料枠は 1 日 10 万行）。
 * R2 の側は 1 回につき一覧が 2 回（class A）と存在の確認が 100 回（class B）までで、
 * 1 か月に直しても class A が 4 千分の 1 ほどにしかならない。
 *
 * 見るのは `b/` の下の鍵（互換の版 9 の鍵名、shared の e2e/names.ts）と、`mobile/` の下のスマホの画像だけである。
 * 利用者が削除したセッションのコピーは、Worker では消さない（行の中身を読めないため）。
 * 30 日の判定は PC がローカルで行い、`DELETE /blobs`（files.ts）で消す。
 */

/** 最後に掃除を始めた時刻。これを条件付きで書き換えられた 1 本だけが掃除に進む。 */
export const META_SWEEP_AT = 'last_sweep_at';
/** R2 の一覧の続き。1 周したら空に戻す。 */
export const META_SWEEP_CURSOR = 'sweep_cursor';
/** 索引（`files`）の続き。末尾まで読んだら 0 に戻す。 */
export const META_SWEEP_SEQ = 'sweep_seq';

/** 掃除の間隔。1 日 4 回である。 */
export const SWEEP_EVERY_MS = 6 * 3_600_000;
/** 置いてからこれだけ経ったものだけを見る。書き込みの途中のものを消さないための猶予である。 */
export const SWEEP_GRACE_MS = 3_600_000;
/** 1 回に一覧する R2 の鍵の数。D1 の束縛の上限（1 文 100 個）に収まる数にしてある。 */
export const SWEEP_LIST_LIMIT = 50;
/** 1 回に確かめる索引の行数。 */
export const SWEEP_INDEX_LIMIT = 50;

/** スマホの画像の一覧の続き。`b/` の続きとは別に控える。 */
export const META_SWEEP_IMAGE_CURSOR = 'sweep_image_cursor';

/** 掃除が見る R2 の鍵の頭。これと IMAGE_PREFIX の外の鍵（版 8 までの鍵名など）には触らない。 */
export const SWEEP_PREFIX = 'b/';
/** スマホの画像の鍵の頭（mobileBlobs.ts）。 */
export const IMAGE_PREFIX = 'mobile/';

export type SweepResult = {
  /** 索引に無いので消した R2 の鍵。 */
  bodies: string[];
  /** 本体が無いので消した索引の鍵。 */
  entries: string[];
};

const readMeta = async (db: D1Database, key: string): Promise<string | null> => {
  const r = await db.prepare('select value from meta where key = ?').bind(key).first<{ value: string }>();
  return r ? r.value : null;
};

const putMeta = (db: D1Database, key: string, value: string): D1PreparedStatement =>
  db.prepare('insert into meta (key, value) values (?, ?) on conflict(key) do update set value = excluded.value').bind(key, value);

/**
 * この isolate が最後に当番を取りにいった時刻。
 * `GET /files` は端末が何度も叩く経路なので、毎回 D1 へ取りにいくと往復だけが増える。
 * 覚えておけば、ふつうの要求は D1 に触らずに帰れる。isolate が死んでも困らない（次が取りにいくだけである）。
 */
let triedAt = 0;

/** テスト専用。isolate をまたいだ覚えを落とす。 */
export function resetSweepThrottle(): void {
  triedAt = 0;
}

/**
 * 掃除の当番を 1 本だけ取る。
 *
 * 条件付きの 1 文で取るので、同時に来た要求どうしでも走るのは 1 本だけである
 * （`where` が通らなかった側は `changes` が 0 になる）。
 * 取れなければ null を返し、何もしない。
 */
export async function sweepIfDue(env: Env, now: number): Promise<SweepResult | null> {
  if (now - triedAt < SWEEP_EVERY_MS) return null;
  triedAt = now;
  const db = env.DB;
  const claim = await db.batch([
    db
      .prepare('insert into meta (key, value) values (?, ?) on conflict(key) do update set value = excluded.value where cast(meta.value as integer) <= ?')
      .bind(META_SWEEP_AT, String(now), now - SWEEP_EVERY_MS),
  ]);
  if (Number(claim[0]?.meta?.changes ?? 0) !== 1) return null;
  return sweepOnce(env, now);
}

/**
 * 1 回ぶん掃除する。当番の取り合いは見ないので、呼ぶのは `sweepIfDue` かテストからだけにすること。
 * 例外は呼び手へ投げる。掃除は落ちても次の回で続きから検出できるので、握り潰す必要は無い。
 */
export async function sweepOnce(env: Env, now: number): Promise<SweepResult> {
  const db = env.DB;
  const bodies = await sweepBodies(env, now);
  const images = await sweepPhoneImages(env, now);
  const entries = await sweepEntries(env, now);
  await sweepEventParcels(env, now);
  await db.batch([putMeta(db, META_SWEEP_CURSOR, bodies.cursor), putMeta(db, META_SWEEP_IMAGE_CURSOR, images.cursor), putMeta(db, META_SWEEP_SEQ, String(entries.seq))]);
  return { bodies: [...bodies.deleted, ...images.deleted], entries: entries.deleted };
}

/** R2 の `b/` の下を一覧し、索引に無い本体を消す。 */
async function sweepBodies(env: Env, now: number): Promise<{ deleted: string[]; cursor: string }> {
  const cutoff = now - SWEEP_GRACE_MS;
  const cursor = (await readMeta(env.DB, META_SWEEP_CURSOR)) ?? '';
  const listed = await env.BUCKET.list({ prefix: SWEEP_PREFIX, limit: SWEEP_LIST_LIMIT, cursor: cursor === '' ? undefined : cursor });
  // 続きは、まだ先があるときだけ控える。末尾まで来たら空に戻して次の回は先頭から読み直す。
  const next = listed.truncated ? listed.cursor : '';
  const old = listed.objects.filter((o) => o.uploaded.getTime() < cutoff).map((o) => o.key);
  if (old.length === 0) return { deleted: [], cursor: next };
  const doomed = await unreferenced(env, old);
  if (doomed.length === 0) return { deleted: [], cursor: next };
  // 消す直前にもう一度確かめる。
  // 一覧と索引の引き当てはどちらも読んだ時点のスナップショットなので、その間に着地した `PUT` を見ていない。
  // R2 に条件付きの削除は無いので空白期間を 0 にはできないが、ここで取り直せば 1 往復ぶんまで縮む。
  // `PUT` は R2 を先に、索引を後に書くので、索引まで終わっていれば引き当てが検出し、
  // 索引の手前で止まっていれば `uploaded` の新しさが検出する。
  const still = await unreferenced(env, doomed);
  const heads = await Promise.all(still.map((k) => env.BUCKET.head(k)));
  const safe = still.filter((_, i) => {
    const h = heads[i];
    return !!h && h.uploaded.getTime() < cutoff;
  });
  if (safe.length) await env.BUCKET.delete(safe);
  return { deleted: safe, cursor: next };
}

/**
 * R2 の `mobile/` の下を一覧し、残す時間を過ぎたスマホの画像を消す。
 *
 * スマホの画像は `files` の索引に載らないので、索引では判定しない（mobileBlobs.ts）。
 * 置いてから IMAGE_KEEP_MS（24 時間）より古いものだけを消す。
 * ふだんは PC の答えと、スマホが置くときの掃除で消える。
 * 解除したスマホの画像は、その掃除が二度と走らないので、ここでしか消えない。
 * 一覧の続きは `b/` とは別に控える。
 */
async function sweepPhoneImages(env: Env, now: number): Promise<{ deleted: string[]; cursor: string }> {
  const cutoff = now - IMAGE_KEEP_MS;
  const cursor = (await readMeta(env.DB, META_SWEEP_IMAGE_CURSOR)) ?? '';
  const listed = await env.BUCKET.list({ prefix: IMAGE_PREFIX, limit: SWEEP_LIST_LIMIT, cursor: cursor === '' ? undefined : cursor });
  const next = listed.truncated ? listed.cursor : '';
  const old = listed.objects.filter((o) => o.uploaded.getTime() < cutoff).map((o) => o.key);
  if (old.length === 0) return { deleted: [], cursor: next };
  // 同じ鍵に置き直されたかを、消す直前の `uploaded` の新しさで見る。
  const heads = await Promise.all(old.map((k) => env.BUCKET.head(k)));
  const safe = old.filter((_, i) => {
    const h = heads[i];
    return !!h && h.uploaded.getTime() < cutoff;
  });
  if (safe.length) await env.BUCKET.delete(safe);
  return { deleted: safe, cursor: next };
}

/**
 * 引き取られないまま EVENT_INBOX_KEEP_MS（7 日）を過ぎた受け箱の荷物を消す（互換の版 12）。
 * 受け箱そのものは消さない（消すのは PC の DELETE /inboxes/:id だけである）。
 * 索引 event_parcels_at で引くので、表を走査しない。
 */
export async function sweepEventParcels(env: Env, now: number): Promise<void> {
  await env.DB.prepare('delete from event_parcels where received_at < ?').bind(now - EVENT_INBOX_KEEP_MS).run();
}

/** 索引に無い鍵だけを残す。 */
async function unreferenced(env: Env, keys: string[]): Promise<string[]> {
  if (keys.length === 0) return [];
  const known = await env.DB.prepare(`select key from files where key in (${keys.map(() => '?').join(',')})`)
    .bind(...keys)
    .all<{ key: string }>();
  const indexed = new Set(known.results.map((r) => r.key));
  return keys.filter((k) => !indexed.has(k));
}

/** 索引を順に読み、本体の無い行を消す。 */
async function sweepEntries(env: Env, now: number): Promise<{ deleted: string[]; seq: number }> {
  const db = env.DB;
  const cutoff = now - SWEEP_GRACE_MS;
  const at = Number((await readMeta(db, META_SWEEP_SEQ)) ?? 0);
  const from = Number.isSafeInteger(at) && at > 0 ? at : 0;
  const rows = await db
    .prepare('select seq, key, uploaded_at from files where seq > ? order by seq limit ?')
    .bind(from, SWEEP_INDEX_LIMIT)
    .all<{ seq: number; key: string; uploaded_at: number }>();
  // 末尾まで読んだら先頭へ戻す。読み切っていなければ、次の回はこの続きから読む。
  const next = rows.results.length < SWEEP_INDEX_LIMIT ? 0 : rows.results[rows.results.length - 1]!.seq;
  const old = rows.results.filter((r) => r.uploaded_at < cutoff);
  if (old.length === 0) return { deleted: [], seq: next };
  const found = await Promise.all(old.map((r) => env.BUCKET.head(r.key)));
  const doomed = old.filter((_, i) => found[i] === null).map((r) => r.key);
  if (doomed.length === 0) return { deleted: [], seq: next };
  // 消す文そのものに猶予を持たせる。
  // 読んでから消すまでの間に同じ鍵の `PUT` が着地しても、その行の `uploaded_at` は猶予の中なので当たらない。
  // 鍵だけで消すと、置き直したばかりの生きている行を消して、上げた端末だけが 201 を握ったまま取り残される。
  await db.batch([db.prepare(`delete from files where key in (${doomed.map(() => '?').join(',')}) and uploaded_at < ?`).bind(...doomed, cutoff)]);
  // 実際に消えた鍵を引き直して返す。
  // 消した数だけを見て先頭から切り出すと、**数は合うのに鍵が合わない**（残ったのが先頭かもしれない）。
  // 残った鍵は次の回でまた見るので、ここで取りこぼす心配は無い。
  return { deleted: await unreferenced(env, doomed), seq: next };
}
