import type { toastsKeys } from '../keys/toasts.ts';
import type { AreaDictionary } from '../messageSpec.ts';

export const toastsEn: AreaDictionary<typeof toastsKeys> = {
  'toasts.waiting.label': '{name} needs input',
  'toasts.waiting.labelQuestion': '{name} needs input: {question}',
  'toasts.reminderResumed.sent': 'Resumed',
  'toasts.reminderResumed.failed': 'Could not resume',
  'toasts.blocked.title': 'Close the dialog to open this',
  'toasts.waiting.head': 'Needs input',
  'toasts.info.head': 'Notice',
  'toasts.error.head': 'Error',
  'toasts.error.more': 'Show more',
  'toasts.opencodeVersion.head': 'Unverified version',
  'toasts.opencodeVersion.who': 'opencode {version}',
  'toasts.opencodeVersion.title': 'opencode {version} is an unverified version',
  'toasts.opencodeVersion.body': 'Verified: {range}. API changes may cause status and permission checks to display incorrectly.',
  'toasts.opencodeVersion.settings': 'Open Settings',
  'toasts.opencodeVersion.continue': 'Continue anyway',
  'toasts.codexVersion.head': 'Unverified version',
  'toasts.codexVersion.who': 'codex {version}',
  'toasts.codexVersion.title': 'codex {version} is an unverified version',
  'toasts.codexVersion.body': 'Verified: {range}. app-server changes may cause status and permission checks to display incorrectly.',
  'toasts.codexVersion.settings': 'Open Settings',
  'toasts.codexVersion.continue': 'Continue anyway',
};
