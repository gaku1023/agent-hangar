import { describe, expect, it } from 'vitest';
import { heldQuestions } from './deferAsk.ts';

const opt = (label: string) => ({ label, description: `${label}の説明` });
const q = (question: string, labels: string[]) => ({ question, header: 'h', multiSelect: false, options: labels.map(opt) });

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
