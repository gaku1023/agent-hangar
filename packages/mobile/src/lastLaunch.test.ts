import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearLastLaunch, EMPTY_LAST, loadLastLaunch, saveLastLaunch } from './lastLaunch.ts';

const KEY = 'hangar.mobile.lastLaunch';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('前回の新しい会話の構成（localStorage）', () => {
  it('無ければ全部指定なし', () => {
    expect(loadLastLaunch()).toEqual(EMPTY_LAST);
  });

  it('保存して読み戻せる。消すと指定なしに戻る', () => {
    const l = { project: { scratch: false as const, id: 'p-a' }, pc: 'pc-2', account: 'acc-3', agent: 'codex' as const };
    saveLastLaunch(l);
    expect(loadLastLaunch()).toEqual(l);
    saveLastLaunch({ project: { scratch: true }, pc: 'pc-1', account: null, agent: 'claude-code' });
    expect(loadLastLaunch()).toEqual({ project: { scratch: true }, pc: 'pc-1', account: null, agent: 'claude-code' });
    clearLastLaunch();
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(loadLastLaunch()).toEqual(EMPTY_LAST);
  });

  it('権限、モデル、effort は持たない', () => {
    saveLastLaunch({ project: null, pc: 'pc-1', account: 'acc-1', agent: null, ...({ permissionMode: 'bypassPermissions' } as object) });
    expect(Object.keys(JSON.parse(localStorage.getItem(KEY)!)).sort()).toEqual(['account', 'agent', 'pc', 'project']);
  });

  it('形の違う値は指定なしにする', () => {
    localStorage.setItem(KEY, JSON.stringify({ project: { scratch: false, id: '' }, pc: 3, account: '', agent: 'gpt' }));
    expect(loadLastLaunch()).toEqual(EMPTY_LAST);
    localStorage.setItem(KEY, '{not json');
    expect(loadLastLaunch()).toEqual(EMPTY_LAST);
  });

  it('localStorage が投げても読み書きは投げない', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(loadLastLaunch()).toEqual(EMPTY_LAST);
    expect(() => saveLastLaunch(EMPTY_LAST)).not.toThrow();
    expect(() => clearLastLaunch()).not.toThrow();
  });
});
