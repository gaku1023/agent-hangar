import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RamLimitError } from '../ram/refusal.ts';
import { CHUNK_MAX_CHARS, findPlamoTranslate, IDLE_STOP_MS, MEMORY_CAP_BYTES, parseFootprint, PlamoClosedError, PlamoTranslator, PlamoUnavailableError, splitForTranslate, type PlamoDeps, type PlamoProc } from './plamo.ts';

type World = {
  deps: PlamoDeps;
  spawned: PlamoProc[];
  killed: number[];
  /** 待ち受けているポート（居るサーバ）。 */
  live: Set<number>;
  configPort: number | null;
  /** hangar 同士で共有する、hangar が起動したサーバの記録（PID）。 */
  owner: { pid: number | null };
  /** plamo-translate のサーバとして動いている PID。 */
  alivePids: Set<number>;
  clock: { t: number };
  exit(i: number): void;
};

function world(over: Partial<PlamoDeps> = {}, opts: { readyAfterSleeps?: number; port?: number; hold?: boolean } = {}): World {
  const spawned: PlamoProc[] = [];
  const killed: number[] = [];
  const live = new Set<number>();
  const clock = { t: 1_000_000 };
  const exits: (() => void)[] = [];
  const w: World = {
    spawned, killed, live, clock, configPort: null, owner: { pid: null }, alivePids: new Set<number>(),
    exit: (i) => exits[i]?.(),
    deps: {
      platform: 'darwin',
      find: () => '/Users/u/.local/bin/plamo-translate',
      spawn: () => {
        let resolve!: () => void;
        const exited = new Promise<void>((r) => { resolve = r; });
        const pid = 100 + spawned.length;
        let sleeps = opts.readyAfterSleeps ?? 2;
        const port = opts.port ?? 30000;
        // 何回か待つとモデルを載せ終え、ポートを書いて待ち受ける。
        w.deps.sleep = async (ms) => {
          clock.t += ms;
          // hold なら、終わるまで載せ終えない（起動中に終わる場面）。
          if (opts.hold) { await exited; return; }
          if (--sleeps === 0) { w.configPort = port; live.add(port); }
        };
        w.alivePids.add(pid);
        exits.push(() => { live.delete(port); w.alivePids.delete(pid); resolve(); });
        const proc: PlamoProc = { pid, exited, kill: () => { killed.push(pid); live.delete(port); w.alivePids.delete(pid); resolve(); } };
        spawned.push(proc);
        return proc;
      },
      readPort: () => w.configPort,
      readOwner: () => w.owner.pid,
      writeOwner: (pid) => { w.owner.pid = pid; },
      isServer: (pid) => w.alivePids.has(pid),
      adopt: (pid) => ({
        pid,
        exited: new Promise<void>(() => undefined),
        kill: () => { killed.push(pid); w.alivePids.delete(pid); if (w.configPort !== null) live.delete(w.configPort); },
      }),
      probe: async (port) => live.has(port),
      call: async (port, text) => {
        if (!live.has(port)) throw new Error('ECONNREFUSED');
        return `訳:${text}`;
      },
      now: () => clock.t,
      sleep: async (ms) => { clock.t += ms; },
      ...over,
    },
  };
  return w;
}

