import { describe, expect, it } from 'vitest';
import { PHONE_NOTICE_ID_MAX, PHONE_NOTICE_PROJECT_MAX, PHONE_NOTICE_SCENES, PHONE_NOTICE_SEALED_MAX, PHONE_NOTICE_TEXT_MAX, type PhoneNotice } from './mobile.ts';
import { MobileOpenError, aadPhoneNotice, importMobileKey, openPhoneNotice, phoneNoticeEpoch, seal, sealPhoneNotice } from './mobileCrypto.ts';
import * as shared from './index.ts';

/** 試験のスマホ用の鍵 M。n で埋めた 32 バイトなので、値ごとに見分けられる。 */
const keyBytes = (n: number): Uint8Array => new Uint8Array(32).fill(n);

const notice: PhoneNotice = { title: '会話 1', pcName: 'pc-a', sessionId: 'sess-1', count: 1 };

describe('スマホの通知の封じ（sealPhoneNotice / openPhoneNotice）', () => {
  it('取り出せない CryptoKey で封じて開くと元に戻る', async () => {
    const key = await importMobileKey(keyBytes(1));
    const sealed = await sealPhoneNotice(key, 3, notice);
    expect(sealed).toMatch(/^3\.[A-Za-z0-9_-]+$/);
    expect(await openPhoneNotice(key, sealed)).toEqual(notice);
  });

  it('宛先の PC の ID（deviceId）を任意で運ぶ。無いもの（古い PC）は無いまま開け、長すぎる ID や文字列でない ID は封じない', async () => {
    const key = await importMobileKey(keyBytes(1));
    expect(await openPhoneNotice(key, await sealPhoneNotice(key, 1, { ...notice, deviceId: 'pc-a-id' }))).toEqual({ ...notice, deviceId: 'pc-a-id' });
    expect(await openPhoneNotice(key, await sealPhoneNotice(key, 1, notice))).toEqual(notice);
    await expect(sealPhoneNotice(key, 1, { ...notice, deviceId: 'x'.repeat(200) })).rejects.toThrow(TypeError);
    await expect(sealPhoneNotice(key, 1, { ...notice, deviceId: 3 as unknown as string })).rejects.toThrow(TypeError);
  });

  it('生の 32 バイトの鍵でも封じて開ける。CryptoKey と生の鍵は互いに開ける', async () => {
    const raw = keyBytes(2);
    const key = await importMobileKey(raw);
    expect(await openPhoneNotice(key, await sealPhoneNotice(raw, 1, notice))).toEqual(notice);
    expect(await openPhoneNotice(raw, await sealPhoneNotice(key, 1, notice))).toEqual(notice);
  });

  it('封じた文字列の頭に世代があり、phoneNoticeEpoch で読める', async () => {
    const sealed = await sealPhoneNotice(keyBytes(1), 12, notice);
    expect(phoneNoticeEpoch(sealed)).toBe(12);
    for (const bad of ['', 'abc', '0.abc', '-1.abc', '1.', '1.a b', 'x.abc', '01.abc', 1 as unknown as string]) expect(phoneNoticeEpoch(bad)).toBeNull();
  });

  it('別の鍵では開けない', async () => {
    const sealed = await sealPhoneNotice(keyBytes(1), 1, notice);
    await expect(openPhoneNotice(keyBytes(2), sealed)).rejects.toBeInstanceOf(MobileOpenError);
  });

  it('世代を書き換えると開けない（AAD に世代が入る）', async () => {
    const sealed = await sealPhoneNotice(keyBytes(1), 1, notice);
    await expect(openPhoneNotice(keyBytes(1), `2${sealed.slice(1)}`)).rejects.toBeInstanceOf(MobileOpenError);
  });

  it('受信箱の素など別の用途の封じは開けない', async () => {
    const key = await importMobileKey(keyBytes(1));
    const other = await seal(key, 'feed:pc-a', notice);
    await expect(openPhoneNotice(key, `1.${other}`)).rejects.toBeInstanceOf(MobileOpenError);
    expect(aadPhoneNotice(4)).toBe('["phone-notice",4]');
  });

  it('壊れた文字列と、形の違う中身は MobileOpenError', async () => {
    const key = await importMobileKey(keyBytes(1));
    for (const bad of ['', 'x', '1.', '1.abc', 'nope.abcdabcdabcdabcdabcdabcdabcdabcd']) await expect(openPhoneNotice(key, bad)).rejects.toBeInstanceOf(MobileOpenError);
    const wrongShape = `1.${await seal(key, aadPhoneNotice(1), { title: 1, pcName: 'pc-a', sessionId: 's', count: 1 })}`;
    await expect(openPhoneNotice(key, wrongShape)).rejects.toBeInstanceOf(MobileOpenError);
    const zero = `1.${await seal(key, aadPhoneNotice(1), { ...notice, count: 0 })}`;
    await expect(openPhoneNotice(key, zero)).rejects.toBeInstanceOf(MobileOpenError);
  });

  it('長い題と PC の名前は PHONE_NOTICE_TEXT_MAX 字で切り、封じた文字列は上限に収まる', async () => {
    const long = { title: 'あ'.repeat(5000), pcName: 'い'.repeat(5000), sessionId: 's'.repeat(64), count: 3 };
    const sealed = await sealPhoneNotice(keyBytes(1), 1, long);
    expect(sealed.length).toBeLessThanOrEqual(PHONE_NOTICE_SEALED_MAX);
    const back = await openPhoneNotice(keyBytes(1), sealed);
    expect([...back.title]).toHaveLength(PHONE_NOTICE_TEXT_MAX);
    expect([...back.pcName]).toHaveLength(PHONE_NOTICE_TEXT_MAX);
    expect(back.count).toBe(3);
  });

  it('全部の欄を最大の字数（4 バイト文字）にしても、封じた文字列は上限に収まる', async () => {
    const wide = '😀'.repeat(5000);
    const full: PhoneNotice = {
      title: wide, pcName: wide, body: wide, project: wide,
      sessionId: 's'.repeat(PHONE_NOTICE_ID_MAX), deviceId: 'd'.repeat(PHONE_NOTICE_ID_MAX),
      count: Number.MAX_SAFE_INTEGER, kind: 'waiting', scene: 'permission', showPc: true,
    };
    const sealed = await sealPhoneNotice(keyBytes(1), 999_999_999, full);
    expect(sealed.length).toBeLessThanOrEqual(PHONE_NOTICE_SEALED_MAX);
    const back = await openPhoneNotice(keyBytes(1), sealed);
    for (const k of ['title', 'pcName', 'body'] as const) expect([...(back[k] ?? '')]).toHaveLength(PHONE_NOTICE_TEXT_MAX);
    expect([...(back.project ?? '')]).toHaveLength(PHONE_NOTICE_PROJECT_MAX);
  });

  it('形の違う通知と世代は封じる前に TypeError', async () => {
    await expect(sealPhoneNotice(keyBytes(1), 0, notice)).rejects.toBeInstanceOf(TypeError);
    await expect(sealPhoneNotice(keyBytes(1), 1, { ...notice, count: 0 })).rejects.toBeInstanceOf(TypeError);
    await expect(sealPhoneNotice(new Uint8Array(16), 1, notice)).rejects.toBeInstanceOf(TypeError);
  });

  it('shared の入口から取れる', () => {
    expect(shared.sealPhoneNotice).toBe(sealPhoneNotice);
    expect(shared.openPhoneNotice).toBe(openPhoneNotice);
    expect(shared.phoneNoticeEpoch).toBe(phoneNoticeEpoch);
  });
});

