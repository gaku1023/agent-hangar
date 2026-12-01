import type { RamSnapshot } from '@agent-hangar/shared';

/**
 * 起動前の準備が RAM の上限を見るための口。RamService がそのまま入る。
 * 準備の部品は RamService より先に作るので、作った後で server.ts と boot/http.ts がここへ渡す。
 */
export type RamPort = {
  snapshot(): Promise<RamSnapshot>;
  stop(id: string): Promise<{ ok: boolean }>;
};

export const ramLink: {
  port: RamPort | null;
  /** 記録のモデルを最後に使った時刻（IdleUnloadWatch.lastUsedAt）。外す順に使う。 */
  lastUsedAt: ((e: { origin: string; instanceId: string }) => number | null) | null;
} = { port: null, lastUsedAt: null };
