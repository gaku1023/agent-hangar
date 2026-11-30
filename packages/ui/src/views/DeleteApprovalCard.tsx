import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CardAttrs } from './HeldEventsCard.tsx';
import { useEmit } from '../action/chain.tsx';
import type { DeleteApprovalBundle, DeleteApprovalItem } from '../presenters/deleteApprovals.ts';
import { Icon } from './primitives/Icon.tsx';
import { useT } from './primitives/language.tsx';
import { collapseOut, growIn, motionOn } from './primitives/motionKit.ts';
import { useMotionList } from './primitives/useMotionList.ts';
import { usePresence } from './primitives/usePresence.ts';

/** 承認の応答が来なかったときに、移動中の表示を戻すまでの長さ。失敗の知らせは別に出る（actionTable の call）。 */
const BUSY_GIVE_UP_MS = 30_000;

type Answer = 'approve' | 'reject' | 'dismiss';
type Entry = { key: string; head: string | null; item: DeleteApprovalItem | null };

/**
 * MCP の削除の依頼（#547）。右下の承認と入力待ちの群の 1 枚で、何件来ても 1 枚に束ねる（2026-11-30 の決定）。
 * 見出しは削除の依頼・依頼元・件数（2 件以上のとき）、本文は 1 件なら名前と中身、2 件以上なら先頭の名前（「ほか N」）。
 * 2 件以上は題を押すとカードの中で一覧が伸び、全部に印が付いた状態から外せる。
 * ゴミ箱へを押すと、印のあるものを承認し、印を外したものを断る（残す）。消せなかったものがあれば一覧を開き、理由と閉じるを出す。
 * 色は入力待ちと同じで、ゴミ箱へのボタンだけ赤くする。入力の焦点は奪わない（入力中の Enter で誤って承認しないため）。
 * カードの出入りは群（ToastStack）が動かし、ここで動かすのは一覧の開閉（growIn と collapseOut）と一覧の行の出入りだけである。
 */
