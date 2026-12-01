import fs from 'node:fs';
import path from 'node:path';
import { MCP_CONFIG_DIR } from '../launch/mcpConfig.ts';
import { isRec } from '../compat/types.ts';

/**
 * Claude Code のバックグラウンドのサービス（daemon）が持つジョブの記録（`<CLAUDE_CONFIG_DIR>/jobs/<jobId>/state.json`）。
 *
 * `/bg` で会話をバックグラウンドへ移すと、daemon はその時の起動の引数を respawnFlags に保存し、起動し直すたびにそのまま渡す。
 * hangar が起動した会話なら、そこに hangar の MCP の設定と hook の settings のパス（`<home>/mcp/<hangar の会話の ID>.*`）が入る。
 * hangar はこの記録を、attach の前にそのパスへ今の会話の設定を書くためと、動いているジョブの設定と鍵を消さないために読む。
 * `claude agents --json` の出力には respawnFlags が無く、プロセスの起動も要るので、ファイルを直に読む。
 */

export type JobState = { jobId: string; sessionId: string | null; state: string | null; respawnFlags: string[] };

/** 終わったジョブの状態。これ以外（working、blocked、idle と、知らない状態）は動いているものと見る。 */
const FINISHED: ReadonlySet<string> = new Set(['stopped', 'failed', 'done']);

/** ジョブの ID として受け付ける形。パスに組み込むので、区切りを含むものは通さない。 */
const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function isJobFinished(state: string | null): boolean {
  return state !== null && FINISHED.has(state);
}

/**
 * 1 件のジョブの記録を読む。
 * 読めないとき、形が違うときは、compat の cli のずれとして記録する値（`job-state…=…`）を返す。
 */
export function readJobState(configDir: string, jobId: string): { job: JobState } | { drift: string } {
  if (!JOB_ID.test(jobId)) return { drift: 'job-state=(unreadable)' };
  let text: string;
  try {
    text = fs.readFileSync(path.join(configDir, 'jobs', jobId, 'state.json'), 'utf8');
  } catch {
    return { drift: 'job-state=(unreadable)' };
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { drift: 'job-state=(not-json)' }; }
  if (!isRec(raw)) return { drift: 'job-state=(not-object)' };
  const flags = raw.respawnFlags;
  if (!Array.isArray(flags) || !flags.every((f) => typeof f === 'string')) return { drift: 'job-state.respawnFlags=(missing)' };
  return {
    job: {
      jobId,
      sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
      state: typeof raw.state === 'string' ? raw.state : null,
      respawnFlags: flags as string[],
    },
  };
}

/**
 * 渡したディレクトリ（アカウントごとの CLAUDE_CONFIG_DIR）の jobs のうち、終わっていないジョブ。
 * 2 つ目以降のアカウントの jobs は最初のディレクトリへのリンクなので、実体が同じディレクトリは 1 回だけ読む。
 * 読めない記録は飛ばす。掃除と後始末の判断に使うだけで、ずれは attach の前の読みで記録する。
 */
export function listUnfinishedJobs(configDirs: Iterable<string>): JobState[] {
  const seen = new Set<string>();
  const out: JobState[] = [];
  for (const configDir of configDirs) {
    const jobsDir = path.join(configDir, 'jobs');
    let real: string;
    try { real = fs.realpathSync(jobsDir); } catch { continue; }
    if (seen.has(real)) continue;
    seen.add(real);
    let names: string[];
    try { names = fs.readdirSync(real); } catch { continue; }
    for (const name of names) {
      const r = readJobState(configDir, name);
      if ('job' in r && !isJobFinished(r.job.state)) out.push(r.job);
    }
  }
  return out;
}

/** 起動の引数のうち、その名前の値。`--name value` と `--name=value` の両方を読む。 */
function flagValue(flags: string[], name: string): string | undefined {
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i]!;
    if (f === name) return flags[i + 1];
    if (f.startsWith(`${name}=`)) return f.slice(name.length + 1);
  }
  return undefined;
}

/**
 * パスが hangar の MCP の置き場（`<home>/mcp/`）の直下の、その形の名前のファイルを指すか。
 * 外を指す値、相対パス、下の階層、`..` を含む値、リンクは通さない。利用者のファイルを書き換えないためである。
 */
function inMcpDir(p: string | undefined, home: string, name: RegExp): string | undefined {
  if (!p || !path.isAbsolute(p) || path.normalize(p) !== p) return undefined;
  if (path.dirname(p) !== path.join(path.resolve(home), MCP_CONFIG_DIR) || !name.test(path.basename(p))) return undefined;
  try {
    if (fs.lstatSync(p).isSymbolicLink()) return undefined;
  } catch {
    // 無ければこれから書く。
  }
  return p;
}

/**
 * respawnFlags の `--mcp-config` と `--settings` のうち、hangar の MCP の置き場の中を指すもの。
 * 名前の形は mcpConfig.ts の mcpConfigPath と runSettingsPath に合わせる。
 */
export function mcpRespawnTargets(flags: string[], home: string): { mcpConfig?: string; settings?: string } {
  const mcpConfig = inMcpDir(flagValue(flags, '--mcp-config'), home, /^[A-Za-z0-9_-]{1,64}\.json$/);
  const settings = inMcpDir(flagValue(flags, '--settings'), home, /^[A-Za-z0-9_-]{1,64}\.settings\.json$/);
  return { ...(mcpConfig ? { mcpConfig } : {}), ...(settings ? { settings } : {}) };
}
