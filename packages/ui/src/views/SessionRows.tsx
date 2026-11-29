import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FocusEvent as ReactFocusEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import type { UiAction, StatusFilter, Translate } from '@agent-hangar/shared';
import { useBackgroundEmit, useEmit, type Emit } from '../action/chain.tsx';
import { ACTIVE_LABEL, candidateLabel, candidateSourceLabel, candidateShortLabel, prNumberOf, returnOnLabel, returnOnRowLabel, STATUS_LABEL, type SessionRowProps } from '../presenters/row.ts';
import type { ListItem } from '../presenters/listItem.ts';
import { spawnFoldKey } from '../presenters/spawnTree.ts';
import { GitChip } from './GitChip.tsx';
import { AgentIcon } from './primitives/AgentIcon.tsx';
import { pillName } from '../lib/pcName.ts';
import { Icon } from './primitives/Icon.tsx';
import { useT } from './primitives/language.tsx';
import { MenuButton, type MenuAnchor, type MenuCloseHow, type MenuItem } from './primitives/MenuButton.tsx';
import { RelativeTime } from './primitives/RelativeTime.tsx';
import { StatusDot } from './primitives/StatusDot.tsx';
import { VirtualList } from './primitives/VirtualList.tsx';
import { pointAnchor, SessionMenuPop, sessionMenuItems, sessionMenuWidth, usePaneOf } from './sessionMenu.tsx';

/**
 * 右端の動きの語を出すか。入力待ちと、止まっている理由（許可待ち、使用制限の時刻、リセット済み）だけを語にする。
 * 「実行中」の語は出さない。動いていることはステータスの中の点が言う（2026-10-24 の決定）。細かい区別は点が読み上げるので、語は読み上げに重ねない。
 */
const liveWord = (t: Translate, r: SessionRowProps): string | null => r.reasonWord ?? (r.live === 'waiting' ? t('list.live.waiting') : null);

/**
 * 行の中の操作の器のクリックを止める。止めないと、押したときに行も開く。
 * メニューは document.body への portal に描くが、React のイベントは portal の中からも React の木を伝ってここへ上がるので、項目のクリックもここで止まる。
 */
const stopClick = (e: ReactMouseEvent) => e.stopPropagation();

/**
 * 提案のバッジ（Q3 の枠だけのバッジ）と、押すと開くポップ（Q1）。
 * ポップの頭に根拠の一文、出どころ、時刻を置き、項目は 確定・日を変える（Paused のみ）・却下。打鍵の印は Q1 の試作のとおり y と n。
 * onClose は閉じたときにフォーカスを行へ戻すために呼び側から受ける（バッジは確定・却下で消えるので）。
 */
function candidatePop(t: Translate, r: SessionRowProps, emit: Emit, onClose: (how: MenuCloseHow) => void) {
  const c = r.candidate!;
  const items: MenuItem[] = [
    { key: 'confirm', label: t('row.menu.confirm'), kbd: 'y', onSelect: () => emit({ type: 'session.state.confirm', id: r.id }) },
    ...(c.status === 'paused' ? [{ key: 'date', label: t('row.menu.changeDate'), kbd: 'c', onSelect: () => emit({ type: 'session.pause.open', id: r.id, from: 'candidate' }) }] : []),
    { key: 'reject', label: t('row.menu.dismiss'), kbd: 'n', onSelect: () => emit({ type: 'session.state.reject', id: r.id }) },
  ];
  const head = (
    <>
      <b className="menu-head-q">{c.status === 'done' ? t('row.candidate.askDone') : t('row.candidate.askPaused', { date: returnOnLabel(t, c.returnOn, null, c.returnTime) })}</b>
      {/* 根拠の無い提案は、根拠の行ごと出さない。 */}
      {c.note && <span>{c.note}</span>}
      <small>{t('row.candidate.source', { source: candidateSourceLabel(t, c.source), ago: c.ago })}</small>
    </>
  );
  return <MenuButton label={t('row.candidate.menuLabel', { name: r.name })} face={candidateShortLabel(t, c)} title={candidateLabel(t, c)} faceClassName="row-cand" items={items} head={head} minWidth={260} onClose={onClose} />;
}

