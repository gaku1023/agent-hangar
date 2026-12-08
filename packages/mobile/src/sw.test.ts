import fs from 'node:fs';
import path from 'node:path';
import type { PhoneNotice } from '@agent-hangar/shared/src/mobile.ts';
import { openPhoneNotice, sealPhoneNotice } from '@agent-hangar/shared/src/mobileCrypto.ts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearNoticeLog, clearPhoneKeys, loadNoticeLog, savePhoneKey } from './store.ts';
import { makeKey, randomKeyBytes } from './test/fixtures.ts';

// public/sw.js は素の JS で、shared の TS を読めない。
// ここでは偽の self の上で sw.js をそのまま走らせ、shared の sealPhoneNotice で封じたものを sw.js の手順で開けることを確かめる。
const code = fs.readFileSync(path.resolve(import.meta.dirname, '../public/sw.js'), 'utf8');
const ORIGIN = 'https://hangar.example.workers.dev';
const GENERIC = 'hangar に新しい知らせがあります';

type Shown = { title: string; options: NotificationOptions & { data?: unknown } };
type Win = { url: string; focused: boolean; messages: unknown[]; focus: () => Promise<Win>; postMessage: (m: unknown) => void };

/** 出ている通知（getNotifications が返すもの）。close で外れる。 */
type Live = { title: string; data: unknown; close: () => void };

function boot(windows: Win[] = [], o: { noGet?: boolean; closeIgnored?: boolean; hangGet?: boolean } = {}) {
  const handlers: Record<string, (e: unknown) => void> = {};
  const shown: Shown[] = [];
  const opened: string[] = [];
  const live: Live[] = [];
  /** 呼ばれた順（show と get）。 */
  const calls: string[] = [];
  const add = (title: string, data: unknown): Live => {
    const n: Live = { title, data, close: () => { if (!o.closeIgnored) live.splice(live.indexOf(n), 1); } };
    live.push(n);
    return n;
  };
  const self = {
    location: { href: `${ORIGIN}/app/sw.js`, origin: ORIGIN },
    addEventListener: (type: string, f: (e: unknown) => void) => {
      handlers[type] = f;
    },
    skipWaiting: () => undefined,
    indexedDB: globalThis.indexedDB,
    crypto: globalThis.crypto,
    registration: {
      showNotification: async (title: string, options: NotificationOptions) => {
        calls.push('show');
        shown.push({ title, options });
        add(title, options.data);
      },
      ...(o.noGet
        ? {}
        : {
            getNotifications: (): Promise<Live[]> => {
              calls.push('get');
              // 固まる端末：いつまでも答えない。
              return o.hangGet ? new Promise(() => {}) : Promise.resolve([...live]);
            },
          }),
    },
    clients: {
      claim: async () => undefined,
      matchAll: async () => windows,
      openWindow: async (url: string) => {
        opened.push(url);
        return null;
      },
    },
  };
  new Function('self', code)(self);
  return { handlers, shown, opened, live, add, calls };
}

/** 通知の data から、通知ごとの印（nid）を除いたもの。 */
const dataOf = (s: Shown): unknown => {
  const { nid: _nid, ...rest } = (s.options.data ?? {}) as Record<string, unknown>;
  return rest;
};

/** push の出来事を渡して、waitUntil に渡された仕事が終わるまで待つ。 */
async function push(h: ReturnType<typeof boot>, text: string | null): Promise<void> {
  let job: Promise<unknown> = Promise.resolve();
  h.handlers.push!({ data: text === null ? null : { text: () => text }, waitUntil: (p: Promise<unknown>) => (job = p) });
  await job;
}

const notice = (p: Partial<PhoneNotice> = {}): PhoneNotice => ({ title: '会話 a', pcName: 'pc-a', sessionId: 's-1', count: 1, ...p });

beforeEach(async () => {
  await clearPhoneKeys();
  await clearNoticeLog();
});

afterEach(async () => {
  await clearPhoneKeys();
});

describe('sw.js と store.ts の IndexedDB', () => {
  it('DB の名前と版がそろっている（store.ts だけ版を上げると、sw.js が鍵を読めず題の無い汎用の通知になる）', () => {
    const store = fs.readFileSync(path.resolve(import.meta.dirname, 'store.ts'), 'utf8');
    const nameOf = (s: string) => /const DB_NAME = '([^']+)'/.exec(s)?.[1];
    const versionOf = (s: string) => /\.open\(DB_NAME, (\d+)\)/.exec(s)?.[1];
    expect(nameOf(code)).toBe(nameOf(store));
    expect(versionOf(code)).toBeDefined();
    expect(versionOf(code)).toBe(versionOf(store));
  });
});

