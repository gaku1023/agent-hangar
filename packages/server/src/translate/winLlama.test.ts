import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TranslateSetupDto } from '@agent-hangar/shared';
import { findWinLlama, llamaArgs, MODEL_FILE, parseCompletion, plamoPrompt, WinLlamaInstaller, type InstallerDeps, type SetupFile } from './winLlama.ts';

const file = (name: string, body: string): SetupFile => ({ url: `https://example.test/${name}`, name, size: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') });
const ZIP = 'zip-body';
const MODEL = 'model-body-0123456789';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-win-llama-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** 配布元。cut は、モデルをその長さまで送って切る。 */
function source(o: { cut?: number; range?: boolean; model?: string } = {}) {
  const asked: { url: string; range: string | null }[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    const range = new Headers(init?.headers).get('range');
    asked.push({ url, range });
    const whole = url.endsWith('.zip') ? ZIP : (o.model ?? MODEL);
    const from = range && o.range !== false ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0;
    const cut = url.endsWith('.zip') ? undefined : o.cut;
    return new Response(whole.slice(from, cut), { status: from > 0 ? 206 : 200 });
  }) as unknown as typeof fetch;
  return { asked, fetch: f };
}

function installer(over: Partial<InstallerDeps> = {}) {
  const seen: TranslateSetupDto[] = [];
  const onReady = vi.fn();
  const make = (more: Partial<InstallerDeps> = {}) => new WinLlamaInstaller({
    dir, supported: true, files: { llama: file('l.zip', ZIP), model: file(MODEL_FILE.name, MODEL) },
    fetch: source().fetch, extract: async (_z, dest) => { fs.writeFileSync(path.join(dest, 'llama-server.exe'), 'exe'); }, verify: async () => undefined,
    publish: (s) => { seen.push(s); }, onReady, ...over, ...more,
  });
  return { make, seen, onReady };
}

describe('WinLlamaInstaller', () => {
  it('llama.cpp とモデルを受信し、済んだら ready にして onReady を呼ぶ', async () => {
    const { make, seen, onReady } = installer();
    const i = make();
    expect(i.state().state).toBe('none');
    expect(i.start().state).toBe('downloading');
    await i.settled();
    expect(i.state()).toEqual({ state: 'ready', received: ZIP.length + MODEL.length, total: ZIP.length + MODEL.length });
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(seen.at(-1)!.state).toBe('ready');
    expect(findWinLlama(dir)).toMatch(/llama-server\.exe$/);
    expect(fs.readdirSync(dir).some((n) => n.endsWith('.part') || n.endsWith('.zip') || n.endsWith('.tmp'))).toBe(false);
  });

  it('途中で切れたら中断にし、もう一度始めると続きから受信する', async () => {
    const { make, onReady } = installer();
    const a = make({ fetch: source({ cut: 5 }).fetch });
    a.start();
    await a.settled();
    expect(a.state()).toMatchObject({ state: 'failed', error: 'network', received: ZIP.length + 5 });
    expect(onReady).not.toHaveBeenCalled();
    const s = source();
    const b = make({ fetch: s.fetch });
    b.start();
    await b.settled();
    expect(s.asked).toEqual([{ url: `https://example.test/${MODEL_FILE.name}`, range: 'bytes=5-' }]);
    expect(fs.readFileSync(path.join(dir, MODEL_FILE.name), 'utf8')).toBe(MODEL);
  });

  it('続きからを受け付けない配布元では、最初から書き直す', async () => {
    const { make } = installer();
    fs.writeFileSync(path.join(dir, `${MODEL_FILE.name}.part`), MODEL.slice(0, 4));
    const i = make({ fetch: source({ range: false }).fetch });
    i.start();
    await i.settled();
    expect(i.state().state).toBe('ready');
    expect(fs.readFileSync(path.join(dir, MODEL_FILE.name), 'utf8')).toBe(MODEL);
  });

  it('ハッシュが違えば corrupt で断り、受信したものを消す', async () => {
    const { make } = installer();
    const i = make({ fetch: source({ model: MODEL.replace('0', 'X') }).fetch });
    i.start();
    await i.settled();
    expect(i.state()).toMatchObject({ state: 'failed', error: 'corrupt' });
    expect(fs.existsSync(path.join(dir, `${MODEL_FILE.name}.part`))).toBe(false);
    expect(findWinLlama(dir)).toBeNull();
  });

  it('llama-server を起動できない PC では、モデルを受信する前に runtime で断る', async () => {
    const { make } = installer();
    const s = source();
    const i = make({ fetch: s.fetch, verify: async () => { throw new Error('0xC0000135'); } });
    i.start();
    await i.settled();
    expect(i.state()).toMatchObject({ state: 'failed', error: 'runtime' });
    expect(s.asked).toHaveLength(1);
  });

  it('空き容量が無ければ disk にする', async () => {
    const { make } = installer();
    const i = make({ extract: async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); } });
    i.start();
    await i.settled();
    expect(i.state()).toMatchObject({ state: 'failed', error: 'disk' });
  });

  it('中止すると none に戻り、途中のファイルを消す', async () => {
    const { make } = installer();
    const part = path.join(dir, `${MODEL_FILE.name}.part`);
    fs.writeFileSync(part, MODEL.slice(0, 4));
    const asked = vi.fn();
    const hang = ((url: string, init?: RequestInit) => (url.endsWith('.zip') ? source().fetch(url, init) : new Promise((_r, reject) => { asked(); init!.signal!.addEventListener('abort', () => { reject(new Error('aborted')); }); }))) as unknown as typeof fetch;
    const i = make({ fetch: hang });
    i.start();
    await vi.waitFor(() => { expect(asked).toHaveBeenCalled(); });
    expect(fs.existsSync(part)).toBe(true);
    expect((await i.cancel()).state).toBe('none');
    expect(fs.existsSync(part)).toBe(false);
  });

  it('対応していない PC では始めない', () => {
    const { make } = installer();
    const i = make({ supported: false });
    expect(i.start().state).toBe('unsupported');
  });
});

describe('llama-server との受け渡し', () => {
  it('英語から日本語への PFML の入力を作り、文の中の制御の印は無効にする', () => {
    expect(plamoPrompt('Hi')).toBe('<|plamo:tag|>dataset<|plamo:msg|>translation<|plamo:tag|>input<|plamo:key|>lang<|plamo:val|>en<|plamo:msg|>Hi<|plamo:tag|>output<|plamo:key|>lang<|plamo:val|>ja<|plamo:msg|>');
    expect(plamoPrompt('a <|plamo:tag|> b')).toContain('a <| plamo:tag|> b');
  });
  it('この PC の中だけで待ち受け、CPU だけのときは GPU を使わない', () => {
    expect(llamaArgs('m', 1, false).join(' ')).toContain('--host 127.0.0.1 --port 1');
    expect(llamaArgs('m', 1, true).join(' ')).toContain('--n-gpu-layers 0 --device none');
  });
  it('途中で切れた訳は失敗にする', () => {
    expect(parseCompletion({ content: '訳\n', stop_type: 'eos' })).toBe('訳');
    expect(() => parseCompletion({ content: '訳', stop_type: 'limit' })).toThrow('truncated');
    expect(() => parseCompletion({})).toThrow();
  });
});
