import { limitKindText, limitReset, newId, resetAtText, turnPhaseOf, type LimitKind, type LimitResumeBatchDto, type LiveSessionDto, type OsNoticeDto, type SessionDto, type Translate } from '@agent-hangar/shared';
import { touchRow } from '../db/notify.ts';
import type { Db } from '../db/open.ts';
import { getSession } from '../db/queries.ts';
import type { GetLanguage } from '../i18n/language.ts';
import { translatorOf } from '../i18n/message.ts';
import { noteTurnStart } from '../mcp/waitTool.ts';

/**
 * 使用制限のリセットの後の自動の続き（docs/design.md「止まっている理由（許可待ちと使用制限）」）。
 *
 * Claude Code の会話が使用制限で止まり、リセットから猶予を過ぎても続かなかった（SessionLimitDto の reset が真）とき、
 * hangar が `[hangar]` で始まる続きの指示を 1 回だけ送る。
 * 判定はメモリの印ではなく DB の状態で行う（session_limits の auto_sent_at と auto_failed_at）。
 * そのため、スリープ明けや hangar の再起動の後でも、reset が真で印の無い行には送る。
 *
 * 対象は、この PC で実行中の Claude Code の会話のうち、Active（Done、Archived、Paused でない）で、idle で、入力欄が空のものである。ミュート中も含む。
 * Codex と opencode は使用制限を検知しないので行が無く、別の PC の会話は実行中の一覧に無いので、どちらも対象にならない。
 *
 * 全部に同時に送る。ただし親子（session_spawns）があるときは、葉から根へ（孫、子、親の順）段ごとに数秒ずつずらし、
 * 親の文には同じ巡で送った子の名前を足す（親が子へ送り直さず、wait_for_session で待つように）。
 * 統括そのものには、hangar の文の経路（boot/orchestratorInput.ts の sendEvent）で送る。
 *
 * 送れなかった（入力欄が空でない、送信が投げた、統括の経路が断った）とき、送った後 60 秒動き出さないとき、
 * 送った後にまた使用制限に当たったときは、行に auto_failed_at を付け、今までどおり「リセット済み」の通知を出す。
 * 送った会話は、1 回の巡回ごと、枠ごとに 1 つの束にまとめ、OS の通知を 1 件出し、画面へ束を配る（閉じるまで残す）。
 */

/** 親子の段の間の長さ。子が先に動き出してから親が動くようにする。 */
export const LIMIT_RESUME_STAGGER_MS = 3_000;
/** 送った後、動き出すのを待つ長さ。過ぎても動かなければリセット済みの通知へ戻す。 */
export const LIMIT_RESUME_WATCH_MS = 60_000;
/** 閉じていない束の上限。超えたら古いものから捨てる。 */
const MAX_BATCHES = 20;
/** 親子をたどる深さの上限（輪になった行で回り続けないため）。 */
const MAX_DEPTH = 8;
/** 文に入れる会話の名前の長さの上限。 */
const NAME_MAX = 80;

export type LimitResumeDeps = {
  db: Db;
  deviceId: string;
  /** この PC の実行中の一覧。 */
  live: () => LiveSessionDto[];
  language: GetLanguage;
  /** 設定の limitAutoResume。偽の間は送らない（送った後の見届けは続ける）。 */
  enabled: () => boolean;
  now?: () => number;
  /** その会話の入力欄が空か（画面を取り込んで見る）。run が無ければ偽。 */
  inputEmpty(sessionId: string): Promise<boolean>;
  /** その会話の画面へ貼って Enter を押す。run が無ければ投げる。 */
  send(sessionId: string, text: string): Promise<void>;
  /** 統括の設定（orchestratorOf で読んだもの）。 */
  orchestrator(): { enabled: boolean; sessionId: string | null };
  /** OS の通知の並び（sessions/stopNotices.ts の OsNoticeFeed）。 */
  feed: { push(n: Omit<OsNoticeDto, 'seq'>): void };
  /** 束が増えたとき、閉じたときに、閉じていない束の全部（古い順）を渡す。画面へ配る。 */
  onBatches(batches: LimitResumeBatchDto[]): void;
  sleep?: (ms: number) => Promise<void>;
  staggerMs?: number;
  watchMs?: number;
};

