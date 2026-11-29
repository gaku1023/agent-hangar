import { type ConfigApplyOrderEntryIn, type ConfigBackupGenerationDto, type ConfigConflictDto, type ConfigExecMark, type ConfigHeldReason, type ConfigInboxItemDto, type ConfigInboxOp, type ConfigItemKind, type ConfigStoreDto, type ConfigSyncDto, type ConfigUnsentItemDto, type ConfigVcsTool, type RetentionPreviewLine, type SettingsDto, type Translate } from '@agent-hangar/shared';
import type { State } from '../mediator/types.ts';
import type { Store } from '../store/store.ts';
import { clientPlatform } from '../keys.ts';
import { byteBase } from './bytes.ts';
import { absoluteTime, relativeTime } from './format.ts';
import { translatorOf } from './i18n.ts';
import { kindKey, needsPick, presentInbox, presentKinds, type InboxProps, type KindsProps } from './configKinds.ts';

/**
 * 設定の同期（作り直した実装）の画面の形。
 * 設計は docs/superpowers/specs/2026-10-09-stage4-screens-design.md の 2.5（a1、b1、c2、d1、e2）。
 * 件数と状態は ConfigSyncDto（bootstrap と config.update）が正で、項目の一覧は節とダイアログを開いたときに取った中身（Store の configDetail）である。
 */

/** 種類の並び。ダイアログの群はこの順に出す。 */
export const KIND_ORDER: readonly ConfigItemKind[] = ['claude-md', 'settings', 'skills', 'commands', 'agents', 'memory', 'keybindings'];
/** 操作の並び。危ないもの、取り返しのつきにくいものを上に置く。 */
export const OP_ORDER: readonly ConfigInboxOp[] = ['conflict', 'delete', 'overwrite', 'create'];
/** そのまま書き込む項目の操作（競合は採る側を選んでから書くので入れない）。 */
const WRITE_OPS: readonly ConfigInboxOp[] = ['delete', 'overwrite', 'create'];
/** 項目が多いとき、最初から折りたたむ種類（実行される指示とメモリ）。 */
const FOLDED_WHEN_BIG: ReadonlySet<ConfigItemKind> = new Set(['skills', 'commands', 'agents', 'memory']);
/** 「多い」の境目。これを超えたら、折りたたむ種類を最初から折りたたむ。 */
export const BIG = 12;
/** 折りたたんだ群の見出しに添える名前の数。 */
const PEEK = 3;

/** 他の PC から到着した設定を適用するときの、ターミナルの呼び方。hangar の呼び方は、シェル連携の取得で到着した入れ方のコマンドからそろえる。 */
const hangarCommand = (store: Store, tail: string): string => {
  const base = store.shellHook?.command ?? 'hangar shell install';
  return /\sshell install$/.test(base) ? base.replace(/\sshell install$/, ` ${tail}`) : `hangar ${tail}`;
};

/** 項目の大きさ。割る単位は bytes.ts の byteBase（OS のファイルの画面にそろえる）。 */
export function sizeLabel(n: number, platform: string = clientPlatform()): string {
  const k = byteBase(platform);
  if (n < k) return `${n} B`;
  if (n < k * k) return `${(n / k).toFixed(1)} KB`;
  return `${(n / k / k).toFixed(1)} MB`;
}

const markLabels = (t: Translate, marks: ConfigExecMark[]): string[] => marks.map((m) => t(`configSyncUi.mark.${m}`));

/** 項目の名前は、ファイルなら末尾の手前の名前が目印になる（skills/foo/SKILL.md の foo）。 */
function shortName(label: string): string {
  const parts = label.split('/');
  return parts.length >= 2 ? parts[1]! : label;
}

/** 折りたたんだ群の見出しに添える、先頭の名前（「a、b、c、ほか 4」）。 */
function peekOf(t: Translate, labels: string[]): string | null {
  if (labels.length === 0) return null;
  const names = labels.slice(0, PEEK).map(shortName).join(t('configSyncUi.peek.sep'));
  return labels.length > PEEK ? t('configSyncUi.peek.more', { names, n: labels.length - PEEK }) : names;
}

