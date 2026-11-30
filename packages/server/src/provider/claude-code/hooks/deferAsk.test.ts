import { describe, expect, it } from 'vitest';
import { deferAskPostOutput, deferAskPreOutput, deferredQuestions, heldQuestions } from './deferAsk.ts';

const opt = (label: string) => ({ label, description: `${label}の説明` });
const q = (question: string, labels: string[]) => ({ question, header: 'h', multiSelect: false, options: labels.map(opt) });
const pre = (questions: unknown[]) => ({ session_id: 'u1', hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions }, tool_use_id: 't1' });
const post = (questions: unknown[], answers: Record<string, unknown>) => ({ session_id: 'u1', hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_input: { questions }, tool_response: { questions, answers }, tool_use_id: 't1' });
const updated = (o: Record<string, unknown> | null) => ((o?.hookSpecificOutput as { updatedInput: { questions: Array<{ options: Array<{ label: string }> }> } }).updatedInput.questions);
const ctx = (o: Record<string, unknown> | null) => (o?.hookSpecificOutput as { additionalContext: string }).additionalContext;

describe('deferAskPreOutput', () => {
  it('選択肢が 2 つの問いの最後に「あとで決める」を足し、ask で返す', () => {
    const o = deferAskPreOutput(pre([q('色は？', ['赤', '青'])]), 'ja');
    expect(o).toMatchObject({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } });
    expect(updated(o)[0]?.options.map((x) => x.label)).toEqual(['赤', '青', 'あとで決める']);
    expect(updated(o)[0]?.options[2]).toEqual({ label: 'あとで決める', description: '推奨で仮に進め、あとで変えられる' });
  });
  it('言語が en なら英語の label を足す', () => {
    expect(updated(deferAskPreOutput(pre([q('c', ['a', 'b'])]), 'en'))[0]?.options[2]).toEqual({ label: 'Decide later', description: 'Proceed with the recommended option for now; you can change it later' });
  });
  it('4 つある問いには足さず、足せる問いが無ければ null', () => {
    expect(deferAskPreOutput(pre([q('x', ['1', '2', '3', '4'])]), 'ja')).toBeNull();
  });
  it('2 問のうち、足せる片方だけに足す', () => {
    const o = deferAskPreOutput(pre([q('x', ['1', '2', '3', '4']), q('y', ['a', 'b'])]), 'ja');
    expect(updated(o).map((x) => x.options.length)).toEqual([4, 3]);
  });
  it('もう足してある問いには重ねない', () => {
    expect(deferAskPreOutput(pre([q('x', ['a', 'あとで決める'])]), 'ja')).toBeNull();
  });
  it('ほかのツール、出来事、サブエージェント、壊れた入力は null', () => {
    const p = pre([q('x', ['a'])]);
    expect(deferAskPreOutput({ ...p, tool_name: 'Bash' }, 'ja')).toBeNull();
    expect(deferAskPreOutput({ ...p, hook_event_name: 'PostToolUse' }, 'ja')).toBeNull();
    expect(deferAskPreOutput({ ...p, agent_id: 'a' }, 'ja')).toBeNull();
    expect(deferAskPreOutput({ ...p, tool_input: {} }, 'ja')).toBeNull();
    expect(deferAskPreOutput(null, 'ja')).toBeNull();
  });
});

