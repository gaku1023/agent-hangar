import { describe, expect, it } from 'vitest';
import { en } from './en.ts';
import { ja } from './ja.ts';

/**
 * 統括の役の文（日本語と英語の両方）。
 * 会話の質問や終わりは統括へ送らないので、出来事を待つ決まりや、notify_user で知らせ直す決まりを持たない。
 * 会話は ID でなく題名で書き、開けるようにするときは Markdown のリンクにする（読み上げで ID を読まないため）。
 */
const role = { ja: ja['launch.injection.orchestrator']!, en: en['launch.injection.orchestrator']! };

describe('統括の役の文', () => {
  it('会話の出来事（turn.done、session.ended）を伝える決まりと、notify_user で返す決まりが無い', () => {
    for (const r of Object.values(role)) {
      expect(r).not.toContain('turn.done');
      expect(r).not.toContain('session.ended');
      expect(r).not.toContain('notify_user');
    }
  });
  it('使うときだけ起動し、他の会話の質問や終わりは送られないと伝える', () => {
    expect(role.ja).toContain('他の会話の質問や終わりは、あなたには送られません');
    expect(role.en).toContain('Questions and finished turns from other conversations are not sent to you');
  });
  it('会話は題名で書き、ID は書かず、開けるようにするときは Markdown のリンクにする', () => {
    expect(role.ja).toContain('会話の ID は書かないでください');
    expect(role.ja).toContain('`[題名](会話の URL)`');
    expect(role.en).toContain('do not write conversation IDs');
    expect(role.en).toContain('`[title](conversation URL)`');
  });
});
