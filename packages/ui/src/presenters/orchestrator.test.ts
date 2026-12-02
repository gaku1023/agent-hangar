import { describe, expect, it } from 'vitest';
import { translator, type LiveSessionDto, type TranscriptEvent } from '@agent-hangar/shared';
import { initialStore, type Store } from '../store/store.ts';
import { linkSessionIds, orchestratorRows, presentOrchestrator, speechText } from './orchestrator.ts';

const ja = translator('ja');
let seq = 0;
const user = (text: string): TranscriptEvent => ({ kind: 'user', seq: ++seq, text });
const ai = (text: string): TranscriptEvent => ({ kind: 'assistant', seq: ++seq, text });
const notify = (text: string): TranscriptEvent => ({ kind: 'tool_call', seq: ++seq, toolId: `t${seq}`, name: 'mcp__hangar__notify_user', input: { text }, summary: '' });
const result = (toolId: string, isError = false): TranscriptEvent => ({ kind: 'tool_result', seq: ++seq, toolId, text: '', isError });
const notifyOk = (text: string): TranscriptEvent[] => { const c = notify(text); return [c, result((c as { toolId: string }).toolId)]; };
const other = (): TranscriptEvent => ({ kind: 'tool_call', seq: ++seq, toolId: `t${seq}`, name: 'mcp__hangar__list_sessions', input: {}, summary: '' });

describe('orchestratorRows', () => {
  it('[hangar] で始まる入力は発言として描かず、その返答も描かない', () => {
    const r = orchestratorRows([user('[hangar] 許可待ちが 1 件'), ai('了解、片付けました'), user('進み具合は'), ai('順調です')]);
    expect(r.rows.map((x) => (x.kind === 'user' || x.kind === 'assistant' ? x.text : x.kind))).toEqual(['進み具合は', '順調です']);
  });
  it('[voice] の印は描かない', () => {
    const r = orchestratorRows([user('[voice] 進み具合を教えて'), ai('順調です')]);
    expect(r.rows[0]).toMatchObject({ kind: 'user', text: '進み具合を教えて' });
  });
  it('[voice:window] の印も描かず、声のターンとして返答を読む', () => {
    const r = orchestratorRows([user('[voice:window] 状況は'), ai('順調です')]);
    expect(r.rows[0]).toMatchObject({ kind: 'user', text: '状況は' });
    expect(r.speak.voiceOn).toBe(true);
    expect(r.speak.reply).toMatchObject({ text: '順調です' });
  });
  it('出来事で始まったターンでも、notify_user の文は統括の発言として描く。ほかのツールは描かない', () => {
    const r = orchestratorRows([user('[hangar] 許可待ちが 1 件'), other(), ...notifyOk('判断をお願いします'), ai('伝えました')]);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ kind: 'assistant', text: '判断をお願いします' });
  });
  it('失敗した notify_user の呼び出しは描かず、読み上げにも入れない（再試行で同じ文が重ならない）', () => {
    const bad = notify('判断をお願いします');
    const good = notify('判断をお願いします');
    const r = orchestratorRows([user('[hangar] 許可待ち'), bad, result((bad as { toolId: string }).toolId, true), good, result((good as { toolId: string }).toolId)]);
    expect(r.rows).toHaveLength(1);
    expect(r.speak.notices).toHaveLength(1);
  });
  it('結果がまだ来ない notify_user は、来るまで描かない', () => {
    const r = orchestratorRows([user('[hangar] 許可待ち'), notify('判断をお願いします')]);
    expect(r.rows).toHaveLength(0);
  });
  it('読むのは、音声で始まったターンの最後の返答と、出来事で始まったターンの notify_user の文だけ', () => {
    const voice = orchestratorRows([user('[voice] 状況は'), ai('途中です'), ai('順調です')]);
    expect(voice.speak.reply).toMatchObject({ text: '順調です' });
    expect(voice.speak.notices).toEqual([]);
    const typed = orchestratorRows([user('状況は'), ai('順調です')]);
    expect(typed.speak.reply).toBeNull();
    const event = orchestratorRows([user('[hangar] 許可待ち'), ai('片付けました'), ...notifyOk('判断をお願いします')]);
    expect(event.speak.reply).toBeNull();
    expect(event.speak.notices.map((n) => n.text)).toEqual(['判断をお願いします']);
  });
  it('最後のターンが音声でなければ、前の音声のターンの返答は読まない', () => {
    const r = orchestratorRows([user('[voice] 状況は'), ai('順調です'), user('文字で聞く'), ai('はい')]);
    expect(r.speak.reply).toBeNull();
    expect(r.speak.voiceOn).toBe(false);
  });
  it('音声で始まったターンがあれば voiceOn', () => {
    expect(orchestratorRows([user('[voice] a'), ai('b')]).speak.voiceOn).toBe(true);
  });
});

