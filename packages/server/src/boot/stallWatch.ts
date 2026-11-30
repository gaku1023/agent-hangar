import fs from 'node:fs';
import { Session } from 'node:inspector';
import path from 'node:path';

/**
 * 起動の直後にイベントループが止まった時間と、その間に CPU を使った関数を、ふだんの起動でログに残す。
 * 2026-11-30 に、サーバが ready を出した後も /health が 4 秒ほど応えず、画面が出るまで待たされる起動が見つかった。
 * 何が止めているかは、その場で標本を取らないと分からず、後から再現させるにはアプリの再起動が要る。
 * そこで、起動から ready の後しばらくまで、プロセスの中で CPU の標本を取り（node:inspector の Session。外へポートを開かない）、
 * 長く止まった回だけ、プロファイルを logs/ に保存し、時間を使った関数の上位をログに書く。
 */

/** 止まった 1 回。at は ready からの位置（ミリ秒）、ms は止まった長さ。 */
export type Stall = { at: number; ms: number };

type Timers = {
  now: () => number;
  setInterval: (f: () => void, ms: number) => unknown;
  clearInterval: (h: unknown) => void;
};

/**
 * 決まった周期で tick を打ち、周期より閾値以上遅れた tick を、イベントループが止まった跡として記録する。
 */
export class StallWatch {
  private handle: unknown = null;
  private stalls: Stall[] = [];
  private readonly intervalMs: number;
  private readonly thresholdMs: number;

  constructor(private readonly t: Timers & { intervalMs?: number; thresholdMs?: number }) {
    this.intervalMs = t.intervalMs ?? 100;
    this.thresholdMs = t.thresholdMs ?? 500;
  }

  start(readyAt: number, onStall: (s: Stall) => void): void {
    let last = this.t.now();
    this.handle = this.t.setInterval(() => {
      const now = this.t.now();
      const late = now - last - this.intervalMs;
      if (late >= this.thresholdMs) {
        const s = { at: last - readyAt, ms: late };
        this.stalls.push(s);
        onStall(s);
      }
      last = now;
    }, this.intervalMs);
    (this.handle as { unref?: () => void } | null)?.unref?.();
  }

  stop(): Stall[] {
    if (this.handle !== null) this.t.clearInterval(this.handle);
    this.handle = null;
    return this.stalls;
  }
}

/** V8 の CPU プロファイル（Profiler.stop が返す形）のうち、ここで読む分。 */
export type CpuProfile = {
  nodes: { id: number; callFrame: { functionName: string; url: string; lineNumber: number } }[];
  startTime: number;
  endTime: number;
  samples: number[];
  timeDeltas: number[];
};

const NOT_WORK = new Set(['(root)', '(idle)', '(program)']);

/**
 * 関数ごとに自分の時間（その関数が実際に動いていた標本）を足し、多い順に n 個返す。
 * 待ちと根は除く。GC は残す（ごみを作る処理が止めていることもある）。where はファイル名と 1 始まりの行。
 */
export function busiestFunctions(profile: CpuProfile, n: number): { name: string; where: string; ms: number }[] {
  const byId = new Map(profile.nodes.map((x) => [x.id, x]));
  const spent = new Map<string, { name: string; where: string; us: number }>();
  for (let i = 0; i < profile.samples.length; i++) {
    const node = byId.get(profile.samples[i]!);
    if (!node) continue;
    const { functionName, url, lineNumber } = node.callFrame;
    const name = functionName || '(anonymous)';
    if (NOT_WORK.has(name)) continue;
    const where = url ? `${path.basename(url)}:${lineNumber + 1}` : '';
    const key = `${name}\u0000${where}`;
    const cur = spent.get(key) ?? { name, where, us: 0 };
    cur.us += profile.timeDeltas[i] ?? 0;
    spent.set(key, cur);
  }
  return [...spent.values()].sort((a, b) => b.us - a.us).slice(0, n).map((x) => ({ name: x.name, where: x.where, ms: Math.round(x.us / 100) / 10 }));
}

