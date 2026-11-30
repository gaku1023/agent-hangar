import type { RamLimitRefusal, Translate, UiAction } from '@agent-hangar/shared';

/**
 * RAM の上限による断り（docs/design.md「RAM」）を画面の文にする。
 * 会話の起動の失敗（presenters/launchPrep.ts）と翻訳の失敗（views/translateMsg.tsx）で同じ形を使う。
 * サーバーの reason（英文）は画面に出さず、上限・合計・必要量の数字から文を作る。
 */
export type RefusalAction = { label: string; send: UiAction };

const GB = 1024 ** 3;
const gb = (bytes: number): string => `${(bytes / GB).toFixed(1)} GB`;

/** 設定の RAM の節を開く操作。 */
export function openRamSettings(t: Translate): RefusalAction {
  return { label: t('launchPrep.refusal.openSettings'), send: { type: 'nav.go', to: { name: 'settings', at: 'ram' } } };
}

/** 会話の起動の断り。model が無ければ「モデルを」の文にする。 */
export function ramRefusalLaunch(r: RamLimitRefusal, t: Translate): { text: string; figures: string; action: RefusalAction } {
  const limit = gb(r.limitBytes);
  return {
    text: r.model ? t('launchPrep.refusal.model', { model: r.model, limit }) : t('launchPrep.refusal.noModel', { limit }),
    figures: t('launchPrep.refusal.figures', { total: gb(r.totalBytes), need: gb(r.needBytes), limit }),
    action: openRamSettings(t),
  };
}

/** 翻訳の断り。 */
export function ramRefusalTranslate(r: RamLimitRefusal, t: Translate): { text: string; action: RefusalAction } {
  return { text: t('launchPrep.refusal.translate', { limit: gb(r.limitBytes) }), action: openRamSettings(t) };
}
