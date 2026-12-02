import { matchesStopFilter, type SessionDto, type LiveFilter, type SearchFilter, type SearchSort, type StatusFilter, type Translate } from '@agent-hangar/shared';
import { heldUnseen } from '../mediator/heldSeen.ts';
import { badTokens, queryTokens, type QueryToken } from '../lib/searchTokens.ts';
import { periodStart, usesServerSearch } from '../mediator/screen.ts';
import type { State } from '../mediator/types.ts';
import { aliveAnywhere, isOrchestratorSession, liveFilterOfSession, shownLive, shownReason, type Store } from '../store/store.ts';
import { absoluteTime } from './format.ts';
import { markTerms } from './highlight.ts';
import { translatorOf } from './i18n.ts';
import { projectDisplayName } from './projectName.ts';
import { pageSlice, pagerOf, type PagerProps } from './pager.ts';
import { matchesStatus, presentSessionRow, sortForList, type SessionRowProps } from './row.ts';
import { nestRows, nestTops } from './nestRows.ts';
import type { ListItem } from './listItem.ts';

/** 状態のタブ。all は「すべて」。 */
export type StatusTab = 'all' | Exclude<StatusFilter, 'proposed'>;
/** 状態のタブ 1 つ。count は桁を区切った件数。 */
export type StatusTabProps = { tab: StatusTab; label: string; count: string };

/**
 * total は条件に合う全件の数である。
 * loading は問い合わせの最中を表す。
 * rows は条件に合う行の平らな並びで、検索の結果はいま持っている分、この PCで組む一覧はいまのページの分である。
 * pager はこの PCで組む一覧のページ送りで、いちばん小さい件数に収まるときと、検索の結果（「さらに読み込む」で足す）は null。
 * statusColumn は行の状態の列を出すか。状態がどれも同じタブ（Done・Paused・Archived）では折りたたむ（F1）。Active のタブは、並ぶ行に提案が無いときに折りたたむ。
 * tabs は件数つきの状態のタブ、tab は選んでいるタブ、tokens は欄の中のチップ、hints は読めなかったトークンの知らせである。
 * allCount はローカルの全件（Archived を除く）の数で、見出しの横に出す。
 * items（任意）は、検索の結果を「名前に一致」「トランスクリプトに一致」の見出しで分けた並びで、rows と同じ行を持つ。
 * 語で探していて、サーバが当たった場所（matched）を送ってきたときだけ持ち、それ以外は null（rows をそのまま並べる）。
 * 節（今日戻る、確認待ち、Active、Paused、Done）で読む形は無くなった。一覧はいつも平らで、状態のタブで絞る（設計書 2.9 の 2）。
 */
export type SessionListProps = { text: string; filter: SearchFilter; projects: { id: string; name: string }[]; rows: SessionRowProps[]; total: number; loading: boolean; mode: 'all' | 'search'; conditions: string[]; tabs: StatusTabProps[]; tab: StatusTab; pager: PagerProps | null; statusColumn: boolean; tokens: QueryToken[]; hints: string[]; allCount: number; items?: ListItem[] | null; /** 選んでいる並び。語の検索にだけ持ち、あれば条件の行に切り替えを出す。 */ sort?: SearchSort; /** いま出している結果の並び。問い合わせ直している間は前の並びのままである。 */ order?: SearchSort };

/** 一覧の全件の軽い項目。絞り込みとタブの件数に要る状態だけを持つ。 */
type Facet = { s: SessionDto; id: string; state: SessionRowProps['state'] };

/** 状態がどれも同じになるタブ。行の状態の列を折りたたむ。 */
const UNIFORM_TABS: StatusTab[] = ['active', 'done', 'paused', 'archived'];
/** 状態の列を出すか。状態がどれも同じタブでは折りたたむ。 */
const statusColumnOf = (tab: StatusTab): boolean => !UNIFORM_TABS.includes(tab);

/** タブの並び。ステータスのステータス（Active、Paused、Done、Archived）は、日本語でも英語のまま出す定数である。 */
const TAB_ORDER: StatusTab[] = ['all', 'active', 'paused', 'done', 'archived'];
const STATUS_WORD: Record<'active' | 'paused' | 'done' | 'archived', string> = { active: 'Active', paused: 'Paused', done: 'Done', archived: 'Archived' };
const tabLabel = (t: Translate, tab: StatusTab): string => (tab === 'all' ? t('list.tab.all') : STATUS_WORD[tab]);