describe('PlamoTranslator', () => {
  it('サーバが居なければ起動し、ポートが書かれて応答したら訳す', async () => {
    const w = world();
    const t = new PlamoTranslator(w.deps);
    await expect(t.translate('Hello world')).resolves.toBe('訳:Hello world');
    expect(w.spawned).toHaveLength(1);
  });

  it('利用者が起動したサーバがすでに居れば、それを使い、起動しない。見回りでも止めない', async () => {
    const w = world();
    w.configPort = 30001;
    w.live.add(30001);
    const t = new PlamoTranslator(w.deps);
    await expect(t.translate('Hello')).resolves.toBe('訳:Hello');
    expect(w.spawned).toHaveLength(0);
    w.clock.t += IDLE_STOP_MS + 1;
    t.tick();
    expect(w.killed).toEqual([]);
  });

  it('同時に頼まれても起動するのは 1 回だけ', async () => {
    const w = world();
    const t = new PlamoTranslator(w.deps);
    const out = await Promise.all([t.translate('a'), t.translate('b'), t.translate('c')]);
    expect(out).toEqual(['訳:a', '訳:b', '訳:c']);
    expect(w.spawned).toHaveLength(1);
  });

  it('待っている翻訳は、新しく頼まれたものから訳す', async () => {
    const w = world();
    const order: string[] = [];
    const call = w.deps.call;
    w.deps.call = async (port, text) => { order.push(text); return call(port, text); };
    const t = new PlamoTranslator(w.deps);
    await Promise.all([t.translate('a'), t.translate('b'), t.translate('c')]);
    // a は先に走り出す。待っていた b と c は、新しい c から訳す。
    expect(order).toEqual(['a', 'c', 'b']);
  });

  it('使わない時間が長くなったら、hangar が起動したサーバを止める', async () => {
    const w = world();
    const t = new PlamoTranslator(w.deps);
    await t.translate('Hello');
    t.tick();
    expect(w.killed).toEqual([]);
    w.clock.t += IDLE_STOP_MS + 1;
    t.tick();
    expect(w.killed).toEqual([100]);
  });

  it('設定が切になったら、次の見回りで止める', async () => {
    const w = world();
    let on = true;
    const t = new PlamoTranslator(w.deps, () => on);
    await t.translate('Hello');
    on = false;
    t.tick();
    expect(w.killed).toEqual([100]);
  });

  it('hangar の終わり（stop）のあとに頼まれても、サーバを起動せずに断る', async () => {
    const w = world();
    const t = new PlamoTranslator(w.deps);
    await t.translate('a');
    t.stop();
    expect(w.killed).toEqual([100]);
    await expect(t.translate('b')).rejects.toBeInstanceOf(PlamoClosedError);
    expect(w.spawned).toHaveLength(1);
  });

  it('起動の途中で hangar が終わったら、載せ終えたサーバも止める', async () => {
    const w = world({}, { readyAfterSleeps: 3 });
    const t = new PlamoTranslator(w.deps);
    const job = t.translate('a');
    await vi.waitFor(() => expect(w.spawned).toHaveLength(1));
    t.stop();
    await expect(job).rejects.toThrow();
    expect(w.killed).toEqual([100]);
    expect(w.owner.pid).toBeNull();
  });

  it('起動したサーバの PID を記録し、止めたら記録を消す', async () => {
    const w = world();
    const t = new PlamoTranslator(w.deps);
    await t.translate('a');
    expect(w.owner.pid).toBe(100);
    w.clock.t += IDLE_STOP_MS + 1;
    t.tick();
    expect(w.owner.pid).toBeNull();
  });

  it('前の hangar が起動して残ったサーバは、記録の PID が一致すれば引き継ぎ、使わない時間が過ぎたら止める', async () => {
    const w = world();
    // 前の hangar が起動したサーバ（PID 900）が 30000 で待ち受けたまま残っている。
    w.configPort = 30000; w.live.add(30000); w.alivePids.add(900); w.owner.pid = 900;
    const t = new PlamoTranslator(w.deps);
    await expect(t.translate('Hello')).resolves.toBe('訳:Hello');
    expect(w.spawned).toHaveLength(0);
    w.clock.t += IDLE_STOP_MS + 1;
    t.tick();
    expect(w.killed).toEqual([900]);
    expect(w.owner.pid).toBeNull();
  });

  it('訳さなくても、見回りで残ったサーバを引き継ぎ、使わない時間が過ぎたら止める', () => {
    const w = world();
    w.configPort = 30000; w.live.add(30000); w.alivePids.add(900); w.owner.pid = 900;
    const t = new PlamoTranslator(w.deps);
    t.tick();
    expect(w.killed).toEqual([]);
    w.clock.t += IDLE_STOP_MS + 1;
    t.tick();
    expect(w.killed).toEqual([900]);
  });

  it('記録の PID がもう plamo-translate でなければ（別のプロセスに使い回された）、触らずに記録を消す', () => {
    const w = world();
    w.owner.pid = 900;
    const t = new PlamoTranslator(w.deps);
    t.tick();
    w.clock.t += IDLE_STOP_MS + 1;
    t.tick();
    expect(w.killed).toEqual([]);
    expect(w.owner.pid).toBeNull();
  });

  it('訳したあとに使用メモリが上限を超えていたら止め、次の翻訳で起動し直す', async () => {
    const w = world();
    const mem = new Map<number, number>();
    w.deps.footprint = async (pid) => mem.get(pid) ?? 0;
    const t = new PlamoTranslator(w.deps);
    mem.set(100, MEMORY_CAP_BYTES - 1);
    await t.translate('a');
    expect(w.killed).toEqual([]);
    mem.set(100, MEMORY_CAP_BYTES + 1);
    await t.translate('b');
    expect(w.killed).toEqual([100]);
    expect(w.owner.pid).toBeNull();
    await expect(t.translate('c')).resolves.toBe('訳:c');
    expect(w.spawned).toHaveLength(2);
  });

  it('見回りで、引き継いだサーバの使用メモリが上限を超えていたら止める', async () => {
    const w = world();
    w.configPort = 30000; w.live.add(30000); w.alivePids.add(900); w.owner.pid = 900;
    w.deps.footprint = async () => MEMORY_CAP_BYTES + 1;
    const t = new PlamoTranslator(w.deps);
    t.tick();
    await vi.waitFor(() => expect(w.killed).toEqual([900]));
  });

  it('利用者が起動したサーバは、使用メモリが上限を超えていても止めない', async () => {
    const w = world();
    w.configPort = 30001; w.live.add(30001);
    w.deps.footprint = async () => MEMORY_CAP_BYTES + 1;
    const t = new PlamoTranslator(w.deps);
    await t.translate('a');
    t.tick();
    await Promise.resolve();
    expect(w.killed).toEqual([]);
  });

  it('長い文は区切って順に訳し、つないで返す。1 回に送る長さは上限を超えない', async () => {
    const w = world();
    const sent: string[] = [];
    const call = w.deps.call;
    w.deps.call = async (port, text) => { sent.push(text); return call(port, text); };
    const t = new PlamoTranslator(w.deps);
    const para = 'word '.repeat(Math.ceil(CHUNK_MAX_CHARS / 10)).trim();
    const out = await t.translate(`${para}\n\n${para}\n\n${para}`);
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.every((s) => s.length <= CHUNK_MAX_CHARS)).toBe(true);
    expect(out).toBe(sent.map((s) => `訳:${s}`).join('\n\n'));
  });

  it('plamo-translate が無ければ PlamoUnavailableError で断る', async () => {
    const none = new PlamoTranslator(world({ find: () => null }).deps);
    expect(none.available()).toBe(false);
    await expect(none.translate('Hello')).rejects.toBeInstanceOf(PlamoUnavailableError);
  });

  it('起動中に終わり、fallback が true を返せば、1 度だけ起動し直す', async () => {
    let left = 1;
    const w = world({ fallback: () => left-- > 0 });
    const spawnReal = w.deps.spawn;
    w.deps.spawn = (bin) => { const p = spawnReal(bin); if (w.spawned.length === 1) { w.deps.sleep = async () => undefined; w.exit(0); } return p; };
    expect(await new PlamoTranslator(w.deps).translate('Hello')).toBe('訳:Hello');
    expect(w.spawned).toHaveLength(2);
  });

  it('起動中にサーバが終わったら断る', async () => {
    const w = world({}, { hold: true });
    const t = new PlamoTranslator(w.deps);
    const job = t.translate('Hello');
    await vi.waitFor(() => expect(w.spawned).toHaveLength(1));
    w.exit(0);
    await expect(job).rejects.toThrow(/exited while starting/);
  });

  it('訳す途中でサーバが落ちていたら、1 度だけ再起動してやり直す', async () => {
    const w = world();
    const t = new PlamoTranslator(w.deps);
    await t.translate('a');
    let first = true;
    const call = w.deps.call;
    w.deps.call = async (port, text) => {
      if (first) { first = false; w.exit(0); throw new Error('ECONNRESET'); }
      return call(port, text);
    };
    await expect(t.translate('b')).resolves.toBe('訳:b');
    expect(w.spawned).toHaveLength(2);
  });
});

