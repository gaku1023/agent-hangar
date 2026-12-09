import { t, type HeldQuestion, type Language } from '@agent-hangar/shared';

/**
 * Claude Code の質問（AskUserQuestion）を推奨の案で仮に進めるための部品（「任せる」、asks/away.ts と sessions/hookDecisions.ts）。
 * 以前は hook で選択肢「あとで決める」を足していた（2026-12-09 に撤去）。その頃の記録を読むため、label の「あとで決める」は今も選択肢から除く。
 */

type Option = { label?: unknown; description?: unknown };
export type Question = { question?: unknown; options?: unknown; [k: string]: unknown };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const LANGUAGES: Language[] = ['ja', 'en'];
/** 言語を途中で変えた場合に備え、どの言語の label も「あとで決める」とみなす。 */
const deferLabels = (): string[] => LANGUAGES.map((l) => t(l, 'mcp.deferAsk.label'));

/** 答えの値から、選ばれた label の並びを読む。文字列は全体と、カンマで分けた各片の両方を候補にする。 */
function chosen(answer: unknown): string[] {
  if (Array.isArray(answer)) return answer.filter((x): x is string => typeof x === 'string');
  if (typeof answer !== 'string') return [];
  return [answer, ...answer.split(/[,、]/).map((s) => s.trim())];
}

/** 推奨の案：label に「推奨」か「Recommended」を含む選択肢（足した選択肢は除く）。無ければ null で、1 つを勝手に選ばない。 */
export function recommendedLabel(q: Question): string | null {
  const labels = deferLabels();
  const opts = (Array.isArray(q.options) ? q.options : []).filter((o): o is Option & { label: string } => isRecord(o) && typeof o.label === 'string' && !labels.includes(o.label));
  const hit = opts.find((o) => /推奨|recommended/i.test(o.label));
  return hit?.label ?? null;
}

/**
 * 仮に進めた質問の記録（asks/held.ts）に使う、問いごとの中身。toolInput は AskUserQuestion の入力（questions を持つ）。
 * 選択肢からは足した「あとで決める」を除く。chosen は、answers に「あとで決める」以外の答えがあればそれ、無ければ推奨の案。
 * 形が合わない問いは落とし、どれも取れなければ空を返す。
 */
export function heldQuestions(toolInput: unknown, answers?: Record<string, unknown>): HeldQuestion[] {
  if (!isRecord(toolInput) || !Array.isArray(toolInput.questions)) return [];
  const labels = deferLabels();
  const out: HeldQuestion[] = [];
  for (const q of toolInput.questions as unknown[]) {
    if (!isRecord(q) || typeof q.question !== 'string' || !Array.isArray(q.options)) continue;
    const options = (q.options as unknown[]).filter((o): o is Option & { label: string } => isRecord(o) && typeof o.label === 'string' && !labels.includes(o.label))
      .map((o) => ({ label: o.label, description: typeof o.description === 'string' && o.description !== '' ? o.description : null }));
    const given = answers ? chosen(answers[q.question]).find((a) => options.some((o) => o.label === a)) : undefined;
    const rec = recommendedLabel(q as Question);
    const pick = given ?? rec;
    if (options.length === 0) continue;
    out.push({ question: q.question, header: typeof q.header === 'string' && q.header !== '' ? q.header : null, options, chosen: pick ?? null });
  }
  return out;
}

/** 推奨の無い問いについて、選ばずに進める指示（英語の固定文）。questions は問いの本文。 */
export function noRecommendationNote(questions: string[]): string {
  return [
    `No option is marked recommended for ${questions.map((q) => `"${q}"`).join('; ')}, so do not choose one yourself.`,
    'First do the work that does not depend on the answer.',
    'If it is cheap, prepare each option side by side in a form that cannot break the others (separate files or branches).',
    'At the end, show what you prepared and let the user choose.',
  ].join(' ');
}

export const guide =(q: string, label: string): string => `"${q}" -> "${label}"`;
