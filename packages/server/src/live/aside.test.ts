import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../db/open.ts';
import { IndexerService } from '../indexer/service.ts';
import { claudeTranscriptSource } from '../provider/claude-code/transcript/source.ts';
import type { LiveSession } from '../provider/claude-code/types.ts';
import { logQueries, unnarrowedScans } from '../../test/queryLog.ts';
import { ASIDE_SETTLE_MS, AsideReader } from './aside.ts';

// 本体は入力を受け付けていて、裏でサブエージェントだけが動いている。Claude の登録はこのとき busy としか書かない。
const SID = 'cccccccc-0000-4000-8000-000000000001';
const at = (s: number) => Date.UTC(2026, 9, 7, 1, 0, s);
const T = (s: number) => new Date(at(s)).toISOString();
const base = (s: number) => ({ uuid: `x${s}-${Math.random()}`, timestamp: T(s), cwd: '/w/aside', sessionId: SID });
const user = (s: number, content: unknown) => ({ type: 'user', message: { role: 'user', content }, ...base(s) });
const toolUse = (s: number, id: string, name: string, input: unknown) => ({ type: 'assistant', message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id, name, input }] }, ...base(s) });
const result = (s: number, id: string, text: string, extra: Record<string, unknown> = {}) => ({ ...user(s, [{ type: 'tool_result', tool_use_id: id, content: text, is_error: false }]), ...extra });
const say = (s: number, text: string) => ({ type: 'assistant', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text }] }, ...base(s) });
const system = (s: number, subtype: string) => ({ type: 'system', subtype, ...base(s) });
const notify = (s: number, agentId: string) => user(s, `<task-notification>\n<task-id>${agentId}</task-id>\n<status>completed</status>\n<summary>Agent finished</summary>\n</task-notification>`);
const launched = (agentId: string) => ({ toolUseResult: { agentId, status: 'async_launched', isAsync: true } });
/** 裏の担当を 1 本起動して、本体のターンを 10 秒で終える。 */
const launchAndEnd = () => [
  user(0, 'レビューを裏で回して'),
  toolUse(1, 'toolu_a1', 'Agent', { description: 'コードレビュー', prompt: 'p', run_in_background: true }),
  result(2, 'toolu_a1', 'Async agent launched', launched('aaa1')),
  say(3, '返ってきたら直します'),
  system(10, 'stop_hook_summary'),
  system(10, 'turn_duration'),
];
const END = at(10);

let dir: string;
let db: Db;