/** 群の中の 1 行。 */
export type ConfigRowProps = {
  id: string; label: string;
  /** settings の鍵の値。ほかは null。 */
  value: string | null;
  /** 右端に出す小さな字（大きさ、送り主、理由）。 */
  side: string;
  marks: string[];
  /** 行のラベル（承認が要る、保留）。無ければ null。 */
  tag: { tone: 'warn' | 'off'; text: string } | null;
  /** 行をうすく出す（保留）。 */
  dim: boolean;
  /** 「それでも送る」を出す項目の id。 */
  sendId: string | null;
  /** 項目の対象のまとまり（claude、codex、opencode、agents-skills、hangar）と、そのチップの名前。適用内容の確認だけが持つ。 */
  target?: string; targetLabel?: string;
  /** 行の下に添える 1 文（この PC に無い環境変数）。無ければ null。 */
  note?: string | null;
};
export type ConfigGroupProps = {
  id: string; title: string; count: number;
  /** 折りたたんだときに見出しへ添える先頭の名前。 */
  peek: string | null;
  /** 群が何をするかの 1 文。無ければ null。 */
  note: string | null;
  /** 最初から開いているか。 */
  open: boolean;
  rows: ConfigRowProps[];
};

// ---- (a) 送るものの一覧 ----

/** 送らなかった項目の理由。秘密らしい文字列は、見つけた文字列ではなく形の名前だけを言う。 */
export function unsentReason(t: Translate, u: ConfigUnsentItemDto): string {
  if (u.reason === 'secret:mcp-credential') return t('configTargetsUi.unsent.secretMcp');
  if (u.reason.startsWith('secret:')) return t('configSyncUi.unsent.secret', { form: u.reason.slice('secret:'.length) });
  if (u.reason === 'unknown-key') return t('configSyncUi.unsent.unknownKey');
  if (u.reason === 'absolute-path') return t('configSyncUi.unsent.path');
  return u.reason;
}

export type ConfigSendDialogProps = {
  part: 'send'; loading: boolean;
  /** 送る項目の数。 */
  total: number;
  groups: ConfigGroupProps[];
  /** 送らないもの（運ばない鍵、絶対パスの規則、秘密らしい文字列のあった項目）。 */
  dropped: ConfigGroupProps | null;
  /** 切のままでも一覧は読める。すでに入っているなら「送り直す」ではなく読むだけ。 */
  alreadyOn: boolean;
};

function presentSend(state: State, store: Store, t: Translate): ConfigSendDialogProps {
  const o = store.configDetail.outgoing;
  const items = o?.items ?? [];
  const big = items.length > BIG;
  const groups: ConfigGroupProps[] = KIND_ORDER.flatMap((kind) => {
    const xs = items.filter((i) => i.kind === kind);
    if (xs.length === 0) return [];
    const closed = big && FOLDED_WHEN_BIG.has(kind);
    return [{
      id: kind, title: t(`configSyncUi.kind.${kindKey(kind)}`), count: xs.length, peek: closed ? peekOf(t, xs.map((x) => x.label)) : null, note: null, open: !closed,
      rows: xs.map((x) => ({ id: x.id, label: x.label, value: x.value, side: sizeLabel(x.size), marks: markLabels(t, x.marks), tag: null, dim: false, sendId: null })),
    }];
  });
  // 落とす鍵は理由ごとの語で、送らなかった項目（絶対パスの規則、秘密らしい文字列）は 1 件ずつ。
  const droppedRows: ConfigRowProps[] = [
    ...(o?.droppedKeys ?? []).map((d) => ({ id: `drop:${d.key}`, label: d.key, value: null, side: t(`configSyncUi.drop.${d.reason}`), marks: [], tag: null, dim: true, sendId: null })),
    ...(store.configDetail.unsent?.items ?? []).map((u) => ({ id: u.id, label: u.label, value: null, side: unsentReason(t, u), marks: [], tag: null, dim: true, sendId: null })),
  ];
  return {
    part: 'send', loading: o === null, total: items.length, groups, alreadyOn: store.configSync?.enabled === true,
    dropped: droppedRows.length === 0 ? null : { id: 'dropped', title: t('configSyncUi.send.dropped'), count: droppedRows.length, peek: null, note: t('configSyncUi.send.droppedNote'), open: !big, rows: droppedRows },
  };
}

// ---- (b) 適用内容の確認 ----

