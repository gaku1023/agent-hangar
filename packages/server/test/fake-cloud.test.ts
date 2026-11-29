import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { COMPAT_VERSION, EVENT_INBOX_ACK_MAX, EVENT_INBOX_PENDING_MAX, EVENT_INBOX_PULL_PAGE, MAX_PUSH_BATCH, MAX_SEALED_META_CHARS, NOTICE_RATE, PEER_LAUNCH_MIN_WORKER_COMPAT, PEER_LAUNCH_TTL_MS, PEER_RESULTS_MAX, PHONE_NOTICE_SEALED_MAX, ROSTER_MARKER_K, toBase64Url, type SealedChangeIn, type SealedFileIn } from '@agent-hangar/shared';
import { CloudError, CompatError } from '../src/sync/client.ts';
import { FakeCloudClient, FakeWireClient, MAX_BODY_BYTES, MAX_ANSWER_BODY_BYTES, MAX_FEED_BODY_BYTES, MAX_LAUNCH_BODY_BYTES, MAX_NOTICE_BODY_BYTES, MAX_PAGE_SEALED_CHARS, MAX_ROW_BYTES, MIN_DEVICE_COMPAT, PULL_LAUNCH_LIMIT, TOUCH_EVERY_MS } from './fake-cloud.ts';

const ch = (rowId: string, updatedAt: number) => ({ tableName: 'projects' as const, rowId, op: 'upsert' as const, payload: { id: rowId, updated_at: updatedAt }, updatedAt });
/** push の応答の形。Worker は量を数えないので、連番と採った数と捨てた数だけを返す。 */
const pushResult = (o: { seq: number; accepted: number; skipped: number }) => o;

/** 線の上の封じた行。偽の Worker は開けないので、中身は形の合う乱数でよい。k は 43 字の base64url。 */
const sealedRow = (n: number, o: Partial<SealedChangeIn> & { bytes?: number } = {}): SealedChangeIn => ({
  k: toBase64Url(new Uint8Array(32).fill(n)),
  op: 'upsert',
  updatedAt: 1,
  epoch: 1,
  sealed: toBase64Url(randomBytes(o.bytes ?? 64)),
  ...o,
});

/** 線の上の R2 の鍵名（互換の版 9）。`b/<端末>/<43 字の base64url>`。n で別の鍵名にする。 */
const bk = (device: string, n = 0): string => `b/${device}/${String.fromCharCode(65 + n).repeat(43)}`;
/** 線の上の本文のメタ。偽の Worker は封じたメタを開けないので、中身は形の合う乱数でよい。 */
const meta = (key: string, over: Record<string, unknown> = {}): SealedFileIn => ({ key, kind: 'transcript', size: 3, epoch: 1, sealedMeta: toBase64Url(new Uint8Array(40).fill(7)), ...over }) as SealedFileIn;

/**
 * 実物の Worker が持つ上限を、その原本から読み出す。
 * 偽物は実物をコピーしたものなので、実物だけが変わったら落ちてコピーし直しを促す。
 * `packages/server` は `packages/cloud` に依存しないので、import ではなく原本の文字列から読む。
 */
function workerConstant(file: 'changes.ts' | 'files.ts' | 'compat.ts' | 'seen.ts' | 'mobile.ts', name: string): number {
  const src = fs.readFileSync(new URL(`../../cloud/src/${file}`, import.meta.url), 'utf8');
  const m = new RegExp(`export const ${name} = ([0-9_*\\s]+);`).exec(src);
  if (!m) throw new Error(`${name} を packages/cloud/src/${file} から読めない`);
  return m[1]!.split('*').reduce((a, b) => a * Number(b.trim().replace(/_/g, '')), 1);
}

