import type { ScheduleRunResult, ScheduleTarget } from '@agent-hangar/shared';
import type { Db } from '../db/open.ts';
import { MessageError } from '../i18n/message.ts';
import { addRun, advance, dropUnsentRuns, dueRows, finishRun, hasRunning, runningRuns, scheduleRow, setRunSession, settleOnce, specOf, targetOf, type ScheduleRow } from './store.ts';
import { latestDue } from './timing.ts';

/** 見直す間隔。時刻の精度はこの長さで足りる。PC が眠ってから覚めたときも、次の見直しで流れる。 */
const TICK_MS = 15_000;

/** 会話に渡らなかった 1 回だけの予定を試し直す間隔と、予定の時刻からの期限（2026-12-28 に利用者と決めた）。 */
const RETRY_EVERY_MS = 60_000;
const RETRY_FOR_MS = 60 * 60_000;
/** 送る前に断ったことが確かな理由。ほかの失敗は、送った後かもしれないので試し直さない。 */
const NOT_SENT: ReadonlySet<string> = new Set(['mcp.sendToSession.inputBusy', 'mcp.sendToSession.askOpen']);
const notSent = (e: unknown): boolean => e instanceof MessageError && e.text !== null && NOT_SENT.has(e.text.key);

export type ScheduleOutcome = { result: Exclude<ScheduleRunResult, 'running' | 'skipped'>; error?: string };

export type RunnerDeps = {
  db: Db;
  deviceId: string;
  now(): number;
  /** 会話を生成する、または既存の会話へ送る。既存の会話が動いていて送れなければ 'busy'。 */
  /** plannedAt はこの回の予定の時刻。遅れて走っても、worktree の名前はこの時刻で付ける。 */
  launch(s: { id: string; prompt: string; target: ScheduleTarget; plannedAt: number }): Promise<{ sessionId: string } | 'busy'>;
  /** その会話のターンが終わるか、入力待ちになるまで待つ。 */
  wait(sessionId: string): Promise<ScheduleOutcome>;
};

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * 時刻が来た予定を流す（#549）。
 * 閉じていた間や眠っていた間の回は積まず、最新の 1 回だけ流す。前の回が動いていれば飛ばす。
 * 「動いている」の正は schedule_runs の running の行で、再起動した後は resumeRunning が待ち直す。
 */
export class ScheduleRunner {
  private timer: ReturnType<typeof setInterval> | null = null;
  constructor(private readonly d: RunnerDeps) {}

  start(): void {
    this.resumeRunning();
    this.tick();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  tick(): void {
    const now = this.d.now();
    for (const r of dueRows(this.d.db, this.d.deviceId, now)) {
      const spec = specOf(r);
      const planned = latestDue(spec, now, r.anchor_at) ?? r.next_at!;
      if (hasRunning(this.d.db, r.id)) {
        // 1 回だけの予定は、飛ばすと二度と流れない。前の回（今すぐ実行）が終わるまで待つ。
        if (spec.kind === 'once') continue;
        addRun(this.d.db, { scheduleId: r.id, plannedAt: planned, now, result: 'skipped' });
        advance(this.d.db, r, now);
        continue;
      }
      // 1 回だけの予定は、渡ったかどうかが決まってから止める（fire の settleOnce）。それまでは running の行が二重の起動を防ぐ。
      if (spec.kind !== 'once') advance(this.d.db, r, now);
      this.fire(r, planned, true);
    }
  }

  /** 今すぐ実行。次の時刻は変えない。 */
  runNow(id: string): 'started' | 'busy' | 'missing' {
    const r = scheduleRow(this.d.db, id);
    if (!r || r.device_id !== this.d.deviceId) return 'missing';
    if (hasRunning(this.d.db, id)) return 'busy';
    const now = this.d.now();
    this.fire(r, now, false);
    return 'started';
  }

  /** 再起動する前から動いていた回を待ち直す。会話が決まる前に落ちた回は、もう待てない。 */
  resumeRunning(): void {
    for (const r of runningRuns(this.d.db, this.d.deviceId)) {
      // 送ったかどうか分からないまま終わった 1 回だけの予定は、二重に送らないように止める。
      settleOnce(this.d.db, r.schedule_id, this.d.now(), null);
      if (r.session_id === null) finishRun(this.d.db, r.id, { now: this.d.now(), result: 'failed' });
      else void this.watch(r.id, r.session_id);
    }
  }

  /** due は時刻が来て流す回。今すぐ実行の回は、渡らなくても予定の止め方を変えない。 */
  private fire(r: ScheduleRow, planned: number, due: boolean): void {
    const { db, now } = this.d;
    // 渡らなかったときの次の時刻。期限を過ぎるなら null で、止める。
    const unsent = () => { if (due) settleOnce(db, r.id, now(), now() + RETRY_EVERY_MS <= planned + RETRY_FOR_MS ? now() + RETRY_EVERY_MS : null); };
    dropUnsentRuns(db, r.id, planned);
    // 行を先に書く。起動を待つ間に次の見直しが来ても、動いているものとして飛ばす。
    const runId = addRun(db, { scheduleId: r.id, plannedAt: planned, now: now(), result: 'running' });
    void (async () => {
      try {
        const got = await this.d.launch({ id: r.id, prompt: r.prompt, target: targetOf(r), plannedAt: planned });
        if (got === 'busy') { unsent(); finishRun(db, runId, { now: now(), result: 'skipped' }); return; }
        setRunSession(db, runId, got.sessionId);
        settleOnce(db, r.id, now(), null);
        await this.watch(runId, got.sessionId);
      } catch (e) {
        if (notSent(e)) unsent();
        else if (due) settleOnce(db, r.id, now(), null);
        finishRun(db, runId, { now: now(), result: 'failed', error: errText(e) });
      }
    })();
  }

  private async watch(runId: string, sessionId: string): Promise<void> {
    const { db, now } = this.d;
    try {
      const o = await this.d.wait(sessionId);
      finishRun(db, runId, { now: now(), result: o.result, ...(o.error ? { error: o.error } : {}) });
    } catch (e) {
      finishRun(db, runId, { now: now(), result: 'failed', error: errText(e) });
    }
  }
}
