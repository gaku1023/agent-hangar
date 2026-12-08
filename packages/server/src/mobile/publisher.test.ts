import { describe, expect, it, vi } from 'vitest';
import { aadFeed, importMobileKey, MOBILE_FEED_MAX_BYTES, MOBILE_MIN_WORKER_COMPAT, open, openPhoneNotice, type MobileFeed, type MobileLiveItem } from '@agent-hangar/shared';
import { CloudError } from '../sync/client.ts';
import { testCloudConfig } from '../../test/cloudConfig.ts';
import { FakeCloudClient } from '../../test/fake-cloud.ts';
import { FakeTimers } from '../../test/fake-timers.ts';
import { fixedPhoneKeys, PHONE_KEY_1, PHONE_KEY_2, phoneCryptoKey } from '../../test/phoneKeys.ts';
import { Keyring } from '../sync/keyring.ts';
import type { PhoneKeySource } from '../sync/phoneKeys.ts';
import { FEED_DEBOUNCE_MS, FEED_MIN_GAP_MS, FEED_REFRESH_MS, FEED_SAFETY_MS, MobileFeedPublisher, UNREAD_COALESCE_MS, UNREAD_MAX_PER_BATCH } from './publisher.ts';

const mKey = (): Promise<CryptoKey> => phoneCryptoKey(PHONE_KEY_1);

const feedOf = (title: string): MobileFeed => ({
  v: 1,
  deviceId: 'pc-a',
  deviceName: 'PC A',
  accounts: [],
  projects: [{ id: 'p1', name: 'project-a', lastUsedAt: null }],
  live: [],
  returns: [],
  done: [{ sessionId: 's1', projectName: 'project-a', title, oneLiner: null, doneAt: 1 }],
});

/** スマホで開いている会話の偽物（mobile/phoneViewing.ts の has と whenGone）。leave で tail が切れたことにする。 */
type FakePhone = { has(id: string): boolean; whenGone(id: string, cb: () => void): void; leave(id: string): void; waiting(id: string): number };
const fakePhone = (initial: string[] = []): FakePhone => {
  const open = new Set(initial);
  const waiters = new Map<string, (() => void)[]>();
  return {
    has: (id) => open.has(id),
    whenGone: (id, cb) => { waiters.set(id, [...(waiters.get(id) ?? []), cb]); },
    leave: (id) => {
      open.delete(id);
      const cbs = waiters.get(id) ?? [];
      waiters.delete(id);
      for (const f of cbs) f();
    },
    waiting: (id) => waiters.get(id)?.length ?? 0,
  };
};

function setup(o: { canWrite?: () => boolean; minWorkerCompat?: number; phoneKeys?: Pick<PhoneKeySource, 'current'>; hasPhones?: () => boolean; viewing?: (sessionId: string) => boolean; manyPcs?: () => boolean; phoneViewing?: FakePhone; present?: () => boolean; stillUnread?: (sessionId: string) => boolean } = {}) {
  const timers = new FakeTimers();
  const client = new FakeCloudClient({ deviceId: 'pc-a', now: () => timers.now, ...(o.minWorkerCompat !== undefined ? { minWorkerCompat: o.minWorkerCompat } : {}) });
  let feed = feedOf('会話 1');
  const errors: unknown[] = [];
  const pub = new MobileFeedPublisher({
    build: () => feed,
    client,
    phoneKeys: o.phoneKeys ?? fixedPhoneKeys(),
    deviceId: 'pc-a',
    timers,
    now: () => timers.now,
    canWrite: o.canWrite ?? (() => true),
    hasPhones: o.hasPhones ?? (() => true),
    ...(o.present ? { present: o.present } : {}),
    ...(o.stillUnread ? { stillUnread: o.stillUnread } : {}),
    ...(o.viewing ? { viewing: o.viewing } : {}),
    ...(o.manyPcs ? { manyPcs: o.manyPcs } : {}),
    ...(o.phoneViewing ? { phoneViewing: o.phoneViewing } : {}),
    onError: (e) => errors.push(e),
  });
  const writes = (): number => client.calls.filter((c) => c.method === 'putMobileFeed').length;
  return { timers, client, pub, writes, errors, setFeed: (f: MobileFeed) => { feed = f; } };
}

/** 封じは Web Crypto の非同期で、偽の時計の flush では流れ切らないことがあるので、実時間で待つ。 */
const settle = (cond: () => boolean): Promise<void> => vi.waitFor(() => { if (!cond()) throw new Error('not yet'); }, { timeout: 2000, interval: 5 });

