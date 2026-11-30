import type { MessageSpec } from '../messageSpec.ts';

export const noticesKeys = {
  'notices.bell.label': [],
  'notices.bell.labelUnread': ['n'],
  'notices.list.title': [],
  'notices.list.markAllRead': [],
  'notices.row.unread': [],
  'notices.kind.sync': [],
  'notices.kind.retention': [],
  'notices.kind.config': [],
  'notices.sync.pausedToo': [],
  'notices.sync.open': [],
  'notices.sync.skipped': ['n'],
  'notices.sync.diskShort': ['n'],
  'notices.sync.diskShortDetail': ['size'],
  'notices.retention.soon': ['n'],
  'notices.retention.soonDetail': ['days'],
  'notices.retention.open': [],
  'notices.config.unsent': ['n'],
  'notices.config.unsentDetail': [],
  'notices.config.open': [],
} as const satisfies MessageSpec;
