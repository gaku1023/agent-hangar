import { describe, expect, it, vi } from 'vitest';
import { createResidentBridge } from './resident.ts';

const winOf = (invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) => ({ __TAURI_INTERNALS__: { invoke } });

describe('常駐のRust 側の命令', () => {
  it('デスクトップアプリの Rust 側が無ければ作らない', () => {
    expect(createResidentBridge({})).toBeNull();
    expect(createResidentBridge(null)).toBeNull();
  });
  it('get はRust 側の答えを読み、set は 2 つの値を渡して答えを返す', async () => {
    const invoke = vi.fn(async (cmd: string) => (cmd === 'resident_get' ? { keepRunning: true, openAtLogin: false } : { keepRunning: true, openAtLogin: true }));
    const b = createResidentBridge(winOf(invoke))!;
    expect(await b.get()).toEqual({ keepRunning: true, openAtLogin: false });
    expect(await b.set({ keepRunning: true, openAtLogin: true })).toEqual({ keepRunning: true, openAtLogin: true });
    expect(invoke).toHaveBeenLastCalledWith('resident_set', { keepRunning: true, openAtLogin: true });
  });
  it('答えの形が違えば投げる（古いアプリ本体の節は出さない）', async () => {
    const b = createResidentBridge(winOf(async () => null))!;
    await expect(b.get()).rejects.toThrow();
    await expect(b.set({ keepRunning: false, openAtLogin: false })).rejects.toThrow();
  });
  it('Rust 側の失敗は文字列でも Error にして投げる', async () => {
    const b = createResidentBridge(winOf(async () => { throw '登録できませんでした'; }))!;
    await expect(b.set({ keepRunning: true, openAtLogin: true })).rejects.toThrow('登録できませんでした');
  });
});
