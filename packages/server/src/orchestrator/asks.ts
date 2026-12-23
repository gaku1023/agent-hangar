import { createHash } from 'node:crypto';
import { permissionAutoToolsOf, type LiveSessionDto, type PeerChatAskStep, type PermissionPolicy } from '@agent-hangar/shared';
import { pendingQuestionOf, type PendingQuestion } from '../agent/waiting.ts';
import type { Db } from '../db/open.ts';
import { displayName } from '../db/queries.ts';
import { aliveRunForSession } from '../runs/queries.ts';
import type { PeerChatLocal } from '../peer/chat/host.ts';
import { deleteAutoApproval, insertAutoApproval } from './autoApprovals.ts';

/**
 * 統括がほかの会話の許可待ちに答える芯（docs/design.md「統括」の許可、MCP の list_pending_asks と answer_ask）。
 *
 * 答えはペインへのキー入力で、peer chat の宿主の答え手（peer/chat/host.ts の local）を通す。
 * ほかの PC からの答えと同じ照合と記録を通るので、同じ確認に 2 度は打たず、利用者が先に答えれば打たずに断る。
 *
 * 安全の境界は hangar が機械で守る（統括の読みに頼らない）。
 * - 統括自身の確認は一覧に載せず、答えない。
 * - by: 'policy' は、方針のツール（無ければ読み取りと検索の 4 つ）の、許可の確認の、「今回だけ許す」の行（Yes）だけを押せる。質問は押せない。
 *   押す前に記録を書き、書けなければ打たず、打てなければ記録を消す。1 分に ORCHESTRATOR_POLICY_RATE 回まで。
 * - by: 'user' は、統括の今のターンが利用者の入力で始まったときだけ通す（userTurn）。
 * - Claude Code、Codex、opencode の会話に答える（確認は host.local の口から読む）。口に確認が無い会話は answerable: false で載せ、伝えるだけにする。
 * - Codex と opencode の by: 'policy' は、key が once の行（1 回だけ許可）だけを押せる。
 *
 * 答えられない確認には、理由と PC の名前（unanswerable）を添え、統括が「どこで答えればよいか」を言えるようにする。
 * 画面の確認が読めない質問でも、hook と本文に残った問い（session_activity と AskUserQuestion の呼び出しの入力）から、本文と選択肢を出す。
 * 2026-11-17 に、質問が出て 2〜3 秒の、画面に確認がまだ描かれていない間に一覧を引き、本文も選択肢も空で伝えたことがあった。
 */

/** by: 'policy' の答えの、1 分あたりの上限。超えたら断り、利用者へ知らせる（暴走の歯止め）。 */
export const ORCHESTRATOR_POLICY_RATE = 20;
const RATE_WINDOW_MS = 60_000;
/** 答えた ask_id を覚えておく長さ（答え手の ANSWERED_TTL_MS と同じ）。 */
const ANSWERED_KEEP_MS = 10 * 60_000;
/**
 * 「今回だけ許す」の行。Claude Code の許可の確認の 1 行目（2.1.319 の実機で `1. Yes`）。
 * 「今後は聞かない」（Yes, and don't ask again …）、「この会話の間は許す」（Yes, allow reading from …）、モードを替える行、断る行は当たらない。
 * 文言が版で変わって当たらなくなれば、方針の答えが not-allowed になるだけで、広い方へは倒れない。
 */
const ONE_TIME_ALLOW = /^yes$/i;

/**
 * 統括が答えられない理由。
 * - agent：使わなくなった（Codex と opencode にも答えられるようになった。型は古い呼び手のために残す）。
 * - outside-hangar：hangar が起動していない端末で動いている（この PC の hangar の画面が無い）。その端末で答えてもらう。
 * - not-on-screen：hangar の画面はあるが、確認がまだ読めない（出た直後の描き途中など）。数秒おいて一覧を引き直すと答えられることがある。
 * - screen：画面の確認は読めたが、中身が合わないか、統括が押せない形（タブの中の複数選択など）。
 * - peer-unreachable：別の PC の会話で、その PC に接続できない（閉じている、眠っている、同期が止まっている）。その PC を開いてもらう。
 */
