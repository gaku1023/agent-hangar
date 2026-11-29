import type { LiveSessionDto, PeerChatAsk, PermissionPolicy } from '@agent-hangar/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../db/open.ts';
import type { AnswerResult } from '../peer/chat/answer.ts';
import { createOrchestratorAsks, ORCHESTRATOR_POLICY_RATE } from './asks.ts';
import { listAutoApprovals } from './autoApprovals.ts';

/**
 * 統括の許可のツールの芯（list_pending_asks と answer_ask の中身）。
 * 画面へのキー入力は偽の口（local）に置き換え、何が打たれたかだけを見る。
 */

const OPTIONS = [
  { key: '1', label: 'Yes' },
  { key: '2', label: "Yes, and don't ask again for: cat *" },
  { key: '3', label: 'No' },
];

type World = {
  db: Db;
  live: LiveSessionDto[];
  asks: Map<string, PeerChatAsk>;
  typed: { sessionId: string; askId: string; keys: string[]; text?: string }[];
  result: AnswerResult;
  policy: PermissionPolicy | null;
  userTurn: boolean;
  limited: number;
  now: number;
  questions: Map<string, { text: string; options: string[] }>;
};

let w: World;
const svc = () => createOrchestratorAsks({
  db: w.db,
  deviceId: 'd',
  live: () => w.live,
  questionOf: (sessionId) => w.questions.get(sessionId) ?? null,
  local: {
    currentAsk: (sessionId) => w.asks.get(sessionId) ?? null,
    answer: async (sessionId, askId, keys, text) => {
      w.typed.push({ sessionId, askId, keys, ...(text !== undefined ? { text } : {}) });
      const r = w.result;
      // 打てた答えは確認を閉じる。
      if (r.ok) w.asks.delete(sessionId);
      return r;
    },
  },
  policy: () => w.policy,
  userTurn: () => w.userTurn,
  onRateLimited: () => { w.limited++; },
  now: () => w.now,
});

function addSession(id: string, provider: string, providerId: string, title: string): void {
  w.db.prepare('insert into sessions (id, provider, provider_session_id, cwd, home_device, updated_at, origin_device, custom_title) values (?, ?, ?, ?, ?, 1, ?, ?)').run(id, provider, providerId, '/w', 'd', 'd', title);
}
function addRun(sessionId: string, device = 'd'): void {
  w.db.prepare('insert into runs (id, session_id, device_id, kind, tmux_name, started_at, heartbeat_at, launch_params, updated_at, origin_device) values (?,?,?,?,?,?,?,?,?,?)')
    .run(`run-${sessionId}`, sessionId, device, 'start', `hangar-${sessionId}`, 1, w.now, '{}', 1, device);
}
const waiting = (sessionId: string, over: Partial<LiveSessionDto> = {}): LiveSessionDto => ({ sessionId, status: 'waiting', name: null, nameSource: null, cwd: '/w', pid: 1, statusAt: 100, waitingFor: 'permission', ...over });
const CODEX_OPTIONS = [
  { key: 'once', label: '1 回だけ許可' },
  { key: 'session', label: 'この会話中のみ許可' },
  { key: 'deny', label: '許可せず続行' },
  { key: 'cancel', label: '許可せず中断' },
];
const codexAsk = (askId: string, tool: string, input: string): PeerChatAsk => ({ askId, kind: 'permission', tool, input, options: CODEX_OPTIONS, multi: false, allowText: false });
const permAsk = (askId: string, tool: string, input: string): PeerChatAsk => ({ askId, kind: 'permission', tool, input, options: OPTIONS, multi: false, allowText: false });

