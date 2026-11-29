import { aadAsk, aadReply, COMPAT_HEADER, MOBILE_BELL_MIN_WORKER_COMPAT, open, seal, type MobileAgentOptions, type MobileAsk, type MobileReply } from '@agent-hangar/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askPc, AskError, ASK_DEBOUNCE_MS, createAsker, debounce, FILES_CACHE_MS, MOBILE_ASK_COMMANDS_MAX, MOBILE_ASK_FILES_MAX, type AskFailure } from './ask.ts';
import { at1, makeKey } from './test/fixtures.ts';
import { json, WORKER } from './test/pairText.ts';

const pairing = { url: WORKER, token: 'tok-1', deviceId: 'phone-1' };
let key: CryptoKey;
let fetchMock: ReturnType<typeof vi.fn>;
let asks: { url: string; init: RequestInit; body: { id: string; targetDevice: string; sealed: string } }[];

beforeEach(async () => {
  key = await makeKey();
  asks = [];
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/** POST /m/ask を受け、中身を開いて reply を封じて返す。reply が関数なら、開いた問い合わせから答えを作る。 */
function serve(reply: MobileReply | ((a: MobileAsk) => MobileReply) | { http: number; body: unknown; text?: boolean; compat?: number }): void {
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as { id: string; targetDevice: string; sealed: string };
    asks.push({ url, init, body });
    if ('http' in reply) {
      const res = reply.text ? new Response(String(reply.body), { status: reply.http }) : json(reply.body, reply.http);
      if (reply.compat !== undefined) res.headers.set(COMPAT_HEADER, String(reply.compat));
      return res;
    }
    const a = await open<MobileAsk>(key, aadAsk(body.id, body.targetDevice), body.sealed);
    const r = typeof reply === 'function' ? reply(a) : reply;
    return json({ sealed: await seal(key, aadReply(body.id), r) });
  });
}

async function failureOf(p: Promise<unknown>): Promise<AskFailure> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(AskError);
    return (e as AskError).reason;
  }
  throw new Error('失敗しなかった');
}

