import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHECK_SESSION, checkNoticeClose, clearNoticesWhileOpen, clearSessionNotices } from './push.ts';
import { clearNoticeLog, loadNoticeLog } from './store.ts';

/** 出ている通知（getNotifications が返すもの）の偽物。 */
type Live = { title: string; data: unknown; close: () => void };

function fakeRegistration(o: { noGet?: boolean; closeIgnored?: boolean } = {}) {
  const live: Live[] = [];
  const add = (title: string, data: unknown): void => {
    const n: Live = { title, data, close: () => { if (!o.closeIgnored) live.splice(live.indexOf(n), 1); } };
    live.push(n);
  };
  const reg = {
    showNotification: async (title: string, options: NotificationOptions) => add(title, options.data),
    ...(o.noGet ? {} : { getNotifications: async () => [...live] }),
  };
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { ready: Promise.resolve(reg), getRegistration: async () => reg } });
  return { live, add };
}

beforeEach(async () => {
  await clearNoticeLog();
});

afterEach(() => {
  delete (navigator as { serviceWorker?: unknown }).serviceWorker;
});

describe('clearSessionNotices（アプリで会話を開いたとき）', () => {
  it('その会話の通知を全部閉じ、ほかの会話は残す。記録に件数を残す', async () => {
    const r = fakeRegistration();
    r.add('a1', { sessionId: 's-1' });
    r.add('b', { sessionId: 's-2' });
    r.add('a2', { sessionId: 's-1' });
    await clearSessionNotices('s-1');
    expect(r.live.map((n) => n.title)).toEqual(['b']);
    expect(await loadNoticeLog()).toMatchObject([{ ev: 'open', same: 2, left: 0, get: true }]);
  });

  it('その会話の通知が無ければ何もせず、記録も増やさない', async () => {
    const r = fakeRegistration();
    r.add('b', { sessionId: 's-2' });
    await clearSessionNotices('s-1');
    expect(r.live).toHaveLength(1);
    expect(await loadNoticeLog()).toEqual([]);
  });

  it('サービスワーカーや getNotifications が無くても投げない', async () => {
    await expect(clearSessionNotices('s-1')).resolves.toBeUndefined();
    fakeRegistration({ noGet: true });
    await expect(clearSessionNotices('s-1')).resolves.toBeUndefined();
  });
});

describe('clearNoticesWhileOpen（会話の画面）', () => {
  it('開いたときと、画面が見えるようになったときに閉じる。外した後は閉じない', async () => {
    const r = fakeRegistration();
    r.add('a1', { sessionId: 's-1' });
    const off = clearNoticesWhileOpen('s-1');
    await vi.waitFor(() => expect(r.live).toHaveLength(0));
    r.add('a2', { sessionId: 's-1' });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(r.live).toHaveLength(0));
    off();
    r.add('a3', { sessionId: 's-1' });
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise((res) => setTimeout(res, 20));
    expect(r.live).toHaveLength(1);
  });
});

describe('checkNoticeClose（通知の動作の確認）', () => {
  it('試しの通知を 2 件出し、数えて閉じ、残りを数える。効く端末では 2 件出て 0 件残る', async () => {
    const r = fakeRegistration();
    expect(await checkNoticeClose()).toEqual({ get: true, shown: 2, left: 0 });
    expect(r.live).toEqual([]);
    expect(await loadNoticeLog()).toMatchObject([{ ev: 'check', same: 2, left: 0, get: true }]);
  });

  it('close が効かない端末では残った数を返す。試しの通知は試しの会話の ID を持つ', async () => {
    const r = fakeRegistration({ closeIgnored: true });
    expect(await checkNoticeClose()).toEqual({ get: true, shown: 2, left: 2 });
    expect(r.live.every((n) => (n.data as { sessionId: string }).sessionId === CHECK_SESSION)).toBe(true);
  });

  it('getNotifications が無い端末では get が false。サービスワーカーが無ければ null', async () => {
    expect(await checkNoticeClose()).toBeNull();
    fakeRegistration({ noGet: true });
    expect(await checkNoticeClose()).toEqual({ get: false, shown: 0, left: null });
  });
});
