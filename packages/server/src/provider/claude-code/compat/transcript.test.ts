import { describe, expect, it } from 'vitest';
import { isTranscriptDrift, transcriptDrifts, transcriptWatcher } from './transcript.ts';
import type { Drift } from './types.ts';

const t = (value: string): Drift => ({ contract: 'transcript', value, version: null });

describe('transcriptDrifts', () => {
  it('使用制限の合成の行は、枠の名前とリセットの時刻（数）を見る', () => {
    const base = { type: 'assistant', error: 'rate_limit', message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] } };
    expect(transcriptDrifts({ ...base, quotaLimits: { resetsAt: 1, rateLimitType: 'five_hour' } })).toEqual([]);
    expect(transcriptDrifts({ ...base, quotaLimits: { resetsAt: 1, rateLimitType: 'seven_day_opus' } })).toEqual([]);
    // 制限の情報を持たない rate_limit（一時の混雑など）は、使用制限ではないのでずれにしない。
    expect(transcriptDrifts(base)).toEqual([]);
    expect(transcriptDrifts({ ...base, quotaLimits: { resetsAt: '1', rateLimitType: 'five_hour' } })).toEqual([t('rate_limit.resetsAt=(missing)')]);
    expect(transcriptDrifts({ ...base, quotaLimits: { resetsAt: 1, rateLimitType: 'hourly' } })).toEqual([t('rate_limit.rateLimitType=hourly')]);
  });
  it('記録に残った使用制限の値は、今も知らない値と欠けのときだけずれ', () => {
    expect(isTranscriptDrift('rate_limit.rateLimitType=hourly')).toBe(true);
    expect(isTranscriptDrift('rate_limit.rateLimitType=five_hour')).toBe(false);
    expect(isTranscriptDrift('rate_limit.resetsAt=(missing)')).toBe(true);
  });
  it('continued-in は移った先の ID（continuedInSessionId）を見る。無ければ欠けとしてずれにする', () => {
    expect(transcriptDrifts({ type: 'continued-in', sessionId: 'a', continuedInSessionId: 'b' })).toEqual([]);
    expect(transcriptDrifts({ type: 'continued-in', sessionId: 'a' })).toEqual([t('continued-in.continuedInSessionId=(missing)')]);
    expect(isTranscriptDrift('continued-in.continuedInSessionId=(missing)')).toBe(true);
  });
  it('知っている行はずれを出さない', () => {
    for (const r of [
      { type: 'user', message: { role: 'user', content: 'こんにちは' } },
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'x' }, { type: 'image' }, { type: 'document' }, { type: 'tool_result', tool_use_id: 't', content: 'ok' }] } },
      { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '' }, { type: 'tool_use', id: 't', name: 'Bash', input: {} }] } },
      { type: 'system', subtype: 'turn_duration' },
      { type: 'attachment', attachment: { type: 'queued_command', prompt: 'x', commandMode: 'prompt' } },
      { type: 'ai-title', aiTitle: 'x' },
      { type: 'summary', summary: 'x' },
    ]) expect(transcriptDrifts(r), JSON.stringify(r)).toEqual([]);
    expect(transcriptDrifts('x')).toEqual([]);
    expect(transcriptDrifts(null)).toEqual([]);
  });
  it('isolation-latch（2.1.295 で現れた、side と sessionId だけの行）は meta として知っている', () => {
    expect(transcriptDrifts({ type: 'isolation-latch', side: 'connectors', sessionId: 's' })).toEqual([]);
  });
  it('tools-used（2.1.311 で現れた、tools と sessionId だけの行）は meta として知っている', () => {
    expect(transcriptDrifts({ type: 'tools-used', tools: ['ToolSearch', 'Bash'], sessionId: 's' })).toEqual([]);
    expect(isTranscriptDrift('type=tools-used')).toBe(false);
  });
  it('session-owner（2.1.319 で現れた、accountUuid・organizationUuid・sessionId だけの行）は meta として知っている', () => {
    expect(transcriptDrifts({ type: 'session-owner', accountUuid: 'a', organizationUuid: 'o', sessionId: 's' })).toEqual([]);
    expect(isTranscriptDrift('type=session-owner')).toBe(false);
  });
  it('api-request-route と data-flow-records（2.1.337 で現れた、経路とプラグインのフックの記録）は meta として知っている', () => {
    expect(transcriptDrifts({ type: 'api-request-route', provider: 'p', credential: 'c', sessionId: 's' })).toEqual([]);
    expect(transcriptDrifts({ type: 'data-flow-records', v: 1, sessionId: 's', records: [{ tool_name: 't', event_id: 'e', plugin_id: 'p' }], snapshot: {} })).toEqual([]);
    expect(isTranscriptDrift('type=api-request-route')).toBe(false);
    expect(isTranscriptDrift('type=data-flow-records')).toBe(false);
  });
  it('derived-from と data-flow-incomplete（2.1.358 で現れた、派生元の会話とデータの流れの記録）は meta として知っている', () => {
    expect(transcriptDrifts({ type: 'derived-from', v: 1, sessionId: 's', sessions: [{ type: 'claude_code_session', id: 'a', via: 'compact' }] })).toEqual([]);
    expect(transcriptDrifts({ type: 'data-flow-incomplete', v: 1, sessionId: 's', codes: [9, 4] })).toEqual([]);
    expect(isTranscriptDrift('type=derived-from')).toBe(false);
    expect(isTranscriptDrift('type=data-flow-incomplete')).toBe(false);
  });
  it('call-started（2.1.358 で現れた、ツールの呼び出しの開始の記録）は捨てる種類として知っている', () => {
    expect(transcriptDrifts({ type: 'call-started', sessionId: 's', toolUseId: 't', name: 'Bash', input: {} })).toEqual([]);
    expect(isTranscriptDrift('type=call-started')).toBe(false);
  });
  it('api-request 系の行（2.1.300 で現れた、API の要求の記録）は捨てる種類として知っている', () => {
    for (const type of ['api-request', 'api-request-blob', 'api-request-shape']) {
      expect(transcriptDrifts({ type, sessionId: 's' }), type).toEqual([]);
      expect(isTranscriptDrift(`type=${type}`), type).toBe(false);
    }
  });
  it('知らない行の種類と system の種類を返す。添付は、知らない種類が文字の prompt を持つときだけ返す。無いものは (missing) と書く', () => {
    expect(transcriptDrifts({ type: 'brand-new' })).toEqual([t('type=brand-new')]);
    expect(transcriptDrifts({ sessionId: 'x' })).toEqual([t('type=(missing)')]);
    expect(transcriptDrifts({ type: 'system', subtype: 'turn_end' })).toEqual([t('system.subtype=turn_end')]);
    expect(transcriptDrifts({ type: 'system' })).toEqual([t('system.subtype=(missing)')]);
    expect(transcriptDrifts({ type: 'attachment', attachment: { type: 'brand_new' } })).toEqual([]);
    expect(transcriptDrifts({ type: 'attachment', attachment: { type: 'queued_prompt', prompt: 'x' } })).toEqual([t('attachment.type=queued_prompt')]);
    expect(transcriptDrifts({ type: 'attachment' })).toEqual([t('attachment.type=(missing)')]);
  });
  it('知らない本文の塊は、種類ごとに 1 つだけ返す', () => {
    expect(transcriptDrifts({ type: 'assistant', message: { content: [{ type: 'server_tool_use' }, { type: 'server_tool_use' }, { type: 'text', text: '' }, 'loose'] } })).toEqual([
      t('assistant.content=server_tool_use'),
      t('assistant.content=(missing)'),
    ]);
    expect(transcriptDrifts({ type: 'user', message: { content: [{ type: 'audio' }] } })).toEqual([t('user.content=audio')]);
  });
});

describe('transcriptWatcher', () => {
  it('since より古い版の行と、版の分からない行は見ない。版の無い行は直前の行の版を継ぐ', () => {
    const seen: Drift[] = [];
    const watch = transcriptWatcher({ sink: { note: (d) => seen.push(d) }, since: () => '2.1.292' });
    watch({ type: 'old-meta' });
    watch({ type: 'user', message: { content: 'x' }, version: '2.1.100' });
    watch({ type: 'old-meta' });
    watch({ type: 'system', subtype: 'turn_end', version: '2.1.300' });
    watch({ type: 'new-meta' });
    watch({ type: 'system', subtype: 'turn_end2', version: '2.1.292' });
    expect(seen).toEqual([
      { contract: 'transcript', value: 'system.subtype=turn_end', version: '2.1.300' },
      { contract: 'transcript', value: 'type=new-meta', version: '2.1.300' },
      { contract: 'transcript', value: 'system.subtype=turn_end2', version: '2.1.292' },
    ]);
  });
});