describe('splitForTranslate', () => {
  it('上限に収まる文は分けない', () => {
    expect(splitForTranslate('One.\n\nTwo.', 100).map((p) => p.text)).toEqual(['One.\n\nTwo.']);
  });

  it('空の行で区切った段落を、上限までまとめる', () => {
    const a = 'a'.repeat(40); const b = 'b'.repeat(40); const c = 'c'.repeat(40);
    expect(splitForTranslate(`${a}\n\n${b}\n\n${c}`, 90).map((p) => p.text)).toEqual([`${a}\n\n${b}`, c]);
  });

  it('コードの囲みの中の空の行では分けない', () => {
    const code = '```\nx = 1\n\ny = 2\n```';
    const a = 'a'.repeat(30);
    expect(splitForTranslate(`${a}\n\n${code}`, 30).map((p) => p.text)).toEqual([a, code]);
  });

  it('上限を超える段落は、文の終わりで分け、それでも長ければ上限で切る', () => {
    const s1 = `${'x'.repeat(30)}.`; const s2 = `${'y'.repeat(30)}.`;
    expect(splitForTranslate(`${s1} ${s2}`, 40).map((p) => p.text)).toEqual([s1, s2]);
    const long = 'z'.repeat(95);
    const parts = splitForTranslate(long, 40).map((p) => p.text);
    expect(parts.join('')).toBe(long);
    expect(parts.every((p) => p.length <= 40)).toBe(true);
  });
});

