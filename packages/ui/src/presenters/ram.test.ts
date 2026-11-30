import { describe, expect, it } from 'vitest';
import { BYTES_PER_GB, translator, type RamItem, type RamSnapshot } from '@agent-hangar/shared';
import { presentRam, ramTocState } from './ram.ts';

const t = translator('ja');
const GB = BYTES_PER_GB;
const NOW = 1_000_000_000_000;
const item = (over: Partial<RamItem> & Pick<RamItem, 'id' | 'name'>): RamItem => ({ kind: 'lmstudio', source: 'LM Studio', bytes: GB, owned: true, busy: false, lastUsedAt: NOW - 3 * 60_000, ...over });
const snap = (items: RamItem[], limitBytes: number | null = null, physicalGb = 64): RamSnapshot => ({ physicalBytes: physicalGb * GB, limitBytes, items, at: NOW });

const items = [
  item({ id: 'translate', kind: 'translate', name: '翻訳（plamo-translate）', source: 'MLX', bytes: 2.6 * GB }),
  item({ id: 'lmstudio:a', name: 'qwen3.8-27b', bytes: 16 * GB, busy: true }),
  item({ id: 'engine:vv', kind: 'engine', name: 'VOICEVOX', source: 'エンジン', bytes: 1.4 * GB, owned: false, lastUsedAt: null }),
  item({ id: 'lmstudio:b', name: 'gemma-4-12b', bytes: 8.2 * GB, owned: false, lastUsedAt: null }),
];

describe('目次の 2 行目', () => {
  it('上限なしは合計だけ、上限ありは「合計 / 上限」で、数字だけを言う', () => {
    expect(ramTocState(snap(items), null, t)).toEqual({ state: '28.2 GB', tone: 'default' });
    expect(ramTocState(snap(items), 32, t)).toEqual({ state: '28.2 GB / 32 GB', tone: 'default' });
  });
  it('超過のときは警告の色にする', () => {
    expect(ramTocState(snap(items), 24, t)).toEqual({ state: '28.2 GB / 24 GB', tone: 'warn' });
  });
  it('まだ取れていないときは「確認中」', () => {
    expect(ramTocState(null, null, t)).toEqual({ state: '確認中', tone: 'default' });
  });
});

describe('節の中身', () => {
  it('取れていなければ null', () => {
    expect(presentRam(null, null, t, NOW)).toBeNull();
  });
  it('合計、物理メモリ、超過を持つ', () => {
    const p = presentRam(snap(items), 32, t, NOW)!;
    expect(p.total).toBe(28.2);
    expect(p.physicalGb).toBe(64);
    expect(p.over).toBe(false);
    expect(presentRam(snap(items), 24, t, NOW)!.over).toBe(true);
    expect(presentRam(snap(items), null, t, NOW)!.over).toBe(false);
  });
  it('行は hangar の分と外の分の 2 段に分け、元の並びを保つ', () => {
    const p = presentRam(snap(items), null, t, NOW)!;
    expect(p.own.map((r) => r.id)).toEqual(['translate', 'lmstudio:a']);
    expect(p.ext.map((r) => r.id)).toEqual(['engine:vv', 'lmstudio:b']);
  });
  it('操作は LM Studio が「アンロード」、ほかの hangar の行が「停止」、外の行は無し', () => {
    const p = presentRam(snap(items), null, t, NOW)!;
    expect(p.own.map((r) => r.action?.label ?? null)).toEqual(['停止', 'アンロード']);
    expect(p.ext.map((r) => r.action)).toEqual([null, null]);
  });
  it('使用中の行は操作を押せず、2 行目に「使用中」を出す', () => {
    const p = presentRam(snap(items), null, t, NOW)!;
    expect(p.own[1]!.action!.disabled).toBe(true);
    expect(p.own[1]!.sub).toEqual({ source: 'LM Studio', busy: '使用中', ago: null });
    expect(p.own[0]!.action!.disabled).toBe(false);
  });
  it('2 行目は由来と「n 分前」、外の行は由来だけ', () => {
    const p = presentRam(snap(items), null, t, NOW)!;
    expect(p.own[0]!.sub).toEqual({ source: 'MLX', busy: null, ago: '3 分前' });
    expect(p.ext[0]!.sub).toEqual({ source: 'エンジン', busy: null, ago: null });
  });
  it('大きさは小数 1 桁の GB', () => {
    const p = presentRam(snap(items), null, t, NOW)!;
    expect(p.own.map((r) => r.size)).toEqual(['2.6 GB', '16.0 GB']);
  });
  it('バーは hangar の分が先で、幅は物理メモリに対する割合。色は青の濃淡を順に、外の分は色を持たない', () => {
    const p = presentRam(snap(items), null, t, NOW)!;
    expect(p.segments.map((s) => s.id)).toEqual(['translate', 'lmstudio:a', 'engine:vv', 'lmstudio:b']);
    expect(p.segments[0]!.widthPct).toBeCloseTo((2.6 / 64) * 100, 5);
    expect(p.segments.map((s) => s.color)).toEqual(['var(--seg-1)', 'var(--seg-2)', null, null]);
    expect(p.own.map((r) => r.color)).toEqual(['var(--seg-1)', 'var(--seg-2)']);
  });
  it('バーの幅の合計は 100 を超えない', () => {
    const p = presentRam(snap([item({ id: 'x', name: 'x', bytes: 80 * GB })]), null, t, NOW)!;
    expect(p.segments[0]!.widthPct).toBe(100);
  });
  it('上限の線の位置と、スライダーの範囲（2 GB 刻み、4 から物理メモリ）', () => {
    const p = presentRam(snap(items), 32, t, NOW)!;
    expect(p.limit).toEqual({ gb: 32, pct: 50, min: 4, max: 64, step: 2 });
    expect(presentRam(snap(items), null, t, NOW)!.limit).toBeNull();
  });
  it('上限なしのとき、上限の行は「なし」でスイッチは切、入のときは「32 GB」', () => {
    expect(presentRam(snap(items), null, t, NOW)!.limitRow).toEqual({ value: 'なし', on: false });
    expect(presentRam(snap(items), 32, t, NOW)!.limitRow).toEqual({ value: '32 GB', on: true });
  });
});
