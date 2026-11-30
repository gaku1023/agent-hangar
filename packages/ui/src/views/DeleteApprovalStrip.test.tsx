import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { DeleteApprovalDto } from '@agent-hangar/shared';
import { ActionRoot } from '../action/chain.tsx';
import { presentDeleteApprovals } from '../presenters/deleteApprovals.ts';
import { translator } from '@agent-hangar/shared';
import { DeleteApprovalStrip } from './DeleteApprovalStrip.tsx';
import { LanguageRoot } from './primitives/language.tsx';

const dto = (o: Partial<DeleteApprovalDto> = {}): DeleteApprovalDto => ({ id: 'a1', sessionId: 's1', title: '古い試し', project: 'alpha', turns: 7, from: '片付け役', requestedAt: 1, failure: null, ...o });
const five = () => ['一', '二', '三', '四', '五'].map((n, i) => dto({ id: `a${i + 1}`, sessionId: `s${i + 1}`, title: `試し${n}`, requestedAt: i }));
const t = translator('ja');
const mount = (list: DeleteApprovalDto[], onAction = vi.fn()) => {
  const r = render(<LanguageRoot language="ja"><ActionRoot onAction={onAction}><DeleteApprovalStrip bundle={presentDeleteApprovals({ deleteApprovals: list }, t)} /></ActionRoot></LanguageRoot>);
  return { onAction, ...r };
};
const answers = (onAction: ReturnType<typeof vi.fn>) => onAction.mock.calls.map((c) => c[0]).filter((a) => a.type === 'deleteApproval.answer');

describe('削除の依頼の束', () => {
  it('依頼が無ければ何も描かない', () => {
    expect(mount([]).container.querySelector('.del-approvals')).toBeNull();
  });
  it('何件来ても 1 行に束ね、件数・依頼元・先頭の名前だけを出す', () => {
    const { container } = mount(five());
    expect(container.querySelectorAll('.del-approvals')).toHaveLength(1);
    expect(screen.getByText('5')).toBeInTheDocument();
    expect(screen.getByText('片付け役')).toBeInTheDocument();
    expect(screen.getByText('試し一 ほか 4')).toBeInTheDocument();
    expect(screen.queryByText(/削除しますか/)).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
  it('件数はホームの件数のチップと同じく、ゴミ箱のアイコンと太字の数字で出す（独自の丸にしない）', () => {
    const { container } = mount(five());
    const n = container.querySelector('.del-approval-n')!;
    expect(n.querySelector('svg')).not.toBeNull();
    expect(n.querySelector('b')?.textContent).toBe('5');
  });
  it('依頼元が複数なら会話の数を出す', () => {
    mount([dto({ id: 'a1' }), dto({ id: 'a2', from: '別の会話' })]);
    expect(screen.getByText('2 件の会話')).toBeInTheDocument();
  });
  it('入力の焦点を奪わない', () => {
    mount(five());
    expect(document.activeElement).toBe(document.body);
  });
  it('ゴミ箱へ移動で全部を承認し、移動中に替わる', () => {
    const { onAction } = mount(five());
    fireEvent.click(screen.getByRole('button', { name: 'ゴミ箱へ移動' }));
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
    mount([dto()]);
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByRole('button', { name: '0 件をゴミ箱へ' })).toBeDisabled();
  });
  it('消せなかったものは一覧を開いて理由と閉じるを出す', () => {
    const { onAction } = mount([dto({ failure: 'running' }), dto({ id: 'a2', title: '別の試し' })]);
    expect(screen.getByText('実行中のため削除できませんでした')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }));
    expect(answers(onAction)).toEqual([{ type: 'deleteApproval.answer', id: 'a1', answer: 'dismiss' }]);
    fireEvent.click(screen.getByRole('button', { name: 'ゴミ箱へ移動' }));
    expect(answers(onAction).slice(1)).toEqual([{ type: 'deleteApproval.answer', id: 'a2', answer: 'approve' }]);
  });
});