/** 2 段の行の高さ。tokens.css の --session-row-h と同じ値にする（styles/rows.test.ts が突き合わせる）。 */
export const SESSION_ROW_H = 56;
/** 検索の結果の見出しの高さ。tokens.css の --section-head-h と同じ値にする（styles/rows.test.ts が突き合わせる）。 */
export const SECTION_HEAD_H = 32;

/** 見出しの件数の書き方。「1,221」のように桁を区切る。 */
const countLabel = (n: number) => n.toLocaleString('en-US');

/** 行だけを並べる（ホームの一覧、1 つのプロジェクトの一覧）か、検索の結果の見出しを挟んで並べるか。 */
type RowsSource = { rows: SessionRowProps[]; items?: never } | { items: ListItem[]; rows?: never };

/**
 * 一覧の役目。右端と 2 段目に何を出すかがこれで決まる。
 * recent は 1 段目の名前の右にプロジェクト名、右は時刻だけの形（以前は Home の最近が使っていた）。
 * search は Home の一覧（1 段目にプロジェクト名、2 段目に一致箇所の抜粋か要約、2 段目の右端に PR の番号とノートの印）。
 * project は 1 つのプロジェクトの画面の一覧で、search と同じ行から、プロジェクト名（見出しにある）だけを除いたもの。
 */
export type RowVariant = 'recent' | 'project' | 'search';

/** 行を開く UiAction。検索の結果の行は、抜粋の一致へ跳ぶ先を添える。 */
/** ⌥クリック（ほかは Alt+クリック）は、操作中のペインの右に分割して開く。 */
export const splitRightAction = (r: Pick<SessionRowProps, 'id'>): UiAction => ({ type: 'pane.open', sessionId: r.id, target: null, side: 'right' });
const openAction = (r: SessionRowProps) => (r.jump ? { type: 'session.open' as const, id: r.id, seq: r.jump.seq, q: r.jump.q } : { type: 'session.open' as const, id: r.id });

/**
 * いまのフォーカスを一覧が奪ってはいけないか。
 * 入力欄で打っている最中、ターミナルの中、ダイアログの中にあるフォーカスは、その所有者のものである。
 * モーダルのダイアログが開いているあいだも奪わない。
 * 起動時の未解決ダイアログのようにフォーカスがまだ body にあっても、裏の一覧が取ると j や Enter で裏の画面が動くからである。
 * ただし一覧そのものがそのダイアログの中にあるなら、それは奪うことにならない。
 */
function holdsFocus(el: Element | null, host: HTMLElement | null): boolean {
  const modal = document.querySelector('[aria-modal="true"]');
  if (modal && !(host && modal.contains(host))) return true;
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable) return true;
  return !!el.closest('.term-host, [role="dialog"]');
}

/**
 * セッションの一覧。
 * フォーカスとカーソルは 1 つにまとめる（roving tabindex）。
 * Tab で止まる行はカーソルの行 1 つだけで、打鍵でカーソルを動かすとフォーカスもその行へ移り、行にフォーカスが来るとカーソルもそこへ来る。
 * autoFocus を渡すと、行が初めて並んだときに一度だけ一覧そのものにフォーカスする（画面に入ってすぐ j や ↓ が効くように）。
 * page はいま見せているページの番号（ページ送りのある一覧）。変わったら一覧を先頭までスクロールし直す。
 * id は一覧の器に付ける。Mediator の focus の効果が、この id で一覧を探す（runtime/focusSoon.ts の FOCUS_IDS）。
 * items を渡すと、行のあいだに検索の結果の組の見出しを挟む。見出しは行ではないので、カーソルとフォーカスは見出しを飛ばす。
 * badgeAction を渡すと、行のステータスがそのタブへ移るボタンになる（Home の ★）。
 * statusColumn が偽なら、状態の列（F1）を折りたたむ。状態がどれも同じ一覧（Done のタブなど）で使う。動きの点は、列があればステータスの中に、無ければ行の頭に置く。
 */
