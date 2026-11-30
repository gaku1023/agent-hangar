import { randomUUID } from 'node:crypto';
import { t, type HeldAskDto, type HeldQuestion, type Language } from '@agent-hangar/shared';
import { onRowChange } from '../db/notify.ts';
import type { Db } from '../db/open.ts';
import { softDeleteShared, upsertShared } from '../db/shared.ts';
import { heldQuestions } from '../provider/claude-code/hooks/deferAsk.ts';

/**
 * 推奨の案で仮に進めた質問（AskUserQuestion）の記録と、見直し（2026-11-30）。
 *
 * 記録する契機は 2 つある。
 * - 「任せる」で、待っていた質問を defer で進めたとき（by: away。asks/away.ts の onHeld）。
 * - 利用者が選択肢「あとで決める」を選び、PostToolUse の hook で推奨の案を伝えたとき（by: later。mcp/app.ts）。
 * 1 回の呼び出しが 1 行で、共有表 held_asks に書き、2 台に出す（db/migrations.ts の版 78）。
 * 利用者が「このままにする」（keep）か「変える」（change）を押すまで残し、その会話を Done にするか削除したら消す。
 * 変える（change）は、変えた問いの答えを会話へ文で送る。この PC の会話は peer chat のホストの local.send、別の PC の会話はその PC へ peer chat の send で送る。
 * どちらも、会話が作業中ならターンが空くまで元の PC のキューが預かる（peer/chat/queue.ts）。
 * 画面へは held.changed で、いまの全件を配る。降りてきた共有行の変化でも配る。
 */

export type HeldSendResult = { ok: true } | { ok: false; reason: string };
export type HeldPorts = {
  /** この PC の会話へ文を送る（peer/chat/host.ts の local.send）。 */
  sendLocal(sessionId: string, text: string): Promise<HeldSendResult>;
  /** 別の PC の会話へ文を送る（peer chat の send）。 */
  sendRemote(sessionId: string, text: string): Promise<HeldSendResult>;
};

export type HeldDeps = {
  db: Db;
  deviceId: string;
  now?: () => number;
  language: () => Language;
  /** 質問の直前に会話が書いた説明。取れなければ null。 */
  contextOf?: (sessionId: string) => string | null;
  /** held.changed の配り口。 */
  broadcast?: (held: HeldAskDto[]) => void;
};

export type HeldChangeResult = { ok: true } | { ok: false; reason: 'unknown' | 'bad-answers' | 'send-failed'; detail?: string };

type Row = { id: string; session_id: string; device_id: string; questions: string; context: string | null; reason: string; at: number };

/** 会話が生きている（削除もごみ箱も Done もない）。 */
const ALIVE = `exists (select 1 from sessions s where s.id = h.session_id and s.deleted_at is null)
  and not exists (select 1 from session_states st where st.session_id = h.session_id and st.deleted_at is null and (st.status in ('done', 'archived') or st.trashed_at is not null))`;
/** 会話が終わった（削除かごみ箱か Done）。 */
const GONE = `exists (select 1 from sessions s where s.id = h.session_id and s.deleted_at is not null)
  or exists (select 1 from session_states st where st.session_id = h.session_id and st.deleted_at is null and (st.status in ('done', 'archived') or st.trashed_at is not null))`;

const CONTEXT_MAX = 2000;

export class HeldAsks {
  private ports: HeldPorts | null = null;
  private lastSent: string | null = null;

  constructor(private readonly d: HeldDeps) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  /** 会話へ送る口を渡す（ホストは配るより後に組まれるので、組んだあとに渡す）。 */
  setPorts(p: HeldPorts): void {
    this.ports = p;
  }

  /** 仮に進めた質問を 1 行書く。質問の形が合わなければ書かず null。answers は「あとで決める」を選んだ呼び出しの、問いごとの答え。 */
  record(input: { sessionId: string; toolInput: unknown; answers?: Record<string, unknown>; by: 'later' | 'away'; id?: string }): HeldAskDto | null {
    const questions = heldQuestions(input.toolInput, input.answers);
    if (questions.length === 0) return null;
    let context: string | null = null;
    try { context = this.d.contextOf?.(input.sessionId) ?? null; } catch { context = null; }
    if (context !== null) context = context.length > CONTEXT_MAX ? context.slice(0, CONTEXT_MAX) : context;
    const dto: HeldAskDto = { id: input.id ?? randomUUID(), sessionId: input.sessionId, deviceId: this.d.deviceId, questions, context, by: input.by, at: this.now() };
    upsertShared(this.d.db, 'held_asks', { id: dto.id, session_id: dto.sessionId, device_id: dto.deviceId, questions: JSON.stringify(questions), context, reason: dto.by, at: dto.at, deleted_at: null }, this.d.deviceId);
    this.emit();
    return dto;
  }

