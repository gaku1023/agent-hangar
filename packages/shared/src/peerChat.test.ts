import { describe, expect, it } from 'vitest';
import { fromBase64Url, toBase64Url } from './e2e/bytes.ts';
import { deriveEpochKeys, randomEpochKey, type EpochKeys } from './e2e/keys.ts';
import { E2eOpenError, sealJson } from './e2e/seal.ts';
import type { PeerKeyring, PeerRoute } from './e2e/peer.ts';
import { PeerUnknownEpochError } from './e2e/peer.ts';
import * as shared from './index.ts';
import { COMPAT_VERSION } from './compat.ts';
import { PEER_BELL_KINDS } from './peerCloud.ts';
import {
  PEER_CHAT_ACCOUNT_MAX_CHARS,
  aadPeerChat,
  aadPeerChatReply,
  checkPeerChatRequest,
  openPeerChat,
  openPeerChatReply,
  parsePeerChatRequest,
  PEER_CHAT_CLOCK_SKEW_MS,
  PEER_CHAT_IMAGES_MAX,
  PEER_CHAT_REFUSALS,
  PEER_CHAT_REPLY_SEALED_MAX,
  PEER_CHAT_SEALED_MAX,
  PEER_CHAT_TEXT_MAX_BYTES,
  PEER_CHAT_TTL_MS,
  PEER_CHAT_WAIT_MAX_MS,
  peerChatExpiresAt,
  sealPeerChat,
  sealPeerChatReply,
  type PeerChatReply,
  type PeerChatRequest,
  type PeerChatState,
} from './peerChat.ts';

async function ringOf(epochs: Record<number, string>, cur: number): Promise<PeerKeyring> {
  const keys = new Map<number, EpochKeys>();
  for (const [n, k] of Object.entries(epochs)) keys.set(Number(n), await deriveEpochKeys(Number(n), k));
  return { current: () => keys.get(cur)!, at: (n) => keys.get(n) ?? null };
}

const NOW = 1_700_000_000_000;
const route: PeerRoute = { requestId: 'ask-1', from: 'pc-a', to: 'pc-b' };
const req = (op: PeerChatRequest['op'], over: Partial<PeerChatRequest> = {}): PeerChatRequest => ({ v: 1, askId: 'ask-1', expiresAt: NOW + PEER_CHAT_TTL_MS, sessionId: 'sess-1', op, ...over });
const img = { n: 0, mime: 'image/png' as const, bytes: 1234 };

const ops: PeerChatRequest['op'][] = [
  { t: 'tail', after: null, waitMs: 0 },
  { t: 'tail', after: 'uuid-9', waitMs: PEER_CHAT_WAIT_MAX_MS },
  { t: 'send', text: 'こんにちは', images: [] },
  { t: 'send', text: '', images: [img] },
  { t: 'answer', askId: 'perm-1', keys: ['1'] },
  { t: 'answer', askId: 'q-1', keys: ['1', '3'], text: '自由記述' },
  { t: 'interrupt' },
  { t: 'resume-send', text: '再開して送る', images: [img] },
  { t: 'send', text: 'スマホから', images: [img], blobId: '0199b0d1-2b3c-7def-8000-0123456789ab' },
  { t: 'resume-send', text: 'スマホから再開', images: [img], blobId: 'c-1', waitMs: 10_000 },
  { t: 'cancel', queueId: 'q-7' },
  { t: 'files', query: 'src/' },
  { t: 'commands' },
  { t: 'switch-account', account: '会社' },
  { t: 'stop' },
  { t: 'older', before: 'u9' },
  { t: 'older', before: null, from: 'u2' },
  { t: 'older', before: 'u9', from: 'u2' },
  { t: 'turns' },
  { t: 'turns', before: 'u9' },
];

const state: PeerChatState = {
  sessionId: 'sess-1',
  status: 'waiting',
  items: [
    { uuid: 'u1', at: NOW, kind: 'user', text: 'やって', from: { deviceId: 'pc-a', deviceName: 'A' } },
    { uuid: 'u2', at: NOW + 1, kind: 'tool', text: 'Bash', tool: { name: 'Bash', summary: 'ls', ok: true } },
    {
      uuid: 'u3',
      at: NOW + 2,
      kind: 'permission',
      text: 'Bash を実行しますか',
      ask: { askId: 'perm-1', kind: 'permission', tool: 'Bash', input: 'rm x', options: [{ key: '1', label: 'Yes' }, { key: '3', label: 'No' }], multi: false, allowText: false, answered: { by: { deviceId: 'pc-a', deviceName: 'A' }, label: 'Yes', at: NOW + 3 } },
    },
  ],
  queued: [{ queueId: 'q-1', from: { deviceId: 'pc-a', deviceName: 'A' }, text: '後で', images: 0, at: NOW, state: 'waiting' }],
  cursor: 'u3',
  truncated: false,
};