export function DeleteApprovalCard({ bundle, attrs }: { bundle: DeleteApprovalBundle; attrs: CardAttrs }) {
  const t = useT();
  const emit = useEmit();
  const [userOpen, setUserOpen] = useState(false);
  const [unchecked, setUnchecked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const items = bundle.groups.flatMap((g) => g.items);
  const single = bundle.count === 1;
  const failedKey = items.filter((i) => i.failure !== null).map((i) => i.id).join(' ');
  // 消せなかったものは移動中から外す。
  useEffect(() => {
    if (failedKey === '') return;
    const failed = new Set(failedKey.split(' '));
    setBusy((b) => new Set([...b].filter((id) => !failed.has(id))));
  }, [failedKey]);
  useEffect(() => {
    if (busy.size === 0) return;
    const timer = setTimeout(() => setBusy(new Set()), BUSY_GIVE_UP_MS);
    return () => clearTimeout(timer);
  }, [busy]);
  const answer = (id: string, a: Answer) => emit({ type: 'deleteApproval.answer', id, answer: a });
  const pending = items.filter((i) => i.failure === null && !busy.has(i.id));
  const chosen = pending.filter((i) => !unchecked.has(i.id));
  const open = !single && (userOpen || failedKey !== '');
  const trash = () => {
    for (const i of pending) answer(i.id, unchecked.has(i.id) ? 'reject' : 'approve');
    setBusy((b) => new Set([...b, ...chosen.map((i) => i.id)]));
  };
  const keepAll = () => { for (const i of pending) answer(i.id, 'reject'); };
  const toggle = (id: string) => setUnchecked((u) => {
    const next = new Set(u);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const head = t('confirm.deleteApproval.head');
  const only = single ? items[0] : undefined;
  return (
    <div className="toast notice" data-kind="delete-approval" role="group" aria-label={head} {...attrs}>
      <div className="notice-head">
        <Icon name="trash" />
        <span className="notice-label">{head}</span>
        {bundle.from !== null && <><span className="notice-sep" aria-hidden="true">·</span><span className="notice-who">{bundle.from}</span></>}
        {!single && <span className="notice-end">{t('confirm.deleteApproval.count', { n: bundle.count })}</span>}
      </div>
      <div className="notice-body">
        {only
          ? <><div className="notice-title">{only.name}</div><div className="notice-sub">{only.failure ?? only.facts}</div></>
          : (
            <button type="button" className="del-approval-toggle" aria-expanded={open} onClick={() => setUserOpen((o) => !o)}>
              <span className="notice-title">{bundle.preview}</span>
              <Icon name="chevronDown" />
            </button>
          )}
        {!single && <List open={open} bundle={bundle} busy={busy} unchecked={unchecked} onToggle={toggle} onDismiss={(id) => answer(id, 'dismiss')} />}
        <div className="notice-acts">
          {only && only.failure !== null
            ? <button type="button" className="btn btn-sm" onClick={() => answer(only.id, 'dismiss')}>{t('confirm.deleteApproval.close')}</button>
            : pending.length > 0
              ? (
                <>
                  <button type="button" className="btn btn-sm btn-danger btn-danger-fill" disabled={chosen.length === 0} onClick={trash}>
                    {single ? t('confirm.deleteSession.action') : t('confirm.deleteApproval.trashN', { n: chosen.length })}
                  </button>
                  <button type="button" className="btn btn-sm" onClick={keepAll}>{t('confirm.deleteApproval.keep')}</button>
                </>
              )
              : busy.size > 0 && <span className="del-approval-note" role="status"><span className="del-approval-spin" aria-hidden="true" />{t('confirm.deleteApproval.deleting')}</span>}
        </div>
      </div>
    </div>
  );
}

function List(props: { open: boolean; bundle: DeleteApprovalBundle; busy: ReadonlySet<string>; unchecked: ReadonlySet<string>; onToggle: (id: string) => void; onDismiss: (id: string) => void }) {
  const box = usePresence<HTMLDivElement>(props.open, (el) => (motionOn(el) ? collapseOut(el) : null));
  const born = useRef(props.open);
  useLayoutEffect(() => {
    if (props.open && !born.current && box.ref.current && motionOn(box.ref.current)) growIn(box.ref.current);
    born.current = props.open;
  }, [props.open]); // eslint-disable-line react-hooks/exhaustive-deps
  const heads = props.bundle.groups.length > 1;
  const entries: Entry[] = props.bundle.groups.flatMap((g, gi) => [
    ...(heads ? [{ key: `head:${gi}:${g.from ?? ''}`, head: g.from ?? '', item: null }] : []),
    ...g.items.map((i) => ({ key: i.id, head: null, item: i })),
  ]);
  const { list, ref } = useMotionList(entries, (e) => e.key, { enter: 'grow' });
  if (!box.mounted) return null;
  return (
    <div ref={box.ref} className="del-approval-list">
      {list.map(({ key, item: e, leaving }) => (
        <div key={key} ref={ref(key)} className={e.item === null ? 'del-approval-head' : 'del-approval-item'} data-leaving={leaving || undefined} data-failed={e.item?.failure != null || undefined}>
          {e.item === null ? e.head : <Item item={e.item} busy={props.busy.has(e.item.id)} checked={!props.unchecked.has(e.item.id)} onToggle={props.onToggle} onDismiss={props.onDismiss} />}
        </div>
      ))}
    </div>
  );
}

function Item({ item, busy, checked, onToggle, onDismiss }: { item: DeleteApprovalItem; busy: boolean; checked: boolean; onToggle: (id: string) => void; onDismiss: (id: string) => void }) {
  const t = useT();
  if (item.failure !== null) {
    return (
      <>
        <span className="del-approval-name">{item.name}</span>
        <span className="del-approval-note" role="status">{item.failure}</span>
        <button type="button" className="btn btn-sm" onClick={() => onDismiss(item.id)}>{t('confirm.deleteApproval.close')}</button>
      </>
    );
  }
  if (busy) {
    return (
      <>
        <span className="del-approval-name">{item.name}</span>
        <span className="del-approval-spin" aria-hidden="true" />
      </>
    );
  }
  return (
    <label className="del-approval-pick" data-off={!checked || undefined}>
      <input type="checkbox" checked={checked} onChange={() => onToggle(item.id)} />
      <span className="del-approval-name">{item.name}</span>
      <span className="del-approval-facts">{item.facts}</span>
    </label>
  );
}