function heldNote(t: Translate, h: ConfigHeldReason): string {
  switch (h) {
    case 'no-project': return t('configSyncUi.held.noProject');
    case 'local-blocked': return t('configSyncUi.held.blocked');
    case 'other-os': return t('configTargetsUi.held.otherOs');
    case 'outside-claude': return t('configTargetsUi.held.outsideClaude');
    case 'hangar-wrapper': return t('configTargetsUi.held.hangarWrapper');
    case 'local-marketplace': return t('configTargetsUi.held.localMarketplace');
    case 'command-missing': return t('configTargetsUi.held.commandMissing');
    case 'marketplace-missing': return t('configTargetsUi.held.marketplaceMissing');
  }
}

/**
 * 適用内容の確認でチップにする、対象のまとまり。Claude の設定（settings、hooks、plugins、MCP を含む）は claude にまとめる。
 * 世代の対象名（claude-mcp など）とは別で、利用者が「どのエージェントの設定か」で絞り込むためのもの。
 */
export const REVIEW_TARGETS = ['claude', 'codex', 'opencode', 'agents-skills', 'hangar'] as const;
export type ReviewTarget = (typeof REVIEW_TARGETS)[number];
export function reviewTargetOf(kind: ConfigItemKind): ReviewTarget {
  if (kind.startsWith('codex-')) return 'codex';
  if (kind.startsWith('opencode-')) return 'opencode';
  if (kind === 'agents-skills') return 'agents-skills';
  if (kind === 'hangar-pref') return 'hangar';
  return 'claude';
}
const REVIEW_TARGET_KEYS = { claude: 'claude', codex: 'codex', opencode: 'opencode', 'agents-skills': 'agentsSkills', hangar: 'hangar' } as const satisfies Record<ReviewTarget, string>;
const reviewTargetLabel = (t: Translate, x: ReviewTarget): string => t(`configTargetsUi.target.${REVIEW_TARGET_KEYS[x]}.name`);

/** U1a が足す項目の欄（この PC に無い環境変数）。shared の型に入るまでは任意の欄として読む。 */
const missingEnvOf = (i: ConfigInboxItemDto): string[] => {
  const v = (i as ConfigInboxItemDto & { missingEnv?: unknown }).missingEnv;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
};

function inboxRow(t: Translate, i: ConfigInboxItemDto): ConfigRowProps {
  const target = reviewTargetOf(i.kind);
  const env = missingEnvOf(i);
  return {
    id: i.id, label: i.label, value: null, side: i.fromDevice, marks: markLabels(t, i.marks), dim: i.held !== null,
    tag: i.held ? { tone: 'off', text: heldNote(t, i.held) } : needsPick(i) ? { tone: 'warn', text: t('configSyncUi.review.needsApproval') } : null,
    sendId: null, target, targetLabel: reviewTargetLabel(t, target),
    note: env.length > 0 ? t('configTargetsUi.item.missingEnv', { name: env.join(t('configTargetsUi.git.sep')) }) : null,
  };
}

/** 承認の表で選ぶ項目か。競合は、採る側を競合のカードで選ぶので、承認の表には入れない。 */
export { needsPick };

/** 適用の指示書へ入れられる項目か。競合は採る側を選ぶので別、保留は書けない、承認の要るものは承認の表で選ぶ。 */
export const appliesNow = (i: ConfigInboxItemDto): boolean => i.held === null && i.op !== 'conflict' && !i.needsApproval;

/** チップ 1 枚ぶんの見え方（4B）。「すべて」と、項目のある対象ごとに 1 つ。 */
export type ConfigReviewViewProps = {
  id: 'all' | ReviewTarget;
  groups: ConfigGroupProps[];
  /** 見出しの下の説明文。件数と内訳は、そのまま書き込む項目だけで数える。 */
  lead: string;
  /** 「すべて」で対象が 2 つ以上のとき、対象ごとの書き込み先の行。ほかは空。 */
  dests: string[];
  /** 下端のバックアップ先。控えを取らない対象（Hangar の設定）だけなら null。 */
  backupNote: string | null;
  /** チップで絞ったとき、「適用…」が他の対象も書くことの添え書き。絞っていなければ null。 */
  applyNote: string | null;
};