/** 完了までスヌーズした会話の印。ミュートの印と同じ置き方で、三日月を置く。語は添えない。 */
export function SnoozedMark(props: { label: string }) {
  return <span className="row-snoozed" title={props.label}><Icon name="moon" label={props.label} /></span>;
}

/** ミュートした会話の印（試作の L1）。未読の丸が出ない代わりに、右端にベルの斜線を置く。語は添えない。 */
export function MutedMark(props: { label: string }) {
  return <span className="row-muted" title={props.label}><Icon name="bellOff" label={props.label} /></span>;
}

export function SessionRows(props: RowsSource & { /** 一覧の高さ。省くと器（.screen-fill など）から受け取る。 */ height?: number | string; variant: RowVariant; emptyText?: string; /** 行が無いときの表示。あれば emptyText の代わりに出す。 */ emptyNode?: ReactNode; autoFocus?: boolean; id?: string; page?: number; statusColumn?: boolean; badgeAction?: (status: StatusFilter) => UiAction; /** 並びの替わりを知らせる範囲（VirtualList の scope）。タブ、条件、ページが替わったら替える。 */ scope?: string; /** 行の末尾（スクロールの中）に置くもの。行が 0 件のときも出す。 */ foot?: ReactNode }) {
  const emit = useEmit();
  const t = useT();
  const paneOf = usePaneOf();
  const statusColumn = props.statusColumn ?? true;
  const items: ListItem[] = props.items ?? (props.rows ?? []).map((row) => ({ kind: 'row' as const, row }));
  // カーソルと打鍵は行だけを渡り歩き、見出しは飛ばす。
  const rows = items.flatMap((it) => (it.kind === 'row' ? [it.row] : []));
  // カーソルは一覧の中だけの状態なので Mediator には置かない。
  // 行の番号ではなくセッションの id で持つ。
  // 行の DOM は id で付いて動くので、番号で持つと並びが変わったときにフォーカスの行とカーソルの行が食い違い、Enter で別の行が開く。
  // null は未選択で、このとき Enter や o は何も起こさない。
  // 選んでいた行が一覧から消えたときも未選択に戻る。
  const [cursorId, setCursorId] = useState<string | null>(null);
  const cursor = cursorId === null ? -1 : rows.findIndex((r) => r.id === cursorId);

  const hostRef = useRef<HTMLDivElement>(null);
  // 打鍵でカーソルを動かしたときだけ、フォーカスをその行へ運ぶ。
  // 行の中のボタンへ Tab で入ったときもカーソルは動くが、そのときにフォーカスを行へ引き戻してはいけない。
  const byKey = useRef(false);
  // 打鍵 . で開いた「⋯」の行の id。閉じたら（項目を選んでも Esc でも）フォーカスをその行へ戻す。
  // 戻さないと、フォーカスは「⋯」のボタンに残り、一覧は行以外から来た打鍵を捨てるので j・Enter・2 回目の . が効かなくなる。
  const menuFromKey = useRef<string | null>(null);
  const cursorRow = () => hostRef.current?.querySelector<HTMLElement>('[data-cursor="true"]') ?? null;
  // 右クリックで開いたメニュー。at は押した点。一覧に 1 つだけ持つ。
  const [ctx, setCtx] = useState<{ id: string; at: MenuAnchor } | null>(null);
  const ctxMenu = ctx ? rows.find((r) => r.id === ctx.id)?.menu ?? null : null;
  // 開いている間に行が消えたら（ほかの場所で消した、絞り込みから外れた）、開いていたことも忘れる。
  const ctxGone = ctx !== null && ctxMenu === null;
  useEffect(() => { if (ctxGone) setCtx(null); }, [ctxGone]);

  // 仮想リストは画面の外の行を描かないので、カーソルが可視範囲を出たら見える位置まで運ぶ。
  // これをしないと、見えていない行が選ばれたまま Enter で開けてしまう。
  useEffect(() => {
    if (cursorId === null) return;
    const el = cursorRow();
    // jsdom のように scrollIntoView を持たない環境では何もしない。
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
    if (el && byKey.current) el.focus({ preventScroll: true });
    byKey.current = false;
  }, [cursorId]);

  // 画面に入ったら一覧にフォーカスする。行が後から到着する画面もあるので、初めて並んだときに一度だけ当てる。
  // 行はまだ選ばない。最初の j や ↓ で先頭の行に入る。
  const autoPending = useRef(!!props.autoFocus);
  const hasRows = rows.length > 0;
  useEffect(() => {
    if (!autoPending.current || !hasRows) return;
    autoPending.current = false;
    if (!holdsFocus(document.activeElement, hostRef.current)) hostRef.current?.focus({ preventScroll: true });
  }, [hasRows]);

  // ページを移ったら先頭の行から見せる。行の DOM は入れ替わるので、カーソルは消えた行と同じく未選択に戻る。
  const firstPage = useRef(true);
  useEffect(() => {
    if (firstPage.current) { firstPage.current = false; return; }
    const scroller = hostRef.current?.querySelector('.list-scroll');
    if (scroller) scroller.scrollTop = 0;
  }, [props.page]);

  // 「⋯」が閉じた。打鍵で開いたものを選んで閉じた・Esc で閉じたときは、フォーカスを行へ戻す。外を押した・Tab はそれぞれの行き先に任せる。
  const menuClosed = (id: string, how: MenuCloseHow) => {
    const fromKey = menuFromKey.current === id;
    menuFromKey.current = null;
    if (fromKey && (how === 'select' || how === 'escape')) cursorRow()?.focus({ preventScroll: true });
  };

  // 右クリックのメニューが閉じた。項目を選んだときと Esc で閉じたときは、フォーカスをその行へ戻す。外を押したときは押した先に任せる。
  const ctxClosed = (how: MenuCloseHow) => {
    const id = ctx?.id;
    setCtx(null);
    if (id && (how === 'select' || how === 'escape')) hostRef.current?.querySelector<HTMLElement>(`[role="row"][data-morph-id="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
  };

  // 提案のポップが閉じた。項目を選んだときは、開き方を問わずフォーカスを提案の行へ戻す。
  // 確定・却下で candidate が消えると提案のバッジがアンマウントされ、戻さないとフォーカスが body へ落ちて j・Enter・. が効かなくなる。
  // 閉じた直後のフォーカスは MenuButton が提案のバッジへ戻してあるので、そのバッジの行を取る（カーソルの行とは限らない）。
  const candidateClosed = (id: string, how: MenuCloseHow) => {
    if (how === 'select') (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[role="row"]')?.focus({ preventScroll: true });
    else menuClosed(id, how);
  };

  // 一覧の中で最後にフォーカスを持っていた要素（裁定 2B）。
  // 行が別の節へ移る、折りたたんだ節へ入る、タブから外れると、その行の DOM は消えるか並び替えで付け直され、フォーカスは body に落ちる。
  // ダイアログを閉じたときも、開いた元の行が消えていれば Dialog はフォーカスを返せない。
  // 一覧の打鍵は器が受けるので、body に落ちたままでは j・Enter・. が効かない。描き直しのたびに確かめて取得し直す。
  const lastInside = useRef<HTMLElement | null>(null);
  const onHostFocus = (e: ReactFocusEvent) => { lastInside.current = e.target as HTMLElement; };
  // 利用者が何も無いところを押してフォーカスを外したとき（行き先が無く、要素は残っている）は、奪い返さないよう忘れる。
  // 一覧の外の欄（検索欄など）へ移ったときも忘れる。そこから先の blur は一覧の React の木の外で起き、ここへは到達しないからである。
  // モーダルのダイアログ（Paused の入力など）へ移ったときだけは覚えておき、閉じて body に落ちたら再取得する。
  // 「⋯」のメニューの項目は portal で器の外に描くが、そのフォーカスは React の木を通って onHostFocus へ上がり、覚え直される。
  const onHostBlur = (e: ReactFocusEvent) => {
    const to = e.relatedTarget as Element | null;
    const leftQuietly = to === null && (e.target as HTMLElement).isConnected;
    const leftOutside = to !== null && !hostRef.current?.contains(to) && !to.closest('[aria-modal="true"]');
    if (leftQuietly || leftOutside) lastInside.current = null;
  };
  useLayoutEffect(() => {
    const last = lastInside.current;
    const host = hostRef.current;
    if (!last || !host) return;
    const a = document.activeElement;
    if (a && a !== document.body) return;
    // モーダルのダイアログが開いている間は、フォーカスはダイアログのものである（holdsFocus と同じ）。
    if (document.querySelector('[aria-modal="true"]')) return;
    // 行がまだ一覧にあれば（並び替えで付け直された行など）そこへ戻す。同じ描き直しの中の並び替えは React がフォーカスを戻すので、これは取りこぼしの受けである。
    // 消えた行の代わりはカーソルの行で、それも描いていなければ器にする。
    // 器に戻したときは、カーソルの行が一覧に残っていればその行のまま、消えていれば未選択のまま、次の j で動き出す。
    const target = last.isConnected && host.contains(last) ? last : cursorRow() ?? host;
    target.focus({ preventScroll: true });
  });

  const onKeyDown = (e: ReactKeyboardEvent) => {
    // 行の中のボタンやリンクの打鍵は、その部品のものである。Enter で行まで開くと二重になる。
    if (e.target !== e.currentTarget && (e.target as HTMLElement).getAttribute('role') !== 'row') return;
    // ⌘ や Ctrl の付いた打鍵はアプリ全体のもの（⌘K や ⌘J）なので、一覧では使わない。
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const max = rows.length - 1;
    const cur = cursor >= 0 ? rows[cursor] : undefined;
    const moveTo = (i: number) => { byKey.current = true; setCursorId(rows[i]?.id ?? null); };
    switch (e.key) {
      case 'j': case 'ArrowDown': moveTo(Math.min(max, cursor + 1)); break;
      case 'k': case 'ArrowUp': moveTo(Math.max(0, cursor - 1)); break;
      case 'Enter': if (cur) emit(openAction(cur)); break;
      // 子を持つ行は、→ で子の列を開き、← で折りたたむ。
      case 'ArrowRight': case 'ArrowLeft': {
        const toggle = cur?.nest?.toggle;
        if (!cur || !toggle || toggle.open !== (e.key === 'ArrowLeft')) return;
        emit({ type: 'sidebar.fold', key: spawnFoldKey(cur.id), open: e.key === 'ArrowRight' });
        break;
      }
      case 'o': if (cur?.runId) emit({ type: 'session.openTerminalApp', runId: cur.runId }); break;
      case 'e': if (cur) emit({ type: 'session.openEditor', sessionId: cur.id }); break;
      // セッションのメニュー。カーソルの行の「⋯」を押したのと同じにする（見えていなくても押せる）。
      case '.': if (cur) { cursorRow()?.querySelector<HTMLButtonElement>('.row-more button')?.click(); menuFromKey.current = cur.id; } break;
      default: return;
    }
    e.preventDefault();
  };

  // 見えている行の git を取ってもらう（git の表示）。並びが替わったら知らせ直し、外れたら取り下げる。
  const bg = useBackgroundEmit();
  const gitKey = `rows:${props.id ?? props.variant}`;
  const gitIds = props.variant === 'recent' ? '' : rows.map((r) => r.id).join(',');
  useEffect(() => {
    bg({ type: 'git.watch', key: gitKey, sessionIds: gitIds === '' ? [] : gitIds.split(',') });
  }, [bg, gitKey, gitIds]);
  useEffect(() => () => bg({ type: 'git.watch', key: gitKey, sessionIds: [] }), [bg, gitKey]);

  if (items.length === 0) return <div className="list">{props.emptyNode ?? <div className="empty">{props.emptyText ?? t('row.empty.default')}</div>}{props.foot}</div>;

  // 2 段目。頭に要約の見立てのラベルを置き（B1）、検索は一致箇所の抜粋を、ほかは要約の 1 文を出す。右端に PR の番号を置く。
  const flat = props.variant !== 'recent';
  const sub = (r: SessionRowProps) => {
    const excerpt = flat && r.excerpt && r.excerpt.length > 0 ? r.excerpt : null;
    return (
      <span className="row-sub">
        {/* 頭は要約の見立て。Paused の戻る日は右端の時刻の列へ移した（F1）。 */}
        {r.summaryState && <span className="row-state" data-tone={r.summaryState.tone ?? undefined}>{r.summaryState.label}</span>}
        <span className={excerpt ? 'row-text mono' : 'row-text'}>{excerpt ? excerpt.map((s, i) => (s.hit ? <mark key={i} className="hit">{s.text}</mark> : <span key={i}>{s.text}</span>)) : r.oneLiner}</span>
        {/* 要約に当たった行のラベル（検索の結果）。一致した語そのものは要約の本文にあるので、ここはラベルだけにする。 */}
        {r.summaryMatch && <span className="row-tag">{t('list.match.summary')}</span>}
        {/* git のラベル（試作の 2-1 の A）。要約が先に縮み、ラベルは右端に残る。 */}
        {flat && r.peer && <span className="pc-pill row-peer" data-ended={r.peer.ended ? 'true' : undefined} title={r.peer.name}><Icon name="otherPc" /><span>{pillName(r.peer.name)}</span></span>}
        {flat && r.git && !(r.peer && r.git.kind === 'remote') && <GitChip id={r.id} chip={r.git} className="row-git" />}
        {flat && r.prUrl && (
          // 2 段目の右端。PR の番号（設計書 2.2）。PR は外のブラウザで開くリンクで、行は開かない。
          <span className="row-marks">
            <a className="row-pr" href={r.prUrl} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>{prNumberOf(r.prUrl) ? t('row.mark.pr', { n: prNumberOf(r.prUrl)! }) : t('row.mark.prPlain')}</a>
          </span>
        )}
      </span>
    );
  };

  const goneLabel = t('row.gone.label');
  // 右端。時刻と、動きの語と「⋯」。
  const side = (r: SessionRowProps) => (
    <span className="row-side">
      {/* 本文の期限の印、動きの語、「⋯」を時刻の左に並べる。ステータスと提案は左の状態の列にある（F1）。
          消えかけは琥珀のチップで先に知らせ、消えた会話は文字の無い印だけにする。消えた会話は数百件に上るので、文字を並べると一覧が騒がしくなる。 */}
      <span className="row-when">
        {r.transcript === 'expiring' && <span className="row-soon">{t('row.soon.delete')}</span>}
        {r.transcript === 'gone' && <span className="row-gone" title={goneLabel}><Icon name="transcriptGone" label={goneLabel} /></span>}
        {r.muted && <MutedMark label={r.muted} />}
        {r.snoozed && <SnoozedMark label={r.snoozed} />}
        {r.interrupted && <span className="row-interrupted" title={r.interrupted.title}>{r.interrupted.label}<span className="sr-only">{` ${r.interrupted.title}`}</span></span>}
        {/* 止まっている理由があれば、右端の語をそれに替える（「許可待ち」「使用制限 · 16:50」「リセット済み」、試作の L1）。 */}
        {r.live && liveWord(t, r) !== null && <span className="row-live" data-live={r.reason === 'limit' ? 'limit' : r.live === 'waiting' ? 'waiting' : 'busy'} aria-hidden="true">{liveWord(t, r)}</span>}
        {r.menu && (
          <span className="row-act row-more" onClick={stopClick}>
            <MenuButton label={t('row.menu.label', { name: r.name })} items={sessionMenuItems(t, { ...r.menu, pane: paneOf(r.id) }, emit)} faceClassName="btn btn-icon row-more-btn" minWidth={sessionMenuWidth(r.menu)} onClose={(how) => menuClosed(r.id, how)} />
          </span>
        )}
        {time(r)}
      </span>
    </span>
  );

  // 時刻の列（F1）。幅を決めて右に揃え、行ごとに位置がずれないようにする。
  // Paused の行は戻る日を出す（その行にとって意味のある日だから）。今日と過ぎたものと、暦に無い日のものは塗る。
  // 時刻つきは時刻も出し、当日でも時刻の前は塗らない（塗るかどうかは presenters/row.ts の returnDue が決める）。
  // 日付なし（利用者が選んだもの）は塗らず、淡く「日付なし」と出す。
  // 最後の活動はポインタを乗せると読める。
  const time = (r: SessionRowProps) => (
    <span className="row-time">
      {r.state === 'paused'
        ? <span className="row-return" data-due={r.returnDue ? 'true' : undefined} data-none={r.returnOn === null && !r.returnDue ? 'true' : undefined} title={t('row.return.titleLast', { title: r.returnTime ? t('row.return.titleTime', { date: returnOnLabel(t, r.returnOn, r.overdueDays, r.returnTime) }) : t('row.return.titleDate'), when: r.when })}>{returnOnRowLabel(t, r.returnOn, r.overdueDays, r.returnTime, r.returnPastMin)}</span>
        : <RelativeTime label={r.when} abs={r.whenAbs} />}
    </span>
  );

  // 状態の列（F1）。状態の語（Active・Paused・Done・Archived）を同じ幅で置き、どの行も空にしない。
  // 状態の無い行は Active のステータスで、Claude の提案があればその提案を代わりに置く。状態と提案の両方を持つ行は無い（状態を正とし、提案は無いものとする。presenters/row.ts）。
  // 動いている行は、ステータスの中の左に点を折りたたむ（作業中は脈打つ、rows.css）。点はステータスの外の兄弟にし、ステータスがボタンでも点の読み上げを残す。止まった行には点を置かない。
  const status = (r: SessionRowProps) => (
    <span className="row-status" data-live={r.live ?? undefined}>
      {r.live && <StatusDot status={r.live} aside={r.aside} reason={r.reason ?? null} />}
      {r.state
        // ステータスの語は英語のまま、日本語の説明（自動で付いた Done はその理由）をツールチップで添える（statusMark）。
        // 自動で付いた Done は、ステータスの頭に ✦ を置き、枠を点線にする（4a、試作の A）。
        ? badge(r.state, STATUS_LABEL[r.state], <span className="row-sq" data-s={r.state} data-auto={r.autoDone ? 'true' : undefined} title={r.statusTitle}>{r.autoDone && <Icon name="autoMark" />}{STATUS_LABEL[r.state]}</span>)
        : r.candidate
          ? <span className="row-act" onClick={stopClick}>{candidatePop(t, r, emit, (how) => candidateClosed(r.id, how))}</span>
          : badge('active', ACTIVE_LABEL, <span className="row-sq" data-s="active" title={r.statusTitle}>{ACTIVE_LABEL}</span>)}
    </span>
  );

  // 行のステータス（Done・Archived の四角のステータスと、Paused の戻る日のラベル）。Sessions ではそのタブへ移るボタンにする（★ の E）。
  // 行が開かないよう、クリックは行へ渡さない。Enter はボタンのものなので、行の打鍵（onKeyDown）は横取りしない。
  const badge = (status: StatusFilter, label: string, node: ReactNode) => (props.badgeAction ? (
    <button type="button" className="badge-link" aria-label={t('row.badge.filter', { label })} onClick={(e) => { e.stopPropagation(); emit(props.badgeAction!(status)); }}>{node}</button>
  ) : node);

  // 検索の結果の組の見出し。行ではないので、カーソルもフォーカスも止まらない。
  const head = (h: Extract<ListItem, { kind: 'head' }>) => (
    <div className="row-head" role="heading" aria-level={2} data-section={h.id}>
      <span>{h.label}</span>{h.count !== null && <span className="row-head-count">{countLabel(h.count)}</span>}
    </div>
  );

  // Tab で止まる行。まだ選んでいなければ先頭の行にする。見出しには止まらない。
  const tabStopId = (cursor >= 0 ? rows[cursor] : rows[0])?.id ?? null;
  const cursorRowId = cursor >= 0 ? rows[cursor]!.id : null;
  const rowEl = (r: SessionRowProps) => {
    const depth = r.nest?.depth ?? 0;
    const toggle = r.nest?.toggle ?? null;
    return (
    <div className="row row-2" role="row" tabIndex={r.id === tabStopId ? 0 : -1} data-cursor={r.id === cursorRowId ? 'true' : undefined} data-archived={r.state === 'archived' ? 'true' : undefined} data-morph-id={r.id}
      data-depth={depth > 0 ? depth : undefined} data-nest={toggle ? 'true' : undefined} style={depth > 0 ? ({ '--depth': depth } as CSSProperties) : undefined}
      onClick={(e) => emit(e.altKey ? splitRightAction(r) : openAction(r))} onFocus={() => setCursorId(r.id)}
      onContextMenu={r.menu ? (e) => { e.preventDefault(); setCursorId(r.id); setCtx({ id: r.id, at: pointAnchor(e.clientX, e.clientY) }); } : undefined}>
      {/* 子を持つ行の開閉の位置。行の左の余白に置き、乗せたときと焦点のあるときだけ見える。押すと子の列を開閉し、行は開かない。 */}
      {toggle && (
        <button type="button" className="row-fold" aria-expanded={toggle.open} aria-label={t('sidebar.live.nest', { name: r.name })} tabIndex={-1}
          onClick={(e) => { e.stopPropagation(); emit({ type: 'sidebar.fold', key: spawnFoldKey(r.id), open: !toggle.open }); }}>
          <Icon name="chevron" />
        </button>
      )}
      {statusColumn ? status(r) : <StatusDot status={r.live} aside={r.aside} reason={r.reason ?? null} />}
      <span className="row-main">
        <span className="row-name">{r.agent !== undefined && <span className="row-agent" data-agent={r.agent ?? 'none'}>{r.agent && <AgentIcon kind={r.agent} />}</span>}{r.nameMarks ? r.nameMarks.map((m, i) => (m.hit ? <mark key={i} className="hit">{m.text}</mark> : <span key={i}>{m.text}</span>)) : r.name}{r.phone && <span className="row-phone" data-bypass={r.phone.bypass ? 'true' : undefined} title={r.phone.title}>{r.phone.label}</span>}{props.variant !== 'project' && <span className="row-proj">{r.projectName ?? t('common.label.uncategorized')}</span>}{toggle && !toggle.open && <span className="row-kidots" aria-hidden="true">{toggle.dots.map((d, k) => <i key={k} className="dot row-kidot" data-status={d.live ?? 'ended'} data-aside={d.aside && d.live === 'busy' ? 'true' : undefined} />)}</span>}</span>
        {sub(r)}
      </span>
      {side(r)}
    </div>
    );
  };
  // 器は Tab の順には入れず（tabIndex=-1）、画面に入ったときのフォーカスの受け皿にだけ使う。
  // 行の打鍵はここへ上がってきて、カーソルの行について 1 度だけ処理する。
  return (
    <div className="rows-host" id={props.id} data-testid="session-rows" data-status-col={String(statusColumn)} ref={hostRef} tabIndex={-1} onKeyDown={onKeyDown} onFocus={onHostFocus} onBlur={onHostBlur}>
      <VirtualList items={items} rowHeight={(it) => (it.kind === 'head' ? SECTION_HEAD_H : SESSION_ROW_H)} height={props.height} keyOf={(it) => (it.kind === 'head' ? `head:${it.id}` : it.row.id)}
        scope={props.scope} foot={props.foot} grows={(it) => it.kind === 'row' && !!it.row.phone} render={(it) => (it.kind === 'head' ? head(it) : rowEl(it.row))} />
      {ctx && ctxMenu && <SessionMenuPop key={ctx.id} menu={ctxMenu} at={ctx.at} onClose={ctxClosed} />}
    </div>
  );
}
