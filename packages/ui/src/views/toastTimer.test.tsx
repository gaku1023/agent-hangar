import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionRoot } from '../action/chain.tsx';
import type { ToastsProps, TryNowCardProps } from '../presenters/toasts.ts';
import { INFO_TOAST_MS, PHONE_LAUNCH_TOAST_MS, ToastStack } from './ToastStack.tsx';

const props = (over: Partial<ToastsProps> = {}): ToastsProps => ({ toasts: [], attention: [], blocked: false, arrived: null, update: null, whatsNew: null, phoneUndo: null, phoneLaunches: [], ...over });
const mount = (p: ToastsProps) => render(<ActionRoot onAction={vi.fn()}><ToastStack {...p} /></ActionRoot>);
const timer = (el: HTMLElement) => el.querySelector<HTMLElement>('.notice-timer');
const duration = (el: HTMLElement) => timer(el)!.querySelector('i')!.style.animationDuration;

describe('時間で消える通知カードの残り時間の線', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('時間で消える info は、下端に消えるまでの長さで減る線を持つ', () => {
    mount(props({ toasts: [{ id: '1', level: 'info', message: '保存しました' }] }));
    const card = screen.getByRole('status');
    expect(timer(card)).toHaveAttribute('aria-hidden', 'true');
    expect(duration(card)).toBe(`${INFO_TOAST_MS}ms`);
  });
  it('holdMs を持つ error は、その長さで減る', () => {
    mount(props({ toasts: [{ id: '1', level: 'error', message: '見つかりません', holdMs: 8000 }] }));
    expect(duration(screen.getByRole('alert'))).toBe('8000ms');
  });
  it('時間で消えない error は線を持たない', () => {
    mount(props({ toasts: [{ id: '1', level: 'error', message: '失敗' }] }));
    expect(timer(screen.getByRole('alert'))).toBeNull();
  });
  it('マウスを乗せている間は線も止め、離すと再開する', () => {
    mount(props({ toasts: [{ id: '1', level: 'info', message: '保存しました' }] }));
    const card = screen.getByRole('status');
    expect(timer(card)).not.toHaveAttribute('data-paused');
    fireEvent.mouseEnter(card);
    expect(timer(card)).toHaveAttribute('data-paused', 'true');
    fireEvent.mouseLeave(card);
    expect(timer(card)).not.toHaveAttribute('data-paused');
  });
  it('今すぐ試すは、送った後だけ線を持つ', () => {
    const tryNow = (phase: TryNowCardProps['phase']) => ({ sessionId: 's1', phase, name: '会話', where: 'プロジェクト', message: null });
    const r = mount(props({ tryNows: [tryNow('sending')] }));
    const card = () => document.querySelector<HTMLElement>('[data-kind="try-now"]')!;
    expect(timer(card())).toBeNull();
    r.rerender(<ActionRoot onAction={vi.fn()}><ToastStack {...props({ tryNows: [tryNow('sent')] })} /></ActionRoot>);
    expect(duration(card())).toBe(`${PHONE_LAUNCH_TOAST_MS}ms`);
  });
});