const live = (status: LiveSessionDto['status']): LiveSessionDto => ({ sessionId: 'o1', status, name: null, nameSource: null, cwd: '/h', pid: 1, role: 'orchestrator' });
function store(over: { enabled?: boolean; sessionId?: string | null; live?: LiveSessionDto[]; policy?: string | null; events?: TranscriptEvent[]; approvals?: Store['orchestrator']['approvals']; keeper?: Store['orchestrator']['keeper'] } = {}): Store {
  const s = initialStore();
  s.settings = { orchestrator: { enabled: over.enabled ?? true, sessionId: over.sessionId === undefined ? 'o1' : over.sessionId, model: 'sonnet', effort: 'medium' }, permissionPolicy: over.policy ? { text: over.policy, autoTools: ['Read'], updatedAt: 1 } : null } as Store['settings'];
  s.live = over.live ?? [live('idle')];
  s.orchestrator = { events: over.events ?? [], approvals: over.approvals ?? [], loaded: true, sending: false, keeper: over.keeper ?? null };
  return s;
}

describe('presentOrchestrator', () => {
  it('無効か、会話がまだ無ければパネルを出さない', () => {
    expect(presentOrchestrator(store({ enabled: false }), ja)).toBeNull();
    expect(presentOrchestrator(store({ sessionId: null }), ja)).toBeNull();
  });
  it('止まっている（動いている会話が無い）ときは入力欄が送れない', () => {
    const p = presentOrchestrator(store({ live: [] }), ja)!;
    expect(p.tone).toBe('ended');
    expect(p.canSend).toBe(false);
    expect(presentOrchestrator(store({ live: [live('idle')] }), ja)!.canSend).toBe(true);
    expect(presentOrchestrator(store({ live: [live('busy')] }), ja)!.tone).toBe('busy');
  });
  it('方針の 1 行は利用者の言葉のまま。無ければ null', () => {
    expect(presentOrchestrator(store({ policy: '読むだけなら通す' }), ja)!.policy).toBe('読むだけなら通す');
    expect(presentOrchestrator(store(), ja)!.policy).toBeNull();
  });
  it('記録の行は 会話の題名 / ツール / 中身の先頭 で、押す先の会話を持つ', () => {
    const p = presentOrchestrator(store({ approvals: [{ id: 'a1', at: 5, sessionId: 's9', title: '調べもの', tool: 'Read', input: '/a/b/c.ts\nつづき', label: 'Yes', reason: '読むだけ', policyText: null }] }), ja)!;
    expect(p.approvals).toEqual([{ id: 'a1', sessionId: 's9', title: '調べもの', tool: 'Read', head: '/a/b/c.ts' }]);
  });
  it('ディレクトリの信頼の行は、ツールの名前（FolderTrust）を「ディレクトリの信頼」に言い換える', () => {
    const p = presentOrchestrator(store({ approvals: [{ id: 'a2', at: 5, sessionId: 's9', title: '調べもの', tool: 'FolderTrust', input: '/w/app', label: 'Yes, I trust this folder', reason: '', policyText: null }] }), ja)!;
    expect(p.approvals[0]).toMatchObject({ tool: 'ディレクトリの信頼', head: '/w/app' });
  });
});

