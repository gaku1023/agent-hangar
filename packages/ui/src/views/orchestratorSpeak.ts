import { useSyncExternalStore } from 'react';

/**
 * 統括の返事の読み上げの入・切（localStorage に残す。既定は切）。
 * 切の間は、声で話しかけたターンの返事だけを読む。入の間は、打った文への返事も読む。
 * 見ている端末ごとの好みなので、設定には入れず同期もしない。
 */
const KEY = 'hangar.orchestrator.speakAll';
const read = (): boolean => { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } };
const write = (on: boolean): void => { try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* 保存できなくても動く */ } };

let value: boolean | null = null;
const listeners = new Set<() => void>();
const get = (): boolean => (value ??= read());
const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

export function setOrchestratorSpeakAll(on: boolean): void {
  if (get() === on) return;
  value = on;
  write(on);
  for (const l of [...listeners]) l();
}

/** 打った文への返事も読むか。 */
export const useOrchestratorSpeakAll = (): boolean => useSyncExternalStore(subscribe, get, get);
/** 試験用。覚えた値を捨てて、保存された値から読み直す。 */
export const resetOrchestratorSpeakAll = (): void => { value = null; for (const l of [...listeners]) l(); };