const PROFILE_NAME = /^boot-\d{8}T\d{9}Z\.cpuprofile$/;

/** 起動のプロファイルの形の名前のファイルだけを、新しい順に keep 個残して消す。 */
export function pruneBootProfiles(dir: string, keep: number): void {
  const names = fs.readdirSync(dir).filter((f) => PROFILE_NAME.test(f)).sort().reverse();
  for (const f of names.slice(keep)) fs.rmSync(path.join(dir, f), { force: true });
}

/** プロセスの中で CPU の標本を取り始める。取れない環境では、stop が null を返す。 */
export function startBootProfiler(intervalUs = 2000): { stop(): Promise<CpuProfile | null> } {
  let session: Session | null = null;
  try {
    session = new Session();
    session.connect();
    session.post('Profiler.enable');
    session.post('Profiler.setSamplingInterval', { interval: intervalUs });
    session.post('Profiler.start');
  } catch {
    try { session?.disconnect(); } catch { /* 取れないだけ */ }
    session = null;
  }
  return {
    stop: () => new Promise((resolve) => {
      const s = session;
      session = null;
      if (!s) { resolve(null); return; }
      try {
        s.post('Profiler.stop', (err, res) => {
          try { s.disconnect(); } catch { /* 閉じられないだけ */ }
          resolve(err ? null : (res as { profile: CpuProfile }).profile);
        });
      } catch {
        resolve(null);
      }
    }),
  };
}

/** ready の後に見張る長さ。 */
const WATCH_MS = 30_000;
/** プロファイルを残す止まりの長さと、起動の長さ。 */
const KEEP_STALL_MS = 1000;
const KEEP_BOOT_MS = 3000;
const KEEP_PROFILES = 3;

/**
 * ready の後 WATCH_MS のあいだイベントループの止まりを見張り、終わったら標本を止める。
 * 止まりは見つけたときにすぐ 1 行書く（その後にアプリが閉じられても残るように）。
 * 1 秒以上止まったか、起動に 3 秒以上かかった回だけ、プロファイルを logs/ に保存し、時間を使った関数の上位を書く。
 * 返す関数は、閉じるときに見張りと標本を黙って止める。
 */
export function watchBootStalls(o: { home: string; profiler: { stop(): Promise<CpuProfile | null> }; bootMs: number; log?: (line: string) => void; watchMs?: number; onDone?: () => void }): () => void {
  const watchMs = o.watchMs ?? WATCH_MS;
  const log = o.log ?? ((line: string) => console.log(line));
  const watch = new StallWatch({ now: () => performance.now(), setInterval, clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>) });
  const readyAt = performance.now();
  watch.start(readyAt, (s) => log(`[boot] event loop stalled ${(s.ms / 1000).toFixed(1)}s at +${(s.at / 1000).toFixed(1)}s after ready`));
  let done = false;
  const finish = async (): Promise<void> => {
    if (done) return;
    done = true;
    const stalls = watch.stop();
    const profile = await o.profiler.stop();
    const worst = Math.max(0, ...stalls.map((s) => s.ms));
    try {
      if (!profile || (worst < KEEP_STALL_MS && o.bootMs < KEEP_BOOT_MS)) return;
      const dir = path.join(o.home, 'logs');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `boot-${new Date().toISOString().replace(/[-:.]/g, '')}.cpuprofile`);
      fs.writeFileSync(file, JSON.stringify(profile));
      pruneBootProfiles(dir, KEEP_PROFILES);
      const top = busiestFunctions(profile, 8).map((f) => `${f.name}${f.where ? ` (${f.where})` : ''} ${f.ms}ms`).join(', ');
      log(`[boot] busiest functions until ${watchMs / 1000}s after ready: ${top} — profile ${path.basename(file)}`);
    } catch (e) {
      log(`[boot] could not keep the boot profile: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      o.onDone?.();
    }
  };
  const timer = setTimeout(() => { void finish(); }, watchMs);
  timer.unref();
  return () => {
    clearTimeout(timer);
    if (done) return;
    done = true;
    watch.stop();
    void o.profiler.stop();
  };
}
