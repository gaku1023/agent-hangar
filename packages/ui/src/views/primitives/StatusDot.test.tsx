import { render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeMotionTokens } from '../../test/motion.ts';
import { StatusDot } from './StatusDot.tsx';

describe('StatusDot', () => {
  let restore = () => {};
  const animate = vi.fn();
  beforeEach(() => { restore = fakeMotionTokens(); (HTMLElement.prototype as unknown as { animate: unknown }).animate = animate; });
  afterEach(() => { restore(); animate.mockReset(); delete (HTMLElement.prototype as unknown as { animate?: unknown }).animate; });

  it('状態が変わる瞬間に 1 度だけ膨らむ。最初の描画と、同じ状態の描き直しでは膨らまない', () => {
    const { rerender, container } = render(<StatusDot status="busy" />);
    expect(animate).not.toHaveBeenCalled();
    rerender(<StatusDot status="busy" />);
    expect(animate).not.toHaveBeenCalled();
    rerender(<StatusDot status="waiting" />);
    expect(animate).toHaveBeenCalledTimes(1);
    expect(animate.mock.contexts[0]).toBe(container.querySelector('.dot'));
    expect(animate.mock.calls[0]![1]).toEqual({ duration: 420, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' });
    rerender(<StatusDot status={null} />);
    expect(animate).toHaveBeenCalledTimes(2);
  });

  it('許可待ちは盾、使用制限は砂時計の印にし、読み上げの名前も理由の語にする。リセット済みは入力待ちの点', () => {
    const { container, rerender } = render(<StatusDot status="waiting" reason="permission" />);
    const dot = () => container.querySelector('.dot')!;
    expect(dot().getAttribute('data-reason')).toBe('permission');
    expect(dot().querySelector('svg')).not.toBeNull();
    expect(dot().getAttribute('aria-label')).toBe('許可待ち');
    rerender(<StatusDot status="idle" reason="limit" />);
    expect(dot().getAttribute('data-reason')).toBe('limit');
    expect(dot().querySelector('svg')).not.toBeNull();
    expect(dot().getAttribute('aria-label')).toBe('使用制限');
    rerender(<StatusDot status="waiting" reason="reset" />);
    expect(dot().querySelector('svg')).toBeNull();
    expect(dot().getAttribute('aria-label')).toBe('リセット済み');
    // 印が変わる瞬間も 1 度だけ膨らむ。
    expect(animate).toHaveBeenCalled();
  });

  describe('行の入力待ちの光', () => {
    const tokens = { '--dur-wait-flash': '900ms', '--ease-out': 'cubic-bezier(0.16, 1, 0.3, 1)', '--dur-press': '110ms', '--dur': '420ms' };
    let restoreFlash = () => {};
    beforeEach(() => { restoreFlash = fakeMotionTokens(tokens); });
    afterEach(() => restoreFlash());
    const Row = (p: { status: 'busy' | 'waiting' | 'idle' | null; reason?: 'permission' | 'limit' | 'reset' | null; current?: boolean; collapsed?: boolean }) => (
      <div className="shell" data-sidebar={p.collapsed ? 'collapsed' : 'expanded'}>
        <a className="side-live-row" aria-current={p.current ? 'page' : undefined}><StatusDot status={p.status} reason={p.reason} flashRow /></a>
      </div>
    );
    const flashes = (c: HTMLElement) => animate.mock.calls.filter((_, i) => animate.mock.contexts[i] === c.querySelector('.side-live-row'));

    it('入力待ちに変わった瞬間に、行の背景を 1 度だけ光らせる（長さはトークン、繰り返さない）', () => {
      const { rerender, container } = render(<Row status="busy" />);
      rerender(<Row status="waiting" reason="permission" />);
      const calls = flashes(container);
      expect(calls).toHaveLength(1);
      expect(calls[0]![1]).toEqual({ duration: 900, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' });
      expect((calls[0]![0] as { backgroundColor: string; offset: number }[]).map((k) => k.offset)).toEqual([0, 0.25, 1]);
      // 許可待ちから入力待ち（リセット済み）への理由の変化など、入力待ちのままの描き直しでは光らせない。
      rerender(<Row status="waiting" reason="reset" />);
      rerender(<Row status="waiting" reason="reset" />);
      expect(flashes(container)).toHaveLength(1);
    });
    it('最初の描画、使用制限、入力待ちでない変化では光らせない', () => {
      const { rerender, container } = render(<Row status="waiting" reason="permission" />);
      rerender(<Row status="busy" />);
      rerender(<Row status="idle" reason="limit" />);
      rerender(<Row status="waiting" reason="limit" />);
      expect(flashes(container)).toHaveLength(0);
    });
    it('今見ている会話の行と、畳んだサイドバーでは光らせない', () => {
      const a = render(<Row status="busy" current />);
      a.rerender(<Row status="waiting" current />);
      expect(flashes(a.container)).toHaveLength(0);
      const b = render(<Row status="busy" collapsed />);
      b.rerender(<Row status="waiting" collapsed />);
      expect(flashes(b.container)).toHaveLength(0);
    });
    it('reduced motion（長さ 0）では光らせない', () => {
      restoreFlash();
      restoreFlash = fakeMotionTokens({ ...tokens, '--dur-wait-flash': '0ms' });
      const { rerender, container } = render(<Row status="busy" />);
      rerender(<Row status="waiting" />);
      expect(flashes(container)).toHaveLength(0);
    });
  });
});