type Row = { session_id: string; psid: string; kind: LimitKind; resets_at: number; auto: number; hit_at: number; auto_sent_at: number | null; auto_failed_at: number | null };
type Candidate = Row & { session: SessionDto; parentId: string | null; depth: number };
type Pending = { psid: string; sentAt: number; hitAt: number; sawBusy: boolean };

const oneLine = (s: string): string => {
  const t = s.replace(/[\r\n\t]+/g, ' ').trim();
  return t.length > NAME_MAX ? `${t.slice(0, NAME_MAX)}…` : t;
};

export class LimitAutoResume {
  private readonly tr: Translate;
  private pending = new Map<string, Pending>();
  /** 見届けを終えて動き出したと分かった行（会話の id と hit_at）。再起動の後の戻しの判定から除く。 */
  private settled = new Set<string>();
  private list: LimitResumeBatchDto[] = [];
  private running = false;
  private orchestratorSend: ((sessionId: string, text: string) => Promise<boolean>) | null = null;

  constructor(private readonly deps: LimitResumeDeps) {
    this.tr = translatorOf(deps.language);
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }

  /** 統括へ出来事の経路で送る口を結ぶ。統括の送り込みは後で組むので、組んだところで結ぶ。null で外す。結ぶ前は統括へは送らない（リセット済みの通知へ戻す）。 */
  bindOrchestrator(send: ((sessionId: string, text: string) => Promise<boolean>) | null): void {
    this.orchestratorSend = send;
  }

  /** 閉じていない束（古い順）。 */
  batches(): LimitResumeBatchDto[] {
    return this.list.map((b) => ({ ...b, sessions: [...b.sessions] }));
  }

  /** 束を閉じる。在れば真。 */
  dismiss(id: string): boolean {
    const n = this.list.length;
    this.list = this.list.filter((b) => b.id !== id);
    if (this.list.length === n) return false;
    this.deps.onBatches(this.batches());
    return true;
  }

