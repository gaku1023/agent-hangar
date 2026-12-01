import { addDays, localDate, type Language, type LiveSessionDto, type SummarizerTestDto } from '@agent-hangar/shared';
import type { Db } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import type { NoticeEvent } from '../events/publisher.ts';
import { getSessionState, proposeSessionState, StateInputError } from '../sessions/states.ts';
import { buildSummaryInput, cannedInput } from './input.ts';
import type { Summarizer, SummaryInput, SummaryOutput, SummaryProposal } from './types.ts';
import type { GetLanguage } from '../i18n/language.ts';
import { errorText, MessageError, msg, render } from '../i18n/message.ts';

const STALE_TURNS = 5;

/**
 * 要約が土台のままか、事後の要約の最後の更新から 5 ターン以上進んでいれば作り直す。セッションが無ければ偽。
 * 会話の中で書いた要約（in_session）は、何ターン進んでも作り直さない。文脈を持つ Claude 自身が書いたもののほうが確かで、事後の要約で上書きすると質が下がるためである。
 * 手動の作り直し（enqueue の force）は、この判定を通らないので上書きできる。
 */
export function isSummaryStale(db: Db, sessionId: string): boolean {
  const s = db.prepare('select 1 from sessions where id = ? and deleted_at is null').get(sessionId);
  if (!s) return false;
  const sum = db.prepare('select source, based_on_turns from session_summaries where session_id = ? and deleted_at is null').get(sessionId) as { source: string; based_on_turns: number } | undefined;
  if (!sum || sum.source === 'baseline') return true;
  if (sum.source === 'in_session') return false;
  const turns = (db.prepare('select turns from session_stats where session_id = ?').get(sessionId) as { turns: number } | undefined)?.turns ?? 0;
  return turns - sum.based_on_turns >= STALE_TURNS;
}

export type SummaryJobDeps = {
  db: Db;
  deviceId: string;
  summarizers: () => Summarizer[];
  live: () => LiveSessionDto[];
  /** 要約の進み（summary.pending、summary.updated、summary.failed）を渡す先。行のイベントは渡さない。 */
  hub: { broadcast(ev: NoticeEvent): void };
  now?: () => number;
  /** 要約を書かせる言語と、失敗の文の言語。組み立てる側が、設定を読む関数を渡す。 */
  language: GetLanguage;
};

const UNAVAILABLE = msg('summary.engine.unavailable');

type Attempt = { id: Summarizer['id']; message: string };
type Picked = { id: Summarizer['id']; ms: number; out: SummaryOutput };

/**
 * 事後要約の背景ジョブ。
 * 1 つずつ直列に走り、UI には「要約を作成中」を出す。
 * 過去の全件を埋めることはせず、契機（run の終了、セッションを開く、手動）で 1 件ずつ受け付ける。
 */
export class SummaryJob {
  private queue: string[] = [];
  private running: string | null = null;
  private waiters: (() => void)[] = [];

