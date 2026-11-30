import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HeldAskDto } from '@agent-hangar/shared';
import { openDb, type Db } from '../db/open.ts';
import { touchRow } from '../db/notify.ts';
import { HeldAsks, type HeldSendResult } from './held.ts';

let db: Db;
let sent: HeldAskDto[][];
let local: { id: string; text: string }[];
let remote: { id: string; text: string }[];
let localResult: HeldSendResult;
let remoteResult: HeldSendResult;
let held: HeldAsks;
const ME = 'mac';

const opt = (label: string) => ({ label, description: `${label}の説明` });
const input = { questions: [{ question: 'どれで？', header: '方式', multiSelect: false, options: [opt('案 A（推奨）'), opt('案 B'), opt('あとで決める')] }, { question: '色は？', multiSelect: false, options: [opt('赤'), opt('青')] }] };

function session(id: string, extra: { deleted?: boolean; status?: string; trashed?: boolean } = {}): void {
  db.prepare('insert into sessions (id, provider, provider_session_id, cwd, home_device, updated_at, deleted_at, origin_device) values (?,?,?,?,?,?,?,?)').run(id, 'claude-code', `p-${id}`, '/w', ME, 1, extra.deleted ? 5 : null, ME);
  if (extra.status || extra.trashed) db.prepare('insert into session_states (session_id, status, trashed_at, updated_at, origin_device) values (?,?,?,?,?)').run(id, extra.status ?? null, extra.trashed ? 7 : null, 1, ME);
}
const rows = () => db.prepare('select id, deleted_at from held_asks').all() as { id: string; deleted_at: number | null }[];

beforeEach(() => {
  db = openDb(':memory:');
  sent = [];
  local = [];
  remote = [];
  localResult = { ok: true };
  remoteResult = { ok: true };
  held = new HeldAsks({ db, deviceId: ME, now: () => 5000, language: () => 'ja', contextOf: (sid) => (sid === 's1' ? '先ほどの調査では 2 案ありました。' : null), broadcast: (h) => { sent.push(h); } });
  held.setPorts({ sendLocal: async (id, text) => { local.push({ id, text }); return localResult; }, sendRemote: async (id, text) => { remote.push({ id, text }); return remoteResult; } });
});
afterEach(() => { db.close(); });