describe('互換の版と常時接続の種類', () => {
  it('互換の版は 14。会話の問い合わせは t が chat の枠で運ぶので、t が peer の知らせの種類には chat が無い', () => {
    expect(COMPAT_VERSION).toBe(14);
    expect(PEER_BELL_KINDS).not.toContain('chat');
  });
  it('パッケージの入口から取れる', () => {
    expect(shared.sealPeerChat).toBe(sealPeerChat);
    expect(shared.openPeerChat).toBe(openPeerChat);
    expect(shared.PEER_CHAT_REFUSALS).toBe(PEER_CHAT_REFUSALS);
  });
});

describe('会話の頼みの封', () => {
  it('どの op も往復する', async () => {
    const ring = await ringOf({ 1: randomEpochKey() }, 1);
    for (const op of ops) {
      const r = req(op);
      expect(await openPeerChat(ring, route, await sealPeerChat(ring, route, r)), JSON.stringify(op)).toEqual(r);
    }
  });

  it('頼みの askId と宛先の requestId が違えば封じない', async () => {
    const ring = await ringOf({ 1: randomEpochKey() }, 1);
    await expect(sealPeerChat(ring, { ...route, requestId: 'ask-2' }, req(ops[0]!))).rejects.toBeInstanceOf(TypeError);
  });

  it('AAD の from、to、ask_id を入れ替えると開けない', async () => {
    const ring = await ringOf({ 1: randomEpochKey() }, 1);
    const sealed = await sealPeerChat(ring, route, req(ops[0]!));
    const swaps: PeerRoute[] = [
      { ...route, requestId: 'ask-2' },
      { ...route, from: 'pc-c' },
      { ...route, to: 'pc-c' },
      { requestId: route.requestId, from: route.to, to: route.from },
    ];
    for (const r of swaps) await expect(openPeerChat(ring, r, sealed)).rejects.toBeInstanceOf(E2eOpenError);
    expect(aadPeerChat(1, route)).not.toBe(aadPeerChatReply(1, route));
  });

  it('本体を壊すと開けない。知らない世代は PeerUnknownEpochError', async () => {
    const ring = await ringOf({ 1: randomEpochKey() }, 1);
    const sealed = await sealPeerChat(ring, route, req(ops[0]!));
    const [ep, b64] = sealed.split('.') as [string, string];
    const raw = fromBase64Url(b64)!;
    raw[raw.length - 1] = raw[raw.length - 1]! ^ 1;
    await expect(openPeerChat(ring, route, `${ep}.${toBase64Url(raw)}`)).rejects.toBeInstanceOf(E2eOpenError);
    await expect(openPeerChat(ring, route, `9.${b64}`)).rejects.toBeInstanceOf(PeerUnknownEpochError);
  });

  it('頼みの封と答えの封は取り違えて開けない', async () => {
    const ring = await ringOf({ 1: randomEpochKey() }, 1);
    const sealed = await sealPeerChat(ring, route, req(ops[0]!));
    await expect(openPeerChatReply(ring, route, sealed)).rejects.toBeInstanceOf(E2eOpenError);
  });

  it('鍵で正しく封じられていても、op の形が不正なら開けない', async () => {
    const ring = await ringOf({ 1: randomEpochKey() }, 1);
    const keys = ring.current();
    const forge = async (v: unknown) => `1.${toBase64Url(await sealJson(keys.peer, aadPeerChat(1, route), v))}`;
    await expect(openPeerChat(ring, route, await forge({ ...req(ops[0]!), op: { t: 'nope' } }))).rejects.toBeInstanceOf(E2eOpenError);
    await expect(openPeerChat(ring, route, await forge({ ...req(ops[0]!), v: 2 }))).rejects.toBeInstanceOf(E2eOpenError);
    await expect(openPeerChat(ring, route, await forge('x'))).rejects.toBeInstanceOf(E2eOpenError);
    // 頼みの askId が AAD の requestId と違う封も開けない。
    await expect(openPeerChat(ring, route, await forge(req(ops[0]!, { askId: 'ask-9' })))).rejects.toBeInstanceOf(E2eOpenError);
  });
});