describe('MobileFeedPublisher', () => {
  it('間隔の定数', () => {
    expect(FEED_DEBOUNCE_MS).toBe(2_000);
    expect(FEED_MIN_GAP_MS).toBe(15_000);
    expect(FEED_SAFETY_MS).toBe(60_000);
  });

  it('nudge を 2 秒の間に 10 回呼んでも書き込みは 1 回', async () => {
    const { timers, pub, writes } = setup();
    for (let i = 0; i < 10; i++) {
      pub.nudge();
      await timers.advance(150);
    }
    await timers.advance(FEED_DEBOUNCE_MS);
    await settle(() => writes() === 1);
    await timers.advance(100);
    expect(writes()).toBe(1);
  });

  it('前の書き込みから 15 秒たつまで次を書かない', async () => {
    const { timers, pub, writes, setFeed } = setup();
    pub.nudge();
    await timers.advance(FEED_DEBOUNCE_MS);
    await settle(() => writes() === 1);
    setFeed(feedOf('会話 2'));
    pub.nudge();
    await timers.advance(FEED_DEBOUNCE_MS + 1_000);
    expect(writes()).toBe(1);
    await timers.advance(FEED_MIN_GAP_MS - FEED_DEBOUNCE_MS - 1_000 - 10);
    expect(writes()).toBe(1);
    // 15 秒の間に来た変化は、間が明けたところで 1 回にまとめて書く。
    await timers.advance(20);
    await settle(() => writes() === 2);
  });

  it('中身が同じなら書かない（unchanged）', async () => {
    const { pub, writes, setFeed } = setup();
    expect(await pub.flushNow()).toBe('written');
    expect(await pub.flushNow()).toBe('unchanged');
    expect(writes()).toBe(1);
    setFeed(feedOf('会話 2'));
    expect(await pub.flushNow()).toBe('written');
    expect(writes()).toBe(2);
  });

  it('forget の後は、中身が同じでも書き直す（新しくつながったスマホに素を置く）', async () => {
    const { pub, writes } = setup();
    expect(await pub.flushNow()).toBe('written');
    pub.forget();
    expect(await pub.flushNow()).toBe('written');
    expect(writes()).toBe(2);
  });

  it('中身が同じでも、前に書いてから 1 日たったら書き直す（スマホは 7 日より古い素を隠す）', async () => {
    const { timers, pub, writes } = setup();
    expect(FEED_REFRESH_MS).toBe(24 * 60 * 60_000);
    expect(await pub.flushNow()).toBe('written');
    timers.now += FEED_REFRESH_MS - 1;
    expect(await pub.flushNow()).toBe('unchanged');
    timers.now += 1;
    expect(await pub.flushNow()).toBe('written');
    expect(writes()).toBe(2);
  });

  it('canWrite が false（版 6 の Worker）なら書かない', async () => {
    let ok = false;
    const { timers, pub, writes } = setup({ canWrite: () => ok });
    expect(await pub.flushNow()).toBe('skipped');
    pub.nudge();
    await timers.advance(FEED_DEBOUNCE_MS * 2);
    expect(writes()).toBe(0);
    // 書けるようになったら、ハッシュを覚えていないので次のきっかけで書く。
    ok = true;
    expect(await pub.flushNow()).toBe('written');
  });

  it('偽の Worker が版 6 なら PUT /m/feed を断る', async () => {
    // 今の PC の下限（MIN_WORKER_COMPAT）は 9 なので、版 6 の Worker とはそもそも話さない。口の分岐だけを見るため、下限を下げる。
    const { client } = setup({ minWorkerCompat: 0 });
    client.workerCompat = MOBILE_MIN_WORKER_COMPAT - 1;
    await expect(client.putMobileFeed('x', 1)).rejects.toMatchObject({ status: 404 });
  });

  it('受信箱の素はスマホ用の鍵で開け、PC の世代鍵の用途の鍵では開けない。世代を添えて置く', async () => {
    const { client, pub } = setup();
    expect(await pub.flushNow()).toBe('written');
    const stored = client.mobileFeeds.get('pc-a');
    expect(stored).toBeDefined();
    expect(stored!.epoch).toBe(1);
    const opened = await open<MobileFeed>(await mKey(), aadFeed('pc-a'), stored!.sealed);
    expect(opened).toEqual(feedOf('会話 1'));
    await expect(open(await mKey(), aadFeed('pc-b'), stored!.sealed)).rejects.toThrow();
    // PC の世代鍵から導いた用途の鍵（行、名簿、本文）では開けない。
    const epochKeys = (await Keyring.fromConfig(testCloudConfig())).current();
    for (const k of [epochKeys.row, epochKeys.roster, await importMobileKey(epochKeys.fileBytes)]) {
      await expect(open(k, aadFeed('pc-a'), stored!.sealed)).rejects.toThrow();
    }
  });

  it('スマホ用の鍵がまだ無い（スマホを接続していない）あいだは書かない', async () => {
    const { pub, writes } = setup({ phoneKeys: fixedPhoneKeys({}) });
    expect(await pub.flushNow()).toBe('skipped');
    expect(writes()).toBe(0);
  });

  it('スマホ用の鍵の世代が進んだら、中身が同じでも新しい世代で書き直す', async () => {
    const keys: Record<number, string> = { 1: PHONE_KEY_1 };
    const { client, pub } = setup({ phoneKeys: { current: () => fixedPhoneKeys(keys).current() } });
    expect(await pub.flushNow()).toBe('written');
    expect(await pub.flushNow()).toBe('unchanged');
    keys[2] = PHONE_KEY_2;
    expect(await pub.flushNow()).toBe('written');
    const stored = client.mobileFeeds.get('pc-a')!;
    expect(stored.epoch).toBe(2);
    expect(await open<MobileFeed>(await phoneCryptoKey(PHONE_KEY_2), aadFeed('pc-a'), stored.sealed)).toEqual(feedOf('会話 1'));
    await expect(open(await mKey(), aadFeed('pc-a'), stored.sealed)).rejects.toThrow();
  });

  it('書き込みが失敗したら、次のきっかけでもう一度書く', async () => {
    const { timers, client, pub, writes, errors } = setup();
    client.offline = true;
    pub.nudge();
    await timers.advance(FEED_DEBOUNCE_MS);
    await settle(() => errors.length === 1);
    expect(client.mobileFeeds.size).toBe(0);
    client.offline = false;
    // 同じ中身でも、ハッシュを覚えていないので書く。
    pub.nudge();
    await timers.advance(FEED_MIN_GAP_MS + FEED_DEBOUNCE_MS);
    await settle(() => client.mobileFeeds.size === 1);
    expect(writes()).toBe(2);
  });

  it('nudge の失敗は投げない（同期の輪や登録の購読へ波及しない）', async () => {
    const timers = new FakeTimers();
    const client = new FakeCloudClient({ deviceId: 'pc-a' });
    const errors: unknown[] = [];
    const pub = new MobileFeedPublisher({ build: () => { throw new Error('boom'); }, client, phoneKeys: fixedPhoneKeys(), deviceId: 'pc-a', timers, canWrite: () => { throw new Error('bad'); }, hasPhones: () => true, onError: (e) => errors.push(e) });
    expect(() => pub.nudge()).not.toThrow();
    await timers.advance(FEED_DEBOUNCE_MS);
    await settle(() => errors.length === 1);
  });

  it('48 KiB を超える素は古い done から落としてから封じる', async () => {
    const { client, pub, setFeed } = setup();
    const big = feedOf('x');
    big.done = Array.from({ length: 400 }, (_, i) => ({ sessionId: `s${i}`, projectName: 'project-a', title: '会話'.repeat(60), oneLiner: null, doneAt: i }));
    setFeed(big);
    expect(await pub.flushNow()).toBe('written');
    const opened = await open<MobileFeed>(await mKey(), aadFeed('pc-a'), client.mobileFeeds.get('pc-a')!.sealed);
    expect(new TextEncoder().encode(JSON.stringify(opened)).length).toBeLessThanOrEqual(MOBILE_FEED_MAX_BYTES);
    expect(opened.done.length).toBeLessThan(400);
  });

  it('start は 60 秒ごとの安全網で書き直しを試み、stop の後は書かない', async () => {
    const { timers, pub, writes, setFeed } = setup();
    pub.start();
    await timers.advance(FEED_DEBOUNCE_MS);
    await settle(() => writes() === 1);
    setFeed(feedOf('会話 2'));
    await timers.advance(FEED_SAFETY_MS + FEED_DEBOUNCE_MS);
    await settle(() => writes() === 2);
    pub.stop();
    setFeed(feedOf('会話 3'));
    pub.nudge();
    await timers.advance(FEED_SAFETY_MS * 2);
    expect(writes()).toBe(2);
    expect(await pub.flushNow()).toBe('skipped');
    expect(timers.pendingCount()).toBe(0);
  });

  it('dropFeed は DELETE /m/feed を 1 回だけ呼び、Worker の素の行が消え、以後は書かない', async () => {
    const { timers, client, pub, writes } = setup();
    expect(await pub.flushNow()).toBe('written');
    expect(client.mobileFeeds.has('pc-a')).toBe(true);
    expect(await pub.dropFeed()).toBe(true);
    expect(client.mobileFeeds.has('pc-a')).toBe(false);
    expect(await pub.dropFeed()).toBe(true);
    expect(client.calls.filter((c) => c.method === 'deleteMobileFeed')).toHaveLength(1);
    // canWrite が真でも、消した後は書かない（nudge も flushNow も）。
    pub.nudge();
    await timers.advance(FEED_DEBOUNCE_MS + FEED_MIN_GAP_MS);
    expect(await pub.flushNow()).toBe('skipped');
    expect(writes()).toBe(1);
    expect(client.mobileFeeds.has('pc-a')).toBe(false);
  });

  it('dropFeed の後でも forget（新しいスマホが現れた）で書き直せる。もう一度消すこともできる', async () => {
    const { client, pub, writes } = setup();
    await pub.flushNow();
    await pub.dropFeed();
    pub.forget();
    expect(await pub.flushNow()).toBe('written');
    expect(writes()).toBe(2);
    expect(await pub.dropFeed()).toBe(true);
    expect(client.calls.filter((c) => c.method === 'deleteMobileFeed')).toHaveLength(2);
  });

  it('dropFeed は書き込みの途中を待ち、その後に消す（消した後に書き込みが残らない）', async () => {
    const { client, pub } = setup();
    const w = pub.flushNow();
    const d = pub.dropFeed();
    await w;
    expect(await d).toBe(true);
    expect(client.mobileFeeds.has('pc-a')).toBe(false);
  });

  it('dropFeed が倒れたら false を返して消した扱いにせず、次の呼び出しでやり直す', async () => {
    const { client, pub } = setup();
    await pub.flushNow();
    client.offline = true;
    expect(await pub.dropFeed()).toBe(false);
    client.offline = false;
    expect(client.mobileFeeds.has('pc-a')).toBe(true);
    expect(await pub.dropFeed()).toBe(true);
    expect(client.mobileFeeds.has('pc-a')).toBe(false);
  });

  it('消す口を知らない Worker（404）には何も消せないので、やり直さない', async () => {
    // 今の PC の下限（MIN_WORKER_COMPAT）は 9 なので、版 7 の Worker とはそもそも話さない。口の分岐だけを見るため、下限を下げる。
    const { client, pub } = setup({ minWorkerCompat: 0 });
    client.workerCompat = MOBILE_MIN_WORKER_COMPAT;
    expect(await pub.dropFeed()).toBe(true);
    expect(await pub.dropFeed()).toBe(true);
    expect(client.calls.filter((c) => c.method === 'deleteMobileFeed')).toHaveLength(1);
  });

  it('client が口を持たなければ dropFeed は false', async () => {
    const { client, pub } = setup();
    (client as { deleteMobileFeed?: unknown }).deleteMobileFeed = undefined;
    expect(await pub.dropFeed()).toBe(false);
  });
});

