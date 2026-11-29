import { createHash } from 'node:crypto';
import { remoteLiveOf, type PeerChatAsk, type PeerChatOpIn, type PeerChatOpResult, type PeerChatViewDto } from '@agent-hangar/shared';
import type { Db } from '../db/open.ts';
import { displayName, remoteLocks } from '../db/queries.ts';
import type { AnswerAskArgs, AnswerAskResult, PendingAsk } from './asks.ts';

/**
 * 統括が、同期している別の PC の会話の確認を引いて答える芯（docs/design.md「統括」の別の PC の会話）。
 *
 * 統括は PC ごとに 1 つで、出来事（[hangar]）はその PC の会話の分しか届かない。
 * 別の PC の会話の確認は、統括が list_pending_asks を呼んだときにだけ、peer chat の見る側（peer/chat/viewer.ts）で元の PC から読む。
 * 答えも peer chat の answer の op で元の PC へ運ぶ。画面からほかの PC の会話に答えるのと同じ道で、元の PC の設定 peerChatAcceptFromPeers に従う。
 *
 * 安全の境界。
 * - by: 'policy' は効かせない。2 台とも統括が動いているとき、同じ確認に 2 つの統括が方針で反応しないためである。方針で押すのは、確認が出た PC の統括だけ。
 * - by: 'user' は、統括の今のターンが利用者の入力で始まったときだけ通す（呼び手が userTurn を渡す）。
 * - 相手の PC が閉じている・眠っているときは、答えられない理由 peer-unreachable と PC の名前を返す。
 */

/** 1 回の一覧で読みに行く別の PC の会話の数の上限。入力待ちの新しい順に絞る。1 件ごとに元の PC へ往復するためである。 */
export const PEER_ASK_SCAN_MAX = 6;
/** 統括が見る側として名乗る ID（peer chat の viewer）。見終えたらすぐ外す。 */
export const ORCHESTRATOR_PEER_VIEWER = 'orchestrator';
/** 答えた ask_id を覚えておく長さ（asks.ts の ANSWERED_KEEP_MS と同じ）。 */
const ANSWERED_KEEP_MS = 10 * 60_000;

/** 読みに行く候補。permission は、ロックの止まった理由が許可待ちか（つながらなくても一覧に残す）。 */
export type PeerAskCandidate = { sessionId: string; deviceName: string; since: number | null; permission: boolean };

export type PeerAsksDeps = {
  db: Db;
  /** この PC。候補を DB のロックから引くときに使う。candidates を渡せば要らない。 */
  deviceId?: string;
  /** peer chat の見る側。 */
  viewer: {
    open(sessionId: string, o: { viewer: string; after?: string | null }): Promise<PeerChatViewDto>;
    unwatch(sessionId: string, viewer: string): void;
    op(sessionId: string, op: PeerChatOpIn): Promise<PeerChatOpResult>;
  };
  /** 読みに行く候補。省けば DB のロック（別の PC の入力待ち）から引く。 */
  candidates?(): PeerAskCandidate[];
  now?(): number;
};

export type PeerAsks = {
  list(): Promise<PendingAsk[]>;
  /** この ask_id が別の PC の確認として一覧に載せたものか。 */
  owns(askId: string): boolean;
  answer(args: AnswerAskArgs, userTurn: boolean): Promise<AnswerAskResult>;
};

type Entry = { sessionId: string; peerAskId: string; device: string; answerable: boolean; options: { key: string; label: string }[] };