describe('askPc', () => {
  it('問い合わせを aadAsk(id, 宛先) で封じて POST /m/ask に送り、答えを aadReply(id) で開く', async () => {
    serve({ files: [{ path: 'src/a.ts', changed: true }] });
    const r = await askPc(pairing, at1(key), 'pc-1', { kind: 'files', projectId: 'p-a', q: 'a' });
    expect(r).toEqual({ files: [{ path: 'src/a.ts', changed: true }] });
    expect(asks).toHaveLength(1);
    const { url, init, body } = asks[0]!;
    expect(url).toBe(`${WORKER}/m/ask`);
    expect(init.method).toBe('POST');
    const h = init.headers as Record<string, string>;
    expect(h.authorization).toBe('Bearer tok-1');
    expect(h[COMPAT_HEADER]).toBeTruthy();
    expect(body.targetDevice).toBe('pc-1');
    // 封の中身は平文で運ばない。
    expect(JSON.stringify(body)).not.toContain('p-a');
    expect(await open<MobileAsk>(key, aadAsk(body.id, 'pc-1'), body.sealed)).toEqual({ v: 1, kind: 'files', projectId: 'p-a', q: 'a' });
  });

  it('503 は pc-offline、504 は pc-timeout', async () => {
    serve({ http: 503, body: { error: 'pc-offline' } });
    expect(await failureOf(askPc(pairing, at1(key), 'pc-1', { kind: 'commands', projectId: null, accountId: 'acc-1' }))).toBe('pc-offline');
    serve({ http: 504, body: { error: 'pc-timeout' } });
    expect(await failureOf(askPc(pairing, at1(key), 'pc-1', { kind: 'commands', projectId: null, accountId: 'acc-1' }))).toBe('pc-timeout');
  });

  it('開けない答え、別の id の封、形の違う答えは unreadable', async () => {
    fetchMock.mockImplementation(async () => json({ sealed: await seal(key, aadReply('other'), { files: [] }) }));
    expect(await failureOf(askPc(pairing, at1(key), 'pc-1', { kind: 'files', projectId: 'p-a', q: '' }))).toBe('unreadable');
    serve({ nope: 1 } as unknown as MobileReply);
    expect(await failureOf(askPc(pairing, at1(key), 'pc-1', { kind: 'files', projectId: 'p-a', q: '' }))).toBe('unreadable');
    fetchMock.mockImplementation(async () => json({ nothing: true }));
    expect(await failureOf(askPc(pairing, at1(key), 'pc-1', { kind: 'files', projectId: 'p-a', q: '' }))).toBe('unreadable');
  });

  it('PC の断りは理由ごとに分ける', async () => {
    serve({ error: 'project-missing' });
    expect(await failureOf(askPc(pairing, at1(key), 'pc-1', { kind: 'files', projectId: 'p-a', q: '' }))).toBe('project-missing');
    serve({ error: 'account-missing' });
    expect(await failureOf(askPc(pairing, at1(key), 'pc-1', { kind: 'commands', projectId: 'p-a', accountId: 'x' }))).toBe('account-missing');
  });

  it('Worker の版が常時接続の版に達しなければ unsupported（rc.1 の Worker も JSON の 404 を返すので、本文でなく版の見出しで見分ける）', async () => {
    const q = () => askPc(pairing, at1(key), 'pc-1', { kind: 'files', projectId: 'p-a', q: '' });
    serve({ http: 404, body: { error: 'not found' }, compat: MOBILE_BELL_MIN_WORKER_COMPAT - 1 });
    expect(await failureOf(q())).toBe('unsupported');
    serve({ http: 200, body: { ok: true }, compat: MOBILE_BELL_MIN_WORKER_COMPAT - 1 });
    expect(await failureOf(q())).toBe('unsupported');
    serve({ http: 404, body: { error: 'not found' }, compat: MOBILE_BELL_MIN_WORKER_COMPAT });
    expect(await failureOf(q())).toBe('not-found');
  });

  it('Worker の断りを分ける', async () => {
    const q = () => askPc(pairing, at1(key), 'pc-1', { kind: 'files', projectId: 'p-a', q: '' });
    serve({ http: 404, body: { error: 'not found' } });
    expect(await failureOf(q())).toBe('not-found');
    serve({ http: 429, body: { error: 'too many asks' } });
    expect(await failureOf(q())).toBe('rate-limited');
    serve({ http: 401, body: { error: 'unauthorized' } });
    expect(await failureOf(q())).toBe('unpaired');
    serve({ http: 401, body: { error: 'expired' } });
    await expect(q()).rejects.toMatchObject({ reason: 'unpaired', unpairedReason: 'expired' });
    serve({ http: 502, body: { error: 'reply too large' } });
    expect(await failureOf(q())).toBe('server');
    fetchMock.mockRejectedValue(new TypeError('offline'));
    expect(await failureOf(q())).toBe('network');
  });

  it('files は 50 件まで。重なり、改行を含むもの、300 字を超えるパスは落とす', async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ path: `src/f${i}.ts`, changed: false }));
    serve({
      files: [
        { path: 'src/a.ts', changed: true },
        { path: 'src/a.ts', changed: false },
        { path: 'bad\nname.ts', changed: false },
        { path: `${'d/'.repeat(150)}x.ts`, changed: false },
        { path: 'my notes/a b.md', changed: false },
        ...many,
      ],
    });
    const r = await askPc(pairing, at1(key), 'pc-1', { kind: 'files', projectId: 'p-a', q: '' });
    if (!('files' in r)) throw new Error('files でない');
    expect(r.files).toHaveLength(MOBILE_ASK_FILES_MAX);
    expect(MOBILE_ASK_FILES_MAX).toBe(50);
    expect(r.files[0]).toEqual({ path: 'src/a.ts', changed: true });
    expect(r.files.filter((f) => f.path === 'src/a.ts')).toHaveLength(1);
    expect(r.files.some((f) => f.path.includes('\n') || f.path.length > 300)).toBe(false);
    expect(r.files[1]).toEqual({ path: 'my notes/a b.md', changed: false });
  });

  it('commands は 200 件まで。重なり、空白や改行を含む名前、300 字を超える名前は落とし、説明は 120 字で切る', async () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ name: `s${i}`, description: '', kind: 'skill' as const }));
    serve({
      commands: [
        { name: 'review', description: 'あ'.repeat(200), kind: 'skill' },
        { name: 'review', description: '重なり', kind: 'skill' },
        { name: 'review', description: '種類が違う', kind: 'command' },
        { name: 'two words', description: '', kind: 'skill' },
        { name: 'line\nbreak', description: '', kind: 'skill' },
        { name: 'n'.repeat(301), description: '', kind: 'skill' },
        ...many,
      ],
    });
    const r = await askPc(pairing, at1(key), 'pc-1', { kind: 'commands', projectId: null, accountId: 'acc-1' });
    if (!('commands' in r)) throw new Error('commands でない');
    expect(r.commands).toHaveLength(MOBILE_ASK_COMMANDS_MAX);
    expect(MOBILE_ASK_COMMANDS_MAX).toBe(200);
    expect(r.commands[0]!.description).toHaveLength(120);
    expect(r.commands.filter((c) => c.name === 'review').map((c) => c.kind)).toEqual(['skill', 'command']);
    expect(r.commands.some((c) => /\s/.test(c.name) || c.name.length > 300)).toBe(false);
  });

  it('答えの中の形の違う行は落とし、説明は切らずに文字列だけ通す', async () => {
    serve({
      commands: [
        { name: 'review', description: 'レビュー', kind: 'skill' },
        { name: 3, description: 'x', kind: 'skill' },
        { name: 'compact', description: '要約', kind: 'command' },
        { name: 'bad', description: 'x', kind: 'other' },
      ],
    } as unknown as MobileReply);
    const r = await askPc(pairing, at1(key), 'pc-1', { kind: 'commands', projectId: null, accountId: 'acc-1' });
    expect(r).toEqual({
      commands: [
        { name: 'review', description: 'レビュー', kind: 'skill' },
        { name: 'compact', description: '要約', kind: 'command' },
      ],
    });
  });
});

