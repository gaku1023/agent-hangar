import { FOLDER_TRUST_TOOL, type PeerChatAsk, type Translate } from '@agent-hangar/shared';
import type { Store } from '../store/store.ts';
import { answeredText, askModelOf, type AskCardModel } from './peerChat.ts';

/**
 * この PC の会話の確認（許可と質問。Claude Code、Codex、opencode）を、確認の部品（views/AskCard.tsx）が描く値にする。
 * ホームの行が使う（会話の画面には出さない。ターミナルで答える）。確認が無い会話は null。
 * 答えられない確認（answerable: false）は hostOnly を立てる。画面は「ターミナルを開く」ボタンだけを出す。
 */
export function presentLocalAsk(store: Store, sessionId: string, t: Translate): AskCardModel | null {
  const cur = store.localAsks[sessionId];
  if (!cur) return null;
  const hostOnly = cur.answered === null && cur.ask.answerable === false ? t('peerChat.ask.unanswerable', { device: store.device?.name ?? '' }) : null;
  return askModelOf(t, cur.ask, { answered: cur.answered, hostOnly, pending: cur.pending, locked: false, rejected: cur.rejected ?? 0 });
}

/** 答えが通ったあとの記録の文（「Mac で 1 回だけ許可」）。 */
export function localAnsweredLine(t: Translate, ask: PeerChatAsk, label: string, device: string): string {
  if (ask.loginUrl !== undefined) return t('peerChat.ask.loginDone');
  return answeredText(t, ask.tool === FOLDER_TRUST_TOOL ? 'question' : ask.kind, ask.secret === true, device, label);
}
