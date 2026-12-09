import { PRIMARY_ACCOUNT_ID, type RateWindowDto, type UsageDto, usageAt } from '@agent-hangar/shared';
import type { Db } from '../db/open.ts';
import { resetsAtMs, statuslineDrifts } from '../provider/claude-code/compat/statusline.ts';
import { NO_COMPAT, type CompatSink } from '../provider/claude-code/compat/types.ts';
import { differsFromShared, laterWindow, sameWindow, type UsageShareLink } from './share.ts';

// Claude Code が statusLine コマンドの標準入力に渡す JSON を読む。
// 形はフェーズ 0 の spike 04 で観察したもので、無い項目は null にする。

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export type StatuslinePayload = {
  providerSessionId: string | null; model: string | null; effort: string | null;
  contextUsed: number | null; contextSize: number | null; costUsd: number | null;
  rateLimits: { fiveHour: RateWindowDto | null; sevenDay: RateWindowDto | null } | null;
};

function window_(v: unknown): RateWindowDto | null {
  if (!isRec(v)) return null;
  const used = num(v.used_percentage);
  if (used === null) return null;
  const resets = num(v.resets_at);
  // resets_at は秒の UNIX 時刻。ミリ秒と見られる値は、秒に直さずにそのまま使う（provider/claude-code/compat/statusline.ts）。
  return { usedPercent: used, resetsAt: resets === null ? null : resetsAtMs(resets) };
}

/**
 * current_usage はトークン数のオブジェクトか、数値か、null。
 * 入力側のトークンの項目を 1 つも持たないときは 0 ではなく null を返す。
 * 0 を返すと session_live_stats の coalesce が既存の値を 0 で上書きしてしまう。
 */
function contextUsed(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (!isRec(v)) return null;
  const parts = [num(v.input_tokens), num(v.cache_creation_input_tokens), num(v.cache_read_input_tokens)];
  if (parts.every((n) => n === null)) return null;
  return parts.reduce<number>((a, n) => a + (n ?? 0), 0);
}

export function parseStatusline(raw: unknown): StatuslinePayload | null {
  if (!isRec(raw)) return null;
  const model = isRec(raw.model) ? str(raw.model.id) ?? str(raw.model.display_name) : str(raw.model);
  const cw = isRec(raw.context_window) ? raw.context_window : null;
  const cost = isRec(raw.cost) ? num(raw.cost.total_cost_usd) : null;
  const rl = isRec(raw.rate_limits) ? raw.rate_limits : null;
  const rateLimits = rl ? { fiveHour: window_(rl.five_hour), sevenDay: window_(rl.seven_day) } : null;
  return {
    providerSessionId: str(raw.session_id), model, effort: str(raw.effort),
    contextUsed: cw ? contextUsed(cw.current_usage) : null, contextSize: cw ? num(cw.context_window_size) : null, costUsd: cost,
    rateLimits: rateLimits && (rateLimits.fiveHour || rateLimits.sevenDay) ? rateLimits : null,
  };
}

export type IngestResult = { usage: UsageDto; usageChanged: boolean; providerSessionId: string | null; accountId: string };

const EMPTY: UsageDto = { fiveHour: null, sevenDay: null, updatedAt: null };

type RateLimits = NonNullable<StatuslinePayload['rateLimits']>;

/**
 * 持っている値 prev に、時刻 at に到着した読みを重ねる。ingest と restore が同じ規則で使う。
 * 期間ごとに laterWindow で決める。止まった会話も古い値を送り続けるので、到着の順で上書きしない。
 * 週を持ち 5 時間を持たない読みは、5 時間の枠が撤廃されたアカウントとみなし、前の 5 時間を引き継がない。
 * ただし止まった会話も、自分の 5 時間の期間が終わると週だけを送る。持っている 5 時間の期間の途中なら、撤廃とは読まずに保つ。
 * 撤廃の後に止まった会話が送る、戻る時刻を過ぎた 5 時間では、枠を戻さない。
 */