/** 実行中の会話の 1 行。status が waiting なら要対応（スマホの受信箱の「要対応」）。 */
const liveOf = (sessionId: string, status: MobileLiveItem['status'], o: Partial<MobileLiveItem> = {}): MobileLiveItem => ({
  sessionId, projectId: 'p1', projectName: 'project-a', title: `題 ${sessionId}`, accountId: 'primary', status, statusAt: 10, startedAt: 1,
  waiting: status === 'waiting' ? { kind: 'permission', text: 'Bash: ls' } : null, intent: null, rcUrl: null, ...o,
});
const withLive = (live: MobileLiveItem[], n = 0): MobileFeed => ({ ...feedOf(`会話 ${n}`), live });

describe('MobileFeedPublisher のスマホへの通知', () => {
  const notices = (s: ReturnType<typeof setup>) => s.client.notices;

  it('要対応に新しく入った会話があれば、素を書いたあとに通知を 1 回送る。中身はスマホ用の鍵で開ける', async () => {
    const s = setup();
    s.setFeed(withLive([liveOf('s1', 'busy')]));
    expect(await s.pub.flushNow()).toBe('written');
    s.setFeed(withLive([liveOf('s1', 'waiting')]));
    expect(await s.pub.flushNow()).toBe('written');
    expect(notices(s)).toHaveLength(1);
    const n = notices(s)[0]!;
    expect(n.epoch).toBe(1);
    expect(await openPhoneNotice(await mKey(), n.sealed)).toEqual({ title: '題 s1', pcName: 'PC A', sessionId: 's1', count: 1, deviceId: 'pc-a', kind: 'waiting', scene: 'permission', body: 'Bash: ls', project: 'project-a', showPc: false });
  });

  it('起動の直後の最初の書き込みでは、既に要対応だった会話を知らせない', async () => {
    const s = setup();
    s.setFeed(withLive([liveOf('s1', 'waiting')]));
    expect(await s.pub.flushNow()).toBe('written');
    expect(notices(s)).toHaveLength(0);
  });

  it('同じ会話が要対応のままなら送らない。要対応を出てまた入れば、もう 1 回送る', async () => {
    const s = setup();
    s.setFeed(withLive([]));
    await s.pub.flushNow();
    s.setFeed(withLive([liveOf('s1', 'waiting')], 1));
    await s.pub.flushNow();
    s.setFeed(withLive([liveOf('s1', 'waiting', { waiting: { kind: 'question', text: '次は?' } })], 2));
    expect(await s.pub.flushNow()).toBe('written');
    expect(notices(s)).toHaveLength(1);
    s.setFeed(withLive([liveOf('s1', 'busy')], 3));
    await s.pub.flushNow();
    s.setFeed(withLive([liveOf('s1', 'waiting')], 4));
    await s.pub.flushNow();
    expect(notices(s)).toHaveLength(2);
  });

  it('新しく入った会話が複数なら、1 回の通知に件数を入れ、題は先に待ち始めた会話のもの', async () => {
    const s = setup();
    s.setFeed(withLive([liveOf('s0', 'waiting')]));
    await s.pub.flushNow();
    s.setFeed(withLive([liveOf('s0', 'waiting'), liveOf('s2', 'waiting', { statusAt: 30 }), liveOf('s3', 'waiting', { statusAt: 20 }), liveOf('s4', 'idle')], 1));
    await s.pub.flushNow();
    expect(notices(s)).toHaveLength(1);
    expect(await openPhoneNotice(await mKey(), notices(s)[0]!.sealed)).toEqual({ title: '題 s3', pcName: 'PC A', sessionId: 's3', count: 2, deviceId: 'pc-a', kind: 'waiting', scene: 'permission', body: 'Bash: ls', project: 'project-a', showPc: false });
  });

  it('スマホが 1 台も無いときは送らない。後からスマホが現れても、その前から待っていた会話は鳴らさない', async () => {
    let phones = false;
    const s = setup({ hasPhones: () => phones });
    s.setFeed(withLive([]));
    await s.pub.flushNow();
    s.setFeed(withLive([liveOf('s1', 'waiting')], 1));
    expect(await s.pub.flushNow()).toBe('written');
    expect(notices(s)).toHaveLength(0);
    phones = true;
    s.setFeed(withLive([liveOf('s1', 'waiting')], 2));
    await s.pub.flushNow();
    expect(notices(s)).toHaveLength(0);
  });

  it('素の書き込みに失敗したら、その回の会話は次に書けたときに知らせる', async () => {
    const s = setup();
    s.setFeed(withLive([]));
    await s.pub.flushNow();
    s.setFeed(withLive([liveOf('s1', 'waiting')]));
    s.client.offline = true;
    await expect(s.pub.flushNow()).rejects.toBeInstanceOf(CloudError);
    s.client.offline = false;
    expect(await s.pub.flushNow()).toBe('written');
    expect(notices(s)).toHaveLength(1);
  });

  it('通知の失敗（口を知らない Worker の 404、上限の 429、倒れた要求）は捨て、素の書き手は止まらない', async () => {
    const s = setup();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      s.setFeed(withLive([]));
      await s.pub.flushNow();
      s.client.wire.noticeRoute = false;
      s.setFeed(withLive([liveOf('s1', 'waiting')]));
      expect(await s.pub.flushNow()).toBe('written');
      s.client.wire.noticeRoute = true;
      (s.client as { postNotice?: unknown }).postNotice = async () => { throw new CloudError(429, '{"error":"rate limited"}'); };
      s.setFeed(withLive([liveOf('s2', 'waiting')]));
      expect(await s.pub.flushNow()).toBe('written');
      (s.client as { postNotice?: unknown }).postNotice = async () => { throw new Error('秘密の題'); };
      s.setFeed(withLive([liveOf('s3', 'waiting')]));
      expect(await s.pub.flushNow()).toBe('written');
      expect(s.errors).toEqual([]);
      // 404 と 429 は記録しない。ほかの失敗は種類だけを 1 行残し、中身は出さない。
      expect(logged).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(logged.mock.calls)).not.toContain('秘密');
      // 書き手はその後も書く。
      s.setFeed(withLive([liveOf('s3', 'waiting')], 9));
      expect(await s.pub.flushNow()).toBe('written');
      expect(s.writes()).toBe(5);
    } finally {
      logged.mockRestore();
    }
  });

  it('client が通知の口を持たなければ送らずに書く', async () => {
    const s = setup();
    (s.client as { postNotice?: unknown }).postNotice = undefined;
    s.setFeed(withLive([]));
    await s.pub.flushNow();
    s.setFeed(withLive([liveOf('s1', 'waiting')]));
    expect(await s.pub.flushNow()).toBe('written');
    expect(notices(s)).toHaveLength(0);
  });
});