describe('deferAskPostOutput', () => {
  const qs = [q('どれで？', ['案 A', '案 B（推奨）', 'あとで決める'])];
  it('答えが「あとで決める」なら、「推奨」を含む label を名指しする', () => {
    const c = ctx(deferAskPostOutput(post(qs, { 'どれで？': 'あとで決める' })));
    expect(c).toContain("The user chose 'decide later'. Do not stop or wait.");
    expect(c).toContain('"どれで？" -> "案 B（推奨）"');
    expect(c).toContain('irreversible or external action');
    expect(c).toContain('what would need to change if the user picks another option');
  });
  it('推奨の印が無ければ選ばず、並べて用意して最後に示す指示を出す', () => {
    const c = ctx(deferAskPostOutput(post([q('p', ['x', 'y', 'あとで決める'])], { p: 'あとで決める' })));
    expect(c).not.toContain('"p" -> "x"');
    expect(c).toContain('"p"');
    expect(c).toContain('do not choose one yourself');
    expect(c).toContain('does not depend on');
    expect(c).toContain('side by side');
  });
  it('推奨のある問いと無い問いが混ざれば、両方の文を出す', () => {
    const c = ctx(deferAskPostOutput(post([q('a', ['1', '2（推奨）', 'あとで決める']), q('b', ['3', '4', 'あとで決める'])], { a: 'あとで決める', b: 'あとで決める' })));
    expect(c).toContain('"a" -> "2（推奨）"');
    expect(c).toContain('do not choose one yourself');
  });
  it('Recommended を含む label も推奨とみなす', () => {
    const c = ctx(deferAskPostOutput(post([q('p', ['x', 'y (Recommended)', 'Decide later'])], { p: 'Decide later' })));
    expect(c).toContain('"p" -> "y (Recommended)"');
  });
  it('en の label でも見分ける', () => {
    expect(deferAskPostOutput(post([q('p', ['x', 'y', 'Decide later'])], { p: 'Decide later' }))).not.toBeNull();
  });
  it('違う答えなら null', () => {
    expect(deferAskPostOutput(post(qs, { 'どれで？': '案 A' }))).toBeNull();
  });
  it('複数の問いは、あとで決めた問いごとに並べる', () => {
    const two = [q('a', ['1（推奨）', '2', 'あとで決める']), q('b', ['3', '4', 'あとで決める']), q('c', ['5（推奨）', '6', 'あとで決める'])];
    const c = ctx(deferAskPostOutput(post(two, { a: 'あとで決める', b: '4', c: ['あとで決める'] })));
    expect(c).toContain('"a" -> "1（推奨）"');
    expect(c).not.toContain('"b" ->');
    expect(c).toContain('"c" -> "5（推奨）"');
  });
  it('答えが読めない形なら null', () => {
    expect(deferAskPostOutput({ ...post(qs, {}), tool_response: 'text' })).toBeNull();
    expect(deferAskPostOutput({ ...post(qs, {}), hook_event_name: 'PostToolUseFailure' })).toBeNull();
  });
});

describe('heldQuestions（仮に進めた質問の記録）', () => {
  const qs = [q('どれで？', ['案 A', '案 B（推奨）', 'あとで決める']), q('色は？', ['赤', '青'])];
  it('選択肢から「あとで決める」を除き、答えが無い問いは推奨の案（無ければ null）を chosen にする', () => {
    expect(heldQuestions({ questions: qs })).toEqual([
      { question: 'どれで？', header: 'h', options: [{ label: '案 A', description: '案 Aの説明' }, { label: '案 B（推奨）', description: '案 B（推奨）の説明' }], chosen: '案 B（推奨）' },
      { question: '色は？', header: 'h', options: [{ label: '赤', description: '赤の説明' }, { label: '青', description: '青の説明' }], chosen: null },
    ]);
  });
  it('「あとで決める」以外で答えた問いは、その答えを chosen にする', () => {
    const r = heldQuestions({ questions: qs }, { 'どれで？': 'あとで決める', '色は？': '青' });
    expect(r.map((x) => x.chosen)).toEqual(['案 B（推奨）', '青']);
  });
  it('推奨が無く答えも無い問いは、chosen を null で残す', () => {
    expect(heldQuestions({ questions: qs })[1]!.chosen).toBeNull();
  });
  it('形が合わない入力は空', () => {
    expect(heldQuestions(null)).toEqual([]);
    expect(heldQuestions({ questions: 'x' })).toEqual([]);
    expect(heldQuestions({ questions: [{ question: 1 }] })).toEqual([]);
  });
});

describe('deferredQuestions', () => {
  it('答えが「あとで決める」の PostToolUse だけを数え、記録に使う本文を返す', () => {
    const qs = [q('どれで？', ['案 A', '案 B（推奨）', 'あとで決める'])];
    const b = post(qs, { 'どれで？': 'あとで決める' });
    expect(deferredQuestions(b)).toEqual({ toolInput: { questions: qs }, answers: { 'どれで？': 'あとで決める' } });
    expect(deferredQuestions(post(qs, { 'どれで？': '案 A' }))).toBeNull();
    expect(deferredQuestions(pre(qs))).toBeNull();
  });
});
