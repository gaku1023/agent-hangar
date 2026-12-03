import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeViewport, type FakeViewport } from '../test/fakeViewport.ts';
import { BottomSheet } from './BottomSheet.tsx';

let vp: FakeViewport | null = null;
afterEach(() => {
  vp?.restore();
  vp = null;
});

const sheet = () => screen.getByRole('dialog', { name: 'プロジェクト' });

describe('BottomSheet とキーボード', () => {
  it('キーボードが出ていなければ、画面の下端に置く（位置を指定しない）', () => {
    vp = fakeViewport(844);
    render(
      <BottomSheet open title="プロジェクト" onClose={vi.fn()}>
        <input aria-label="検索" />
      </BottomSheet>,
    );
    expect(sheet()).not.toHaveClass('kb');
    expect(sheet().style.getPropertyValue('--kb')).toBe('');
  });

  it('キーボードが出たら、キーボードの上端に下端を合わせ、見える範囲いっぱいの高さにする（絞り込んでも高さが変わらない）', () => {
    vp = fakeViewport(844);
    render(
      <BottomSheet open title="プロジェクト" onClose={vi.fn()}>
        <input aria-label="検索" />
      </BottomSheet>,
    );
    act(() => vp!.set(508));
    expect(sheet()).toHaveClass('kb');
    expect(sheet().style.getPropertyValue('--kb')).toBe('336px');
    expect(sheet().style.getPropertyValue('--vvh')).toBe('508px');
    act(() => vp!.set(844));
    expect(sheet()).not.toHaveClass('kb');
  });
});
