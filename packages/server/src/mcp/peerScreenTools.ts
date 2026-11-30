import { remoteLiveOf, type LiveStatus, type MobileWaiting, type PeerChatItem, type PeerChatViewDto, type SessionLockDto } from '@agent-hangar/shared';
import { sessionLock } from '../db/queries.ts';
import { msg } from '../i18n/message.ts';
import { ORCHESTRATOR_PEER_VIEWER } from '../orchestrator/peerAsks.ts';
import { dbTranscriptReader, transcriptTail } from '../peer/chat/tail.ts';
import { sessionUrl, ToolError, type ToolDeps } from './tools.ts';
import { TURN_START_GRACE_MS, turnMarkOf, type WaitClock, type WaitResult } from './waitTool.ts';

/**
 * 統括が、同期している別の PC で動いている会話の様子を読み、ターンの終わりを待つ道（docs/design.md「統括」の別の PC の会話）。
 *
 * 別の PC の端末の文字はこの PC に無い。read_session_screen は、peer chat の見る側（peer/chat/viewer.ts）で元の PC から最近の項目を読み、端末に似せた行にして screen に入れる（source: 'transcript'）。
 * wait_for_session は、同期したロック（live と liveAt）をこの PC の DB で見て待ち、終わりに 1 回だけ見る側で最後の返答と確認の中身を読む。
 * 待つ間に元の PC へ往復しないのは、Worker の無料枠を待ちの長さに比例して使わないためである。
 * 3 秒より短いターンはロックに書かれない（runs/liveShare.ts）ので、同期したトランスクリプトのコピーに送った後の返答が来たことも終わりの印にする。
 * コピーの同期は 10〜40 秒遅れるため、送った後の 30 秒の猶予の間だけ、決まった時刻（PEER_WAIT_PEEK_AT_MS、3 回まで）に見る側で覗く。
 * 見る側は、手元のコピーの続きではなく頭から読む（元の PC が末尾の項目を返す）。コピーが追いついた会話で、続きが空になるのを避ける。
 * 元の PC が閉じている・眠っているとき（ロックが stale）は、読むのは断り、待つのは failed（peer_unreachable）で返す。
 */

type Viewer = NonNullable<ToolDeps['peerViewer']>;
type ViewOk = Extract<PeerChatViewDto, { ok: true }>;

/** 見る側の項目を、端末に似せた行にする。思考は載せない。 */
export function itemLines(it: PeerChatItem): string[] {
  const body = (s: string): string[] => s.replace(/\r/g, '').split('\n');
  switch (it.kind) {
    case 'user': return body(`❯ ${it.text}`);
    case 'assistant': return body(`⏺ ${it.text}`);
    case 'thinking': return [];
    case 'tool': return [`⏺ ${it.tool ? `${it.tool.name}(${it.tool.summary})${it.tool.ok ? '' : ' ✗'}` : it.text}`];
    case 'permission':
    case 'question': {
      const a = it.ask;
      if (!a) return body(`? ${it.text}`);
      const head = a.kind === 'permission' ? `? ${[a.tool, a.input].filter(Boolean).join(': ') || it.text}` : `? ${a.input ?? it.text}`;
      return [...body(head), ...a.options.map((o) => `  ${o.key}. ${o.label}`), ...(a.answered ? [`  → ${a.answered.label}`] : [])];
    }
    default: return body(it.text);
  }
}

/** 見る側で 1 回だけ元の PC から読む。読めなければ null。見終えたらすぐ見る人を外す。 */
async function readOnce(viewer: Viewer, sessionId: string): Promise<ViewOk | null> {
  try {
    const got = await viewer.open(sessionId, { viewer: ORCHESTRATOR_PEER_VIEWER, after: null });
    return got.ok ? got : null;
  } catch {
    return null;
  } finally {
    viewer.unwatch(sessionId, ORCHESTRATOR_PEER_VIEWER);
  }
}

/** 答えていない最後の確認。 */
function openAsk(items: PeerChatItem[]): PeerChatItem | null {
  for (let i = items.length - 1; i >= 0; i--) if (items[i]!.ask && !items[i]!.ask!.answered) return items[i]!;
  return null;
}

function waitingOfItems(items: PeerChatItem[]): MobileWaiting | null {
  const it = openAsk(items);
  const a = it?.ask;
  if (!it || !a) return null;
  return { kind: a.kind, text: a.kind === 'permission' ? [a.tool, a.input].filter(Boolean).join(': ') : a.input ?? it.text };
}

/** 最後の assistant の返答。since より古いもの（送る前のターン）は返さない。 */
function lastAssistant(items: PeerChatItem[], since: number | null): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind !== 'assistant' || !it.text.trim()) continue;
    return since !== null && it.at < since ? null : it.text;
  }
  return null;
}

export async function peerReadScreenTool(deps: ToolDeps, sessionId: string, lock: SessionLockDto, lines: number) {
  const viewer = deps.peerViewer;
  if (!viewer || lock.stale) throw new ToolError(msg('mcp.device.offline', { device: lock.deviceName }));
  const got = await readOnce(viewer, sessionId);
  if (!got) throw new ToolError(msg('mcp.device.offline', { device: lock.deviceName }));
  const items = got.update.items;
  const all = items.flatMap(itemLines);
  const ask = openAsk(items)?.ask;
  return {
    session_id: sessionId, device: lock.deviceName, source: 'transcript' as const,
    status: got.update.status ?? remoteLiveOf(lock),
    waiting_for: ask ? ask.kind : null,
    screen: all.slice(-lines).join('\n'),
  };
}