export type ConfigReviewDialogProps = {
  part: 'review'; loading: boolean;
  /** 「適用…」で書く項目の数。 */
  total: number;
  /** そのまま書き込む項目の操作ごとの数を並べた 1 行（「削除 2、上書き 3、新規 4」）。競合と承認が必要なものは入れない。 */
  summary: string;
  groups: ConfigGroupProps[];
  /** 承認の表で選ぶスキルなどの数と、競合の数。0 でなければ、ダイアログの中から開く入口を出す。 */
  awaiting: number; conflicts: number;
  entries: ConfigApplyOrderEntryIn[];
  working: boolean;
  /** デスクトップアプリがあるか。無ければ、適用の指示書を書いたあと、ターミナルで hangar config apply を実行する。 */
  native: boolean;
  /** 絞り込みのチップ（4B）。項目のある対象だけを、保留を除いた件数つきで並べる。 */
  targets: { id: ReviewTarget; label: string; count: number }[];
  /** チップごとの見え方。先頭が「すべて」。 */
  views: ConfigReviewViewProps[];
};

/**
 * 項目の種類から、書き戻しの入れ物の名前（サーバの targets/stores.ts）。MCP は好みのキーと別の入れ物で、控えも別に取る。
 * Hangar の好みは hangar（控えを取らない）。
 */
export function storeOfKind(kind: ConfigItemKind): string {
  switch (kind) {
    case 'claude-mcp': case 'codex-mcp': case 'opencode-mcp': return kind;
    case 'agents-skills': return 'agents-skills';
    case 'hangar-pref': return 'hangar';
  }
  if (kind.startsWith('codex-')) return 'codex';
  if (kind.startsWith('opencode-')) return 'opencode';
  return 'claude';
}
/** 入れ物の場所を返さない古いサーバのとき。Claude の入れ物だけは、前の版の説明文と同じ場所を言う。 */
const FALLBACK_STORES: ConfigStoreDto[] = [{ name: 'claude', dir: '~/.claude', backup: '~/.agent-hangar/backups/claude-config/' }];

