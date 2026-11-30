import type { RamItem, RamSnapshot } from '@agent-hangar/shared';

export type RamStoppers = {
  /** 翻訳のサーバを止める。使用中になっていて止められなければ false。 */
  translate: () => Promise<boolean | void>;
  voice: () => Promise<boolean | void>;
  /** LM Studio の instance を外し、記録から消す。 */
  lmstudio: (instanceId: string) => Promise<boolean | void>;
};

export type RamServiceDeps = {
  collect: () => Promise<RamItem[]>;
  physicalBytes: () => number;
  limitBytes: () => number | null;
  now: () => number;
  stoppers: RamStoppers;
};

export type RamStopResult = { ok: true; snapshot: RamSnapshot } | { ok: false; reason: 'missing' | 'conflict' };

/** RAM の使用量の読み取りと、hangar のものを手で止める口（docs/design.md「RAM」）。 */
export class RamService {
  constructor(private readonly deps: RamServiceDeps) {}

  async snapshot(): Promise<RamSnapshot> {
    const items = await this.deps.collect();
    return { physicalBytes: this.deps.physicalBytes(), limitBytes: this.deps.limitBytes(), items, at: this.deps.now() };
  }

  /** 止めてよいのは、hangar のもので使用中でないものだけ。測り直した直後の状態で決める。 */
  async stop(id: string): Promise<RamStopResult> {
    const item = (await this.deps.collect()).find((i) => i.id === id);
    if (!item) return { ok: false, reason: 'missing' };
    if (!item.owned || item.busy) return { ok: false, reason: 'conflict' };
    const s = this.deps.stoppers;
    const done = item.kind === 'translate' ? await s.translate() : item.kind === 'voice' ? await s.voice() : item.kind === 'lmstudio' ? await s.lmstudio(id.slice('lmstudio:'.length)) : false;
    if (done === false) return { ok: false, reason: 'conflict' };
    return { ok: true, snapshot: await this.snapshot() };
  }
}