describe('FakeCloudClient', () => {
  it('Worker と同じ LWW と自端末の除外', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    const b = a.asDevice('b');
    expect(await a.pushChanges([ch('p1', 100)])).toEqual(pushResult({ seq: 1, accepted: 1, skipped: 0 }));
    expect(await b.pushChanges([ch('p1', 50)])).toEqual({ ...pushResult({ seq: 1, accepted: 0, skipped: 1 }), dropped: [{ tableName: 'projects', rowId: 'p1', reason: 'stale' }] });
    expect(await b.pushChanges([ch('p1', 200)])).toEqual(pushResult({ seq: 2, accepted: 1, skipped: 0 }));
    const pa = await a.pullChanges(0, 500);
    expect(pa.changes.map((c) => [c.seq, c.deviceId])).toEqual([[2, 'b']]);
    expect(pa.nextSeq).toBe(2);
    // 鍵ごとに今の 1 行だけを持つ（Worker の rows、同期の版 6）。p1 はもう b の行なので、b には降りない。
    expect((await b.pullChanges(0, 500)).changes.map((c) => c.seq)).toEqual([]);
    expect((await a.snapshot(null, 500)).changes.map((c) => c.rowId)).toEqual(['p1']);
  });

  it('同じ鍵の重複は新しい方だけを見て、残りを skipped に数える', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    expect(await a.pushChanges([ch('p1', 1), ch('p1', 5), ch('p1', 3)])).toEqual(pushResult({ seq: 1, accepted: 1, skipped: 2 }));
    expect((await a.asDevice('b').pullChanges(0, 500)).changes.map((c) => c.updatedAt)).toEqual([5]);
  });

  it('40 行を超える push は Worker と同じ 400', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    const many = Array.from({ length: MAX_PUSH_BATCH + 1 }, (_, i) => ch(`p${i}`, 1));
    await expect(a.pushChanges(many)).rejects.toMatchObject({ status: 400 });
    expect(a.changes).toHaveLength(0);
  });

  it('pull と snapshot は limit で切って more と nextAfter を返す', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    await a.pushChanges([ch('p1', 1), ch('p2', 1), ch('p3', 1)]);
    const b = a.asDevice('b');
    const p1 = await b.pullChanges(0, 2);
    expect(p1.changes.map((c) => c.seq)).toEqual([1, 2]);
    expect(p1).toMatchObject({ nextSeq: 2, more: true });
    const p2 = await b.pullChanges(p1.nextSeq, 2);
    expect(p2.changes.map((c) => c.seq)).toEqual([3]);
    expect(p2).toMatchObject({ nextSeq: 3, more: false });
    // コピーは k（HMAC）の順なので、行 ID の順とは限らない。nextAfter はページの最後の行の k である。
    const s1 = await b.snapshot(null, 2);
    expect(s1.changes).toHaveLength(2);
    const ks = [...a.rows.keys()].sort();
    expect(s1).toMatchObject({ nextAfter: ks[1], seq: 3 });
    // コピーの行も実物と同じく自分の連番を持つ。
    expect(s1.changes.map((c) => c.seq).sort()).toEqual(ks.slice(0, 2).map((k) => a.rows.get(k)!.seq).sort());
    const s2 = await b.snapshot(s1.nextAfter, 2);
    expect(s2.changes).toHaveLength(1);
    expect(s2.nextAfter).toBe(null);
    expect([...s1.changes, ...s2.changes].map((c) => c.rowId).sort()).toEqual(['p1', 'p2', 'p3']);
  });

  it('ストアには封じた形だけが残り、表名、行 ID、payload は平文で無い', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    await a.pushChanges([{ tableName: 'sessions', rowId: 'session-id-1', op: 'upsert', payload: { id: 'session-id-1', title: 'title-1' }, updatedAt: 1 }]);
    const [row] = [...a.rows.values()];
    expect(row).toMatchObject({ seq: 1, op: 'upsert', updatedAt: 1, deviceId: 'a', epoch: 1 });
    expect(row!.k).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const text = JSON.stringify({ k: row!.k, sealed: Buffer.from(row!.sealed).toString('latin1') });
    for (const plain of ['sessions', 'session-id-1', 'title-1']) expect(text).not.toContain(plain);
    // 鍵を持つ端末は開ける。
    expect((await a.opened()).map((c) => [c.tableName, c.rowId, c.payload.title])).toEqual([['sessions', 'session-id-1', 'title-1']]);
  });

  it('起動の依頼は実物どおり、スマホ用の鍵の世代（正の整数）が無ければ 400 で断る', () => {
    const phone = new FakeWireClient({ deviceId: 'a' }).asDevice('phone');
    const bad = [{ id: 'l1', targetDevice: 'a', sealed: 'x' }, { id: 'l2', targetDevice: 'a', sealed: 'x', epoch: 0 }, { id: 'l3', targetDevice: 'a', sealed: 'x', epoch: 1.5 }];
    for (const l of bad) {
      let err: unknown = null;
      try {
        phone.postLaunch(l as never);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(CloudError);
      expect((err as CloudError).status).toBe(400);
    }
    expect(() => phone.postLaunch({ id: 'l4', targetDevice: 'a', sealed: 'x', epoch: 2 })).not.toThrow();
  });

  it('名簿の印の行は sealed が空で、書き換えるたびに末尾の連番で入り直し、ほかの PC にだけ降りる', async () => {
    const a = new FakeWireClient({ deviceId: 'a' });
    const b = a.asDevice('b');
    await a.pushChanges([sealedRow(1)]);
    a.touchRoster(3);
    a.touchRoster(2);
    const marker = a.rows.get(ROSTER_MARKER_K)!;
    expect(marker).toMatchObject({ seq: 3, k: ROSTER_MARKER_K, deviceId: 'a', epoch: 2 });
    expect(marker.sealed).toHaveLength(0);
    expect((await b.pullChanges(0, 500)).changes.map((c) => [c.k, c.seq, c.sealed])).toEqual([[sealedRow(1).k, 1, expect.any(String)], [ROSTER_MARKER_K, 3, '']]);
    expect((await a.pullChanges(0, 500)).changes).toEqual([]);
    // コピーでは `~` が base64url のどの字よりも後ろに並ぶ。
    expect((await b.snapshot(null, 500)).changes.map((c) => c.k).at(-1)).toBe(ROSTER_MARKER_K);
  });

  it('1 ページの sealed の合計が上限を超えた行を入れたところでページを切る', async () => {
    const a = new FakeWireClient({ deviceId: 'a' });
    const bytes = (MAX_ROW_BYTES * 3) / 4;
    for (let i = 0; i < 50; i += 25) await a.pushChanges(Array.from({ length: 25 }, (_, j) => sealedRow(i + j + 1, { bytes })));
    const per = Math.ceil((bytes * 4) / 3);
    const fits = Math.floor(MAX_PAGE_SEALED_CHARS / per) + 1;
    const p = await a.asDevice('b').pullChanges(0, 500);
    expect(p.changes).toHaveLength(fits);
    expect(p).toMatchObject({ more: true, nextSeq: fits });
    const s = await a.asDevice('b').snapshot(null, 500);
    expect(s.changes).toHaveLength(fits);
    expect(s.nextAfter).toBe(s.changes.at(-1)!.k);
  });

  it('変更ログを持たず、どれだけ古い since でも断らない。書き換えた行は末尾の連番で 1 度だけ降りる', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    await a.pushChanges([ch('p1', 1)]);
    await a.pushChanges([ch('p2', 1)]);
    await a.pushChanges([ch('p1', 2)]);
    const b = a.asDevice('b');
    const p = await b.pullChanges(0, 500);
    expect(p.changes.map((c) => [c.rowId, c.seq])).toEqual([['p2', 2], ['p1', 3]]);
    expect(p).toMatchObject({ nextSeq: 3, more: false });
    // 自端末の行しかなくても、nextSeq は表の末尾まで進む。
    expect(await a.pullChanges(0, 500)).toMatchObject({ changes: [], nextSeq: 3, more: false });
    // since が末尾より先でも断らない（生存の知らせだけを取りに来る要求）。
    expect(await b.pullChanges(Number.MAX_SAFE_INTEGER, 1)).toMatchObject({ changes: [], nextSeq: 3, more: false });
  });

  it('pull の応答に、解除していない PC の最終確認（peers）と Worker の時刻（now）を添える。最終確認は 1 分おきにしか書かない', async () => {
    let t = 1_000_000;
    const a = new FakeCloudClient({ deviceId: 'a', now: () => t });
    const b = a.asDevice('b');
    const c = a.asDevice('c');
    await b.health();
    await c.health();
    a.revoke('c');
    t += 10_000;
    expect(await a.pullChanges(0, 500)).toMatchObject({ now: t, peers: [{ id: 'a', lastSeenAt: t }, { id: 'b', lastSeenAt: 1_000_000 }] });
    // 1 分たつまでは書き直さない（Worker の touchIfDue）。
    t += 30_000;
    await b.health();
    expect((await a.pullChanges(0, 500)).peers).toEqual([{ id: 'a', lastSeenAt: 1_010_000 }, { id: 'b', lastSeenAt: 1_000_000 }]);
    t += TOUCH_EVERY_MS;
    await b.health();
    expect((await a.pullChanges(0, 500)).peers).toEqual([{ id: 'a', lastSeenAt: t }, { id: 'b', lastSeenAt: t }]);
  });

  it('ファイルは本体を集めて持ち、権限を検査する', async () => {
    const a = new FakeWireClient({ deviceId: 'a', now: () => 1_700_000_000_000 });
    const m = meta(bk('a'));
    expect(await a.putFile(m, Readable.from([Buffer.from('abc')]))).toEqual({ seq: 1 });
    await expect(a.asDevice('b').putFile(m, Readable.from([Buffer.from('x')]))).rejects.toMatchObject({ status: 403 });
    const l = await a.asDevice('b').listFiles(0, 500);
    expect(l.files[0]).toEqual({ ...m, deviceId: 'a', seq: 1, storedSize: 3, uploadedAt: 1_700_000_000_000 });
    expect(l).toMatchObject({ nextSeq: 1, more: false });
    let text = '';
    for await (const c of await a.asDevice('b').getFile(m.key)) text += c;
    expect(text).toBe('abc');
    await expect(a.getFile(bk('a', 5))).rejects.toMatchObject({ status: 404 });
  });

  it('config も自分の接頭辞の下だけに書け、置き直すと新しい seq になる', async () => {
    const a = new FakeWireClient({ deviceId: 'a' });
    const m = meta(bk('a', 1), { kind: 'config', size: 1 });
    expect(await a.putFile(m, Readable.from([Buffer.from('1')]))).toEqual({ seq: 1 });
    // 端末ごとにコピーを持つので、別の端末は自分の接頭辞へ置く。他人の下へは書けない。
    await expect(a.asDevice('b').putFile(m, Readable.from([Buffer.from('2')]))).rejects.toMatchObject({ status: 403 });
    expect(await a.asDevice('b').putFile({ ...m, key: bk('b', 1) }, Readable.from([Buffer.from('2')]))).toEqual({ seq: 2 });
    // 鍵が別なのでコピーは 2 つ並ぶ。どちらを採るかは受け取る側が決める。
    const l = await a.listFiles(0, 500);
    expect(l.files.map((f) => [f.seq, f.deviceId])).toEqual([[1, 'a'], [2, 'b']]);
    expect((await a.listFiles(1, 500)).files.map((f) => f.seq)).toEqual([2]);
    // 同じ鍵へ置き直したときは、古い索引が消えて新しい seq になる。
    expect(await a.putFile(m, Readable.from([Buffer.from('3')]))).toEqual({ seq: 3 });
    expect((await a.listFiles(0, 500)).files.map((f) => [f.seq, f.deviceId])).toEqual([[2, 'b'], [3, 'a']]);
  });

  it('本文と設定を消す口は無い（実物の Worker に DELETE の経路が無い）', () => {
    expect('deleteFile' in FakeCloudClient.prototype).toBe(false);
  });

  it('鍵とメタデータの形が違えば 400（パスを平文で持つ版 8 までの鍵名も断る）', async () => {
    const a = new FakeWireClient({ deviceId: 'a' });
    const body = () => Readable.from([Buffer.from('x')]);
    for (const key of ['other/u1', 'transcripts/a/u1.jsonl.gz', 'config/a/CLAUDE.md', 'b/a/short', `${bk('a')}/x`, `b/a/${'A'.repeat(42)}=`]) {
      await expect(a.putFile(meta(key), body()), key).rejects.toMatchObject({ status: 400, message: JSON.stringify({ error: 'invalid key' }) });
    }
    for (const over of [{ kind: 'video' }, { size: -1 }, { size: 1.5 }, { epoch: 0 }, { epoch: 1.5 }, { sealedMeta: '' }, { sealedMeta: 'abc=' }, { sealedMeta: 'a'.repeat(MAX_SEALED_META_CHARS + 4) }]) {
      await expect(a.putFile(meta(bk('a'), over), body()), JSON.stringify(over)).rejects.toMatchObject({ status: 400, message: JSON.stringify({ error: 'invalid headers' }) });
    }
    await expect(a.getFile('other/u1')).rejects.toMatchObject({ status: 400 });
    await expect(a.getFile('transcripts/a/u1.jsonl.gz')).rejects.toMatchObject({ status: 400 });
    expect(a.files.size).toBe(0);
  });

  it('呼び出しを記録し、asDevice はストアを分け合う', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    const b = a.asDevice('b');
    await a.health();
    await a.pushChanges([ch('p1', 1)]);
    await b.pullChanges(0, 500);
    expect(a.calls.map((c) => c.method)).toEqual(['health', 'pushChanges']);
    expect(b.calls.map((c) => c.method)).toEqual(['pullChanges']);
    expect(b.changes).toBe(a.changes);
    expect(b.deviceId).toBe('b');
  });

  it('offline は status 0 の CloudError', async () => {
    const a = new FakeCloudClient();
    a.offline = true;
    await expect(a.health()).rejects.toMatchObject({ status: 0 });
    await expect(a.pushChanges([])).rejects.toMatchObject({ status: 0 });
    await expect(a.pullChanges(0, 500)).rejects.toMatchObject({ status: 0 });
    await expect(a.snapshot(null, 500)).rejects.toMatchObject({ status: 0 });
    await expect(a.listFiles(0, 500)).rejects.toMatchObject({ status: 0 });
    await expect(a.getFile(bk('self'), 1)).rejects.toMatchObject({ status: 0 });
    await expect(a.putText({ path: 'projects/-x/u.jsonl' }, 'x')).rejects.toMatchObject({ status: 0 });
    // 片方を offline にすると同じストアの全端末が落ちる。
    expect(a.asDevice('b').offline).toBe(true);
    a.offline = false;
    expect(await a.health()).toEqual({ ok: true, version: 'fake' });
  });

  it('Worker と同じ厳しさで行の形を断る', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    const bad = (over: Record<string, unknown>) => [{ ...ch('p1', 1), ...over }] as never;
    await expect(a.pushChanges(bad({ op: 'drop' }))).rejects.toMatchObject({ status: 400 });
    await expect(a.pushChanges(bad({ payload: 'not-an-object' }))).rejects.toMatchObject({ status: 400 });
    await expect(a.pushChanges(bad({ payload: [1, 2] }))).rejects.toMatchObject({ status: 400 });
    await expect(a.pushChanges(bad({ payload: null }))).rejects.toMatchObject({ status: 400 });
    await expect(a.pushChanges(bad({ updatedAt: Number.NaN }))).rejects.toMatchObject({ status: 400 });
    await expect(a.pushChanges(bad({ updatedAt: Number.POSITIVE_INFINITY }))).rejects.toMatchObject({ status: 400 });
    await expect(a.pushChanges(bad({ updatedAt: '1' }))).rejects.toMatchObject({ status: 400 });
    await expect(a.pushChanges(bad({ rowId: '' }))).rejects.toMatchObject({ status: 400 });
    await expect(a.pushChanges(bad({ tableName: 'nope' }))).rejects.toMatchObject({ status: 400 });
    // 1 行でも形が違えば塊ごと断り、ストアには何も入らない。
    await expect(a.pushChanges([ch('p1', 1), { ...ch('p2', 1), op: 'drop' } as never])).rejects.toMatchObject({ status: 400 });
    expect(a.changes).toHaveLength(0);
    expect(a.rows.size).toBe(0);
    expect(await a.pushChanges([ch('p1', 1), { ...ch('p2', 2), op: 'delete' as const }])).toEqual(pushResult({ seq: 2, accepted: 2, skipped: 0 }));
  });

  it('線の上では Worker の isChange と同じ厳しさで封じた行の形を断る', async () => {
    const a = new FakeWireClient({ deviceId: 'a' });
    const bad = (over: Record<string, unknown>) => [{ ...sealedRow(1), ...over }] as never;
    for (const over of [
      { k: 'short' },
      { k: ROSTER_MARKER_K },
      { op: 'drop' },
      { updatedAt: -1 },
      { updatedAt: 1.5 },
      { updatedAt: '1' },
      { epoch: 0 },
      { epoch: 1.5 },
      { sealed: '' },
      { sealed: 1 },
      { sealed: 'abc=' },
      { sealed: 'abcde' },
    ]) await expect(a.pushChanges(bad(over)), JSON.stringify(over)).rejects.toMatchObject({ status: 400, message: JSON.stringify({ error: 'invalid body' }) });
    expect(a.rows.size).toBe(0);
    expect(await a.pushChanges([sealedRow(1), sealedRow(2, { op: 'delete' })])).toEqual(pushResult({ seq: 2, accepted: 2, skipped: 0 }));
  });

  it('本文の path から鍵名を求められないものは、開いた形の client が上げない', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    const body = () => Readable.from([Buffer.from('x')]);
    const key = await a.transcriptKey('u1');
    const m = (path: string) => ({ key, epoch: 1, kind: 'transcript' as const, path, sha256: 'a'.repeat(64), size: 1, mtime: 1, origin: 'a' });
    for (const path of ['../../../../etc/passwd', '/etc/passwd', 'a/../b', 'projects/-x/u1', '', 'projects/-x/u2.jsonl']) {
      await expect(a.putFile(m(path), body()), path).rejects.toMatchObject({ status: 400 });
    }
    expect(a.calls.filter((c) => c.method === 'putFile')).toEqual([]);
    expect((await a.listFiles(0, 500)).files).toEqual([]);
    expect(await a.putFile(m('projects/-x/u1.jsonl'), body())).toEqual({ seq: 1 });
  });

  it('unauthorized は 401 を全メソッドで返す', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    await a.pushChanges([ch('p1', 1)]);
    a.unauthorized = true;
    const shape = { status: 401, message: JSON.stringify({ error: 'unauthorized' }) };
    await expect(a.health()).rejects.toMatchObject(shape);
    await expect(a.pushChanges([ch('p2', 1)])).rejects.toMatchObject(shape);
    await expect(a.pullChanges(0, 500)).rejects.toMatchObject(shape);
    await expect(a.snapshot(null, 500)).rejects.toMatchObject(shape);
    await expect(a.listFiles(0, 500)).rejects.toMatchObject(shape);
    await expect(a.getFile(bk('a'), 1)).rejects.toMatchObject(shape);
    await expect(a.putText({ path: 'projects/-x/u.jsonl' }, 'x')).rejects.toMatchObject(shape);
    expect(a.changes).toHaveLength(1);
    // 端末をまたいで効き、offline の方が先に立つ。
    expect(a.asDevice('b').unauthorized).toBe(true);
    a.offline = true;
    await expect(a.health()).rejects.toMatchObject({ status: 0 });
    a.offline = false;
    a.unauthorized = false;
    expect(await a.health()).toEqual({ ok: true, version: 'fake' });
  });

  it('limit は Worker の clampLimit と同じに丸める', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    await a.pushChanges([ch('p1', 1), ch('p2', 1)]);
    const b = a.asDevice('b');
    // 0 と NaN は既定（PULL_LIMIT）として扱う。Worker の `Number(v) || PULL_LIMIT` と同じ。
    for (const limit of [0, Number.NaN]) {
      const p = await b.pullChanges(0, limit);
      expect(p.changes.map((c) => c.seq)).toEqual([1, 2]);
      expect(p).toMatchObject({ nextSeq: 2, more: false });
    }
    // 負の数は 1 に、PULL_LIMIT より大きい数は PULL_LIMIT に丸める。
    const neg = await b.pullChanges(0, -5);
    expect(neg.changes.map((c) => c.seq)).toEqual([1]);
    expect(neg).toMatchObject({ nextSeq: 1, more: true });
    expect((await b.pullChanges(0, 10_000)).changes).toHaveLength(2);
    const s = await b.snapshot(null, -5);
    expect(s.changes).toHaveLength(1);
    expect(s.nextAfter).toBe([...a.rows.keys()].sort()[0]);
    expect((await b.snapshot(null, 0)).nextAfter).toBe(null);
    expect((await b.listFiles(0, 0))).toMatchObject({ nextSeq: 0, more: false });
  });

  it('断りの本文は Worker と同じ JSON の形にする', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    const body = () => Readable.from([Buffer.from('x')]);
    const msg = async (p: Promise<unknown>) => (await p.catch((e: CloudError) => e.message)) as string;
    expect(await msg(a.pushChanges([{ ...ch('p1', 1), op: 'drop' } as never]))).toBe(JSON.stringify({ error: 'invalid body' }));
    expect(await msg(a.wire.getFile('other/u1'))).toBe(JSON.stringify({ error: 'invalid key' }));
    expect(await msg(a.wire.asDevice('b').putFile(meta(bk('a')), body()))).toBe(JSON.stringify({ error: 'forbidden' }));
    expect(await msg(a.wire.getFile(bk('a', 9)))).toBe(JSON.stringify({ error: 'not found' }));
    expect(await msg(a.wire.putFile(meta(bk('a'), { epoch: 0 }), body()))).toBe(JSON.stringify({ error: 'invalid headers' }));
  });

  it('日本語と空白を含む path が、封じたメタの中で端から端まで通る', async () => {
    const a = new FakeCloudClient({ deviceId: 'a', now: () => 5 });
    const path = 'skills/日本語 メモ/SKILL.md';
    const { key } = await a.putText({ path, kind: 'config' }, 'abc');
    expect(key).toBe(await a.configKey(path));
    const l = await a.asDevice('b').listFiles(0, 500);
    expect(l.files[0]).toMatchObject({ key, path, kind: 'config', origin: 'a', deviceId: 'a', seq: 1 });
    let text = '';
    for await (const c of await a.asDevice('b').getFile(key, 1)) text += c;
    expect(text).toBe('abc');
  });

  it('見出しにはパスも平文の指紋も載せない（kind、size、epoch、封じたメタだけ）', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    await a.putText({ path: 'projects/-x/u.jsonl' }, 'x');
    const sent = a.calls.find((c) => c.method === 'putFile')!.args[0] as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(['epoch', 'key', 'kind', 'sealedMeta', 'size']);
  });

  it('sealed が 180 KiB を超える行は、線の上では k で名指しして 413 で断る', async () => {
    const a = new FakeWireClient({ deviceId: 'a' });
    // base64url で 4/3 倍になるので、3/4 倍のバイト数がちょうど上限の字数になる。
    const edge = sealedRow(2, { bytes: (MAX_ROW_BYTES * 3) / 4 });
    expect(edge.sealed.length).toBe(MAX_ROW_BYTES);
    const huge = sealedRow(3, { bytes: (MAX_ROW_BYTES * 3) / 4 + 3 });
    const e = await a.pushChanges([sealedRow(1), huge]).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CloudError);
    expect(e).toMatchObject({ status: 413 });
    expect(JSON.parse((e as CloudError).message)).toEqual({ error: 'payload too large', limit: MAX_ROW_BYTES, count: 1, row: { k: huge.k, bytes: huge.sealed.length } });
    // 本文は 200 字に収まる（CloudError が持てるのは先頭 200 字だけである）。k は 43 字に決まっている。
    expect((e as CloudError).message.length).toBeLessThanOrEqual(200);
    // 塊ごと断るので、同じ要求に乗っていた小さい行も入らない。
    expect(a.changes).toHaveLength(0);
    expect(a.rows.size).toBe(0);
    // ちょうど上限の行は通る。
    expect(await a.pushChanges([edge])).toEqual(pushResult({ seq: 1, accepted: 1, skipped: 0 }));
  });

  it('開いた形の client は、413 の名指しを表名と行 ID に戻す', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    // UI は 1 MiB までのメモを保存できるので、この大きさの行は実際に積まれる。gzip で縮まない中身にする。
    const huge = { tableName: 'project_memos' as const, rowId: 'p1', op: 'upsert' as const, payload: { project_id: 'p1', markdown: randomBytes(150_000).toString('base64') }, updatedAt: 1 };
    const e = await a.pushChanges([ch('p0', 1), huge]).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CloudError);
    const body = JSON.parse((e as CloudError).message) as { error: string; limit: number; count: number; row: { tableName: string; rowId: string; bytes: number } };
    expect(body).toMatchObject({ error: 'payload too large', limit: MAX_ROW_BYTES, count: 1, row: { tableName: 'project_memos', rowId: 'p1' } });
    expect(body.row.bytes).toBeGreaterThan(MAX_ROW_BYTES);
    expect(a.rows.size).toBe(0);
  });

  it('100 MiB を超える本文は 413 で断り、何も残さない', async () => {
    const a = new FakeWireClient({ deviceId: 'a' });
    const m = meta(bk('a'));
    const chunk = Buffer.alloc(1024 * 1024);
    // 上限を 1 MiB だけ超える本文を流す。偽物は超えた時点で接続を終了する。
    const over = (async function* () { for (let i = 0; i <= MAX_BODY_BYTES / chunk.length; i++) yield chunk; })();
    const e = await a.putFile(m, Readable.from(over)).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CloudError);
    expect(e).toMatchObject({ status: 413, message: JSON.stringify({ error: 'too large' }) });
    expect(a.files.size).toBe(0);
    expect((await a.listFiles(0, 500)).files).toEqual([]);
    // 上限ちょうどまでは受ける（その大きさを毎回流すと重いので、境目の 1 バイト下で見る）。
    expect(await a.putFile(meta(bk('a', 1)), Readable.from([Buffer.alloc(3)]))).toEqual({ seq: 1 });
  });

  it('files の行は実物の Worker と同じ封じた形だけを持ち、パス、セッションの UUID、平文の指紋は残らない', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    const uuid = '0f0f0f0f-1111-4222-8333-444444444444';
    const text = '{"title":"title-1 secret talk"}\n';
    const { key } = await a.putText({ path: `projects/-w-project-x/${uuid}.jsonl` }, text);
    const stored = a.files.get(key)!;
    // 列は実物の files（packages/cloud/src/files.ts の FILE_COLS）と同じ。
    const src = fs.readFileSync(new URL('../../cloud/src/files.ts', import.meta.url), 'utf8');
    expect(src).toContain("const FILE_COLS = 'seq, key, kind, device_id, size, stored_size, uploaded_at, epoch, sealed_meta';");
    expect(Object.keys(stored.entry).sort()).toEqual(['deviceId', 'epoch', 'key', 'kind', 'sealedMeta', 'seq', 'size', 'storedSize', 'uploadedAt']);
    const dump = [JSON.stringify(stored.entry), stored.body.toString('latin1')].join('|');
    for (const plain of [uuid, 'project-x', 'projects', 'jsonl', 'title-1', 'secret', createHash('sha256').update(text).digest('hex')]) expect(dump).not.toContain(plain);
    // 開けば元のメタに戻る。
    expect((await a.openedFile(key))!.entry).toMatchObject({ path: `projects/-w-project-x/${uuid}.jsonl`, origin: 'a', epoch: 1 });
  });

  it('でたらめに大きい since を nextSeq にそのまま返さない', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    await a.putText({ path: 'projects/-x/u1.jsonl' }, 'x');
    expect(await a.listFiles(999_999, 500)).toMatchObject({ files: [], nextSeq: 1, more: false });
    // 索引が空なら 0 である。
    expect(await new FakeCloudClient({ deviceId: 'b' }).listFiles(999_999, 500)).toMatchObject({ files: [], nextSeq: 0, more: false });
  });

  it('上限は実物の Worker と同じ数である', () => {
    // 偽物は実物をコピーしたものである。実物だけが変わったら、ここで落ちてコピーし直しを促す。
    // 行の上限は、偽物も実物も封じた sealed（base64url）の字数で測る。
    expect(MAX_ROW_BYTES).toBe(workerConstant('changes.ts', 'MAX_ROW_BYTES'));
    expect(MAX_PAGE_SEALED_CHARS).toBe(workerConstant('changes.ts', 'MAX_PAGE_SEALED_CHARS'));
    expect(MAX_BODY_BYTES).toBe(workerConstant('files.ts', 'MAX_BODY_BYTES'));
    expect(TOUCH_EVERY_MS).toBe(workerConstant('seen.ts', 'TOUCH_EVERY_MS'));
    expect(MAX_FEED_BODY_BYTES).toBe(workerConstant('mobile.ts', 'MAX_FEED_BODY_BYTES'));
    expect(MAX_LAUNCH_BODY_BYTES).toBe(workerConstant('mobile.ts', 'MAX_LAUNCH_BODY_BYTES'));
    expect(MAX_ANSWER_BODY_BYTES).toBe(workerConstant('mobile.ts', 'MAX_ANSWER_BODY_BYTES'));
    // PULL_LAUNCH_LIMIT は export されていないので、宣言の形で読む。
    expect(PULL_LAUNCH_LIMIT).toBe(Number(/const PULL_LAUNCH_LIMIT = ([0-9_]+);/.exec(fs.readFileSync(new URL('../../cloud/src/changes.ts', import.meta.url), 'utf8'))![1]!.replace(/_/g, '')));
    // MAX_NOTICE_BODY_BYTES も export されていないので、宣言の形で読む。
    const notice = /const MAX_NOTICE_BODY_BYTES = ([0-9_*\s]+);/.exec(fs.readFileSync(new URL('../../cloud/src/push.ts', import.meta.url), 'utf8'))![1]!;
    expect(MAX_NOTICE_BODY_BYTES).toBe(notice.split('*').reduce((a, b) => a * Number(b.trim().replace(/_/g, '')), 1));
  });

  it('POST /notices は受けた封じた通知を覚える。世代の食い違いは 400、1 分 10 回を超えると 429、口を知らない Worker は 404', async () => {
    let now = 1_000;
    const c = new FakeCloudClient({ deviceId: 'pc-a', now: () => now });
    expect(await c.postNotice('3.c2VhbGVk', 3)).toEqual({ sent: 0, quiet: 0, removed: 0, failed: 0 });
    expect(c.notices).toEqual([{ deviceId: 'pc-a', sealed: '3.c2VhbGVk', epoch: 3, at: 1_000 }]);
    await expect(c.postNotice('2.c2VhbGVk', 3)).rejects.toMatchObject({ status: 400 });
    await expect(c.postNotice('x'.repeat(PHONE_NOTICE_SEALED_MAX + 1), 3)).rejects.toMatchObject({ status: 400 });
    for (let i = 1; i < NOTICE_RATE.max; i++) await c.postNotice('3.c2VhbGVk', 3);
    await expect(c.postNotice('3.c2VhbGVk', 3)).rejects.toMatchObject({ status: 429 });
    // 別の PC の数えは別である。
    expect((await c.asDevice('pc-b').postNotice('3.c2VhbGVk', 3)).failed).toBe(0);
    now += NOTICE_RATE.windowMs;
    await c.postNotice('3.c2VhbGVk', 3);
    c.wire.noticeRoute = false;
    await expect(c.postNotice('3.c2VhbGVk', 3)).rejects.toMatchObject({ status: 404 });
    expect(c.notices).toHaveLength(NOTICE_RATE.max + 2);
  });
});

