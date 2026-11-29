import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LaunchPrepAsked, LaunchPreps } from '../../runs/launchPrep.ts';
import { checkSessionModel, materializeOpencode, prepareModels, type MaterializeDeps } from './launch.ts';
import { ProviderPreps } from './providerPrep.ts';
import { LocalModelListing } from './localModels/available.ts';
import type { LocalModelsDeps } from './localModels/prepare.ts';
import type { ServeInfo } from './serve/manager.ts';

const GB = 1024 ** 3;
const LM = 'http://127.0.0.1:1234/v1';

let server: http.Server | null = null;
let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-launch-prep-')); });
afterEach(async () => {
  await new Promise<void>((r) => { server ? server.close(() => r()) : r(); });
  server = null;
  fs.rmSync(home, { recursive: true, force: true });
});

/**
 * 起きたばかりの serve の偽物。実物の 2.1.4 は、起きて数百 ms の間 `/api/provider` を空で答え、`/api/config` と `/api/model` は初めから揃っている。
 * providerRowsAfter 回目の問いから rows を答える。configProviders は設定の層の providers（2.x の形、settings.baseURL）。
 */
async function serveStarting(o: { providerRowsAfter: number; rows: { id: string; baseURL?: string }[]; configProviders: Record<string, unknown> }): Promise<{ serve: ServeInfo; providerAsks: () => number }> {
  let asks = 0;
  server = http.createServer((req, res) => {
    const p = new URL(req.url ?? '/', 'http://x').pathname;
    res.setHeader('content-type', 'application/json');
    if (p === '/api/config') {
      res.end(JSON.stringify([{ type: 'document', info: { model: { providerID: 'lmstudio', model: 'gemma' }, providers: o.configProviders } }, { type: 'directory' }]));
    } else if (p === '/api/model') {
      res.end(JSON.stringify({ data: [{ providerID: 'lmstudio', id: 'gemma', name: 'Gemma', limit: { context: 131_072 } }] }));
    } else if (p === '/api/provider') {
      asks++;
      res.end(JSON.stringify({ data: asks > o.providerRowsAfter ? o.rows.map((r) => ({ id: r.id, name: r.id, ...(r.baseURL ? { settings: { baseURL: r.baseURL } } : {}) })) : [] }));
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return { serve: { url: `http://127.0.0.1:${port}`, password: 'pw', port, pid: 1 } as unknown as ServeInfo, providerAsks: () => asks };
}

/** LM Studio の偽物。gemma は手で 8192 に載せてある。 */
function fakeLm() {
  const calls: string[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    calls.push(`${init?.method ?? 'GET'} ${u.host}${u.pathname}`);
    if (u.pathname === '/api/v1/models') {
      return Response.json({ models: [{ type: 'llm', key: 'gemma', size_bytes: 15 * GB, max_context_length: 262_144, loaded_instances: [{ id: 'gemma', config: { context_length: 8192 } }] }] });
    }
    return new Response('?', { status: 404 });
  }) as typeof fetch;
  return { f, calls };
}

const preps = new LaunchPreps({ broadcast: () => undefined });
const local = (f: typeof fetch): LocalModelsDeps => ({ home, context: () => 65_536, isRunning: () => false, totalmem: () => 64 * GB, fetch: f });
const deps = (sleeps: number[]): MaterializeDeps => ({
  serves: {} as MaterializeDeps['serves'],
  report: () => undefined,
  sleep: async (ms) => { sleeps.push(ms); },
});
const spec = () => ({ cwd: home, instructions: [], mcp: { url: 'http://x', secret: 's' }, hangarSessionId: 'h1', env: {}, prep: { run: preps.begin(undefined), choice: {} } });

describe('prepareModels（起きたばかりの serve）', () => {
  it('/api/provider がまだ空でも、設定の層の baseURL から LM Studio を見つけ、手で短く載せたモデルについて聞く', async () => {
    const { serve } = await serveStarting({ providerRowsAfter: Infinity, rows: [], configProviders: { lmstudio: { name: 'LM Studio (local)', settings: { apiKey: 'x', baseURL: LM } } } });
    const lm = fakeLm();
    await expect(prepareModels(deps([]), local(lm.f), serve, spec())).rejects.toBeInstanceOf(LaunchPrepAsked);
    expect(lm.calls).toEqual(['GET 127.0.0.1:1234/api/v1/models']);
  });

  it('1.x の書き方（provider と options.baseURL）の層も読む', async () => {
    const { serve } = await serveStarting({ providerRowsAfter: Infinity, rows: [], configProviders: {} });
    server!.removeAllListeners('request');
    server!.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
      const p = new URL(req.url ?? '/', 'http://x').pathname;
      res.setHeader('content-type', 'application/json');
      if (p === '/api/config') res.end(JSON.stringify([{ info: { model: 'lmstudio/gemma', provider: { lmstudio: { options: { baseURL: LM } } } } }]));
      else if (p === '/api/model') res.end(JSON.stringify({ data: [{ providerID: 'lmstudio', id: 'gemma', limit: { context: 131_072 } }] }));
      else res.end(JSON.stringify({ data: [] }));
    });
    const lm = fakeLm();
    await expect(prepareModels(deps([]), local(lm.f), serve, spec())).rejects.toBeInstanceOf(LaunchPrepAsked);
    expect(lm.calls).toEqual(['GET 127.0.0.1:1234/api/v1/models']);
  });

  it('設定に baseURL の無い接続先（opencode に組み込みの宛先）は、/api/provider に行が出るまで短く聞き直す', async () => {
    const { serve, providerAsks } = await serveStarting({ providerRowsAfter: 2, rows: [{ id: 'lmstudio', baseURL: LM }], configProviders: {} });
    const lm = fakeLm();
    const sleeps: number[] = [];
    await expect(prepareModels(deps(sleeps), local(lm.f), serve, spec())).rejects.toBeInstanceOf(LaunchPrepAsked);
    expect(providerAsks()).toBe(3);
    expect(sleeps.length).toBe(2);
    expect(lm.calls).toEqual(['GET 127.0.0.1:1234/api/v1/models']);
  });

  it('行も baseURL も出ない接続先は、待ちの上限で諦め、LM Studio に触らずに返る', async () => {
    const { serve } = await serveStarting({ providerRowsAfter: Infinity, rows: [], configProviders: {} });
    const lm = fakeLm();
    const sleeps: number[] = [];
    await prepareModels(deps(sleeps), local(lm.f), serve, spec());
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(3000);
    expect(sleeps.length).toBeGreaterThan(0);
    expect(lm.calls).toEqual([]);
  });
});