const OC_OPTIONS: MobileAgentOptions = {
  version: '2.1.4',
  verified: true,
  modes: [{ id: 'build', description: 'The default agent.' }, { id: 'plan', description: null }],
  models: [{ id: 'opencode/glm-5.3-flash-free', label: 'GLM-5.3-Flash Free', group: 'OpenCode Zen', cost: 'free', data: 'no-training' }],
  defaultModel: null,
  stale: false,
  fetchedAt: 1_000,
};

describe('askPc（opencode）', () => {
  it('agent-options を問い合わせ、opencode の選択肢を受け取る', async () => {
    serve({ agentOptions: OC_OPTIONS });
    const r = await askPc(pairing, at1(key), 'pc-1', { kind: 'agent-options', agent: 'opencode', projectId: 'p-a' });
    expect(r).toEqual({ agentOptions: OC_OPTIONS });
    const sent = await open<MobileAsk>(key, aadAsk(asks[0]!.body.id, 'pc-1'), asks[0]!.body.sealed);
    expect(sent).toEqual({ v: 1, kind: 'agent-options', agent: 'opencode', projectId: 'p-a' });
  });

  it('PC がまだ一覧を持っていなければ agentOptions は null', async () => {
    serve({ agentOptions: null });
    expect(await askPc(pairing, at1(key), 'pc-1', { kind: 'agent-options', agent: 'opencode', projectId: null })).toEqual({ agentOptions: null });
  });

  it('送れない形のモードとモデル、知らない費用の型は落とし、知らないデータの扱いは null にする', async () => {
    serve({
      agentOptions: {
        ...OC_OPTIONS,
        modes: [{ id: 'build', description: 'x' }, { id: '--x', description: null }, { id: 'a b', description: null }, { id: 'plan' } as never],
        models: [
          OC_OPTIONS.models[0]!,
          { id: '-p', label: 'bad', group: 'g', cost: 'free', data: null },
          { id: 'x/y', label: 'odd', group: 'g', cost: 'gold' as never, data: null },
          { id: 'x/z', label: 'z', group: 'g', cost: 'metered', data: 'sold' as never },
        ],
        defaultModel: '--model',
      },
    });
    const r = await askPc(pairing, at1(key), 'pc-1', { kind: 'agent-options', agent: 'opencode', projectId: null });
    if (!('agentOptions' in r) || !r.agentOptions) throw new Error('agentOptions でない');
    expect(r.agentOptions.modes).toEqual([{ id: 'build', description: 'x' }, { id: 'plan', description: null }]);
    expect(r.agentOptions.models.map((m) => [m.id, m.data])).toEqual([['opencode/glm-5.3-flash-free', 'no-training'], ['x/z', null]]);
    expect(r.agentOptions.defaultModel).toBeNull();
  });

  it('opencode を使えない PC の答えは agent-missing', async () => {
    serve({ error: 'agent-missing' });
    expect(await failureOf(askPc(pairing, at1(key), 'pc-1', { kind: 'agent-options', agent: 'opencode', projectId: null }))).toBe('agent-missing');
  });
});

