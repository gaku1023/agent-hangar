import { describe, expect, it } from 'vitest';
import { collectRamItems, type RamCollectorDeps } from './collector.ts';

const MB = 1024 ** 2;
const LMS = '/fake/lms';
const fp = (bytes: number) => `x [1]: 64-bit    Footprint: ${bytes} B (16384 bytes per page)\n`;

/** Mac の外のコマンドの代役。pid ごとの量、ポートごとの pid、lms ps の答えを持つ。 */
function macRun(o: { bytes: Record<number, number>; ports?: Record<number, number>; lms?: unknown[] }) {
  return async (file: string, args: string[]) => {
    if (file === 'footprint') { const b = o.bytes[Number(args[1])]; return b === undefined ? { status: 1, stdout: '' } : { status: 0, stdout: fp(b) }; }
    if (file === 'lsof') { const pid = o.ports?.[Number(/TCP:(\d+)/.exec(args[1]!)?.[1])]; return pid === undefined ? { status: 1, stdout: '' } : { status: 0, stdout: `p${pid}\n` }; }
    if (file === LMS) return { status: 0, stdout: JSON.stringify(o.lms ?? []) };
    return { status: 1, stdout: '' };
  };
}

const base = (over: Partial<RamCollectorDeps>): RamCollectorDeps => ({
  platform: 'darwin',
  run: macRun({ bytes: {} }),
  readFile: () => null,
  lmsBin: () => LMS,
  translate: () => null,
  voice: () => null,
  ledger: () => [],
  isSessionRunning: () => false,
  lmLastUsed: () => null,
  now: () => 5000,
  ...over,
});

describe('collectRamItems (Mac)', () => {
  it('翻訳・音声・LM Studio・外のエンジンを、所有と使用中つきで集める', async () => {
    const items = await collectRamItems(base({
      run: macRun({ bytes: { 11: 2600 * MB, 12: 300 * MB, 21: 900 * MB }, ports: { 50021: 21 }, lms: [{ identifier: 'mine', modelKey: 'org/mine', sizeBytes: 5000 * MB }, { identifier: 'manual', modelKey: 'org/manual', sizeBytes: 7000 * MB }] }),
      translate: () => ({ pid: 11, lastUsedAt: 100, busy: true }),
      voice: () => ({ pid: 12, lastUsedAt: 200, busy: false }),
      ledger: () => [{ origin: 'http://127.0.0.1:1234', instanceId: 'mine', model: 'org/mine', sessions: ['s1'] }],
      isSessionRunning: (id) => id === 's1',
      lmLastUsed: () => 300,
    }));
    const by = Object.fromEntries(items.map((i) => [i.id, i]));
    expect(by.translate).toMatchObject({ kind: 'translate', bytes: 2600 * MB, owned: true, busy: true, lastUsedAt: 100 });
    expect(by.voice).toMatchObject({ kind: 'voice', bytes: 300 * MB, owned: true, busy: false, lastUsedAt: 200 });
    expect(by['lmstudio:mine']).toMatchObject({ kind: 'lmstudio', name: 'org/mine', bytes: 5000 * MB, owned: true, busy: true, lastUsedAt: 300 });
    expect(by['lmstudio:manual']).toMatchObject({ kind: 'lmstudio', bytes: 7000 * MB, owned: false, busy: false });
    expect(by['engine:voicevox']).toMatchObject({ kind: 'engine', name: 'VOICEVOX', bytes: 900 * MB, owned: false, busy: false, lastUsedAt: null });
    expect(by['engine:aivisspeech']).toBeUndefined();
  });

  it('測れないものは項目に入れない', async () => {
    const items = await collectRamItems(base({
      run: macRun({ bytes: {} }),
      translate: () => ({ pid: 11, lastUsedAt: 1, busy: false }),
      voice: () => ({ pid: 12, lastUsedAt: 1, busy: false }),
      lmsBin: () => null,
    }));
    expect(items).toEqual([]);
  });

  it('lms の大きさが無いモデルは入れない', async () => {
    const items = await collectRamItems(base({ run: macRun({ bytes: {}, lms: [{ identifier: 'x', sizeBytes: 0 }] }) }));
    expect(items).toEqual([]);
  });
});

describe('collectRamItems (Windows)', () => {
  it('作業セットと Get-NetTCPConnection で測る', async () => {
    const run = async (file: string, args: string[]) => {
      const cmd = args.join(' ');
      if (file === 'powershell.exe' && cmd.includes('Get-Process -Id 31')) return { status: 0, stdout: `${800 * MB}\r\n` };
      if (file === 'powershell.exe' && cmd.includes('Get-NetTCPConnection -LocalPort 10101')) return { status: 0, stdout: '41\r\n' };
      if (file === 'powershell.exe' && cmd.includes('Get-Process -Id 41')) return { status: 0, stdout: `${1200 * MB}\r\n` };
      if (file === LMS) return { status: 0, stdout: JSON.stringify([{ identifier: 'm', modelKey: 'k', sizeBytes: 4000 * MB }]) };
      return { status: 1, stdout: '' };
    };
    const items = await collectRamItems(base({ platform: 'win32', run, translate: () => null, voice: () => ({ pid: 31, lastUsedAt: null, busy: false }) }));
    const by = Object.fromEntries(items.map((i) => [i.id, i]));
    expect(by.voice).toMatchObject({ bytes: 800 * MB, owned: true });
    expect(by['engine:aivisspeech']).toMatchObject({ name: 'AivisSpeech', bytes: 1200 * MB, owned: false });
    expect(by['lmstudio:m']).toMatchObject({ bytes: 4000 * MB, owned: false });
  });
});