describe('頼みの形の検査', () => {
  it('不正な op を断る', () => {
    const bad: unknown[] = [
      null,
      'x',
      [],
      { ...req(ops[0]!), v: 2 },
      { ...req(ops[0]!), askId: '' },
      { ...req(ops[0]!), expiresAt: 'x' },
      { ...req(ops[0]!), sessionId: 1 },
      { ...req(ops[0]!), op: undefined },
      req({ t: 'unknown' } as never),
      req({ t: 'tail', after: 1, waitMs: 0 } as never),
      req({ t: 'tail', after: null, waitMs: -1 }),
      req({ t: 'tail', after: null, waitMs: PEER_CHAT_WAIT_MAX_MS + 1 }),
      req({ t: 'tail', after: null, waitMs: 1.5 }),
      req({ t: 'tail', after: null } as never),
      req({ t: 'send', text: 1, images: [] } as never),
      req({ t: 'send', text: 'a' } as never),
      req({ t: 'send', text: 'a', images: [{ n: 0, mime: 'image/gif', bytes: 1 }] } as never),
      req({ t: 'send', text: 'a', images: [{ n: -1, mime: 'image/png', bytes: 1 }] }),
      req({ t: 'send', text: 'a', images: Array.from({ length: PEER_CHAT_IMAGES_MAX + 1 }, (_, n) => ({ ...img, n })) }),
      req({ t: 'resume-send', text: 'a', images: 'x' } as never),
      req({ t: 'send', text: 'a', images: [img], blobId: '' }),
      req({ t: 'send', text: 'a', images: [img], blobId: 'a/b' }),
      req({ t: 'send', text: 'a', images: [img], blobId: '..' }),
      req({ t: 'send', text: 'a', images: [img], blobId: 'a'.repeat(65) }),
      req({ t: 'resume-send', text: 'a', images: [img], blobId: 3 } as never),
      req({ t: 'answer', askId: '', keys: ['1'] }),
      req({ t: 'answer', askId: 'a', keys: 'x' } as never),
      req({ t: 'answer', askId: 'a', keys: [1] } as never),
      req({ t: 'answer', askId: 'a', keys: ['1'], text: 3 } as never),
      req({ t: 'cancel', queueId: '' }),
      req({ t: 'cancel' } as never),
      req({ t: 'files' } as never),
      req({ t: 'files', query: 3 } as never),
      req({ t: 'older' } as never),
      req({ t: 'older', before: null }),
      req({ t: 'older', before: '' }),
      req({ t: 'older', before: 'a', from: '' }),
      req({ t: 'older', before: 3 } as never),
      req({ t: 'turns', before: '' }),
      req({ t: 'turns', before: 3 } as never),
      req({ t: 'switch-account' } as never),
      req({ t: 'switch-account', account: '' }),
      req({ t: 'switch-account', account: 'x'.repeat(PEER_CHAT_ACCOUNT_MAX_CHARS + 1) }),
    ];
    for (const b of bad) expect(parsePeerChatRequest(b), JSON.stringify(b)).toBeNull();
    for (const op of ops) expect(parsePeerChatRequest(req(op))).not.toBeNull();
  });

  it('知らない欄は読み捨てる', () => {
    const r = parsePeerChatRequest({ ...req({ t: 'interrupt' }), extra: 1, op: { t: 'interrupt', extra: 2 } });
    expect(r).toEqual(req({ t: 'interrupt' }));
  });
});

describe('期限と大きさ', () => {
  it('expiresAt を過ぎた頼みは expired で断る。ちょうどは通す', () => {
    const r = req(ops[0]!);
    expect(checkPeerChatRequest(r, r.expiresAt)).toEqual({ ok: true });
    expect(checkPeerChatRequest(r, r.expiresAt + 1)).toEqual({ ok: false, reason: 'expired' });
  });

  it('期限が遠い未来の頼みは expired で断る。時計のずれの幅までは通す', () => {
    const at = (expiresAt: number) => checkPeerChatRequest(req(ops[0]!, { expiresAt }), NOW);
    expect(at(NOW + PEER_CHAT_TTL_MS + PEER_CHAT_CLOCK_SKEW_MS)).toEqual({ ok: true });
    expect(at(NOW + PEER_CHAT_TTL_MS + PEER_CHAT_CLOCK_SKEW_MS + 1)).toEqual({ ok: false, reason: 'expired' });
    expect(at(NOW + 365 * 86_400_000)).toEqual({ ok: false, reason: 'expired' });
    expect(PEER_CHAT_CLOCK_SKEW_MS).toBe(90_000);
  });

  it('期限は作った時刻の 60 秒後', () => {
    expect(PEER_CHAT_TTL_MS).toBe(60_000);
    expect(peerChatExpiresAt(NOW)).toBe(NOW + 60_000);
  });

  it('本文が上限（UTF-8 のバイト数）を超えれば too-large、上限ちょうどは通す', () => {
    const at = (text: string) => checkPeerChatRequest(req({ t: 'send', text, images: [] }), NOW);
    expect(at('a'.repeat(PEER_CHAT_TEXT_MAX_BYTES))).toEqual({ ok: true });
    expect(at('a'.repeat(PEER_CHAT_TEXT_MAX_BYTES + 1))).toEqual({ ok: false, reason: 'too-large' });
    // 日本語は 1 字 3 バイトなので、字数では上限の 3 分の 1 で超える。
    expect(at('あ'.repeat(Math.floor(PEER_CHAT_TEXT_MAX_BYTES / 3) + 1))).toEqual({ ok: false, reason: 'too-large' });
    expect(checkPeerChatRequest(req({ t: 'resume-send', text: 'a'.repeat(PEER_CHAT_TEXT_MAX_BYTES + 1), images: [] }), NOW)).toEqual({ ok: false, reason: 'too-large' });
    expect(checkPeerChatRequest(req({ t: 'answer', askId: 'a', keys: ['1'], text: 'a'.repeat(PEER_CHAT_TEXT_MAX_BYTES + 1) }), NOW)).toEqual({ ok: false, reason: 'too-large' });
  });

  it('上限は Worker の本文 96 KiB と答えの上限に収まる', () => {
    expect(PEER_CHAT_SEALED_MAX).toBeLessThan(96 * 1024);
    expect(PEER_CHAT_REPLY_SEALED_MAX).toBe(shared.MOBILE_REPLY_MAX_BYTES);
  });

  it('本文が上限を超える頼みは封じない（上限ちょうどは、どんな並びでも封の上限に収まる）', async () => {
    const ring = await ringOf({ 1: randomEpochKey() }, 1);
    await expect(sealPeerChat(ring, route, req({ t: 'send', text: 'a'.repeat(PEER_CHAT_TEXT_MAX_BYTES + 1), images: [] }))).rejects.toBeInstanceOf(TypeError);
    // 制御文字は JSON で 6 倍に膨らみ、乱数なので gzip も効かない最悪の並び。
    const bytes = new Uint8Array(PEER_CHAT_TEXT_MAX_BYTES);
    crypto.getRandomValues(bytes);
    const noisy = Array.from(bytes, (x) => String.fromCharCode(x % 32)).join('');
    const sealed = await sealPeerChat(ring, route, req({ t: 'send', text: noisy, images: [] }));
    expect(sealed.length).toBeLessThanOrEqual(PEER_CHAT_SEALED_MAX);
  });
});