describe('askPc（Codex）', () => {
  const CX = { version: '0.164.0', verified: true, models: [{ id: 'gpt-5.5', label: 'GPT-5.5', efforts: ['low', 'high'], defaultEffort: 'high' }], stale: false, fetchedAt: 5 };

  it('agent-options を codex で問い合わせ、Codex の選択肢を受け取る', async () => {
    serve({ codexOptions: CX });
    expect(await askPc(pairing, at1(key), 'pc-1', { kind: 'agent-options', agent: 'codex', projectId: null })).toEqual({ codexOptions: CX });
    const sent = await open<MobileAsk>(key, aadAsk(asks[0]!.body.id, 'pc-1'), asks[0]!.body.sealed);
    expect(sent).toEqual({ v: 1, kind: 'agent-options', agent: 'codex', projectId: null });
  });

  it('PC がまだ一覧を持っていなければ null。送れない形のモデルと推論の段階、defaultEffort は落とす', async () => {
    serve({ codexOptions: null });
    expect(await askPc(pairing, at1(key), 'pc-1', { kind: 'agent-options', agent: 'codex', projectId: null })).toEqual({ codexOptions: null });
    serve({ codexOptions: { ...CX, models: [CX.models[0]!, { id: '-m', label: 'bad', efforts: [], defaultEffort: null }, { id: 'ok2', label: ' ', efforts: ['--x', 'medium', 3 as never], defaultEffort: 'gone' }] } });
    const r = await askPc(pairing, at1(key), 'pc-1', { kind: 'agent-options', agent: 'codex', projectId: null });
    if (!('codexOptions' in r) || !r.codexOptions) throw new Error('codexOptions でない');
    expect(r.codexOptions.models).toEqual([CX.models[0], { id: 'ok2', label: 'ok2', efforts: ['medium'], defaultEffort: null }]);
  });

  it('Codex を使えない PC の答えは agent-missing。asker は codex の一覧を PC ごとに 1 回だけ問い合わせ、失敗は覚えない', async () => {
    serve({ error: 'agent-missing' });
    expect(await failureOf(askPc(pairing, at1(key), 'pc-1', { kind: 'agent-options', agent: 'codex', projectId: null }))).toBe('agent-missing');
    const a = createAsker(pairing, at1(key));
    asks.length = 0;
    await expect(a.codexOptions('pc-1')).rejects.toBeInstanceOf(AskError);
    serve({ codexOptions: CX });
    expect(await a.codexOptions('pc-1')).toEqual(CX);
    await a.codexOptions('pc-1');
    expect(asks).toHaveLength(2);
  });
});

