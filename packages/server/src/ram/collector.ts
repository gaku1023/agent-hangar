import type { RamItem } from '@agent-hangar/shared';
import type { LedgerEntry } from '../provider/opencode/localModels/prepare.ts';
import type { LmModel } from '../provider/opencode/localModels/lmstudio.ts';
import { pidListeningOn, processBytes, type MeasureDeps } from './measure.ts';

/** 外のエンジン（hangar が起動しない）。待ち受けのポートから pid を引く。 */
export const RAM_ENGINES = [
  { id: 'engine:voicevox', name: 'VOICEVOX', port: 50021 },
  { id: 'engine:aivisspeech', name: 'AivisSpeech', port: 10101 },
] as const;

/** hangar が起動した子プロセスの見え方（翻訳のサーバ、hangar-voice）。起動していなければ null。 */
export type RamProc = { pid: number; lastUsedAt: number | null; busy: boolean };

export type RamCollectorDeps = MeasureDeps & {
  /** 見に行く LM Studio の宛先（origin）。記録の宛先と、既定の宛先。 */
  lmOrigins: () => string[];
  /** その宛先の LM Studio の REST（`/api/v1/models`）が返すモデルの一覧。LM Studio でなければ null。 */
  lmModels: (origin: string) => Promise<LmModel[] | null>;
  translate: () => RamProc | null;
  voice: () => RamProc | null;
  /** hangar が LM Studio に載せた記録（opencode/local-models.json）。 */
  ledger: () => LedgerEntry[];
  isSessionRunning: (hangarSessionId: string) => boolean;
  /** 記録のモデルを最後に使った時刻。分からなければ null。 */
  lmLastUsed: (e: LedgerEntry) => number | null;
  now: () => number;
};

/** 測れた項目を集める。測れないもの（居ない、コマンドが失敗した）は入れない。 */
export async function collectRamItems(d: RamCollectorDeps): Promise<RamItem[]> {
  const tasks: Promise<RamItem[]>[] = [];

  const owned = (id: string, kind: 'translate' | 'voice', name: string, p: RamProc | null) => {
    if (!p) return;
    tasks.push(processBytes(p.pid, d).then((bytes) => (bytes === null ? [] : [{ id, kind, name, source: 'Hangar', bytes, owned: true, busy: p.busy, lastUsedAt: p.lastUsedAt }])));
  };
  owned('translate', 'translate', 'plamo-translate', d.translate());
  owned('voice', 'voice', 'hangar-voice', d.voice());

  tasks.push(lmStudioItems(d));

  for (const e of RAM_ENGINES) {
    tasks.push((async () => {
      const pid = await pidListeningOn(e.port, d);
      if (pid === null) return [];
      const bytes = await processBytes(pid, d);
      return bytes === null ? [] : [{ id: e.id, kind: 'engine', name: e.name, source: e.name, bytes, owned: false, busy: false, lastUsedAt: null } satisfies RamItem];
    })());
  }

  return (await Promise.all(tasks)).flat();
}

/** LM Studio にロード中のインスタンス。大きさはモデルの size_bytes で、推論の子プロセスの量ではない。 */
async function lmStudioItems(d: RamCollectorDeps): Promise<RamItem[]> {
  const ledger = d.ledger();
  const out = new Map<string, RamItem>();
  const lists = await Promise.all(d.lmOrigins().map((o) => d.lmModels(o).catch(() => null)));
  for (const models of lists) {
    for (const m of models ?? []) {
      if (m.sizeBytes === null) continue;
      for (const x of m.instances) {
        const id = `lmstudio:${x.id}`;
        if (out.has(id)) continue;
        const mine = ledger.find((e) => e.instanceId === x.id);
        out.set(id, {
          id,
          kind: 'lmstudio',
          name: m.key,
          source: 'LM Studio',
          bytes: m.sizeBytes,
          owned: mine !== undefined,
          busy: mine !== undefined && mine.sessions.some((s) => d.isSessionRunning(s)),
          lastUsedAt: mine ? d.lmLastUsed(mine) : null,
        });
      }
    }
  }
  return [...out.values()];
}
