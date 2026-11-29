import type { PeerChatAsk } from '@agent-hangar/shared';
import { describe, expect, it } from 'vitest';
import type { PaneKey } from '../../tmux/pane.ts';
import { createPeerAnswerer, type AnswerPane } from './answer.ts';
import { peerAskId } from './tail.ts';
import { pendingAskFrom } from './hostView.ts';
import type { HostSession } from './hostTypes.ts';

// ログイン切れの /login のコード入力の画面（Claude Code 2.1.332。URL は架空の値）への答え。

const URL_A = 'https://claude.ai/oauth/authorize?z-EXAMPLEexampleEXAMPLEexample0123456789abcdefgh';
const URL_B = 'https://claude.ai/oauth/authorize?z-OTHERotherOTHERother0123456789abcdefghijklmnop';

const codeScreen = (url: string, typed = ''): string => [
  " Browser didn't open? Use the URL below to sign in (c to copy)",
  url,
  ' Paste code here if prompted',
  ' ╭────────────────────────╮',
  ` │ ${typed.padEnd(22)} │`,
  ' ╰────────────────────────╯',
  ' Esc to go back',
].join('\n');

const REJECTED = [
  " ✘ OAuth error: That code wasn't accepted. It may be incomplete, expired, already used, or from an",
  '   earlier sign-in attempt. Sign in again to get a new code.',
  ' Press Enter to retry (Esc to continue without logging in)',
].join('\n');
const METHODS = [
  ' Claude Code can be used with your Claude subscription or billed based on API usage through your',
  ' Console account.',
  ' Select login method:',
  ' ❯ 1. Claude account with subscription · Individual, Team, or Enterprise',
  '   2. Anthropic Console account · API usage billing',
  '   3. 3rd-party platform · Bedrock, Microsoft Foundry, Google Vertex AI',
  '',
  ' Enter to confirm · Esc to cancel',
].join('\n');

/** 偽の画面。正しいコードなら Enter で画面が閉じ（会話に戻る）、違えば誤りの画面になり、Enter で方法の選択に戻る。 */
class FakeLogin implements AnswerPane {
  events: string[] = [];
  phase: 'code' | 'done' | 'rejected' | 'methods' = 'code';
  typed = '';
  /** Enter のあとに、この回数だけ前の画面のままで待たせる。 */
  lag = 0;
  constructor(readonly url = URL_A, readonly good = 'GOODCODE#state') {}
  capture(): string {
    if (this.phase === 'done') return '╭──╮\n│ ✻ Welcome to Claude Code │\n❯ ';
    if (this.phase === 'rejected') return REJECTED;
    if (this.phase === 'methods') return METHODS;
    return codeScreen(this.url, '*'.repeat(this.typed.length));
  }
  sendKey(key: PaneKey): void {
    this.events.push(key);
    if (key !== 'enter') return;
    if (this.phase === 'rejected') this.phase = 'methods';
    else if (this.phase === 'code') this.phase = this.typed === this.good ? 'done' : 'rejected';
  }
  sendText(text: string): void { this.events.push(`text:${text}`); this.typed += text; }
}

const session = { provider: 'claude-code', live: 'waiting', aside: false, waitingFor: 'question', permission: null, activity: null, cwd: '/w/ops', lock: false, newerElsewhere: false, remoteOnly: false, takenOver: false } satisfies HostSession;
const askOf = (pane: AnswerPane): PeerChatAsk => {
  const p = pendingAskFrom(session, pane.capture())!;
  return { askId: peerAskId(p, ''), kind: p.kind, tool: p.tool, question: undefined, options: p.options, multi: p.multi, allowText: p.allowText, loginUrl: p.loginUrl } as PeerChatAsk;
};
const answerer = (pane: AnswerPane) => createPeerAnswerer({ pane: () => pane, sleep: async () => {}, now: () => 0 });

