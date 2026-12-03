import { describe, expect, it } from 'vitest';
import { COMPAT_HEADER, COMPAT_VERSION, CONFIG_BUNDLE_MIN_WORKER_COMPAT, DEVICE_ADMIN_MIN_WORKER_COMPAT, EVENT_INBOX_MIN_WORKER_COMPAT, MOBILE_BELL_MIN_WORKER_COMPAT, MOBILE_MIN_WORKER_COMPAT, PEER_CHAT_MIN_WORKER_COMPAT, PEER_LAUNCH_MIN_WORKER_COMPAT, PHONE_CHAT_IMAGES_MIN_WORKER_COMPAT, PHONE_CHAT_MIN_WORKER_COMPAT, TAKEOVER_MIN_WORKER_COMPAT, compatHeaders, compatRefusalBody, parseCompat, readCompatRefusal } from './compat.ts';
import * as shared from './index.ts';

describe('互換の版番号', () => {
  it('版は整数で（いまは 14。スマホの会話の送信に画像を添える版）、見出しは小文字の x-hangar-compat で運ぶ', () => {
    expect(COMPAT_VERSION).toBe(14);
    expect(PHONE_CHAT_MIN_WORKER_COMPAT).toBe(13);
    expect(PHONE_CHAT_IMAGES_MIN_WORKER_COMPAT).toBe(14);
    expect(COMPAT_VERSION).toBeGreaterThanOrEqual(DEVICE_ADMIN_MIN_WORKER_COMPAT);
    expect(Number.isSafeInteger(COMPAT_VERSION)).toBe(true);
    expect(COMPAT_VERSION).toBeGreaterThanOrEqual(CONFIG_BUNDLE_MIN_WORKER_COMPAT);
    expect(COMPAT_HEADER).toBe('x-hangar-compat');
    expect(compatHeaders()).toEqual({ 'x-hangar-compat': '14' });
  });

  it('版 12 は受け箱の口を知る Worker の版', () => {
    expect(COMPAT_VERSION).toBeGreaterThanOrEqual(12);
    expect(EVENT_INBOX_MIN_WORKER_COMPAT).toBe(12);
    expect(shared.EVENT_INBOX_MIN_WORKER_COMPAT).toBe(12);
  });

  it('版 10 は PC どうしの頼みの口を知る Worker の版', () => {
    expect(COMPAT_VERSION).toBeGreaterThanOrEqual(10);
    expect(PEER_LAUNCH_MIN_WORKER_COMPAT).toBe(10);
    expect(shared.PEER_LAUNCH_MIN_WORKER_COMPAT).toBe(10);
    expect(PEER_CHAT_MIN_WORKER_COMPAT).toBe(11);
    expect(shared.PEER_CHAT_MIN_WORKER_COMPAT).toBe(11);
  });

  it('版 8 は常時接続と画像を知る Worker の版', () => {
    expect(COMPAT_VERSION).toBeGreaterThanOrEqual(8);
    expect(MOBILE_BELL_MIN_WORKER_COMPAT).toBe(8);
    expect(shared.MOBILE_BELL_MIN_WORKER_COMPAT).toBe(8);
  });


  it('版 7 はスマホ向けの口を知る Worker の版', () => {
    expect(COMPAT_VERSION).toBeGreaterThanOrEqual(7);
    expect(MOBILE_MIN_WORKER_COMPAT).toBe(7);
    expect(shared.MOBILE_MIN_WORKER_COMPAT).toBe(7);
  });

  it('版 6 は引き継ぎの表を知る Worker の版', () => {
    expect(COMPAT_VERSION).toBeGreaterThanOrEqual(6);
    expect(TAKEOVER_MIN_WORKER_COMPAT).toBe(6);
    expect(shared.TAKEOVER_MIN_WORKER_COMPAT).toBe(6);
  });

  it('パッケージの入口から取れる', () => {
    expect(shared.COMPAT_VERSION).toBe(COMPAT_VERSION);
    expect(shared.parseCompat).toBe(parseCompat);
    expect(shared.readCompatRefusal).toBe(readCompatRefusal);
  });

  it('接続先が名乗った版を整数で読む', () => {
    expect(parseCompat('1')).toBe(1);
    expect(parseCompat('12')).toBe(12);
    expect(parseCompat(' 3 ')).toBe(3);
  });

  it('見出しの無い接続先と、整数として読めない値は版 0 として読む', () => {
    for (const v of [null, undefined, '', 'abc', '-1', '1.5', '1e3', '0x10', '99999999999999999999']) {
      expect(parseCompat(v), String(v)).toBe(0);
    }
  });

  it('426 の本文は下限と Worker の版を運び、端末はそこから下限を読む', () => {
    expect(compatRefusalBody(2)).toEqual({ error: 'upgrade required', minCompat: 2, compat: COMPAT_VERSION });
    expect(readCompatRefusal(JSON.stringify(compatRefusalBody(2)))).toBe(2);
    expect(readCompatRefusal(JSON.stringify(compatRefusalBody(0)))).toBe(0);
  });

  it('形の違う本文からは下限を読まない（例外も投げない）', () => {
    for (const t of ['', 'nonsense', 'null', '{"error":"gone","minCompat":1}', '{"error":"upgrade required"}', '{"error":"upgrade required","minCompat":-1}', '{"error":"upgrade required","minCompat":"2"}', '{"error":"upgrade required","minCompat":1.5}']) {
      expect(readCompatRefusal(t), t).toBeNull();
    }
  });
});
