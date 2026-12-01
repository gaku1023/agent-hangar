import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LaunchPrepAsked, LaunchPreps } from '../../../runs/launchPrep.ts';
import type { RamItem } from '@agent-hangar/shared';
import { RamLimitError } from '../../../ram/refusal.ts';
import { ledgerPath, prepareLocalModels, type LocalModelsDeps, type PrepareInput } from './prepare.ts';

const GB = 1024 ** 3;
type Row = { key: string; size: number; instances: { id: string; context: number }[] };

/** LM Studio の偽物。呼ばれた順を calls に残す。 */
function fakeLm(rows: Row[], o: { status?: number } = {}) {
  const calls: string[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    calls.push(`${init?.method ?? 'GET'} ${u.host}${u.pathname}${init?.body ? ` ${String(init.body)}` : ''}`);
    if (o.status) return new Response('not found', { status: o.status });
    if (u.pathname === '/api/v1/models') {
      return Response.json({ models: rows.map((r) => ({ type: 'llm', key: r.key, size_bytes: r.size * GB, max_context_length: 262_144, loaded_instances: r.instances.map((x) => ({ id: x.id, config: { context_length: x.context } })) })) });
    }
    const body = JSON.parse(String(init?.body)) as { model?: string; instance_id?: string; context_length?: number };
    if (u.pathname === '/api/v1/models/load') {
      const r = rows.find((x) => x.key === body.model)!;
      r.instances.push({ id: body.model!, context: body.context_length! });
      return Response.json({ type: 'llm', instance_id: body.model, status: 'loaded' });
    }
    if (u.pathname === '/api/v1/models/unload') {
      for (const r of rows) r.instances = r.instances.filter((x) => x.id !== body.instance_id);
      return Response.json({ instance_id: body.instance_id });
    }
    return new Response('?', { status: 404 });
  }) as typeof fetch;
  return { f, calls };
}

let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-lm-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

const deps = (f: typeof fetch, over: Partial<LocalModelsDeps> = {}): LocalModelsDeps => ({ home, context: () => 65_536, isRunning: () => false, totalmem: () => 32 * GB, fetch: f, ...over });
const preps = new LaunchPreps({ broadcast: () => undefined });
const input = (over: Partial<PrepareInput> = {}): PrepareInput => ({
  hangarSessionId: 'h1',
  uses: [{ ref: 'lmstudio/qwen', uses: ['$session'] }],
  providers: [{ id: 'lmstudio', baseURL: 'http://127.0.0.1:1234/v1' }],
  limits: new Map(),
  choice: {},
  prep: preps.begin(undefined),
  ...over,
});