beforeEach(() => {
  w = { db: openDb(':memory:'), live: [], asks: new Map(), typed: [], result: { ok: true, label: 'Yes' }, policy: null, userTurn: true, limited: 0, now: 1_000_000, questions: new Map() };
  w.db.prepare("insert into devices (id, name, platform, last_seen_at, updated_at, origin_device) values ('d', 'MacBook', 'darwin', 1, 1, 'd'), ('other', 'Win', 'win32', 1, 1, 'other')").run();
  addSession('orch', 'claude-code', 'u-orch', '統括');
  addSession('s1', 'claude-code', 'u-s1', 'ログイン修正');
  addSession('s2', 'codex', 't-s2', 'Codex の会話');
  addSession('s3', 'opencode', 'o-s3', 'opencode の会話');
  addRun('s1');
  w.live = [
    waiting('u-orch', { permission: { tool: 'Read', input: '/etc/hosts', description: null } }),
    waiting('u-s1', { permission: { tool: 'Read', input: '/w/a.txt', description: 'read a' } }),
    waiting('t-s2', { agent: 'codex', permission: { tool: 'Bash', input: 'ls', description: null } }),
    waiting('o-s3', { agent: 'opencode', permission: { tool: 'bash', input: 'ls', description: null } }),
  ];
  w.asks.set('orch', permAsk('peer-orch', 'Read', '/etc/hosts'));
  w.asks.set('s1', permAsk('peer-s1', 'Read', '/w/a.txt'));
});

const askOf = (sessionId: string) => svc().list('orch').asks.find((a) => a.session_id === sessionId)!;

describe('list_pending_asks', () => {
  it('統括自身の会話は載らない', () => {
    const { asks } = svc().list('orch');
    expect(asks.map((a) => a.session_id).sort()).toEqual(['s1', 's2', 's3']);
  });
  it('Claude Code の確認は答えられる。Codex と opencode も、口に確認があれば答えられる', () => {
    w.asks.set('s2', codexAsk('peer-s2', 'Bash', 'ls'));
    w.asks.set('s3', codexAsk('peer-s3', 'bash', 'ls'));
    const { asks } = svc().list('orch');
    expect(asks.find((a) => a.session_id === 's1')).toMatchObject({ title: 'ログイン修正', kind: 'permission', tool: 'Read', input: '/w/a.txt', description: 'read a', answerable: true, since: 100, options: OPTIONS });
    expect(asks.find((a) => a.session_id === 's2')).toMatchObject({ answerable: true, tool: 'Bash', options: CODEX_OPTIONS.map(({ key, label }) => ({ key, label })) });
    expect(asks.find((a) => a.session_id === 's2')).not.toHaveProperty('unanswerable');
    expect(asks.find((a) => a.session_id === 's3')).toMatchObject({ answerable: true });
  });
  it('方針が空なら auto_tools は読み取りと検索の 4 つ', () => {
    expect(svc().list('orch').policy).toEqual({ text: null, auto_tools: ['Read', 'Glob', 'Grep', 'LS'] });
    w.policy = { text: '全部聞いて', autoTools: [], updatedAt: 1 };
    expect(svc().list('orch').policy).toEqual({ text: '全部聞いて', auto_tools: [] });
  });
  it('問いが複数ある質問は、今のタブの問いを input にし、step（1 始まり）を載せる。問いが 1 つの確認は step を載せない', () => {
    w.live = [waiting('u-s1', { waitingFor: 'question' })];
    const q = (askId: string, input: string, step?: PeerChatAsk['step']): PeerChatAsk => ({ askId, kind: 'question', tool: 'AskUserQuestion', input, options: [{ key: '1', label: 'A' }], multi: false, allowText: true, ...(step ? { step } : {}) });
    w.asks.set('s1', q('peer-tab2', 'どう進めますか', { index: 2, total: 2 }));
    expect(askOf('s1')).toMatchObject({ kind: 'question', input: 'どう進めますか', step: { index: 2, total: 2 }, answerable: true });
    const tab2 = askOf('s1').ask_id;
    w.asks.set('s1', q('peer-submit', 'Ready to submit your answers?', { index: 2, total: 2, submit: true }));
    expect(askOf('s1')).toMatchObject({ step: { index: 2, total: 2, submit: true } });
    expect(askOf('s1').ask_id).not.toBe(tab2);
    w.asks.set('s1', q('peer-one', 'どちらにしますか'));
    expect(askOf('s1')).not.toHaveProperty('step');
  });
  it('ask_id は会話ごとに違い、同じ確認なら何度引いても同じ', () => {
    w.asks.set('s1', permAsk('same', 'Read', '/w/a.txt'));
    w.asks.set('orch', permAsk('same', 'Read', '/w/a.txt'));
    const a = askOf('s1').ask_id;
    expect(askOf('s1').ask_id).toBe(a);
    expect(svc().list('other').asks.find((x) => x.session_id === 'orch')!.ask_id).not.toBe(a);
  });

  describe('画面の確認が読めない質問（answerable: false）', () => {
    beforeEach(() => {
      addSession('q1', 'claude-code', 'u-q1', '質問の会話');
      w.live.push(waiting('u-q1', { waitingFor: 'question', permission: { tool: 'AskUserQuestion', input: '', description: null } }));
      w.questions.set('q1', { text: 'このセッションをどうしますか', options: ['Done にする', 'Paused · 2026-11-18', 'まだ続ける'] });
    });
    it('hook と本文の問いから、本文と選択肢を出す', () => {
      expect(askOf('q1')).toMatchObject({
        kind: 'question', tool: 'AskUserQuestion', input: 'このセッションをどうしますか', answerable: false,
        options: [{ key: '1', label: 'Done にする' }, { key: '2', label: 'Paused · 2026-11-18' }, { key: '3', label: 'まだ続ける' }],
      });
    });
    it('hangar の run が無ければ、hangar の外の端末として、この PC の名前を添える', () => {
      expect(askOf('q1').unanswerable).toEqual({ reason: 'outside-hangar', device: 'MacBook' });
    });
    it('hangar の run があって画面の確認がまだ読めなければ、not-on-screen', () => {
      addRun('q1');
      expect(askOf('q1').unanswerable).toEqual({ reason: 'not-on-screen', device: 'MacBook' });
    });
    it('ほかの PC の run しかなければ、hangar の外の端末とみなす', () => {
      addRun('q1', 'other');
      expect(askOf('q1').unanswerable?.reason).toBe('outside-hangar');
    });
    it('問いが記録に無ければ、本文は許可の入力のまま、選択肢は空', () => {
      w.questions.delete('q1');
      expect(askOf('q1')).toMatchObject({ input: '', options: [] });
    });
    it('答えようとしても not-answerable', async () => {
      addRun('q1');
      const r = await svc().answer('orch', { askId: askOf('q1').ask_id, option: '1', by: 'user' });
      expect(r).toEqual({ ok: false, reason: 'not-answerable' });
      expect(w.typed).toEqual([]);
    });
  });
  it('Codex と opencode も、口に確認が無ければ、Claude Code と同じ理由（agent は使わない）で載せる', () => {
    addRun('s2');
    addRun('s3');
    expect(askOf('s2')).toMatchObject({ answerable: false, unanswerable: { reason: 'not-on-screen', device: 'MacBook' } });
    expect(askOf('s3').unanswerable?.reason).toBe('not-on-screen');
  });
  it('画面の確認が読めても答えられない形なら、理由を screen にする', () => {
    w.asks.set('s1', { ...permAsk('peer-s1', 'Read', '/w/a.txt'), answerable: false });
    expect(askOf('s1')).toMatchObject({ answerable: false, unanswerable: { reason: 'screen', device: 'MacBook' } });
  });
  it('答えられる確認には unanswerable を付けない', () => {
    expect(askOf('s1')).not.toHaveProperty('unanswerable');
  });
});

