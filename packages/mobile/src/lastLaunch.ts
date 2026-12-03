/**
 * 前回の新しい会話の構成（プロジェクト、PC、アカウント、エージェント）。
 *
 * 新しい会話の画面で始めたときに、このスマホの localStorage にだけ保存する。次に画面を開いたら、設定の「新しい会話のデフォルト」より優先して最初から選んでおく。
 * 権限、モデル、effort は持たない（危ない値を次回の初期値にしない。設定のデフォルトのままにする）。
 * そのとき選べない値（消えたプロジェクト、止まった PC、その PC に無いアカウント）は、新しい会話の画面が無視する。
 */

import type { AgentKind as Agent } from '@agent-hangar/shared/src/agents.ts';

export type LastProject = { scratch: true } | { scratch: false; id: string };

export type LastLaunch = {
  project: LastProject | null;
  pc: string | null;
  account: string | null;
  agent: Agent | null;
};

export const EMPTY_LAST: LastLaunch = Object.freeze({ project: null, pc: null, account: null, agent: null });

const KEY = 'hangar.mobile.lastLaunch';

const idOf = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const agentOf = (v: unknown): Agent | null => (v === 'claude-code' || v === 'codex' || v === 'opencode' ? v : null);
function projectOf(v: unknown): LastProject | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (o.scratch === true) return { scratch: true };
  const id = idOf(o.id);
  return o.scratch === false && id ? { scratch: false, id } : null;
}

/** 前回の構成を読む。無いとき、読めないとき、形が違うときは全部指定なし。 */
export function loadLastLaunch(): LastLaunch {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...EMPTY_LAST };
    const v = JSON.parse(raw) as Record<string, unknown> | null;
    if (!v || typeof v !== 'object') return { ...EMPTY_LAST };
    return { project: projectOf(v.project), pc: idOf(v.pc), account: idOf(v.account), agent: agentOf(v.agent) };
  } catch {
    return { ...EMPTY_LAST };
  }
}

export function saveLastLaunch(l: LastLaunch): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ project: l.project, pc: l.pc, account: l.account, agent: l.agent }));
  } catch {
    // 置けなければ、次は設定のデフォルトから始まるだけである。
  }
}

/** 前回の構成を忘れる（このスマホの接続を外したとき）。 */
export function clearLastLaunch(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // 消せなくても、次に始めたときに上書きされる。
  }
}
