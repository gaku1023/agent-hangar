import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ActionRoot } from '../action/chain.tsx';
import { AwayButton } from './AwayButton.tsx';
import { LanguageRoot } from './primitives/language.tsx';

const mount = (props: Parameters<typeof AwayButton>[0]) => {
  const onAction = vi.fn();
  const view = (p: typeof props) => <LanguageRoot language="ja"><ActionRoot onAction={onAction}><AwayButton {...p} /><textarea aria-label="入力欄" /></ActionRoot></LanguageRoot>;
  const r = render(view(props));
  return { onAction, ...r, update: (p: typeof props) => r.rerender(view(p)) };
};
const backCalls = (f: ReturnType<typeof vi.fn>) => f.mock.calls.filter((c) => c[0].type === 'away.back').length;

describe('AwayButton（任せる）', () => {
  it('押すと away.toggle を発行し、点灯は aria-pressed で表す', () => {
    const { onAction, update } = mount({ on: false, ring: null });
    const b = screen.getByRole('button', { name: '任せる' });
    expect(b).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(b);
    expect(onAction).toHaveBeenCalledWith({ type: 'away.toggle' });
    update({ on: true, ring: null });
    expect(screen.getByRole('button', { name: '任せる' })).toHaveAttribute('aria-pressed', 'true');
  });
  it('待ちの間だけ輪を描き、経過を負の delay、総量を duration にして線形に満たす', () => {
    const { container, update } = mount({ on: false, ring: { key: 9, total: 600_000, elapsed: 150_000 } });
    const arc = container.querySelector<SVGElement>('.away-ring .arc')!;
    expect(arc.style.animationDuration).toBe('600000ms');
    expect(arc.style.animationDelay).toBe('-150000ms');
    update({ on: true, ring: null });
    expect(container.querySelector('.away-ring')).toBeNull();
  });
  it('点灯中の最初の打鍵で away.back を 1 回だけ送る（キーボード）', () => {
    const { onAction } = mount({ on: true, ring: null });
    fireEvent.keyDown(screen.getByLabelText('入力欄'), { key: 'a' });
    fireEvent.keyDown(screen.getByLabelText('入力欄'), { key: 'b' });
    expect(backCalls(onAction)).toBe(1);
  });
  it('点灯中のポインタの押下でも送る。ボタン自身の押下は送らない', () => {
    const { onAction, update } = mount({ on: true, ring: null });
    fireEvent.pointerDown(screen.getByRole('button', { name: '任せる' }));
    fireEvent.keyDown(screen.getByRole('button', { name: '任せる' }), { key: 'Enter' });
    expect(backCalls(onAction)).toBe(0);
    fireEvent.pointerDown(document.body);
    expect(backCalls(onAction)).toBe(1);
    // 消灯してもう一度点灯すると、また 1 回送れる。
    update({ on: false, ring: null });
    fireEvent.pointerDown(document.body);
    expect(backCalls(onAction)).toBe(1);
    update({ on: true, ring: null });
    fireEvent.keyDown(document.body, { key: 'x' });
    expect(backCalls(onAction)).toBe(2);
  });
  it('消灯中は何も送らない', () => {
    const { onAction } = mount({ on: false, ring: null });
    fireEvent.keyDown(document.body, { key: 'a' });
    fireEvent.pointerDown(document.body);
    expect(backCalls(onAction)).toBe(0);
  });
});
