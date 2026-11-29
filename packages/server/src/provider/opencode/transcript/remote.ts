import fs from 'node:fs';
import path from 'node:path';
import { isSafeKeyId } from '@agent-hangar/shared';
import type { TranscriptSink, TranscriptSource } from '../../../agent/types.ts';
import type { Db } from '../../../db/open.ts';
import { readStoredPage } from '../../../transcript/stored.ts';
import { convertMessages, settledCount } from './convert.ts';

/**
 * ほかの PC からダウンロードした opencode の本文のコピーを、閲覧のために索引へ入れる面（docs/design.md「opencode の本文の同期」）。
 *
 * コピーは同期の puller が `~/.agent-hangar/remote/<元の PC>/opencode/<会話>.json` に置く export の JSON（info と、古い順の messages）である。
 * ローカルの会話と同じ変換（convert.ts の convertMessages）に通し、作り直しの束（reset）として sink に渡す。読む側はローカルの会話と同じ transcript/stored.ts である。
 * 束には元の PC（remoteDevice）を付ける。索引は他端末のコピーとして書く（会話の行には書かず、行がまだ到着していなければ書かない）。
 *
 * 見る契機は、索引が始まったときと refresh（コピーがダウンロードされたときと、会話の行が到着したとき。boot/indexing.ts）である。
 * 同じ会話のコピーが何台分もあれば、本文のいちばん新しいものを選ぶ。
 * この PC で動いている会話と、この PC の書き出し（`opencode/export/<会話>.json`）の方が新しい会話には入れない（ローカルのコピーの面が受け持つ）。
 * どのコピーを入れたかの印（コピーの大きさと更新時刻）は marks に残し、変わっていなければ読み直さない。印は hangar を再起動ても残す（sync_state）。
 */

export type RemoteOpencodeOptions = {
  db: Db;
  /** ほかの PC からダウンロードした本文のディレクトリ（`~/.agent-hangar/remote`）。 */
  remoteRoot: string;
  /** この PC の書き出しのディレクトリ（`~/.agent-hangar/opencode/export`）。 */
  exportDir: string;
  /** 会話ごとの、入れたコピーの印。 */
  marks: { get(providerSessionId: string): string | null; set(providerSessionId: string, value: string | null): void };
  /** その会話がこの PC で動いているか。 */
  isRunningHere: (providerSessionId: string) => boolean;
  log?: (line: string) => void;
};

type Copy = { device: string; file: string; size: number; mtimeMs: number };
type Parsed = { directory: string | null; messages: unknown[]; last: number };

const NAME_RE = /^(.+)\.json$/;
const SAFE_DEVICE = /^[A-Za-z0-9._-]+$/;
/** 入れても本文が無かったコピーの印に添える。 */
const EMPTY = '#empty';

/** export の JSON を読む。本文のいちばん新しい時刻（info.time.updated とメッセージの時刻の最大）も求める。読めなければ null。 */
function parseExport(file: string): Parsed | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as { info?: { time?: { updated?: unknown }; location?: { directory?: unknown } }; messages?: unknown };
    if (!Array.isArray(v.messages)) return null;
    let last = typeof v.info?.time?.updated === 'number' ? v.info.time.updated : 0;
    for (const m of v.messages) {
      const t = (m as { time?: { created?: unknown; completed?: unknown } } | null)?.time;
      for (const x of [t?.created, t?.completed]) if (typeof x === 'number' && x > last) last = x;
    }
    const dir = v.info?.location?.directory;
    return { directory: typeof dir === 'string' && dir !== '' ? dir : null, messages: v.messages, last };
  } catch {
    return null;
  }
}

export class RemoteOpencodeTranscripts implements TranscriptSource {
  readonly readPage = readStoredPage;
  private sink: TranscriptSink | null = null;

  constructor(private readonly o: RemoteOpencodeOptions) {}

  start(sink: TranscriptSink): void {
    this.sink = sink;
    this.refresh();
  }

  stop(): void {
    this.sink = null;
  }

