import type { promptKeys } from '../keys/prompt.ts';
import type { AreaDictionary } from '../messageSpec.ts';

export const promptJa: AreaDictionary<typeof promptKeys> = {
  'prompt.attachment.empty': '内容がありません',
  'prompt.builtin.init': 'CLAUDE.md を作成してコードベースを説明させる',
  'prompt.builtin.review': 'プルリクエストをレビューする',
  'prompt.builtin.reviewHint': '[PR 番号]',
  'prompt.builtin.codeReview': '現在の差分の誤りを検出する',
  'prompt.builtin.securityReview': 'ブランチの変更をセキュリティレビューする',
  'prompt.builtin.loop': '指示を一定の間隔で繰り返す',
  'prompt.builtin.loopHint': '[間隔] <指示>',
  'prompt.builtin.schedule': '決まった時刻に実行されるクラウドのエージェントを作成する',
};