describe('MobileFeedPublisher の未読の通知（notify_user）', () => {
  const sent = async (s: ReturnType<typeof setup>) => Promise.all(s.client.notices.map(async (n) => openPhoneNotice(await mKey(), n.sealed)));

  it('間隔の定数', () => {
    expect(UNREAD_COALESCE_MS).toBe(3_000);
    expect(UNREAD_MAX_PER_BATCH).toBe(5);
  });

  it('1 通を kind unread で送る。題は会話の名前、本文は知らせの文。素の書き込みは要らない', async () => {
    const s = setup();
    s.pub.noticeUnread({ sessionId: 's1', title: '会話 A', text: 'テストが通りました' });
    await s.timers.advance(UNREAD_COALESCE_MS);
    await settle(() => s.client.notices.length === 1);
    expect(await sent(s)).toEqual([{ title: '会話 A', pcName: '', sessionId: 's1', count: 1, kind: 'unread', body: 'テストが通りました', deviceId: 'pc-a', showPc: false }]);
    expect(s.writes()).toBe(0);
  });

  it('同じ会話の続けての知らせは 1 通にまとめ、数と最後の文を入れる', async () => {
    const s = setup();
    s.pub.noticeUnread({ sessionId: 's1', title: '会話 A', text: '途中 1' });
    await s.timers.advance(1000);
    s.pub.noticeUnread({ sessionId: 's1', title: '会話 A', text: '途中 2' });
    await s.timers.advance(1000);
    s.pub.noticeUnread({ sessionId: 's1', title: '会話 A', text: '結果' });
    await s.timers.advance(UNREAD_COALESCE_MS);
    await settle(() => s.client.notices.length === 1);
    expect(await sent(s)).toMatchObject([{ sessionId: 's1', count: 3, kind: 'unread', body: '結果' }]);
  });

  it('別の会話は別の通知。1 回に UNREAD_MAX_PER_BATCH 通までで、超えた分は捨てる（Worker の 1 分 10 回の上限を守る）', async () => {
    const s = setup();
    for (let i = 0; i < 8; i++) s.pub.noticeUnread({ sessionId: `s${i}`, title: `会話 ${i}`, text: 'x' });
    await s.timers.advance(UNREAD_COALESCE_MS);
    await settle(() => s.client.notices.length === UNREAD_MAX_PER_BATCH);
    expect((await sent(s)).map((n) => n.sessionId)).toEqual(['s0', 's1', 's2', 's3', 's4']);
  });

  it('スマホが 1 台も無いときは送らない。失敗は捨てて記録に題と文を出さない', async () => {
    const none = setup({ hasPhones: () => false });
    none.pub.noticeUnread({ sessionId: 's1', title: 'a', text: 'x' });
    await none.timers.advance(UNREAD_COALESCE_MS);
    const bad = setup();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      (bad.client as { postNotice?: unknown }).postNotice = async () => { throw new Error('秘密の題'); };
      bad.pub.noticeUnread({ sessionId: 's1', title: 'a', text: 'x' });
      await bad.timers.advance(UNREAD_COALESCE_MS);
      await settle(() => logged.mock.calls.length > 0);
      expect(JSON.stringify(logged.mock.calls)).not.toContain('秘密');
    } finally {
      logged.mockRestore();
    }
    expect(none.client.notices).toHaveLength(0);
    expect(bad.errors).toHaveLength(0);
  });

  it('入力待ちの通知とは別に数える。止めた後は送らない', async () => {
    const s = setup();
    s.setFeed(withLive([]));
    await s.pub.flushNow();
    s.pub.noticeUnread({ sessionId: 's1', title: 'a', text: 'x' });
    s.setFeed(withLive([liveOf('s2', 'waiting')], 1));
    await s.pub.flushNow();
    expect(s.client.notices).toHaveLength(1);
    expect(await sent(s)).toMatchObject([{ sessionId: 's2', count: 1 }]);
    s.pub.stop();
    await s.timers.advance(UNREAD_COALESCE_MS);
    expect(s.client.notices).toHaveLength(1);
  });
});

