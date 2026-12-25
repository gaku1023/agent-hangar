import { describe, expect, it } from 'vitest';
import type { LiveSessionDto } from '@agent-hangar/shared';
import { HookDecisions, type HookDecisionInput } from './hookDecisions.ts';

const live = (over: Partial<LiveSessionDto>): LiveSessionDto => ({ sessionId: 'u1', status: 'waiting', name: null, nameSource: null, cwd: '/w', pid: 1, ...over });
const bash = { providerSessionId: 'u1', tool: 'Bash', input: 'npm test', toolInput: { command: 'npm test' }, suggestions: [] as unknown[] };
const askUq = { providerSessionId: 'u1', tool: 'AskUserQuestion', input: '', toolInput: { questions: [{ question: 'Which color?', multiSelect: false, options: [{ label: 'Red' }] }] }, suggestions: [] as unknown[] };
const permAsk = { kind: 'permission' as const, tool: 'Bash', input: 'npm test' };
const qAsk = { kind: 'question' as const, tool: 'AskUserQuestion', input: 'Which color?' };
const out = (decision: unknown) => ({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } });

describe('HookDecisions', () => {
  it('許可の Yes は allow、No は interrupt つきの deny で、待っているスクリプトに返す', async () => {
    const d = new HookDecisions();
    const id = d.open('s1', bash);
    const w = d.wait('s1', id, 1000);
    expect(d.decide('s1', permAsk, { kind: 'permission', behavior: 'allow' })).toEqual({ id });
    expect(await w).toEqual({ t: 'answer', output: out({ behavior: 'allow' }) });
    const id2 = d.open('s1', bash);
    d.decide('s1', permAsk, { kind: 'permission', behavior: 'deny' });
    const r = await d.wait('s1', id2, 1000);
    expect(r).toMatchObject({ t: 'answer', output: out({ behavior: 'deny', interrupt: true }) });
  });

  it('スクリプトが待っていない間に決めても、次の待ちが受け取る。受け取ったら delivered', async () => {
    const d = new HookDecisions();
    const id = d.open('s1', bash);
    d.decide('s1', permAsk, { kind: 'permission', behavior: 'allow' });
    expect(d.isDelivered(id)).toBe(false);
    expect((await d.wait('s1', id, 1000)).t).toBe('answer');
    expect(d.isDelivered(id)).toBe(true);
    expect(await d.wait('s1', id, 10)).toEqual({ t: 'gone' });
  });

  it('決まらないまま待ちが切れたら pending を返す（スクリプトは繰り返す）', async () => {
    const d = new HookDecisions();
    const id = d.open('s1', bash);
    expect(await d.wait('s1', id, 20)).toEqual({ t: 'pending' });
  });

  it('知らない id と別のセッションの id は gone', async () => {
    const d = new HookDecisions();
    const id = d.open('s1', bash);
    expect(await d.wait('s1', 'nope', 10)).toEqual({ t: 'gone' });
    expect(await d.wait('s2', id, 10)).toEqual({ t: 'gone' });
  });

  it('質問は、問いの文をキーにした answers を updatedInput に入れる（1 問だけ）', async () => {
    const d = new HookDecisions();
    const id = d.open('s1', askUq);
    expect(d.decide('s1', qAsk, { kind: 'question', value: 'Red' })).toEqual({ id });
    expect(await d.wait('s1', id, 100)).toEqual({ t: 'answer', output: out({ behavior: 'allow', updatedInput: { questions: askUq.toolInput.questions, answers: { 'Which color?': 'Red' } } }) });
  });

  it('問いが 2 つ以上の質問、別の問い、別のツール、種類違いには決めない', () => {
    const d = new HookDecisions();
    d.open('s1', { ...askUq, toolInput: { questions: [{ question: 'a' }, { question: 'b' }] } });
    expect(d.decide('s1', qAsk, { kind: 'question', value: 'x' })).toBeNull();
    d.open('s1', askUq);
    expect(d.decide('s1', { ...qAsk, input: 'Other?' }, { kind: 'question', value: 'x' })).toBeNull();
    expect(d.decide('s1', { kind: 'permission', tool: 'Bash', input: 'rm -rf /' }, { kind: 'permission', behavior: 'allow' })).toBeNull();
    expect(d.decide('s1', permAsk, { kind: 'question', value: 'x' })).toBeNull();
    d.open('s1', bash);
    expect(d.decide('s1', { ...permAsk, tool: 'Edit' }, { kind: 'permission', behavior: 'allow' })).toBeNull();
    expect(d.decide('s2', permAsk, { kind: 'permission', behavior: 'allow' })).toBeNull();
  });

  it('MCP のツールは、画面と照合した確認（screenChecked）ならツールの名前だけで当てる。照合していなければ引数の一致を求める', () => {
    const mcp = { providerSessionId: 'u1', tool: 'mcp__hangar__set_turn_intent', input: '', toolInput: { text: 'hi' }, suggestions: [] as unknown[] };
    const d = new HookDecisions();
    d.open('s1', mcp);
    const screenAsk = { kind: 'permission' as const, tool: 'mcp__hangar__set_turn_intent', input: 'text: "hi"' };
    expect(d.decide('s1', screenAsk, { kind: 'permission', behavior: 'allow' })).toBeNull();
    expect(d.decide('s1', { ...screenAsk, tool: 'mcp__hangar__notify_user', screenChecked: true }, { kind: 'permission', behavior: 'allow' })).toBeNull();
    expect(d.decide('s1', { ...screenAsk, screenChecked: true }, { kind: 'permission', behavior: 'allow' })).not.toBeNull();
  });

  it('MCP でないツールは、screenChecked でも引数の一致を求める', () => {
    const d = new HookDecisions();
    d.open('s1', bash);
    expect(d.decide('s1', { ...permAsk, input: 'npm run x', screenChecked: true }, { kind: 'permission', behavior: 'allow' })).toBeNull();
  });

  it('決めた待ちに 2 度は決めない。取り下げれば、スクリプトには渡らず pending に戻る', async () => {
    const d = new HookDecisions();
    const id = d.open('s1', bash);
    d.decide('s1', permAsk, { kind: 'permission', behavior: 'allow' });
    expect(d.decide('s1', permAsk, { kind: 'permission', behavior: 'deny' })).toBeNull();
    d.withdraw(id);
    expect(await d.wait('s1', id, 20)).toEqual({ t: 'pending' });
    expect(d.decide('s1', permAsk, { kind: 'permission', behavior: 'deny' })).toEqual({ id });
  });

  it('画面で先に答えられたら（PostToolUse、closeTool）待っているスクリプトを gone で抜けさせる', async () => {
    const d = new HookDecisions();
    const id = d.open('s1', askUq);
    const w = d.wait('s1', id, 5000);
    d.closeTool('s1', 'AskUserQuestion');
    expect(await w).toEqual({ t: 'gone' });
    expect(d.decide('s1', qAsk, { kind: 'question', value: 'Red' })).toBeNull();
  });

  it('登録が待ちを抜けたら閉じる。待ちを見る前の届き順では閉じない', async () => {
    const d = new HookDecisions();
    const id = d.open('s1', bash);
    const w = d.wait('s1', id, 5000);
    d.apply([live({ status: 'busy' })], 1000);
    expect(d.decide('s1', permAsk, { kind: 'permission', behavior: 'allow' })).toEqual({ id });
    expect(await w).toMatchObject({ t: 'answer' });
    const id2 = d.open('s1', bash);
    d.apply([live({ status: 'waiting', waitingFor: 'permission' })], 1000);
    const w2 = d.wait('s1', id2, 5000);
    d.apply([live({ status: 'busy' })], 2000);
    expect(await w2).toEqual({ t: 'gone' });
  });

  it('会話が一覧から消えて 30 秒たったら（run が終わった）閉じる', async () => {
    const d = new HookDecisions({ now: () => 0 });
    const id = d.open('s1', bash);
    d.apply([], 10_000);
    expect(d.decide('s1', permAsk, { kind: 'permission', behavior: 'allow' })).toEqual({ id });
    d.withdraw(id);
    d.apply([], 31_000);
    expect(await d.wait('s1', id, 10)).toEqual({ t: 'gone' });
  });

  it('closeSession は、そのセッションの待ち全部を閉じる', async () => {
    const d = new HookDecisions();
    const a = d.open('s1', bash);
    const b = d.open('s2', bash);
    d.closeSession('s1');
    expect(await d.wait('s1', a, 10)).toEqual({ t: 'gone' });
    expect((await d.wait('s2', b, 10)).t).toBe('pending');
  });

  it('待ちを開けたことを onOpen で知らせる', () => {
    let n = 0;
    new HookDecisions({ onOpen: () => { n++; } }).open('s1', bash);
    expect(n).toBe(1);
  });
});