function fold(prev: UsageDto, rl: RateLimits, at: number): UsageDto {
  const live = (w: RateWindowDto | null): w is RateWindowDto => w !== null && w.resetsAt !== null && w.resetsAt > at;
  const fiveHour = rl.fiveHour
    ? (prev.fiveHour === null && prev.sevenDay !== null && !live(rl.fiveHour) ? null : laterWindow(prev.fiveHour, rl.fiveHour))
    : rl.sevenDay ? (live(prev.fiveHour) ? prev.fiveHour : null) : prev.fiveHour;
  return { fiveHour, sevenDay: laterWindow(prev.sevenDay, rl.sevenDay), updatedAt: at };
}

/**
 * 使用率の現在値をアカウントごとに持ち、payload を積む。
 * 使用率は Claude のセッションが動いている間だけ到着するので、値が無い payload では直前の値を保つ。
 * ただし週を持ち 5 時間を持たない payload は、5 時間の枠が撤廃されたアカウントとみなし、5 時間を null にする（枠は順に撤廃されている）。
 * 本文のディレクトリはアカウントの間で共有なので、どのアカウントの値かは payload からは分からない。
 * 呼び手が渡す accountOf が、セッションの id から run を引いて決める。
 */
export class UsageTracker {
  private readonly state = new Map<string, UsageDto>();
  private lastAt = 0;
  private readonly now: () => number;
  private readonly keep: number;
  private readonly accountOf: (providerSessionId: string | null, configDir?: string | null) => string;
  private readonly compat: CompatSink;
  private readonly share: UsageShareLink<(accountId: string) => string | null> | null;

  /** share は別の PC と使用率を分ける口（usage/share.ts）。渡さなければローカルの観測だけを持つ。 */
  constructor(private readonly db: Db, opts: { now?: () => number; keep?: number; accountOf?: (providerSessionId: string | null, configDir?: string | null) => string; compat?: CompatSink; share?: UsageShareLink<(accountId: string) => string | null> } = {}) {
    this.share = opts.share ?? null;
    this.now = opts.now ?? (() => Date.now());
    this.keep = opts.keep ?? 500;
    this.accountOf = opts.accountOf ?? (() => PRIMARY_ACCOUNT_ID);
    this.compat = opts.compat ?? NO_COMPAT;
    this.restore();
  }

  /** 最初のアカウントの値。事後の要約の止める判定と、古い呼び手が使う。 */
  current(): UsageDto { return this.of(PRIMARY_ACCOUNT_ID); }
  /** 戻る時刻を過ぎた期間は 0% として返す（usageAt）。持っている値そのものは次の payload まで変えない。 */
  of(accountId: string): UsageDto { return usageAt(this.merged(accountId), this.now()); }

  /**
   * ローカルの観測と、同じ名前のアカウントの別の PC の観測（共有表）を、期間ごとに laterWindow で重ねる。
   * 使用率はアカウントに付く値なので、別の PC で使った分はローカルの statusline には到着しない。
   * 別の PC の行も止まった会話の古い値のことがあるので、観測の時刻だけでは決めない。
   * 5 時間の撤廃は観測の新しい方に従うが、古い方の 5 時間の期間の途中なら保つ（fold と同じ読み）。
   */
  private merged(accountId: string): UsageDto {
    const local = this.state.get(accountId) ?? EMPTY;
    const shared = this.sharedOf(accountId);
    if (!shared) return local;
    const remote: UsageDto = { fiveHour: shared.fiveHour, sevenDay: shared.sevenDay, updatedAt: shared.observedAt };
    if (local.updatedAt === null) return remote;
    const [older, newer] = local.updatedAt >= shared.observedAt ? [remote, local] : [local, remote];
    const olderLive = older.fiveHour !== null && older.fiveHour.resetsAt !== null && older.fiveHour.resetsAt > this.now();
    const fiveHour = newer.fiveHour === null && newer.sevenDay !== null && !olderLive ? null : laterWindow(older.fiveHour, newer.fiveHour);
    return { fiveHour, sevenDay: laterWindow(older.sevenDay, newer.sevenDay), updatedAt: newer.updatedAt };
  }

