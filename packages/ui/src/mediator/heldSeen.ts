import type { Store } from '../store/store.ts';
import type { State, Step } from './types.ts';

/**
 * heldSeen 領域：仮に進んだ質問（held）を見たこと。
 * サイドバーと一覧は、見ていない質問を持つ会話の名前を紫にする。その会話を開いたら、持っている質問を見たことにして紫を消す。
 * 見直し（確定・変更）はホームの紫の行に残るので、ここでは質問そのものは消さない。
 * この PC だけの記録で、ほかの PC とは共有しない。
 */

/** 見た質問の id を残す localStorage の鍵。値は id の並び。 */
export const HELD_SEEN_KEY = 'held.seen';

/** 保存してあった並びを読む。文字列でないものは捨てる。 */
export function readHeldSeen(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : [];
}

/** 開いている会話の質問を見たことにする。足すときは、もう無い質問の id を外す（並びが際限なく伸びないように）。 */
export function heldSeenStep(state: State, store: Store): Step {
  const id = state.screen.name === 'session' ? state.screen.id : null;
  if (!id) return { state, effects: [] };
  const seen = new Set(state.heldSeen);
  const added = store.heldAsks.filter((h) => h.sessionId === id && !seen.has(h.id));
  if (added.length === 0) return { state, effects: [] };
  const live = new Set(store.heldAsks.map((h) => h.id));
  const next = [...state.heldSeen.filter((k) => live.has(k)), ...added.map((h) => h.id)];
  return { state: { ...state, heldSeen: next }, effects: [{ kind: 'storage.save', key: HELD_SEEN_KEY, value: next }] };
}

/** 見ていない質問を持つ会話の id。開いている会話は、見ている最中なので入れない。 */
export function heldUnseen(state: State, store: Store): Set<string> {
  const open = state.screen.name === 'session' ? state.screen.id : null;
  const seen = new Set(state.heldSeen);
  return new Set(store.heldAsks.filter((h) => !seen.has(h.id) && h.sessionId !== open).map((h) => h.sessionId));
}
