import { describe, expect, it } from 'vitest';
import { pendingAskFromHook } from './hookCard.ts';

const uq = (questions: unknown) => ({ providerSessionId: 'u1', tool: 'AskUserQuestion', input: '', toolInput: { questions }, suggestions: [] as unknown[] });

describe('pendingAskFromHook', () => {
  it('許可は、ツールと主な引数と、Yes・No の 2 行の確認にする（いつも許可は出さない）', () => {
    const a = pendingAskFromHook({ providerSessionId: 'u1', tool: 'Write', input: '/w/a.txt', toolInput: { file_path: '/w/a.txt' }, suggestions: [{ type: 'addRules' }] }, 'write a file');
    expect(a).toEqual({ kind: 'permission', tool: 'Write', input: '/w/a.txt', description: 'write a file', options: [{ key: 'allow', label: 'Yes' }, { key: 'deny', label: 'No' }], multi: false, allowText: false });
  });

  it('質問は、問いの文と選択肢のラベル。自由な文も受ける。複数選択は multi', () => {
    const q = [{ question: 'Which?', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }];
    expect(pendingAskFromHook(uq(q), null)).toEqual({ kind: 'question', tool: 'AskUserQuestion', input: 'Which?', question: 'Which?', options: [{ key: '1', label: 'A' }, { key: '2', label: 'B' }], multi: true, allowText: true });
  });

  it('質問の選択肢の description を運ぶ。空や文字でないものは付けない', () => {
    const q = [{ question: 'Which?', options: [{ label: 'A', description: 'about A' }, { label: 'B', description: '' }, { label: 'C', description: 3 }, { label: 'D' }] }];
    expect(pendingAskFromHook(uq(q), null)!.options).toEqual([{ key: '1', label: 'A', description: 'about A' }, { key: '2', label: 'B' }, { key: '3', label: 'C' }, { key: '4', label: 'D' }]);
  });

  it('問いが 2 つ以上の質問と、形の違う入力は確認にしない（画面の確認だけにする）', () => {
    expect(pendingAskFromHook(uq([{ question: 'a', options: [{ label: 'x' }] }, { question: 'b', options: [{ label: 'y' }] }]), null)).toBeNull();
    expect(pendingAskFromHook(uq([{ question: 'a' }]), null)).toBeNull();
    expect(pendingAskFromHook(uq('x'), null)).toBeNull();
  });

  it('許可で主な引数が読めないツール（input が空）は確認にしない（どの確認とも照合できない）', () => {
    expect(pendingAskFromHook({ providerSessionId: 'u1', tool: 'Weird', input: '', toolInput: {}, suggestions: [] }, null)).toBeNull();
  });
});