export type UnanswerableReason = 'agent' | 'outside-hangar' | 'not-on-screen' | 'screen' | 'peer-unreachable';

export type PendingAsk = {
  ask_id: string;
  session_id: string;
  title: string;
  project: string | null;
  kind: 'permission' | 'question';
  tool: string | null;
  input: string | null;
  description: string | null;
  options: { key: string; label: string }[];
  answerable: boolean;
  /** 答えられない確認だけに付く。device はその会話が動いている PC の名前。 */
  unanswerable?: { reason: UnanswerableReason; device: string | null };
  /** 別の PC の会話の確認だけに付く、その PC の名前（orchestrator/peerAsks.ts）。 */
  device?: string;
  since: number | null;
  /**
   * 1 回の呼び出しに問いが複数ある質問の、今のタブ（index は 1 始まり）。
   * 問いは 1 つずつ載り、答えると次の問いが別の ask_id で載る。submit は最後の確認のタブで、答えていない問いが残るときだけ載る（最後の問いに答えると自動で送る）。
   * 問いが 1 つの確認には付けない。
   */
  step?: PeerChatAskStep;
};

export type AnswerAskArgs = {
  askId: string;
  /** 押す行の key。複数選択の質問は配列（by: 'user' のときだけ）。 */
  option: string | string[];
  by: 'policy' | 'user';
  /** by: 'policy' の理由の 1 行。呼び手（MCP の層）が空でないことを確かめてから渡す。 */
  reason?: string;
  /** 質問の自由入力（by: 'user' のときだけ）。 */
  text?: string;
};

/**
 * peer-unreachable と refused-by-setting は、別の PC の会話の確認だけ（orchestrator/peerAsks.ts）。device はその PC の名前。
 * refused-by-setting は、その PC の設定でほかの PC からの操作を受けない。
 */
export type AnswerAskRefusal = 'ask-mismatch' | 'already-answered' | 'not-allowed' | 'not-answerable' | 'rate-limited' | 'peer-unreachable' | 'refused-by-setting';
export type AnswerAskResult = { ok: true; label: string } | { ok: false; reason: AnswerAskRefusal; sent?: true; device?: string };

export type OrchestratorAsksDeps = {
  db: Db;
  /** この PC。hangar の run がこの PC のものかと、PC の名前を引くのに使う。 */
  deviceId: string;
  /** 画面の確認が読めない質問の、hook と本文に残った問い。省けば agent/waiting.ts の pendingQuestionOf で DB から読む。 */
  questionOf?(sessionId: string): PendingQuestion | null;
  /** この PC の実行中の一覧（agent/liveHub.ts）。 */
  live(): LiveSessionDto[];
  /** この PC の Claude Code の会話の質問に答える口。無ければ全部を answerable: false にする。 */
  local: Pick<PeerChatLocal, 'currentAsk' | 'answer'> | null;
  /** 設定の permissionPolicy（無ければ null、既定として読む）。 */
  policy(): PermissionPolicy | null;
  /** 統括の今のターンが利用者の入力で始まったか（orchestrator/turnMark.ts の userTurnOf）。偽なら by: 'user' を断る。 */
  userTurn(orchestratorSessionId: string): boolean;
  /** 方針の答えが上限に当たったとき（1 分に 1 度まで）。 */
  onRateLimited?(): void;
  now?(): number;
};

export type OrchestratorAsks = {
  list(selfSessionId: string): { asks: PendingAsk[]; policy: { text: string | null; auto_tools: string[] } };
  answer(selfSessionId: string, args: AnswerAskArgs): Promise<AnswerAskResult>;
  /** 統括の今のターンが利用者の入力で始まったか（set_permission_policy も同じ条件で断る）。 */
  userTurn(selfSessionId: string): boolean;
};

