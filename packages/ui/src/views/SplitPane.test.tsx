import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ActionRoot, useEmit } from '../action/chain.tsx';
import { SplitPane } from './SplitPane.tsx';

function Emitter() {
  const emit = useEmit();
  return <button onClick={() => emit({ type: 'overlay.close' })}>閉じる</button>;
}

const rect = (width: number) => () => ({ left: 0, top: 0, width, height: 500, right: width, bottom: 500, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

describe('SplitPane', () => {
  it('幅の変更は中で処理し、Root には到達しない', () => {
    const onAction = vi.fn();
    render(<ActionRoot onAction={onAction}><SplitPane left={<div>左</div>} right={<div>右</div>} /></ActionRoot>);
    const host = screen.getByTestId('split');
    host.getBoundingClientRect = rect(1000);
    const sep = screen.getByRole('separator');
    fireEvent.pointerDown(sep, { clientX: 500 });
    fireEvent.pointerMove(window, { clientX: 300 });
    fireEvent.pointerUp(window);
    expect(host.style.gridTemplateColumns.startsWith('0.3fr')).toBe(true);
    expect(onAction).not.toHaveBeenCalled();
  });
  it('離したあとは動かない', () => {
    render(<ActionRoot onAction={() => {}}><SplitPane left={<div>左</div>} right={<div>右</div>} /></ActionRoot>);
    const host = screen.getByTestId('split');
    host.getBoundingClientRect = rect(1000);
    fireEvent.pointerDown(screen.getByRole('separator'), { clientX: 500 });
    fireEvent.pointerMove(window, { clientX: 300 });
    fireEvent.pointerUp(window);
    fireEvent.pointerMove(window, { clientX: 700 });
    expect(host.style.gridTemplateColumns.startsWith('0.3fr')).toBe(true);
  });
  it('矢印キーでも動き、0.2 から 0.8 に丸める', () => {
    const onAction = vi.fn();
    render(<ActionRoot onAction={onAction}><SplitPane left={<div>左</div>} right={<div>右</div>} /></ActionRoot>);
    const host = screen.getByTestId('split');
    const sep = screen.getByRole('separator');
    for (let i = 0; i < 20; i++) fireEvent.keyDown(sep, { key: 'ArrowLeft' });
    expect(host.style.gridTemplateColumns.startsWith('0.2fr')).toBe(true);
    for (let i = 0; i < 40; i++) fireEvent.keyDown(sep, { key: 'ArrowRight' });
    expect(host.style.gridTemplateColumns.startsWith('0.8fr')).toBe(true);
    expect(onAction).not.toHaveBeenCalled();
  });
  it('左右の中身をそのまま描く', () => {
    render(<ActionRoot onAction={() => {}}><SplitPane left={<div>左</div>} right={<div>右</div>} /></ActionRoot>);
    expect(screen.getByText('左')).toBeInTheDocument();
    expect(screen.getByText('右')).toBeInTheDocument();
  });
  it('仕切りは今の割合を読み上げに出す', () => {
    render(<ActionRoot onAction={() => {}}><SplitPane left={<div>左</div>} right={<div>右</div>} /></ActionRoot>);
    const sep = screen.getByRole('separator');
    expect(sep).toHaveAttribute('aria-orientation', 'vertical');
    expect(sep).toHaveAttribute('aria-valuemin', '20');
    expect(sep).toHaveAttribute('aria-valuemax', '80');
    expect(sep).toHaveAttribute('aria-valuenow', '50');
    for (let i = 0; i < 5; i++) fireEvent.keyDown(sep, { key: 'ArrowRight' });
    expect(sep).toHaveAttribute('aria-valuenow', '60');
    expect(sep).toHaveAttribute('aria-valuetext', '左 60%');
  });
  it('ドラッグの間だけ transition を切る', () => {
    render(<ActionRoot onAction={() => {}}><SplitPane left={<div>左</div>} right={<div>右</div>} /></ActionRoot>);
    const host = screen.getByTestId('split');
    host.getBoundingClientRect = rect(1000);
    expect(host).not.toHaveAttribute('data-dragging');
    fireEvent.pointerDown(screen.getByRole('separator'), { clientX: 500 });
    expect(host).toHaveAttribute('data-dragging', 'true');
    fireEvent.pointerMove(window, { clientX: 300 });
    expect(host).toHaveAttribute('data-dragging', 'true');
    fireEvent.pointerUp(window);
    expect(host).not.toHaveAttribute('data-dragging');
  });
  it('境界を通らない UiAction はそのまま上へ渡す', () => {
    const onAction = vi.fn();
    render(<ActionRoot onAction={onAction}><SplitPane left={<Emitter />} right={<div>右</div>} /></ActionRoot>);
    fireEvent.keyDown(screen.getByRole('separator'), { key: 'Escape' });
    expect(onAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('閉じる'));
    expect(onAction).toHaveBeenCalledWith({ type: 'overlay.close' });
  });
});
