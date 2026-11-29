import { useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { useEmit } from '../action/chain.tsx';
import type { TabItemProps } from '../presenters/session.ts';
import { AgentIcon } from './primitives/AgentIcon.tsx';
import { Icon } from './primitives/Icon.tsx';
import { useT } from './primitives/language.tsx';
import { ariaKeyShortcuts, shortcutHint } from '../keys.ts';
import { fadeIn } from './primitives/motionKit.ts';
import { useMotionList } from './primitives/useMotionList.ts';
import { PEER_CHAT_TAB } from '../presenters/remoteShell.ts';

/**
 * タブ 0 が Claude、以降がシェル。並び替えは持たない。
 * キーは tablist の作法に合わせる。
 * タブそのものは Tab で 1 つだけ止まり（roving tabindex）、← → と Home End でタブの間を移り、Enter か Space で選ぶ。
 * 各タブの閉じるボタンは Tab で止めない（tabIndex=-1）。キーボードでは ⌘W で閉じられるからである。
 * 追加と分割のボタンは別の操作なので、Tab の止まり先に残す。
 * 選ぶとフォーカスはターミナルへ移るので、矢印で移るだけでは選ばない（手動の選択）。
 */
/**
 * SSH のシェルタブの頭の印。つないでいる間は輪、つながったら端末の印に替える（替わるときは --dur-fast で現す）。
 * 輪は選んだタブ（暗い地）と選んでいないタブ（明るい地）で色を替える（base.css の .tab-spin）。
 */
function RemoteMark(props: { busy: boolean; label: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const first = useRef(true);
  useLayoutEffect(() => {
    if (first.current) { first.current = false; return; }
    if (ref.current) fadeIn(ref.current, '--dur-fast');
  }, [props.busy]);
  return <span ref={ref} className="tab-mark">{props.busy ? <span className="tab-spin" role="img" aria-label={props.label} /> : <Icon name="shell" />}</span>;
}

export function TabStrip(props: { sessionId: string; tabs: TabItemProps[]; canAdd: boolean; canSplit: boolean; split: boolean; trailing?: ReactNode; /** 分割のボタンを出すか。省くと出す（peer chat の画面は分割しない）。 */ showSplit?: boolean; /** 「+」が開くタブの種類。省くとシェル。 */ addKind?: 'shell' | 'remote' }) {
  const emit = useEmit();
  const select = (id: string) => emit(id === PEER_CHAT_TAB ? { type: 'remote.select', tabId: null } : { type: 'tab.select', tabId: id });
  const tr = useT();
  // タブの出入り。足したタブは幅も伸ばして隣を押し、閉じたタブは折りたたんでから外す。
  // セッションが替わる描画は、前のセッションのタブを折りたたまず入れ替える。
  const { list, ref: tabRef } = useMotionList(props.tabs, (t) => t.id, { enter: 'grow', axis: 'x', scope: props.sessionId });
  const listRef = useRef<HTMLDivElement>(null);
  // 矢印で移った先のタブ。列を離れたら忘れて、次に入ってきたときは選ばれたタブに止まる。
  const [focusId, setFocusId] = useState<string | null>(null);
  const stopId = props.tabs.some((t) => t.id === focusId) ? focusId : props.tabs.find((t) => t.selected)?.id ?? props.tabs[0]?.id;

  const onTabKey = (e: ReactKeyboardEvent, i: number) => {
    // 閉じるボタンの打鍵は、そのボタンのものである。
    if (e.target !== e.currentTarget) return;
    // ⌘← と ⌘→ は戻ると進むの打鍵なので、タブでは使わない。
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const n = props.tabs.length;
    const to = e.key === 'ArrowRight' ? (i + 1) % n : e.key === 'ArrowLeft' ? (i - 1 + n) % n : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : null;
    if (to !== null) {
      e.preventDefault();
      listRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[to]?.focus();
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(props.tabs[i]!.id); }
  };

  // タブの頭の印。Claude Code 以外のタブはそのエージェントの公式ロゴで、選んだタブ（パネルと同じ墨色）には暗い地用、選んでいないタブ（白い地）には明るい地用を置く。
  // 名前は隣の語が言うので、絵は読み上げから外す。
  const mark = (t: TabItemProps) => (t.kind === 'remote' ? <RemoteMark busy={t.busy === true} label={tr('remoteShell.tab.connecting')} /> : t.agent
    ? <AgentIcon kind={t.agent} tone={t.selected ? 'dark' : 'light'} decorative />
    : <Icon name={t.kind === 'agent' ? 'agent' : 'shell'} />);

  return (
    <div ref={listRef} className="tabs" role="tablist"
      onBlur={(e) => {
        const tab = (e.relatedTarget as HTMLElement | null)?.closest?.('[role="tab"]');
        if (!tab || !e.currentTarget.contains(tab)) setFocusId(null);
      }}>
      {list.map(({ item: t, key, leaving }) => {
        // 折りたたんで出ているタブは、見た目だけを残す。役も、フォーカスも、クリックも、閉じるボタンも持たせない。
        // 選択の形も持たせない（閉じた時点の選択は、もう次のタブへ移っている）。
        if (leaving) {
          return (
            <div key={key} ref={tabRef(key)} className="tab" role="presentation" aria-hidden="true">
              {mark(t)}<span>{t.title}</span>
            </div>
          );
        }
        const i = props.tabs.indexOf(t);
        return (
          <div key={key} ref={tabRef(key)} className={`tab${t.selected ? ' tab-selected' : ''}${t.id === PEER_CHAT_TAB ? ' tab-chat' : ''}`} role="tab" aria-selected={t.selected} tabIndex={t.id === stopId ? 0 : -1}
            onClick={() => select(t.id)} onFocus={() => setFocusId(t.id)} onKeyDown={(e) => onTabKey(e, i)}>
            {mark(t)}<span>{t.title}</span>
            {t.closable && <button className="tab-close" tabIndex={-1} aria-label={tr('terminal.tab.close', { title: t.title })} onClick={(e) => { e.stopPropagation(); emit({ type: 'tab.close', tabId: t.id }); }}><Icon name="close" /></button>}
          </div>
        );
      })}
      {props.canAdd && <button className="tab-add" aria-label={tr('terminal.tab.addShell')} onClick={() => emit({ type: 'tab.open', sessionId: props.sessionId, kind: props.addKind ?? 'shell' })}><Icon name="add" /></button>}
      {/* 横に並べるのはタブが 2 つ以上あるときだけ押せる。左は選択中のタブ、右は Mediator が選ぶ。 */}
      {props.showSplit !== false && <button className="btn tab-action" aria-label={tr('terminal.tab.split')} aria-pressed={props.split} aria-keyshortcuts={ariaKeyShortcuts('split.toggle')} disabled={!props.canSplit} title={props.canSplit ? tr('terminal.tab.splitTitle', { keys: shortcutHint(tr, 'split.toggle', '⌘\\') }) : tr('terminal.tab.splitNeedsTwo')} onClick={() => emit({ type: 'split.toggle' })}><Icon name="split" /></button>}
      {/* 右の欄を閉じている間の、開くボタン（設計書 ②）。タブバーの右端に揃える。 */}
      {props.trailing && <span className="tabs-trailing">{props.trailing}</span>}
    </div>
  );
}
