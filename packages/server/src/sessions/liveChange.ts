import { turnPhaseOf, type LiveSessionDto } from '@agent-hangar/shared';
import type { Db } from '../db/open.ts';
import { touchRow } from '../db/notify.ts';
import type { NoticeEvent } from '../events/publisher.ts';
import { writeBaselineIfNeeded } from '../indexer/baseline.ts';
import { statusChanged } from './park.ts';
import { getSessionState } from './states.ts';
import { noteWake } from './wake.ts';

export type LiveChangeDeps = {
  db: Db; deviceId: string;
  hub: { broadcast(ev: NoticeEvent): void };
  /** 休みの数え直し（ParkWatch.reset）。動きが変わった会話に呼ぶ。 */
  resetPark: (sessionId: string) => void;
  /** hangar が起動した run に Claude の pid を書き込む（RunManager.linkRegistry）。書き込むのはここだけである。 */
  linkRegistry: (live: LiveSessionDto[]) => void;
};

/**
 * 実行中の一覧（Claude の登録）が変わったときの受け手を作る。実行中の一覧（agent/liveHub.ts の LiveHub）の onChange に渡す。
 *
 * 持っているのは、直前の一覧のコピーである。
 * 出入りしたセッションを見て土台の要約と問いを直し、動きが変わった印付きのセッションを配り直す。
 * 最初の読み取りは onChange を通らないので、一覧を読み始めた直後に prime で覚えさせる。
 */
export function createLiveChangeHandler(deps: LiveChangeDeps): { prime(live: readonly LiveSessionDto[]): void; onChange(live: LiveSessionDto[]): void } {
  const { db, deviceId, hub } = deps;
  // 実行中だったセッションの id。出入りを見て土台の要約の状態を書き替えるために持つ。
  let liveIds = new Set<string>();
  // 会話ごとの直前の動き。動きが変わった印付きのセッションを配り直すために持つ。
  let liveStatus = new Map<string, LiveSessionDto['status']>();
  // 裏だけが動いていた（aside）会話。登録の status は busy のままなので、本体が動き出したことは liveStatus の差では分からない。
  let asideIds = new Set<string>();
  const asideOf = (live: readonly LiveSessionDto[]): Set<string> => new Set(live.filter((l) => turnPhaseOf(l) === 'aside').map((l) => l.sessionId));
  // 作業中だが本文に動きが無い（noTurn）会話。休み中の自動圧縮かもしれないので、動きが見えるまで動き出しとは数えない。
  let noTurnIds = new Set<string>();
  const noTurnOf = (live: readonly LiveSessionDto[]): Set<string> => new Set(live.filter((l) => l.noTurn).map((l) => l.sessionId));
  // 会話ごとのエージェント。抜けた会話の行も引けるように、前の一覧の分も持つ。agent の無い行は Claude である。
  let agentOf = new Map<string, string>();
  const noteAgents = (live: readonly LiveSessionDto[]): void => {
    agentOf = new Map([...[...agentOf].filter(([id]) => liveIds.has(id)), ...live.map((l) => [l.sessionId, l.agent ?? 'claude-code'] as const)]);
  };
  const sessionIdOf = (providerSessionId: string): string | null =>
    (db.prepare('select id from sessions where provider = ? and provider_session_id = ?').get(agentOf.get(providerSessionId) ?? 'claude-code', providerSessionId) as { id: string } | undefined)?.id ?? null;
  return {
    prime(live) {
      noteAgents(live);
      liveIds = new Set(live.map((l) => l.sessionId));
      // 起動のときに動いていた会話の動きも覚えておく。
      liveStatus = new Map(live.map((l) => [l.sessionId, l.status]));
      asideIds = asideOf(live);
      noTurnIds = noTurnOf(live);
    },
    onChange(live) {
      hub.broadcast({ type: 'live.update', live });
      // 前の一覧（liveIds）にいた会話のエージェントは残したまま、新しい一覧の分を足す。
      noteAgents(live);
      // Claude の最後の書き込みは登録ファイルの削除より前に起きるので、索引の側では終了に気付けない。
      // 出入りしたセッションだけ、ここで土台の要約を書き直す。
      const now = new Set(live.map((l) => l.sessionId));
      const moved = [...new Set([...now, ...liveIds])].filter((id) => now.has(id) !== liveIds.has(id));
      liveIds = now;
      for (const providerSessionId of moved) {
        const sessionId = sessionIdOf(providerSessionId);
        if (!sessionId) continue;
        // 終わったセッションの問いにはもう答えられない。
        // 行を残すと、再開した直後の要対応のカードに前の run の問いが出てしまうので、問いだけを消す。
        if (!now.has(providerSessionId)) db.prepare('update session_activity set question = null where session_id = ?').run(sessionId);
        // 使用制限も、終わった run のものである。残すと、再開した直後に前の run のリセットの時刻（過ぎていればリセット済み）が出てしまう。
        if (!now.has(providerSessionId)) db.prepare('delete from session_limits where session_id = ?').run(sessionId);
        writeBaselineIfNeeded(db, sessionId, deviceId, now.has(providerSessionId));
        // 実行中かどうかは行に無い。行は変わらなくても中身が変わるので、名指しして配り直してもらう。
        touchRow(db, 'sessions', sessionId);
      }
      // 区切りを付けたセッションは、動きが変わると実行中に数えるか（parked）も変わる。
      // UI は live.update から動きしか直せないので、印の付いたものだけ行ごと配り直す。
      const at = Date.now();
      const asideNow = asideOf(live);
      const noTurnNow = noTurnOf(live);
      // 裏だけの間から、本体の作業中か入力待ちへ移った会話。休みへ移ったものは、裏が終わっただけなので動き出しではない。
      const fromAside = new Set(live.filter((l) => asideIds.has(l.sessionId) && !asideNow.has(l.sessionId) && !noTurnNow.has(l.sessionId) && l.status !== 'idle').map((l) => l.sessionId));
      // 本文に動きが無い間から、動きが見えた会話。裏のサブエージェントだけになったものも、間にターンがあったので数える。
      // 裏のシェルだけ（shell）へ移ったものは、圧縮が終わって元に戻っただけなので数えない。
      const fromNoTurn = new Set(live.filter((l) => noTurnIds.has(l.sessionId) && !noTurnNow.has(l.sessionId) && l.status !== 'idle' && !l.aside?.shell).map((l) => l.sessionId));
      for (const providerSessionId of new Set([...statusChanged(liveStatus, live), ...fromAside, ...fromNoTurn])) {
        const sessionId = sessionIdOf(providerSessionId);
        if (!sessionId) continue;
        // 動きが変わったら、休みの数え直しにする。
        deps.resetPark(sessionId);
        // 休みか裏だけの間から動き出したら覚える。状態を付けた後なら、知らせを止めない（wake.ts）。
        if ((liveStatus.get(providerSessionId) === 'idle' && !noTurnNow.has(providerSessionId)) || fromAside.has(providerSessionId) || fromNoTurn.has(providerSessionId)) noteWake(db, sessionId, at);
        if (getSessionState(db, sessionId)?.status) touchRow(db, 'sessions', sessionId);
      }
      liveStatus = new Map(live.map((l) => [l.sessionId, l.status]));
      asideIds = asideNow;
      noTurnIds = noTurnNow;
      // 実行中の数はどのプロジェクトでも変わりうるので、全部を名指しする。組むのは配る層で、受け手がいなければ組まない。
      for (const p of db.prepare('select id from projects where deleted_at is null').all() as { id: string }[]) touchRow(db, 'projects', p.id);
      deps.linkRegistry(live);
    },
  };
}
