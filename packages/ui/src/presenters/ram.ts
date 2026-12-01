import { BYTES_PER_GB, type RamItem, type RamSnapshot, type Translate } from '@agent-hangar/shared';
import { relativeTime } from './format.ts';

/** 上限のスライダーの範囲（GB）。刻みは 2 GB で、下限は 4 GB から物理メモリまで。 */
export const RAM_LIMIT_MIN_GB = 4;
export const RAM_LIMIT_STEP_GB = 2;

/** hangar の分の色（青の濃淡）。外の分は色を持たず、灰の斜線にする（tokens.css の --seg-*）。 */
const OWN_COLORS = ['var(--seg-1)', 'var(--seg-2)', 'var(--seg-3)'] as const;

export type RamRowProps = {
  id: string;
  name: string;
  /** 2 行目。外の行は由来だけで、hangar の行は使用中か最後に使った時刻が付く。 */
  sub: { source: string; busy: string | null; ago: string | null };
  size: string;
  /** 色の点。外の行は null で、灰の斜線にする。 */
  color: string | null;
  /** 操作。外の行は無し。使用中は押せない。 */
  action: { label: string; disabled: boolean } | null;
};

export type RamSegmentProps = { id: string; widthPct: number; color: string | null };

export type RamSectionProps = {
  /** 合計（GB、小数 1 桁）。 */
  total: number;
  physicalGb: number;
  limitGb: number | null;
  over: boolean;
  segments: RamSegmentProps[];
  own: RamRowProps[];
  ext: RamRowProps[];
  /** 上限の線の位置とスライダーの範囲。上限なしは null。 */
  limit: { gb: number; pct: number; min: number; max: number; step: number } | null;
  /** 上限の行の値と、スイッチの入切。 */
  limitRow: { value: string; on: boolean };
  /** 上限を入れるときの初めの値（GB）。物理メモリの半分を 2 GB 刻みに丸める。 */
  limitDefault: number;
};

const toGb = (bytes: number): number => Math.round((bytes / BYTES_PER_GB) * 10) / 10;
const gbText = (t: Translate, gb: number): string => t('settings.ram.gb', { n: gb.toFixed(1) });
const limitText = (t: Translate, gb: number): string => t('settings.ram.gb', { n: gb });
const totalBytes = (items: RamItem[]): number => items.reduce((n, i) => n + i.bytes, 0);

/** 目次の 2 行目。数字だけを言う。上限があって合計が超えていれば警告の色。 */
export function ramTocState(snap: RamSnapshot | null, limitGb: number | null, t: Translate): { state: string; tone: 'default' | 'warn' } {
  if (snap === null) return { state: t('settings.toc.checking'), tone: 'default' };
  const total = gbText(t, toGb(totalBytes(snap.items)));
  if (limitGb === null) return { state: total, tone: 'default' };
  return { state: t('settings.ram.toc', { total, limit: limitText(t, limitGb) }), tone: totalBytes(snap.items) > limitGb * BYTES_PER_GB ? 'warn' : 'default' };
}

/** RAM の節の中身。取れていなければ null。 */
export function presentRam(snap: RamSnapshot | null, limitGb: number | null, t: Translate, now: number): RamSectionProps | null {
  if (snap === null) return null;
  const physicalGb = Math.max(1, Math.floor(snap.physicalBytes / BYTES_PER_GB));
  const own = snap.items.filter((i) => i.owned);
  const ext = snap.items.filter((i) => !i.owned);
  const colorOf = (i: RamItem): string | null => (i.owned ? OWN_COLORS[own.indexOf(i) % OWN_COLORS.length]! : null);
  const row = (i: RamItem): RamRowProps => ({
    id: i.id,
    name: i.name,
    sub: {
      source: i.source,
      busy: i.owned && i.busy ? t('settings.ram.busy') : null,
      ago: i.owned && !i.busy && i.lastUsedAt !== null ? relativeTime(t, i.lastUsedAt, now) : null,
    },
    size: gbText(t, toGb(i.bytes)),
    color: colorOf(i),
    action: i.owned ? { label: t(i.kind === 'lmstudio' ? 'settings.ram.unload' : 'settings.ram.stop'), disabled: i.busy } : null,
  });
  // バーの幅は物理メモリに対する割合。合わせて 100% を超えないよう、残りの幅で切る。
  let used = 0;
  const segments = [...own, ...ext].map((i): RamSegmentProps => {
    const widthPct = Math.max(0, Math.min((i.bytes / snap.physicalBytes) * 100, 100 - used));
    used += widthPct;
    return { id: i.id, widthPct, color: colorOf(i) };
  });
  const max = Math.max(RAM_LIMIT_MIN_GB, physicalGb);
  const total = toGb(totalBytes(snap.items));
  return {
    total,
    physicalGb,
    limitGb,
    over: limitGb !== null && totalBytes(snap.items) > limitGb * BYTES_PER_GB,
    segments,
    own: own.map(row),
    ext: ext.map(row),
    limit: limitGb === null ? null : { gb: limitGb, pct: Math.min(100, (limitGb / physicalGb) * 100), min: RAM_LIMIT_MIN_GB, max, step: RAM_LIMIT_STEP_GB },
    limitRow: { value: limitGb === null ? t('settings.ram.limit.none') : limitText(t, limitGb), on: limitGb !== null },
    limitDefault: Math.min(max, Math.max(RAM_LIMIT_MIN_GB, Math.round(physicalGb / 2 / RAM_LIMIT_STEP_GB) * RAM_LIMIT_STEP_GB)),
  };
}
