import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ActionRoot } from '../action/chain.tsx';
import type { LaunchApprovalCardProps, ToastsProps } from '../presenters/toasts.ts';
import { ToastStack } from './ToastStack.tsx';

const card = (over: Partial<LaunchApprovalCardProps> = {}): LaunchApprovalCardProps => ({
  id: 'a1', from: '調査役', device: null,
  ask: { title: '見出し', body: '本文', hint: null, choices: [{ id: 'unload', label: '外して載せる', choice: { unload: ['i1'] }, primary: true }, { id: 'skip', label: '準備せず開始', choice: { skip: true }, primary: false }] },
  cancel: '中止', launching: null, ...over,
});
const approvals = (...cards: LaunchApprovalCardProps[]): Pick<ToastsProps, 'attention'> => ({ attention: cards.map((c) => ({ kind: 'launchApproval' as const, card: c })) });
const props = (over: Partial<ToastsProps> = {}): ToastsProps => ({ toasts: [], attention: [], blocked: false, arrived: null, update: null, whatsNew: null, phoneUndo: null, phoneLaunches: [], ...over });
function mount(p: ToastsProps) {
  const onAction = vi.fn();
  const r = render(<ActionRoot onAction={onAction}><ToastStack {...p} /></ActionRoot>);
  return { onAction, rerender: (q: ToastsProps) => r.rerender(<ActionRoot onAction={onAction}><ToastStack {...q} /></ActionRoot>) };
}

describe('起動の承認待ちのカード', () => {
  it('依頼元と PC のピルを頭に、見出し・本文・答え・中止を出す。答えを押すと送り、起動中の行に替わる', () => {
    const { onAction } = mount(props(approvals(card({ device: 'Studio' }))));
    expect(screen.getByText('調査役')).toBeInTheDocument();
    expect(document.querySelector('[data-kind="launch-approval"] .pc-pill')).toHaveTextContent('Studio');
    expect(screen.getByText('見出し')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '外して載せる' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'launchApproval.answer', id: 'a1', answer: { choice: { unload: ['i1'] } } });
    expect(screen.queryByRole('button', { name: '中止' })).toBeNull();
    expect(document.querySelector('[data-kind="launch-approval"] .int-ring')).not.toBeNull();
  });
  it('中止は cancel で送る', () => {
    const { onAction } = mount(props(approvals(card())));
    fireEvent.click(screen.getByRole('button', { name: '中止' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'launchApproval.answer', id: 'a1', answer: { cancel: true } });
  });
  it('launching は最初から起動中の行で、ボタンは無い', () => {
    mount(props(approvals(card({ launching: '起動しています' }))));
    expect(screen.getByText('起動しています')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });
  it('待ちのまとまり（toast-waiting-list）の中に出す', () => {
    mount(props(approvals(card())));
    expect(document.querySelector('.toast-waiting-list [data-kind="launch-approval"]')).not.toBeNull();
  });
});
