import { limitKindText, type Translate } from '@agent-hangar/shared';
import type { Store } from '../store/store.ts';

/** 自動で続行の束の 1 行。会話の名前と、いま実行中か。 */
export type LimitResumeRowProps = { id: string; name: string; busy: boolean };

/** 自動で続行の束のカード（束ごとに 1 枚）。head は枠の名前つきの見出し、count は「n 件」。 */
export type LimitResumeCardProps = { id: string; head: string; count: string; rows: LimitResumeRowProps[] };

/**
 * 使用制限のリセットの後に、hangar が続きの指示を自動で送った会話の束を、右下のカードにする。
 * 名前は Store の最新を先に使い、無ければ束が持つ名前、それも無ければ（名前なし）にする。
 */
export function presentLimitResumes(store: Store, t: Translate): LimitResumeCardProps[] {
  return store.limitResumes.map((b) => ({
    id: b.id,
    head: b.kind === 'other' ? t('stop.autoResume.limitOther') : t('stop.autoResume.limit', { kind: limitKindText(t, b.kind) }),
    count: t('stop.autoResume.count', { n: b.sessions.length }),
    rows: b.sessions.map((s) => ({ id: s.id, name: store.sessions[s.id]?.name ?? s.name ?? t('common.label.noName'), busy: store.sessions[s.id]?.live === 'busy' })),
  }));
}
