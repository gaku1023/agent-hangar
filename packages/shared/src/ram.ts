/**
 * RAM の使用量と上限（docs/design.md「RAM」）。
 * hangar が起動したもの（owned）と、外のもの（手でロードしたモデル、音声のエンジン）を同じ形の項目で並べる。
 */

export type RamItemKind = 'translate' | 'lmstudio' | 'voice' | 'engine';

export type RamItem = {
  /** 止める口（POST /api/ram/stop）に渡す印。translate、voice、lmstudio:<instance>、engine:<名前>。 */
  id: string;
  kind: RamItemKind;
  name: string;
  /** 由来の名前（LM Studio の接続先、エンジンの名前など）。 */
  source: string;
  bytes: number;
  /** hangar が起動したもの。止めてよいのはこれだけである。 */
  owned: boolean;
  /** 使用中（翻訳の処理中、会話が使っているモデル、音声の入出力）。使用中は外さない。 */
  busy: boolean;
  /** 最後に使った時刻（ミリ秒）。分からなければ null で、外す順では最も古い扱いにする。 */
  lastUsedAt: number | null;
};

export type RamSnapshot = {
  physicalBytes: number;
  /** 設定の上限をバイトにしたもの。null は上限なし。 */
  limitBytes: number | null;
  items: RamItem[];
  at: number;
};

/** 上限を超えるために断ったときの形。会話の起動と翻訳の応答で同じ形を返す。 */
export type RamLimitRefusal = {
  code: 'ram-limit';
  limitBytes: number;
  totalBytes: number;
  needBytes: number;
  model?: string;
};

export const BYTES_PER_GB = 1024 ** 3;

/** 設定の上限（GB）の形。null は「なし」。 */
export const isRamLimitGb = (v: unknown): v is number | null => v === null || (typeof v === 'number' && Number.isFinite(v) && v > 0);

/** 設定の上限（GB）を、1 から物理メモリの GB までの整数に丸める。null と形の違う値は null（なし）。 */
export const clampRamLimitGb = (v: unknown, physicalBytes: number): number | null => {
  if (!isRamLimitGb(v) || v === null) return null;
  const max = Math.max(1, Math.floor(physicalBytes / BYTES_PER_GB));
  return Math.min(max, Math.max(1, Math.round(v)));
};

/** 設定の項目から上限のバイト。なければ null。 */
export const ramLimitBytesOf = (s: { ramLimitGb?: number | null }, physicalBytes: number): number | null => {
  const gb = clampRamLimitGb(s.ramLimitGb, physicalBytes);
  return gb === null ? null : gb * BYTES_PER_GB;
};