  /** 全件（生きている会話の分だけ。仮に進めた時刻の古い順）。 */
  list(): HeldAskDto[] {
    const rows = this.d.db.prepare(`select h.id, h.session_id, h.device_id, h.questions, h.context, h.reason, h.at from held_asks h where h.deleted_at is null and ${ALIVE} order by h.at, h.id`).all() as Row[];
    const out: HeldAskDto[] = [];
    for (const r of rows) {
      const dto = toDto(r);
      if (dto) out.push(dto);
    }
    return out;
  }

  private row(id: string): Row | undefined {
    return this.d.db.prepare('select id, session_id, device_id, questions, context, reason, at from held_asks where id = ? and deleted_at is null').get(id) as Row | undefined;
  }

  /** 「このままにする」。行を消す（共有表からも消える）。無ければ false。 */
  keep(id: string): boolean {
    if (!this.row(id)) return false;
    softDeleteShared(this.d.db, 'held_asks', id, this.d.deviceId);
    this.emit();
    return true;
  }

  /**
   * 「変える」。answers は問いごとの新しい label（questions と同じ順）。
   * 変えた問いが無ければ、送らずに消す（keep と同じ）。送れなければ行を残す。
   */
  async change(id: string, answers: string[]): Promise<HeldChangeResult> {
    const row = this.row(id);
    const dto = row ? toDto(row) : null;
    if (!row || !dto) return { ok: false, reason: 'unknown' };
    if (answers.length !== dto.questions.length || answers.some((a, i) => !dto.questions[i]!.options.some((o) => o.label === a))) return { ok: false, reason: 'bad-answers' };
    const language = this.d.language();
    const lines: string[] = [];
    dto.questions.forEach((q, i) => {
      if (q.chosen === null || answers[i] !== q.chosen) lines.push(t(language, 'mcp.held.changeOne', { question: q.question, label: answers[i]! }));
    });
    if (lines.length === 0) { this.keep(id); return { ok: true }; }
    const text = [...lines, t(language, 'mcp.held.changeTail')].join(language === 'ja' ? '' : ' ');
    const send = row.device_id === this.d.deviceId ? this.ports?.sendLocal : this.ports?.sendRemote;
    if (!send) return { ok: false, reason: 'send-failed', detail: 'no-port' };
    let r: HeldSendResult;
    try {
      r = await send(dto.sessionId, text);
    } catch (e) {
      return { ok: false, reason: 'send-failed', detail: e instanceof Error ? e.constructor.name : 'error' };
    }
    if (!r.ok) return { ok: false, reason: 'send-failed', detail: r.reason };
    this.keep(id);
    return { ok: true };
  }

  /** 終わった会話（Done・削除・ごみ箱）のこの PC の行を消す。 */
  private purge(): void {
    const rows = this.d.db.prepare(`select h.id from held_asks h where h.deleted_at is null and h.device_id = ? and (${GONE})`).all(this.d.deviceId) as { id: string }[];
    for (const r of rows) softDeleteShared(this.d.db, 'held_asks', r.id, this.d.deviceId);
  }

  private hasRows(): boolean {
    return this.d.db.prepare('select 1 from held_asks where deleted_at is null limit 1').get() !== undefined;
  }

  /** 全件が前に配ったものと同じなら配らない。 */
  private emit(): void {
    const list = this.list();
    const key = JSON.stringify(list);
    if (key === this.lastSent) return;
    this.lastSent = key;
    this.d.broadcast?.(list);
  }

  /** 行の変化を聞く。共有行の変化（降りてきた分も）で配り直し、会話が終わったら消す。戻り値を呼ぶと外す。 */
  start(): () => void {
    this.lastSent = JSON.stringify(this.list());
    return onRowChange((c) => {
      if (c.db !== this.d.db) return;
      try {
        if (c.table === 'held_asks') this.emit();
        else if ((c.table === 'sessions' || c.table === 'session_states') && this.hasRows()) { this.purge(); this.emit(); }
      } catch (e) {
        console.error('[held] could not follow a change', e instanceof Error ? e.constructor.name : typeof e);
      }
    });
  }
}

function toDto(r: Row): HeldAskDto | null {
  try {
    const q = JSON.parse(r.questions) as unknown;
    if (!Array.isArray(q) || q.length === 0) return null;
    return { id: r.id, sessionId: r.session_id, deviceId: r.device_id, questions: q as HeldQuestion[], context: r.context, by: r.reason === 'later' ? 'later' : 'away', at: r.at };
  } catch {
    return null;
  }
}