describe('HookDecisions: defer と hold（利用者が離れているとき）', () => {
  const askTwo = { ...askUq, toolInput: { questions: [
    { question: 'Which color?', multiSelect: false, options: [{ label: 'Red' }, { label: 'Blue (推奨)' }, { label: 'あとで決める' }] },
    { question: 'Which size?', multiSelect: false, options: [{ label: 'S' }, { label: 'L' }] },
  ] } };
  const decisionOf = (r: unknown) => ((r as { output: { hookSpecificOutput: { decision: Record<string, unknown> } } }).output.hookSpecificOutput.decision);

  it('defer は質問に deny＋message を返し、interrupt を含まず、問いごとに推奨の label を名指しする', async () => {
    const d = new HookDecisions();
    const id = d.open('s1', askTwo);
    expect(d.decideId(id, { kind: 'defer' })).toBe(true);
    const dec = decisionOf(await d.wait('s1', id, 1000));
    expect(dec.behavior).toBe('deny');
    expect('interrupt' in dec).toBe(false);
    const m = dec.message as string;
    expect(m).toContain('The user is away and cannot answer right now.');
    expect(m).toContain('"Which color?" -> "Blue (推奨)"');
    expect(m).not.toContain('"Which size?" -> "S"');
    expect(m).toContain('do not choose one yourself');
    expect(m).toContain('"Which size?"');
    expect(m).toContain('Do not ask the same question again.');
  });

  it('defer は許可の待ちには当たらず、hold は質問の待ちには当たらない', () => {
    const d = new HookDecisions();
    const perm = d.open('s1', bash);
    const q = d.open('s1', askUq);
    expect(d.decideId(perm, { kind: 'defer' })).toBe(false);
    expect(d.decideId(q, { kind: 'hold' })).toBe(false);
    expect(d.decideId('nope', { kind: 'hold' })).toBe(false);
  });

  it('hold は許可に deny＋message（interrupt なし）を返す', async () => {
    const d = new HookDecisions();
    const id = d.open('s1', bash);
    expect(d.decideId(id, { kind: 'hold' })).toBe(true);
    const dec = decisionOf(await d.wait('s1', id, 1000));
    expect(dec.behavior).toBe('deny');
    expect('interrupt' in dec).toBe(false);
    expect(dec.message).toContain('The user is away and cannot approve this right now.');
    expect(dec.message).toContain('list the commands still waiting for approval, and stop.');
  });

  it('利用者が拒否を押したときの出力は今のまま（interrupt: true）', async () => {
    const d = new HookDecisions();
    const id = d.open('s1', bash);
    d.decide('s1', permAsk, { kind: 'permission', behavior: 'deny' });
    expect(decisionOf(await d.wait('s1', id, 1000))).toEqual({ behavior: 'deny', message: 'The user declined this request from Hangar.', interrupt: true });
  });

  it('openAsks は決まっていない待ちを列挙し、開閉を onChange で知らせる', () => {
    const d = new HookDecisions();
    let n = 0;
    d.onChange(() => { n++; });
    const a = d.open('s1', bash);
    const b = d.open('s2', askUq);
    expect(n).toBe(2);
    expect(d.openAsks().map((e) => [e.id, e.sessionId, e.tool])).toEqual([[a, 's1', 'Bash'], [b, 's2', 'AskUserQuestion']]);
    d.decideId(a, { kind: 'hold' });
    expect(d.openAsks().map((e) => e.id)).toEqual([b]);
    d.closeSession('s2');
    expect(n).toBe(3);
  });
});

describe('HookDecisions の onDelivered', () => {
  it('答えがスクリプトに渡ったときだけ、その確認を知らせる', async () => {
    const got: HookDecisionInput[] = [];
    const h = new HookDecisions({ onDelivered: (d) => { got.push(d); } });
    const d: HookDecisionInput = { providerSessionId: 'u1', tool: 'AskUserQuestion', input: '', toolInput: { questions: [{ question: 'Which?' }] }, suggestions: [] };
    const id = h.open('s1', d);
    h.decideId(id, { kind: 'defer' });
    expect(got).toEqual([]);
    expect((await h.wait('s1', id, 10)).t).toBe('answer');
    expect(got).toEqual([d]);
    h.open('s1', d);
    h.closeSession('s1');
    expect(got).toEqual([d]);
  });
});
