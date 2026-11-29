import type { PeerChatAsk, PeerChatItem, PeerChatOpIn, PeerChatOpResult, PeerChatViewDto } from '@agent-hangar/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../db/open.ts';
import { createPeerAsks, PEER_ASK_SCAN_MAX, type PeerAskCandidate } from './peerAsks.ts';

/**
 * 統括が別の PC の会話の確認を引いて答える芯（list_pending_asks と answer_ask の別の PC の分）。
 * 運ぶ道（peer chat の見る側）は偽の口に置き換え、何を頼んだかだけを見る。
 */

const OPTIONS = [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }];
const permAsk = (askId: string, over: Partial<PeerChatAsk> = {}): PeerChatAsk => ({ askId, kind: 'permission', tool: 'Bash', input: 'ls', options: OPTIONS, multi: false, allowText: false, ...over });
const item = (ask: PeerChatAsk): PeerChatItem => ({ uuid: `u@ask:${ask.askId}`, kind: 'ask', ask } as unknown as PeerChatItem);

type World = {
  db: Db;
  candidates: PeerAskCandidate[];
  views: Map<string, PeerChatViewDto>;
  opened: string[];
  unwatched: string[];
  ops: { sessionId: string; op: PeerChatOpIn }[];
  opResult: PeerChatOpResult;
};
let w: World;

const view = (items: PeerChatItem[]): PeerChatViewDto => ({
  ok: true, device: { deviceId: 'win', deviceName: 'Win' }, startedAfter: null,
  update: { sessionId: 'x', link: 'online', replace: false, status: null, items, queued: [], cursor: null },
});

const svc = () => createPeerAsks({
  db: w.db,
  candidates: () => w.candidates,
  viewer: {
    open: async (sessionId) => { w.opened.push(sessionId); return w.views.get(sessionId) ?? { ok: false, reason: 'unreachable' }; },
    unwatch: (sessionId) => { w.unwatched.push(sessionId); },
    op: async (sessionId, op) => { w.ops.push({ sessionId, op }); return w.opResult; },
  },
});

beforeEach(() => {
  w = { db: openDb(':memory:'), candidates: [], views: new Map(), opened: [], unwatched: [], ops: [], opResult: { ok: true } };
  w.db.prepare("insert into sessions (id, provider, provider_session_id, cwd, home_device, updated_at, origin_device, custom_title) values ('r1', 'claude-code', 'u-r1', '/w', 'win', 1, 'win', 'Windows の会話'), ('r2', 'claude-code', 'u-r2', '/w', 'win', 1, 'win', '止まった会話')").run();
  w.candidates = [{ sessionId: 'r1', deviceName: 'Win', since: 500, permission: true }];
  w.views.set('r1', view([item(permAsk('a1')), item(permAsk('old', { answered: { by: { deviceId: 'win', deviceName: 'Win' }, label: 'Yes', at: 1 } }))]));
});

describe('list', () => {
  it('別の PC の会話の答えていない確認を、PC の名前つきで載せ、見終えたら監視を外す', async () => {
    const asks = await svc().list();
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({ session_id: 'r1', title: 'Windows の会話', kind: 'permission', tool: 'Bash', input: 'ls', options: OPTIONS, answerable: true, device: 'Win', since: 500 });
    expect(w.unwatched).toEqual(['r1']);
  });

  it('つながらない PC の許可待ちは、答えられない理由（peer-unreachable）つきで載せる', async () => {
    w.views.delete('r1');
    const asks = await svc().list();
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({ session_id: 'r1', answerable: false, unanswerable: { reason: 'peer-unreachable', device: 'Win' }, options: [] });
  });

  it('許可待ちでない入力待ちは、つながらなければ載せない', async () => {
    w.candidates = [{ sessionId: 'r1', deviceName: 'Win', since: 500, permission: false }];
    w.views.delete('r1');
    expect(await svc().list()).toEqual([]);
  });

  it('見る数は PEER_ASK_SCAN_MAX までに絞る', async () => {
    w.candidates = Array.from({ length: PEER_ASK_SCAN_MAX + 3 }, (_, i) => ({ sessionId: `x${i}`, deviceName: 'Win', since: i, permission: false }));
    await svc().list();
    expect(w.opened).toHaveLength(PEER_ASK_SCAN_MAX);
  });
});

describe('answer', () => {
  it('by: user は、元の PC へ answer の op で運ぶ', async () => {
    const s = svc();
    const [a] = await s.list();
    expect(s.owns(a!.ask_id)).toBe(true);
    const r = await s.answer({ askId: a!.ask_id, option: '1', by: 'user' }, true);
    expect(r).toEqual({ ok: true, label: 'Yes' });
    expect(w.ops).toEqual([{ sessionId: 'r1', op: { t: 'answer', askId: 'a1', keys: ['1'] } }]);
    // 同じ確認には 2 度運ばない。
    expect(await s.answer({ askId: a!.ask_id, option: '1', by: 'user' }, true)).toEqual({ ok: false, reason: 'already-answered' });
    expect(w.ops).toHaveLength(1);
  });

  it('by: policy は別の PC の会話には効かせない', async () => {
    const s = svc();
    const [a] = await s.list();
    expect(await s.answer({ askId: a!.ask_id, option: '1', by: 'policy', reason: '読むだけ' }, true)).toEqual({ ok: false, reason: 'not-allowed' });
    expect(w.ops).toEqual([]);
  });

  it('利用者の入力で始まったターンでなければ断る', async () => {
    const s = svc();
    const [a] = await s.list();
    expect(await s.answer({ askId: a!.ask_id, option: '1', by: 'user' }, false)).toEqual({ ok: false, reason: 'not-allowed' });
  });

  it('知らない選択肢は ask-mismatch', async () => {
    const s = svc();
    const [a] = await s.list();
    expect(await s.answer({ askId: a!.ask_id, option: '9', by: 'user' }, true)).toEqual({ ok: false, reason: 'ask-mismatch' });
  });

  it('元の PC の断りを読み替える', async () => {
    const s = svc();
    const [a] = await s.list();
    w.opResult = { ok: false, reason: 'refused-by-setting' };
    expect(await s.answer({ askId: a!.ask_id, option: '1', by: 'user' }, true)).toEqual({ ok: false, reason: 'refused-by-setting', device: 'Win' });
    w.opResult = { ok: false, reason: 'offline' };
    expect(await s.answer({ askId: a!.ask_id, option: '1', by: 'user' }, true)).toEqual({ ok: false, reason: 'peer-unreachable', device: 'Win' });
    w.opResult = { ok: false, reason: 'expired' };
    expect(await s.answer({ askId: a!.ask_id, option: '1', by: 'user' }, true)).toEqual({ ok: false, reason: 'peer-unreachable', device: 'Win', sent: true });
  });

  it('答えられない確認には運ばない', async () => {
    w.views.set('r1', view([item(permAsk('a1', { answerable: false }))]));
    const s = svc();
    const [a] = await s.list();
    expect(a).toMatchObject({ answerable: false, unanswerable: { reason: 'screen', device: 'Win' } });
    expect(await s.answer({ askId: a!.ask_id, option: '1', by: 'user' }, true)).toEqual({ ok: false, reason: 'not-answerable' });
  });
});