describe('sw.js の push', () => {
  it('shared の sealPhoneNotice で封じた通知を、ローカルの M[世代] で開いて出す', async () => {
    const key = await makeKey();
    await savePhoneKey(2, key);
    const h = boot();
    await push(h, await sealPhoneNotice(key, 2, notice()));
    expect(h.shown).toHaveLength(1);
    expect(h.shown[0]!.title).toBe('【入力待ち】会話 a');
    // 場面の欄が無い古い PC の入力待ちは、今までどおり PC の名前を出す。
    expect(h.shown[0]!.options.body).toBe('入力待ちです\npc-a');
    expect(dataOf(h.shown[0]!)).toEqual({ sessionId: 's-1', pcName: 'pc-a' });
  });

  it('生の 32 バイトで封じても、取り出せない鍵で開ける', async () => {
    const raw = randomKeyBytes();
    await savePhoneKey(1, await makeKey(raw));
    const h = boot();
    await push(h, await sealPhoneNotice(raw, 1, notice({ title: '題', pcName: 'pc-b' })));
    expect(h.shown[0]).toMatchObject({ title: '【入力待ち】題', options: { body: '入力待ちです\npc-b' } });
  });

  it('2 件以上なら見出しが「【入力待ち】〈題〉ほか n 件」', async () => {
    const key = await makeKey();
    await savePhoneKey(1, key);
    const h = boot();
    await push(h, await sealPhoneNotice(key, 1, notice({ count: 3 })));
    expect(h.shown[0]!.title).toBe('【入力待ち】会話 a ほか 2 件');
  });

  it.each([
    ['done', '【完了】会話 a'],
    ['ask', '【判断が必要】会話 a'],
    ['progress', '【途中】会話 a'],
  ] as const)('未読の場面（%s）を題の頭に【】で出し、本文の 2 行目にプロジェクトを出す', async (scene, title) => {
    const key = await makeKey();
    await savePhoneKey(1, key);
    const h = boot();
    await push(h, await sealPhoneNotice(key, 1, notice({ kind: 'unread', body: 'テストが通りました', scene, project: 'shopping', showPc: false })));
    expect(h.shown[0]!.title).toBe(title);
    expect(h.shown[0]!.options.body).toBe('テストが通りました\nshopping');
  });

  it('showPc が真なら、プロジェクトの後に PC の名前を出す', async () => {
    const key = await makeKey();
    await savePhoneKey(1, key);
    const h = boot();
    await push(h, await sealPhoneNotice(key, 1, notice({ kind: 'unread', body: '済みました', scene: 'done', project: 'shopping', showPc: true })));
    expect(h.shown[0]!.options.body).toBe('済みました\nshopping · pc-a');
  });

  it.each([
    ['input', '【入力待ち】会話 a', '入力待ちです'],
    ['permission', '【許可待ち】会話 a', '許可待ちです'],
  ] as const)('問いの文が無い待ち（%s）は、場面の定型の文を本文にする', async (scene, title, body) => {
    const key = await makeKey();
    await savePhoneKey(1, key);
    const h = boot();
    await push(h, await sealPhoneNotice(key, 1, notice({ kind: 'waiting', scene, showPc: false })));
    expect(h.shown[0]!.title).toBe(title);
    expect(h.shown[0]!.options.body).toBe(body);
  });

  it('未読（kind unread）は、題を会話の名前、本文を body にし、「ほか n 件」を付けない。押したときの開き先は同じ', async () => {
    const key = await makeKey();
    await savePhoneKey(1, key);
    const h = boot();
    await push(h, await sealPhoneNotice(key, 1, notice({ kind: 'unread', body: 'テストが通りました', count: 3 })));
    expect(h.shown[0]!.title).toBe('会話 a');
    expect(h.shown[0]!.options.body).toBe('テストが通りました');
    expect(dataOf(h.shown[0]!)).toEqual({ sessionId: 's-1', pcName: 'pc-a' });
  });

  it('kind が waiting で body があれば、問いの文を本文にする', async () => {
    const key = await makeKey();
    await savePhoneKey(1, key);
    const h = boot();
    await push(h, await sealPhoneNotice(key, 1, notice({ kind: 'waiting', scene: 'input', body: 'どちらの案で進めますか？', project: 'shopping', showPc: false })));
    expect(h.shown[0]!.title).toBe('【入力待ち】会話 a');
    expect(h.shown[0]!.options.body).toBe('どちらの案で進めますか？\nshopping');
  });

  it('世代の合う鍵を選ぶ（古い世代と新しい世代が両方ある）', async () => {
    const old = await makeKey();
    const next = await makeKey();
    await savePhoneKey(1, old);
    await savePhoneKey(2, next);
    const h = boot();
    await push(h, await sealPhoneNotice(old, 1, notice({ title: '古い世代' })));
    expect(h.shown[0]!.title).toBe('【入力待ち】古い世代');
  });

  it.each([
    ['鍵が無い', async () => sealPhoneNotice(await makeKey(), 1, notice())],
    ['世代の鍵が無い', async () => {
      const key = await makeKey();
      await savePhoneKey(1, key);
      return sealPhoneNotice(key, 2, notice());
    }],
    ['鍵が違う', async () => {
      await savePhoneKey(1, await makeKey());
      return sealPhoneNotice(await makeKey(), 1, notice());
    }],
    ['頭の世代を書き換えた', async () => {
      const key = await makeKey();
      await savePhoneKey(1, key);
      await savePhoneKey(2, key);
      return (await sealPhoneNotice(key, 1, notice())).replace(/^1\./, '2.');
    }],
    ['形が違う', async () => 'not-a-notice'],
    ['base64url が壊れている', async () => '1.a'],
    ['本文が無い', async () => null],
  ])('開けないとき（%s）は汎用の文で必ず出す', async (_, make) => {
    const text = await make();
    const h = boot();
    await push(h, text);
    expect(h.shown).toHaveLength(1);
    expect(h.shown[0]!.title).toBe('hangar');
    expect(h.shown[0]!.options.body).toBe(GENERIC);
    expect(dataOf(h.shown[0]!)).toEqual({ sessionId: null });
  });

  it('通知の deviceId を、押したときのために data に持つ', async () => {
    const key = await makeKey();
    await savePhoneKey(1, key);
    const h = boot();
    await push(h, await sealPhoneNotice(key, 1, notice({ deviceId: 'pc-1' })));
    expect(dataOf(h.shown[0]!)).toEqual({ sessionId: 's-1', deviceId: 'pc-1', pcName: 'pc-a' });
  });

  it('同じ会話の知らせは tag で重ね、鳴らし直す', async () => {
    const key = await makeKey();
    await savePhoneKey(1, key);
    const h = boot();
    await push(h, await sealPhoneNotice(key, 1, notice()));
    expect(h.shown[0]!.options.tag).toBe('session:s-1');
    expect((h.shown[0]!.options as { renotify?: boolean }).renotify).toBe(true);
  });

  it('shared の openPhoneNotice と同じものを読む（相互運用）', async () => {
    const key = await makeKey();
    await savePhoneKey(5, key);
    const sealed = await sealPhoneNotice(key, 5, notice({ title: 'x'.repeat(200), pcName: 'pc-c', sessionId: 's-9', count: 2 }));
    const opened = await openPhoneNotice(key, sealed);
    const h = boot();
    await push(h, sealed);
    expect(h.shown[0]!.title).toBe(`【入力待ち】${opened.title} ほか 1 件`);
    expect(dataOf(h.shown[0]!)).toEqual({ sessionId: opened.sessionId, pcName: 'pc-c' });
  });
});

