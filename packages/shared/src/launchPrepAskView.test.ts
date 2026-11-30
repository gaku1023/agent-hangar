import { describe, expect, it } from 'vitest';
import { translator } from './i18n/t.ts';
import { launchPrepAskItems } from './launchPrepAskView.ts';
import type { LaunchPrepAsk } from './launchPrep.ts';

const t = translator('ja');
const inst = (instanceId: string, model: string) => ({ instanceId, model, context: 65536 }) as never;

describe('準備の問いの見出しと答え', () => {
  it('手で載せたモデルが求めたモデルだけなら再ロードで、外す instance を全部送る', () => {
    const a: LaunchPrepAsk = { kind: 'unload-manual', model: 'm1', want: 131072, blocking: [inst('i1', 'm1'), inst('i2', 'm1')] };
    const v = launchPrepAskItems(a, t);
    expect(v.choices.map((c) => c.id)).toEqual(['unload', 'skip']);
    expect(v.choices[0]).toMatchObject({ choice: { unload: ['i1', 'i2'] }, primary: true });
    expect(v.choices[1]).toMatchObject({ choice: { skip: true }, primary: false });
  });
  it('別のモデルがあればアンロードを聞く', () => {
    const a: LaunchPrepAsk = { kind: 'unload-manual', model: 'm1', want: 131072, blocking: [inst('i1', 'other')] };
    expect(launchPrepAskItems(a, t).title).toContain('other');
  });
  it('メモリの問いは、provider の付く suggestRef のときだけ 1 モデルに寄せる答えを出す', () => {
    const base = { kind: 'memory' as const, models: [{ model: 'a', uses: ['$session'], sizeBytes: 2 ** 30 }], totalBytes: 2 ** 31, limitBytes: 2 ** 30, suggest: 'a' };
    expect(launchPrepAskItems({ ...base, suggestRef: 'p/a' }, t).choices).toEqual([expect.objectContaining({ id: 'single', choice: { singleModel: 'p/a' }, primary: true }), expect.objectContaining({ id: 'skip' })]);
    expect(launchPrepAskItems({ ...base, suggestRef: 'a' }, t).choices.map((c) => c.id)).toEqual(['skip']);
  });
});
