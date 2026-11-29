import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { COMPAT_HEADER, COMPAT_VERSION } from '@agent-hangar/shared';
import { FakeTimers } from '../../test/fake-timers.ts';
import type { BellTarget } from '../sync/client.ts';
import { BELL_PING_MS, BELL_PONG_TIMEOUT_MS, BELL_RETRY_MAX_MS, BELL_RETRY_MIN_MS, MobileBell } from './bell.ts';

/** Worker の /m/bell の真似。受けた見出し、つながり、到着した文面を覚える。 */
async function fakeWorker(o: { reject?: number | false; pong?: boolean } = {}) {
  const state: { reject: number | false; pong: boolean } = { reject: o.reject ?? false, pong: o.pong ?? true };
  const attempts: IncomingHttpHeaders[] = [];
  const conns: WebSocket[] = [];
  const received: string[] = [];
  const wss = new WebSocketServer({
    port: 0,
    host: '127.0.0.1',
    verifyClient: (info, cb) => {
      attempts.push(info.req.headers);
      if (state.reject !== false) cb(false, state.reject);
      else cb(true);
    },
  });
  wss.on('connection', (ws) => {
    conns.push(ws);
    ws.on('message', (d) => {
      const s = d.toString();
      received.push(s);
      if (s === 'ping' && state.pong) ws.send('pong');
    });
  });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/m/bell`;
  const open = () => conns.filter((c) => c.readyState === c.OPEN);
  return { wss, url, attempts, conns, received, open, state, close: () => new Promise<void>((r) => { for (const c of conns) c.terminate(); wss.close(() => r()); }) };
}

const settle = (cond: () => boolean): Promise<void> => vi.waitFor(() => { if (!cond()) throw new Error('not yet'); }, { timeout: 3000, interval: 5 });

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

async function setup(o: { reject?: number | false; pong?: boolean; target?: BellTarget | null } = {}) {
  const w = await fakeWorker(o);
  const timers = new FakeTimers();
  let target: BellTarget | null = o.target === undefined ? { url: w.url, headers: { authorization: 'Bearer pc-token', [COMPAT_HEADER]: String(COMPAT_VERSION) } } : o.target;
  const onLaunch = vi.fn();
  const onPeer = vi.fn();
  const onEvent = vi.fn();
  const onOpen = vi.fn();
  const onChanges = vi.fn();
  const onAsk = vi.fn(async (id: string, sealed: string, _epoch: number): Promise<string | null> => (sealed === 'unopenable' ? null : `reply-for-${id}`));
  const bell = new MobileBell({ target: () => target, onLaunch, onAsk, onPeer, onEvent, onOpen, onChanges, timers });
  cleanups.push(() => bell.stop(), () => w.close());
  return { w, timers, bell, onLaunch, onAsk, onPeer, onEvent, onOpen, onChanges, setTarget: (t: BellTarget | null) => { target = t; } };
}

describe('MobileBell', () => {
  it('つなぎ先が無いあいだはつながない。現れたら Bearer と互換の版の見出しでつなぐ', async () => {
    const s = await setup({ target: null });
    s.bell.check();
    await new Promise((r) => setTimeout(r, 30));
    expect(s.w.attempts).toHaveLength(0);
    expect(s.bell.state()).toBe('idle');
    s.setTarget({ url: s.w.url, headers: { authorization: 'Bearer pc-token', [COMPAT_HEADER]: String(COMPAT_VERSION) } });
    s.bell.check();
    await settle(() => s.bell.state() === 'open');
    expect(s.w.attempts).toHaveLength(1);
    expect(s.w.attempts[0]!.authorization).toBe('Bearer pc-token');
    expect(s.w.attempts[0]![COMPAT_HEADER]).toBe(String(COMPAT_VERSION));
    // つながっている間の check は何もしない。
    s.bell.check();
    await new Promise((r) => setTimeout(r, 30));
    expect(s.w.attempts).toHaveLength(1);
  });

  it('{t:launch} で onLaunch を呼ぶ', async () => {
    const s = await setup();
    s.bell.check();
    await settle(() => s.w.open().length === 1);
    s.w.open()[0]!.send(JSON.stringify({ t: 'launch' }));
    await settle(() => s.onLaunch.mock.calls.length === 1);
  });

  it('{t:changes} で onChanges を呼ぶ（ほかの PC の急ぎの変更）。onChanges が無い古い使い手は、知らない種類として読み捨てて壊れない', async () => {
    const s = await setup();
    s.bell.check();
    await settle(() => s.w.open().length === 1);
    const ws = s.w.open()[0]!;
    ws.send(JSON.stringify({ t: 'changes' }));
    await settle(() => s.onChanges.mock.calls.length === 1);
    // 続けて別の知らせが到着する（壊れず読み続ける）。
    ws.send(JSON.stringify({ t: 'launch' }));
    await settle(() => s.onLaunch.mock.calls.length === 1);
    expect(s.bell.state()).toBe('open');
    // 本物の使い手は onChanges を持たなくても落ちない。
    const w2 = await fakeWorker({});
    const old = new MobileBell({ target: () => ({ url: w2.url, headers: {} }), onLaunch: vi.fn(), onAsk: vi.fn(async () => null), timers: new FakeTimers() });
    cleanups.push(() => old.stop(), () => w2.close());
    old.check();
    await settle(() => w2.open().length === 1);
    w2.open()[0]!.send(JSON.stringify({ t: 'changes' }));
    w2.open()[0]!.send(JSON.stringify({ t: 'something-new', x: 1 }));
    await new Promise((r) => setTimeout(r, 50));
    expect(old.state()).toBe('open');
  });

  it('{t:peer} の kind と id を onPeer に渡す。知らない kind と形の違うものは渡さない', async () => {
    const s = await setup();
    s.bell.check();
    await settle(() => s.w.open().length === 1);
    const ws = s.w.open()[0]!;
    for (const bad of ['{"t":"peer","kind":"other","id":"x"}', '{"t":"peer","kind":"answer"}', '{"t":"peer","kind":"result","id":1}', '{"t":"peer","kind":"result","id":""}']) ws.send(bad);
    ws.send(JSON.stringify({ t: 'peer', kind: 'answer', id: 'l1' }));
    ws.send(JSON.stringify({ t: 'peer', kind: 'result', id: 'l2' }));
    await settle(() => s.onPeer.mock.calls.length === 2);
    expect(s.onPeer.mock.calls).toEqual([['answer', 'l1'], ['result', 'l2']]);
  });

  it('{t:peer, kind:event} は onEvent だけを呼び、受け箱の ID は渡さず、onPeer には回さない。形の違うものは呼ばない', async () => {
    const s = await setup();
    s.bell.check();
    await settle(() => s.w.open().length === 1);
    const ws = s.w.open()[0]!;
    for (const bad of ['{"t":"peer","kind":"event"}', '{"t":"peer","kind":"event","id":""}', '{"t":"peer","kind":"event","id":5}']) ws.send(bad);
    ws.send(JSON.stringify({ t: 'peer', kind: 'event', id: 'inbox-secret-id' }));
    ws.send(JSON.stringify({ t: 'peer', kind: 'answer', id: 'l1' }));
    await settle(() => s.onPeer.mock.calls.length === 1);
    expect(s.onEvent.mock.calls).toEqual([[]]);
    expect(s.onPeer.mock.calls).toEqual([['answer', 'l1']]);
  });

  it('つながるたびに onOpen を呼ぶ。切れて張り直したときも呼ぶ', async () => {
    const s = await setup();
    s.bell.check();
    await settle(() => s.onOpen.mock.calls.length === 1);
    s.w.open()[0]!.terminate();
    await settle(() => s.bell.state() === 'waiting');
    await s.timers.advance(1_000);
    await settle(() => s.onOpen.mock.calls.length === 2);
  });

  it('{t:ask} を onAsk に渡し、答えを {t:reply} で返す。開けないもの（null）には答えない', async () => {
    const s = await setup();
    s.bell.check();
    await settle(() => s.w.open().length === 1);
    const ws = s.w.open()[0]!;
    ws.send(JSON.stringify({ t: 'ask', id: 'q0', sealed: 'unopenable', epoch: 1 }));
    ws.send(JSON.stringify({ t: 'ask', id: 'q1', sealed: 'sealed-body', epoch: 2 }));
    await settle(() => s.w.received.some((x) => x.includes('q1')));
    // 世代（epoch）はスマホ用の鍵の世代で、そのまま onAsk に渡す。
    expect(s.onAsk).toHaveBeenCalledWith('q1', 'sealed-body', 2);
    expect(s.w.received.map((x) => JSON.parse(x) as unknown)).toEqual([{ t: 'reply', id: 'q1', sealed: 'reply-for-q1' }]);
  });

  it('{t:chat} を onChat に渡し、答えを {t:chat-reply} で返す。開けないもの（null）と投げたものには答えない', async () => {
    const onChat = vi.fn(async (f: { id: string; from: string }) => (f.id === 'c0' ? null : f.id === 'c9' ? Promise.reject(new Error('boom')) : { t: 'chat-reply' as const, id: f.id, from: f.from, sealed: `reply-${f.id}` }));
    const w = await fakeWorker();
    const timers = new FakeTimers();
    const bell = new MobileBell({ target: () => ({ url: w.url, headers: {} }), onLaunch: vi.fn(), onAsk: vi.fn(async () => null), onChat, timers });
    cleanups.push(() => bell.stop(), () => w.close());
    bell.check();
    await settle(() => w.open().length === 1);
    const ws = w.open()[0]!;
    ws.send(JSON.stringify({ t: 'chat', id: 'c0', from: 'pc-a', epoch: 3, sealed: 'unopenable' }));
    ws.send(JSON.stringify({ t: 'chat', id: 'c9', from: 'pc-a', epoch: 3, sealed: 'x' }));
    ws.send(JSON.stringify({ t: 'chat', id: 'c1', from: 'pc-a', epoch: 3, sealed: 'sealed-body' }));
    await settle(() => w.received.some((x) => x.includes('c1')));
    expect(onChat).toHaveBeenCalledWith({ t: 'chat', id: 'c1', from: 'pc-a', epoch: 3, sealed: 'sealed-body' });
    expect(w.received.map((x) => JSON.parse(x) as unknown)).toEqual([{ t: 'chat-reply', id: 'c1', from: 'pc-a', sealed: 'reply-c1' }]);
  });

  it('{t:phone-chat} を onPhoneChat に渡し、答えを {t:phone-chat-reply} で返す。chat の口には渡さない。形の違うものと開けないものには答えない', async () => {
    const onChat = vi.fn(async () => null);
    const onPhoneChat = vi.fn(async (f: { id: string; from: string }) => (f.id === 'p0' ? null : { t: 'phone-chat-reply' as const, id: f.id, from: f.from, sealed: `reply-${f.id}` }));
    const w = await fakeWorker();
    const bell = new MobileBell({ target: () => ({ url: w.url, headers: {} }), onLaunch: vi.fn(), onAsk: vi.fn(async () => null), onChat, onPhoneChat, timers: new FakeTimers() });
    cleanups.push(() => bell.stop(), () => w.close());
    bell.check();
    await settle(() => w.open().length === 1);
    const ws = w.open()[0]!;
    for (const bad of ['{"t":"phone-chat"}', '{"t":"phone-chat","id":"c","from":"p","epoch":0,"sealed":"x"}', '{"t":"phone-chat","id":"c","epoch":1,"sealed":"x"}']) ws.send(bad);
    ws.send(JSON.stringify({ t: 'phone-chat', id: 'p0', from: 'phone-1', epoch: 2, sealed: 'unopenable' }));
    ws.send(JSON.stringify({ t: 'phone-chat', id: 'p1', from: 'phone-1', epoch: 2, sealed: 'sealed-body' }));
    await settle(() => w.received.some((x) => x.includes('p1')));
    expect(onPhoneChat).toHaveBeenCalledTimes(2);
    expect(onPhoneChat).toHaveBeenCalledWith({ t: 'phone-chat', id: 'p1', from: 'phone-1', epoch: 2, sealed: 'sealed-body' });
    expect(onChat).not.toHaveBeenCalled();
    expect(w.received.map((x) => JSON.parse(x) as unknown)).toEqual([{ t: 'phone-chat-reply', id: 'p1', from: 'phone-1', sealed: 'reply-p1' }]);
  });

  it('形の違う {t:chat} は onChat に渡さない（id、from、epoch、sealed の欠け）', async () => {
    const onChat = vi.fn(async () => null);
    const w = await fakeWorker();
    const bell = new MobileBell({ target: () => ({ url: w.url, headers: {} }), onLaunch: vi.fn(), onAsk: vi.fn(async () => null), onChat, timers: new FakeTimers() });
    cleanups.push(() => bell.stop(), () => w.close());
    bell.check();
    await settle(() => w.open().length === 1);
    const ws = w.open()[0]!;
    for (const bad of ['{"t":"chat"}', '{"t":"chat","id":"c","from":"p","sealed":"x"}', '{"t":"chat","id":"c","from":"p","epoch":0,"sealed":"x"}', '{"t":"chat","id":"c","epoch":1,"sealed":"x"}', '{"t":"chat","from":"p","epoch":1,"sealed":"x"}', '{"t":"chat","id":"c","from":"p","epoch":1}', `{"t":"chat","id":"${'a'.repeat(129)}","from":"p","epoch":1,"sealed":"x"}`]) ws.send(bad);
    ws.send(JSON.stringify({ t: 'launch' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(onChat).not.toHaveBeenCalled();
  });

  it('形の違う文面は無視して落ちない', async () => {
    const s = await setup();
    s.bell.check();
    await settle(() => s.w.open().length === 1);
    const ws = s.w.open()[0]!;
    // 世代の無い問い合わせ（版 8 までの形）と、世代の形が違うものも無視する。
    for (const bad of ['not json', '{"t":"ask"}', '{"t":"ask","id":1,"sealed":"x","epoch":1}', '{"t":"ask","id":"q","sealed":"x"}', '{"t":"ask","id":"q","sealed":"x","epoch":0}', '{"t":"ask","id":"q","sealed":"x","epoch":"1"}', '{"t":"other"}', 'null']) ws.send(bad);
    ws.send(JSON.stringify({ t: 'launch' }));
    await settle(() => s.onLaunch.mock.calls.length === 1);
    expect(s.onAsk).not.toHaveBeenCalled();
    expect(s.bell.state()).toBe('open');
  });

  it('30 秒ごとに ping を送る', async () => {
    const s = await setup();
    s.bell.check();
    await settle(() => s.bell.state() === 'open');
    await s.timers.advance(BELL_PING_MS - 1);
    await new Promise((r) => setTimeout(r, 20));
    expect(s.w.received).toEqual([]);
    await s.timers.advance(1);
    await settle(() => s.w.received.length === 1);
    expect(s.w.received).toEqual(['ping']);
    expect(BELL_PING_MS).toBe(30_000);
  });

  it('75 秒 pong が無ければ切って張り直す。pong が来ていれば張り直さない', async () => {
    const s = await setup({ pong: false });
    s.bell.check();
    await settle(() => s.bell.state() === 'open');
    await s.timers.advance(BELL_PONG_TIMEOUT_MS - 1);
    expect(s.bell.state()).toBe('open');
    await s.timers.advance(1);
    await settle(() => s.bell.state() === 'waiting');
    await s.timers.advance(BELL_RETRY_MIN_MS);
    await settle(() => s.w.attempts.length === 2 && s.bell.state() === 'open');
    expect(BELL_PONG_TIMEOUT_MS).toBe(75_000);

    // pong を返すようにすると、30 秒ごとの ping で生きていると分かり、張り直さない。
    s.w.state.pong = true;
    for (let i = 0; i < 6; i++) {
      await s.timers.advance(BELL_PING_MS);
      await settle(() => s.w.received.filter((x) => x === 'ping').length >= i + 1 + 2);
    }
    expect(s.w.attempts).toHaveLength(2);
    expect(s.bell.state()).toBe('open');
  });

  it('つなげなければ 1、2、4… 秒と倍に待ち、60 秒で頭打ちにして張り直す', async () => {
    const s = await setup({ reject: 500 });
    s.bell.check();
    await settle(() => s.bell.state() === 'waiting');
    expect(s.w.attempts).toHaveLength(1);
    const waits = [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000];
    for (const [i, ms] of waits.entries()) {
      await s.timers.advance(ms - 1);
      expect(s.w.attempts).toHaveLength(i + 1);
      await s.timers.advance(1);
      await settle(() => s.w.attempts.length === i + 2 && s.bell.state() === 'waiting');
    }
    expect(BELL_RETRY_MIN_MS).toBe(1000);
    expect(BELL_RETRY_MAX_MS).toBe(60_000);
  });

  for (const status of [401, 403]) {
    it(`${status} で断られたら張り直さず、つなぎ先が変わるまで止める`, async () => {
      const s = await setup({ reject: status });
      s.bell.check();
      await settle(() => s.w.attempts.length === 1 && s.bell.state() === 'idle');
      await s.timers.advance(BELL_RETRY_MAX_MS * 3);
      s.bell.check();
      await new Promise((r) => setTimeout(r, 30));
      expect(s.w.attempts).toHaveLength(1);
      expect(s.bell.state()).toBe('idle');
      expect(s.timers.pendingCount()).toBe(0);
      // トークンを読み直した（つなぎ先が変わった）ら、もう一度試す。
      s.w.state.reject = false;
      s.setTarget({ url: s.w.url, headers: { authorization: 'Bearer renewed' } });
      s.bell.check();
      await settle(() => s.w.attempts.length === 2 && s.bell.state() === 'open');
    });
  }

  it('断られた後につなぎ先が一度無くなり、同じ先が戻ったら、もう一度試す', async () => {
    const s = await setup({ reject: 401 });
    s.bell.check();
    await settle(() => s.w.attempts.length === 1 && s.bell.state() === 'idle');
    // クラウドから抜けて、同じ先とトークンで入り直した。
    s.setTarget(null);
    s.bell.check();
    s.w.state.reject = false;
    s.setTarget({ url: s.w.url, headers: { authorization: 'Bearer pc-token', [COMPAT_HEADER]: String(COMPAT_VERSION) } });
    s.bell.check();
    await settle(() => s.w.attempts.length === 2 && s.bell.state() === 'open');
  });

  for (const status of [503, 404, 426]) {
    it(`${status}（常時接続の無い Worker）では、待ちを上限の 60 秒にして張り直す`, async () => {
      const s = await setup({ reject: status });
      s.bell.check();
      await settle(() => s.w.attempts.length === 1 && s.bell.state() === 'waiting');
      await s.timers.advance(BELL_RETRY_MAX_MS - 1);
      expect(s.w.attempts).toHaveLength(1);
      await s.timers.advance(1);
      await settle(() => s.w.attempts.length === 2 && s.bell.state() === 'waiting');
      await s.timers.advance(BELL_RETRY_MAX_MS - 1);
      expect(s.w.attempts).toHaveLength(2);
    });
  }

  it('同じ PC の新しいつながりに替えられた（4000）ら、待ちを上限の 60 秒にして張り直す', async () => {
    const s = await setup();
    s.bell.check();
    await settle(() => s.w.open().length === 1);
    s.w.open()[0]!.close(4000, 'replaced');
    await settle(() => s.bell.state() === 'waiting');
    await s.timers.advance(BELL_RETRY_MAX_MS - 1);
    expect(s.w.attempts).toHaveLength(1);
    await s.timers.advance(1);
    await settle(() => s.w.attempts.length === 2 && s.bell.state() === 'open');
  });

  it('つながって pong を受けたら、待ちの長さを 1 秒に戻す', async () => {
    const s = await setup({ reject: 500 });
    s.bell.check();
    await settle(() => s.bell.state() === 'waiting');
    await s.timers.advance(1000);
    await settle(() => s.w.attempts.length === 2 && s.bell.state() === 'waiting');
    s.w.state.reject = false;
    await s.timers.advance(2000);
    await settle(() => s.bell.state() === 'open');
    await s.timers.advance(BELL_PING_MS);
    await settle(() => s.w.received.includes('ping'));
    await new Promise((r) => setTimeout(r, 30));
    // Worker の側から切る。
    for (const c of s.w.open()) c.close();
    await settle(() => s.bell.state() === 'waiting');
    await s.timers.advance(BELL_RETRY_MIN_MS);
    await settle(() => s.w.attempts.length === 4 && s.bell.state() === 'open');
  });

  it('つなぎ先が変わったら古いのを閉じて新しい先へつなぐ。無くなったら閉じて張り直さない', async () => {
    const s = await setup();
    const w2 = await fakeWorker();
    cleanups.push(() => w2.close());
    s.bell.check();
    await settle(() => s.w.open().length === 1);
    s.setTarget({ url: w2.url, headers: { authorization: 'Bearer new-token' } });
    s.bell.check();
    await settle(() => s.w.open().length === 0 && w2.open().length === 1 && s.bell.state() === 'open');
    expect(w2.attempts[0]!.authorization).toBe('Bearer new-token');
    // 同じ先でもトークンが変われば張り直す。
    s.setTarget({ url: w2.url, headers: { authorization: 'Bearer newer-token' } });
    s.bell.check();
    await settle(() => w2.attempts.length === 2 && w2.open().length === 1 && s.bell.state() === 'open');
    s.setTarget(null);
    s.bell.check();
    await settle(() => w2.open().length === 0);
    expect(s.bell.state()).toBe('idle');
    await s.timers.advance(BELL_RETRY_MAX_MS * 2);
    await new Promise((r) => setTimeout(r, 30));
    expect(w2.attempts).toHaveLength(2);
    expect(s.timers.pendingCount()).toBe(0);
  });

  it('stop で閉じ、タイマーを残さず、以後はつながない', async () => {
    const s = await setup();
    s.bell.check();
    await settle(() => s.w.open().length === 1);
    s.bell.stop();
    await settle(() => s.w.open().length === 0);
    expect(s.timers.pendingCount()).toBe(0);
    s.bell.check();
    await new Promise((r) => setTimeout(r, 30));
    expect(s.w.attempts).toHaveLength(1);
  });
});