type Located = PendingAsk & { peerAskId: string | null; provider: string };

/** 方針で押せる「今回だけ許す」の行。Claude Code は 1 行目（Yes）、Codex と opencode は key が once の行。 */
const isOneTime = (provider: string, o: { key: string; label: string }): boolean => (provider === 'claude-code' ? ONE_TIME_ALLOW.test(o.label.trim()) : o.key === 'once');

const hash = (parts: unknown[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);

export function createOrchestratorAsks(deps: OrchestratorAsksDeps): OrchestratorAsks {
  const now = deps.now ?? Date.now;
  const answered = new Map<string, number>();
  const policyTimes: number[] = [];
  let limitedUntil = 0;

  const questionOf = deps.questionOf ?? ((id: string) => pendingQuestionOf(deps.db, id));
  const deviceRow = deps.db.prepare('select name from devices where id = ?');
  const deviceName = (): string | null => (deviceRow.get(deps.deviceId) as { name: string } | undefined)?.name ?? null;
  /** hangar がこの PC で起動した run（画面のある tmux）があるか。 */
  const hasPane = (sessionId: string): boolean => aliveRunForSession(deps.db, sessionId, deps.deviceId, now())?.deviceId === deps.deviceId;

  const sessionRow = deps.db.prepare(`select s.id, s.custom_title, sn.name, s.ai_title, s.first_prompt, p.name project from sessions s
    left join session_notes sn on sn.session_id = s.id and sn.deleted_at is null
    left join projects p on p.id = s.project_id and p.deleted_at is null
    where s.provider = ? and s.provider_session_id = ? and s.deleted_at is null`);

  /** 実行中の一覧の、許可か質問を待っている会話の確認を全部（統括自身も含む）。 */
  function locate(): Located[] {
    const out: Located[] = [];
    let device: string | null | undefined;
    const why = (reason: UnanswerableReason) => ({ reason, device: device === undefined ? (device = deviceName()) : device });
    for (const l of deps.live()) {
      if (l.waitingFor !== 'permission' && l.waitingFor !== 'question') continue;
      const provider = l.agent ?? 'claude-code';
      const row = sessionRow.get(provider, l.sessionId) as { id: string; custom_title: string | null; name: string | null; ai_title: string | null; first_prompt: string | null; project: string | null } | undefined;
      if (!row) continue;
      const base = { session_id: row.id, title: displayName(row, l) ?? '', project: row.project, description: l.permission?.description ?? null, since: l.statusAt ?? null };
      const ask = deps.local?.currentAsk(row.id) ?? null;
      if (ask) {
        const answerable = ask.answerable !== false;
        out.push({
          ...base, ask_id: hash([provider, row.id, ask.askId]), peerAskId: ask.askId, provider, kind: ask.kind,
          tool: ask.tool ?? l.permission?.tool ?? null, input: ask.screen ?? ask.input ?? null, options: ask.options.map((o) => ({ key: o.key, label: o.label })), answerable,
          ...(answerable ? {} : { unanswerable: why('screen') }),
          ...(ask.step ? { step: { ...ask.step } } : {}),
        });
        continue;
      }
      // 口に確認が無い会話（画面に確認が読めない Claude Code、まだ要求が到着していない Codex と opencode）は、伝えるだけにする。
      // 問いは hook と本文に残ったものから出す（答えるのは画面の確認を見てからなので、ここで出す選択肢では押さない）。
      const kind = l.waitingFor;
      const tool = l.permission?.tool ?? null;
      const asking = kind === 'question' || tool === 'AskUserQuestion';
      const q = asking ? questionOf(row.id) : null;
      const input = q?.text ?? l.permission?.input ?? null;
      const options = (q?.options ?? []).map((label, i) => ({ key: String(i + 1), label }));
      const reason: UnanswerableReason = hasPane(row.id) ? 'not-on-screen' : 'outside-hangar';
      out.push({ ...base, ask_id: hash([provider, row.id, kind, tool, l.permission?.input ?? null, l.statusAt ?? null]), peerAskId: null, provider, kind, tool, input, options, answerable: false, unanswerable: why(reason) });
    }
    return out;
  }

  const strip = ({ peerAskId: _p, provider: _v, ...a }: Located): PendingAsk => a;

  const wasAnswered = (askId: string): boolean => {
    const t = now();
    for (const [id, until] of answered) if (until <= t) answered.delete(id);
    return answered.has(askId);
  };

  function rateOk(): boolean {
    const t = now();
    while (policyTimes.length > 0 && policyTimes[0]! <= t - RATE_WINDOW_MS) policyTimes.shift();
    if (policyTimes.length < ORCHESTRATOR_POLICY_RATE) return true;
    if (t >= limitedUntil) {
      limitedUntil = t + RATE_WINDOW_MS;
      deps.onRateLimited?.();
    }
    return false;
  }

  return {
    userTurn: (selfSessionId) => deps.userTurn(selfSessionId),
    list(selfSessionId) {
      const policy = deps.policy();
      return {
        asks: locate().filter((a) => a.session_id !== selfSessionId).map(strip),
        policy: { text: policy?.text ?? null, auto_tools: permissionAutoToolsOf(policy) },
      };
    },

    async answer(selfSessionId, args) {
      if (wasAnswered(args.askId)) return { ok: false, reason: 'already-answered' };
      const ask = locate().find((a) => a.ask_id === args.askId);
      if (!ask) return { ok: false, reason: 'ask-mismatch' };
      // 自分の許可は自分で出せない。
      if (ask.session_id === selfSessionId) return { ok: false, reason: 'not-allowed' };
      if (args.by === 'user' && !deps.userTurn(selfSessionId)) return { ok: false, reason: 'not-allowed' };
      if (!ask.answerable || ask.peerAskId === null || !deps.local) return { ok: false, reason: 'not-answerable' };
      const keys = Array.isArray(args.option) ? args.option : [args.option];
      const chosen = keys.map((k) => ask.options.find((o) => o.key === k));
      if (keys.length === 0 || chosen.some((o) => !o)) return { ok: false, reason: 'ask-mismatch' };

      let recordId: string | null = null;
      if (args.by === 'policy') {
        const policy = deps.policy();
        const allowed = ask.kind === 'permission' && ask.tool !== null && permissionAutoToolsOf(policy).includes(ask.tool)
          && keys.length === 1 && isOneTime(ask.provider, chosen[0]!) && (args.text === undefined || args.text === '');
        if (!allowed) return { ok: false, reason: 'not-allowed' };
        if (!rateOk()) return { ok: false, reason: 'rate-limited' };
        // 打つ前に書く。書けなければ投げて、打たない。
        recordId = insertAutoApproval(deps.db, {
          at: now(), sessionId: ask.session_id, title: ask.title, tool: ask.tool!, input: ask.input ?? '', label: chosen[0]!.label, reason: args.reason ?? '', policyText: policy?.text ?? null,
        });
        policyTimes.push(now());
      }

      const r = await deps.local.answer(ask.session_id, ask.peerAskId, keys, args.by === 'user' ? args.text : undefined);
      if (r.ok || r.sent || r.reason === 'already-answered') answered.set(args.askId, now() + ANSWERED_KEEP_MS);
      if (r.ok) return { ok: true, label: r.label };
      // キーが到着したかもしれない断り（sent）は、記録を残す。何も打っていない断りは消す。
      if (recordId !== null && !r.sent) deleteAutoApproval(deps.db, recordId);
      const reason: AnswerAskRefusal = r.reason === 'already-answered' ? 'already-answered' : 'ask-mismatch';
      return r.sent ? { ok: false, reason, sent: true } : { ok: false, reason };
    },
  };
}