function presentReview(state: State, store: Store, t: Translate): ConfigReviewDialogProps {
  const inbox = store.configDetail.inbox;
  const items = inbox?.items ?? [];
  const o = state.overlay;
  const stores = new Map((inbox?.stores ?? FALLBACK_STORES).map((x) => [x.name, x]));
  const sep = t('configSyncUi.review.summarySep');
  // 競合、承認が必要なもの（4a）、そのまま適用するものの順。保留は確認に出さず、設定の行の下の「適用外の変更」に出す。群の中は操作の危ない順に並べる。
  const byOp = (a: ConfigInboxItemDto, b: ConfigInboxItemDto) => OP_ORDER.indexOf(a.op) - OP_ORDER.indexOf(b.op);
  const opRow = (x: ConfigInboxItemDto): ConfigRowProps => {
    const r = inboxRow(t, x);
    return { ...r, side: `${t(`configSyncUi.op.${x.op}`)}${sep}${r.side}` };
  };
  // チップごとに群を作る。折りたたむかどうかと抜粋は、そのチップの項目だけで決める（B3）。
  const groupsOf = (xs: ConfigInboxItemDto[]): ConfigGroupProps[] => {
    const live = xs.filter((i) => i.held === null);
    const conflicts = live.filter((i) => i.op === 'conflict');
    const approve = live.filter(needsPick).sort(byOp);
    const auto = live.filter((i) => i.op !== 'conflict' && !needsPick(i)).sort(byOp);
    const groups: ConfigGroupProps[] = [];
    if (conflicts.length > 0) groups.push({ id: 'conflict', title: t('configSyncUi.op.conflict'), count: conflicts.length, peek: null, note: t('configSyncUi.opNote.conflict'), open: true, rows: conflicts.map((x) => inboxRow(t, x)) });
    if (approve.length > 0) groups.push({ id: 'approve', title: t('configTargetsUi.review.grpApprove'), count: approve.length, peek: null, note: t('configTargetsUi.review.grpApproveNote'), open: true, rows: approve.map(opRow) });
    if (auto.length > 0) {
      const closed = xs.length > BIG;
      groups.push({ id: 'auto', title: t('configTargetsUi.review.grpAuto'), count: auto.length, peek: closed ? peekOf(t, auto.map((x) => x.label)) : null, note: null, open: !closed, rows: auto.map(opRow) });
    }
    return groups;
  };
  const writes = items.filter(appliesNow);
  const summaryOf = (xs: ConfigInboxItemDto[]): string => WRITE_OPS.map((op) => `${t(`configSyncUi.op.${op}`)} ${xs.filter((i) => i.op === op).length}`).join(sep);
  const uniq = (xs: (string | null | undefined)[]): string[] => [...new Set(xs.filter((x): x is string => typeof x === 'string'))];
  const dirsOf = (xs: ConfigInboxItemDto[]): string[] => uniq(xs.map((i) => stores.get(storeOfKind(i.kind))?.dir));
  const backupsOf = (xs: ConfigInboxItemDto[]): string[] => uniq(xs.map((i) => stores.get(storeOfKind(i.kind))?.backup));
  const byTarget = (x: ReviewTarget) => (i: ConfigInboxItemDto) => reviewTargetOf(i.kind) === x;
  const writeTargets = REVIEW_TARGETS.filter((x) => writes.some(byTarget(x)));
  /** 説明文。対象が 1 つならその書き込み先を言い、2 つ以上なら対象ごとの行を添える。 */
  const leadOf = (xs: ConfigInboxItemDto[], many: boolean): Pick<ConfigReviewViewProps, 'lead' | 'dests' | 'backupNote'> => {
    if (xs.length === 0) return { lead: t('configSyncUi.review.leadNone'), dests: [], backupNote: null };
    const backups = backupsOf(xs);
    const backup = backups.length > 0 ? t('configSyncUi.review.backupLead') : '';
    const summary = summaryOf(xs);
    if (!many) {
      return {
        lead: t('configSyncUi.review.lead', { n: xs.length, dir: dirsOf(xs).join(sep), summary, backup }).trim(),
        dests: [],
        backupNote: backups.length > 0 ? t('configSyncUi.review.backupNote', { dir: backups.join(sep) }) : null,
      };
    }
    return {
      lead: t('configSyncUi.review.leadAll', { n: xs.length, summary, backup }).trim(),
      dests: writeTargets.map((x) => {
        const ys = xs.filter(byTarget(x));
        return t('configSyncUi.review.dest', { target: reviewTargetLabel(t, x), dir: dirsOf(ys).join(sep), n: ys.length });
      }),
      backupNote: backups.length === 0 ? null
        : backups.length === 1 ? t('configSyncUi.review.backupNote', { dir: backups[0]! })
          : t('configSyncUi.review.backupNoteAll', { dir: inbox?.backupsRoot ?? '~/.agent-hangar/backups/' }),
    };
  };
  const live = items.filter((i) => i.held === null);
  const targets = REVIEW_TARGETS.flatMap((x) => {
    const n = live.filter(byTarget(x)).length;
    return n === 0 ? [] : [{ id: x, label: reviewTargetLabel(t, x), count: n }];
  });
  const all: ConfigReviewViewProps = { id: 'all', groups: groupsOf(items), ...leadOf(writes, writeTargets.length > 1), applyNote: null };
  const views: ConfigReviewViewProps[] = [all, ...targets.map(({ id }): ConfigReviewViewProps => {
    const own = writes.filter(byTarget(id));
    return {
      id, groups: groupsOf(items.filter(byTarget(id))), ...leadOf(own, false),
      applyNote: own.length < writes.length ? t('configSyncUi.review.applyAll', { n: writes.length }) : null,
    };
  })];
  const entries = writes.map((i) => ({ id: i.id }));
  return {
    part: 'review', loading: inbox === null, total: entries.length,
    summary: summaryOf(writes),
    groups: all.groups, awaiting: items.filter(needsPick).length, conflicts: live.filter((i) => i.op === 'conflict').length,
    entries, working: o.kind === 'configSync' && o.working, native: store.desktop, targets, views,
  };
}

// ---- (c) 届いたスキル、コマンド、エージェントの承認 ----

