import { usageAt, type AgentUsageDto, type AgentUsagesDto, type RateWindowDto } from '@agent-hangar/shared';
import { differsFromShared, type UsageShareLink } from './share.ts';

/** Claude 以外のエージェントで枠を持てるもの。 */
export type UsageAgent = keyof AgentUsagesDto;

/** 入れる値。期間が null の項目と plan が null の項目は、前の値を保つ（疎な更新）。 */
/** アカウントの id を渡さない呼び方が指す、最初のアカウント。 */
export const PRIMARY_ACCOUNT_ID = 'primary';

export type AgentWindows = { fiveHour: RateWindowDto | null; sevenDay: RateWindowDto | null; plan: string | null };

export type AgentUsageOptions = {
  now?: () => number;
  /** 設定でそのエージェントを有効にしているか。切の間は受けず、返さない。 */
  enabled?: () => boolean;
  /** 別の PC と枠を分ける口（usage/share.ts）。nameOf はエージェントとアカウントの id から名前を引く。 */
  share?: UsageShareLink<(agent: UsageAgent, accountId: string) => string | null>;
};

const keyOf = (agent: UsageAgent, accountId: string): string => `${agent}\u0000${accountId}`;

const same = (a: RateWindowDto | null, b: RateWindowDto | null) => a?.usedPercent === b?.usedPercent && a?.resetsAt === b?.resetsAt;

/**
 * Claude 以外のエージェント（いまは Codex）の枠の現在値。Claude の枠（UsageTracker）とは別に持ち、メモリだけに置く。
 * 値は app-server の account/rateLimits（hangar が起動した会話）と、rollout の rate_limits（hangar の外の会話）から到着する。
 * 受信した観測の時刻（at）がいちばん新しいものを使う。古い観測は新しい値を上書きしない。
 * 戻る時刻を過ぎた期間は、Claude と同じく 0% として返す（usageAt）。
 */
export class AgentUsageTracker {
  /** 鍵は エージェント + アカウントの id。アカウントごとに枠を持つ。 */
  private readonly state = new Map<string, AgentUsageDto>();
  private readonly listeners = new Set<() => void>();
  private readonly now: () => number;
  private readonly enabled: () => boolean;
  private readonly share: UsageShareLink<(agent: UsageAgent, accountId: string) => string | null> | null;

  constructor(o: AgentUsageOptions = {}) {
    this.share = o.share ?? null;
    this.now = o.now ?? (() => Date.now());
    this.enabled = o.enabled ?? (() => true);
  }

  /** 期間を重ねる。受けたら真。週だけの更新は 5 時間の枠が無いとみなし、前の 5 時間を消す（UsageTracker と同じ読み）。切のときと、より新しい観測がすでにあるときは偽。 */
  set(agent: UsageAgent, w: AgentWindows, at: number, accountId: string = PRIMARY_ACCOUNT_ID): boolean {
    if (!this.enabled()) return false;
    const key = keyOf(agent, accountId);
    const prev = this.state.get(key);
    if (prev && prev.updatedAt !== null && at < prev.updatedAt) return false;
    const next: AgentUsageDto = {
      fiveHour: w.fiveHour ?? (w.sevenDay ? null : prev?.fiveHour ?? null), sevenDay: w.sevenDay ?? prev?.sevenDay ?? null,
      plan: w.plan ?? prev?.plan ?? null, updatedAt: at,
    };
    this.state.set(key, next);
    const name = this.share?.nameOf(agent, accountId);
    // 共有表と同じ値なら書かない（変わったときだけ別の PC へ送る）。
    if (name && differsFromShared(this.share!.usage.read(agent, name), next)) this.share!.usage.publish(agent, name, { fiveHour: next.fiveHour, sevenDay: next.sevenDay, plan: next.plan, observedAt: at });
    if (!prev || !same(prev.fiveHour, next.fiveHour) || !same(prev.sevenDay, next.sevenDay) || prev.plan !== next.plan) for (const cb of [...this.listeners]) cb();
    return true;
  }

  /**
   * 設定の入り切りが変わったとき。切なら持っていた値を捨て（入れ直したときに古い値を出さない）、どちらでも配り直しを頼む（切になった瞬間にヘッダの元から外す）。
   */
  refresh(): void {
    if (!this.enabled()) this.state.clear();
    for (const cb of [...this.listeners]) cb();
  }

  of(agent: UsageAgent, accountId: string = PRIMARY_ACCOUNT_ID): AgentUsageDto | null {
    if (!this.enabled()) return null;
    const s = this.merged(agent, accountId);
    if (!s) return null;
    const u = usageAt(s, this.now());
    return u === s ? s : { ...u, plan: s.plan };
  }

  /** ローカルの観測と、同じ名前のアカウントの別の PC の観測（共有表）のうち、新しい方。 */
  private merged(agent: UsageAgent, accountId: string): AgentUsageDto | null {
    const local = this.state.get(keyOf(agent, accountId)) ?? null;
    const name = this.share?.nameOf(agent, accountId);
    const shared = name ? this.share!.usage.read(agent, name) : null;
    if (!shared || (local?.updatedAt != null && local.updatedAt >= shared.observedAt)) return local;
    return { fiveHour: shared.fiveHour, sevenDay: shared.sevenDay, plan: shared.plan ?? local?.plan ?? null, updatedAt: shared.observedAt };
  }

  /** 配る形。codexAccountId は、いまの Codex アカウント（渡さなければ最初のアカウント）。何も無ければ undefined（AccountsDto に項目ごと付けない）。 */
  all(codexAccountId: string = PRIMARY_ACCOUNT_ID): AgentUsagesDto | undefined {
    const codex = this.of('codex', codexAccountId);
    return codex ? { codex } : undefined;
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }
}
