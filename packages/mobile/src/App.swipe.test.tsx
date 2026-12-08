import { aadPhoneChat, aadPhoneChatReply, open, parsePeerChatRequest, seal, type MobileFeed, type PeerChatReply, type PeerChatState } from '@agent-hangar/shared';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App.tsx';
import * as store from './store.ts';
import { connectPhone, feedOf, inboxOf, liveItem, makeKey, MIN } from './test/fixtures.ts';
import { json } from './test/pairText.ts';

let key: CryptoKey;
let feeds: MobileFeed[];
let asked: string[];
let now = 0;

const CHAT = { asks: true, images: true, effort: true, chat: { input: true } };
const state: PeerChatState = { sessionId: 's-1', status: 'waiting', items: [{ uuid: 'a1', at: 1, kind: 'assistant', text: '許可を待っています' }], queued: [], cursor: 'a1', truncated: false };

beforeEach(async () => {
  key = await makeKey();
  await store.clearPairing();
  await connectPhone(key);
  asked = [];
  now = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  feeds = [feedOf('pc-1', 'Mac', { caps: CHAT, live: [liveItem({ sessionId: 's-1', status: 'waiting', statusAt: Date.now() - 5 * MIN, title: '会話の題' })] })];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/m/inbox')) return json(await inboxOf(key, feeds, { now: Date.now() }));
      if (url.endsWith('/m/chat')) {
        const body = JSON.parse(init!.body as string) as { askId: string; to: string; sealed: string };
        const req = parsePeerChatRequest(await open<unknown>(key, aadPhoneChat(body.askId, body.to), body.sealed))!;
        asked.push(req.sessionId);
        const reply: PeerChatReply = { ok: true, state };
        return json({ sealed: await seal(key, aadPhoneChatReply(body.askId), reply) });
      }
      return json({}, 404);
    }),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const W = (): number => window.innerWidth;

/** 指で払う。点ごとに時刻を step ms 進める。 */
function drag(el: Element, points: [number, number][], step = 100): void {
  const [x0, y0] = points[0]!;
  fireEvent.touchStart(el, { touches: [{ clientX: x0, clientY: y0 }] });
  for (const [x, y] of points.slice(1)) {
    now += step;
    fireEvent.touchMove(el, { touches: [{ clientX: x, clientY: y }] });
  }
  fireEvent.touchEnd(el, { touches: [] });
}

async function openChat(): Promise<HTMLElement> {
  render(<App pairText={null} />);
  fireEvent.click(await screen.findByText(/会話の題/));
  await screen.findByRole('dialog', { name: '会話の題' });
  return screen.findByText('許可を待っています');
}