export type ConfigApproveRowProps = {
  id: string; label: string; kind: string; opLabel: string; from: string;
  /** 実行の印（フック、コマンド実行、スクリプト）。 */
  marks: string[];
  /** 印があれば、中身を開いて見てから 1 件ずつ選ぶ。 */
  marked: boolean;
  /** 中身の先頭。印のある行は、印の付く行を強調するので、行ごとに hot を持つ。 */
  head: { text: string; hot: boolean }[];
  /** 先頭の一部だけを見せているか。 */
  truncated: boolean;
};
export type ConfigApproveDialogProps = { part: 'approve'; loading: boolean; rows: ConfigApproveRowProps[]; from: string | null; working: boolean; native: boolean };

/** 実行の印が付く行（フロントマターの hooks、本文のコマンド実行）。中身の先頭の見える範囲で、目に付くようにする。 */
export const isHotLine = (line: string): boolean => /^\s*hooks\s*:|!`|^\s*(?:command|PreToolUse|PostToolUse|SessionStart|Stop)\s*:/i.test(line);

const HEAD_CHARS = 400;

function presentApprove(state: State, store: Store, t: Translate): ConfigApproveDialogProps {
  const inbox = store.configDetail.inbox;
  const items = (inbox?.items ?? []).filter(needsPick);
  const o = state.overlay;
  const rows = items.map((i): ConfigApproveRowProps => ({
    id: i.id, label: i.label, kind: t(`configSyncUi.kind.${kindKey(i.kind)}`), opLabel: t(`configSyncUi.op.${i.op}`), from: i.fromDevice, marks: markLabels(t, i.marks), marked: i.marks.length > 0,
    head: i.head === '' ? [] : i.head.split('\n').map((text) => ({ text, hot: isHotLine(text) })),
    truncated: i.head.length >= HEAD_CHARS && i.size > i.head.length,
  }));
  const from = [...new Set(items.map((i) => i.fromDevice))].join(t('configSyncUi.peek.sep'));
  return { part: 'approve', loading: inbox === null, rows, from: from === '' ? null : from, working: o.kind === 'configSync' && o.working, native: store.desktop };
}

// ---- (d) 競合 ----

export type ConfigConflictCardProps = {
  id: string; label: string; kind: string; marks: string[];
  /** 「相手」の側と「自分」の側の、いつ変えたか（「2026-10-09 08:40」、消えていれば「消えています」）。 */
  remoteWhen: string; localWhen: string;
  remoteName: string;
  lines: RetentionPreviewLine[];
};
/** write は片方にしか無く、この PC へ自動で書き足す件数。links はリンクで外した件数。中身の違うものだけが cards に並ぶ。 */
export type ConfigConflictsDialogProps = { part: 'conflicts'; loading: boolean; cards: ConfigConflictCardProps[]; working: boolean; native: boolean; oneSided: { write: number; links: number } };

/** 片側の「いつ」。時刻だけを言い、名前はカードの文が言う。消えていれば「消えています」。 */
function sideWhen(t: Translate, side: ConfigConflictDto['local']): string {
  if (!side) return t('configSyncUi.conflict.gone');
  return side.at === null ? '' : absoluteTime(t, side.at);
}

function presentConflicts(state: State, store: Store, t: Translate): ConfigConflictsDialogProps {
  const list = store.configDetail.conflicts;
  const o = state.overlay;
  const cards = (list ?? []).map((c): ConfigConflictCardProps => ({
    id: c.id, label: c.label, kind: t(`configSyncUi.kind.${kindKey(c.kind)}`), marks: markLabels(t, c.marks),
    remoteWhen: sideWhen(t, c.remote), localWhen: sideWhen(t, c.local), remoteName: c.remote?.deviceName ?? t('configSyncUi.conflict.other'),
    lines: c.diff,
  }));
  const links = Object.values(store.configSync?.linkSkipped ?? {}).reduce((n, xs) => n + (xs?.length ?? 0), 0);
  return { part: 'conflicts', loading: list === null, cards, working: o.kind === 'configSync' && o.working, native: store.desktop, oneSided: { write: store.configSync?.incoming ?? 0, links } };
}

export type ConfigDialogProps = ConfigSendDialogProps | ConfigReviewDialogProps | ConfigApproveDialogProps | ConfigConflictsDialogProps;

/** 開いているダイアログの形。設定の同期のダイアログを開いていなければ null。 */
export function presentConfigDialog(state: State, store: Store): ConfigDialogProps | null {
  const o = state.overlay;
  if (o.kind !== 'configSync') return null;
  const t = translatorOf(store);
  switch (o.part) {
    case 'send': return presentSend(state, store, t);
    case 'review': return presentReview(state, store, t);
    case 'approve': return presentApprove(state, store, t);
    case 'conflicts': return presentConflicts(state, store, t);
  }
}

// ---- 設定の節の「設定を同期」 ----

export type ConfigBackupRowProps = { name: string; /** 世代の対象（claude、codex、opencode、agents-skills）。Claude の世代は claude。 */ target: string; /** 対象の名前（同じ時刻の世代が対象ごとにあるので、行に出す）。 */ targetLabel: string; when: string; files: string; /** デスクトップアプリが無いときに、ターミナルで戻すコマンド。 */ command: string };
export type ConfigHeldRowProps = { id: string; label: string; /** memory をプロジェクトごとにまとめた行の件数。ほかは null。 */ count: number | null; reason: string };
export type ConfigSyncSectionProps = {
  /** クラウドに参加していない（または、新しい実装を知らない古いサーバ）。スイッチを押せない。 */
  needsCloud: boolean;
  enabled: boolean;
  /** Worker がまだ束の行を知る版に達していない。スイッチは入っているが、送っていない。 */
  workerPending: boolean;
  lastSent: string | null;
  native: boolean;
  /** 適用の待ち（指示書がある）。デスクトップアプリが無いときに打つコマンドと、いつ書かれたか。 */
  order: { count: number; when: string; command: string } | null;
  incoming: { count: number; from: string | null };
  /** 適用外の変更（保留）。count は行の下のリンクの件数、rows は開いたときの一覧（memory はプロジェクトごとに 1 行）。 */
  held: { count: number; rows: ConfigHeldRowProps[] };
  /**
   * 送らなかった項目（3A）。count は送れるかどうかを選べるものの件数で、未対応のキーは数えない（unknown に別に持つ）。
   * groups は理由ごとの群（シークレット、この PC だけ、未対応のキー）。
   */
  unsent: { count: number; unknown: number; rows: ConfigRowProps[]; groups: ConfigGroupProps[] };
  /** 種類ごとの行（C 性質ごとの束）。 */
  kinds: KindsProps;
  /** 右の「届いたもの」（確認、競合、履歴）。 */
  inbox: InboxProps;
  /** ベルの一覧の行から来た（at=unsent）。送らなかった項目の行を開き、見える所へ移る。 */
  focusUnsent: boolean;
  backups: { count: number; rows: ConfigBackupRowProps[] };
};

/** 世代の対象名から、画面の名前へ。知らない名前はそのまま出す。 */
const BACKUP_TARGET_KEYS: Record<string, string> = {
  claude: 'claude', codex: 'codex', opencode: 'opencode', 'agents-skills': 'agentsSkills',
  'claude-mcp': 'claudeMcp', 'codex-mcp': 'codexMcp', 'opencode-mcp': 'opencodeMcp',
};
function backupTargetLabel(t: Translate, target: string): string {
  const k = BACKUP_TARGET_KEYS[target];
  return k ? (t as (key: string) => string)(`configTargetsUi.target.${k}.name`) : target;
}

function backupRow(t: Translate, store: Store, g: ConfigBackupGenerationDto): ConfigBackupRowProps {
  const target = g.target ?? 'claude';
  return { name: g.name, target, targetLabel: backupTargetLabel(t, target), when: g.at === null ? g.name : absoluteTime(t, g.at), files: t('configSyncUi.word.count', { n: g.files }), command: hangarCommand(store, `config restore ${target === 'claude' ? '' : `--target ${target} `}${g.name}`) };
}

/** U1a が足す、未対応のキーの件数。shared の型に入るまでは任意の欄として読む。サーバの unsent はこれを含まない。 */
export const unknownKeyCountOf = (c: ConfigSyncDto | null): number => {
  const v = (c as (ConfigSyncDto & { unknownKeyCount?: unknown }) | null)?.unknownKeyCount;
  return typeof v === 'number' && v > 0 ? v : 0;
};
/** 送れるかどうかを選べる、送らなかった項目の件数（ベルと行の件数）。サーバの unsent は未対応のキーを除いた数なので、そのまま使う。 */
export const sendableUnsentOf = (c: ConfigSyncDto | null): number => c?.unsent ?? 0;

const UNSENT_GROUPS = [
  { id: 'secret', kinds: ['secret'], title: 'configTargetsUi.unsent.g.secret', note: 'configTargetsUi.unsent.g.secretNote' },
  { id: 'pc', kinds: ['permission-rule'], title: 'configTargetsUi.unsent.g.pc', note: 'configTargetsUi.unsent.g.pcNote' },
  { id: 'unknown', kinds: ['unknown-key'], title: 'configTargetsUi.unsent.g.unknown', note: 'configTargetsUi.unsent.g.unknownNote' },
] as const;

/** 保留の一覧。memory は `<プロジェクト>/<ファイル>` の先頭でまとめて 1 行、ほかは項目の名前で 1 行。 */
function heldRows(t: Translate, inbox: ConfigInboxItemDto[]): ConfigHeldRowProps[] {
  const rows: ConfigHeldRowProps[] = [];
  const byProject = new Map<string, ConfigHeldRowProps>();
  for (const i of inbox) {
    if (i.held === null) continue;
    if (i.kind !== 'memory') { rows.push({ id: i.id, label: i.label, count: null, reason: heldNote(t, i.held) }); continue; }
    const project = i.label.split('/')[0] ?? i.label;
    const hit = byProject.get(project);
    if (hit) { hit.count = (hit.count ?? 0) + 1; continue; }
    const row = { id: `memory:${project}`, label: project, count: 1, reason: heldNote(t, i.held) };
    byProject.set(project, row);
    rows.push(row);
  }
  return rows;
}

export function presentConfigSection(store: Store, now: number, focusUnsent = false): ConfigSyncSectionProps {
  const t = translatorOf(store);
  const c = store.configSync;
  const d = store.configDetail;
  const inbox = d.inbox?.items ?? [];
  const from = [...new Set(inbox.filter((i) => i.held === null && i.op !== 'conflict').map((i) => i.fromDevice))];
  const rowOfUnsent = (u: ConfigUnsentItemDto): ConfigRowProps => ({
    id: u.id, label: u.label, value: null, side: unsentReason(t, u), marks: [],
    tag: u.allowed ? { tone: 'off', text: t('configSyncUi.unsent.allowed') } : null, dim: !u.allowed, sendId: u.allowed || u.kind === 'unknown-key' ? null : u.id,
  });
  return {
    needsCloud: c === null,
    enabled: c?.enabled ?? false,
    workerPending: c?.workerPending ?? false,
    lastSent: c?.lastSentAt != null ? relativeTime(t, c.lastSentAt, now) : null,
    native: store.desktop,
    order: c?.applyOrder ? { count: c.applyOrder.count, when: relativeTime(t, c.applyOrder.createdAt, now), command: hangarCommand(store, 'config apply') } : null,
    incoming: { count: c?.incoming ?? 0, from: from.length === 0 ? null : from.join(t('configSyncUi.peek.sep')) },
    held: { count: c?.held ?? 0, rows: heldRows(t, inbox) },
    unsent: (() => {
      const rows = sendableUnsentOf(c) + unknownKeyCountOf(c) === 0 ? [] : (d.unsent?.items ?? []).map((u) => ({ u, row: rowOfUnsent(u) }));
      const groups = UNSENT_GROUPS.flatMap((g): ConfigGroupProps[] => {
        const xs = rows.filter((r) => (g.kinds as readonly string[]).includes(r.u.kind));
        return xs.length === 0 ? [] : [{ id: g.id, title: t(g.title), count: xs.length, peek: null, note: t(g.note), open: true, rows: xs.map((r) => r.row) }];
      });
      return { count: sendableUnsentOf(c), unknown: unknownKeyCountOf(c), rows: rows.map((r) => r.row), groups };
    })(),
    kinds: presentKinds(store, t),
    inbox: presentInbox(store, now, t),
    focusUnsent,
    backups: { count: c?.backups ?? 0, rows: (c?.backups ?? 0) === 0 ? [] : (d.backups?.generations ?? []).map((g) => backupRow(t, store, g)) },
  };
}