describe('answer_ask(by: policy)', () => {
  const policy = (option = '1', over: Record<string, unknown> = {}) => ({ askId: askOf('s1').ask_id, option, by: 'policy' as const, reason: '読むだけ', ...over });

  it('方針のツールの「今回だけ許す」の行は通り、打つ前に記録が 1 行増える', async () => {
    const s = svc();
    expect(await s.answer('orch', policy())).toEqual({ ok: true, label: 'Yes' });
    expect(w.typed).toEqual([{ sessionId: 's1', askId: 'peer-s1', keys: ['1'] }]);
    expect(listAutoApprovals(w.db, {})).toMatchObject([{ sessionId: 's1', title: 'ログイン修正', tool: 'Read', input: '/w/a.txt', label: 'Yes', reason: '読むだけ', policyText: null, at: w.now }]);
  });
  it('autoTools に無いツールは not-allowed で、キーを打たず、記録も無い', async () => {
    w.asks.set('s1', permAsk('peer-s1', 'Bash', 'rm -rf /'));
    expect(await svc().answer('orch', policy())).toEqual({ ok: false, reason: 'not-allowed' });
    expect(w.typed).toEqual([]);
    expect(listAutoApprovals(w.db, {})).toEqual([]);
  });
  it('方針で何も許していなければ、読み取りも not-allowed', async () => {
    w.policy = { text: '全部聞いて', autoTools: [], updatedAt: 1 };
    expect(await svc().answer('orch', policy())).toEqual({ ok: false, reason: 'not-allowed' });
    expect(w.typed).toEqual([]);
  });
  it('質問は not-allowed（質問は必ず利用者が答える）', async () => {
    w.asks.set('s1', { askId: 'q1', kind: 'question', tool: 'AskUserQuestion', input: 'どちら?', options: [{ key: '1', label: 'Yes' }], multi: false, allowText: true });
    w.policy = { text: 'x', autoTools: ['Read', 'AskUserQuestion'], updatedAt: 1 };
    w.live[1] = { ...w.live[1]!, waitingFor: 'question' };
    expect(await svc().answer('orch', policy())).toEqual({ ok: false, reason: 'not-allowed' });
    expect(w.typed).toEqual([]);
  });
  it('「今後は聞かない」の行と断る行は not-allowed', async () => {
    for (const k of ['2', '3']) expect(await svc().answer('orch', policy(k))).toEqual({ ok: false, reason: 'not-allowed' });
    expect(w.typed).toEqual([]);
    expect(listAutoApprovals(w.db, {})).toEqual([]);
  });
  it('統括自身の確認には答えない', async () => {
    const own = svc().list('someone-else').asks.find((a) => a.session_id === 'orch')!.ask_id;
    expect(await svc().answer('orch', { ...policy(), askId: own })).toEqual({ ok: false, reason: 'not-allowed' });
    expect(await svc().answer('orch', { ...policy(), askId: own, by: 'user' })).toEqual({ ok: false, reason: 'not-allowed' });
    expect(w.typed).toEqual([]);
  });
  it('口に確認が無い Codex の会話は not-answerable', async () => {
    expect(await svc().answer('orch', { ...policy(), askId: askOf('s2').ask_id })).toEqual({ ok: false, reason: 'not-answerable' });
    expect(w.typed).toEqual([]);
  });
  it('Codex の確認：方針は once だけ押せる。session・deny・cancel は not-allowed', async () => {
    w.policy = { text: '', autoTools: ['Bash'], updatedAt: 1 };
    w.asks.set('s2', codexAsk('peer-s2', 'Bash', 'ls'));
    for (const key of ['session', 'deny', 'cancel']) {
      expect(await svc().answer('orch', { ...policy(), askId: askOf('s2').ask_id, option: key })).toEqual({ ok: false, reason: 'not-allowed' });
    }
    expect(w.typed).toEqual([]);
    w.result = { ok: true, label: '1 回だけ許可' };
    expect(await svc().answer('orch', { ...policy(), askId: askOf('s2').ask_id, option: 'once' })).toEqual({ ok: true, label: '1 回だけ許可' });
    expect(w.typed).toEqual([{ sessionId: 's2', askId: 'peer-s2', keys: ['once'] }]);
  });
  it('opencode の確認：by: user は session も押せる', async () => {
    w.asks.set('s3', codexAsk('peer-s3', 'bash', 'ls'));
    w.result = { ok: true, label: 'この会話中のみ許可' };
    expect(await svc().answer('orch', { askId: askOf('s3').ask_id, option: 'session', by: 'user' })).toMatchObject({ ok: true });
    expect(w.typed).toEqual([{ sessionId: 's3', askId: 'peer-s3', keys: ['session'] }]);
  });
  it('画面の確認が違えば ask-mismatch で、記録を消す', async () => {
    w.result = { ok: false, reason: 'ask-mismatch' };
    expect(await svc().answer('orch', policy())).toEqual({ ok: false, reason: 'ask-mismatch' });
    expect(listAutoApprovals(w.db, {})).toEqual([]);
  });
  it('知らない ask_id は ask-mismatch で、何も打たない', async () => {
    expect(await svc().answer('orch', { ...policy(), askId: 'nope' })).toEqual({ ok: false, reason: 'ask-mismatch' });
    expect(w.typed).toEqual([]);
  });
  it('同じ ask_id の 2 度目は already-answered で、キーも記録も増えない', async () => {
    const s = svc();
    const args = policy();
    expect((await s.answer('orch', args)).ok).toBe(true);
    expect(await s.answer('orch', args)).toEqual({ ok: false, reason: 'already-answered' });
    expect(w.typed).toHaveLength(1);
    expect(listAutoApprovals(w.db, {})).toHaveLength(1);
  });
  it('ほかの PC が先に答えていれば already-answered を返し、記録を消す', async () => {
    w.result = { ok: false, reason: 'already-answered' };
    expect(await svc().answer('orch', policy())).toEqual({ ok: false, reason: 'already-answered' });
    expect(listAutoApprovals(w.db, {})).toEqual([]);
  });
  it(`1 分に ${ORCHESTRATOR_POLICY_RATE} 回を超えたら断り、利用者へ知らせる`, async () => {
    const s = svc();
    for (let i = 0; i < ORCHESTRATOR_POLICY_RATE; i++) {
      w.asks.set('s1', permAsk(`peer-${i}`, 'Read', `/w/${i}`));
      expect((await s.answer('orch', policy())).ok).toBe(true);
    }
    w.asks.set('s1', permAsk('peer-over', 'Read', '/w/over'));
    expect(await s.answer('orch', policy())).toEqual({ ok: false, reason: 'rate-limited' });
    expect(w.limited).toBe(1);
    expect(w.typed).toHaveLength(ORCHESTRATOR_POLICY_RATE);
    // 1 分たてば、また通る。
    w.now += 60_000;
    expect((await s.answer('orch', policy())).ok).toBe(true);
  });
  it('記録が書けなければ打たない', async () => {
    w.db.exec('drop table auto_approvals');
    await expect(svc().answer('orch', policy())).rejects.toThrow();
    expect(w.typed).toEqual([]);
  });
});

