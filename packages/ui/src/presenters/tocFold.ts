import type { SessionDto } from '@agent-hangar/shared';
import type { SessionViewState } from '../mediator/types.ts';
import { currentRunOf, type Store } from '../store/store.ts';

/**
 * 要約のカード（S5）を出すか。書かれた要約（土台の要約でないもの）があるか、作成中か失敗の知らせがあるときである。
 * 本文が消えた会話は、土台の要約も残った手がかりとしてカードにする。
 */
export function hasSummaryCard(s: SessionDto, pending: boolean, error: string | null, gone = false): boolean {
  return (s.summary !== null && (gone || s.summary.source !== 'baseline')) || pending || error !== null;
}

/** 右の欄をはじめ折りたたむ、ターンの少なさの上限（これ以下なら折りたたむ）。 */
export const FEW_TURNS = 2;

/**
 * 終わった画面で、右の欄をはじめ折りたたむか（2026-10-16 の試作の S5 に添えた決まり）。
 * 要約のカードが無く、ターンが FEW_TURNS 以下なら、目次はほとんど空なので「目次 N」のバッジに折りたたんでおく。
 * そのときの開閉は保存する transcriptOpen を使わず、その画面だけの tocPeek で持つ。
 * presentSession と mediator の transcript.toggle が同じ判定を使う（⌘J の行き先を揃えるため）。
 * 実行中（run がある、または別の PC で動いていて peer chat の状態が止まっていない）、サブエージェントを見ている間、本文の無い会話は折りたたまない。
 * ただし統括のパネルが開いている間は、これらも含めてどの会話も折りたたむ（pillarOpen。State の orchestratorOpen）。
 */
export function tocFolds(store: Store, view: SessionViewState, id: string, pillarOpen: boolean): boolean {
  // 統括のパネルが開いている間は、どの会話も折りたたむ（パネルを閉じれば保存した開閉に戻る）。
  if (pillarOpen) return true;
  const s = store.sessions[id];
  if (!s || !s.hasTranscript || view.agentId !== null || currentRunOf(store, id) !== null) return false;
  // 別の PC で動いている会話も実行中として折りたたまない（この PCに run が無いので、見ている peer chat の状態で見分ける）。
  const peer = store.peerChat[id]?.status ?? null;
  if (peer !== null && peer !== 'stopped') return false;
  if (hasSummaryCard(s, store.summaryPending[id] === true, store.summaryFailed[id] ?? null)) return false;
  return s.stats.turns <= FEW_TURNS;
}
