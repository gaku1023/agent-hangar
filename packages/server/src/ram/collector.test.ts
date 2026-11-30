import { describe, expect, it } from 'vitest';
import type { LmModel } from '../provider/opencode/localModels/lmstudio.ts';
import { collectRamItems, type RamCollectorDeps } from './collector.ts';

const MB = 1024 ** 2;
const model = (key: string, sizeBytes: number | null, ids: string[]): LmModel => ({ key, type: 'llm', sizeBytes, maxContext: null, instances: ids.map((id) => ({ id, context: null })) });
const fp = (bytes: number) => `x [1]: 64-bit    Footprint: ${bytes} B (16384 bytes per page)\n`;

/** Mac の外のコマンドの代役。pid ごとの量、ポートごとの pid、lms ps の答えを持つ。 */
function macRun(o: { bytes: Record<number, number>; ports?: Record<number, number>; lms?: unknown[] }) {
  return async (file: string, args: string[]) => {
    if (file === 'footprint') { const b = o.bytes[Number(args[1])]; return b === undefined ? { status: 1, stdout: '' } : { status: 0, stdout: fp(b) }; }
    if (file === 'lsof') { const pid = o.ports?.[Number(/TCP:(\d+)/.exec(args[1]!)?.[1])]; return pid === undefined ? { status: 1, stdout: '' } : { status: 0, stdout: `p${pid}\n` }; }
    return { status: 1, stdout: '' };
  };
}

const base = (over: Partial<RamCollectorDeps>): RamCollectorDeps => ({
  platform: 'darwin',
  run: macRun({ bytes: {} }),
  readFile: () => null,
  lmOrigins: () => ['http://127.0.0.1:1234'],
  lmModels: async () => [],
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
      run: macRun({ bytes: { 11: 2600 * MB, 12: 300 * MB, 21: 900 * MB }, ports: { 50021: 21 } }),
      lmModels: async () => [model('org/mine', 5000 * MB, ['mine']), model('org/manual', 7000 * MB, ['manual'])],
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
      lmModels: async () => null,
    }));
    expect(items).toEqual([]);
  });

  it('大きさが無いモデルと、ロードされていないモデルは入れない', async () => {
    const items = await collectRamItems(base({ lmModels: async () => [model('x', null, ['x']), model('idle', 3000 * MB, [])] }));
    expect(items).toEqual([]);
  });

  it('同じモデルを複数ロードしていれば、インスタンスごとに項目を作る。宛先ごとに聞き、同じ id は 1 つにする', async () => {
    const asked: string[] = [];
    const items = await collectRamItems(base({
      lmOrigins: () => ['http://a', 'http://b'],
      lmModels: async (o) => { asked.push(o); return [model('org/m', 2000 * MB, ['m', 'm:2'])]; },
    }));
    expect(asked).toEqual(['http://a', 'http://b']);
    expect(items.map((i) => [i.id, i.name, i.bytes])).toEqual([['lmstudio:m', 'org/m', 2000 * MB], ['lmstudio:m:2', 'org/m', 2000 * MB]]);
  });
});

describe('collectRamItems (Windows)', () => {
  it('作業セットと Get-NetTCPConnection で測る', async () => {
    const run = async (file: string, args: string[]) => {
      const cmd = args.join(' ');
      if (file === 'powershell.exe' && cmd.includes('Get-Process -Id 31')) return { status: 0, stdout: `${800 * MB}\r\n` };
      if (file === 'powershell.exe' && cmd.includes('Get-NetTCPConnection -LocalPort 10101')) return { status: 0, stdout: '41\r\n' };
      if (file === 'powershell.exe' && cmd.includes('Get-Process -Id 41')) return { status: 0, stdout: `${1200 * MB}\r\n` };
      return { status: 1, stdout: '' };
    };
    const items = await collectRamItems(base({ platform: 'win32', run, lmModels: async () => [model('k', 4000 * MB, ['m'])], translate: () => null, voice: () => ({ pid: 31, lastUsedAt: null, busy: false }) }));
    const by = Object.fromEntries(items.map((i) => [i.id, i]));
    expect(by.voice).toMatchObject({ bytes: 800 * MB, owned: true });
    expect(by['engine:aivisspeech']).toMatchObject({ name: 'AivisSpeech', bytes: 1200 * MB, owned: false });
    expect(by['lmstudio:m']).toMatchObject({ bytes: 4000 * MB, owned: false });
  });
});
