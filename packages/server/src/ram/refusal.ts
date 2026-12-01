import type { RamLimitRefusal } from '@agent-hangar/shared';

/**
 * RAM の上限を超えるため、ロードか起動を断ったこと（docs/design.md「RAM」）。
 * 会話の起動（起動前の準備）と翻訳が投げ、呼び手が断りの型（refusal）を応答へ載せる。message は画面に出さない（画面は refusal から文を作る）。
 */
export class RamLimitError extends Error {
  constructor(readonly refusal: RamLimitRefusal) {
    super('RAM limit exceeded');
    this.name = 'RamLimitError';
  }
}
