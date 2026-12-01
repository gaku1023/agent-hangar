import type { Store } from '../store/store.ts';
import type { Input, State, Step, TryNow } from './types.ts';

/**
 * tryNow 領域：ホームの「今すぐ試す」（docs/design.md「今すぐ試す」）。
 * 画面は移さず、送信を頼んで（api.tryNow）、会話ごとに送信中、送信済み、失敗を持つ。行と右下のカードはここから組む。
 * pausedAt は押した時点の Paused の時刻で、会話の Paused が付け直されたら、前の結果は行に効かせない。
 * 閉じる（tryNow.dismiss）はカードを下げるだけで、行の見せ方は残す。
 */
export function tryNowStep(state: State, store: Store, input: Input): Step | null {
  const set = (tryNows: TryNow[]): Step => ({ state: { ...state, tryNows }, effects: [] });
  const patch = (sessionId: string, p: Partial<TryNow>): Step => set(state.tryNows.map((t) => (t.sessionId === sessionId ? { ...t, ...p } : t)));
  // 時刻が来て hangar が自動で再開した結果。今すぐ試すと同じ右下のカードで知らせ、見出しだけ替える（source）。
  if (input.kind === 'server' && input.event.type === 'reminder.resumed') {
    const ev = input.event;
    const next: TryNow = { sessionId: ev.sessionId, pausedAt: store.sessions[ev.sessionId]?.state?.setAt ?? null, phase: ev.ok ? 'sent' : 'failed', device: null, message: ev.ok ? null : ev.error ?? null, cardClosed: false, source: 'reminder' };
    return set([...state.tryNows.filter((t) => t.sessionId !== ev.sessionId), next]);
  }
  if (input.kind === 'runtime') {
    const ev = input.event;
    if (ev.type === 'tryNow.done') return patch(ev.sessionId, { phase: 'sent', device: ev.device ?? null });
    if (ev.type === 'tryNow.failed') return patch(ev.sessionId, { phase: 'failed', message: ev.message });
    return null;
  }
  if (input.kind !== 'action') return null;
  const i = input.action;
  switch (i.type) {
    case 'session.tryNow': {
      const have = state.tryNows.find((t) => t.sessionId === i.id);
      if (have?.phase === 'sending') return { state, effects: [] };
      const next: TryNow = { sessionId: i.id, pausedAt: store.sessions[i.id]?.state?.setAt ?? null, phase: 'sending', device: null, message: null, cardClosed: false };
      return { state: { ...state, tryNows: [...state.tryNows.filter((t) => t.sessionId !== i.id), next] }, effects: [{ kind: 'api.tryNow', sessionId: i.id }] };
    }
    case 'tryNow.dismiss': {
      const have = state.tryNows.find((t) => t.sessionId === i.sessionId);
      return !have || have.phase === 'sending' ? { state, effects: [] } : patch(i.sessionId, { cardClosed: true });
    }
    default: return null;
  }
}