describe('checkSessionModel（この PC にモデルがあるか）', () => {
  const lmRow = [{ id: 'lmstudio', baseURL: LM }];
  /** LM Studio の一覧の偽物。models は持っているモデル、down はつながらないこと。 */
  const listing = (o: { models?: string[]; down?: boolean }) => new LocalModelListing({
    fetch: (async (url: string | URL) => {
      if (o.down) throw new TypeError('fetch failed');
      return new URL(String(url)).pathname === '/api/v1/models' ? Response.json({ models: (o.models ?? []).map((key) => ({ type: 'llm', key })) }) : new Response('?', { status: 404 });
    }) as typeof fetch,
  });

  it('指定したモデルが無ければ、使えるモデルを添えて断る', async () => {
    const { serve } = await serveStarting({ providerRowsAfter: 0, rows: lmRow, configProviders: {} });
    await expect(checkSessionModel(deps([]), listing({ models: ['gemma', 'qwen3.8-27b-mlx'] }), serve, { ...spec(), model: 'lmstudio/qwen3.6-35b-a3b' }))
      .rejects.toThrow('lmstudio/qwen3.6-35b-a3b はこの PC にありません。使えるのは: lmstudio/gemma、lmstudio/qwen3.8-27b-mlx');
  });

  it('指定が無ければ設定の既定のモデル（lmstudio/gemma）を確かめ、あれば通す', async () => {
    const { serve } = await serveStarting({ providerRowsAfter: 0, rows: lmRow, configProviders: {} });
    await expect(checkSessionModel(deps([]), listing({ models: ['gemma'] }), serve, spec())).resolves.toBeUndefined();
    await expect(checkSessionModel(deps([]), listing({ models: ['other'] }), serve, spec())).rejects.toThrow('lmstudio/gemma はこの PC にありません');
  });

  it('1 モデルに集約する答えなら、そのモデルを確かめる', async () => {
    const { serve } = await serveStarting({ providerRowsAfter: 0, rows: lmRow, configProviders: {} });
    const s = { ...spec(), model: 'lmstudio/gemma', prep: { run: preps.begin(undefined), choice: { singleModel: 'lmstudio/nope' } } };
    await expect(checkSessionModel(deps([]), listing({ models: ['gemma'] }), serve, s)).rejects.toThrow('lmstudio/nope はこの PC にありません');
  });

  it('LM Studio につながらなければ、起動していないことを言って断る', async () => {
    const { serve } = await serveStarting({ providerRowsAfter: 0, rows: lmRow, configProviders: {} });
    await expect(checkSessionModel(deps([]), listing({ down: true }), serve, { ...spec(), model: 'lmstudio/gemma' }))
      .rejects.toThrow('lmstudio の API サーバー（http://127.0.0.1:1234）に接続できません。サーバーを起動して再試行してください。');
  });

  /** 接続先の行と opencode のモデルの一覧を決めた serve の偽物。設定の既定は lmstudio/qwen3.6-35b-a3b。 */
  async function serveWith(rows: { id: string; baseURL?: string }[], models: { providerID: string; id: string }[]): Promise<ServeInfo> {
    server = http.createServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://x').pathname;
      res.setHeader('content-type', 'application/json');
      if (p === '/api/config') res.end(JSON.stringify([{ type: 'document', info: { model: { providerID: 'lmstudio', model: 'qwen3.6-35b-a3b' } } }]));
      else if (p === '/api/model') res.end(JSON.stringify({ data: models.map((m) => ({ ...m, name: m.id })) }));
      else if (p === '/api/provider') res.end(JSON.stringify({ data: rows.map((r) => ({ id: r.id, name: r.id, ...(r.baseURL ? { settings: { baseURL: r.baseURL } } : {}) })) }));
      else { res.statusCode = 404; res.end('{}'); }
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    return { url: `http://127.0.0.1:${port}`, password: 'pw', port, pid: 1 } as unknown as ServeInfo;
  }
  const zen = Array.from({ length: 7 }, (_, i) => ({ providerID: 'opencode', id: `free-${i}` }));

  it('既定のモデルの接続先がこの PC の opencode に無ければ（#698）、モデル名と PC の名前と使えるモデルを添えて断る', async () => {
    const serve = await serveWith([{ id: 'opencode' }], zen);
    const named = { ...deps([]), deviceName: () => 'DESKTOP-J81OMQO' };
    await expect(checkSessionModel(named, listing({ models: [] }), serve, spec()))
      .rejects.toThrow('lmstudio/qwen3.6-35b-a3b は DESKTOP-J81OMQO の opencode にありません。使えるのは: opencode/free-0、opencode/free-1、opencode/free-2、opencode/free-3、opencode/free-4 ほか 2 件');
  });

  it('PC の名前が無ければ「この PC」と言う。使えるモデルが無ければそう言う。つないだ接続先のモデルは通す', async () => {
    const serve = await serveWith([{ id: 'openrouter', baseURL: 'https://openrouter.ai/api/v1' }], [{ providerID: 'openrouter', id: 'qwen3-coder' }]);
    await expect(checkSessionModel(deps([]), listing({ models: [] }), serve, { ...spec(), model: 'zen/gone' }))
      .rejects.toThrow('zen/gone は この PC の opencode にありません。使えるのは: openrouter/qwen3-coder');
    await expect(checkSessionModel(deps([]), listing({ models: [] }), serve, { ...spec(), model: 'openrouter/qwen3-coder' })).resolves.toBeUndefined();
  });

  it('使えるモデルが無ければそう言う。接続先の行がまだ空（起きたばかり）なら決めずに通す', async () => {
    const none = await serveWith([{ id: 'openrouter' }], []);
    await expect(checkSessionModel(deps([]), listing({ models: [] }), none, spec()))
      .rejects.toThrow('lmstudio/qwen3.6-35b-a3b は この PC の opencode にありません。使えるモデルがありません。');
    server!.close();
    const starting = await serveWith([], []);
    await expect(checkSessionModel(deps([]), listing({ models: [] }), starting, { ...spec(), model: 'zen/gone' })).resolves.toBeUndefined();
  });

  it('この PC でない接続先（anthropic など）は聞かずに通す', async () => {
    const { serve } = await serveStarting({ providerRowsAfter: 0, rows: [...lmRow, { id: 'anthropic', baseURL: 'https://api.anthropic.com/v1' }], configProviders: {} });
    const calls: string[] = [];
    const l = new LocalModelListing({ fetch: (async (url: string | URL) => { calls.push(String(url)); return new Response('?', { status: 404 }); }) as typeof fetch });
    await expect(checkSessionModel(deps([]), l, serve, { ...spec(), model: 'anthropic/claude-sonnet-4-5' })).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });
});