  /** 1 巡。送った後の見届けをし、設定が入りなら、reset が真で印の無い行へ送る。前の巡が終わっていなければ何もしない。 */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = this.now();
      const rows = this.rows();
      const liveOf = this.liveOf();
      this.watch(rows, liveOf, now);
      if (!this.deps.enabled()) return;
      const cands = this.candidates(rows, liveOf, now);
      if (cands.length > 0) await this.sendAll(cands);
    } finally {
      this.running = false;
    }
  }

  private rows(): Row[] {
    return this.deps.db.prepare(`select l.session_id, s.provider_session_id psid, l.kind, l.resets_at, l.auto, l.hit_at, l.auto_sent_at, l.auto_failed_at
      from session_limits l join sessions s on s.id = l.session_id and s.deleted_at is null and s.provider = 'claude-code'
      order by l.hit_at, l.session_id`).all() as Row[];
  }

  /** Claude Code の実行中の行（Claude のセッションの id から）。 */
  private liveOf(): Map<string, LiveSessionDto> {
    return new Map(this.deps.live().filter((l) => (l.agent ?? 'claude-code') === 'claude-code').map((l) => [l.sessionId, l]));
  }

  private session(id: string, now: number): SessionDto | null {
    return getSession(this.deps.db, this.deps.live(), id, { deviceId: this.deps.deviceId, now: () => now });
  }

  private nameOf(s: SessionDto | null): string {
    return oneLine(s?.name ?? '') || this.tr('common.label.noName');
  }

  /** 送った後の見届け。動き出したら終え、動かない、また当たった、のどちらかなら戻す。 */
  private watch(rows: Row[], liveOf: Map<string, LiveSessionDto>, now: number): void {
    const watchMs = this.deps.watchMs ?? LIMIT_RESUME_WATCH_MS;
    const rowOf = new Map(rows.map((r) => [r.session_id, r]));
    // この巡で見届けを終えた会話。下の再起動の後の判定で、読んだ時点の古い行から 2 度戻さないため。
    const handled = new Set<string>();
    for (const [id, p] of [...this.pending]) {
      handled.add(id);
      const l = liveOf.get(p.psid);
      if (l && turnPhaseOf(l) !== 'idle') p.sawBusy = true;
      const r = rowOf.get(id);
      // 送った後に新しく当たった行（索引は hit_at が変わると印を空に戻す）。同じ行の繰り返しにならないよう、新しい行にも印を付けて送らない。
      if (r && r.hit_at !== p.hitAt) {
        this.pending.delete(id);
        this.fail(id, r, now);
        continue;
      }
      if (now - p.sentAt < watchMs) continue;
      this.pending.delete(id);
      if (!p.sawBusy && r) this.fail(id, r, now);
      else this.settled.add(`${id}|${p.hitAt}`);
    }
    // 送った後に hangar が起動し直した場合。見届けの覚えは無いが、行が残っていれば、指示が本文に載らなかった（動き出さなかった）とみなす。
    for (const r of rows) {
      if (r.auto_sent_at === null || r.auto_failed_at !== null || handled.has(r.session_id) || this.pending.has(r.session_id) || this.settled.has(`${r.session_id}|${r.hit_at}`)) continue;
      if (now - r.auto_sent_at >= watchMs) this.fail(r.session_id, r, now);
    }
  }

  private candidates(rows: Row[], liveOf: Map<string, LiveSessionDto>, now: number): Candidate[] {
    const out: Candidate[] = [];
    for (const r of rows) {
      if (r.auto_sent_at !== null || r.auto_failed_at !== null || !limitReset(r.resets_at, now, r.auto === 1)) continue;
      const l = liveOf.get(r.psid);
      if (!l || turnPhaseOf(l) !== 'idle') continue;
      const s = this.session(r.session_id, now);
      // Done、Archived、Paused は対象にしない（区切りを付けたものは、自動の停止が止める）。
      if (!s || s.state?.status != null) continue;
      out.push({ ...r, session: s, parentId: this.parentOf(r.session_id), depth: 0 });
    }
    for (const c of out) c.depth = this.depthOf(c.session_id);
    return out;
  }

  private parentOf(id: string): string | null {
    const r = this.deps.db.prepare('select parent_id from session_spawns where session_id = ? and deleted_at is null').get(id) as { parent_id: string } | undefined;
    return r?.parent_id ?? null;
  }

  /** 親をたどった段の数（根が 0）。 */
  private depthOf(id: string): number {
    const seen = new Set([id]);
    let depth = 0;
    let cur = this.parentOf(id);
    while (cur !== null && !seen.has(cur) && depth < MAX_DEPTH) {
      seen.add(cur);
      depth += 1;
      cur = this.parentOf(cur);
    }
    return depth;
  }

  /** 葉から根へ、段ごとに送る。段の中は同時に送る。 */
  private async sendAll(cands: Candidate[]): Promise<void> {
    const levels = [...new Set(cands.map((c) => c.depth))].sort((a, b) => b - a);
    const sent = new Map<string, Candidate>();
    const order: Candidate[] = [];
    let first = true;
    for (const depth of levels) {
      if (!first) await (this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(this.deps.staggerMs ?? LIMIT_RESUME_STAGGER_MS);
      const level = cands.filter((c) => c.depth === depth);
      const results = await Promise.all(level.map(async (c) => ({ c, ok: await this.sendOne(c, [...sent.values()].filter((x) => x.parentId === c.session_id)) })));
      for (const { c, ok } of results) if (ok) { sent.set(c.session_id, c); order.push(c); }
      first = false;
    }
    if (order.length > 0) this.announce(order);
  }

  private async sendOne(c: Candidate, children: Candidate[]): Promise<boolean> {
    const now = this.now();
    // 段の間に状態が変わったかもしれない。行と実行中の一覧を読み直す。
    const r = this.deps.db.prepare('select hit_at, auto_sent_at, auto_failed_at from session_limits where session_id = ?').get(c.session_id) as Pick<Row, 'hit_at' | 'auto_sent_at' | 'auto_failed_at'> | undefined;
    if (!r || r.hit_at !== c.hit_at || r.auto_sent_at !== null || r.auto_failed_at !== null) return false;
    const l = this.liveOf().get(c.psid);
    if (!l || turnPhaseOf(l) !== 'idle') return false;
    const text = this.textOf(c, children, now);
    const o = this.deps.orchestrator();
    const isOrchestrator = o.enabled && o.sessionId === c.session_id;
    try {
      if (isOrchestrator) {
        // 統括は出来事の経路で送る。入力欄の確かめと送り込みの印（orchestrator/turnMark.ts）はその経路が行う。
        if (!this.orchestratorSend) { this.fail(c.session_id, c, now); return false; }
        this.markSent(c, now);
        if (!(await this.orchestratorSend(c.session_id, text))) { this.fail(c.session_id, c, now); return false; }
      } else {
        if (!(await this.deps.inputEmpty(c.session_id))) { this.fail(c.session_id, c, now); return false; }
        this.markSent(c, now);
        // 送る前に残す。親の wait_for_session が、前のターンの idle を終わりと読まないためである。
        noteTurnStart(this.deps.db, c.session_id, { at: now });
        await this.deps.send(c.session_id, text);
      }
    } catch (e) {
      console.error('[limit-resume] could not send', e instanceof Error ? e.message : e);
      this.fail(c.session_id, c, this.now());
      return false;
    }
    this.pending.set(c.session_id, { psid: c.psid, sentAt: now, hitAt: c.hit_at, sawBusy: false });
    return true;
  }

  private textOf(c: Candidate, children: Candidate[], now: number): string {
    const limit = c.kind === 'other' ? this.tr('stop.autoResume.limitOther') : this.tr('stop.autoResume.limit', { kind: limitKindText(this.tr, c.kind) });
    const time = resetAtText(this.tr, c.resets_at, now);
    if (children.length === 0) return this.tr('stop.autoResume.prompt', { limit, time });
    const names = children.map((x) => this.nameOf(x.session)).join(this.tr('common.list.separator'));
    return this.tr('stop.autoResume.promptParent', { limit, time, names });
  }

  private markSent(c: Pick<Row, 'session_id' | 'hit_at'>, now: number): void {
    this.deps.db.prepare('update session_limits set auto_sent_at = ? where session_id = ? and hit_at = ?').run(now, c.session_id, c.hit_at);
    touchRow(this.deps.db, 'sessions', c.session_id);
  }

  /** 送れなかった、または送ったのに動かなかった。行に印を付けてもう送らず、今までどおりリセット済みとして知らせる。 */
  private fail(id: string, r: Pick<Row, 'hit_at'>, now: number): void {
    this.deps.db.prepare('update session_limits set auto_failed_at = ? where session_id = ? and hit_at = ?').run(now, id, r.hit_at);
    touchRow(this.deps.db, 'sessions', id);
    const s = this.session(id, now);
    if (s) this.deps.feed.push({ kind: 'waiting', sessionId: s.id, title: this.nameOf(s), body: this.tr('stop.notify.reset'), bare: false });
  }

  /** 送った会話を枠ごとに 1 つの束にし、OS の通知を 1 件ずつ出して、画面へ配る。 */
  private announce(order: Candidate[]): void {
    const at = this.now();
    const kinds = [...new Set(order.map((c) => c.kind))];
    for (const kind of kinds) {
      const items = order.filter((c) => c.kind === kind);
      const batch: LimitResumeBatchDto = { id: newId(), kind, resetsAt: Math.max(...items.map((c) => c.resets_at)), at, sessions: items.map((c) => ({ id: c.session_id, name: c.session.name ?? null })) };
      this.list.push(batch);
      const title = kind === 'other' ? this.tr('stop.state.limit') : this.tr('stop.notify.autoResumeTitle', { kind: limitKindText(this.tr, kind) });
      const body = items.length === 1 ? this.tr('stop.notify.autoResumeOne', { name: this.nameOf(items[0]!.session) }) : this.tr('stop.notify.autoResumeMany', { n: items.length });
      this.deps.feed.push({ kind: 'limit', sessionId: items[0]!.session_id, title, body, bare: false });
    }
    if (this.list.length > MAX_BATCHES) this.list.splice(0, this.list.length - MAX_BATCHES);
    this.deps.onBatches(this.batches());
  }
}
