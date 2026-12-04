import { SETTINGS_SECTIONS, type PaletteCommand, type SessionStatus, type SettingsSection, type WakeOn, type OnReminder } from '@agent-hangar/shared';
import { overlayReplaceable } from './overlay.ts';
import { canMoveBehind, nextWaitingStep, searchQueryStep } from './screen.ts';
import { sidebarStep } from './sidebar.ts';
import type { Effect, Input, State, Step } from './types.ts';
import type { Store } from '../store/store.ts';

/** Paused の入力をそのセッションへ送ったら閉じる。別のセッションへの操作では閉じない。 */
const closePause = (state: State, id: string): State => (state.overlay.kind === 'pause' && state.overlay.sessionId === id ? { ...state, overlay: { kind: 'none' } } : state);
/** 状態の本文。渡されたものだけを載せる（省いた理由で、サーバの今の理由を消さないため）。 */
/**
 * wakeOn は、画面が見せた結果を明示で送る（外したなら null）。
 * 送らないと、サーバは起動する結び付けを作らない。
 */
const wakeBody = (i: { wakeOn?: WakeOn | null }) => (i.wakeOn !== undefined ? { wakeOn: i.wakeOn } : {});
const stateBody = (i: { status: SessionStatus | null; note?: string; returnOn?: string; returnTime?: string; onReminder?: OnReminder; wakeOn?: WakeOn | null }) => ({ status: i.status, ...(i.note !== undefined ? { note: i.note } : {}), ...(i.returnOn !== undefined ? { returnOn: i.returnOn } : {}), ...(i.returnTime !== undefined ? { returnTime: i.returnTime } : {}), ...(i.onReminder !== undefined ? { onReminder: i.onReminder } : {}), ...wakeBody(i) });

/** `cmd:new-session` のような項目 ID を種類と残りに割る。 */
function splitId(id: string): [string, string] {
  const at = id.indexOf(':');
  return at < 0 ? [id, ''] : [id.slice(0, at), id.slice(at + 1)];
}

function paletteRun(state: State, store: Store, command: PaletteCommand): Step {
  // 閉じるのはパレット自身だけ。別のダイアログが開いているときに走っても、それは消さない。
  const closed: State = state.overlay.kind === 'palette' ? { ...state, overlay: { kind: 'none' } } : state;
  const [kind, rest] = splitId(command.id);
  // 画面を移す行は、確認や入力のあるダイアログの裏では移さない（screen.ts の canMoveBehind）。
  const moves = kind === 'session' || kind === 'search' || kind === 'go' || kind === 'settings';
  if (moves && !canMoveBehind(closed)) return { state: closed, effects: [] };
  if (kind === 'session') return { state: closed, effects: [{ kind: 'navigate', route: { name: 'session', id: rest } }] };
  // 全文検索の行。残りが検索語そのもので、語の中のコロンもそのまま残る。
  if (kind === 'search') return searchQueryStep(closed, rest);
  if (kind === 'go' && rest === 'home') return { state: closed, effects: [{ kind: 'navigate', route: { name: 'home' } }] };
  if (kind === 'go' && rest === 'projects') return { state: closed, effects: [{ kind: 'navigate', route: { name: 'projects' } }] };
  // 設定の節の行。保持の設定はセッションの節の中にあるので、セッションの節へ移る。知らない節の名前は何もしない。
  if (kind === 'settings') {
    const at = rest === 'retention' ? 'agentClaude' : SETTINGS_SECTIONS.find((x): x is SettingsSection => x === rest);
    return { state: closed, effects: at ? [{ kind: 'navigate', route: { name: 'settings', at } }] : [] };
  }
  if (kind === 'cmd') {
    // ダイアログを開く行は、確認や入力のあるダイアログを差し替えない（overlay.ts の overlayReplaceable）。
    const opens = rest.startsWith('new-session') || rest === 'new-scratch' || rest === 'shortcuts' || rest === 'new-project';
    if (opens && !overlayReplaceable(closed.overlay)) return { state: closed, effects: [] };
    // 新しいセッションは、パレットを開いた画面のプロジェクトを最初から選ぶ。
    // Mediator はストアを見ないので、どれを選ぶかは presenter が ID の後ろに載せてくる（new-session:project:<id> か new-session:scratch）。
    if (rest.startsWith('new-session')) {
      const target = rest.slice('new-session'.length);
      const projectId = target.startsWith(':project:') ? target.slice(':project:'.length) : null;
      return { state: { ...closed, overlay: { kind: 'newSession', projectId, scratch: target === ':scratch' }, launch: { kind: 'idle' } }, effects: [{ kind: 'focus', target: 'newSessionName' }] };
    }
    switch (rest) {
      case 'sidebar': return sidebarStep(closed, { kind: 'action', action: { type: 'sidebar.toggle' } })!;
      case 'new-scratch': return { state: { ...closed, overlay: { kind: 'newSession', projectId: null, scratch: true }, launch: { kind: 'idle' } }, effects: [{ kind: 'focus', target: 'newSessionName' }] };
      case 'new-project': return { state: { ...closed, overlay: { kind: 'newProject' }, projectCreate: { kind: 'idle' } }, effects: [] };
      case 'rebuild-index': return { state: closed, effects: [{ kind: 'api.rebuildIndex' }] };
      case 'shortcuts': return { state: { ...closed, overlay: { kind: 'shortcuts' } }, effects: [] };
      case 'next-waiting': return nextWaitingStep(state, store);
    }
  }
  return { state: closed, effects: [] };
}

