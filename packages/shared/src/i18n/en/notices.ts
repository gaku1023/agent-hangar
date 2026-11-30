import type { noticesKeys } from '../keys/notices.ts';
import type { AreaDictionary } from '../messageSpec.ts';

export const noticesEn: AreaDictionary<typeof noticesKeys> = {
  'notices.bell.label': 'Notifications',
  'notices.bell.labelUnread': 'Notifications, {n} unread',
  'notices.list.title': 'Notifications',
  'notices.list.markAllRead': 'Mark all as read',
  'notices.row.unread': 'Unread',
  'notices.kind.sync': 'Sync',
  'notices.kind.retention': 'Retention',
  'notices.kind.config': 'Config sync',
  'notices.sync.pausedToo': 'Sync is paused',
  'notices.sync.open': 'Open sync settings',
  'notices.sync.skipped': '{n} {n|transcript|transcripts} could not be received',
  'notices.sync.diskShort': 'Not enough disk space to download {n} {n|conversation|conversations}',
  'notices.sync.diskShortDetail': 'Free up {size} more to download the rest. Downloading resumes automatically as soon as there is room.',
  'notices.retention.soon': '{n} session {n|transcript|transcripts} will be deleted soon',
  'notices.retention.soonDetail': 'Claude Code deletes transcripts after {days} days',
  'notices.retention.open': 'Extend retention…',
  'notices.config.unsent': '{n} {n|item|items} not sent',
  'notices.config.unsentDetail': 'Items with secret-looking strings and absolute-path rules were left out. You can still send them one by one',
  'notices.config.open': 'Show unsent items',
};
