import { randomUUID } from 'node:crypto';
import { prepChoiceOf, sealPeerLaunch, type AgentKind, type LaunchApprovalAnswer, type LaunchPrepAsk, type LaunchPrepChoice, type PeerKeyring, type PeerLaunchApi, type PeerLaunchRequest } from '@agent-hangar/shared';
import type { Db } from '../db/open.ts';
import { markLaunching, replaceLaunchApprovalAsk, type LaunchAnswerOutcome, type LaunchApprovalRow } from '../sessions/launchApprovals.ts';
import { resolvePeer } from './caller.ts';
import { versionAtLeast } from './version.ts';

/**
 * 別の PC を指定した起動の、起動前の準備の問い（#882、docs/design.md「起動前の準備」）。
 * 起動先の PC は、準備が問いを出したら起動の答えを保留し、頼んだ PC へ問い（prep-ask）を置く（peer/launchInbox.ts の hold）。
 * 頼んだ PC は写しの承認待ちを作り、利用者が答えたら起動先へ答え（prep-answer）を置く（forwardPrepAnswer）。
 * どちらも起動の頼みと同じ口（Worker の POST /launches）と同じ封を使い、Worker は変えない。
 * 結果（起動した、失敗、中止、期限切れ）は、元の起動の頼みの答えとして頼んだ PC へ到着する（peer/outbox.ts）。
 */

export type PrepSendDeps = {
  db: Db;
  /** この PC の ID（置く側）。 */
  deviceId: string;
  /** 頼みの口と封の鍵。同期が無い、または Worker の版が足りなければ null。 */
  link(): { api: PeerLaunchApi; ring: () => Promise<PeerKeyring> } | null;
  /** この hangar の版。答え（prep-answer）は相手がこれ以上のときだけ置く。問い（prep-ask）は版にかかわらず置く（読まない版は bad-payload で断るだけで、それは無視される）。peerKnowsPrep も使う。 */
  version?: string;
  now?: () => number;
  newId?: () => string;
};

export type PrepBody =
  | { op: 'prep-ask'; prepFor: string; agent: AgentKind; model: string; name?: string; prepAsk: LaunchPrepAsk }
  | { op: 'prep-answer'; prepFor: string; agent: AgentKind; model: string; prepChoice?: LaunchPrepChoice; prepCancel?: true };

/** 相手がこの機能を持つと確実に分かるか（相手の版がこの版以上）。偽のときは、問いを置いても読まれたと分からないので、利用者に別の口で知らせる。 */
export function peerKnowsPrep(deps: Pick<PrepSendDeps, 'db' | 'deviceId' | 'version'>, to: string): boolean {
  const peer = resolvePeer(deps.db, deps.deviceId, to);
  if (!peer || peer.device_id !== to || peer.outdated || !peer.status) return false;
  return deps.version === undefined || versionAtLeast(peer.status.hangar_version, deps.version);
}

/**
 * 準備の問いか答えを、別の PC へ置く。置けたら true。
 * 相手が知らない PC、頼みの口が無い、置くのに失敗した、のどれでも置かずに false を返す（投げない）。答えは、相手がこの機能を読む版でないときも置かない。
 */
export async function sendPrep(deps: PrepSendDeps, to: string, body: PrepBody): Promise<boolean> {
  const peer = resolvePeer(deps.db, deps.deviceId, to);
  if (!peer || peer.device_id !== to || peer.outdated || !peer.status) return false;
  if (body.op === 'prep-answer' && deps.version !== undefined && !versionAtLeast(peer.status.hangar_version, deps.version)) return false;
  const link = deps.link();
  if (!link) return false;
  const now = deps.now?.() ?? Date.now();
  const req: PeerLaunchRequest = {
    v: 1, createdAt: now, parentSessionId: '', projectId: null, scratch: true, agent: body.agent, account: '', permissionMode: '', model: body.model, prompt: '',
    op: body.op, prepFor: body.prepFor,
  };
  if (body.op === 'prep-ask') {
    req.prepAsk = body.prepAsk;
    if (body.name) req.name = [...body.name].slice(0, 200).join('');
  } else if (body.prepCancel) {
    req.prepCancel = true;
  } else {
    req.prepChoice = prepChoiceOf(body.prepChoice);
  }
  const id = (deps.newId ?? randomUUID)();
  try {
    const sealed = await sealPeerLaunch(await link.ring(), { requestId: id, from: deps.deviceId, to }, req);
    await link.api.put({ id, to, sealed, from: deps.deviceId });
    return true;
  } catch (e) {
    console.error('[peer] could not send a launch question or answer', e instanceof Error ? e.constructor.name : typeof e);
    return false;
  }
}

/**
 * 頼んだ側の写し（device_id が起動先の PC）への答えを、起動先へ置く。
 * 置く前に起動中にし（同時の 2 回目の答えは受けない）、置けなければ答え待ちに戻す。
 * 写しは、元の起動の頼みに答えが付いたら消える（peer/outbox.ts）。
 */
export async function forwardPrepAnswer(deps: PrepSendDeps, row: LaunchApprovalRow, answer: LaunchApprovalAnswer): Promise<LaunchAnswerOutcome> {
  if (!row.peerRequestId || !row.deviceId) return 'missing';
  if (!markLaunching(deps.db, row.id)) return 'missing';
  const cancel = 'cancel' in answer;
  const ok = await sendPrep(deps, row.deviceId, {
    op: 'prep-answer', prepFor: row.peerRequestId, agent: row.agent, model: row.model ?? '',
    ...(cancel ? { prepCancel: true as const } : { prepChoice: answer.choice }),
  });
  if (!ok) {
    replaceLaunchApprovalAsk(deps.db, row.id, row.ask);
    return 'failed';
  }
  return cancel ? 'cancelled' : 'launched';
}
