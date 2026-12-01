import type { RamSnapshot } from '@agent-hangar/shared';
import { pickEvictionsBestEffort } from './evictions.ts';

/** 動作中の見回りの間隔（docs/design.md「RAM」）。 */
export const RAM_WATCH_POLL_MS = 30_000;

export type RamWatchDeps = {
  service: {
    snapshot(): Promise<RamSnapshot>;
    stop(id: string): Promise<{ ok: boolean }>;
  };
  log?: (line: string) => void;
};

/**
 * 動作中の監視。30 秒ごとに測り、上限があって合計が超えていれば、使用中でない hangar のものを古い順に止める。
 * 全部止めても収まらないときも、止められる分は止める。上限なしなら何もしない。
 */
export class RamWatch {
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;

  constructor(private readonly deps: RamWatchDeps) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, RAM_WATCH_POLL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 1 回の見回り。失敗しても投げず、次に回す。 */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const snap = await this.deps.service.snapshot();
      if (snap.limitBytes === null) return;
      for (const it of pickEvictionsBestEffort(snap.items, snap.limitBytes)) {
        this.deps.log?.(`[ram] stopping ${it.id} to fit the limit`);
        await this.deps.service.stop(it.id);
      }
    } catch (e) {
      (this.deps.log ?? console.warn)(`[ram] ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.busy = false;
    }
  }
}