describe('answer_ask(by: user)', () => {
  it('利用者の入力で始まったターンなら、方針に無いツールや断る行も押せ、記録は書かない', async () => {
    w.asks.set('s1', permAsk('peer-s1', 'Bash', 'rm -rf build'));
    w.result = { ok: true, label: 'No' };
    expect(await svc().answer('orch', { askId: askOf('s1').ask_id, option: '3', by: 'user' })).toEqual({ ok: true, label: 'No' });
    expect(w.typed).toEqual([{ sessionId: 's1', askId: 'peer-s1', keys: ['3'] }]);
    expect(listAutoApprovals(w.db, {})).toEqual([]);
  });
  it('出来事で始まったターンでは not-allowed', async () => {
    w.userTurn = false;
    expect(await svc().answer('orch', { askId: askOf('s1').ask_id, option: '1', by: 'user' })).toEqual({ ok: false, reason: 'not-allowed' });
    expect(w.typed).toEqual([]);
  });
});

describe('記録の一覧', () => {
  it('新しい順で、limit と since で絞れ、90 日より古い行は書くときに捨てる', async () => {
    const s = svc();
    for (let i = 0; i < 3; i++) {
      w.asks.set('s1', permAsk(`p${i}`, 'Read', `/w/${i}`));
      await s.answer('orch', { askId: askOf('s1').ask_id, option: '1', by: 'policy', reason: `r${i}` });
      w.now += 1000;
    }
    expect(listAutoApprovals(w.db, {}).map((a) => a.reason)).toEqual(['r2', 'r1', 'r0']);
    expect(listAutoApprovals(w.db, { limit: 1 }).map((a) => a.reason)).toEqual(['r2']);
    expect(listAutoApprovals(w.db, { since: 1_001_000 }).map((a) => a.reason)).toEqual(['r2', 'r1']);
    w.now += 91 * 86_400_000;
    w.asks.set('s1', permAsk('late', 'Read', '/w/late'));
    await s.answer('orch', { askId: askOf('s1').ask_id, option: '1', by: 'policy', reason: 'late' });
    expect(listAutoApprovals(w.db, {}).map((a) => a.reason)).toEqual(['late']);
  });
});