/**
 * いま効いている条件を、条件の行に並べる語にする（D1）。
 * 語、状態、動き、止まっている理由、期間、プロジェクト、操作したファイルの順で、欄のチップの並び（queryTokens）に合わせる。
 */
function conditionsOf(t: Translate, text: string, f: SearchFilter, store: Store): string[] {
  const out: string[] = [];
  if (text) out.push(t('list.cond.keyword', { text }));
  if (f.status && f.status !== 'proposed') out.push(tabLabel(t, f.status));
  if (f.live) out.push(liveWord(t, f.live));
  if (f.stop) out.push(t(f.stop === 'permission' ? 'stop.state.permission' : 'stop.state.limit'));
  if (f.days) out.push(periodWord(t, f.days));
  if (f.until !== undefined) out.push(t('list.cond.until', { date: absoluteTime(t, f.until).slice(0, 10) }));
  if (f.projectId) out.push(store.projects[f.projectId] ? projectDisplayName(store.projects[f.projectId]!, t) : t('list.cond.missingProject'));
  if (f.file) out.push(f.file);
  return out;
}

/** 期間の語。絞り込みのボタンの中の期間と同じ語を使う。 */
export function periodWord(t: Translate, days: number): string {
  return days === 1 ? t('list.period.today') : days === 7 ? t('list.period.week') : days === 30 ? t('list.period.month') : t('list.period.days', { n: days });
}
/** 動きの語。is:running と is:waiting で到着する。 */
const liveWord = (t: Translate, live: LiveFilter): string => (live === 'waiting' ? t('list.live.waiting') : live === 'running' ? t('list.live.running') : t('list.live.ended'));

/**
 * 状態のタブ。件数は条件に関わらずローカルの全件で、行の持ち物で数える（presenters/row.ts の matchesStatus）。
 *  * 「すべて」は Archived を除いた数で、条件を入れたときに並ぶ行の数え方と同じにする。
 */
export function presentTabs(rows: Pick<SessionRowProps, 'state'>[], t: Translate): StatusTabProps[] {
  return TAB_ORDER.map((tab) => {
    const n = tab === 'all' ? rows.filter((r) => r.state !== 'archived').length : rows.filter((r) => matchesStatus(r, tab)).length;
    return { tab, label: tabLabel(t, tab), count: n.toLocaleString('en-US') };
  });
}

/** 読めなかったトークンの知らせ。何が読めなかったかと、語として本文を探していることと、書き方を言う。 */
function hintOf(t: Translate, token: string): string {
  const key = token.slice(0, token.indexOf(':')).toLowerCase();
  const how = key === 'is' ? t('list.hint.is') : key === 'since' ? t('list.hint.since') : key === 'project' ? t('list.hint.project') : t('list.hint.file');
  return t('list.hint.unread', { token, how });
}

/**
 * 一覧（タブ、欄、絞り込み、条件の行、行、ページ送り）に渡すものを組む。ホームと、1 つのプロジェクトの画面が使う。
 * 語か触ったファイルがあるときはサーバの結果を、そうでなければローカルの全件を、同じ平らな並びにする。
 * inProject を渡すと、そのプロジェクトのセッションだけをローカルの全件とする（タブの件数も、見出しの件数もその分だけになる）。
 * サーバの結果は、問い合わせのときにプロジェクトで絞ってある（mediator/screen.ts の searchParams）。
 * プロジェクトは画面が決めているので、絞り込み（State.search.filter）には入れず、条件の行と欄のチップにも出さない。
 */
