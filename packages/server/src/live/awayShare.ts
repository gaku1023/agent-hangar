import type { Db } from '../db/open.ts';
import { onRowChange } from '../db/notify.ts';
import { upsertShared } from '../db/shared.ts';
import type { DeviceInfo } from '../config/paths.ts';
import type { AwayState } from '../asks/away.ts';

/**
 * 「任せる」の点灯と消灯を 2 台で共有する（2026-11-30）。
 *
 * この PC で点灯・消灯が変わったら（AwayState の onToggle）、devices のこの PC の行の away_on と away_at（変わった時刻）に急ぎで書く（db/shared.ts の isUrgentWrite）。
 * ほかの PC の行の away_at が、この PC の最後の変化（AwayState.changedAt）より新しければ、その点灯・消灯をこの PC に当てる。新しい変化が勝つ。
 * 当てた変化は書き戻さない。輪の時間（deferAt）は PC ごとに数えるので共有しない。
 * 取り残しを避けるため、AWAY_SHARE_STALE_MS より古い点灯の行は当てない（終了した PC の行が残る）。消灯は古くても当てる。
 * devices の列を足しただけなので、列を知らない古い版の PC は取り込みで捨てる。
 */
export const AWAY_SHARE_STALE_MS = 12 * 3_600_000;

export type AwayShareDeps = {
  db: Db;
  device: DeviceInfo;
  away: Pick<AwayState, 'applyRemote' | 'changedAt'>;
  now?: () => number;
};

export class AwayShare {
  constructor(private readonly deps: AwayShareDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** この PC の変化を書く。 */
  publish(on: boolean, at: number): void {
    const d = this.deps.device;
    const row = this.deps.db.prepare('select * from devices where id = ?').get(d.id) as Record<string, unknown> | undefined;
    upsertShared(this.deps.db, 'devices', { ...(row ?? {}), id: d.id, name: d.name, platform: d.platform, away_on: on ? 1 : 0, away_at: at, deleted_at: null }, d.id, 'id', at);
  }

  /** ほかの PC の行で、いちばん新しい変化をこの PC に当てる。 */
  pull(): void {
    const r = this.deps.db.prepare('select away_on, away_at from devices where id != ? and deleted_at is null and away_at is not null order by away_at desc limit 1').get(this.deps.device.id) as { away_on: number | null; away_at: number } | undefined;
    if (!r) return;
    const on = r.away_on === 1;
    if (on && this.now() - r.away_at > AWAY_SHARE_STALE_MS) return;
    this.deps.away.applyRemote(on, r.away_at);
  }

  /** 起動時に引き、同期で devices の行が降りてくるたびに引き直す。戻り値を呼ぶと外す。 */
  start(): () => void {
    const run = () => { try { this.pull(); } catch (e) { console.error('[away] could not apply the other PC', e instanceof Error ? e.constructor.name : typeof e); } };
    const offRow = onRowChange((c) => { if (c.db === this.deps.db && c.table === 'devices' && c.origin === 'apply') run(); });
    run();
    return offRow;
  }
}
