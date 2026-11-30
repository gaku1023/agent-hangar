import type { SessionLockDto } from '@agent-hangar/shared';
import { sessionLock } from '../db/queries.ts';
import { msg } from '../i18n/message.ts';
import { stopFromScreen } from '../peer/screenStop.ts';
import { isOrchestratorCtx } from './orchestratorTools.ts';
import { ToolError, type ToolContext, type ToolDeps } from './tools.ts';
import { noteTurnStart } from './waitTool.ts';

/**
 * 統括が、同期している別の PC で動いている会話に send_to_session と stop_session を効かせる道（docs/design.md「統括」の別の PC の会話）。
 * 統括は PC ごとに 1 つで、両方の PC を開いておけば、どちらの統括からでも両方の会話を操作できる。閉じている PC の会話は操作できない。
 *
 * - send は peer chat の send の op（画面からほかの PC の会話に送るのと同じ道）。元の PC の設定 peerChatAcceptFromPeers に従い、作業中と確認の待ちの間は元の PC が保留し、止まったら渡す。
 * - stop はサイドバーのメニューの停止と同じ道（peer/screenStop.ts）。
 * 統括のセッション別 URL からだけ通す。ほかの会話は、今までどおり自分が起動した別の PC の会話だけを操作できる（mcp/peerTools.ts の remoteSpawnOf）。
 */

/** 統括からの呼び出しで、その会話が別の PC で動いているなら、そのロック。違えば null（呼び手は今までの道へ進む）。 */
export function peerTargetOf(deps: ToolDeps, ctx: ToolContext, sessionId: string): SessionLockDto | null {
  if (!isOrchestratorCtx(deps, ctx)) return null;
  const lock = sessionLock(deps.db, deps.deviceId, sessionId, Date.now());
  if (!lock || lock.deviceId === deps.deviceId) return null;
  return lock;
}

export async function peerSendTool(deps: ToolDeps, sessionId: string, lock: SessionLockDto, text: string, submit: boolean) {
  const viewer = deps.peerViewer;
  if (!viewer) throw new ToolError(msg('mcp.screen.otherDevice', { device: lock.deviceName }));
  if (!submit) throw new ToolError(msg('mcp.peerSession.submitRequired'));
  // 確認が出ている間は、元の PC の保留（peer/chat/queue.ts）が渡さずに待つので、文が確認の答えになることはない。
  // 同期したロックで断ると、答えた直後のロックの遅れで断ってしまう（2026-11-30 の実物で 2 回続けて断った）。なので断らずに送る。
  let r;
  try {
    r = await viewer.op(sessionId, { t: 'send', text });
  } catch (e) {
    throw new ToolError(msg('mcp.peerSession.sendFailed', { device: lock.deviceName, reason: e instanceof Error ? e.message : String(e) }));
  }
  if (!r.ok) {
    if (r.reason === 'refused-by-setting') throw new ToolError(msg('mcp.peerSession.refusedBySetting', { device: lock.deviceName }));
    if (r.reason === 'offline' || r.reason === 'unreachable' || r.reason === 'no-link') throw new ToolError(msg('mcp.device.offline', { device: lock.deviceName }));
    throw new ToolError(msg('mcp.peerSession.sendFailed', { device: lock.deviceName, reason: r.reason }));
  }
  // 送った時刻を残す。続く wait_for_session が、送る前のターンの idle を終わりと読まないためである（peerScreenTools.ts）。
  noteTurnStart(deps.db, sessionId, { at: Date.now() });
  // 元の PC は文をいつも保留に入れ、ターンが止まって入力欄が空になったら渡す。返り値で「保留した」とは言わない（作業中と誤読される）。
  return { session_id: sessionId, device: lock.deviceName, sent_chars: text.length, submitted: true };
}

export async function peerStopTool(deps: ToolDeps, sessionId: string, lock: SessionLockDto) {
  if (!deps.peer) throw new ToolError(msg('mcp.stopSession.otherDevice', { device: lock.deviceName }));
  const out = await stopFromScreen({ db: deps.db, deviceId: deps.deviceId, peer: deps.peer, ...(deps.language ? { language: deps.language } : {}) }, { sessionId });
  return out.status === 'requested'
    ? { status: 'requested' as const, session_id: sessionId, request_id: out.requestId, device: out.device }
    : { status: 'refused' as const, session_id: sessionId, reason: out.reason, device: lock.deviceName, note: out.message };
}