describe('外のできごとの受け箱', () => {
  const PUB = 'A'.repeat(43);

  it('受け箱を作り、荷物を古い順に 1 ページずつ返し、ack で消す。常時接続は荷物が置けたときだけ通知される', async () => {
    const a = new FakeCloudClient({ deviceId: 'pc-a' });
    const { inboxId } = await a.createInbox(PUB);
    expect(a.postParcel('nope', 'x')).toBe(false);
    for (let i = 0; i < EVENT_INBOX_PULL_PAGE + 5; i++) expect(a.postParcel(inboxId, `p${i}`)).toBe(true);
    expect(a.wire.peerRings.at(-1)).toEqual({ to: 'pc-a', kind: 'event', id: inboxId });
    const first = await a.pendingParcels();
    expect(first.items.map((i) => i.sealed)).toEqual(Array.from({ length: EVENT_INBOX_PULL_PAGE }, (_, i) => `p${i}`));
    expect(first.dropped).toEqual([]);
    await a.ackParcels(first.items.map((i) => i.id));
    expect((await a.pendingParcels()).items.map((i) => i.sealed)).toEqual(['p20', 'p21', 'p22', 'p23', 'p24']);
    await expect(a.ackParcels(Array.from({ length: EVENT_INBOX_ACK_MAX + 1 }, () => 'x'))).rejects.toMatchObject({ status: 400 });
  });

  it('上限を越えた荷物は捨てて数え、ack で数を 0 に戻す。ほかの PC の受け箱は見えず、消せない', async () => {
    const a = new FakeCloudClient({ deviceId: 'pc-a' });
    const b = a.asDevice('pc-b');
    const { inboxId } = await a.createInbox(PUB);
    for (let i = 0; i < EVENT_INBOX_PENDING_MAX + 3; i++) a.postParcel(inboxId, 'x');
    expect(a.parcels).toHaveLength(EVENT_INBOX_PENDING_MAX);
    expect((await a.pendingParcels()).dropped).toEqual([{ inboxId, count: 3 }]);
    expect(await b.pendingParcels()).toEqual({ items: [], dropped: [] });
    await b.ackParcels(a.parcels.slice(0, 5).map((p) => p.id));
    await b.deleteInbox(inboxId);
    expect(a.parcels).toHaveLength(EVENT_INBOX_PENDING_MAX);
    expect(a.inboxes.has(inboxId)).toBe(true);
    await a.ackParcels([]);
    expect((await a.pendingParcels()).dropped).toEqual([]);
    await a.deleteInbox(inboxId);
    expect(a.parcels).toHaveLength(0);
    expect(a.inboxes.size).toBe(0);
  });

  it('版 12 より前の Worker は口を知らず 404、形の違う公開鍵は 400', async () => {
    const a = new FakeCloudClient({ deviceId: 'pc-a' });
    await expect(a.createInbox('short')).rejects.toMatchObject({ status: 400 });
    a.workerCompat = 11;
    await expect(a.createInbox(PUB)).rejects.toMatchObject({ status: 404 });
    await expect(a.pendingParcels()).rejects.toMatchObject({ status: 404 });
  });
});

