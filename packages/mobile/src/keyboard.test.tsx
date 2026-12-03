import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useViewport } from './keyboard.ts';
import { fakeViewport, type FakeViewport } from './test/fakeViewport.ts';

let vp: FakeViewport | null = null;
afterEach(() => {
  vp?.restore();
  vp = null;
});

function Probe() {
  const v = useViewport();
  return <p data-testid="v">{`${v.inset}/${v.height}`}</p>;
}

describe('useViewport', () => {
  it('キーボードが占める高さと、その上に見える高さを返し、出入りに追従する', () => {
    vp = fakeViewport(844);
    const r = render(<Probe />);
    expect(r.getByTestId('v').textContent).toBe('0/844');
    act(() => vp!.set(508));
    expect(r.getByTestId('v').textContent).toBe('336/508');
    // iOS が見える範囲を下へずらしたとき（offsetTop）は、その分を引く。
    act(() => vp!.set(508, 40));
    expect(r.getByTestId('v').textContent).toBe('296/508');
    act(() => vp!.set(844));
    expect(r.getByTestId('v').textContent).toBe('0/844');
  });
});