describe('スマホの通知の kind と body（未読）', () => {
  it('kind と body をコピーして開ける。body は PHONE_NOTICE_TEXT_MAX 字で切る', async () => {
    const key = keyBytes(1);
    const long = 'あ'.repeat(PHONE_NOTICE_TEXT_MAX + 50);
    const back = await openPhoneNotice(key, await sealPhoneNotice(key, 1, { ...notice, kind: 'unread', body: long }));
    expect(back).toEqual({ ...notice, kind: 'unread', body: 'あ'.repeat(PHONE_NOTICE_TEXT_MAX) });
  });

  it('kind も body も無い古い形は、欄を足さずに戻る', async () => {
    const key = keyBytes(1);
    const back = await openPhoneNotice(key, await sealPhoneNotice(key, 1, notice));
    expect(back).toEqual(notice);
    expect('kind' in back).toBe(false);
  });

  it('知らない kind は封じない', async () => {
    await expect(sealPhoneNotice(keyBytes(1), 1, { ...notice, kind: 'x' as never })).rejects.toBeInstanceOf(TypeError);
  });
});

describe('スマホの通知の場面・プロジェクト・PC の名前を出すか', () => {
  it('scene、project、showPc をそのまま開ける。project は PHONE_NOTICE_PROJECT_MAX 字で切る', async () => {
    const key = keyBytes(1);
    const long = 'p'.repeat(PHONE_NOTICE_PROJECT_MAX + 5);
    for (const scene of PHONE_NOTICE_SCENES) {
      const back = await openPhoneNotice(key, await sealPhoneNotice(key, 1, { ...notice, scene, project: long, showPc: true }));
      expect(back).toEqual({ ...notice, scene, project: 'p'.repeat(PHONE_NOTICE_PROJECT_MAX), showPc: true });
    }
  });

  it('知らない場面と、形の違う project・showPc は封じない', async () => {
    await expect(sealPhoneNotice(keyBytes(1), 1, { ...notice, scene: 'x' as never })).rejects.toBeInstanceOf(TypeError);
    await expect(sealPhoneNotice(keyBytes(1), 1, { ...notice, project: 1 as never })).rejects.toBeInstanceOf(TypeError);
    await expect(sealPhoneNotice(keyBytes(1), 1, { ...notice, showPc: 'yes' as never })).rejects.toBeInstanceOf(TypeError);
  });

  it('開くとき、知らない場面と形の違う欄は捨てる', async () => {
    const key = keyBytes(1);
    const sealed = `1.${await seal(await importMobileKey(key), aadPhoneNotice(1), { ...notice, scene: 'x', project: 3, showPc: 'yes' })}`;
    expect(await openPhoneNotice(key, sealed)).toEqual(notice);
  });
});