describe('sw.js の notificationclick', () => {
  const click = async (h: ReturnType<typeof boot>, data: unknown): Promise<{ closed: boolean }> => {
    const note = { closed: false, data, close() {
      this.closed = true;
    } };
    let job: Promise<unknown> = Promise.resolve();
    h.handlers.notificationclick!({ notification: note, waitUntil: (p: Promise<unknown>) => (job = p) });
    await job;
    return note;
  };

  it('開いている hangar が無ければ、その会話の行を指して開く', async () => {
    const h = boot();
    const note = await click(h, { sessionId: 's-1/x' });
    expect(note.closed).toBe(true);
    expect(h.opened).toEqual([`${ORIGIN}/app/#open=${encodeURIComponent('s-1/x')}`]);
  });

  it('PC の ID と名前があれば、開く URL と message に添える', async () => {
    const h = boot();
    await click(h, { sessionId: 's-1', deviceId: 'pc-1', pcName: 'Mac mini' });
    expect(h.opened).toEqual([`${ORIGIN}/app/#open=s-1&device=pc-1&pc=${encodeURIComponent('Mac mini')}`]);
    const win: Win = { url: `${ORIGIN}/app/`, focused: false, messages: [], focus: async () => win, postMessage: (m) => win.messages.push(m) };
    const h2 = boot([win]);
    await click(h2, { sessionId: 's-1', deviceId: 'pc-1', pcName: 'Mac mini' });
    expect(win.messages).toEqual([{ type: 'hangar-open', sessionId: 's-1', deviceId: 'pc-1', pcName: 'Mac mini' }]);
  });

  it('汎用の知らせなら受信箱を開く', async () => {
    const h = boot();
    await click(h, { sessionId: null });
    expect(h.opened).toEqual([`${ORIGIN}/app/`]);
  });

  it('開いている hangar があれば、前に出して会話の ID を渡す', async () => {
    const win: Win = {
      url: `${ORIGIN}/app/`,
      focused: false,
      messages: [],
      focus: async () => {
        win.focused = true;
        return win;
      },
      postMessage: (m) => win.messages.push(m),
    };
    const h = boot([win]);
    await click(h, { sessionId: 's-2' });
    expect(win.focused).toBe(true);
    expect(win.messages).toEqual([{ type: 'hangar-open', sessionId: 's-2' }]);
    expect(h.opened).toEqual([]);
  });

  it('押したら、同じ会話のほかの通知も閉じる。別の会話と汎用の知らせは残す。記録に件数を残す', async () => {
    const h = boot();
    h.add('a1', { sessionId: 's-1' });
    h.add('a2', { sessionId: 's-1' });
    h.add('b', { sessionId: 's-2' });
    h.add('g', { sessionId: null });
    await click(h, { sessionId: 's-1' });
    expect(h.live.map((n) => n.title)).toEqual(['b', 'g']);
    expect((await loadNoticeLog()).at(-1)).toMatchObject({ ev: 'click', same: 2, left: 0, get: true });
  });
});