const hash = (parts: unknown[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);

/** 別の PC で入力待ちの会話（黙った PC と、使用制限のリセット待ちは除く）。新しい順。 */
export function peerAskCandidates(db: Db, deviceId: string, now: number): PeerAskCandidate[] {
  return remoteLocks(db, deviceId, now)
    .filter(({ lock }) => !lock.stale && remoteLiveOf(lock) === 'waiting' && lock.reason !== 'reset')
    .map(({ sessionId, lock }) => ({ sessionId, deviceName: lock.deviceName, since: lock.liveAt ?? null, permission: lock.reason === 'permission' }))
    .sort((a, b) => (b.since ?? 0) - (a.since ?? 0));
}

export function createPeerAsks(deps: PeerAsksDeps): PeerAsks {
  const now = deps.now ?? Date.now;
  const index = new Map<string, Entry>();
  const answered = new Map<string, number>();
  const candidates = deps.candidates ?? (() => (deps.deviceId ? peerAskCandidates(deps.db, deps.deviceId, now()) : []));
  const sessionRow = deps.db.prepare(`select s.custom_title, sn.name, s.ai_title, s.first_prompt, p.name project from sessions s
    left join session_notes sn on sn.session_id = s.id and sn.deleted_at is null
    left join projects p on p.id = s.project_id and p.deleted_at is null
    where s.id = ? and s.deleted_at is null`);

  const wasAnswered = (askId: string): boolean => {
    const t = now();
    for (const [id, until] of answered) if (until <= t) answered.delete(id);
    return answered.has(askId);
  };

  async function readOne(c: PeerAskCandidate): Promise<PendingAsk[]> {
    const row = sessionRow.get(c.sessionId) as { custom_title: string | null; name: string | null; ai_title: string | null; first_prompt: string | null; project: string | null } | undefined;
    const base = { session_id: c.sessionId, title: row ? displayName(row, undefined) ?? '' : '', project: row?.project ?? null, since: c.since, device: c.deviceName };
    let got: PeerChatViewDto;
    try {
      got = await deps.viewer.open(c.sessionId, { viewer: ORCHESTRATOR_PEER_VIEWER });
    } catch {
      got = { ok: false, reason: 'unreachable' };
    } finally {
      deps.viewer.unwatch(c.sessionId, ORCHESTRATOR_PEER_VIEWER);
    }
    if (!got.ok) {
      // 許可待ちは、つながらなくても待っていることだけは伝える（どこで答えればよいかを言えるように）。
      if (!c.permission) return [];
      return [{ ...base, ask_id: hash(['peer-offline', c.sessionId, c.since]), kind: 'permission', tool: null, input: null, description: null, options: [], answerable: false, unanswerable: { reason: 'peer-unreachable', device: c.deviceName } }];
    }
    const out: PendingAsk[] = [];
    for (const it of got.update.items) {
      const ask: PeerChatAsk | undefined = it.ask;
      if (!ask || ask.answered) continue;
      const askId = hash(['peer', c.sessionId, ask.askId]);
      const answerable = ask.answerable !== false;
      const options = ask.options.map((o) => ({ key: o.key, label: o.label }));
      index.set(askId, { sessionId: c.sessionId, peerAskId: ask.askId, device: c.deviceName, answerable, options });
      out.push({
        ...base, ask_id: askId, kind: ask.kind, tool: ask.tool ?? null, input: ask.input ?? null, description: ask.title ?? null, options, answerable,
        ...(answerable ? {} : { unanswerable: { reason: 'screen' as const, device: c.deviceName } }),
        ...(ask.step ? { step: { ...ask.step } } : {}),
      });
    }
    return out;
  }

  return {
    async list() {
      const picked = candidates().slice(0, PEER_ASK_SCAN_MAX);
      const all = await Promise.all(picked.map((c) => readOne(c)));
      return all.flat();
    },

    owns: (askId) => index.has(askId),

    async answer(args, userTurn) {
      if (wasAnswered(args.askId)) return { ok: false, reason: 'already-answered' };
      const e = index.get(args.askId);
      if (!e) return { ok: false, reason: 'ask-mismatch' };
      // 方針の自動の答えは、確認が出た PC の統括だけが押す。
      if (args.by !== 'user' || !userTurn) return { ok: false, reason: 'not-allowed' };
      if (!e.answerable) return { ok: false, reason: 'not-answerable' };
      const keys = Array.isArray(args.option) ? args.option : [args.option];
      const chosen = keys.map((k) => e.options.find((o) => o.key === k));
      if (keys.length === 0 || chosen.some((o) => !o)) return { ok: false, reason: 'ask-mismatch' };
      let r: PeerChatOpResult;
      try {
        r = await deps.viewer.op(e.sessionId, { t: 'answer', askId: e.peerAskId, keys, ...(args.text !== undefined ? { text: args.text } : {}) });
      } catch {
        r = { ok: false, reason: 'unreachable' };
      }
      if (r.ok) {
        answered.set(args.askId, now() + ANSWERED_KEEP_MS);
        return { ok: true, label: chosen.map((o) => o!.label).join(', ') };
      }
      switch (r.reason) {
        case 'already-answered':
          answered.set(args.askId, now() + ANSWERED_KEEP_MS);
          return { ok: false, reason: 'already-answered' };
        case 'ask-mismatch':
          return { ok: false, reason: 'ask-mismatch' };
        case 'refused-by-setting':
          return { ok: false, reason: 'refused-by-setting', device: e.device };
        // 頼みは置いたが答えが返らなかった。元の PC で打たれたかもしれない。
        case 'expired':
          return { ok: false, reason: 'peer-unreachable', device: e.device, sent: true };
        default:
          return { ok: false, reason: 'peer-unreachable', device: e.device };
      }
    },
  };
}
