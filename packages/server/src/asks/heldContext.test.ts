import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TranscriptEvent } from '@agent-hangar/shared';
import { openDb, type Db } from '../db/open.ts';
import { heldContextOf } from './heldContext.ts';

let db: Db;
const ev = (seq: number, kind: string, tool?: string) => db.prepare('insert into event_index (session_id, seq, kind, byte_offset, byte_length, file_path_ref, tool_name) values (?,?,?,?,?,?,?)').run('s1', seq, kind, 0, 0, 'f', tool ?? null);
const texts: Record<number, TranscriptEvent> = {
  2: { kind: 'assistant', seq: 2, text: '調べたところ、案は 2 つあります。' },
  4: { kind: 'assistant', seq: 4, text: 'あとの文' },
};
const read = (_db: Db, _sid: string, o: { fromSeq?: number | null }) => ({ sessionId: 's1', events: texts[o.fromSeq ?? -1] ? [texts[o.fromSeq!]!] : [], total: 1, nextSeq: null });

beforeEach(() => { db = openDb(':memory:'); });
afterEach(() => { db.close(); });

describe('heldContextOf', () => {
  it('質問の呼び出しの直前の assistant の文を返す', () => {
    ev(1, 'user'); ev(2, 'assistant'); ev(3, 'tool_call', 'AskUserQuestion'); ev(4, 'assistant');
    expect(heldContextOf(db, read)('s1')).toBe('調べたところ、案は 2 つあります。');
  });
  it('質問の呼び出しがまだ索引に無ければ、最後の assistant の文', () => {
    ev(1, 'user'); ev(2, 'assistant');
    expect(heldContextOf(db, read)('s1')).toBe('調べたところ、案は 2 つあります。');
  });
  it('文が無ければ null', () => {
    ev(1, 'user');
    expect(heldContextOf(db, read)('s1')).toBeNull();
    expect(heldContextOf(db, () => { throw new Error('x'); })('none')).toBeNull();
  });
});
