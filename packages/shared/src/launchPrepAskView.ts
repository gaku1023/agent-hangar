import type { LaunchPrepAsk, LaunchPrepChoice } from './launchPrep.ts';
import type { Translate } from './i18n/t.ts';

/**
 * 準備の問い（LaunchPrepAsk）を、見出し、本文、答えのボタンにする（#882）。
 * 画面の presenters/launchPrep.ts の askOf と同じ規則で、スマホの起動の承認待ち（server/src/mobile）が使う。
 * 1 つに寄せる答えは、suggestRef に provider が付くときだけ出す。
 */
export type LaunchPrepChoiceItem = { id: string; label: string; choice: LaunchPrepChoice; primary: boolean };
export type LaunchPrepAskItems = { title: string; body: string; hint: string | null; choices: LaunchPrepChoiceItem[] };

const GB = 1024 ** 3;
const gb = (bytes: number): string => `${(bytes / GB).toFixed(1)} GB`;
const contextLabel = (n: number | null): string => (n === null ? '?' : `${Math.round(n / 1024)}K`);

export function launchPrepAskItems(a: LaunchPrepAsk, t: Translate): LaunchPrepAskItems {
  const skip: LaunchPrepChoiceItem = { id: 'skip', label: t('launchPrep.ask.skip'), choice: { skip: true }, primary: false };
  if (a.kind === 'unload-manual') {
    const reload = a.blocking.length > 0 && a.blocking.every((b) => b.model === a.model);
    const unload = a.blocking.map((b) => b.instanceId);
    const want = contextLabel(a.want);
    if (reload) {
      return {
        title: t('launchPrep.ask.reload.title', { model: a.model, want }),
        body: t('launchPrep.ask.reload.body', { context: contextLabel(a.blocking[0]!.context), want }),
        hint: null,
        choices: [{ id: 'unload', label: t('launchPrep.ask.reload.ok'), choice: { unload }, primary: true }, skip],
      };
    }
    const models = [...new Set(a.blocking.map((b) => b.model))].join(t('common.list.separator'));
    return {
      title: t('launchPrep.ask.unload.title', { models }),
      body: t('launchPrep.ask.unload.body', { models, model: a.model }),
      hint: null,
      choices: [{ id: 'unload', label: t('launchPrep.ask.unload.ok'), choice: { unload }, primary: true }, skip],
    };
  }
  const name = (u: string) => (u === '$session' ? t('launchPrep.ask.memory.session') : u === '$small' ? 'small_model' : u);
  const list = a.models.map((m) => t('launchPrep.ask.memory.item', { uses: m.uses.map(name).join(t('common.list.separator')), model: m.model, size: gb(m.sizeBytes) })).join(t('common.list.separator'));
  const single: LaunchPrepChoiceItem[] = a.suggestRef.indexOf('/') > 0 ? [{ id: 'single', label: t('launchPrep.ask.memory.ok', { model: a.suggest }), choice: { singleModel: a.suggestRef }, primary: true }] : [];
  return {
    title: t('launchPrep.ask.memory.title'),
    body: t('launchPrep.ask.memory.body', { list, total: gb(a.totalBytes), limit: gb(a.limitBytes) }),
    hint: t('launchPrep.ask.memory.hint'),
    choices: [...single, skip],
  };
}
