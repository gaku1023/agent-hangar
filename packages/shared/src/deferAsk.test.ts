import { describe, expect, it } from 'vitest';
import { deferAskOf, isDeferAskPatch } from './deferAsk.ts';

describe('deferAskOf', () => {
  it('項目が無ければ、入で 10 分', () => {
    expect(deferAskOf(undefined)).toEqual({ enabled: true, minutes: 10 });
    expect(deferAskOf({})).toEqual({ enabled: true, minutes: 10 });
    expect(deferAskOf('x')).toEqual({ enabled: true, minutes: 10 });
  });
  it('取れる値は残し、取れない値は項目ごとに既定へ戻す', () => {
    expect(deferAskOf({ enabled: false, minutes: 15 })).toEqual({ enabled: false, minutes: 15 });
    expect(deferAskOf({ enabled: false, minutes: 7 })).toEqual({ enabled: false, minutes: 10 });
    expect(deferAskOf({ enabled: 'no', minutes: 0 })).toEqual({ enabled: true, minutes: 0 });
  });
});

describe('isDeferAskPatch', () => {
  it('enabled と minutes だけを受ける', () => {
    expect(isDeferAskPatch({ enabled: false })).toBe(true);
    expect(isDeferAskPatch({ minutes: 15 })).toBe(true);
    expect(isDeferAskPatch({ enabled: true, minutes: 0 })).toBe(true);
    for (const v of [null, [], 'x', {}, { enabled: 'true' }, { minutes: 7 }, { minutes: '5' }, { other: 1 }, { enabled: true, other: 1 }]) expect(isDeferAskPatch(v)).toBe(false);
  });
});
