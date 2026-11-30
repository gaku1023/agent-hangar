/**
 * hangar が起動した Claude Code の質問（AskUserQuestion）に、選択肢「あとで決める」を足す設定。
 * この PC だけの設定で、同期しない。minutes は、決めずに放置された質問を時間切れで推奨の案へ進める分数（0 は時間切れなし）。
 */
export const DEFER_ASK_MINUTES = [0, 3, 5, 10, 15] as const;
export type DeferAskMinutes = (typeof DEFER_ASK_MINUTES)[number];
export type DeferAskSetting = { enabled: boolean; minutes: DeferAskMinutes };
export const DEFAULT_DEFER_ASK: DeferAskSetting = { enabled: true, minutes: 5 };

export const isDeferAskMinutes = (v: unknown): v is DeferAskMinutes => (DEFER_ASK_MINUTES as readonly unknown[]).includes(v);

/** 設定 deferAsk を既定に揃えて読む。項目が無い、形が違う、取れない値は、項目ごとに既定へ戻す。 */
export function deferAskOf(v: unknown): DeferAskSetting {
  const o = typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  return {
    enabled: typeof o.enabled === 'boolean' ? o.enabled : DEFAULT_DEFER_ASK.enabled,
    minutes: isDeferAskMinutes(o.minutes) ? o.minutes : DEFAULT_DEFER_ASK.minutes,
  };
}

/** PATCH の本文の deferAsk。項目は enabled と minutes だけで、1 つ以上あり、値の型が合うこと。 */
export function isDeferAskPatch(v: unknown): v is Partial<DeferAskSetting> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length === 0 || keys.some((k) => k !== 'enabled' && k !== 'minutes')) return false;
  if ('enabled' in o && typeof o.enabled !== 'boolean') return false;
  if ('minutes' in o && !isDeferAskMinutes(o.minutes)) return false;
  return true;
}

/**
 * 利用者が離れていて答えがないときの状態（「任せる」）。この PC だけの一時の事実で、同期しない。
 * on の間は、答え待ちの質問は推奨の案で仮に進め、許可の確認は「今は実行しない」で返す。
 * by は点けた理由（時間切れか手か）、deferAt は時計が満ちる予定の時刻（数えていないときは null）。
 */
export type AwayDto = { on: boolean; since: number | null; by: 'timeout' | 'manual' | null; deferAt: number | null };