describe('答えの封', () => {
  it('ok と断りが往復する', async () => {
    const ring = await ringOf({ 1: randomEpochKey() }, 1);
    const replies: PeerChatReply[] = [
      { ok: true, state },
      { ok: true, queueId: 'q-1' },
      { ok: true },
      { ok: true, files: [{ path: 'a.ts', changed: true }] },
      { ok: true, older: { items: state.items, more: true } },
      { ok: true, turns: { rows: [{ uuid: 'u1', at: NOW, text: 'やって', tools: 2 }], total: 5, more: true } },
      { ok: true, state: { ...state, turnCount: 3 } },
      ...PEER_CHAT_REFUSALS.map((reason) => ({ ok: false as const, reason })),
    ];
    for (const r of replies) expect(await openPeerChatReply(ring, route, await sealPeerChatReply(ring, route, r)), JSON.stringify(r)).toEqual(r);
  });

  it('older、turns、turnCount の形が違う答えは断り、無い欄（古い接続先）はそのまま読める', () => {
    expect(shared.parsePeerChatReply({ ok: true, older: { items: [], more: 'x' } })).toBeNull();
    expect(shared.parsePeerChatReply({ ok: true, older: { items: [{ uuid: 1 }], more: false } })).toBeNull();
    expect(shared.parsePeerChatReply({ ok: true, turns: { rows: [{ uuid: 'a', at: 1, text: 't' }], total: 1, more: false } })).toBeNull();
    expect(shared.parsePeerChatReply({ ok: true, turns: { rows: [], total: -1, more: false } })).toBeNull();
    expect(shared.parsePeerChatReply({ ok: true, state: { ...state, turnCount: 'x' } })).toBeNull();
    expect(shared.parsePeerChatReply({ ok: true, state })).toEqual({ ok: true, state });
    expect('turnCount' in (shared.parsePeerChatReply({ ok: true, state }) as { state: PeerChatState }).state).toBe(false);
  });

  it('peerChat.read の頼みは older と turns だけを受ける', () => {
    const good = { type: 'peerChat.read', sessionId: 's', viewer: 'v', req: 'r', op: { t: 'turns' } };
    expect(shared.parsePeerChatClientMsg(JSON.stringify(good))).toEqual(good);
    expect(shared.parsePeerChatClientMsg(JSON.stringify({ ...good, op: { t: 'older', before: 'u1', from: 'u0' } }))).toMatchObject({ op: { t: 'older', before: 'u1', from: 'u0' } });
    for (const bad of [{ ...good, op: { t: 'interrupt' } }, { ...good, op: { t: 'older' } }, { ...good, req: undefined }]) expect(shared.parsePeerChatClientMsg(JSON.stringify(bad))).toBeNull();
  });

  it('確認の answerable は false だけが往復し、印の無い古い形はそのまま読め、型違いは断る', async () => {
    const ring = await ringOf({ 1: randomEpochKey() }, 1);
    const withAsk = (over: Record<string, unknown>) => ({ ok: true as const, state: { ...state, items: [{ ...state.items[2]!, ask: { ...state.items[2]!.ask!, ...over } }] } });
    const marked = withAsk({ answerable: false });
    expect(await openPeerChatReply(ring, route, await sealPeerChatReply(ring, route, marked as PeerChatReply))).toEqual(marked);
    // 印の無い確認（古い接続先）は、印の欄を持たないまま読める。
    const plain = shared.parsePeerChatReply(withAsk({}))!;
    expect(plain).toEqual(withAsk({}));
    expect('answerable' in (plain as { state: PeerChatState }).state.items[0]!.ask!).toBe(false);
    expect(shared.parsePeerChatReply(withAsk({ answerable: 'no' }))).toBeNull();
  });

  it('確認の loginUrl は、claude.ai か anthropic.com の https の URL だけが往復し、ほかは欄ごと落とす', () => {
    const withAsk = (over: Record<string, unknown>) => ({ ok: true as const, state: { ...state, items: [{ ...state.items[2]!, ask: { ...state.items[2]!.ask!, ...over } }] } });
    const urlOf = (r: unknown) => (r as { state: PeerChatState }).state.items[0]!.ask!.loginUrl;
    const good = 'https://claude.ai/oauth/authorize?z-EXAMPLE0123456789';
    expect(urlOf(shared.parsePeerChatReply(withAsk({ loginUrl: good })))).toBe(good);
    expect(urlOf(shared.parsePeerChatReply(withAsk({ loginUrl: 'https://console.anthropic.com/oauth/authorize?x=1' })))).toBe('https://console.anthropic.com/oauth/authorize?x=1');
    for (const bad of ['http://claude.ai/oauth/authorize?x', 'https://evil.example/oauth/authorize?x', 'https://claude.ai.evil.example/x', 'https://notclaude.ai/x', 'javascript:alert(1)', 'https://user@claude.ai/x', 5]) {
      const r = shared.parsePeerChatReply(withAsk({ loginUrl: bad }));
      expect(r).not.toBeNull();
      expect('loginUrl' in (r as { state: PeerChatState }).state.items[0]!.ask!).toBe(false);
    }
    expect('loginUrl' in (shared.parsePeerChatReply(withAsk({})) as { state: PeerChatState }).state.items[0]!.ask!).toBe(false);
  });

  it('断りの理由 code-rejected を読める', () => {
    expect(shared.parsePeerChatReply({ ok: false, reason: 'code-rejected' })).toEqual({ ok: false, reason: 'code-rejected' });
  });

  it('確認の replaces（言い換え前の askId）は往復し、型違いは断る', async () => {
    const ring = await ringOf({ 1: randomEpochKey() }, 1);
    const withAsk = (over: Record<string, unknown>) => ({ ok: true as const, state: { ...state, items: [{ ...state.items[2]!, ask: { ...state.items[2]!.ask!, ...over } }] } });
    const marked = withAsk({ replaces: 'old-ask' });
    expect(await openPeerChatReply(ring, route, await sealPeerChatReply(ring, route, marked as PeerChatReply))).toEqual(marked);
    expect('replaces' in (shared.parsePeerChatReply(withAsk({})) as { state: PeerChatState }).state.items[0]!.ask!).toBe(false);
    expect(shared.parsePeerChatReply(withAsk({ replaces: 3 }))).toBeNull();
  });

  it('断りの理由は計画の 11 個と、switch-account の account-unavailable、ログインのコードの code-rejected', () => {
    expect([...PEER_CHAT_REFUSALS]).toEqual(['offline', 'refused-by-setting', 'not-claude', 'session-unknown', 'expired', 'already-answered', 'ask-mismatch', 'resume-failed', 'queue-expired', 'too-large', 'rate', 'host-error', 'account-unavailable', 'code-rejected']);
  });

  it('AAD が違えば開けず、形が不正な答えは封じも開けもしない', async () => {
    const ring = await ringOf({ 1: randomEpochKey() }, 1);
    const sealed = await sealPeerChatReply(ring, route, { ok: true, state });
    await expect(openPeerChatReply(ring, { ...route, requestId: 'ask-2' }, sealed)).rejects.toBeInstanceOf(E2eOpenError);
    await expect(sealPeerChatReply(ring, route, { ok: false, reason: 'nope' } as never)).rejects.toBeInstanceOf(TypeError);
    await expect(sealPeerChatReply(ring, route, { ok: true, state: { ...state, status: 'x' } } as never)).rejects.toBeInstanceOf(TypeError);
    await expect(sealPeerChatReply(ring, route, { ok: true, state: { ...state, items: [{ ...state.items[0]!, kind: 'x' }] } } as never)).rejects.toBeInstanceOf(TypeError);
    const keys = ring.current();
    const forged = `1.${toBase64Url(await sealJson(keys.peer, aadPeerChatReply(1, route), { ok: false, reason: 'nope' }))}`;
    await expect(openPeerChatReply(ring, route, forged)).rejects.toBeInstanceOf(E2eOpenError);
  });

  it('答えの封が上限を超えるなら封じない', async () => {
    const ring = await ringOf({ 1: randomEpochKey() }, 1);
    const noisy = Array.from({ length: 2 }, () => {
      const bytes = new Uint8Array(40_000);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (x) => String.fromCharCode(33 + (x % 90))).join('');
    }).join('');
    await expect(sealPeerChatReply(ring, route, { ok: true, state: { ...state, items: [{ uuid: 'u', at: NOW, kind: 'assistant', text: noisy }] } })).rejects.toBeInstanceOf(TypeError);
  });
});

