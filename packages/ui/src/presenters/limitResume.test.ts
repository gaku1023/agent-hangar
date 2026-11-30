import { describe, expect, it } from 'vitest';
import type { LimitResumeBatchDto, SessionDto } from '@agent-hangar/shared';
import { initialStore, type Store } from '../store/store.ts';
import { translatorOf } from './i18n.ts';
import { presentLimitResumes } from './limitResume.ts';

const batch = (id: string, kind: LimitResumeBatchDto['kind'], sessions: LimitResumeBatchDto['sessions']): LimitResumeBatchDto => ({ id, kind, resetsAt: 1, at: 2, sessions });
const store = (limitResumes: LimitResumeBatchDto[], sessions: Record<string, Partial<SessionDto>> = {}): Store => ({ ...initialStore(), limitResumes, sessions: sessions as Record<string, SessionDto> });
const present = (s: Store) => presentLimitResumes(s, translatorOf(s));

describe('自動で続行の束のカード（presentLimitResumes）', () => {
  it('束が無ければ空', () => {
    expect(present(store([]))).toEqual([]);
  });
  it('束ごとに 1 枚。見出しは枠、件数は「n 件」', () => {
    const p = present(store([batch('b1', 'five_hour', [{ id: 's1', name: 'a' }, { id: 's2', name: 'b' }]), batch('b2', 'weekly', [{ id: 's3', name: 'c' }]), batch('b3', 'other', [{ id: 's4', name: 'd' }])]));
    expect(p.map((c) => [c.id, c.head, c.count])).toEqual([['b1', '5 時間の使用制限', '2 件'], ['b2', '週の使用制限', '1 件'], ['b3', '使用制限', '1 件']]);
  });
  it('行は会話の名前と、実行中かどうか。名前は Store の最新を先に使い、無ければ束の名前、それも無ければ（名前なし）', () => {
    const p = present(store([batch('b1', 'five_hour', [{ id: 's1', name: '古い' }, { id: 's2', name: null }, { id: 's3', name: null }])], { s1: { name: '新しい', live: 'busy' }, s2: { name: null, live: 'idle' } }));
    expect(p[0]!.rows).toEqual([{ id: 's1', name: '新しい', busy: true }, { id: 's2', name: '（名前なし）', busy: false }, { id: 's3', name: '（名前なし）', busy: false }]);
  });
});
