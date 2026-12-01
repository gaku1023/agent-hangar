import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UiAction } from '@agent-hangar/shared';
import { ActionRoot } from '../action/chain.tsx';
import type { SideHiddenProps, SideLiveProps, SideLiveRow } from '../presenters/shell.ts';
import type { SessionMenuProps } from '../presenters/sessionMenu.ts';
import { HIDDEN_OPEN_KEY } from '../presenters/sidebarHidden.ts';
import { Sidebar } from './Sidebar.tsx';

afterEach(cleanup);

const menuOf = (id: string, over: Partial<SessionMenuProps> = {}): SessionMenuProps => ({ id, name: `name-${id}`, status: null, resumeHere: null, stop: null, moveBlocked: null, ...over });
const row = (id: string, over: Partial<SideLiveRow> = {}): SideLiveRow => ({ id, name: `name-${id}`, live: 'busy', aside: false, reason: null, waited: null, current: false, menu: menuOf(id), ...over });
const live = (hidden: SideHiddenProps | undefined, rows: SideLiveRow[] = [row('a')]): SideLiveProps => ({ count: rows.length, ids: rows.map((r) => r.id), rows, groups: rows.length ? [{ key: '', name: 'g', open: true, waiting: 0, rows }] : [], pins: [], hidden });
const hid = (over: Partial<SideHiddenProps> = {}): SideHiddenProps => ({ count: 2, open: false, rows: [row('w', { live: 'waiting', menu: menuOf('w', { hidden: true }) })], ...over });
const mount = (props: SideLiveProps) => {
  const onAction = vi.fn<(i: UiAction) => void>();
  render(<ActionRoot onAction={onAction}><Sidebar nav={[]} foot={[]} collapsed={false} live={props} /></ActionRoot>);
  return onAction;
};
const box = () => document.querySelector('.side-hidden') as HTMLElement | null;

describe('非表示の欄（Sidebar）', () => {
  it('一覧の外、下端に置く。見出しは「非表示」と件数だけ', () => {
    mount(live(hid()));
    const scroll = document.querySelector('.side-live-scroll')!;
    expect(box()!.closest('.side-live-scroll')).toBeNull();
    expect(scroll.nextElementSibling).toBe(box());
    expect(box()).toHaveAttribute('aria-label', '非表示のセッション');
    const head = within(box()!).getByRole('button', { name: /非表示/ });
    expect(head).toHaveTextContent('非表示');
    expect(head).toHaveTextContent('2');
    expect(head).toHaveAttribute('aria-expanded', 'false');
  });
  it('0 件なら欄ごと出さない。持たなくても出さない', () => {
    mount(live(hid({ count: 0, rows: [] })));
    expect(box()).toBeNull();
    cleanup();
    mount(live(undefined));
    expect(box()).toBeNull();
  });
  it('主の一覧が空でも、欄だけで節を出す', () => {
    mount(live(hid(), []));
    expect(within(box()!).getByText('name-w')).toBeInTheDocument();
  });
  it('見出しを押すと開閉する（既定は畳むので、開く操作は鍵を外す向き）', () => {
    const onAction = mount(live(hid()));
    fireEvent.click(within(box()!).getByRole('button', { name: /非表示/ }));
    expect(onAction).toHaveBeenCalledWith({ type: 'sidebar.fold', key: HIDDEN_OPEN_KEY, open: false });
    cleanup();
    const again = mount(live(hid({ open: true })));
    const head = within(box()!).getByRole('button', { name: /非表示/ });
    expect(head).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(head);
    expect(again).toHaveBeenCalledWith({ type: 'sidebar.fold', key: HIDDEN_OPEN_KEY, open: true });
  });
  it('欄の行は押すと開き、右クリックで解除できる。掴んで並べ替えない', () => {
    const onAction = mount(live(hid()));
    const link = within(box()!).getByText('name-w').closest('a')!;
    fireEvent.click(link);
    expect(onAction).toHaveBeenCalledWith({ type: 'session.open', id: 'w' });
    fireEvent.pointerDown(link, { button: 0, pointerId: 1, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(link, { pointerId: 1, clientX: 0, clientY: 40 });
    expect(link).not.toHaveAttribute('data-lift');
    fireEvent.contextMenu(link);
    fireEvent.click(screen.getByRole('menuitem', { name: /サイドバーの非表示を解除する/ }));
    expect(onAction).toHaveBeenCalledWith({ type: 'session.hide', id: 'w', hidden: false });
  });
  it('起動元の下の行は入れ子（depth）のまま並ぶ', () => {
    mount(live(hid({ open: true, rows: [row('p', { menu: menuOf('p', { hidden: true }), nest: { open: true, dots: [{ live: 'busy', aside: false, reason: null }] } }), row('k', { depth: 1 })] })));
    const items = box()!.querySelectorAll('.side-live-row');
    expect([...items].map((e) => e.getAttribute('data-id'))).toEqual(['p', 'k']);
    expect(box()!.querySelector('.side-live-nest .side-live-row[data-id="k"]')).not.toBeNull();
  });
});