describe('MobileFeedPublisher は利用者がこの PC の前にいる間、スマホへ送らない', () => {
  const sent = async (s: ReturnType<typeof setup>) => Promise.all(s.client.notices.map(async (n) => openPhoneNotice(await mKey(), n.sealed)));

  it('在席の間は、PC が OS の通知を出した未読と入力待ちを送らない。送る時点で見る', async () => {
    let here = true;
    const s = setup({ present: () => here });
    s.pub.noticeUnread({ sessionId: 's1', title: 'A', text: 'x', pcShows: true });
    await s.timers.advance(UNREAD_COALESCE_MS);
    s.setFeed(withLive([]));
    await s.pub.flushNow();
    s.setFeed(withLive([liveOf('s1', 'waiting')], 1));
    expect(await s.pub.flushNow()).toBe('written');
    expect(s.client.notices).toHaveLength(0);
    // 離れた後の新しい知らせは送る。
    here = false;
    s.pub.noticeUnread({ sessionId: 's2', title: 'B', text: 'y', pcShows: true });
    await s.timers.advance(UNREAD_COALESCE_MS);
    await settle(() => s.client.notices.length === 1);
    expect((await sent(s)).map((n) => n.sessionId)).toEqual(['s2']);
  });

  it('PC が OS の通知を出さなかった未読（その場面の OS の通知が切）は、在席でも送る', async () => {
    const s = setup({ present: () => true });
    s.pub.noticeUnread({ sessionId: 's1', title: 'A', text: 'x', pcShows: false });
    await s.timers.advance(UNREAD_COALESCE_MS);
    await settle(() => s.client.notices.length === 1);
  });

  it('在席の間に止めた未読は、離席に変わったとき、まだ未読なら送る。PC で読んだものは送らない', async () => {
    let here = true;
    const unread = new Set(['s1', 's2']);
    const s = setup({ present: () => here, stillUnread: (id) => unread.has(id) });
    s.pub.noticeUnread({ sessionId: 's1', title: 'A', text: '済みました', pcShows: true });
    s.pub.noticeUnread({ sessionId: 's2', title: 'B', text: '読んだ', pcShows: true });
    await s.timers.advance(UNREAD_COALESCE_MS);
    await s.timers.advance(10);
    expect(s.client.notices).toHaveLength(0);
    unread.delete('s2');
    here = false;
    s.pub.presenceLeft();
    await s.timers.advance(UNREAD_COALESCE_MS);
    await settle(() => s.client.notices.length === 1);
    await s.timers.advance(UNREAD_COALESCE_MS * 2);
    expect(await sent(s)).toMatchObject([{ sessionId: 's1', body: '済みました' }]);
  });

  it('在席の間に要対応に入った会話は覚えずに保留し、離席に変わったとき、まだ待っていれば 1 回送る', async () => {
    let here = true;
    const s = setup({ present: () => here });
    s.setFeed(withLive([]));
    await s.pub.flushNow();
    s.setFeed(withLive([liveOf('s1', 'waiting')], 1));
    await s.pub.flushNow();
    expect(s.client.notices).toHaveLength(0);
    here = false;
    s.pub.presenceLeft();
    await settle(() => s.client.notices.length === 1);
    expect(await sent(s)).toMatchObject([{ sessionId: 's1' }]);
    // 送った後は、同じ待ちで鳴らさない。
    s.setFeed(withLive([liveOf('s1', 'waiting')], 2));
    await s.pub.flushNow();
    expect(s.client.notices).toHaveLength(1);
  });

  it('在席の間に答えて待ちを抜けた会話は、離席に変わっても送らない', async () => {
    let here = true;
    const s = setup({ present: () => here });
    s.setFeed(withLive([]));
    await s.pub.flushNow();
    s.setFeed(withLive([liveOf('s1', 'waiting')], 1));
    await s.pub.flushNow();
    s.setFeed(withLive([liveOf('s1', 'busy')], 2));
    await s.pub.flushNow();
    here = false;
    s.pub.presenceLeft();
    await s.timers.advance(100);
    await s.pub.flushNow();
    expect(s.client.notices).toHaveLength(0);
  });

  it('スマホの tail が切れても在席のままなら保留を続け、離席に変わったら 1 回送る（両方の保留が効く）', async () => {
    let here = true;
    const phone = fakePhone(['s1']);
    const s = setup({ phoneViewing: phone, present: () => here });
    s.setFeed(withLive([]));
    await s.pub.flushNow();
    s.setFeed(withLive([liveOf('s1', 'waiting')], 1));
    await s.pub.flushNow();
    s.pub.noticeUnread({ sessionId: 's2', title: 'B', text: '済みました', pcShows: true });
    await s.timers.advance(UNREAD_COALESCE_MS);
    phone.leave('s1');
    await s.timers.advance(100);
    await s.pub.flushNow();
    expect(s.client.notices).toHaveLength(0);
    here = false;
    s.pub.presenceLeft();
    await s.timers.advance(UNREAD_COALESCE_MS);
    await settle(() => s.client.notices.length === 2);
    expect((await sent(s)).map((n) => n.sessionId).sort()).toEqual(['s1', 's2']);
  });
});