describe('peerChatAcceptOf', () => {
  it('項目が無いときと true は受ける。false だけが受けない', () => {
    expect(shared.peerChatAcceptOf({})).toBe(true);
    expect(shared.peerChatAcceptOf({ peerChatAcceptFromPeers: true })).toBe(true);
    expect(shared.peerChatAcceptOf({ peerChatAcceptFromPeers: false })).toBe(false);
  });
});

describe('PeerChatState.gone', () => {
  const base = { sessionId: 's', status: 'idle', items: [], queued: [], cursor: null, truncated: false };
  it('渡せずに消えた保留を答えの形検査が残す。形の違う gone は答え全体を断る', () => {
    const ok = shared.parsePeerChatReply({ ok: true, state: { ...base, gone: [{ queueId: 'q1', reason: 'queue-expired', extra: 1 }] } });
    expect(ok).toEqual({ ok: true, state: { ...base, gone: [{ queueId: 'q1', reason: 'queue-expired' }] } });
    expect(shared.parsePeerChatReply({ ok: true, state: { ...base, gone: [{ queueId: 'q1', reason: 'nope' }] } })).toBeNull();
    expect(shared.parsePeerChatReply({ ok: true, state: { ...base, gone: 'x' } })).toBeNull();
    expect(shared.parsePeerChatReply({ ok: true, state: base })).toEqual({ ok: true, state: base });
  });

  it('send と resume-send の waitMs（頼み主の待ち）は省ける。あれば残し、上限を超える値と整数でない値は断る', () => {
    const r = (op: unknown) => shared.parsePeerChatRequest({ v: 1, askId: 'a', expiresAt: 1, sessionId: 's', op });
    expect(r({ t: 'send', text: 'x', images: [] })?.op).toEqual({ t: 'send', text: 'x', images: [] });
    expect(r({ t: 'resume-send', text: 'x', images: [], waitMs: 20_000 })?.op).toEqual({ t: 'resume-send', text: 'x', images: [], waitMs: 20_000 });
    expect(r({ t: 'send', text: 'x', images: [], waitMs: 20_001 })).toBeNull();
    expect(r({ t: 'send', text: 'x', images: [], waitMs: 1.5 })).toBeNull();
  });

  it('hostId（元の PC の起動ごとの印）を残す。文字列でなければ答え全体を断る', () => {
    expect(shared.parsePeerChatReply({ ok: true, state: { ...base, hostId: 'h1' } })).toEqual({ ok: true, state: { ...base, hostId: 'h1' } });
    expect(shared.parsePeerChatReply({ ok: true, state: { ...base, hostId: 7 } })).toBeNull();
  });
});

