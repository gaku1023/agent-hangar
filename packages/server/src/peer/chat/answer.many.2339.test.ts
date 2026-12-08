import type { PeerChatAsk } from '@agent-hangar/shared';
import { describe, expect, it } from 'vitest';
import type { PaneKey } from '../../tmux/pane.ts';
import { createPeerAnswerer, parseDialog, type AnswerPane } from './answer.ts';
import type { HostSession } from './hostTypes.ts';
import { pendingAskFrom } from './hostView.ts';
import { REAL_2339_BACK1, REAL_2339_BACK2, REAL_2339_SUBMIT, REAL_2339_TAB1, REAL_2339_TAB2 } from './questionDialogs.2339.fixtures.ts';

/**
 * 2.1.339 の問いが複数ある質問（タブの行が「Ask  色   数   Submit」で、☐ が無い）。
 * 以前は頭の行の箱（☐ ✔）だけで問いの数を数えていたので、この形を 1 問の質問と読み、
 * スマホとほかの PC に問いの数も 2 問目も出なかった。
 */
describe('parseDialog: 2.1.339 の問いが複数ある質問', () => {
  it('1 タブ目', () => {
    const d = parseDialog(REAL_2339_TAB1)!;
    expect(d.kind).toBe('question');
    expect(d.step).toEqual({ index: 1, total: 2, submit: false });
    expect(d.question).toBe('試験の問い 1：色はどれ？');
    expect(d.options.map((o) => o.first)).toEqual(['赤', '青', 'あとで決める', 'Type something else']);
    expect(d.unanswered).toBe(2);
  });
  it('2 タブ目（1 問目のタブに ✔）', () => {
    const d = parseDialog(REAL_2339_TAB2)!;
    expect(d.step).toEqual({ index: 2, total: 2, submit: false });
    expect(d.question).toBe('試験の問い 2：数はどれ？');
    expect(d.unanswered).toBe(1);
  });
  it('確認のタブ', () => {
    const d = parseDialog(REAL_2339_SUBMIT)!;
    expect(d.step).toEqual({ index: null, total: 2, submit: true });
    expect(d.options.map((o) => o.first)).toEqual(['Submit answers', 'Cancel']);
    expect(d.unanswered).toBe(0);
  });
  it('hook を介さず案内の行も無い確認のタブも、頭の行（Ask … Submit）で確認と認める', () => {
    // 実機の確認のタブから、hook の文と案内の行（↑/↓ to navigate …）を除いた形。
    const bare = REAL_2339_SUBMIT
      .replace(/ {2}Hook PreToolUse:AskUserQuestion[^\n]*\n {2}settings\.json to update hooks\n\n/, '')
      .replace(/ {2}↑\/↓ to navigate[^\n]*\n/, '');
    expect(bare).not.toMatch(/Hook PreToolUse|to navigate/);
    const d = parseDialog(bare)!;
    expect(d).not.toBeNull();
    expect(d.step).toEqual({ index: null, total: 2, submit: true });
    expect(d.options.map((o) => o.first)).toEqual(['Submit answers', 'Cancel']);
  });
  it('頭の行が無い Submit answers・Cancel の箇条書きは確認と読まない', () => {
    expect(parseDialog('● 次から選んで\n\n  1. Submit answers\n  2. Cancel\n')).toBeNull();
  });
  it('答えた問いへ戻ったタブ：選んだ行の ✔ は label に含めない', () => {
    const d = parseDialog(REAL_2339_BACK1)!;
    expect(d.step).toEqual({ index: null, total: 2, submit: false });
    expect(d.question).toBe('試験の問い 1：色はどれ？');
    expect(d.options.map((o) => o.first)).toEqual(['赤', '青', 'あとで決める', 'Type something else']);
    expect(parseDialog(REAL_2339_BACK2)!.options.map((o) => o.first)).toEqual(['一', '二', '三', 'あとで決める', 'Type something else']);
  });
});

const session = (over: Partial<HostSession> = {}): HostSession => ({ provider: 'claude-code', live: 'waiting', aside: false, waitingFor: 'question', permission: null, activity: { question: '試験の問い 1：色はどれ？' } as HostSession['activity'], cwd: '/p', lock: false, newerElsewhere: false, remoteOnly: false, takenOver: false, ...over });

