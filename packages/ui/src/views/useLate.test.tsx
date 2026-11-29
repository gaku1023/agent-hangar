import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useLate } from './useLate.ts';

describe('useLate', () => {
  it('開いた直後は偽、同じ scope で key が替わると真になり、再描画しても保つ', () => {
    const { result, rerender } = renderHook(({ scope, key }) => useLate(scope, key), { initialProps: { scope: 's1', key: 'a' } });
    expect(result.current).toBe(false);
    rerender({ scope: 's1', key: 'b' });
    expect(result.current).toBe(true);
    rerender({ scope: 's1', key: 'b' });
    expect(result.current).toBe(true);
  });
  it('scope を替えた直後は、key が違っても偽に戻る', () => {
    const { result, rerender } = renderHook(({ scope, key }) => useLate(scope, key), { initialProps: { scope: 's1', key: 'a' } });
    rerender({ scope: 's1', key: 'b' });
    expect(result.current).toBe(true);
    rerender({ scope: 's2', key: 'c' });
    expect(result.current).toBe(false);
  });
});
