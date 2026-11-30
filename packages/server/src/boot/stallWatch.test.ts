import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { busiestFunctions, pruneBootProfiles, StallWatch, startBootProfiler, watchBootStalls, type CpuProfile } from './stallWatch.ts';

describe('StallWatch', () => {
  // 時計と周期の呼び出しを差し替え、tick を手で進める。
  const rig = () => {
    let now = 1000;
    let tick: (() => void) | null = null;
    const watch = new StallWatch({
      now: () => now,
      setInterval: (f) => { tick = f; return 1; },
      clearInterval: () => { tick = null; },
      intervalMs: 100,
      thresholdMs: 500,
    });
    const advance = (ms: number) => { now += ms; tick?.(); };
    return { watch, advance, running: () => tick !== null };
  };

  it('周期より閾値以上遅れた tick を、準備からの位置と止まった長さで記録する', () => {
    const { watch, advance } = rig();
    const seen: { at: number; ms: number }[] = [];
    watch.start(1000, (s) => seen.push(s));
    advance(100);
    advance(100);
    advance(4500);
    advance(100);
    expect(seen).toEqual([{ at: 200, ms: 4400 }]);
    expect(watch.stop()).toEqual([{ at: 200, ms: 4400 }]);
  });

  it('閾値に届かない遅れは数えず、止めたら周期を外す', () => {
    const { watch, advance, running } = rig();
    watch.start(1000, () => {});
    advance(100);
    advance(550);
    expect(watch.stop()).toEqual([]);
    expect(running()).toBe(false);
  });
});

describe('busiestFunctions', () => {
  it('自分の時間を関数ごとに足し、待ちと根を除いて多い順に返す', () => {
    const profile: CpuProfile = {
      nodes: [
        { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 } },
        { id: 2, callFrame: { functionName: '(idle)', url: '', lineNumber: -1 } },
        { id: 3, callFrame: { functionName: 'capture', url: 'file:///app/server/server.mjs', lineNumber: 99 } },
        { id: 4, callFrame: { functionName: 'capture', url: 'file:///app/server/server.mjs', lineNumber: 99 } },
        { id: 5, callFrame: { functionName: '', url: 'file:///app/server/server.mjs', lineNumber: 9 } },
        { id: 6, callFrame: { functionName: '(garbage collector)', url: '', lineNumber: -1 } },
      ],
      startTime: 0,
      endTime: 0,
      samples: [2, 3, 4, 5, 6, 3, 1],
      timeDeltas: [9000, 1000, 2000, 500, 700, 1000, 100],
    };
    expect(busiestFunctions(profile, 3)).toEqual([
      { name: 'capture', where: 'server.mjs:100', ms: 4 },
      { name: '(garbage collector)', where: '', ms: 0.7 },
      { name: '(anonymous)', where: 'server.mjs:10', ms: 0.5 },
    ]);
  });
});

describe('pruneBootProfiles', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-bootprof-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('起動のプロファイルだけを新しい順に keep 個残し、ほかのファイルには触れない', () => {
    for (const s of ['20261130T000001000Z', '20261130T000002000Z', '20261130T000003000Z', '20261130T000004000Z']) fs.writeFileSync(path.join(dir, `boot-${s}.cpuprofile`), '{}');
    fs.writeFileSync(path.join(dir, 'run-x.log'), '');
    pruneBootProfiles(dir, 2);
    expect(fs.readdirSync(dir).sort()).toEqual(['boot-20261130T000003000Z.cpuprofile', 'boot-20261130T000004000Z.cpuprofile', 'run-x.log']);
  });
});

describe('startBootProfiler', () => {
  it('プロセスの中で CPU の標本を取り、止めると形の合うプロファイルを返す', async () => {
    const p = startBootProfiler();
    let x = 0;
    for (let i = 0; i < 2e6; i++) x += Math.sqrt(i);
    const profile = await p.stop();
    expect(x).toBeGreaterThan(0);
    expect(profile?.nodes.length).toBeGreaterThan(0);
    expect(profile?.samples.length).toBe(profile?.timeDeltas.length);
  });
});

describe('watchBootStalls', () => {
  let home: string;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-bootwatch-')); });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  const block = (ms: number) => { const end = Date.now() + ms; let x = 0; while (Date.now() < end) x += Math.random(); return x; };

  it('ready の後に 1 秒以上止まったら、すぐ 1 行書き、見張りの終わりにプロファイルと上位の関数を残す', async () => {
    const lines: string[] = [];
    await new Promise<void>((resolve) => {
      watchBootStalls({ home, profiler: startBootProfiler(), bootMs: 500, log: (l) => lines.push(l), watchMs: 1800, onDone: resolve });
      setTimeout(() => block(1200), 150);
    });
    expect(lines[0]).toMatch(/^\[boot\] event loop stalled 1\.\ds at \+0\.\ds after ready$/);
    expect(lines[1]).toMatch(/^\[boot\] busiest functions until 1\.8s after ready: .*block.* — profile boot-\d{8}T\d{9}Z\.cpuprofile$/);
    expect(fs.readdirSync(path.join(home, 'logs'))).toHaveLength(1);
  });

  it('止まらず起動も短ければ、何も書かず何も残さない', async () => {
    const lines: string[] = [];
    await new Promise<void>((resolve) => {
      watchBootStalls({ home, profiler: startBootProfiler(), bootMs: 500, log: (l) => lines.push(l), watchMs: 400, onDone: resolve });
    });
    expect(lines).toEqual([]);
    expect(fs.existsSync(path.join(home, 'logs'))).toBe(false);
  });
});