  constructor(private readonly deps: SummaryJobDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private language(): Language { return this.deps.language(); }

  /**
   * 配信の失敗でジョブを止めない。
   * 購読者が切れているだけで待ち行列が取り残されると、そのセッションの要約が二度と進まなくなる。
   * 握りつぶしたことが分かるように、種別と理由だけを 1 行に残す（本文と秘密は出さない）。
   */
  private emit(ev: NoticeEvent): void {
    try {
      this.deps.hub.broadcast(ev);
    } catch (e) {
      console.error(`[summary] 配信に失敗しました（${ev.type}）: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** 実行中の 1 件と待ち行列。bootstrap の summaryPending に載せる。 */
  pending(): string[] {
    return [...(this.running ? [this.running] : []), ...this.queue];
  }

  private isLive(sessionId: string): boolean {
    const s = this.deps.db.prepare('select provider_session_id p from sessions where id = ?').get(sessionId) as { p: string } | undefined;
    return !!s && this.deps.live().some((l) => l.sessionId === s.p);
  }

  /**
   * 受け付けたら true。
   * 既定では、土台かどうか（`isSummaryStale`）とレジストリの不在の両方を確かめる。
   * `force` は両方を飛ばす。手動の作り直しで使う。
   * `ignoreLive` はレジストリの判定だけを飛ばす。
   * run を止めた直後は、レジストリの読み取りが 500 ミリ秒周期のキャッシュなので必ず「生きている」と出る。
   * 呼び手が run の終了を知っている場面では `ignoreLive` を使う。
   * 土台かどうかと 5 ターンの判定はそのまま残る。
   * 要約器が 1 つも無い（設定の要約エンジンが「使わない」）ときは、force でも受け付けない。
   * 受け付けると、試す要約器が無いまま失敗を配り、先頭のカードに「失敗」が出てしまう。
   */
  enqueue(sessionId: string, opts: { force?: boolean; ignoreLive?: boolean } = {}): boolean {
    const force = opts.force === true;
    const ignoreLive = force || opts.ignoreLive === true;
    if (this.deps.summarizers().length === 0) return false;
    if (this.running === sessionId || this.queue.includes(sessionId)) return false;
    const hasBody = this.deps.db.prepare('select 1 from event_index where session_id = ? and parent_agent is null limit 1').get(sessionId);
    if (!hasBody) return false;
    if (!force && !isSummaryStale(this.deps.db, sessionId)) return false;
    if (!ignoreLive && this.isLive(sessionId)) return false;
    this.queue.push(sessionId);
    this.emit({ type: 'summary.pending', sessionId });
    void this.drain();
    return true;
  }

  /** 待ち行列が空になるまで待つ。テストと終了処理で使う。 */
  idle(): Promise<void> {
    if (!this.running && this.queue.length === 0) return Promise.resolve();
    return new Promise((r) => { this.waiters.push(r); });
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    while (this.queue.length > 0) {
      const id = this.queue.shift() as string;
      this.running = id;
      try {
        await this.summarizeOne(id);
      } catch (e) {
        this.emit({ type: 'summary.failed', sessionId: id, message: errorText(this.language(), e) });
      } finally {
        this.running = null;
      }
    }
    for (const w of this.waiters.splice(0)) w();
  }

  /** 使える要約器を順に試し、最初に成功したものを採る。 */
  private async trySummarizers(input: SummaryInput): Promise<Picked | { tried: Attempt[] }> {
    const tried: Attempt[] = [];
    for (const s of this.deps.summarizers()) {
      if (!(await s.available(input))) { tried.push({ id: s.id, message: render(this.language(), UNAVAILABLE) }); continue; }
      const t = this.now();
      try {
        const out = await s.summarize(input);
        return { id: s.id, ms: this.now() - t, out };
      } catch (e) {
        tried.push({ id: s.id, message: errorText(this.language(), e) });
      }
    }
    return { tried };
  }

  /**
   * 要約が添えた状態の提案を、セッションの候補として書く。
   * 書くのは、状態も提案も無いときだけである。却下済みは proposeSessionState が rejected_before で断る。
   * 動いているセッションには書かない。止まっているかは書く直前に見直す。
   * run を止めた直後は生存のキャッシュが「生きている」と出るが、要約には数秒以上かかるので、書くころには落ち着いている。
   * 戻る日は書くときのローカルの暦から数える。
   * 提案の検査で落ちても要約は失敗にしない。要約が本筋で、提案は添え物だからである。
   */
  private proposeFrom(sessionId: string, p: SummaryProposal | undefined): void {
    if (!p || this.isLive(sessionId)) return;
    // 日付の無い Paused の提案は書かない（2026-11-30）。
    if (p.status === 'paused' && p.returnInDays === null) return;
    const cur = getSessionState(this.deps.db, sessionId);
    if (cur && (cur.status !== null || cur.candidate !== null)) return;
    const now = this.now();
    try {
      proposeSessionState(this.deps.db, this.deps.deviceId, sessionId, {
        status: p.status,
        note: p.note,
        returnOn: p.status === 'paused' && p.returnInDays !== null ? addDays(localDate(now), p.returnInDays) : null,
        // Paused は時刻が必須（2026-12-01）。事後の要約は日数しか持たないので、その日の朝 9 時を置く。動きは既定の resume で、利用者が確定の画面で選び直せる。
        returnTime: p.status === 'paused' ? '09:00' : null,
        source: 'post_hoc',
        now,
      });
    } catch (e) {
      if (!(e instanceof StateInputError)) throw e;
      console.error(`[summary] 状態の提案を書けませんでした: ${e.message}`);
    }
  }

  private async summarizeOne(sessionId: string): Promise<void> {
    const input = buildSummaryInput(this.deps.db, sessionId, this.isLive(sessionId), this.language());
    if (!input) throw new MessageError(msg('summary.error.noTranscript'));
    const r = await this.trySummarizers(input);
    if ('tried' in r) throw new MessageError(r.tried.at(-1)?.message ?? msg('summary.error.noEngine'));
    upsertShared(this.deps.db, 'session_summaries', {
      session_id: sessionId,
      title: r.out.title,
      one_liner: r.out.oneLiner,
      body: r.out.body,
      state: r.out.state,
      next_steps: JSON.stringify(r.out.nextSteps),
      source: 'post_hoc',
      source_id: r.id,
      source_model: r.out.model ?? null,
      based_on_turns: input.turns,
    }, this.deps.deviceId, 'session_id');
    this.proposeFrom(sessionId, r.out.proposal);
    // 書いた行（要約と、状態の提案）の session.upsert は、配る層（events/publisher.ts）が配る。
    // ここでは組まない。以前はここで端末の ID を渡さずに組んでいて、他端末のロックの無い行が配られていた。
    this.emit({ type: 'summary.updated', sessionId });
  }

  /** Settings の「要約器を試す」。決め打ちの入力を投げ、DB には書かない。 */
  async test(input: SummaryInput = cannedInput(this.language())): Promise<SummarizerTestDto> {
    const r = await this.trySummarizers({ ...input, language: input.language ?? this.language() });
    if ('tried' in r) return { ok: false, tried: r.tried };
    return {
      ok: true,
      id: r.id,
      ms: r.ms,
      summary: { title: r.out.title, oneLiner: r.out.oneLiner, body: r.out.body, state: r.out.state, nextSteps: r.out.nextSteps, source: 'post_hoc', sourceId: r.id, sourceModel: r.out.model ?? null, basedOnTurns: input.turns },
    };
  }
}