const PEER_POLL_MS = 1000;

/**
 * 猶予の間に見る側で覗く時刻（送った時刻からの ms）。
 * 3 秒より短いターンはロックに書かれず、コピーの同期は 10〜40 秒遅れるので、送った後の返答はこの PC の DB だけでは猶予の間に見えないことがある。
 * 覗く回数をここで抑え、Worker への往復を待ちの長さに比例させない。
 */
export const PEER_WAIT_PEEK_AT_MS = [3_000, 13_000, 23_000] as const;

/** 同期したトランスクリプトのコピーの末尾に、at より後の返答があるか。DB とファイルだけを読み、元の PC へは往復しない。 */
function repliedInCopy(readTranscript: ReturnType<typeof dbTranscriptReader>, sessionId: string, at: number): boolean {
  try {
    return transcriptTail(sessionId, null, 5, { readTranscript, pendingAsk: () => null }).items.some((it) => it.kind === 'assistant' && it.at > at);
  } catch {
    return false;
  }
}

/**
 * 別の PC の会話のターンの終わりか入力待ちまで、同期したロックを見て待つ。
 * 返り値は手元の wait_for_session と同じ形に device を足したもの。phase は status から読む（別の PC の置き場の状態は見ない）。
 */
export async function peerWaitTool(deps: ToolDeps, sessionId: string, seconds: number, clock: WaitClock): Promise<WaitResult & { device: string }> {
  const begun = clock.now();
  const deadline = begun + seconds * 1000;
  const read = (): SessionLockDto | null => {
    const l = sessionLock(deps.db, deps.deviceId, sessionId, clock.now());
    return l && l.deviceId !== deps.deviceId ? l : null;
  };
  let lock = read();
  const device = lock?.deviceName ?? '';
  let seenBusy = false;
  const mark = turnMarkOf(deps.db, sessionId);
  const copies = dbTranscriptReader(deps.db, { copies: true });

  const done = async (state: WaitResult['state'], live: LiveStatus | null, o: { reason?: WaitResult['reason']; started?: boolean; got?: ViewOk } = {}): Promise<WaitResult & { device: string }> => {
    // 様子の中身（最後の返答、確認）は、終わったときに 1 回だけ元の PC から読む（猶予の間に覗いて読めたなら、それを使う）。
    const got = o.got ?? (live !== null && deps.peerViewer && !lock?.stale ? await readOnce(deps.peerViewer, sessionId) : null);
    const items = got?.update.items ?? [];
    const waiting = state === 'waiting' ? waitingOfItems(items) ?? { kind: lock?.reason === 'permission' ? 'permission' as const : 'other' as const, text: '' } : null;
    return {
      session_id: sessionId, device, state, ...(o.reason ? { reason: o.reason } : {}), status: live,
      phase: live === null ? 'ended' : live === 'busy' ? 'running' : live === 'waiting' ? 'waiting' : 'running',
      ...(waiting ? { waiting } : {}),
      last_message: lastAssistant(items, mark && mark.expectsReply !== false ? mark.at : null),
      ...(mark ? { turn_started: o.started ?? seenBusy } : {}),
      waited_seconds: Math.round((clock.now() - begun) / 1000),
      url: sessionUrl(deps, sessionId),
    };
  };

  let peeks = 0;
  for (;;) {
    const now = clock.now();
    lock = read();
    if (!lock) return done('failed', null, { reason: 'not_running' });
    if (lock.stale) return done('failed', null, { reason: 'peer_unreachable' });
    const live = remoteLiveOf(lock);
    const inGrace = mark !== undefined && !seenBusy && now - mark.at < TURN_START_GRACE_MS;
    if (live === 'busy') seenBusy = true;
    else {
      // 送った時刻より古い状態は、送る前のターンのもの。元の PC の時計で書いた liveAt と比べる（ずれは数秒の内とみなす）。
      // 短いターンは liveAt が動かないので、コピーの返答の時刻（これも元の PC の時計）でも見る。
      const fresh = seenBusy || mark === undefined || (lock.liveAt ?? 0) > mark.at || repliedInCopy(copies, sessionId, mark.at);
      if (fresh || !inGrace) {
        if (live === 'waiting') return done('waiting', live, { started: fresh && (seenBusy || mark !== undefined) });
        if (lock.reason === 'limit') return done('failed', live, { reason: 'limit' });
        return done('finished', live, { started: seenBusy || (mark !== undefined && fresh) });
      }
      // 猶予の間で、終わりの印がまだ無い。決まった時刻にだけ見る側で覗き、送った後の返答があれば終わりとする。
      const peekAt = PEER_WAIT_PEEK_AT_MS[peeks];
      if (mark && deps.peerViewer && peekAt !== undefined && now - mark.at >= peekAt) {
        peeks++;
        const got = await readOnce(deps.peerViewer, sessionId);
        if (got && lastAssistant(got.update.items, mark.at) !== null) return done('finished', live, { started: true, got });
      }
    }
    if (now >= deadline) return done('timeout', live);
    await clock.sleep(Math.min(clock.pollMs ?? PEER_POLL_MS, deadline - now));
  }
}