describe('presentOrchestrator の監視の状態（パネルのメニュー）', () => {
  it('動いているときは止まった印が無く、文脈の量を棒の割合とラベルにする', () => {
    const p = presentOrchestrator(store({ keeper: { status: 'running', contextTokens: 77_264 } }), ja)!;
    expect(p.keeper).toEqual({ stopped: null, asleep: false, switching: false });
    expect(p.context).toEqual({ ratio: 77_264 / 200_000, over: false, label: 'コンテキスト: 77.3k トークン' });
    expect(p.statusLabel).toBe('アイドル');
  });
  it('15 万を超えると over', () => {
    expect(presentOrchestrator(store({ keeper: { status: 'running', contextTokens: 150_001 } }), ja)!.context?.over).toBe(true);
    expect(presentOrchestrator(store({ keeper: { status: 'running', contextTokens: 150_000 } }), ja)!.context?.over).toBe(false);
    expect(presentOrchestrator(store({ keeper: { status: 'running', contextTokens: 400_000 } }), ja)!.context?.ratio).toBe(1);
  });
  it('文脈の量が分からなければ棒を出さない', () => {
    expect(presentOrchestrator(store({ keeper: { status: 'running' } }), ja)!.context).toBeNull();
    expect(presentOrchestrator(store(), ja)!.context).toBeNull();
  });
  it('眠っている（常駐しない統括が手すきで止まった）ときは停止中の丸のまま、送れる（送れば起こす）', () => {
    const p = presentOrchestrator(store({ live: [], keeper: { status: 'asleep' } }), ja)!;
    expect(p.keeper.asleep).toBe(true);
    expect(p.keeper.stopped).toBeNull();
    expect(p.statusLabel).toBe('休止中');
    expect(p.tone).toBe('ended');
    expect(p.canSend).toBe(true);
    expect(p.waking).toBe(false);
  });
  it('眠っている統括へ送ったら、起動を待つ間は起動中で、送った文の吹き出しを先に出す', () => {
    const st = store({ live: [], keeper: { status: 'asleep' } });
    st.orchestrator = { ...st.orchestrator, waking: true, pending: ['もう一回いって'] };
    const p = presentOrchestrator(st, ja)!;
    expect(p.waking).toBe(true);
    expect(p.statusLabel).toBe('起動中');
    expect(p.rows.at(-1)).toMatchObject({ kind: 'user', text: 'もう一回いって' });
  });
  it('起動の失敗で止まったときは送れない', () => {
    expect(presentOrchestrator(store({ keeper: { status: 'stopped', reason: 'failures' } }), ja)!.canSend).toBe(false);
  });
  it('失敗で止まったときは理由つきの状態の行', () => {
    const p = presentOrchestrator(store({ keeper: { status: 'stopped', reason: 'failures' } }), ja)!;
    expect(p.keeper.stopped).toBe('failures');
    expect(p.statusLabel).toBe('エラーで停止中（10 分に 3 回失敗）');
  });
  it('切り替え中は切り替え中の行で、送れない', () => {
    const p = presentOrchestrator(store({ keeper: { status: 'running', switching: true } }), ja)!;
    expect(p.keeper.switching).toBe(true);
    expect(p.statusLabel).toBe('切り替え中');
    expect(p.canSend).toBe(false);
  });
});

describe('会話の ID のリンクと読み上げの文', () => {
  const sessions = { '01a1ff46-0000-7000-8000-000000000001': { name: '検索の並べ替え' }, '01a2b9c3-0000-7000-8000-000000000002': { name: null }, '01a2b9c3-ffff-7000-8000-000000000003': { name: '別' } };
  it('頭の 8 桁が 1 つに決まる会話の ID を hangar のリンクにし、直後の括弧書きは外す', () => {
    expect(linkSessionIds('01a1ff46（検索の並べ替え）は終わりました。', sessions)).toBe('[検索の並べ替え](hangar://session/01a1ff46-0000-7000-8000-000000000001)は終わりました。');
  });
  it('頭の 8 桁が 2 つに当たるとき、知らない ID、コードとリンクの中は替えない', () => {
    const text = '01a2b9c3 と deadbeef と `01a1ff46` と [x](http://127.0.0.1:4177/#/session/01a1ff46-0000-7000-8000-000000000001)';
    expect(linkSessionIds(text, sessions)).toBe(text);
  });
  it('完全な ID は、その会話のリンクにする。題名が無ければ括弧書きを字にする', () => {
    expect(linkSessionIds('01a2b9c3-0000-7000-8000-000000000002 (翻訳) が質問中', sessions)).toBe('[翻訳](hangar://session/01a2b9c3-0000-7000-8000-000000000002) が質問中');
  });
  it('読み上げはリンクの字だけを読み、URL と会話の ID とコードの印を読まない', () => {
    expect(speechText('[検索の並べ替え](hangar://session/01a1ff46-0000-7000-8000-000000000001)は終わりました。詳しくは http://127.0.0.1:4177/#/x を。01a2b9c3（）')).toBe('検索の並べ替えは終わりました。詳しくは を。');
    expect(speechText('`npm test` が通った')).toBe('npm test が通った');
  });
  it('返答の文の会話の ID をリンクにして並べ、読み上げの文は題名だけにする。打ったターンの返事は typedReply', () => {
    const { rows, speak } = orchestratorRows([user('進み具合は？'), ai('01a1ff46 は終わりました')], (x) => linkSessionIds(x, sessions));
    expect(rows.at(-1)).toMatchObject({ kind: 'assistant', text: '[検索の並べ替え](hangar://session/01a1ff46-0000-7000-8000-000000000001) は終わりました' });
    expect(speak.reply).toBeNull();
    expect(speak.typedReply?.text).toBe('検索の並べ替え は終わりました');
  });
  it('声のターンの返事は、後に出来事のターンが来ない限り読む（出来事は統括へ送らない）', () => {
    const { speak } = orchestratorRows([user('[voice] なんだって？'), ai('もう一度言います')]);
    expect(speak.reply?.text).toBe('もう一度言います');
  });
});
