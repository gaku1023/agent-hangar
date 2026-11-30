import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ActionRoot } from '../action/chain.tsx';
import { ToastStack } from './ToastStack.tsx';
import type { ToastsProps } from '../presenters/toasts.ts';

const props = (over: Partial<ToastsProps> = {}): ToastsProps => ({ toasts: [], waiting: [], more: 0, blocked: false, arrived: null, update: null, whatsNew: null, join: null, phoneUndo: null, phoneLaunches: [], ...over });
const batch = { id: 'b1', head: '5 時間の使用制限', count: '2 件', rows: [{ id: 's1', name: '調査', busy: true }, { id: 's2', name: '（名前なし）', busy: false }] };

function mount(p: ToastsProps) {
  const onAction = vi.fn();
  render(<ActionRoot onAction={onAction}><ToastStack {...p} /></ActionRoot>);
  return onAction;
}

describe('自動で続行のカード', () => {
  it('見出しに「自動で続行」と枠、件数、閉じるを出し、本文に会話の名前を 1 行ずつ出す', () => {
    mount(props({ limitResumes: [batch] }));
    const c = document.querySelector<HTMLElement>('.toast.notice[data-kind="limit-resume"]')!;
    const head = within(c.querySelector<HTMLElement>('.notice-head')!);
    expect(head.getByText('自動で続行')).toBeInTheDocument();
    expect(head.getByText('5 時間の使用制限')).toBeInTheDocument();
    expect(head.getByText('2 件')).toBeInTheDocument();
    expect(head.getByRole('button', { name: '閉じる' })).toBeInTheDocument();
    expect(c.querySelectorAll('.resume-row')).toHaveLength(2);
    expect(c.querySelector<HTMLElement>('.resume-row')!.style.getPropertyValue('--i')).toBe('0');
  });
  it('名前の行を押すとその会話を開く', () => {
    const onAction = mount(props({ limitResumes: [batch] }));
    fireEvent.click(screen.getByRole('button', { name: '調査' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'session.open', id: 's1', focus: 'terminal' });
  });
  it('× は束を閉じる', () => {
    const onAction = mount(props({ limitResumes: [batch] }));
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'limitResume.dismiss', id: 'b1' });
  });
});
