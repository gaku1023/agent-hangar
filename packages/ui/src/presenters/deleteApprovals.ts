import type { Translate } from '@agent-hangar/shared';
import type { Store } from '../store/store.ts';

/** MCP の削除の依頼 1 件（#547）。failure は承認した後に消せなかった理由の文で、あれば印の代わりに閉じるを出す。 */
export type DeleteApprovalItem = { id: string; name: string; facts: string; failure: string | null };

/** 依頼元ごとのまとまり。from は依頼元が分からなければ null。 */
export type DeleteApprovalGroup = { from: string | null; items: DeleteApprovalItem[] };

/**
 * 削除の依頼の束。何件来ても本文の上は 1 行で、件数、依頼元（複数なら会話の数）、先頭の名前を出す。
 * 開くと groups の一覧になり、依頼元が 2 つ以上のときだけ依頼元の見出しを付ける。
 */
export type DeleteApprovalBundle = { count: number; from: string | null; preview: string; groups: DeleteApprovalGroup[] };

/** 依頼を古い順に束ねる。依頼が無ければ null。文は全部ここで組み、View は文を持たない。 */
export function presentDeleteApprovals(store: Pick<Store, 'deleteApprovals'>, t: Translate): DeleteApprovalBundle | null {
  const list = store.deleteApprovals;
  if (list.length === 0) return null;
  const groups: DeleteApprovalGroup[] = [];
  for (const a of list) {
    const item: DeleteApprovalItem = {
      id: a.id,
      name: a.title,
      facts: a.project === null ? t('confirm.deleteApproval.turns', { n: a.turns }) : t('confirm.deleteSession.facts', { project: a.project, n: a.turns }),
      failure: a.failure === null ? null : t(a.failure === 'running' ? 'confirm.deleteApproval.failedRunning' : 'confirm.deleteApproval.failedTrash'),
    };
    const g = groups.find((x) => x.from === a.from);
    if (g) g.items.push(item);
    else groups.push({ from: a.from, items: [item] });
  }
  const from = groups.length > 1 ? t('confirm.deleteApproval.sources', { n: groups.length }) : groups[0]!.from;
  const first = list[0]!.title;
  const preview = list.length === 1 ? first : t('confirm.deleteApproval.more', { name: first, n: list.length - 1 });
  return { count: list.length, from, preview, groups };
}