describe('parseFootprint', () => {
  it('footprint の要約の行から使用メモリ（バイト）を読む', () => {
    expect(parseFootprint('python [894]: 64-bit    Footprint: 8690 MB (16384 bytes per page)')).toBe(8690 * 1024 ** 2);
    expect(parseFootprint('node [1]: 64-bit    Footprint: 16 GB (16384 bytes per page)')).toBe(16 * 1024 ** 3);
    expect(parseFootprint('x [2]: 64-bit    Footprint: 512 KB (16384 bytes per page)')).toBe(512 * 1024);
    expect(parseFootprint('footprint: Unable to find pid')).toBeNull();
  });
});

describe('findPlamoTranslate', () => {
  // Windows では実行できるファイルを拡張子で探すので、拡張子の無いスクリプトは見つからない。plamo-translate は Windows では使わない扱いなので、ここは macOS と Linux だけで確かめる。
  it.skipIf(process.platform === 'win32')('PATH と ~/.local/bin から plamo-translate を探し、無ければ null', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'plamo-find-'));
    try {
      expect(findPlamoTranslate({ PATH: '' }, home, [])).toBeNull();
      fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
      const bin = path.join(home, '.local', 'bin', 'plamo-translate');
      fs.writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 });
      expect(findPlamoTranslate({ PATH: '' }, home, [])).toBe(bin);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
});

describe('RAM の口（ramInfo と stopForRam）', () => {
  it('起動した後は pid と最後に使った時刻を返し、使用中でなければ止められる', async () => {
    const w = world();
    const tr = new PlamoTranslator(w.deps);
    expect(tr.ramInfo()).toBeNull();
    expect(tr.stopForRam()).toBe(false);
    await tr.translate('Hello world');
    expect(tr.ramInfo()).toEqual({ pid: 100, lastUsedAt: w.clock.t, busy: false });
    expect(tr.stopForRam()).toBe(true);
    expect(w.killed).toEqual([100]);
    expect(tr.ramInfo()).toBeNull();
  });

  it('RAM の上限の関門：起動する前に guard を通し、断られたら起動せず RamLimitError を投げる', async () => {
    const w = world();
    const refusal = { code: 'ram-limit' as const, limitBytes: 8, totalBytes: 7, needBytes: 3 };
    const tr = new PlamoTranslator(w.deps, () => true, async () => refusal);
    const e = await tr.translate('Hello world').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RamLimitError);
    expect((e as RamLimitError).refusal).toEqual(refusal);
    expect(w.spawned).toHaveLength(0);
  });

  it('RAM の上限の関門：guard が null なら起動して訳す。居るサーバを使うときは guard を呼ばない', async () => {
    const w = world();
    const guard = vi.fn(async () => null);
    const tr = new PlamoTranslator(w.deps, () => true, guard);
    await expect(tr.translate('Hello world')).resolves.toBe('訳:Hello world');
    expect(guard).toHaveBeenCalledTimes(1);
    await tr.translate('Again');
    expect(guard).toHaveBeenCalledTimes(1);
  });

  it('訳している間は busy で、止めない', async () => {
    const w = world();
    const tr = new PlamoTranslator(w.deps);
    await tr.translate('Hello world');
    let release: (() => void) | undefined;
    w.deps.call = () => new Promise<string>((r) => { release = () => { r('x'); }; });
    const p = tr.translate('Another sentence');
    await vi.waitFor(() => expect(tr.ramInfo()?.busy).toBe(true));
    expect(tr.stopForRam()).toBe(false);
    await vi.waitFor(() => { expect(release).toBeTypeOf('function'); });
    release?.();
    await p;
  });
});