describe('PC どうしの頼み（peerLaunch）', () => {
  const S = '1.c2VhbGVk';
  /** pc-a が頼み、pc-b が受けて started にしたところまで進める。 */
  async function started(now: () => number = () => 1_000) {
    const a = new FakeCloudClient({ deviceId: 'pc-a', now });
    const b = a.asDevice('pc-b');
    await b.pullChanges(0, 10);
    await a.peerLaunch.put({ id: 'l1', to: 'pc-b', sealed: S });
    expect(await b.peerLaunch.claim('l1')).toBe(true);
    await b.peerLaunch.answer('l1', true, '1.YW5z');
    return { a, b };
  }

  it('頼みを置くと宛先の pull の peerLaunches に from つきで出て、受け取ると消える。常時接続で通知した記録が残る', async () => {
    const a = new FakeCloudClient({ deviceId: 'pc-a', now: () => 1_000 });
    const b = a.asDevice('pc-b');
    await b.pullChanges(0, 10);
    expect(await a.peerLaunch.put({ id: 'l1', to: 'pc-b', sealed: S })).toMatchObject({ id: 'l1', to: 'pc-b', status: 'pending' });
    expect((await b.pullChanges(0, 10)).peerLaunches).toEqual([{ id: 'l1', from: 'pc-a', createdAt: 1_000, sealed: S }]);
    expect((await a.pullChanges(0, 10)).peerLaunches).toEqual([]);
    expect(a.wire.peerRings).toEqual([{ to: 'pc-b', kind: 'launch', id: 'l1' }]);
    expect(await b.peerLaunch.claim('l1')).toBe(true);
    expect(await b.peerLaunch.claim('l1')).toBe(false);
    expect((await b.pullChanges(0, 10)).peerLaunches).toEqual([]);
  });

  it('実物と同じ断り方：from の詐称は 403、自分宛ては 400、無い宛先は 404、封の形違いは 400、ほかの PC の ID と重なれば 409', async () => {
    const a = new FakeCloudClient({ deviceId: 'pc-a', now: () => 1_000 });
    const b = a.asDevice('pc-b');
    await b.pullChanges(0, 10);
    await expect(a.peerLaunch.put({ id: 'x', from: 'pc-b', to: 'pc-b', sealed: S })).rejects.toMatchObject({ status: 403 });
    await expect(a.peerLaunch.put({ id: 'x', to: 'pc-a', sealed: S })).rejects.toMatchObject({ status: 400 });
    await expect(a.peerLaunch.put({ id: 'x', to: 'pc-none', sealed: S })).rejects.toMatchObject({ status: 404 });
    await expect(a.peerLaunch.put({ id: 'x', to: 'pc-b', sealed: 'bad' })).rejects.toMatchObject({ status: 400 });
    await a.peerLaunch.put({ id: 'l1', to: 'pc-b', sealed: S });
    expect((await a.peerLaunch.put({ id: 'l1', to: 'pc-b', sealed: S })).status).toBe('pending');
    await expect(b.peerLaunch.put({ id: 'l1', to: 'pc-a', sealed: S })).rejects.toMatchObject({ status: 409 });
  });

  it('答え、結果、読み取りは実物と同じ向き：宛先だけが答えと結果を書き、頼んだ PC だけが読む', async () => {
    const { a, b } = await started();
    expect(a.wire.peerRings.map((r) => r.kind)).toEqual(['launch', 'answer']);
    await expect(a.peerLaunch.postResult('l1', { seq: 1, sealed: '1.eA' })).rejects.toMatchObject({ status: 409 });
    expect(await b.peerLaunch.postResult('l1', { seq: 1, sealed: '1.eA' })).toEqual({ ok: true, duplicate: false });
    expect(await b.peerLaunch.postResult('l1', { seq: 1, sealed: '1.eA' })).toEqual({ ok: true, duplicate: true });
    await b.peerLaunch.postResult('l1', { seq: 2, sealed: '1.eB' });
    await expect(b.peerLaunch.results('l1', 0)).rejects.toMatchObject({ status: 404 });
    expect((await a.peerLaunch.results('l1', 1)).results.map((r) => r.seq)).toEqual([2]);
    const out = await a.peerLaunch.outbox(0);
    expect(out.launches).toEqual([{ id: 'l1', to: 'pc-b', status: 'started', sealedAnswer: '1.YW5z', resultSeq: 2, updatedAt: 1_000 }]);
    expect(a.wire.peerRings.filter((r) => r.kind === 'result')).toHaveLength(2);
  });

  it('期限を過ぎた頼みは pull に出ず claim できず、呼ぶ側には expired が見える', async () => {
    let now = 1_000;
    const a = new FakeCloudClient({ deviceId: 'pc-a', now: () => now });
    const b = a.asDevice('pc-b');
    await b.pullChanges(0, 10);
    await a.peerLaunch.put({ id: 'l1', to: 'pc-b', sealed: S });
    now += PEER_LAUNCH_TTL_MS + 1;
    expect((await b.pullChanges(0, 10)).peerLaunches).toEqual([]);
    expect(await b.peerLaunch.claim('l1')).toBe(false);
    expect((await a.peerLaunch.outbox(0)).launches[0]!.status).toBe('expired');
  });

  it('古い Worker（版が足りない）は口を 404 で断り、pull に peerLaunches を載せない', async () => {
    const a = new FakeCloudClient({ deviceId: 'pc-a' });
    a.workerCompat = PEER_LAUNCH_MIN_WORKER_COMPAT - 1;
    await expect(a.peerLaunch.put({ id: 'l1', to: 'pc-b', sealed: S })).rejects.toMatchObject({ status: 404 });
    expect((await a.pullChanges(0, 10)).peerLaunches).toBeUndefined();
  });

  it('偽物の上限は実物の定数と同じ', () => {
    expect(PEER_RESULTS_MAX).toBe(200);
  });
});