export function presentSessionList(state: State, store: Store, now: number, inProject?: string): SessionListProps {
  const t = translatorOf(store);
  const projects = Object.values(store.projects).map((p) => ({ id: p.id, name: projectDisplayName(p, t) })).sort((a, b) => a.name.localeCompare(b.name));
  const f = state.search.filter;
  const conditions = conditionsOf(t, state.search.text, f, store);
  // 並びの元は row.ts の sortForList（生きているものを先に、残りは新しい順）。タブの件数もこの全件から数える。
  // 非対話の会話（claude -p などのバッチ。SessionDto.headless）は、検索で当たったときだけ出す。Store には検索の結果が入れる。
  // 統括の会話も、サイドバーとホームの集計（store.ts の hotOrAlive）と同じく、検索で当たったときだけ出す。
  const mine = Object.values(store.sessions).filter((s) => !s.headless && !isOrchestratorSession(s) && (inProject === undefined || s.projectId === inProject));
  // 全件については、絞り込みとタブの件数に要る状態だけを持つ軽い項目を作る。行そのもの（メニュー、git のラベル、時刻の語）は、並べる行だけ組む。
  // 5,000 セッションの全部の行を配信のたびに組むと、1 回の描画に数十 ms かかる。項目の state は presentSessionRow と同じ読み方である。
  const all: Facet[] = sortForList(mine).map((s) => ({ s, id: s.id, state: s.state?.status ?? null }));
  const built = new Map<string, SessionRowProps>();
  const unseen = heldUnseen(state, store);
  const rowOf = (x: Facet): SessionRowProps => { let r = built.get(x.id); if (!r) { r = presentSessionRow(x.s, store, now, undefined, unseen); built.set(x.id, r); } return r; };
  // 見出しの件数は条件に関わらずローカルの全件で、「すべて」のタブと同じく Archived を除く。絞った結果の件数は条件の行が言う。
  const allCount = all.filter((x) => x.state !== 'archived').length;
  // 確認待ちのタブは無くなった。古い条件に proposed が残っていても、タブは「すべて」にして、行は絞らない。
  const tab: StatusTab = f.status && f.status !== 'proposed' ? f.status : 'all';
  const common: Pick<SessionListProps, 'tabs' | 'tab' | 'tokens' | 'hints' | 'allCount' | 'projects' | 'filter' | 'conditions'> = { tabs: presentTabs(all, t), tab, tokens: queryTokens(f, projects), hints: badTokens(state.search.text, projects).map((h) => hintOf(t, h)), allCount, projects, filter: f, conditions };
  if (!usesServerSearch(state.search)) {
    let list = all;
    if (f.projectId) list = list.filter(({ s }) => s.projectId === f.projectId);
    if (f.live !== undefined) { const alive = aliveAnywhere(store); list = list.filter(({ s }) => liveFilterOfSession(store, s, alive) === f.live); }
    // 止まっている理由（is:permission、is:limited）。数え方は一覧の印と同じ（store.ts の shownReason）。
    if (f.stop !== undefined) { const stop = f.stop; list = list.filter(({ s }) => matchesStopFilter(shownReason(s, shownLive(s)), stop)); }
    const { days, until } = f;
    if (days) { const since = periodStart(days, now); list = list.filter(({ s }) => (s.lastActivityAt ?? 0) >= since); }
    if (until !== undefined) list = list.filter(({ s }) => (s.lastActivityAt ?? 0) < until);
    let rows = list;
    // タブを選べばその状態だけに、「すべて」のまま条件を入れたら Archived を除く（サーバの hideArchived と同じ）。
    // 条件が無いときも「すべて」は Archived を除く（タブの件数と同じ）。
    const status = f.status === 'proposed' ? undefined : f.status;
    if (status) rows = rows.filter((r) => matchesStatus(r, status));
    else rows = rows.filter((r) => r.state !== 'archived');
    // 平らな一覧だけをいまのページの分に切り出す。
    // 起動元の下に子を入れ子で並べる。ページ送りは根の行で数え、子は根に付いて同じページに出る（行の高さは変えない）。
    // 子は状態の絞り込み前の全部から引くので、状態が起動元と違う子も起動元の下に出る。
    const pool = status ? list : rows;
    const tops = nestTops(rows, store);
    const pager = pagerOf(state.search.page, state.pageSize, tops.length);
    const shown = nestRows(pageSlice(tops, pager), pool, store, new Set(state.sidebarFolded), rowOf);
    // 状態の列は、ページではなく条件に合う全件で決める。ページを送るたびに列が出入りしないように。
    return { text: '', rows: shown, total: rows.length, loading: false, mode: 'all', pager, statusColumn: statusColumnOf(tab), items: null, ...common };
  }
  const result = store.search.result;
  const rows: SessionRowProps[] = [];
  // 名前か要約に当たった行（サーバが先に並べる組）の印。
  const inNameGroup = new Set<string>();
  const text = state.search.text;
  // 行は 2 段なので、抜粋は最初の 1 つだけを 2 段目に出す。
  // キーワードが無い（触ったファイルだけで絞った）ときは抜粋が無いので、2 段目は要約の 1 文になる。
  for (const h of result?.hits ?? []) {
    const s = store.sessions[h.sessionId];
    // 結果が到着する前の、ほかの画面の検索の名残が混ざらないように、プロジェクトの画面ではそのプロジェクトの行だけを出す。
    if (!s || (inProject !== undefined && s.projectId !== inProject)) continue;
    const first = h.snippets[0];
    const row = presentSessionRow(s, store, now, text ? (first ? markTerms(first.text, text) : []) : undefined, heldUnseen(state, store));
    // 開いたら、抜粋の一致へ跳ぶ（J1）。
    // 跳び先は主線の抜粋だけから取る。seq は主線とサブエージェントで別々に振るので、サブエージェントの seq では主線の違う行に着く。
    // 主線の抜粋が無ければ跳ばずに開く。
    const main = h.snippets.find((x) => x.agentId === null);
    if (text && main) row.jump = { seq: main.seq, q: text };
    // 名前に当たった行は、名前の中の一致箇所に印を付ける。名前の照合は表示名の 1 つを引くので、ふつうは名前の中に語がある（実行中の Claude Code が持つ利用者の名前が表示名のときだけ、DB の名前で当たって語が見えないことがある）。
    const matched = h.matched ?? [];
    if (text && matched.includes('name')) {
      const marks = markTerms(row.name, text);
      if (marks.some((m) => m.hit)) row.nameMarks = marks;
    }
    if (matched.includes('summary')) row.summaryMatch = true;
    if (matched.includes('name') || matched.includes('summary')) inNameGroup.add(s.id);
    rows.push(row);
  }
  // 件数はローカルに無い行も含めた全件である。続きは「さらに読み込む」で足すので、ページ送りは持たない。
  const total = result?.total ?? 0;
  // 当たった場所が到着した語の検索は、見出しで 2 つの組に分ける。サーバは名前か要約の組を先に並べるので、読んだ行の並びはそのまま組の並びになる。
  // 新しい順の結果は組を作らず、サーバの順の 1 本にする。行の印（名前の一致、要約に一致）はそのまま残る。
  const order: SearchSort = result?.sort ?? 'match';
  const grouped = text !== '' && order === 'match' && (result?.hits ?? []).some((h) => h.matched !== undefined);
  let items: ListItem[] | null = null;
  if (grouped) {
    const named = rows.filter((r) => inNameGroup.has(r.id));
    const rest = rows.filter((r) => !inNameGroup.has(r.id));
    // 名前の組の件数が決まるのは、後ろの組の行まで読んだときか、全件を読み切ったとき。そうでなければ続きにまだ名前の組が来うる。
    const nameCount = rest.length > 0 || (result?.hits.length ?? 0) >= total ? named.length : null;
    const restCount = nameCount === null ? null : total - nameCount;
    items = [
      ...(named.length > 0 ? [{ kind: 'head' as const, id: 'nameMatch' as const, label: t('list.head.name'), count: nameCount }, ...named.map((row) => ({ kind: 'row' as const, row }))] : []),
      ...(rest.length > 0 ? [{ kind: 'head' as const, id: 'transcriptMatch' as const, label: t('list.head.transcript'), count: restCount }, ...rest.map((row) => ({ kind: 'row' as const, row }))] : []),
    ];
    // 見出しを挟んだ並びと、カーソルが渡る行の並びをそろえる（名前の組が先）。
    rows.splice(0, rows.length, ...named, ...rest);
  }
  return { text, rows, total, loading: store.search.loading, mode: 'search', pager: null, statusColumn: statusColumnOf(tab), items, ...(text !== '' ? { sort: state.searchSort, order } : {}), ...common };
}