describe('materializeOpencode の再開（会話のモデルの接続先）', () => {
  /**
   * 既にある会話（ses_1）をつなぎ直す serve の偽物。設定の既定のモデルは lmstudio/gemma で、接続先 remote には準備のコマンドがある。
   * messages は会話の本文（新しい順）。MCP はすぐつながる。
   */
  async function serveResuming(messages: unknown[]): Promise<ServeInfo> {
    const providers = { lmstudio: { settings: { baseURL: LM } }, remote: { settings: { baseURL: 'http://10.0.0.5:8000/v1' } } };
    server = http.createServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://x').pathname;
      res.setHeader('content-type', 'application/json');
      if (p === '/api/config') res.end(JSON.stringify([{ type: 'document', info: { model: { providerID: 'lmstudio', model: 'gemma' }, providers } }]));
      else if (p === '/api/provider') res.end(JSON.stringify({ data: [{ id: 'lmstudio', name: 'LM Studio', settings: { baseURL: LM } }, { id: 'remote', name: 'Remote GPU', settings: { baseURL: 'http://10.0.0.5:8000/v1' } }] }));
      else if (p === '/api/session/ses_1/message') res.end(JSON.stringify({ data: messages, cursor: { next: null } }));
      else if (p === '/api/mcp') res.end(JSON.stringify({ data: [{ name: 'hangar', status: { status: 'connected' } }] }));
      else res.end('{}');
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    return { url: `http://127.0.0.1:${port}`, password: 'pw', port, pid: 1 } as unknown as ServeInfo;
  }
  /** ran は走った準備のコマンド、servers は整えたローカルのサーバーの接続先。 */
  const resumeDeps = (serve: ServeInfo, ran: string[], servers: string[]): MaterializeDeps => ({
    serves: { ensure: async () => serve, get: () => serve, stop: async () => undefined },
    report: () => undefined,
    sleep: async () => undefined,
    providerPreps: new ProviderPreps({ preps: () => ({ remote: { start: 'remote-up', stop: '', stopAfter: 5 } }), run: async (cmd) => { ran.push(cmd); return { code: 0, tail: '' }; }, exitReason: String, timeoutReason: String }),
    localServers: { ensure: async (p) => { servers.push(p.id); } },
  });
  const assistant = (providerID: string, id: string) => ({ id: `msg_${providerID}`, type: 'assistant', time: { created: 1 }, model: { providerID, id }, content: [] });
  const resume = async (messages: unknown[]) => {
    const serve = await serveResuming(messages);
    const ran: string[] = [];
    const servers: string[] = [];
    await materializeOpencode(resumeDeps(serve, ran, servers), { kind: 'resume', id: 'ses_1' }, spec());
    return { ran, servers };
  };

  it('設定の既定のモデルとは別の接続先で始めた会話を再開すると、その接続先の準備が走る', async () => {
    const { ran, servers } = await resume([{ id: 'i', type: 'idle', outcome: 'succeeded' }, assistant('remote', 'big'), { id: 'u', type: 'user', text: 'hi' }]);
    expect(ran).toEqual(['remote-up']);
    expect(servers).toEqual(['remote']);
  });

  it('途中で /models を切り替えた会話は、切り替えた先のモデル（いちばん新しいもの）で準備する', async () => {
    const { ran, servers } = await resume([{ id: 'sw', type: 'model-switched', model: { providerID: 'remote', id: 'big' }, previous: { providerID: 'lmstudio', id: 'gemma' } }, assistant('lmstudio', 'gemma')]);
    expect(ran).toEqual(['remote-up']);
    expect(servers).toEqual(['remote']);
  });

  it('準備のある接続先から既定のモデルへ切り替えた会話では、もう使わない接続先の準備を走らせない', async () => {
    const { ran, servers } = await resume([assistant('lmstudio', 'gemma'), { id: 'sw', type: 'model-switched', model: { providerID: 'lmstudio', id: 'gemma' } }, assistant('remote', 'big')]);
    expect(ran).toEqual([]);
    expect(servers).toEqual(['lmstudio']);
  });

  it('本文にモデルが無ければ（まだ何も送っていない会話）、設定の既定のモデルで準備する', async () => {
    const { ran, servers } = await resume([]);
    expect(ran).toEqual([]);
    expect(servers).toEqual(['lmstudio']);
  });
});