  private sharedOf(accountId: string) {
    const name = this.share?.nameOf(accountId);
    return name ? this.share!.usage.read('claude', name) : null;
  }

  /** アカウントごとに、残っている行を古い順に fold で重ねる。ingest と同じ規則なので、起動し直しても値は変わらない。 */
  private restore(): void {
    const accounts = (this.db.prepare('select distinct coalesce(account, ?) a from usage_snapshots').all(PRIMARY_ACCOUNT_ID) as { a: string }[]).map((r) => r.a);
    for (const a of accounts) {
      const rows = (this.db.prepare('select at, payload from usage_snapshots where coalesce(account, ?) = ? order by at desc limit ?').all(PRIMARY_ACCOUNT_ID, a, this.keep) as { at: number; payload: string }[]).reverse();
      let s: UsageDto = EMPTY;
      for (const r of rows) {
        let p: StatuslinePayload | null = null;
        try { p = parseStatusline(JSON.parse(r.payload)); } catch { continue; }
        if (p?.rateLimits) s = fold(s, p.rateLimits, r.at);
      }
      if (s !== EMPTY) this.state.set(a, s);
    }
    this.lastAt = (this.db.prepare('select max(at) at from usage_snapshots').get() as { at: number | null }).at ?? 0;
  }

  /** configDir はスニペットが送った claude の設定のディレクトリ。送らない古いスニペットでは undefined、既定のディレクトリでは ''。 */
  ingest(raw: unknown, configDir?: string | null): IngestResult | null {
    const p = parseStatusline(raw);
    if (!p) return null;
    for (const d of statuslineDrifts(raw)) this.compat.note(d);
    const accountId = this.accountOf(p.providerSessionId, configDir);
    const at = Math.max(this.now(), this.lastAt + 1);
    this.lastAt = at;
    const write = this.db.transaction(() => {
      this.db.prepare('insert into usage_snapshots (at, payload, account) values (?, ?, ?)').run(at, JSON.stringify(raw), accountId);
      this.db.prepare('delete from usage_snapshots where coalesce(account, ?) = ? and at not in (select at from usage_snapshots where coalesce(account, ?) = ? order by at desc limit ?)').run(PRIMARY_ACCOUNT_ID, accountId, PRIMARY_ACCOUNT_ID, accountId, this.keep);
      if (p.providerSessionId) {
        // null の項目は既存の値を保つ（1 回目の payload は current_usage が null）。
        this.db.prepare(`insert into session_live_stats (provider_session_id, model, effort, context_used, context_size, cost_usd, updated_at) values (?,?,?,?,?,?,?)
          on conflict(provider_session_id) do update set
            model = coalesce(excluded.model, session_live_stats.model), effort = coalesce(excluded.effort, session_live_stats.effort),
            context_used = coalesce(excluded.context_used, session_live_stats.context_used), context_size = coalesce(excluded.context_size, session_live_stats.context_size),
            cost_usd = coalesce(excluded.cost_usd, session_live_stats.cost_usd), updated_at = excluded.updated_at`)
          .run(p.providerSessionId, p.model, p.effort, p.contextUsed, p.contextSize, p.costUsd, at);
      }
    });
    write();
    const before = this.merged(accountId);
    let usageChanged = false;
    if (p.rateLimits) {
      const next = fold(before, p.rateLimits, at);
      usageChanged = !sameWindow(next.fiveHour, before.fiveHour) || !sameWindow(next.sevenDay, before.sevenDay) || before.updatedAt === null;
      this.state.set(accountId, next);
      const name = this.share?.nameOf(accountId);
      // 共有表と同じ値なら書かない。payload は数秒ごとに到着するので、変わったときだけ別の PC へ送る。
      if (name && differsFromShared(this.share!.usage.read('claude', name), next)) this.share!.usage.publish('claude', name, { fiveHour: next.fiveHour, sevenDay: next.sevenDay, plan: null, observedAt: at });
    }
    return { usage: this.of(accountId), usageChanged, providerSessionId: p.providerSessionId, accountId };
  }
}