describe('画像の封（sealPeerChatBlob と openPeerChatBlob）', () => {
  it('同じ世代の鍵、route、番号でだけ開ける', async () => {
    const ring = await ringOf({ 1: randomEpochKey() }, 1);
    const bytes = new Uint8Array([1, 2, 3, 250]);
    const sealed = await shared.sealPeerChatBlob(ring, route, 2, bytes);
    expect([...(await shared.openPeerChatBlob(ring, route, 2, sealed))]).toEqual([1, 2, 3, 250]);
    await expect(shared.openPeerChatBlob(ring, route, 3, sealed)).rejects.toBeTruthy();
    await expect(shared.openPeerChatBlob(ring, { ...route, requestId: 'ask-2' }, 2, sealed)).rejects.toBeTruthy();
    await expect(shared.openPeerChatBlob(ring, { ...route, from: 'pc-c' }, 2, sealed)).rejects.toBeTruthy();
    const other = new Uint8Array(sealed);
    new DataView(other.buffer).setUint32(0, 7, false);
    await expect(shared.openPeerChatBlob(ring, route, 2, other)).rejects.toBeInstanceOf(PeerUnknownEpochError);
    await expect(shared.openPeerChatBlob(ring, route, 2, new Uint8Array([0, 0]))).rejects.toBeInstanceOf(E2eOpenError);
    expect(new DataView(sealed.buffer).getUint32(0, false)).toBe(1);
  });

  it('封は、先頭の世代 4 バイトと iv と tag の 28 バイトを画像の大きさに足したものになる', async () => {
    const ring = await ringOf({ 1: randomEpochKey() }, 1);
    const sealed = await shared.sealPeerChatBlob(ring, route, 0, new Uint8Array(1000));
    expect(sealed.byteLength).toBe(1000 + shared.PEER_CHAT_BLOB_OVERHEAD_BYTES);
  });
});