describe('createAsker', () => {
  const cmds: MobileReply = { commands: [{ name: 'review', description: 'レビュー', kind: 'skill' }] };

  it('同じ PC、プロジェクト、アカウントの commands は 1 回だけ問い合わせる', async () => {
    serve(cmds);
    const a = createAsker(pairing, at1(key));
    expect(await a.commands('pc-1', 'p-a', 'acc-1')).toEqual([{ name: 'review', description: 'レビュー', kind: 'skill' }]);
    await a.commands('pc-1', 'p-a', 'acc-1');
    expect(asks).toHaveLength(1);
    await a.commands('pc-1', 'p-a', 'acc-2');
    await a.commands('pc-2', 'p-a', 'acc-1');
    await a.commands('pc-1', null, 'acc-1');
    expect(asks).toHaveLength(4);
  });

  it('失敗した commands は覚えず、次で問い合わせ直す', async () => {
    serve({ http: 503, body: { error: 'pc-offline' } });
    const a = createAsker(pairing, at1(key));
    await expect(a.commands('pc-1', 'p-a', 'acc-1')).rejects.toBeInstanceOf(AskError);
    serve(cmds);
    expect(await a.commands('pc-1', 'p-a', 'acc-1')).toHaveLength(1);
    expect(asks).toHaveLength(2);
  });

  it('opencode の commands は agent を付けアカウントなしで問い合わせ、Claude の候補とは別に覚える', async () => {
    serve(cmds);
    const a = createAsker(pairing, at1(key));
    await a.commands('pc-1', 'p-a', '', 'opencode');
    await a.commands('pc-1', 'p-a', '', 'opencode');
    await a.commands('pc-1', 'p-a', '');
    expect(asks).toHaveLength(2);
    const first = await open<MobileAsk>(key, aadAsk(asks[0]!.body.id, 'pc-1'), asks[0]!.body.sealed);
    expect(first).toEqual({ v: 1, kind: 'commands', projectId: 'p-a', accountId: '', agent: 'opencode' });
    const second = await open<MobileAsk>(key, aadAsk(asks[1]!.body.id, 'pc-1'), asks[1]!.body.sealed);
    expect(second).not.toHaveProperty('agent');
  });

  it('agentOptions は同じ PC とプロジェクトなら 1 回だけ問い合わせ、失敗は覚えない', async () => {
    serve({ http: 504, body: { error: 'pc-timeout' } });
    const a = createAsker(pairing, at1(key));
    await expect(a.agentOptions('pc-1', 'p-a')).rejects.toBeInstanceOf(AskError);
    serve({ agentOptions: OC_OPTIONS });
    expect(await a.agentOptions('pc-1', 'p-a')).toEqual(OC_OPTIONS);
    await a.agentOptions('pc-1', 'p-a');
    expect(asks).toHaveLength(2);
    await a.agentOptions('pc-1', null);
    expect(asks).toHaveLength(3);
  });

  it('files は同じ q を 30 秒覚える', async () => {
    let t = 1_000_000;
    serve((q) => ({ files: [{ path: `${q.kind === 'files' ? q.q : ''}.ts`, changed: false }] }));
    const a = createAsker(pairing, at1(key), { now: () => t });
    expect(await a.files('pc-1', 'p-a', 'ap')).toEqual([{ path: 'ap.ts', changed: false }]);
    t += FILES_CACHE_MS - 1;
    await a.files('pc-1', 'p-a', 'ap');
    expect(asks).toHaveLength(1);
    await a.files('pc-1', 'p-a', 'app');
    await a.files('pc-2', 'p-a', 'ap');
    expect(asks).toHaveLength(3);
    t += 2;
    await a.files('pc-1', 'p-a', 'ap');
    expect(asks).toHaveLength(4);
  });
});

describe('debounce', () => {
  it('打つたびの問い合わせは 250 ms 待ち、最後の 1 つだけを出す', () => {
    vi.useFakeTimers();
    expect(ASK_DEBOUNCE_MS).toBe(250);
    const d = debounce();
    const seen: string[] = [];
    d.run(() => seen.push('a'));
    vi.advanceTimersByTime(100);
    d.run(() => seen.push('ap'));
    vi.advanceTimersByTime(249);
    expect(seen).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(seen).toEqual(['ap']);
    d.run(() => seen.push('app'));
    d.cancel();
    vi.advanceTimersByTime(500);
    expect(seen).toEqual(['ap']);
  });
});
