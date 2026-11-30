import { t, type HeldQuestion, type Language } from '@agent-hangar/shared';

/**
 * Claude Code の質問（AskUserQuestion）に、選択肢「あとで決める」を足す hook の出力（設定 deferAsk）。
 * PreToolUse では、選択肢が 4 未満の問いに足した入力を返す（選択肢の上限は 4 つ）。
 * PostToolUse では、答えが「あとで決める」の問いについて、推奨の案で仮に進める（推奨が無い問いは選ばず、依存しない作業と各案の用意を先に進める）よう additionalContext で伝える。
 * 足すだけでは、選んだ会話が「どちらも選ばれなかった」と受け取って止まるためである。
 * 返すのは hook の出力（hookSpecificOutput）で、スクリプト（launch/hookScript.ts）がそのまま標準出力に書く。
 */
const TOOL = 'AskUserQuestion';

type Option = { label?: unknown; description?: unknown };
export type Question = { question?: unknown; options?: unknown; [k: string]: unknown };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const LANGUAGES: Language[] = ['ja', 'en'];
/** 言語を途中で変えた場合に備え、どの言語の label も「あとで決める」とみなす。 */
const deferLabels = (): string[] => LANGUAGES.map((l) => t(l, 'mcp.deferAsk.label'));

function readBody(body: unknown, event: string): Record<string, unknown> | null {
  if (!isRecord(body) || body.hook_event_name !== event || body.tool_name !== TOOL || body.agent_id !== undefined) return null;
  return body;
}

/** PreToolUse：足せる問いがあれば、updatedInput つきの出力を返す。無ければ null。 */
export function deferAskPreOutput(body: unknown, language: Language): Record<string, unknown> | null {
  const b = readBody(body, 'PreToolUse');
  if (!b || !isRecord(b.tool_input) || !Array.isArray(b.tool_input.questions)) return null;
  const input = b.tool_input;
  const labels = deferLabels();
  let added = false;
  const questions = (input.questions as unknown[]).map((q) => {
    if (!isRecord(q) || !Array.isArray(q.options) || q.options.length >= 4) return q;
    if ((q.options as Option[]).some((o) => isRecord(o) && typeof o.label === 'string' && labels.includes(o.label))) return q;
    added = true;
    return { ...q, options: [...q.options, { label: t(language, 'mcp.deferAsk.label'), description: t(language, 'mcp.deferAsk.description') }] };
  });
  if (!added) return null;
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', updatedInput: { ...input, questions } } };
}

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

/** PostToolUse：答えが「あとで決める」の問いがあれば、記録に使う入力と答えを返す。無ければ null（deferAskPostOutput と同じ条件）。 */
export function deferredQuestions(body: unknown): { toolInput: unknown; answers: Record<string, unknown> } | null {
  const b = readBody(body, 'PostToolUse');
  if (!b || !isRecord(b.tool_response) || !isRecord(b.tool_response.answers)) return null;
  if (deferAskPostOutput(body) === null) return null;
  const toolInput = isRecord(b.tool_input) ? b.tool_input : { questions: b.tool_response.questions };
  return { toolInput, answers: b.tool_response.answers };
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

/** PostToolUse：答えが「あとで決める」の問いがあれば、推奨の案で仮に進める指示を返す。無ければ null。 */
export function deferAskPostOutput(body: unknown): Record<string, unknown> | null {
  const b = readBody(body, 'PostToolUse');
  if (!b || !isRecord(b.tool_response) || !isRecord(b.tool_response.answers)) return null;
  const answers = b.tool_response.answers;
  const qs = isRecord(b.tool_input) && Array.isArray(b.tool_input.questions) ? b.tool_input.questions : Array.isArray(b.tool_response.questions) ? b.tool_response.questions : [];
  const labels = deferLabels();
  const picks: string[] = [];
  const open: string[] = [];
  for (const q of qs) {
    if (!isRecord(q) || typeof q.question !== 'string') continue;
    if (!chosen(answers[q.question]).some((a) => labels.includes(a))) continue;
    const rec = recommendedLabel(q);
    if (rec !== null) picks.push(guide(q.question, rec));
    else open.push(q.question);
  }
  if (picks.length === 0 && open.length === 0) return null;
  const context = [
    "The user chose 'decide later'. Do not stop or wait.",
    ...(picks.length > 0 ? [`Proceed now with the recommended option provisionally: ${picks.join('; ')}.`] : []),
    ...(open.length > 0 ? [noRecommendationNote(open)] : []),
    'If the choice leads to an irreversible or external action, do not run that action; do everything else and list it at the end.',
    picks.length > 0 ? 'At the end, state which option you chose provisionally and what would need to change if the user picks another option.' : '',
  ].filter((s) => s !== '').join(' ');
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: context } };
}