describe('画面からの WebSocket の本文（parsePeerChatClientMsg）', () => {
  it('watch と unwatch を読む。after は省略、null、文字列のどれでも読む', () => {
    expect(shared.parsePeerChatClientMsg('{"type":"peerChat.watch","sessionId":"s1","viewer":"tab-1"}')).toEqual({ type: 'peerChat.watch', sessionId: 's1', viewer: 'tab-1' });
    expect(shared.parsePeerChatClientMsg('{"type":"peerChat.watch","sessionId":"s1","viewer":"tab-1","after":null}')).toEqual({ type: 'peerChat.watch', sessionId: 's1', viewer: 'tab-1', after: null });
    expect(shared.parsePeerChatClientMsg('{"type":"peerChat.watch","sessionId":"s1","viewer":"tab-1","after":"u9"}')).toEqual({ type: 'peerChat.watch', sessionId: 's1', viewer: 'tab-1', after: 'u9' });
    expect(shared.parsePeerChatClientMsg('{"type":"peerChat.unwatch","sessionId":"s1","viewer":"tab-1"}')).toEqual({ type: 'peerChat.unwatch', sessionId: 's1', viewer: 'tab-1' });
  });

  it('形が違う、知らない種類、壊れた JSON は null', () => {
    for (const raw of ['nope', '{}', '{"type":"x","sessionId":"s","viewer":"v"}', '{"type":"peerChat.watch","sessionId":"","viewer":"v"}', '{"type":"peerChat.watch","sessionId":"s","viewer":"a b"}', '{"type":"peerChat.watch","sessionId":"s","viewer":"v","after":3}', '{"type":"peerChat.unwatch","sessionId":"s"}']) {
      expect(shared.parsePeerChatClientMsg(raw)).toBeNull();
    }
  });
});

describe('peerAskBase と peerAskInsertIndex（確認の並び）', () => {
  const it0 = (uuid: string, answered = false): { uuid: string; ask?: { answered?: unknown } } => ({ uuid, ...(uuid.includes('@ask:') ? { ask: answered ? { answered: {} } : {} } : {}) });

  it('peerAskBase は @ask: より前を返す（! つきの uuid も、確認でない uuid も）', () => {
    expect(shared.peerAskBase('u1@ask:A')).toBe('u1');
    expect(shared.peerAskBase('u1@ask:A!')).toBe('u1');
    expect(shared.peerAskBase('@ask:A')).toBe('');
    expect(shared.peerAskBase('u1')).toBe('u1');
  });

  it('直前の項目の直後に入れる', () => {
    expect(shared.peerAskInsertIndex([it0('u1'), it0('u2'), it0('u3')], { uuid: 'u1@ask:A' })).toBe(1);
    expect(shared.peerAskInsertIndex([it0('u1'), it0('u2')], { uuid: 'u2@ask:A' })).toBe(2);
  });

  it('同じ位置に答え済みの確認があれば、その後ろ。答えの無い確認の前に入れる', () => {
    expect(shared.peerAskInsertIndex([it0('u1'), it0('u1@ask:A', true), it0('u2')], { uuid: 'u1@ask:B' })).toBe(2);
    expect(shared.peerAskInsertIndex([it0('u1'), it0('u1@ask:A'), it0('u2')], { uuid: 'u1@ask:B' })).toBe(1);
  });

  it('直前の項目が並びに無ければ末尾。front なら先頭。直前の項目が無い確認（空）も先頭', () => {
    expect(shared.peerAskInsertIndex([it0('u1'), it0('u2')], { uuid: 'zz@ask:A' })).toBe(2);
    expect(shared.peerAskInsertIndex([it0('u1'), it0('u2')], { uuid: 'zz@ask:A' }, true)).toBe(0);
    expect(shared.peerAskInsertIndex([it0('u1'), it0('u2')], { uuid: '@ask:A' })).toBe(0);
    expect(shared.peerAskInsertIndex([], { uuid: 'zz@ask:A' })).toBe(0);
  });
});