function write(rows: unknown[]) {
  const file = path.join(dir, 'projects', '-w-aside', `${SID}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}
async function index(rows: unknown[]) {
  write(rows);
  await new IndexerService({ db, deviceId: 'd', transcript: claudeTranscriptSource({ claudeDir: dir }), isRunning: () => false }).fullScan();
}
const busy = (over: Partial<LiveSession> = {}): LiveSession => ({ sessionId: SID, status: 'busy', name: null, nameSource: null, cwd: '/w/aside', pid: 1, statusAt: at(0), ...over });
const read = (live: LiveSession[], now: number) => new AsideReader(db).apply(live, now);

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-aside-')); db = openDb(':memory:'); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('裏だけ動いている（サブエージェント）', () => {
  it('ターンが終わって落ち着いたのに作業中のままなら、裏で動いている本数を付ける', async () => {
    await index(launchAndEnd());
    expect(read([busy()], END + ASIDE_SETTLE_MS)).toEqual([{ ...busy(), aside: { shell: false, agents: 1 } }]);
  });
  it('ターンが終わった直後は付けない（裏の無いターンでも、休みへ移るまで少しかかる）', async () => {
    await index(launchAndEnd());
    expect(read([busy()], END + ASIDE_SETTLE_MS - 1)).toEqual([busy()]);
  });
  it('作業中になったのがターンの終わりより後なら裏だけとはせず、本文に動きが無い印を付ける（休み中の自動圧縮か、指示が索引にまだ載っていない）', async () => {
    await index(launchAndEnd());
    const l = busy({ statusAt: END + 500 });
    expect(read([l], END + 10_000)).toEqual([{ ...l, noTurn: true }]);
  });
  it('圧縮の記録が書かれても、本文に動きが無い印は外さない。指示、知らせ、返答が載ったら外す', async () => {
    const l = busy({ statusAt: at(60) });
    const compacted = [{ ...system(90, 'compact_boundary'), content: 'Conversation compacted' }, { ...user(90, 'This session is being continued from a previous conversation.'), isCompactSummary: true }, { ...system(90, 'informational'), content: 'Compacted while idle' }];
    await index([...launchAndEnd(), ...compacted]);
    expect(read([l], at(91))).toEqual([{ ...l, noTurn: true }]);
    for (const next of [user(92, '次はこれ'), notify(92, 'aaa1'), say(92, '続けます')]) {
      await index([...launchAndEnd(), ...compacted, next]);
      expect(read([l], at(95))).toEqual([l]);
    }
  });
  it('ターンの終わりの後に新しい指示、知らせ、返答があれば付けない', async () => {
    for (const next of [user(12, '次はこれ'), notify(12, 'aaa1'), say(12, '続けます')]) {
      await index([...launchAndEnd(), next]);
      expect(read([busy()], END + 10_000)).toEqual([busy()]);
    }
  });
  it('報告がもう到着した知らせと、まだ報告していない途中の知らせは、本体の動きとみなさない', async () => {
    // 2.1.332 では、サブエージェントの報告は SubagentHandback で先に届き、終わりの知らせはターンの終わりの後に来る。
    // この知らせも、自分の裏の作業を待つ途中の知らせも、本体を再開させない（実物の記録で確かめた）。
    const handedBack = user(12, '<task-notification>\n<task-id>aaa1</task-id>\n<status>completed</status>\n<summary>Agent "レビュー" finished</summary>\n<result>This agent\'s report was delivered to you as a message from "aaa1" (its SubagentHandback call). Read it there; it is not repeated here.\n</result>\n</task-notification>');
    const interim = user(12, '<task-notification>\n<task-id>aaa1</task-id>\n<status>completed</status>\n<summary>Agent "レビュー" is waiting on its own background work</summary>\n<note>This agent stopped with background work of its own still running. It may resume on its own when that work completes or reports, and the same task-id notifies again if it does; the result below may be interim.</note>\n<result>This agent has not reported yet: it is waiting on its own background work and will deliver its report through SubagentHandback when that finishes.\n</result>\n</task-notification>');
    // 終わった本は数えない。ほかの本がまだ動いていて、登録が busy のままの場面にあたる。
    for (const [next, agents] of [[handedBack, 0], [interim, 1]] as const) {
      db = openDb(':memory:'); // 同じ索引に書き直すと、本の数え方が前の場面を引きずる
      await index([...launchAndEnd(), next]);
      expect(read([busy()], END + 10_000)[0]!.aside).toEqual({ shell: false, agents });
    }
  });
  it('ターンの終わりの後に来た要約などの記録は、本体の動きとみなさない', async () => {
    await index([...launchAndEnd(), system(30, 'away_summary')]);
    expect(read([busy()], END + 10_000)[0]!.aside).toEqual({ shell: false, agents: 1 });
  });
  it('裏の担当が数えられなくても（workflow など）、作業中のままなら 0 本として付ける', async () => {
    await index([user(0, '流して'), say(3, '流しました'), system(10, 'turn_duration')]);
    expect(read([busy()], END + 10_000)[0]!.aside).toEqual({ shell: false, agents: 0 });
  });
  it('登録の読み直し（500 ミリ秒ごと）では、セッションの全行を見る問い合わせを出さない', async () => {
    // 長いセッションでは、主線を parent_agent is null で絞ったり、要約の鍵を全行の数え上げで作ったりすると、1 周期で数万行を表まで見に行く。
    await index(launchAndEnd());
    const log = logQueries(db);
    const reader = new AsideReader(log.db);
    reader.apply([busy()], END + ASIDE_SETTLE_MS);
    log.ran.length = 0;
    expect(reader.apply([busy()], END + ASIDE_SETTLE_MS + 500)[0]!.aside).toEqual({ shell: false, agents: 1 });
    expect(log.ran.length).toBeGreaterThan(0);
    expect(unnarrowedScans(db, log.ran)).toEqual([]);
  });
  it('作業中でないもの、シェルの印が付いたもの、hangar が知らない会話はそのまま', async () => {
    await index(launchAndEnd());
    const shell = busy({ aside: { shell: true, agents: 0 } });
    const live = [busy({ status: 'idle' }), shell, busy({ sessionId: 'unknown' })];
    expect(read(live, END + 10_000)).toEqual(live);
  });
});
