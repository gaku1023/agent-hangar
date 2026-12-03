import type { OpenTarget } from './push.ts';
import type { InboxView, Row } from './inbox.ts';
import type { ChatTarget } from './views/ChatScreen.tsx';

/**
 * 行の会話のページを開けるか。caps.chat のある PC の Claude Code の会話と、caps.chat.agents にある provider（Codex、opencode）の会話。
 * agents を名乗らない古い PC の Codex と opencode の行は、今までどおり PC で答える。
 */
export function chatTargetOf(view: InboxView, row: Row): ChatTarget | null {
  const chat = view.feeds.find((f) => f.deviceId === row.deviceId)?.caps?.chat;
  if (!chat) return null;
  if (row.agent !== null && !(Array.isArray(chat.agents) && chat.agents.includes(row.agent))) return null;
  return { sessionId: row.sessionId, deviceId: row.deviceId, deviceName: row.deviceName, projectName: row.projectName, title: row.title, input: chat.input, ...menuOf(view, row.deviceId), rcUrl: row.rcUrl, agent: row.agent };
}

/** ページのメニューと入力欄の材料（その PC のアカウントの名前、停止を受けるか、スマホからの再開を受けるか）。 */
function menuOf(view: InboxView, deviceId: string): Pick<ChatTarget, 'accounts' | 'stop' | 'launch' | 'images'> {
  const feed = view.feeds.find((f) => f.deviceId === deviceId);
  const accounts = Array.isArray(feed?.accounts) ? feed.accounts.map((a) => (typeof a?.name === 'string' ? a.name.trim() : '')).filter((n) => n.length > 0) : [];
  return { accounts: [...new Set(accounts)], stop: feed?.caps?.chat?.stop === true, launch: feed?.caps?.launch !== false, images: feed?.caps?.chat?.images === true };
}

/**
 * 起動した会話の会話のページの宛先（起動後のシート）。受信箱の素にまだ行が無くても、PC の caps.chat があれば開ける。
 * agent は起動したエージェント（Claude Code は null）。
 */
export function chatTargetOfLaunch(view: InboxView | null, l: { sessionId: string; deviceId: string; deviceName: string; projectName: string; title: string; agent: string | null }): ChatTarget | null {
  if (!view) return null;
  const row = [...view.waiting, ...view.running, ...view.returning, ...view.doneToday].find((r) => r.sessionId === l.sessionId);
  if (row) return chatTargetOf(view, row);
  const chat = view.feeds.find((f) => f.deviceId === l.deviceId)?.caps?.chat;
  if (!chat) return null;
  if (l.agent !== null && !(Array.isArray(chat.agents) && chat.agents.includes(l.agent))) return null;
  return { sessionId: l.sessionId, deviceId: l.deviceId, deviceName: l.deviceName, projectName: l.projectName, title: l.title, input: chat.input, ...menuOf(view, l.deviceId), rcUrl: null, agent: l.agent };
}

/**
 * 通知から開く会話のページの宛先。
 * 受信箱の素にある会話ならその行から。無ければ（もう待っていない、終わった）、通知の PC の ID で、無ければ名前で PC を探し、素に無い会話として読む。
 * PC が見つからないか、会話のページに答えない PC なら null（受信箱に印だけ付ける）。
 */
export function chatTargetOfNotice(view: InboxView, open: OpenTarget): ChatTarget | null {
  const rows = [...view.waiting, ...view.running, ...view.returning, ...view.doneToday];
  const row = rows.find((r) => r.sessionId === open.id);
  if (row) return chatTargetOf(view, row);
  const feed = view.feeds.find((f) => (open.deviceId ? f.deviceId === open.deviceId : !!open.pcName && f.deviceName === open.pcName));
  const chat = feed?.caps?.chat;
  if (!feed || !chat) return null;
  return { sessionId: open.id, deviceId: feed.deviceId, deviceName: feed.deviceName, projectName: '', title: '', input: chat.input, ...menuOf(view, feed.deviceId), rcUrl: null, agent: null, focusAsk: true, speculative: true };
}
