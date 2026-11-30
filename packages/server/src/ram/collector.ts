import type { RamItem } from '@agent-hangar/shared';
import type { LedgerEntry } from '../provider/opencode/localModels/prepare.ts';
import { parseLmsPs, pidListeningOn, processBytes, type MeasureDeps } from './measure.ts';

/** 外のエンジン（hangar が起動しない）。待ち受けのポートから pid を引く。 */
export const RAM_ENGINES = [
  { id: 'engine:voicevox', name: 'VOICEVOX', port: 50021 },
  { id: 'engine:aivisspeech', name: 'AivisSpeech', port: 10101 },
] as const;

/** hangar が起動した子プロセスの見え方（翻訳のサーバ、hangar-voice）。起動していなければ null。 */
export type RamProc = { pid: number; lastUsedAt: number | null; busy: boolean };

export type RamCollectorDeps = MeasureDeps & {
  /** `lms` の場所。無ければ null（LM Studio の行は出さない）。 */
  lmsBin: () => string | null;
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

/** LM Studio の載っているモデル。大きさは lms の値で、推論の子プロセスの量ではない。 */
async function lmStudioItems(d: RamCollectorDeps): Promise<RamItem[]> {
  const bin = d.lmsBin();
  if (!bin) return [];
  let rows;
  try {
    const r = await d.run(bin, ['ps', '--json']);
    if (r.status !== 0) return [];
    rows = parseLmsPs(r.stdout);
  } catch {
    return [];
  }
  const ledger = d.ledger();
  return rows.map((row): RamItem => {
    const mine = ledger.find((e) => e.instanceId === row.identifier);
    return {
      id: `lmstudio:${row.identifier}`,
      kind: 'lmstudio',
      name: row.modelKey,
      source: 'LM Studio',
      bytes: row.sizeBytes,
      owned: mine !== undefined,
      busy: mine !== undefined && mine.sessions.some((s) => d.isSessionRunning(s)),
      lastUsedAt: mine ? d.lmLastUsed(mine) : null,
    };
  });
}