describe('MobileFeedPublisher は開いている会話に通知を送らない', () => {
  const sent = async (s: ReturnType<typeof setup>) => Promise.all(s.client.notices.map(async (n) => openPhoneNotice(await mKey(), n.sealed)));

  it('未読は、まとめの待ちが明けた時点で開いている会話の分を送らない（知らせた時点ではなく送る時点で見る）', async () => {
    const open = new Set<string>();
    const s = setup({ viewing: (id) => open.has(id) });
    s.pub.noticeUnread({ sessionId: 's1', title: 'A', text: 'x' });
    s.pub.noticeUnread({ sessionId: 's2', title: 'B', text: 'y' });
    open.add('s1');
    await s.timers.advance(UNREAD_COALESCE_MS);
    await settle(() => s.client.notices.length === 1);
    expect((await sent(s)).map((n) => n.sessionId)).toEqual(['s2']);
  });

  it('入力待ちは、開いている会話を除いて数え、題は残りの先頭の会話。全部開いていれば送らない。開いている会話も覚え直す', async () => {
    const open = new Set<string>(['s3']);
    const s = setup({ viewing: (id) => open.has(id) });
    s.setFeed(withLive([]));
    await s.pub.flushNow();
    s.setFeed(withLive([liveOf('s2', 'waiting', { statusAt: 30 }), liveOf('s3', 'waiting', { statusAt: 20 }), liveOf('s4', 'waiting', { statusAt: 40 })], 1));
    await s.pub.flushNow();
    expect(await sent(s)).toMatchObject([{ sessionId: 's2', count: 2 }]);
    // s3 は開いている間に要対応に入ったので、閉じた後も同じ待ちでは鳴らさない。
    open.clear();
    s.setFeed(withLive([liveOf('s2', 'waiting', { statusAt: 30 }), liveOf('s3', 'waiting', { statusAt: 20 }), liveOf('s4', 'waiting', { statusAt: 40 })], 2));
    await s.pub.flushNow();
    expect(s.client.notices).toHaveLength(1);
    open.add('s5');
    s.setFeed(withLive([liveOf('s5', 'waiting')], 3));
    await s.pub.flushNow();
    expect(s.client.notices).toHaveLength(1);
  });
});