describe('App の会話のページを指で払う', () => {
  it('本文のどこからでも右へ大きく払うと受信箱に戻る', async () => {
    const body = await openChat();
    drag(body, [[200, 300], [230, 302], [400, 305], [200 + W() * 0.5, 306]]);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '会話の題' })).toBeNull());
  });

  it('少しだけゆっくり払って離すと、会話に留まる', async () => {
    const body = await openChat();
    drag(body, [[200, 300], [215, 300], [230, 300], [240, 300]], 200);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByRole('dialog', { name: '会話の題' })).toBeTruthy();
  });

  it('縦に動かした指は払う操作にしない', async () => {
    const body = await openChat();
    drag(body, [[200, 300], [205, 360], [260, 600], [700, 700]]);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByRole('dialog', { name: '会話の題' })).toBeTruthy();
  });

  it('左へ払っても戻らない', async () => {
    const body = await openChat();
    drag(body, [[700, 300], [680, 300], [300, 300], [100, 300]]);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByRole('dialog', { name: '会話の題' })).toBeTruthy();
  });

  it('入力欄から払っても戻らない', async () => {
    await openChat();
    const ta = document.querySelector('textarea')!;
    drag(ta, [[200, 300], [230, 302], [200 + W() * 0.5, 306]]);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByRole('dialog', { name: '会話の題' })).toBeTruthy();
  });

  it('戻ったあと右端に目印が出て、右端から左へ払うと同じ会話がまた開く', async () => {
    const body = await openChat();
    drag(body, [[200, 300], [230, 302], [200 + W() * 0.5, 306]]);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '会話の題' })).toBeNull());
    expect(document.querySelector('.swipe-peek.on')).toBeTruthy();
    const before = asked.length;
    drag(document.body, [[W() - 4, 300], [W() - 30, 302], [W() * 0.3, 306]]);
    expect(await screen.findByRole('dialog', { name: '会話の題' })).toBeTruthy();
    await waitFor(() => expect(asked.length).toBeGreaterThan(before));
    expect(document.querySelector('.swipe-peek.on')).toBeNull();
  });

  it('戻るボタンで閉じたあとも、右端から進める', async () => {
    await openChat();
    fireEvent.click(screen.getByRole('button', { name: '戻る' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '会話の題' })).toBeNull());
    drag(document.body, [[W() - 4, 300], [W() - 30, 302], [W() * 0.3, 306]]);
    expect(await screen.findByRole('dialog', { name: '会話の題' })).toBeTruthy();
  });

  it('右端から少しだけ払って離すと、会話は開かないまま', async () => {
    const body = await openChat();
    drag(body, [[200, 300], [230, 302], [200 + W() * 0.5, 306]]);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '会話の題' })).toBeNull());
    drag(document.body, [[W() - 4, 300], [W() - 20, 300], [W() - 30, 300]], 200);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByRole('dialog', { name: '会話の題' })).toBeNull();
  });

  it('右端でない所から左へ払っても進まない', async () => {
    const body = await openChat();
    drag(body, [[200, 300], [230, 302], [200 + W() * 0.5, 306]]);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '会話の題' })).toBeNull());
    drag(document.body, [[W() * 0.6, 300], [W() * 0.6 - 30, 302], [W() * 0.1, 306]]);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('dialog', { name: '会話の題' })).toBeNull();
  });

  const wrapEl = (): HTMLElement => document.querySelector<HTMLElement>('.swipe-page')!;
  const underEl = (): HTMLElement => document.querySelector<HTMLElement>('.under')!;
  const touch = (x: number, y: number): { clientX: number; clientY: number } => ({ clientX: x, clientY: y });

  it('払う途中で 2 本目の指が触れたら、ページと受信箱を元の位置へ戻し、離しても戻らない', async () => {
    const body = await openChat();
    fireEvent.touchStart(body, { touches: [touch(200, 300)] });
    now += 100;
    fireEvent.touchMove(body, { touches: [touch(230, 302)] });
    now += 100;
    fireEvent.touchMove(body, { touches: [touch(200 + W() * 0.5, 305)] });
    expect(wrapEl().style.transform).toContain(`translateX(${W() * 0.5}px)`);
    fireEvent.touchStart(body, { touches: [touch(200 + W() * 0.5, 305), touch(500, 500)] });
    expect(wrapEl().style.transform).toBe('');
    expect(underEl().style.transform).toBe('');
    now += 100;
    fireEvent.touchMove(body, { touches: [touch(200 + W() * 0.8, 305), touch(500, 500)] });
    expect(wrapEl().style.transform).toBe('');
    fireEvent.touchEnd(body, { touches: [] });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByRole('dialog', { name: '会話の題' })).toBeTruthy();
  });

  it('touchcancel は、大きく動いていても元へ戻す', async () => {
    const body = await openChat();
    fireEvent.touchStart(body, { touches: [touch(200, 300)] });
    now += 100;
    fireEvent.touchMove(body, { touches: [touch(230, 302)] });
    now += 100;
    fireEvent.touchMove(body, { touches: [touch(200 + W() * 0.6, 305)] });
    fireEvent.touchCancel(body, { touches: [] });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByRole('dialog', { name: '会話の題' })).toBeTruthy();
    expect(wrapEl().style.transform).toBe('');
    expect(underEl().style.transform).toBe('');
  });

  it('進むの途中で touchcancel が来たら、会話は開かないまま', async () => {
    const body = await openChat();
    drag(body, [[200, 300], [230, 302], [200 + W() * 0.5, 306]]);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '会話の題' })).toBeNull());
    fireEvent.touchStart(document.body, { touches: [touch(W() - 4, 300)] });
    now += 100;
    fireEvent.touchMove(document.body, { touches: [touch(W() - 30, 302)] });
    now += 100;
    fireEvent.touchMove(document.body, { touches: [touch(W() * 0.2, 305)] });
    fireEvent.touchCancel(document.body, { touches: [] });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByRole('dialog', { name: '会話の題' })).toBeNull();
    expect(document.querySelector('.swipe-page')).toBeNull();
  });

  it('右端から払う途中では会話を読みに行かず、進みきってから読む', async () => {
    const body = await openChat();
    drag(body, [[200, 300], [230, 302], [200 + W() * 0.5, 306]]);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '会話の題' })).toBeNull());
    const before = asked.length;
    fireEvent.touchStart(document.body, { touches: [touch(W() - 4, 300)] });
    now += 100;
    fireEvent.touchMove(document.body, { touches: [touch(W() - 30, 302)] });
    now += 100;
    fireEvent.touchMove(document.body, { touches: [touch(W() * 0.3, 305)] });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(document.querySelector('.swipe-page')).toBeTruthy();
    expect(asked.length).toBe(before);
    fireEvent.touchEnd(document.body, { touches: [] });
    expect(await screen.findByRole('dialog', { name: '会話の題' })).toBeTruthy();
    await waitFor(() => expect(asked.length).toBeGreaterThan(before));
  });

  it('別の画面（設定）を開いたら、進むは消える', async () => {
    const body = await openChat();
    drag(body, [[200, 300], [230, 302], [200 + W() * 0.5, 306]]);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '会話の題' })).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '設定' }));
    fireEvent.click(await screen.findByRole('button', { name: '完了' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    drag(document.body, [[W() - 4, 300], [W() - 30, 302], [W() * 0.3, 306]]);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('dialog', { name: '会話の題' })).toBeNull();
  });
});