  /** コピーを見直し、変わった会話を入れる。入れた会話の数を返す。索引が始まる前は何もしない。 */
  refresh(): number {
    if (!this.sink) return 0;
    let n = 0;
    for (const [id, copies] of this.copies()) {
      try {
        if (this.apply(id, copies)) n++;
      } catch (e) {
        (this.o.log ?? ((l: string) => { console.warn(l); }))(`[opencode] could not read a transcript from another PC: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return n;
  }

  /** ディレクトリにあるコピーを、会話ごとにまとめる。リンクと、形の違う名前は読まない。 */
  private copies(): Map<string, Copy[]> {
    const out = new Map<string, Copy[]>();
    let devices: fs.Dirent[];
    try { devices = fs.readdirSync(this.o.remoteRoot, { withFileTypes: true }); } catch { return out; }
    for (const d of devices) {
      if (!d.isDirectory() || !SAFE_DEVICE.test(d.name) || d.name === '.' || d.name === '..') continue;
      const folder = path.join(this.o.remoteRoot, d.name, 'opencode');
      let names: fs.Dirent[];
      try { names = fs.readdirSync(folder, { withFileTypes: true }); } catch { continue; }
      for (const f of names) {
        const m = NAME_RE.exec(f.name);
        if (!f.isFile() || !m || !isSafeKeyId(m[1]!)) continue;
        const file = path.join(folder, f.name);
        let st: fs.Stats;
        try { st = fs.lstatSync(file); } catch { continue; }
        if (!st.isFile()) continue;
        const list = out.get(m[1]!) ?? [];
        list.push({ device: d.name, file, size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
        out.set(m[1]!, list);
      }
    }
    return out;
  }

  private apply(id: string, copies: Copy[]): boolean {
    const mark = copies.map((c) => `${c.device}:${c.size}:${c.mtimeMs}`).sort().join('|');
    // 会話の行が到着していない（または消した）なら、まだ入れない。印も付けず、行が到着した後の refresh で入れる。
    const row = this.o.db.prepare("select id from sessions where provider = 'opencode' and provider_session_id = ? and deleted_at is null").get(id) as { id: string } | undefined;
    if (!row) return false;
    // 同じコピーを入れてあれば読み直さない。ただし索引の本文が消えていれば（ゴミ箱から戻した会話など）入れ直す。
    // 入れても本文が無かったコピー（まだ何も話していない会話）は、印に EMPTY を添えて覚え、コピーが変わるまで飛ばす。
    // 本文が無いのを「消えた」と取り違えると、他の PC の会話の行が到着するたびに作り直し、作り直しが event_fts を全部なめる（2026-11-14、Windows で 9 秒止まった）。
    const saved = this.o.marks.get(id);
    if (saved === `${mark}${EMPTY}`) return false;
    if (saved === mark && this.hasBody(row.id)) return false;
    // この PC で動いている会話は、ローカルのコピーの面が受け持つ。止まった後に見直せるよう、印は付けない。
    if (this.o.isRunningHere(id)) return false;
    let best: { copy: Copy; parsed: Parsed } | null = null;
    for (const c of copies) {
      const parsed = parseExport(c.file);
      if (parsed && (!best || parsed.last > best.parsed.last)) best = { copy: c, parsed };
    }
    if (!best) return false;
    const local = parseExport(path.join(this.o.exportDir, `${id}.json`));
    if (local && local.last >= best.parsed.last) {
      this.o.marks.set(id, mark);
      return false;
    }
    const sink = this.sink;
    if (!sink) return false;
    const take = best.parsed.messages.slice(0, settledCount(best.parsed.messages));
    sink.batch({
      agent: 'opencode', providerSessionId: id, agentId: null, reset: true,
      ...(best.parsed.directory ? { cwd: best.parsed.directory } : {}),
      records: convertMessages(take),
      remoteDevice: best.copy.device,
    });
    this.o.marks.set(id, this.hasBody(row.id) ? mark : `${mark}${EMPTY}`);
    return true;
  }

  private hasBody(sessionId: string): boolean {
    return this.o.db.prepare("select 1 from agent_events where session_id = ? and agent_key = '' limit 1").get(sessionId) !== undefined;
  }
}
