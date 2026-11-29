import { render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeMotionTokens } from '../../test/motion.ts';
import { useFlip } from './flip.ts';

function Cards(props: { keys: string[] }) {
  const ref = useFlip(props.keys);
  return <div>{props.keys.map((k) => <div key={k} data-k={k} ref={ref(k)} />)}</div>;
}

describe('useFlip', () => {
  let restore = () => {};
  const animate = vi.fn();
  beforeEach(() => { restore = fakeMotionTokens(); (HTMLElement.prototype as unknown as { animate: unknown }).animate = animate; });
  afterEach(() => { restore(); animate.mockReset(); delete (HTMLElement.prototype as unknown as { animate?: unknown }).animate; });

  it('新しく入った項目だけが、薄れから現れる。最初の描画では動かさない', () => {
    const { rerender, container } = render(<Cards keys={['a', 'b']} />);
    expect(animate).not.toHaveBeenCalled();
    rerender(<Cards keys={['a', 'b', 'c']} />);
    expect(animate).toHaveBeenCalledTimes(1);
    expect(animate.mock.contexts[0]).toBe(container.querySelector('[data-k="c"]'));
    const [frames, opts] = animate.mock.calls[0]!;
    expect(frames).toEqual([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }]);
    expect(opts).toEqual({ duration: 420, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' });
  });
});
