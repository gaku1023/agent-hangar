import { compatState, type InvestigateContext, type UiAction, type Language, type SyncDiskShortDto, type SyncStatusBody, type Translate } from '@agent-hangar/shared';
import { sendableUnsentOf } from './configSync.ts';
import type { State } from '../mediator/types.ts';
import type { Store } from '../store/store.ts';
import type { IconName } from '../views/primitives/Icon.tsx';
import { readinessCompat } from './compat.ts';
import { storeLanguage, translatorOf } from './i18n.ts';
import { bytesLabel } from './bytes.ts';
import { countExpiring } from './retention.ts';
import { limitedWord } from './syncLabel.ts';

/**
 * ヘッダーの「注意」（もとのベル）の一覧の種類。並びは、同期、互換、保持期間、設定の同期で送らなかった項目である。
 * 注意に入れるのは、画面のほかの場所に出ていない事実だけである（2026-10-13 の決定、知らせの 9a）。
 * リマインダーはホームのバナー（要対応）に、通知の誘いは始める前の確認の任意の行（presenters/readiness.ts）にあるので、ここには入れない。
 * 保持期間は、消えかけのトランスクリプトがあるときだけ入れる。日数そのものは設定の「セッション」の目次の状態に出す。
 * 足すときは、種類をここに足し、BUILDERS に事実から行を組む関数を 1 つ足すだけで済む。
 */
export type NoticeKind = 'sync' | 'compat' | 'retention' | 'config';
/** 行の色の意味。err は赤（失敗）、warn は黄（気づいてほしい）、info は青（案内）。 */
export type NoticeTone = 'err' | 'warn' | 'info';

/**
 * 一覧の 1 行。
 * key は既読の印で、`種類|対象|事実の版` の形である。事実の版が変われば鍵が変わり、また未読になる。
 * when は時の欄（無ければ null）、detail は題の下の 1 行（無ければ null）。
 * action は行の操作 1 つで、押すと行を既読にして send を送る（views/Bell.tsx）。
 * investigate は、行の操作の後に「エージェントで調査…」を出すときの事情（同期の失敗と、その場で直す口の無い注意：空き不足と互換のずれ）。
 */
export type NoticeRow = {
  key: string; kind: NoticeKind; tone: NoticeTone; icon: IconName; kindLabel: string;
  title: string; detail: string | null; when: string | null; unread: boolean;
  action: { label: string; send: UiAction };
  investigate?: InvestigateContext;
};
/**
 * 注意の props。rows は事実から組んだ行（既読も含む。閉じても残る）、keys はその鍵の全部で、「すべて既読にする」が送る。
 * label は注意の名前で、未読があれば数を添える。rows が空なら、注意そのものを描かない（views/Bell.tsx）。
 */
export type NoticesProps = { rows: NoticeRow[]; unread: number; keys: string[]; label: string };

/** 組む前の行。既読かどうかは、全部の行がそろってから 1 か所で決める。 */
/** covers は、既読の鍵 1 つが、この行を既読にしているかを決める関数。無ければ、鍵が同じときだけ既読である（件数のように、減っても既読のままにしたい行が足す）。 */
type Draft = Omit<NoticeRow, 'unread'> & { covers?: (readKey: string) => boolean };
type Ctx = { state: State; store: Store; now: number; tz: string | undefined; t: Translate; language: Language };

const MIN = 60_000;
const HOUR = 60 * MIN;

/** 「N 分前」の言い方。ヘッダーの relativeTime と同じ境（1 時間、1 日、2 日）で区切る。 */
function agoWord(t: Translate, ts: number, now: number): string {
  const min = Math.floor((now - ts) / MIN);
  if (min < 1) return t('notices.ago.now');
  if (min < 60) return t('notices.ago.min', { n: min });
  const hours = Math.floor(min / 60);
  if (hours < 24) return t('notices.ago.hour', { n: hours });
  const days = Math.floor(hours / 24);
  return days < 2 ? t('notices.ago.yesterday') : t('notices.ago.day', { n: days });
}

/**
 * 同期の失敗と一時停止。ヘッダーの同期の一行と同じ事実（Store の sync）から読む。
 * 同期を使っていない端末（off）と、動いている間は行を作らない。
 * エラーは赤、利用者が止めたものと無料枠で退いているものは黄にする。
 */
function syncFacts({ store, t, language, tz }: Ctx): Draft[] {
  const s = store.sync;
  if (!s) return [];
  const base = { kind: 'sync', icon: 'sync', kindLabel: t('notices.kind.sync'), when: null, action: { label: t('notices.sync.open'), send: { type: 'nav.go', to: { name: 'settings', at: 'sync' } } } } as const;
  return [...syncState(s, base, t, language, tz), ...syncSkipped(s, base, t), ...syncDiskShort(s, base, t)];
}

type SyncBase = { kind: 'sync'; icon: 'sync'; kindLabel: string; when: null; action: NoticeRow['action'] };

