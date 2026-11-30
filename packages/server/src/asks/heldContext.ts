import type { EventsPageDto } from '@agent-hangar/shared';
import type { ReadOpts } from '../agent/types.ts';
import type { Db } from '../db/open.ts';
import { readEvents } from '../transcript/read.ts';

/**
 * 仮に進めた質問の context（asks/held.ts）。会話が質問の直前に書いた説明を、記録（索引）から読む。
 * 質問の呼び出し（AskUserQuestion）の直前の assistant の行。呼び出しがまだ索引に無ければ、最後の assistant の行。
 * 主線の行だけを見る（サブエージェントの行は除く）。取れなければ null。
 */
export function heldContextOf(db: Db, read: (db: Db, sessionId: string, opts: ReadOpts) => EventsPageDto = readEvents): (sessionId: string) => string | null {
  const ask = db.prepare("select max(seq) m from event_index where session_id = ? and ifnull(parent_agent, '') = '' and kind = 'tool_call' and tool_name = 'AskUserQuestion'");
  const before = db.prepare("select max(seq) m from event_index where session_id = ? and ifnull(parent_agent, '') = '' and kind = 'assistant' and seq < ?");
  return (sessionId) => {
    try {
      const call = (ask.get(sessionId) as { m: number | null }).m;
      const seq = (before.get(sessionId, call ?? Number.MAX_SAFE_INTEGER) as { m: number | null }).m;
      if (seq === null) return null;
      const e = read(db, sessionId, { fromSeq: seq, limit: 1 }).events.find((x) => x.seq === seq);
      return e && e.kind === 'assistant' && e.text.trim() !== '' ? e.text.trim() : null;
    } catch {
      return null;
    }
  };
}