describe('HeldAsks（仮に進めた質問）', () => {
  it('record は推奨の案を chosen にして 1 行書き、list と held.changed に出る', () => {
    session('s1');
    const off = held.start();
    const dto = held.record({ sessionId: 's1', toolInput: input, by: 'away' });
    expect(dto).toMatchObject({ sessionId: 's1', deviceId: ME, by: 'away', at: 5000, context: '先ほどの調査では 2 案ありました。' });
    expect(dto!.questions.map((q) => q.chosen)).toEqual(['案 A（推奨）', null]);
    expect(dto!.questions[0]!.options.map((o) => o.label)).toEqual(['案 A（推奨）', '案 B']);
    expect(held.list()).toEqual([dto]);
    expect(sent.at(-1)).toEqual([dto]);
    off();
  });

  it('あとで決める（later）では、ほかの問いに答えた label を chosen にする', () => {
    session('s1');
    const dto = held.record({ sessionId: 's1', toolInput: input, answers: { 'どれで？': 'あとで決める', '色は？': '青' }, by: 'later' });
    expect(dto!.by).toBe('later');
    expect(dto!.questions.map((q) => q.chosen)).toEqual(['案 A（推奨）', '青']);
  });

  it('context が取れなければ null、質問の形が合わなければ記録しない', () => {
    session('s2');
    expect(held.record({ sessionId: 's2', toolInput: input, by: 'away' })!.context).toBeNull();
    expect(held.record({ sessionId: 's2', toolInput: { questions: [] }, by: 'away' })).toBeNull();
    expect(rows()).toHaveLength(1);
  });

  it('list は Done・削除・ごみ箱の会話の分を除く', () => {
    session('a');
    session('d', { status: 'done' });
    session('x', { deleted: true });
    session('t', { trashed: true });
    for (const id of ['a', 'd', 'x', 't']) held.record({ sessionId: id, toolInput: input, by: 'away' });
    expect(held.list().map((h) => h.sessionId)).toEqual(['a']);
  });

  it('keep は行を消し、held.changed を配る', () => {
    session('s1');
    held.start();
    const dto = held.record({ sessionId: 's1', toolInput: input, by: 'away' })!;
    expect(held.keep(dto.id)).toBe(true);
    expect(held.list()).toEqual([]);
    expect(sent.at(-1)).toEqual([]);
    expect(held.keep(dto.id)).toBe(false);
    expect(held.keep('none')).toBe(false);
  });

  it('change は変えた問いだけを日本語で会話へ送り、送れたら行を消す（この PC の会話は sendLocal）', async () => {
    session('s1');
    const dto = held.record({ sessionId: 's1', toolInput: input, by: 'away' })!;
    const r = await held.change(dto.id, ['案 B', '赤']);
    expect(r).toEqual({ ok: true });
    expect(local).toEqual([{ id: 's1', text: '質問「どれで？」の回答を「案 B」に変更します。質問「色は？」の回答を「赤」に変更します。仮に進めた内容を再確認してください。' }]);
    expect(remote).toEqual([]);
    expect(held.list()).toEqual([]);
  });

  it('change は複数の問いの変更を 1 通にまとめる', async () => {
    session('s1');
    const dto = held.record({ sessionId: 's1', toolInput: input, by: 'away' })!;
    await held.change(dto.id, ['案 B', '青']);
    expect(local[0]!.text).toBe('質問「どれで？」の回答を「案 B」に変更します。質問「色は？」の回答を「青」に変更します。仮に進めた内容を再確認してください。');
  });

  it('別の PC の会話は sendRemote で送る', async () => {
    session('s1');
    const dto = held.record({ sessionId: 's1', toolInput: input, by: 'away' })!;
    db.prepare('update held_asks set device_id = ? where id = ?').run('win', dto.id);
    expect(await held.change(dto.id, ['案 B', '赤'])).toEqual({ ok: true });
    expect(remote).toHaveLength(1);
    expect(local).toEqual([]);
  });

  it('送れなければ行を残して理由を返す', async () => {
    session('s1');
    const dto = held.record({ sessionId: 's1', toolInput: input, by: 'away' })!;
    localResult = { ok: false, reason: 'session-unknown' };
    expect(await held.change(dto.id, ['案 B', '赤'])).toEqual({ ok: false, reason: 'send-failed', detail: 'session-unknown' });
    expect(held.list()).toHaveLength(1);
  });

  it('change は、無い id、数の違う答え、選択肢に無い label を断る。変えていなければ送らずに消す', async () => {
    session('s1');
    const dto = held.record({ sessionId: 's1', toolInput: input, by: 'away' })!;
    expect(await held.change('none', ['案 B', '赤'])).toEqual({ ok: false, reason: 'unknown' });
    expect(await held.change(dto.id, ['案 B'])).toEqual({ ok: false, reason: 'bad-answers' });
    expect(await held.change(dto.id, ['案 B', '緑'])).toEqual({ ok: false, reason: 'bad-answers' });
    expect(local).toEqual([]);
    expect(held.list()).toHaveLength(1);
    const rec = held.record({ sessionId: 's1', toolInput: { questions: [input.questions[0], { ...input.questions[1], options: [opt('赤（推奨）'), opt('青')] }] }, by: 'away' })!;
    expect(await held.change(rec.id, ['案 A（推奨）', '赤（推奨）'])).toEqual({ ok: true });
    expect(local).toEqual([]);
    expect(held.list().map((h) => h.id)).toEqual([dto.id]);
  });

  it('chosen が null の問いは、どの答えも変更とみなして送る', async () => {
    session('s1');
    const dto = held.record({ sessionId: 's1', toolInput: input, by: 'away' })!;
    expect(await held.change(dto.id, ['案 A（推奨）', '赤'])).toEqual({ ok: true });
    expect(local).toHaveLength(1);
    expect(local[0]!.text).toContain('赤');
    expect(local[0]!.text).not.toContain('案 A');
  });

  it('会話を Done にする、削除する（行の変化）と、この PC の行を消して配り直す', () => {
    session('s1');
    session('s2');
    held.start();
    held.record({ sessionId: 's1', toolInput: input, by: 'away' });
    held.record({ sessionId: 's2', toolInput: input, by: 'away' });
    db.prepare("insert into session_states (session_id, status, updated_at, origin_device) values ('s1','done',9,?)").run(ME);
    touchRow(db, 'session_states', 's1');
    expect(held.list().map((h) => h.sessionId)).toEqual(['s2']);
    expect(rows().filter((r) => r.deleted_at === null).map((r) => r.id)).toHaveLength(1);
    expect(sent.at(-1)!.map((h) => h.sessionId)).toEqual(['s2']);
    db.prepare("update sessions set deleted_at = 9 where id = 's2'").run();
    touchRow(db, 'sessions', 's2');
    expect(held.list()).toEqual([]);
    expect(rows().every((r) => r.deleted_at !== null)).toBe(true);
  });

  it('同じ内容なら held.changed を重ねて配らない', () => {
    session('s1');
    held.start();
    held.record({ sessionId: 's1', toolInput: input, by: 'away' });
    const n = sent.length;
    touchRow(db, 'sessions', 's1');
    expect(sent).toHaveLength(n);
  });
});
