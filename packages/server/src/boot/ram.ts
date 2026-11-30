import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ramLimitBytesOf } from '@agent-hangar/shared';
import { findInDirs, knownDirs, splitPathEnv } from '../platform/exec.ts';
import { spawnRunAsync } from '../platform/proc.ts';
import { LmStudio } from '../provider/opencode/localModels/lmstudio.ts';
import { readLedger, writeLedger } from '../provider/opencode/localModels/prepare.ts';
import type { IdleUnloadWatch } from '../provider/opencode/localModels/idleUnload.ts';
import type { PlamoTranslator } from '../translate/plamo.ts';
import type { VoiceService } from '../voice/service.ts';
import { collectRamItems } from '../ram/collector.ts';
import { RamService } from '../ram/service.ts';

/** `lms` の場所。LM Studio が入れる `~/.lmstudio/bin` を先に見る。無ければ null。 */
export function findLms(env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): string | null {
  return findInDirs('lms', [path.join(homeDir, '.lmstudio', 'bin'), ...splitPathEnv(env.PATH), ...knownDirs()]);
}

const readFileOrNull = (p: string): string | null => {
  try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
};

/**
 * RAM の使用量を集める部品と、手で止める口（docs/design.md「RAM」）。
 * 翻訳と音声は、それぞれのサービスが持つ pid・最後に使った時刻・使用中を読む。LM Studio の項目は、hangar が載せた記録（home の opencode/local-models.json）と突き合わせる。
 */
export function bootRam(p: {
  home: string;
  settings: () => { ramLimitGb?: number | null };
  translator: Pick<PlamoTranslator, 'ramInfo' | 'stopForRam'>;
  voice: Pick<VoiceService, 'ramInfo' | 'stopForRam'>;
  isSessionRunning: (hangarSessionId: string) => boolean;
  idleUnload?: Pick<IdleUnloadWatch, 'lastUsedAt'>;
}): RamService {
  const run = spawnRunAsync(10_000);
  const physical = (): number => os.totalmem();
  return new RamService({
    collect: () => collectRamItems({
      platform: process.platform,
      run,
      readFile: readFileOrNull,
      lmsBin: () => findLms(),
      translate: () => p.translator.ramInfo(),
      voice: () => p.voice.ramInfo(),
      ledger: () => readLedger(p.home),
      isSessionRunning: p.isSessionRunning,
      lmLastUsed: (e) => p.idleUnload?.lastUsedAt(e) ?? null,
      now: () => Date.now(),
    }),
    physicalBytes: physical,
    limitBytes: () => ramLimitBytesOf(p.settings(), physical()),
    now: () => Date.now(),
    stoppers: {
      translate: async () => p.translator.stopForRam(),
      voice: () => p.voice.stopForRam(),
      lmstudio: async (instanceId) => {
        const entry = readLedger(p.home).find((e) => e.instanceId === instanceId);
        if (!entry) return false;
        await new LmStudio(entry.origin).unload(instanceId);
        // 外す間に書かれた記録を落とさないよう、読み直して 1 件だけ消す。
        writeLedger(p.home, readLedger(p.home).filter((e) => !(e.origin === entry.origin && e.instanceId === instanceId)));
        return true;
      },
    },
  });
}