describe('sw.js の同じ会話の通知の束ね（iOS は tag で置き換えないので、閉じて 1 件にする）', () => {
  it('届いたら、同じ会話の前の通知を閉じ、新しい 1 件だけ残す。別の会話は残す', async () => {
    const key = await makeKey();
    await savePhoneKey(1, key);
    const h = boot();
    await push(h, await sealPhoneNotice(key, 1, notice({ kind: 'unread', body: '1 回目' })));
    await push(h, await sealPhoneNotice(key, 1, notice({ sessionId: 's-2', kind: 'unread', body: '別' })));
    await push(h, await sealPhoneNotice(key, 1, notice({ kind: 'unread', body: '2 回目' })));
    expect(h.shown).toHaveLength(3);
    expect(h.live.map((n) => n.title)).toEqual(['会話 a', '会話 a']);
    expect(h.live.map((n) => (n.data as { sessionId: string }).sessionId)).toEqual(['s-2', 's-1']);
    expect((await loadNoticeLog()).at(-1)).toMatchObject({ ev: 'push', same: 1, left: 0, get: true });
  });

  it('汎用の知らせ（会話が分からない）は閉じない', async () => {
    const h = boot();
    await push(h, null);
    await push(h, null);
    expect(h.live).toHaveLength(2);
  });

  it('getNotifications が無い、または close が効かない端末でも、通知は必ず出し、効かなかったことを記録する', async () => {
    const key = await makeKey();
    await savePhoneKey(1, key);
    const none = boot([], { noGet: true });
    await push(none, await sealPhoneNotice(key, 1, notice()));
    expect(none.shown).toHaveLength(1);
    expect((await loadNoticeLog()).at(-1)).toMatchObject({ ev: 'push', get: false });
    const stuck = boot([], { closeIgnored: true });
    await push(stuck, await sealPhoneNotice(key, 1, notice()));
    await push(stuck, await sealPhoneNotice(key, 1, notice()));
    expect(stuck.shown).toHaveLength(2);
    expect((await loadNoticeLog()).at(-1)).toMatchObject({ ev: 'push', same: 1, left: 1, get: true });
  });

  it('通知を先に出し、そのあとで出ている通知を数える（数えるのを待って出し遅れない）', async () => {
    const key = await makeKey();
    await savePhoneKey(1, key);
    const h = boot();
    await push(h, await sealPhoneNotice(key, 1, notice()));
    expect(h.calls[0]).toBe('show');
    expect(h.calls).toContain('get');
  });

  it('getNotifications が固まっても通知は出し、後始末は 2 秒で切り上げる', async () => {
    const key = await makeKey();
    await savePhoneKey(1, key);
    const h = boot([], { hangGet: true });
    const t0 = Date.now();
    await push(h, await sealPhoneNotice(key, 1, notice()));
    expect(h.shown).toHaveLength(1);
    expect(Date.now() - t0).toBeLessThan(3_500);
  });

  it('新しい通知は、同じ会話でも閉じない（通知ごとの印で見分ける）', async () => {
    const key = await makeKey();
    await savePhoneKey(1, key);
    const h = boot();
    await push(h, await sealPhoneNotice(key, 1, notice()));
    await push(h, await sealPhoneNotice(key, 1, notice()));
    expect(h.live).toHaveLength(1);
    expect((h.live[0]!.data as { nid?: unknown }).nid).toBe((h.shown[1]!.options.data as { nid?: unknown }).nid);
  });

  it('記録は新しい 20 件だけ持つ', async () => {
    const key = await makeKey();
    await savePhoneKey(1, key);
    const h = boot();
    const sealed = await sealPhoneNotice(key, 1, notice());
    for (let i = 0; i < 25; i++) await push(h, sealed);
    expect(await loadNoticeLog()).toHaveLength(20);
  });
});
