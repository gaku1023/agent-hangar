import type { Input, State, Step } from './types.ts';

/**
 * sync 領域：前面化の合図。
 * 同期の状態と未送信の数は Store だけが持つ（Store の sync）。ここではコピーを持たない。
 * 今すぐ同期と一時停止は、応答を Store に当てるだけなので表で引く（runtime/actionTable.ts）。
 */
export function syncStep(state: State, input: Input): Step | null {
  // ウィンドウが前面に戻った瞬間に取りに行く。寝ている間は同期を止めているので、ここが復帰の合図になる。
  if (input.kind === 'runtime' && input.event.type === 'window.focus') return { state, effects: [{ kind: 'api.syncFocus' }] };
  return null;
}