describe('MobileFeedPublisher はスマホで開いている会話の通知を捨てずに保留する（tail が残っても、もう見ていないことがある）', () => {
  const sent = async (s: ReturnType<typeof setup>) => Promise.all(s.client.notices.map(async (n) => openPhoneNotice(await mKey(), n.sealed)));

  it('未読は、tail が切れたら判定し直して送る', async () => {
    const phone = fakePhone(['s1']);
    const s = setup({ phoneViewing: phone });
    s.pub.noticeUnread({ sessionId: 's1', title: 'A', text: '済みました' });
    await s.timers.advance(UNREAD_COALESCE_MS);
    await s.timers.advance(10);
    expect(s.client.notices).toHaveLength(0);
    phone.leave('s1');
    await s.timers.advance(UNREAD_COALESCE_MS);
    await settle(() => s.client.notices.length === 1);
    expect(await sent(s)).toMatchObject([{ sessionId: 's1', body: '済みました' }]);
  });

  it('保留の間に来た同じ会話の知らせとは 1 通にまとめ、最後の文を出す', async () => {
    const phone = fakePhone(['s1']);
    const s = setup({ phoneViewing: phone });
    s.pub.noticeUnread({ sessionId: 's1', title: 'A', text: '途中' });
    await s.timers.advance(UNREAD_COALESCE_MS);
    await s.timers.advance(10);
    s.pub.noticeUnread({ sessionId: 's1', title: 'A', text: '結果' });
    phone.leave('s1');
    await s.timers.advance(UNREAD_COALESCE_MS);
    await settle(() => s.client.notices.length === 1);
    await s.timers.advance(UNREAD_COALESCE_MS * 2);
    expect(await sent(s)).toMatchObject([{ sessionId: 's1', body: '結果', count: 2 }]);
  });

  it('入力待ちは lastWaiting に入れずに保留し、tail が切れて、まだ待っていれば 1 回送る', async () => {
    const phone = fakePhone(['s1']);
    const s = setup({ phoneViewing: phone });
    s.setFeed(withLive([]));
    await s.pub.flushNow();
    s.setFeed(withLive([liveOf('s1', 'waiting')], 1));
    await s.pub.flushNow();
    expect(s.client.notices).toHaveLength(0);
    // 開いている間に次の書き込みが来ても、保留のまま（二重に待たない）。
    s.setFeed(withLive([liveOf('s1', 'waiting')], 2));
    await s.pub.flushNow();
    expect(s.client.notices).toHaveLength(0);
    expect(phone.waiting('s1')).toBe(1);
    phone.leave('s1');
    await settle(() => s.client.notices.length === 1);
    expect(await sent(s)).toMatchObject([{ sessionId: 's1' }]);
    // 送った後は、同じ待ちで鳴らさない。
    s.setFeed(withLive([liveOf('s1', 'waiting')], 3));
    await s.pub.flushNow();
    expect(s.client.notices).toHaveLength(1);
  });

  it('入力待ちは、tail が切れる前に答えて待ちを抜けていれば送らない', async () => {
    const phone = fakePhone(['s1']);
    const s = setup({ phoneViewing: phone });
    s.setFeed(withLive([]));
    await s.pub.flushNow();
    s.setFeed(withLive([liveOf('s1', 'waiting')], 1));
    await s.pub.flushNow();
    s.setFeed(withLive([liveOf('s1', 'busy')], 2));
    await s.pub.flushNow();
    phone.leave('s1');
    await s.timers.advance(100);
    await s.pub.flushNow();
    expect(s.client.notices).toHaveLength(0);
  });
});