function syncState(s: SyncStatusBody, base: SyncBase, t: Translate, language: Language, tz: string | undefined): Draft[] {
  if (s.state === 'error') {
    // 版で止まると state は error のまま paused の印だけが立つ。止まっていることも言う。
    const message = s.error ?? '';
    const detail = s.error ?? t('header.sync.failed');
    return [{ ...base, key: `sync|error|${message}${s.paused ? '|paused' : ''}`, tone: 'err', title: t('header.sync.error'), detail: s.paused ? `${detail}。${t('notices.sync.pausedToo')}` : detail, investigate: s.workerBlocked ? { op: 'workerOutdated', message: detail, worker: { feature: 'sync', ...(s.workerBlocked.need !== null ? { need: s.workerBlocked.need } : {}) } } : { op: 'sync', message: detail } }];
  }
  if (s.state !== 'paused') return [];
  if (s.limitedUntil !== null) return [{ ...base, key: `sync|paused|quota|${s.limitedUntil}`, tone: 'warn', title: limitedWord(t, language, s.limitedUntil, tz), detail: null }];
  return [{ ...base, key: 'sync|paused|user', tone: 'warn', title: t('header.sync.paused'), detail: null }];
}

/**
 * 本文をダウンロードできず、諦めた項目（同期の状態の skipped）。
 * 以前はサーバが、ダウンロードできなかった 1 回目と諦めたときに error の toast を流していた。今は事実だけを出し、文は画面が組む（PR 29）。
 * 同期の状態の行とは別の行にする。止まってはいなくても、ダウンロードできない本文が残るからである。
 * 理由は先頭の項目のものを添える。数が変われば鍵が変わり、また未読になる。
 */
function syncSkipped(s: SyncStatusBody, base: SyncBase, t: Translate): Draft[] {
  if (s.state === 'off' || s.skipped.length === 0) return [];
  const title = t('notices.sync.skipped', { n: s.skipped.length });
  // 調べる会話には、諦めた項目ごとの理由を全部渡す（行の説明は最初の 1 件だけ）。
  const message = [title, ...s.skipped.map((k) => `${k.key}: ${k.message}`)].join('\n');
  return [{ ...base, key: `sync|skipped|${s.skipped.length}`, tone: 'err', title, detail: s.skipped[0]!.message, investigate: { op: 'sync', message } }];
}

/**
 * 空きが足りずに、本文の取得を止めている（同期の状態の diskShort、sync/puller.ts）。
 * 空ければ続きを取得して消えるので、失敗の赤ではなく黄にする。止めた瞬間は通知カードでも知らせる（mediator/diskShort.ts、題は同じ文）。
 * 会話の数が変われば鍵が変わり、また未読になる。大きさは空けている途中で動くので鍵に入れない。
 * 説明の数は「あと空ける量」の 1 つだけにする（取得していない分 + 残す空き − 止めたときの空き、切り上げ）。
 * 取得していない分と残す空きを並べて書くと、2 つの数の関係が読む人に分からなかった（rc.1 の確かめ）。
 */
function syncDiskShort(s: SyncStatusBody, base: SyncBase, t: Translate): Draft[] {
  if (s.state === 'off' || !s.diskShort) return [];
  const d = s.diskShort;
  const title = diskShortTitle(t, d);
  const detail = t('notices.sync.diskShortDetail', { size: bytesLabel(diskShortfall(d), undefined, 'up') });
  // 空ける口はこの PC の外にあるので、何を消せるかをエージェントに調べさせる口を添える。
  return [{ ...base, key: `sync|diskShort|${d.sessions}`, tone: 'warn', title, detail, investigate: { op: 'disk', message: `${title}\n${detail}` } }];
}

/** あと空ければ残りを全部取得できる量。止めたときは必ず正になるが、念のため 0 で止める。 */
export const diskShortfall = (d: SyncDiskShortDto): number => Math.max(0, d.needBytes + d.reserveBytes - d.freeBytes);

/** 空きが足りずに止めたときの題。注意の行と通知カードが同じ文を使う。 */
export const diskShortTitle = (t: Translate, d: SyncDiskShortDto): string => t('notices.sync.diskShort', { n: d.sessions });

/**
 * Claude Code との互換の変更点。変更点が 1 件以上あるときだけ行にする（未検証の版は止めた機能が無いので行にしない）。
 * 件数は、中身（GET /api/compat）が到着していればその数にそろえる。要約より後に読んだ分だけ新しいからである。
 * 設定の互換の節へ移りたいが、設定の切り替え先（Route の at）にまだ無いので、いまは設定の頭へ移る。
 */
