import type { ProcRunAsync } from '../platform/proc.ts';

/**
 * プロセスの量と待ち受けの pid の測り方（docs/design.md「RAM」）。
 * Mac は `footprint` の phys_footprint、Windows は作業セット、Linux は /proc の VmRSS。外のコマンドは run を渡して差し替える。
 * 測れないときは null を返し、呼び手は項目に入れない。
 */

export type MeasureDeps = {
  platform: NodeJS.Platform;
  run: ProcRunAsync;
  /** ファイルの中身。読めなければ null（Linux の /proc 用）。 */
  readFile: (p: string) => string | null;
};

const UNIT: Record<string, number> = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };
const validPid = (n: number): boolean => Number.isInteger(n) && n > 0;

/** `footprint -p <pid>` の先頭行 `Footprint: 2080 KB`（`--format bytes` なら `2113992 B`）を、バイトに読む。 */
export function parseFootprint(out: string): number | null {
  const m = /Footprint:\s*([\d.]+)\s*(B|KB|MB|GB|TB)\b/.exec(out);
  if (!m) return null;
  const n = Number(m[1]) * UNIT[m[2]!]!;
  return Number.isFinite(n) ? Math.round(n) : null;
}

/** /proc/<pid>/status の `VmRSS:  1234 kB` を、バイトに読む。 */
export function parseVmRss(status: string): number | null {
  const m = /^VmRSS:\s*(\d+)\s*kB/m.exec(status);
  return m ? Number(m[1]) * 1024 : null;
}

/** 1 行の整数（Windows の作業セットや pid）を読む。 */
export function parsePidLine(out: string): number | null {
  const m = /^\s*(\d+)\s*$/m.exec(out);
  return m ? Number(m[1]) : null;
}

/** `lsof -Fp` の出力 `p<pid>` から最初の pid を読む。 */
export function parseLsofPid(out: string): number | null {
  const m = /^p(\d+)$/m.exec(out);
  return m ? Number(m[1]) : null;
}

/** `netstat -ano` の出力から、そのポートを LISTENING している pid を読む。 */
export function parseNetstatPid(out: string, port: number): number | null {
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/.exec(line);
    if (m && Number(m[1]) === port) return Number(m[2]);
  }
  return null;
}

export type LmsPsRow = { identifier: string; modelKey: string; sizeBytes: number };

/** `lms ps --json` の各モデル。識別子と大きさ（正の数）が無い行は捨てる。 */
export function parseLmsPs(out: string): LmsPsRow[] {
  let j: unknown;
  try { j = JSON.parse(out); } catch { return []; }
  if (!Array.isArray(j)) return [];
  return j.flatMap((r): LmsPsRow[] => {
    if (typeof r !== 'object' || r === null) return [];
    const o = r as Record<string, unknown>;
    if (typeof o.identifier !== 'string' || o.identifier === '') return [];
    if (typeof o.sizeBytes !== 'number' || !Number.isFinite(o.sizeBytes) || o.sizeBytes <= 0) return [];
    return [{ identifier: o.identifier, modelKey: typeof o.modelKey === 'string' && o.modelKey !== '' ? o.modelKey : o.identifier, sizeBytes: o.sizeBytes }];
  });
}

const PS = ['-NoProfile', '-NonInteractive', '-Command'];

/** プロセスの量（バイト）。測れなければ null。 */
export async function processBytes(pid: number, d: MeasureDeps): Promise<number | null> {
  if (!validPid(pid)) return null;
  try {
    if (d.platform === 'darwin') {
      const r = await d.run('footprint', ['-p', String(pid), '--format', 'bytes']);
      return r.status === 0 ? parseFootprint(r.stdout) : null;
    }
    if (d.platform === 'win32') {
      const r = await d.run('powershell.exe', [...PS, `(Get-Process -Id ${pid}).WorkingSet64`]);
      return r.status === 0 ? parsePidLine(r.stdout) : null;
    }
    const s = d.readFile(`/proc/${pid}/status`);
    return s === null ? null : parseVmRss(s);
  } catch {
    return null;
  }
}

/** そのポートで待ち受けているプロセスの pid。居なければ null。 */
export async function pidListeningOn(port: number, d: Pick<MeasureDeps, 'platform' | 'run'>): Promise<number | null> {
  if (!Number.isInteger(port) || port <= 0) return null;
  try {
    if (d.platform === 'win32') {
      const r = await d.run('powershell.exe', [...PS, `(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`]);
      const pid = r.status === 0 ? parsePidLine(r.stdout) : null;
      if (pid !== null && pid > 0) return pid;
      const n = await d.run('netstat', ['-ano', '-p', 'TCP']);
      return n.status === 0 ? parseNetstatPid(n.stdout, port) : null;
    }
    const r = await d.run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp']);
    return r.status === 0 ? parseLsofPid(r.stdout) : null;
  } catch {
    return null;
  }
}