describe('MobileFeedPublisher の通知の文面の欄（場面・プロジェクト・PC の名前を出すか）', () => {
  const sent = async (s: ReturnType<typeof setup>) => Promise.all(s.client.notices.map(async (n) => openPhoneNotice(await mKey(), n.sealed)));

  it('未読は、最後の知らせの場面とプロジェクトを入れる。PC が 2 台以上なら showPc を真にする', async () => {
    const s = setup({ manyPcs: () => true });
    s.pub.noticeUnread({ sessionId: 's1', title: '会話 A', text: '途中', scene: 'progress', project: 'shopping' });
    s.pub.noticeUnread({ sessionId: 's1', title: '会話 A', text: '済みました', scene: 'done', project: 'shopping' });
    await s.timers.advance(UNREAD_COALESCE_MS);
    await settle(() => s.client.notices.length === 1);
    expect(await sent(s)).toMatchObject([{ kind: 'unread', body: '済みました', scene: 'done', project: 'shopping', showPc: true, count: 2 }]);
  });

  it('プロジェクトの名前が会話の名前と同じなら、プロジェクトを入れない', async () => {
    const s = setup();
    s.pub.noticeUnread({ sessionId: 's1', title: 'shopping', text: 'x', scene: 'ask', project: 'shopping' });
    await s.timers.advance(UNREAD_COALESCE_MS);
    await settle(() => s.client.notices.length === 1);
    const [n] = await sent(s);
    expect(n).toMatchObject({ scene: 'ask', showPc: false });
    expect(n && 'project' in n).toBe(false);
  });

  it('入力待ちは、問いなら場面 input と問いの文。文が無ければ body を付けない', async () => {
    const s = setup({ manyPcs: () => true });
    s.setFeed(withLive([]));
    await s.pub.flushNow();
    s.setFeed(withLive([liveOf('s1', 'waiting', { waiting: { kind: 'question', text: 'どちらの案で進めますか？' } })], 1));
    await s.pub.flushNow();
    s.setFeed(withLive([liveOf('s1', 'waiting', { waiting: { kind: 'question', text: 'どちらの案で進めますか？' } }), liveOf('s2', 'waiting', { waiting: { kind: 'other', text: '' } })], 2));
    await s.pub.flushNow();
    const [a, b] = await sent(s);
    expect(a).toMatchObject({ kind: 'waiting', scene: 'input', body: 'どちらの案で進めますか？', project: 'project-a', showPc: true });
    expect(b).toMatchObject({ kind: 'waiting', scene: 'input', sessionId: 's2' });
    expect(b && 'body' in b).toBe(false);
  });
});