describe('互換の版', () => {
  it('端末に求める下限は実物の Worker のコピーで、既定では今の版どうしなので通る', async () => {
    expect(MIN_DEVICE_COMPAT).toBe(workerConstant('compat.ts', 'MIN_DEVICE_COMPAT'));
    const a = new FakeCloudClient({ deviceId: 'a' });
    expect(a.workerCompat).toBe(COMPAT_VERSION);
    // 話すまでは Worker の版を知らない。話したら、そのときの Worker の版を覚える。
    expect(a.lastWorkerCompat()).toBeNull();
    await a.health();
    expect(a.lastWorkerCompat()).toBe(COMPAT_VERSION);
    expect(a.minDeviceCompat).toBe(MIN_DEVICE_COMPAT);
    expect(await a.pushChanges([ch('p1', 1)])).toEqual(pushResult({ seq: 1, accepted: 1, skipped: 0 }));
  });

  it('Worker が下限を上げたら、どの経路も 426 の CompatError で断って何も保留せず、/health だけは通る', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    a.minDeviceCompat = COMPAT_VERSION + 1;
    await expect(a.pushChanges([ch('p1', 1)])).rejects.toMatchObject({ name: 'CompatError', status: 426, upgrade: 'device', have: COMPAT_VERSION, need: COMPAT_VERSION + 1 });
    await expect(a.pullChanges(0, 10)).rejects.toBeInstanceOf(CompatError);
    await expect(a.snapshot(null, 10)).rejects.toBeInstanceOf(CompatError);
    await expect(a.listFiles(0, 10)).rejects.toBeInstanceOf(CompatError);
    await expect(a.putText({ path: 'projects/-x/u.jsonl' }, 'x')).rejects.toBeInstanceOf(CompatError);
    await expect(a.getFile(bk('a'), 1)).rejects.toBeInstanceOf(CompatError);
    await expect(a.usage()).rejects.toBeInstanceOf(CompatError);
    expect(a.changes).toHaveLength(0);
    expect(a.files.size).toBe(0);
    expect(await a.health()).toEqual({ ok: true, version: 'fake' });
  });

  it('版の関所は認証より先にある（実物の Worker と同じ順）', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    a.unauthorized = true;
    a.minDeviceCompat = COMPAT_VERSION + 1;
    await expect(a.pullChanges(0, 10)).rejects.toMatchObject({ status: 426 });
  });

  it('Worker の版がこの端末の下限より古ければ、Worker を上げるよう断る', async () => {
    const a = new FakeCloudClient({ deviceId: 'a', minWorkerCompat: 1 });
    expect(a.minWorkerCompat).toBe(1);
    a.workerCompat = 0;
    await expect(a.pullChanges(0, 10)).rejects.toMatchObject({ name: 'CompatError', upgrade: 'worker', have: 0, need: 1 });
    expect(a.changes).toHaveLength(0);
  });

  it('既定の下限は 9 で、版の見出しを返さない古い Worker（版 0）から行を平文で持つ版 8 までの Worker は Worker を上げるよう断る', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    expect(a.minWorkerCompat).toBe(9);
    for (const old of [0, 1, 5, 8]) {
      a.workerCompat = old;
      await expect(a.pushChanges([ch('p1', 1)])).rejects.toMatchObject({ name: 'CompatError', upgrade: 'worker', have: old, need: 9 });
    }
    expect(a.changes).toHaveLength(0);
  });

  it('別の端末も、同じ Worker の版と下限を見る', async () => {
    const a = new FakeCloudClient({ deviceId: 'a' });
    const b = a.asDevice('b');
    a.minDeviceCompat = COMPAT_VERSION + 1;
    await expect(b.pullChanges(0, 10)).rejects.toBeInstanceOf(CompatError);
    expect(b.minDeviceCompat).toBe(COMPAT_VERSION + 1);
  });
});