describe('prepareLocalModels', () => {
  it('載っていないモデルを設定の長さで載せ、hangar が載せたと記録する', async () => {
    const lm = fakeLm([{ key: 'qwen', size: 16, instances: [] }]);
    await prepareLocalModels(deps(lm.f), input());
    expect(lm.calls).toEqual(['GET 127.0.0.1:1234/api/v1/models', 'POST 127.0.0.1:1234/api/v1/models/load {"model":"qwen","context_length":65536}']);
    expect(JSON.parse(fs.readFileSync(ledgerPath(home), 'utf8'))).toEqual({ entries: [{ origin: 'http://127.0.0.1:1234', instanceId: 'qwen', model: 'qwen', sessions: ['h1'] }] });
  });

  it('8192 で載っている hangar のモデルは、外して載せ直す', async () => {
    const lm = fakeLm([{ key: 'qwen', size: 16, instances: [{ id: 'qwen', context: 8192 }] }]);
    fs.mkdirSync(path.join(home, 'opencode'));
    fs.writeFileSync(ledgerPath(home), JSON.stringify({ entries: [{ origin: 'http://127.0.0.1:1234', instanceId: 'qwen', model: 'qwen', sessions: ['old'] }] }));
    await prepareLocalModels(deps(lm.f), input());
    expect(lm.calls.slice(1)).toEqual(['POST 127.0.0.1:1234/api/v1/models/unload {"instance_id":"qwen"}', 'POST 127.0.0.1:1234/api/v1/models/load {"model":"qwen","context_length":65536}']);
  });

  it('65536 で載っていれば何もしない', async () => {
    const lm = fakeLm([{ key: 'qwen', size: 16, instances: [{ id: 'qwen', context: 65_536 }] }]);
    await prepareLocalModels(deps(lm.f), input());
    expect(lm.calls).toEqual(['GET 127.0.0.1:1234/api/v1/models']);
  });

  it('手で載せた別のモデルがあり、合わせて収まらなければ聞く', async () => {
    const lm = fakeLm([{ key: 'qwen', size: 16, instances: [] }, { key: 'gemma', size: 15, instances: [{ id: 'gemma', context: 65_536 }] }]);
    await expect(prepareLocalModels(deps(lm.f), input())).rejects.toBeInstanceOf(LaunchPrepAsked);
    expect(lm.calls).toEqual(['GET 127.0.0.1:1234/api/v1/models']);
  });

  it('サブエージェントだけが使うモデルが手で短く載っていても、聞かずに起動へ進む（#882 の再現手順）', async () => {
    const lm = fakeLm([{ key: 'qwen', size: 16, instances: [] }, { key: 'gemma', size: 4, instances: [{ id: 'gemma', context: 8192 }] }]);
    const later = await prepareLocalModels(deps(lm.f), input({ uses: [{ ref: 'lmstudio/qwen', uses: ['$session'] }, { ref: 'lmstudio/gemma', uses: ['scout'], later: true }] }));
    expect(later).toEqual([]);
    expect(lm.calls).toEqual(['GET 127.0.0.1:1234/api/v1/models', 'POST 127.0.0.1:1234/api/v1/models/load {"model":"qwen","context_length":65536}']);
  });

  it('ほかの動いている会話が使う hangar のモデルは外さない', async () => {
    const lm = fakeLm([{ key: 'qwen', size: 16, instances: [] }, { key: 'gemma', size: 15, instances: [{ id: 'gemma', context: 65_536 }] }]);
    fs.mkdirSync(path.join(home, 'opencode'));
    fs.writeFileSync(ledgerPath(home), JSON.stringify({ entries: [{ origin: 'http://127.0.0.1:1234', instanceId: 'gemma', model: 'gemma', sessions: ['h0'] }] }));
    await prepareLocalModels(deps(lm.f, { isRunning: (id) => id === 'h0' }), input());
    expect(lm.calls.some((c) => c.includes('unload'))).toBe(false);
  });

  it('LAN の宛先は触らない', async () => {
    const lm = fakeLm([{ key: 'qwen', size: 16, instances: [] }]);
    await prepareLocalModels(deps(lm.f), input({ providers: [{ id: 'lmstudio', baseURL: 'http://192.168.1.20:1234/v1' }] }));
    expect(lm.calls).toEqual([]);
  });

  it('LM Studio ではない宛先（404）は黙って飛ばす', async () => {
    const lm = fakeLm([], { status: 404 });
    await prepareLocalModels(deps(lm.f), input());
    expect(lm.calls).toEqual(['GET 127.0.0.1:1234/api/v1/models']);
  });

  it('このまま始める（skip）なら問い合わせもしない', async () => {
    const lm = fakeLm([{ key: 'qwen', size: 16, instances: [] }]);
    await prepareLocalModels(deps(lm.f), input({ choice: { skip: true } }));
    expect(lm.calls).toEqual([]);
  });

  describe('RAM の上限', () => {
    const ramItem = (id: string, gb: number, o: Partial<RamItem> = {}): RamItem => ({ id, kind: 'voice', name: id, source: 's', bytes: gb * GB, owned: true, busy: false, lastUsedAt: 1, ...o });
    const fakeRam = (limitGb: number | null, items: RamItem[]) => {
      const stopped: string[] = [];
      return { stopped, items, ram: () => ({ snapshot: async () => ({ physicalBytes: 32 * GB, limitBytes: limitGb === null ? null : limitGb * GB, items, at: 0 }), stop: async (id: string) => { stopped.push(id); return { ok: true as const }; } }) };
    };

    it('LM Studio 以外の分を引いた残りで計画し、足りなければ使用中でない hangar の翻訳・音声を古い順に止めて載せる', async () => {
      const lm = fakeLm([{ key: 'qwen', size: 16, instances: [] }]);
      const r = fakeRam(20, [ramItem('voice', 3), ramItem('engine:x', 2, { owned: false })]);
      await prepareLocalModels(deps(lm.f, { ram: r.ram }), input());
      expect(r.stopped).toEqual(['voice']);
      expect(lm.calls.at(-1)).toContain('/models/load');
    });

    it('止めても収まらなければ、何も外さず載せず、RamLimitRefusal で断る', async () => {
      const lm = fakeLm([{ key: 'qwen', size: 16, instances: [] }]);
      const r = fakeRam(12, [ramItem('voice', 3), ramItem('engine:x', 2, { owned: false })]);
      const e = await prepareLocalModels(deps(lm.f, { ram: r.ram }), input()).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(RamLimitError);
      expect((e as RamLimitError).refusal).toEqual({ code: 'ram-limit', limitBytes: 12 * GB, totalBytes: 5 * GB, needBytes: 16 * GB, model: 'qwen' });
      expect(r.stopped).toEqual([]);
      expect(lm.calls.some((c) => c.includes('/load') || c.includes('/unload'))).toBe(false);
    });

    it('上限なし（snapshot の limitBytes が null）なら、今の 8 割の判断のまま断らない', async () => {
      const lm = fakeLm([{ key: 'qwen', size: 16, instances: [] }]);
      const r = fakeRam(null, [ramItem('voice', 3)]);
      await prepareLocalModels(deps(lm.f, { ram: r.ram, totalmem: () => 10 * GB }), input());
      expect(r.stopped).toEqual([]);
      expect(lm.calls.at(-1)).toContain('/models/load');
    });

    describe('種類を問わず古い順', () => {
      const setup = (modelUsed: number, translateUsed: number) => {
        const lm = fakeLm([{ key: 'qwen', size: 16, instances: [] }, { key: 'big', size: 10, instances: [{ id: 'big', context: 65_536 }] }]);
        fs.mkdirSync(path.join(home, 'opencode'));
        fs.writeFileSync(ledgerPath(home), JSON.stringify({ entries: [{ origin: 'http://127.0.0.1:1234', instanceId: 'big', model: 'big', sessions: ['old'] }] }));
        const r = fakeRam(28, [ramItem('translate', 3, { kind: 'translate', lastUsedAt: translateUsed }), ramItem('lmstudio:big', 10, { kind: 'lmstudio', name: 'big', lastUsedAt: modelUsed })]);
        return { lm, r, d: () => deps(lm.f, { ram: r.ram, lastUsedAt: () => modelUsed }) };
      };
      const unloads = (calls: string[]) => calls.filter((c) => c.includes('/unload')).map((c) => c.split(' ').at(-1));

      it('古い翻訳と新しいモデルなら、翻訳だけを止めてモデルは外さない', async () => {
        const s = setup(60_000, 0);
        await prepareLocalModels(s.d(), input());
        expect(s.r.stopped).toEqual(['translate']);
        expect(unloads(s.lm.calls)).toEqual([]);
        expect(s.lm.calls.at(-1)).toContain('/models/load');
      });

      it('モデルが古ければ、モデルだけ外して翻訳は止めない', async () => {
        const s = setup(0, 60_000);
        await prepareLocalModels(s.d(), input());
        expect(s.r.stopped).toEqual([]);
        expect(unloads(s.lm.calls)).toEqual(['{"instance_id":"big"}']);
      });

      it('足りなければ、何も外さず何も止めず断る', async () => {
        const s = setup(0, 60_000);
        s.r.items.push(ramItem('engine:x', 14, { owned: false }));
        const e = await prepareLocalModels(s.d(), input()).catch((x: unknown) => x);
        expect(e).toBeInstanceOf(RamLimitError);
        expect(s.r.stopped).toEqual([]);
        expect(unloads(s.lm.calls)).toEqual([]);
        expect(s.lm.calls.some((c) => c.includes('/load'))).toBe(false);
      });
    });

    it('LM Studio の外す順は、最後に使ったのが古い順', async () => {
      const lm = fakeLm([{ key: 'qwen', size: 16, instances: [] }, { key: 'big', size: 10, instances: [{ id: 'big', context: 65_536 }] }, { key: 'small', size: 4, instances: [{ id: 'small', context: 65_536 }] }]);
      fs.mkdirSync(path.join(home, 'opencode'));
      fs.writeFileSync(ledgerPath(home), JSON.stringify({ entries: ['big', 'small'].map((k) => ({ origin: 'http://127.0.0.1:1234', instanceId: k, model: k, sessions: ['old'] })) }));
      await prepareLocalModels(deps(lm.f, { totalmem: () => 32 * GB, lastUsedAt: (e) => (e.instanceId === 'big' ? 500 : 100) }), input());
      expect(lm.calls.filter((c) => c.includes('/unload')).map((c) => c.split(' ').at(-1))).toEqual(['{"instance_id":"small"}', '{"instance_id":"big"}']);
    });
  });
});