/** workbench 領域：TODO、メモ、アーティファクト、パレットの実行。状態はほとんど持たない。事後要約の待ちと失敗は Store が持つ。 */
export function workbenchStep(state: State, store: Store, input: Input): Step | null {
  if (input.kind !== 'action') return null;
  const i = input.action;
  switch (i.type) {
    // 追加した後も入力欄に居座らせて、続けて書けるようにする。
    case 'todo.add': return i.text.trim() ? { state, effects: [{ kind: 'api.addTodo', projectId: i.projectId, text: i.text.trim() }, { kind: 'focus', target: 'todoInput' }] } : { state, effects: [] };
    case 'session.spawn.detach': return { state, effects: [{ kind: 'api.detachSpawn', id: i.id }] };
    case 'session.pin': return { state, effects: [{ kind: 'api.setPinned', id: i.id, pinned: i.pinned }] };
    case 'session.mute': return { state, effects: [{ kind: 'api.setMuted', id: i.id, muted: i.muted }] };
    case 'session.hide': return { state, effects: [{ kind: 'api.setHidden', id: i.id, hidden: i.hidden }] };
    case 'session.snooze': return { state, effects: [{ kind: 'api.setSnoozed', id: i.id, snoozed: i.snoozed }] };
    case 'session.duplicate': return { state, effects: [{ kind: 'api.loadDuplicate', id: i.id }] };
    // 開いている会話を未読に戻したときは、戻した未読がすぐ既読にならないよう、離れるまで印を持つ（screen.ts の seenStep）。
    case 'session.seen.mark': return { state: { ...state, unreadKept: state.unreadKept !== null && i.ids.includes(state.unreadKept) ? null : state.unreadKept }, effects: i.ids.map((id) => ({ kind: 'api.markSeen' as const, sessionId: id })) };
    case 'session.unread.mark': return { state: { ...state, unreadKept: state.screen.name === 'session' && state.screen.id === i.id ? i.id : state.unreadKept }, effects: [{ kind: 'api.markUnread', id: i.id }] };
    case 'session.state.set': return { state: closePause(state, i.id), effects: [{ kind: 'api.setSessionState', id: i.id, body: stateBody(i) }] };
    case 'session.state.confirm': return { state: closePause(state, i.id), effects: [{ kind: 'api.confirmSessionState', id: i.id, body: { ...(i.returnOn !== undefined ? { returnOn: i.returnOn, ...(i.returnTime !== undefined ? { returnTime: i.returnTime } : {}) } : {}), ...(i.onReminder !== undefined ? { onReminder: i.onReminder } : {}), ...wakeBody(i) } }] };
    // 確認待ちをまとめて片付ける。TODO の取り消し（⌘Z）の積みは作らない（1 件ずつの操作だけが積む）。
    case 'pending.resolve': return {
      state,
      effects: [
        ...i.sessionIds.map((id): Effect => (i.accept ? { kind: 'api.confirmSessionState', id, body: {} } : { kind: 'api.rejectSessionState', id })),
        ...i.todoIds.map((id): Effect => ({ kind: 'api.todo', call: { op: i.accept ? 'confirm' : 'reject', id } })),
      ],
    };
    // 幅の変更は SplitPane の ActionBoundary が処理する。ここへ来るのは境界の外で発行されたときだけで、無視してよい。
    case 'split.resize': return { state, effects: [] };
    case 'palette.run': return paletteRun(state, store, i.command);
    default: return null;
  }
}
