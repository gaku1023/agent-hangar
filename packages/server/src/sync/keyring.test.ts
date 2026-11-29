import { describe, expect, it } from 'vitest';
import { deriveEpochKeys, openPeerAnswer, sealPeerAnswer } from '@agent-hangar/shared';
import { testCloudConfig, testKey } from '../../test/cloudConfig.ts';
import { Keyring } from './keyring.ts';

describe('Keyring', () => {
  it('今の世代の鍵を引け、知らない世代には null を返す', async () => {
    const k = await Keyring.fromConfig(testCloudConfig());
    expect(k.current().epoch).toBe(1);
    expect(k.at(1)).toBe(k.current());
    expect(k.at(2)).toBeNull();
    expect(k.at(0)).toBeNull();
    expect(k.phoneKey()).toBeNull();
  });

  it('導いた鍵は shared の deriveEpochKeys と同じ', async () => {
    const k = await Keyring.fromConfig(testCloudConfig());
    const want = await deriveEpochKeys(1, testKey(3));
    expect(k.current().fileBytes).toEqual(want.fileBytes);
  });

  it('PC どうしの封を、書く世代が進んだ後も封が名乗る世代の鍵で開ける', async () => {
    const route = { requestId: 'r1', from: 'pc-a', to: 'pc-b' };
    const ans = { ok: true as const, sessionId: 's1', title: 't' };
    const old = await Keyring.fromConfig(testCloudConfig());
    const sealed = await sealPeerAnswer(old, route, ans);
    const k = await Keyring.fromConfig(testCloudConfig());
    await k.addEpochs({ epochs: { '1': testKey(3), '2': testKey(4) } });
    expect(k.current().epoch).toBe(2);
    expect(await openPeerAnswer(k, route, sealed)).toEqual(ans);
    expect((await sealPeerAnswer(k, route, ans)).startsWith('2.')).toBe(true);
  });

  it('addEpochs の後に at で引け、今の世代は一番新しいものに進む', async () => {
    const k = await Keyring.fromConfig(testCloudConfig());
    await k.addEpochs({ epochs: { '1': testKey(3), '2': testKey(4), '3': testKey(5) } });
    expect(k.at(2)?.epoch).toBe(2);
    expect(k.at(3)?.fileBytes).toEqual((await deriveEpochKeys(3, testKey(5))).fileBytes);
    expect(k.current().epoch).toBe(3);
    expect(k.toConfigPatch()).toEqual({ epochs: { '1': testKey(3), '2': testKey(4), '3': testKey(5) }, currentEpoch: 3, phoneKey: null });
  });

  it('この PC にある世代の鍵を別の値で書き換えない', async () => {
    // keybox は署名を持たないので、この PC にある世代の鍵を差し替える一覧は信じない。
    const k = await Keyring.fromConfig(testCloudConfig());
    const before = k.at(1);
    await k.addEpochs({ epochs: { '1': testKey(7) } });
    expect(k.at(1)).toBe(before);
    expect(k.toConfigPatch().epochs).toEqual({ '1': testKey(3) });
  });

  it('古い世代だけの一覧では今の世代を戻さない', async () => {
    const k = await Keyring.fromConfig(testCloudConfig({ epochs: { '2': testKey(4) }, currentEpoch: 2 }));
    await k.addEpochs({ epochs: { '1': testKey(3) } });
    expect(k.current().epoch).toBe(2);
    expect(k.at(1)?.epoch).toBe(1);
  });

  it('スマホ用の鍵を持ち、cloud.json の形で返す', async () => {
    const k = await Keyring.fromConfig(testCloudConfig({ phoneKey: { epoch: 1, key: testKey(9) } }));
    expect(k.phoneKey()?.epoch).toBe(1);
    expect(k.phoneKey()?.key.algorithm.name).toBe('AES-GCM');
    await k.setPhoneKey({ epoch: 2, key: testKey(10) });
    expect(k.phoneKey()?.epoch).toBe(2);
    expect(k.toConfigPatch().phoneKey).toEqual({ epoch: 2, key: testKey(10) });
    await k.setPhoneKey(null);
    expect(k.phoneKey()).toBeNull();
    expect(k.toConfigPatch().phoneKey).toBeNull();
  });

  it('今の世代の鍵が無い設定からは作らない', async () => {
    await expect(Keyring.fromConfig(testCloudConfig({ currentEpoch: 2 }))).rejects.toThrow();
  });

  it('addPending は今の世代を進めず、useEpoch で切り替え、dropEpoch は今の世代を落とさない', async () => {
    const k = await Keyring.fromConfig(testCloudConfig());
    await k.addPending(2, testKey(9));
    expect(k.at(2)?.epoch).toBe(2);
    expect(k.current().epoch).toBe(1);
    expect(k.toConfigPatch()).toMatchObject({ epochs: { '1': testKey(3), '2': testKey(9) }, currentEpoch: 1 });
    // 同じ値なら何もせず、別の値では差し替えない。
    await k.addPending(2, testKey(9));
    await expect(k.addPending(2, testKey(10))).rejects.toThrow();
    k.useEpoch(2);
    expect(k.current().epoch).toBe(2);
    expect(() => k.useEpoch(5)).toThrow();
    expect(() => k.dropEpoch(2)).toThrow();
    k.useEpoch(1);
    k.dropEpoch(2);
    expect(k.at(2)).toBeNull();
    expect(k.toConfigPatch().epochs).toEqual({ '1': testKey(3) });
  });
});
