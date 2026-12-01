import { execFileSync } from 'node:child_process';

/**
 * Windows PowerShell 5.1（powershell.exe）と PowerShell 7（pwsh）の profile と実行ポリシー。
 * profile は OneDrive の下にありうるので、固定のパスを書かず、各シェルに $PROFILE.CurrentUserCurrentHost を聞く。
 */
export type ShellProfile = { shell: 'powershell' | 'pwsh'; file: string; policy: string };

/** 実行ポリシーが Restricted か AllSigned だと、PowerShell は profile を読まない。 */
export const profileBlocked = (p: Pick<ShellProfile, 'policy'>): boolean => p.policy === 'Restricted' || p.policy === 'AllSigned';

/** 聞く文。出力を UTF-8（BOM なし）にして、日本語のパスが化けないようにする。 */
const PROBE = '[Console]::OutputEncoding=(New-Object Text.UTF8Encoding $false); $PROFILE.CurrentUserCurrentHost; (Get-ExecutionPolicy).ToString()';

/** 1 行目が profile のパス、2 行目が実行ポリシー。読めなければ null。 */
export function parseProfileProbe(shell: ShellProfile['shell'], stdout: string): ShellProfile | null {
  const lines = stdout.replace(/^﻿/, '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
  if (lines.length < 2 || lines[0] === '') return null;
  return { shell, file: lines[0]!, policy: lines[1]! };
}

type Run = (exe: string, args: string[]) => string | null;

const realRun: Run = (exe, args) => {
  try {
    return execFileSync(exe, args, { encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
};

/** 入っているシェルすべてに聞く。入っていないものは飛ばし、同じ profile は 1 つにする。 */
export function resolveShellProfiles(run: Run = realRun): ShellProfile[] {
  const out: ShellProfile[] = [];
  for (const [shell, exe] of [['powershell', 'powershell.exe'], ['pwsh', 'pwsh']] as const) {
    const text = run(exe, ['-NoProfile', '-NonInteractive', '-Command', PROBE]);
    const p = text === null ? null : parseProfileProbe(shell, text);
    if (p && !out.some((o) => o.file.toLowerCase() === p.file.toLowerCase())) out.push(p);
  }
  return out;
}

let cache: { at: number; value: ShellProfile[] } | null = null;

/** 状態を測るたびに子プロセスを起こさないよう、1 分は覚えておく。 */
export function cachedShellProfiles(now: number = Date.now(), run?: Run): ShellProfile[] {
  if (cache && now - cache.at < 60_000) return cache.value;
  const value = resolveShellProfiles(run);
  cache = { at: now, value };
  return value;
}