describe('commands の答え（/ の候補）', () => {
  const cmd = { name: 'review', description: '見直す', argumentHint: null, source: 'user', uses: 2 };
  it('候補の並びが往復し、知らない欄は捨てる', () => {
    expect(shared.parsePeerChatReply({ ok: true, commands: [{ ...cmd, extra: 1 }, { ...cmd, name: 'x:y', argumentHint: '[n]', source: 'plugin', uses: 0 }] }))
      .toEqual({ ok: true, commands: [cmd, { ...cmd, name: 'x:y', argumentHint: '[n]', source: 'plugin', uses: 0 }] });
  });
  it('形が違う候補があれば答え全体を断る', () => {
    for (const bad of [{ ...cmd, source: 'nope' }, { ...cmd, name: 3 }, { ...cmd, uses: '1' }, { ...cmd, argumentHint: 1 }, { ...cmd, description: null }]) {
      expect(shared.parsePeerChatReply({ ok: true, commands: [bad] })).toBeNull();
    }
    expect(shared.parsePeerChatReply({ ok: true, commands: 'x' })).toBeNull();
  });
  it('スキルかコマンドかの印（kind）は任意で、正しい値だけを残す（印の無い古い PC の答えも通る）', () => {
    expect(shared.parsePeerChatReply({ ok: true, commands: [{ ...cmd, kind: 'skill' }, { ...cmd, name: 'b', kind: 'command' }, { ...cmd, name: 'c', kind: 'nope' }] })).toEqual({
      ok: true,
      commands: [{ ...cmd, kind: 'skill' }, { ...cmd, name: 'b', kind: 'command' }, { ...cmd, name: 'c' }],
    });
  });
  it('commands の op は欄を持たない', () => {
    expect(shared.parsePeerChatRequest({ v: 1, askId: 'a', expiresAt: 1, sessionId: 's', op: { t: 'commands', q: 1 } })?.op).toEqual({ t: 'commands' });
  });
});

describe('選択肢の説明と思考の項目', () => {
  const withOptions = (options: unknown) => ({ ok: true as const, state: { ...state, items: [{ ...state.items[2]!, ask: { ...state.items[2]!.ask!, options } }] } });

  it('確認の足し欄（secret・header・textKind・min・max）を読み、壊れた欄は欄ごと落とす', () => {
    const ask = (extra: Record<string, unknown>) => (shared.parsePeerChatReply({ ok: true, state: { ...state, items: [{ ...state.items[2]!, ask: { ...state.items[2]!.ask!, options: [{ key: '1', label: 'A' }], ...extra } }] } }) as { state: PeerChatState }).state.items[0]!.ask!;
    const ok = ask({ secret: true, header: '名前', textKind: 'integer', min: 1, max: 9 });
    expect(ok).toMatchObject({ secret: true, header: '名前', textKind: 'integer', min: 1, max: 9 });
    const bad = ask({ secret: 'yes', header: 3, textKind: 'text', min: 1, max: 9 });
    for (const k of ['secret', 'header', 'textKind', 'min', 'max']) expect(k in bad).toBe(false);
    expect('header' in ask({ header: 'あ'.repeat(200) })).toBe(false);
    expect('header' in ask({ header: '' })).toBe(false);
    expect(ask({ textKind: 'number', min: 'x', max: null })).toMatchObject({ textKind: 'number' });
    expect('min' in ask({ textKind: 'number', min: 'x' })).toBe(false);
    expect(ask({}).options).toHaveLength(1);
  });

  it('画面の枠の文字（screen）を読み、文字列でないものと空は落とす', () => {
    const ask = (extra: Record<string, unknown>) => (shared.parsePeerChatReply({ ok: true, state: { ...state, items: [{ ...state.items[2]!, ask: { ...state.items[2]!.ask!, ...extra } }] } }) as { state: PeerChatState }).state.items[0]!.ask!;
    expect(ask({ screen: ' Tool use\n Do you want to proceed?' }).screen).toBe(' Tool use\n Do you want to proceed?');
    expect('screen' in ask({ screen: 3 })).toBe(false);
    expect('screen' in ask({ screen: '' })).toBe(false);
  });

  it('選択肢の description を読み取る。無い選択肢には欄を付けず、型の違うものは捨てる', () => {
    const r = shared.parsePeerChatReply(withOptions([{ key: '1', label: 'A', description: 'about A' }, { key: '2', label: 'B' }, { key: '3', label: 'C', description: 5 }])) as { state: PeerChatState };
    expect(r.state.items[0]!.ask!.options).toEqual([{ key: '1', label: 'A', description: 'about A' }, { key: '2', label: 'B' }, { key: '3', label: 'C' }]);
    expect('description' in r.state.items[0]!.ask!.options[1]!).toBe(false);
  });

  it('thinking の項目を読み取れる', () => {
    const items = [{ uuid: 't1', at: NOW, kind: 'thinking', text: '考え中' }];
    const r = shared.parsePeerChatReply({ ok: true, state: { ...state, items } }) as { state: PeerChatState };
    expect(r.state.items).toEqual(items);
    expect(shared.PEER_CHAT_ITEM_KINDS).toContain('thinking');
  });
});