describe('pendingAskFrom: 2.1.339 の問いが複数ある質問', () => {
  it('1 問目は step 1/2、選択肢の下の行を説明（description）にする', () => {
    const p = pendingAskFrom(session(), REAL_2339_TAB1)!;
    expect(p.step).toEqual({ index: 1, total: 2 });
    expect(p.question).toBe('試験の問い 1：色はどれ？');
    expect(p.options).toEqual([
      { key: '1', label: '赤', description: '暖色' },
      { key: '2', label: '青', description: '寒色' },
      { key: '3', label: 'あとで決める', description: '推奨で仮に進め、あとで変えられる' },
    ]);
    expect(p.allowText).toBe(true);
    expect(p.answerable).toBeUndefined();
  });
  it('2 問目は step 2/2 で、問いの文は画面の今のタブ', () => {
    const p = pendingAskFrom(session(), REAL_2339_TAB2)!;
    expect(p.step).toEqual({ index: 2, total: 2 });
    expect(p.question).toBe('試験の問い 2：数はどれ？');
    expect(p.options[0]).toEqual({ key: '1', label: '一', description: '一つ' });
    expect(p.answerable).toBeUndefined();
  });
  it('確認のタブは submit', () => {
    const p = pendingAskFrom(session(), REAL_2339_SUBMIT)!;
    expect(p.step).toEqual({ index: 2, total: 2, submit: true });
    expect(p.options.map((o) => o.label)).toEqual(['Submit answers', 'Cancel']);
  });
});

/**
 * 2.1.339 の実機の画面で動く、問いが 2 つの質問の偽の Claude Code。
 * 番号のキーでそのタブの行を選んで次のタブへ進み、確認のタブの 1 で送って閉じる。
 */
class Fake2339 implements AnswerPane {
  events: string[] = [];
  tab: 1 | 2 | 3 | 0 = 1;
  /** 1 問目を飛ばした（確認のタブで 1 問目に ✔ が無い）。 */
  skipped = false;

  capture(): string {
    if (this.tab === 0) return '● done\n\n❯ \n';
    if (this.tab === 3) return this.skipped ? REAL_2339_SUBMIT.replace('色 ✔', '色') : REAL_2339_SUBMIT;
    return this.tab === 1 ? REAL_2339_TAB1 : REAL_2339_TAB2;
  }

  sendText(text: string): void {
    this.events.push(`text:${text}`);
    if (this.tab === 3) { if (text === '1') this.tab = 0; return; }
    if (/^[1-3]$/.test(text)) this.tab = this.tab === 1 ? 2 : 3;
  }

  sendKey(key: PaneKey): void { this.events.push(`key:${key}`); }
}

const ask2339 = (askId: string, input: string, labels: string[], index: number): PeerChatAsk => ({
  askId, kind: 'question', tool: 'AskUserQuestion', input,
  options: labels.map((label, i) => ({ key: String(i + 1), label })), multi: false, allowText: true, step: { index, total: 2 },
});

describe('answerAsk: 2.1.339 の問いが複数ある質問に、1 問ずつ答える', () => {
  const rig = () => {
    const pane = new Fake2339();
    return { pane, ...createPeerAnswerer({ pane: () => pane, sleep: async () => {} }) };
  };
  const A1 = ask2339('a1', '試験の問い 1：色はどれ？', ['赤', '青', 'あとで決める'], 1);
  const A2 = ask2339('a2', '試験の問い 2：数はどれ？', ['一', '二', '三', 'あとで決める'], 2);

  it('1 問目は次のタブへ進むだけで、2 問目の後に確認のタブで 1 を打つ', async () => {
    const t = rig();
    expect(await t.answerAsk('r1', A1, ['1'])).toEqual({ ok: true, label: '赤' });
    expect(t.pane.events).toEqual(['text:1']);
    expect(t.pane.tab).toBe(2);
    expect(await t.answerAsk('r1', A2, ['2'])).toEqual({ ok: true, label: '二' });
    expect(t.pane.events).toEqual(['text:1', 'text:2', 'text:1']);
    expect(t.pane.tab).toBe(0);
  });

  it('確認のタブに答えていない問いが残るときは押さない', async () => {
    const t = rig();
    t.pane.tab = 2;
    t.pane.skipped = true;
    expect(await t.answerAsk('r1', A2, ['1'])).toEqual({ ok: true, label: '一' });
    expect(t.pane.events).toEqual(['text:1']);
    expect(t.pane.tab).toBe(3);
  });
});
