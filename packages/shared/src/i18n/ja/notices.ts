import type { noticesKeys } from '../keys/notices.ts';
import type { AreaDictionary } from '../messageSpec.ts';

export const noticesJa: AreaDictionary<typeof noticesKeys> = {
  'notices.bell.label': '通知',
  'notices.bell.labelUnread': '通知、未読 {n} 件',
  'notices.list.title': '通知',
  'notices.list.markAllRead': 'すべて既読にする',
  'notices.row.unread': '未読',
  'notices.kind.sync': '同期',
  'notices.kind.retention': '保持期間',
  'notices.kind.config': '設定の同期',
  'notices.sync.pausedToo': '同期は一時停止中です',
  'notices.sync.open': '同期の設定を開く',
  'notices.sync.skipped': '取得できなかったトランスクリプト {n} 件',
  'notices.sync.diskShort': '空き容量が不足しているため、会話 {n} 件の取得を中断しました',
  'notices.sync.diskShortDetail': 'ディスクの空き容量をさらに {size} 増やすと、残りの会話をすべて取得できます。空き容量が確保でき次第、自動で再開します。',
  'notices.retention.soon': 'セッションのトランスクリプト {n} 件が、まもなく削除されます',
  'notices.retention.soonDetail': 'Claude Code は {days} 日でトランスクリプトを削除します',
  'notices.retention.open': '保持期間を延長…',
  'notices.config.unsent': '送信しなかった項目 {n} 件',
  'notices.config.unsentDetail': 'シークレットと思われる文字列を含む項目と、絶対パスのルールは送信していません。「それでも送信」で選択できます',
  'notices.config.open': '送信しなかった項目を開く',
};