describe('prepareModels（起動前に載せるものと、起動の後に回すもの）', () => {
  /** 設定の層の既定は qwen。LM Studio は qwen も gemma も載っていない。 */
  async function serveWithAgents(agent: Record<string, unknown>): Promise<ServeInfo> {
    const { serve } = await serveStarting({ providerRowsAfter: 0, rows: [{ id: 'lmstudio', baseURL: LM }], configProviders: {} });
    server!.removeAllListeners('request');
    server!.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
      const p = new URL(req.url ?? '/', 'http://x').pathname;
      res.setHeader('content-type', 'application/json');
      if (p === '/api/config') res.end(JSON.stringify([{ info: { model: 'lmstudio/qwen', agent } }]));
      else if (p === '/api/model') res.end(JSON.stringify({ data: [{ providerID: 'lmstudio', id: 'qwen', limit: { context: 131_072 } }, { providerID: 'lmstudio', id: 'gemma', limit: { context: 131_072 } }] }));
      else if (p === '/api/provider') res.end(JSON.stringify({ data: [{ id: 'lmstudio', name: 'lmstudio', settings: { baseURL: LM } }] }));
      else res.end(JSON.stringify({ data: [] }));
    });
    return serve;
  }
  function emptyLm() {
    const loads: string[] = [];
    const f = (async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      if (u.pathname === '/api/v1/models') return Response.json({ models: [{ type: 'llm', key: 'qwen', size_bytes: 16 * GB, max_context_length: 262_144, loaded_instances: [] }, { type: 'llm', key: 'gemma', size_bytes: 15 * GB, max_context_length: 262_144, loaded_instances: [] }] });
      if (u.pathname === '/api/v1/models/load') {
        const m = (JSON.parse(String(init?.body)) as { model: string }).model;
        loads.push(m);
        return Response.json({ instance_id: m });
      }
      return new Response('?', { status: 404 });
    }) as typeof fetch;
    return { f, loads };
  }
  const agents = { build: { mode: 'primary', model: 'lmstudio/qwen' }, thinker: { mode: 'subagent', model: 'lmstudio/qwen' }, scout: { mode: 'subagent', model: 'lmstudio/gemma' } };

  it('クラウドのモデルを指定したら、起動前には何も載せず、agent のモデルは起動の後に回す', async () => {
    const serve = await serveWithAgents(agents);
    const lm = emptyLm();
    const r = await prepareModels(deps([]), local(lm.f), serve, { ...spec(), model: 'opencode/deepseek', mode: 'build' });
    expect(lm.loads).toEqual([]);
    expect(r.model).toBe('opencode/deepseek');
    await r.later();
    expect(lm.loads.sort()).toEqual(['gemma', 'qwen']);
  });

  it('指定したモデルが会話に効くので、選んだ主の agent（build）だけが使うモデルは載せない', async () => {
    const serve = await serveWithAgents({ build: { mode: 'primary', model: 'lmstudio/qwen' }, scout: { mode: 'subagent', model: 'lmstudio/gemma' } });
    const lm = emptyLm();
    const r = await prepareModels(deps([]), local(lm.f), serve, { ...spec(), model: 'opencode/deepseek', mode: 'build' });
    await r.later();
    expect(lm.loads).toEqual(['gemma']);
  });

  it('会話のモデルがローカルなら起動前に載せ、ほかの agent だけが使うモデルは起動の後に回す', async () => {
    const serve = await serveWithAgents(agents);
    const lm = emptyLm();
    const r = await prepareModels(deps([]), local(lm.f), serve, { ...spec(), mode: 'build' });
    expect(lm.loads).toEqual(['qwen']);
    await r.later();
    expect(lm.loads).toEqual(['qwen', 'gemma']);
    const ledger = JSON.parse(fs.readFileSync(path.join(home, 'opencode', 'local-models.json'), 'utf8')) as { entries: { model: string; sessions: string[] }[] };
    expect(ledger.entries.map((e) => [e.model, e.sessions])).toEqual([['qwen', ['h1']], ['gemma', ['h1']]]);
  });

  it('起動の後に回した分が失敗しても投げない', async () => {
    const serve = await serveWithAgents(agents);
    const f = (async (url: string | URL) => {
      const u = new URL(String(url));
      if (u.pathname === '/api/v1/models') return Response.json({ models: [{ type: 'llm', key: 'gemma', size_bytes: 15 * GB, max_context_length: 262_144, loaded_instances: [] }] });
      return new Response('boom', { status: 500 });
    }) as typeof fetch;
    const r = await prepareModels(deps([]), local(f), serve, { ...spec(), model: 'opencode/deepseek', mode: 'build' });
    await expect(r.later()).resolves.toBeUndefined();
  });
});