function compat({ store, now, t }: Ctx): Draft[] {
  const summary = store.readiness ? readinessCompat(store.readiness) : undefined;
  if (!summary) return [];
  const count = store.compat ? store.compat.drifts.length : summary.driftCount;
  if (compatState({ ...summary, driftCount: count }) !== 'drift') return [];
  const version = summary.localVersion;
  const detail = version === null ? t('notices.compat.detailUnknown', { n: count }) : count === 1 ? t('notices.compat.detailOne', { version }) : t('notices.compat.detailMany', { version, n: count });
  const seen = store.compat && store.compat.drifts.length > 0 ? Math.max(...store.compat.drifts.map((d) => d.lastSeenAt)) : null;
  return [{
    key: `compat|${version ?? 'unknown'}|${count} change`,
    kind: 'compat', tone: 'warn', icon: 'link', kindLabel: t('notices.kind.compat'),
    title: t('notices.compat.title'), detail, when: seen === null ? null : agoWord(t, seen, now),
    action: { label: t('notices.compat.open'), send: { type: 'nav.go', to: { name: 'settings' } } },
    // 直すには hangar の更新か Claude Code の版の戻しが要る。その場で直す口は無いので、調べる口を添える。
    investigate: { op: 'compat', message: `${t('notices.compat.title')}\n${detail}`, agent: 'claude-code' },
  }];
}

/**
 * 保持期間。値を自分で入れた人と、組織の設定で決まっている人、書き換えられない人には出さない。
 * 消えかけのトランスクリプトがあるときだけ、その件数を言う。「消える」という決まりそのものは行にしない（日数は設定の「セッション」の目次にある）。
 * 鍵に件数は入れない。件数は日ごとに動くので、入れると毎日未読に戻る。消えかけが無くなって、また現れたときに未読に戻る。
 */
function retention({ store, now, t }: Ctx): Draft[] {
  const r = store.retention;
  if (!store.bootstrapped || !r || r.source !== 'default' || !r.writable) return [];
  const soon = countExpiring(Object.values(store.sessions), r.days, now);
  if (soon === 0) return [];
  return [{
    key: `retention|${r.days}|soon`, kind: 'retention', tone: 'warn', icon: 'retention', kindLabel: t('notices.kind.retention'), when: null,
    title: t('notices.retention.soon', { n: soon }), detail: t('notices.retention.soonDetail', { days: r.days }),
    action: { label: t('notices.retention.open'), send: { type: 'nav.go', to: { name: 'settings' } } },
  }];
}

/**
 * 設定の同期で送らなかった項目（落とした権限の規則、秘密らしい文字列のあった項目）。
 * 事実は ConfigSyncDto の unsent（件数）で、件数が 0 に戻れば行も消える。同期を切っているとき、サーバがまだ知らない（古い）ときも作らない。
 * 鍵に件数を入れ、既読にした時点の件数以上のあいだは既読のままにする。増えたときだけ未読に戻り、減ったときは既読のままである。行からは、設定の同期の節の送らなかった項目の行（at=unsent）が開く。
 */
function configUnsent({ store, t }: Ctx): Draft[] {
  const c = store.configSync;
  // 未対応のキーは送れないので、件数にもベルにも入れない（設定の画面で別の群として見せる）。
  const n = sendableUnsentOf(c);
  if (!c || !c.enabled || n <= 0) return [];
  const prefix = 'config|unsent|';
  return [{
    covers: (k) => k.startsWith(prefix) && Number(k.slice(prefix.length)) >= n,
    key: `${prefix}${n}`, kind: 'config', tone: 'warn', icon: 'settings', kindLabel: t('notices.kind.config'),
    title: t('notices.config.unsent', { n }), detail: t('notices.config.unsentDetail'), when: null,
    action: { label: t('notices.config.open'), send: { type: 'nav.go', to: { name: 'settings', at: 'unsent' } } },
  }];
}

/** 種類の並び。この順に行を並べる。 */
const BUILDERS: readonly ((c: Ctx) => Draft[])[] = [syncFacts, compat, retention, configUnsent];

/**
 * 注意の一覧。行は事実から毎回組み、一覧そのものは保存しない。事実が無くなれば行も消える（閉じても残るのは、事実が残る間のことである）。
 * 既読は State の noticesRead（鍵の集合）だけで決まる。
 * tz は端末の時差で、試験でだけ決めて渡す。
 */
export function presentNotices(state: State, store: Store, now: number, tz?: string): NoticesProps {
  const t = translatorOf(store);
  const ctx: Ctx = { state, store, now, tz, t, language: storeLanguage(store) };
  const read = new Set(Array.isArray(state.noticesRead) ? state.noticesRead : []);
  const rows = BUILDERS.flatMap((build) => build(ctx)).map(({ covers, ...d }): NoticeRow => ({ ...d, unread: !(read.has(d.key) || (covers !== undefined && [...read].some(covers))) }));
  const unread = rows.filter((r) => r.unread).length;
  return { rows, unread, keys: rows.map((r) => r.key), label: unread > 0 ? t('notices.bell.labelUnread', { n: unread }) : t('notices.bell.label') };
}
