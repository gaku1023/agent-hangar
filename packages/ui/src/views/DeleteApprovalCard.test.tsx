import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { DeleteApprovalDto } from '@agent-hangar/shared';
import { ActionRoot } from '../action/chain.tsx';
import { presentDeleteApprovals } from '../presenters/deleteApprovals.ts';
import { translator } from '@agent-hangar/shared';
import { DeleteApprovalCard } from './DeleteApprovalCard.tsx';
import { LanguageRoot } from './primitives/language.tsx';

const dto = (o: Partial<DeleteApprovalDto> = {}): DeleteApprovalDto => ({ id: 'a1', sessionId: 's1', title: '古い試し', project: 'alpha', turns: 7, from: '片付け役', requestedAt: 1, failure: null, ...o });
const five = () => ['一', '二', '三', '四', '五'].map((n, i) => dto({ id: `a${i + 1}`, sessionId: `s${i + 1}`, title: `試し${n}`, requestedAt: i }));
const t = translator('ja');
const mount = (list: DeleteApprovalDto[], onAction = vi.fn()) => {
  const r = render(<LanguageRoot language="ja"><ActionRoot onAction={onAction}><DeleteApprovalCard bundle={presentDeleteApprovals({ deleteApprovals: list }, t)!} attrs={{ ref: () => {} }} /></ActionRoot></LanguageRoot>);
  return { onAction, ...r };
};
const answers = (onAction: ReturnType<typeof vi.fn>) => onAction.mock.calls.map((c) => c[0]).filter((a) => a.type === 'deleteApproval.answer');

describe('削除の依頼のカード（右下の承認の群）', () => {
  it('何件来ても 1 枚に束ね、見出しに依頼・依頼元・件数、本文に先頭の名前だけを出す', () => {
    const { container } = mount(five());
    const cards = container.querySelectorAll('.notice[data-kind="delete-approval"]');
    expect(cards).toHaveLength(1);
    const head = cards[0]!.querySelector('.notice-head')!;
    expect(head.querySelector('svg')).not.toBeNull();
    expect(head.textContent).toContain('削除の依頼');
    expect(head.textContent).toContain('片付け役');
    expect(head.textContent).toContain('5 件');
    expect(screen.getByText('試し一 ほか 4')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
  it('1 件だけなら名前と中身を出し、一覧の開閉も件数も持たない', () => {
    const { container } = mount([dto()]);
    expect(screen.getByText('古い試し')).toBeInTheDocument();
    expect(screen.getByText('alpha・7 ターン')).toBeInTheDocument();
    expect(screen.queryByRole('button', { expanded: false })).toBeNull();
    expect(container.querySelector('.notice-head')!.textContent).not.toContain('件');
  });
  it('依頼元が複数なら会話の数を出す', () => {
    mount([dto({ id: 'a1' }), dto({ id: 'a2', from: '別の会話' })]);
    expect(screen.getByText('2 件の会話')).toBeInTheDocument();
  });
  it('入力の焦点を奪わない', () => {
    mount(five());
    expect(document.activeElement).toBe(document.body);
  });
  it('ゴミ箱へで全部を承認し、移動中に替わる。ゴミ箱へのボタンだけ赤くする', () => {
    const { onAction } = mount(five());
    const go = screen.getByRole('button', { name: '5 件をゴミ箱へ' });
    expect(go.className).toContain('btn-danger');
    fireEvent.click(go);
    expect(answers(onAction)).toEqual(['a1', 'a2', 'a3', 'a4', 'a5'].map((id) => ({ type: 'deleteApproval.answer', id, answer: 'approve' })));
    expect(screen.getByText('ゴミ箱へ移動中…')).toBeInTheDocument();
  });
  it('残すで全部を断る', () => {
    const { onAction } = mount(five());
    fireEvent.click(screen.getByRole('button', { name: '残す' }));
    expect(answers(onAction).map((a) => a.answer)).toEqual(['reject', 'reject', 'reject', 'reject', 'reject']);
  });
  it('行を開くと全部に印が付いた一覧が出て、印を外したものは残す', () => {
    const { onAction } = mount(five());
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    const boxes = screen.getAllByRole('checkbox');
    expect(boxes).toHaveLength(5);
    expect(boxes.every((b) => (b as HTMLInputElement).checked)).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /試し二/ }));
    fireEvent.click(screen.getByRole('button', { name: '4 件をゴミ箱へ' }));
    const got = Object.fromEntries(answers(onAction).map((a) => [a.id, a.answer]));
    expect(got).toEqual({ a1: 'approve', a2: 'reject', a3: 'approve', a4: 'approve', a5: 'approve' });
  });
  it('印を全部外すとゴミ箱へは押せない', () => {
    mount([dto(), dto({ id: 'a2', title: '別の試し' })]);
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
    expect(screen.getByRole('button', { name: '0 件をゴミ箱へ' })).toBeDisabled();
  });
  it('消せなかったものは一覧を開いて理由と閉じるを出す', () => {
    const { onAction } = mount([dto({ failure: 'running' }), dto({ id: 'a2', title: '別の試し' })]);
    expect(screen.getByText('実行中のため削除できませんでした')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }));
    expect(answers(onAction)).toEqual([{ type: 'deleteApproval.answer', id: 'a1', answer: 'dismiss' }]);
    fireEvent.click(screen.getByRole('button', { name: '1 件をゴミ箱へ' }));
    expect(answers(onAction).slice(1)).toEqual([{ type: 'deleteApproval.answer', id: 'a2', answer: 'approve' }]);
  });
});

describe('1 件の削除の依頼', () => {
  it('ボタンはゴミ箱へ移動で、押すと承認する', () => {
    const { onAction } = mount([dto()]);
    fireEvent.click(screen.getByRole('button', { name: 'ゴミ箱へ移動' }));
    expect(answers(onAction)).toEqual([{ type: 'deleteApproval.answer', id: 'a1', answer: 'approve' }]);
  });
});