describe('ログインのコードの確認', () => {
  it('画面から質問を組む。選択肢は空で自由入力だけ、loginUrl に URL が付く', () => {
    const p = pendingAskFrom(session, codeScreen(URL_A))!;
    expect(p).toMatchObject({ kind: 'question', options: [], multi: false, allowText: true, loginUrl: URL_A });
    expect(p.answerable).toBeUndefined();
  });
  it('URL が変われば別の確認（askId）になる', () => {
    const a = pendingAskFrom(session, codeScreen(URL_A))!;
    const b = pendingAskFrom(session, codeScreen(URL_B))!;
    expect(peerAskId(a, '')).not.toBe(peerAskId(b, ''));
    expect(peerAskId(a, '')).toBe(peerAskId(pendingAskFrom(session, codeScreen(URL_A, '***'))!, ''));
  });
  it('方法の選択の画面は、今までどおりの質問のまま（loginUrl は付かない）', () => {
    const p = pendingAskFrom(session, METHODS)!;
    expect(p.kind).toBe('question');
    expect(p.loginUrl).toBeUndefined();
    expect(p.options.length).toBe(3);
  });
});

describe('ログインのコードに答える', () => {
  it('コードを打って Enter。画面が閉じれば成功で、答えの label にコードを残さない', async () => {
    const pane = new FakeLogin();
    const r = await answerer(pane).answerAsk('r', askOf(pane), [], 'GOODCODE#state');
    expect(r).toEqual({ ok: true, label: '' });
    expect(pane.events).toEqual(['text:GOODCODE#state', 'enter']);
    expect(pane.phase).toBe('done');
  });
  it('制御文字を除いて打つ（改行で途中確定しない）', async () => {
    const pane = new FakeLogin(URL_A, 'GOOD CODE#state');
    const r = await answerer(pane).answerAsk('r', askOf(pane), [], 'GOOD\nCODE\u001b#state');
    expect(r.ok).toBe(true);
    expect(pane.events[0]).toBe('text:GOOD CODE#state');
  });
  it('違うコードは code-rejected。Enter をもう 1 回送って方法の選択へ戻し、sent: true', async () => {
    const pane = new FakeLogin();
    const r = await answerer(pane).answerAsk('r', askOf(pane), [], 'WRONG#x');
    expect(r).toEqual({ ok: false, reason: 'code-rejected', sent: true });
    expect(pane.events).toEqual(['text:WRONG#x', 'enter', 'enter']);
    expect(pane.phase).toBe('methods');
  });
  it('画面の URL が確認と違えば、何も打たずに ask-mismatch', async () => {
    const pane = new FakeLogin(URL_A);
    const ask = askOf(pane);
    pane.phase = 'code';
    const other = new FakeLogin(URL_B);
    const r = await answerer(other).answerAsk('r', ask, [], 'GOODCODE#state');
    expect(r).toEqual({ ok: false, reason: 'ask-mismatch' });
    expect(other.events).toEqual([]);
  });
  it('画面がもうログインの画面でなければ、何も打たずに ask-mismatch', async () => {
    const pane = new FakeLogin();
    const ask = askOf(pane);
    pane.phase = 'methods';
    const r = await answerer(pane).answerAsk('r', ask, [], 'GOODCODE#state');
    expect(r).toEqual({ ok: false, reason: 'ask-mismatch' });
    expect(pane.events).toEqual([]);
  });
  it('コードが空なら、何も打たずに ask-mismatch', async () => {
    const pane = new FakeLogin();
    expect(await answerer(pane).answerAsk('r', askOf(pane), [], '')).toEqual({ ok: false, reason: 'ask-mismatch' });
    expect(await answerer(pane).answerAsk('r', askOf(pane), [], '  ')).toEqual({ ok: false, reason: 'ask-mismatch' });
    expect(pane.events).toEqual([]);
  });
  it('同じ確認に 2 度は打たない', async () => {
    const pane = new FakeLogin();
    const a = answerer(pane);
    const ask = askOf(pane);
    await a.answerAsk('r', ask, [], 'WRONG');
    expect(await a.answerAsk('r', ask, [], 'WRONG2')).toEqual({ ok: false, reason: 'already-answered' });
  });
});
