import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { useEmit } from '../action/chain.tsx';
import type { TurnJumpStatus } from '../mediator/types.ts';
import type { TranscriptItem, TurnCount, TurnRowProps } from '../presenters/session.ts';
import { jumpWindow } from '../presenters/turns.ts';
import { Icon } from './primitives/Icon.tsx';
import { useT } from './primitives/language.tsx';
import { motionEase, motionMs } from './primitives/motion.ts';
import { collapseOut, fadeIn, growIn, motionOn } from './primitives/motionKit.ts';
import { revealWithin } from './primitives/revealWithin.ts';
import { RollingText } from './primitives/RollingText.tsx';
import { useMotionList } from './primitives/useMotionList.ts';
import { renderItem } from './Transcript.tsx';

export type TurnIndexProps = {
  sessionId: string;
  /** 生きている run。あれば、開いたターンへ左の Claude のタブも跳ばす。 */
  runId: string | null;
  rows: TurnRowProps[];
  /** 会話の最初の指示まで読み込んでいるか。先頭から数えてよいかがこれで決まる。 */
  complete: boolean;
  openItems: TranscriptItem[];
  turnJump: { seq: number; status: TurnJumpStatus } | null;
  /** 古いターンが残っているか（読み込むボタンを出す）。 */
  hasMore: boolean;
  /** 利用者が押した「古いターンを読み込む」の最中か。追記の読み込みでは立たない。 */
  loading: boolean;
  /** 見出しの数。最初の events が到着するまでは null で、数を出さない（仮の 0 を出さない）。 */
  count?: TurnCount | null;
  /** 最初の events が到着する前。仮の行を出す。 */
  pending?: boolean;
  agentId: string | null;
  /** 見出しの行の右端に置くもの。タブの列の無い画面（終わった後）で、右の列を折りたたむボタンが入る。 */
  trail?: ReactNode;
  /**
   * 行を押したときの動き。省くとこの PC の会話の動き（ターンを開いて、左のターミナルも跳ばす）。
   * ほかの PC の会話は、本文の項目へ跳ぶ頼みに替える。
   */
  onOpen?: (row: TurnRowProps) => void;
  /** 「古いターンを読み込む」を押したときの動き。省くとこの PC の会話の読み込み。 */
  onLoadMore?: () => void;
  /** 「最新へ移動」を押したときの動き。省くとこの PC の会話の動き。ほかの PC の会話は、一覧を末尾へスクロールするだけでよい。 */
  onLatest?: () => void;
  /** 古い分を読み足している間の行。番号が明滅し、押せない。 */
  busySeq?: number | null;
};

/** 跳ばした結果の言い方の鍵。着いたときと待っている間は何も言わない。 */
const JUMP_NOTE = { notFound: 'session.toc.jump.notFound', mode: 'session.toc.jump.mode', failed: 'session.toc.jump.failed' } as const;

/** 末尾にいるとみなす残りの高さ（px）。小数の丸めと、滑らかに追う動きの終わりの端数を末尾と読む。 */
const END_SLACK_PX = 4;

/** 1 行目だけを行に出す。全文は title で読める。 */
const firstLine = (s: string) => s.split('\n').find((l) => l.trim() !== '') ?? '';

/**
 * 実行中のセッションの右欄。利用者の指示を 1 行ずつ並べた目次で、押したターンだけ中身を開く。
 * 会話の全文は左のターミナルと重なるので流さない。開いたターンへは左のターミナルも跳ぶ。
 * キーでは ↑ ↓ と k j で行を移り、Enter で開く。
 * Tab で止まる行は 1 つだけにする（roving tabindex）。既定は開いている行、無ければいちばん新しい指示である。
 */
export function TurnIndex(props: TurnIndexProps) {
  const t = useT();
  const emit = useEmit();
  const listRef = useRef<HTMLDivElement>(null);
  const openRef = useRef<HTMLDivElement | null>(null);
  const openSeq = props.rows.find((r) => r.open)?.seq ?? null;
  const lastSeq = props.rows.length > 0 ? props.rows[props.rows.length - 1]!.seq : null;

  // 同じ seq が別のものを指す範囲。セッションとサブエージェントが替わる描画は、切り替えとして動かさない。
  const scope = `${props.sessionId}:${props.agentId ?? ''}`;
  // 行の出入り。古いものの読み込み（先頭への足し）は動かさない。
  // 並びの滑りは使わない（新しい指示は末尾に足すだけで、残りの行は動かない）。
  const { list: entries, ref: rowRef } = useMotionList(props.rows, (r) => String(r.seq), { enter: 'rise', flip: false, ignorePrepended: true, scope });

  // 仮の行から本物の行へ替わった描画では、一覧を薄れから現す（仮の行が突然入れ替わらないように）。
  const wasPending = useRef(!!props.pending && props.rows.length === 0);
  useLayoutEffect(() => {
    if (wasPending.current && props.rows.length > 0 && listRef.current) fadeIn(listRef.current);
    wasPending.current = !!props.pending && props.rows.length === 0;
  }, [props.rows.length, props.pending]);

  // 見出しの数が到着したとき、一度だけ薄れから現す。以後は数字だけを回す（RollingText）。
  // 最初から数があった描画は、現し方を付けない。
  const countRef = useRef<HTMLSpanElement>(null);
  const hasCount = !!props.count;
  const hadCount = useRef(hasCount);
  useLayoutEffect(() => {
    if (hasCount && !hadCount.current && countRef.current) fadeIn(countRef.current, '--dur-late');
    hadCount.current = hasCount;
  }, [hasCount]);

  // 読み込みボタンの文字は、利用者が押して印が替わったときだけ 200ms で薄く入れ替える。箱は替えない（CSS で高さと幅を固定している）。
  const moreLabel = props.loading ? t('session.toc.loading') : t('session.toc.loadOlder');
  const moreRef = useRef<HTMLSpanElement>(null);
  const prevMore = useRef({ label: moreLabel, shown: props.hasMore });
  useLayoutEffect(() => {
    const prev = prevMore.current;
    prevMore.current = { label: moreLabel, shown: props.hasMore };
    const el = moreRef.current;
    if (!el || !prev.shown || prev.label === moreLabel || !motionOn(el)) return;
    el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: motionMs('--dur-late', el), easing: motionEase('--ease-enter', el) });
  }, [moreLabel, props.hasMore]);

  // 何も開いていない間は末尾（いちばん新しい指示）を見せ続ける。新しい指示が来たら下へついていく。
  // 初回と動かない環境ではすぐ、そのあとは滑らかに追う。
  // セッションやサブエージェントを替えた描画と、空（仮の行）から埋まる描画も、切り替えなので初回と同じにすぐ跳ぶ（一覧の端から端まで滑らせない）。
  const followed = useRef(false);
  const followScope = useRef(scope);
  useLayoutEffect(() => {
    if (followScope.current !== scope || props.rows.length === 0) { followScope.current = scope; followed.current = false; }
    const el = listRef.current;
    if (!el || openSeq !== null) return;
    const smooth = followed.current && motionOn(el) && typeof el.scrollTo === 'function';
    if (smooth) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    else el.scrollTop = el.scrollHeight;
    if (props.rows.length > 0) followed.current = true;
  }, [lastSeq, openSeq, scope]);

  // 一覧が末尾（いちばん新しい指示）まで見えているか。スクロールと大きさの変化のたびに測る。
  // 末尾にいて、ターンを開いておらず、左のターミナルも跳ばしていなければ、「最新へ移動」は何もしないので出さない。
  // 一覧の高さが変わったとき（上の現在のカードが伸びた、ウィンドウを縮めた）、末尾にいて何も開いていなければ、末尾に留める。
  const [atEnd, setAtEnd] = useState(true);
  const stick = useRef(true);
  // 大きさの監視は最初の描画の関数を持ち続けるので、開いているターンは ref で読む。
  const openNow = useRef(openSeq);
  openNow.current = openSeq;
  const measureEnd = () => {
    const el = listRef.current;
    if (!el) return;
    const end = el.scrollHeight - el.scrollTop - el.clientHeight <= END_SLACK_PX;
    stick.current = end && openNow.current === null;
    setAtEnd(end);
  };
  useLayoutEffect(measureEnd);
  useEffect(() => {
    const el = listRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
      measureEnd();
    });
    ro.observe(el);
    return () => ro.disconnect();
    // 一覧の箱は作り直さないので、付けるのは 1 度でよい。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const showLatest = !atEnd || openSeq !== null || props.turnJump !== null;

  // 閉じたターンの中身の控え。折りたたんで出る動きの間だけ描く。
  // 控えは毎回の描画の後で更新する（中身は開いたあとに読み込まれて到着するので、開いた瞬間の値では足りない）。
  type OpenBody = { seq: number; items: TranscriptItem[] };
  const lastOpen = useRef<OpenBody | null>(null);
  const [closing, setClosing] = useState<OpenBody | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const closingRef = useRef<HTMLDivElement>(null);
  const lastScope = useRef(scope);
  const prevRows = useRef(0);
  // 伸びて入る動き。開いたターンのスクロールは、これが終わったあとの大きさで行う。
  const growing = useRef<Animation | null>(null);
  useLayoutEffect(() => {
    growing.current = null;
    // セッションやサブエージェントが替わったら、前の控えは捨てる（別のものの中身を折りたたまない）。
    if (lastScope.current !== scope) {
      lastScope.current = scope;
      lastOpen.current = null;
      setClosing(null);
      return;
    }
    const was = lastOpen.current;
    if (was && was.seq !== openSeq && motionOn()) setClosing(was);
    // 最初の描画で開いていたターンと、空から埋まった描画で開いていたターンは、新しい出来事ではないので伸ばさない。
    if (prevRows.current > 0 && openSeq !== null && was?.seq !== openSeq && bodyRef.current) growing.current = growIn(bodyRef.current);
  }, [openSeq, scope]);
  useLayoutEffect(() => {
    lastOpen.current = openSeq === null ? null : { seq: openSeq, items: props.openItems };
    prevRows.current = props.rows.length;
  });
  useLayoutEffect(() => {
    if (!closing) return;
    // 描く先の行が無い（消えた、開き直した）なら、折りたたむものが無いので控えを捨てる。
    if (!closingRef.current) { setClosing(null); return; }
    let alive = true;
    void collapseOut(closingRef.current).then(() => { if (alive) setClosing(null); });
    return () => { alive = false; };
  }, [closing]);

  // 開いたターンは中身ごと見える位置へスクロールする。動かすのは目次の一覧だけにする。
  // scrollIntoView は WebKit で外側の箱（アプリ全体）までずらし、手で戻せなくなる。
  // 伸びて入る間は、伸び切ったあとの大きさでスクロールする（伸びる前に測ると、中身が下へはみ出す）。
  useEffect(() => {
    const list = listRef.current;
    const item = openSeq === null ? null : openRef.current;
    if (!list || !item) return;
    const grow = growing.current;
    growing.current = null;
    if (!grow) { revealWithin(list, item); return; }
    let alive = true;
    void grow.finished.then(() => { if (alive) revealWithin(list, item); }, () => {});
    return () => { alive = false; };
  }, [openSeq]);

  const open = (i: number) => {
    const row = props.rows[i]!;
    if (props.onOpen) { props.onOpen(row); return; }
    const jump = props.runId && !row.open ? jumpWindow(props.rows.map((r) => r.head), i, props.complete) : null;
    emit({ type: 'turn.open', sessionId: props.sessionId, seq: row.seq, runId: jump ? props.runId : null, jump });
  };
  const noteKey = props.turnJump && props.turnJump.seq === openSeq ? JUMP_NOTE[props.turnJump.status as keyof typeof JUMP_NOTE] : undefined;
  const note = noteKey ? t(noteKey) : undefined;

  // 最後にフォーカスした行。キーで移った先を、次に Tab で戻ってきたときの止まり先にする。
  const [focusSeq, setFocusSeq] = useState<number | null>(null);
  const stopSeq = props.rows.some((r) => r.seq === focusSeq) ? focusSeq : openSeq ?? lastSeq;
  const onRowKey = (e: ReactKeyboardEvent, i: number) => {
    // ⌘ の付いた打鍵はアプリ全体のもの（⌘← で戻るなど）なので、目次では使わない。
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const to = e.key === 'ArrowDown' || e.key === 'j' ? i + 1 : e.key === 'ArrowUp' || e.key === 'k' ? i - 1 : null;
    if (to !== null) {
      // 端で止まっても、矢印で一覧がスクロールしないように既定の動きは止める。
      e.preventDefault();
      // 折りたたんで出る途中の行（disabled）は飛ばす。
      const rowsNow = [...(listRef.current?.querySelectorAll<HTMLElement>('.turn-row:not(:disabled)') ?? [])];
      rowsNow[rowsNow.indexOf(e.currentTarget as HTMLElement) + (to - i)]?.focus();
      return;
    }
    // ボタンの既定の Enter はクリックを起こす。ここで開いて既定を止め、二重に出さない。
    if (e.key === 'Enter') { e.preventDefault(); open(i); }
  };

  return (
    <div className="turns">
      <div className="turns-head">
        <b>{t('session.toc.label')}</b>
        {props.count && <span ref={countRef} className="faint turns-count"><RollingText key={scope} text={t('session.toc.count', { n: `${props.count.n}${props.count.plus ? '+' : ''}` })} /></span>}
        {props.agentId && <><span className="faint">{t('session.toc.subagent', { id: props.agentId })}</span><button className="btn btn-sm" onClick={() => emit({ type: 'transcript.selectAgent', sessionId: props.sessionId, agentId: null })}>{t('session.toc.backToMain')}</button></>}
        {props.trail && <><span className="spacer" />{props.trail}</>}
      </div>
      <div ref={listRef} className="turns-list" onScroll={measureEnd}>
        {props.hasMore && <button className="btn turns-more" disabled={props.loading} onClick={() => (props.onLoadMore ? props.onLoadMore() : emit({ type: 'transcript.loadMore', sessionId: props.sessionId }))}><span ref={moreRef} className="turns-more-label">{moreLabel}</span></button>}
        {props.rows.length === 0 && props.pending && Array.from({ length: 6 }, (_, i) => <div key={`skel${i}`} className="turn-skel" style={{ width: `${70 + ((i * 37) % 30)}%` }} aria-hidden="true" />)}
        {entries.map(({ item: r, key, leaving }) => {
          const i = props.rows.indexOf(r);
          const isOpen = r.open && !leaving;
          const bodyItems = (items: TranscriptItem[]) => items.filter((it) => it.seq !== r.seq).map((it) => <div key={it.seq} className="tr-row">{renderItem(props.sessionId, it)}</div>);
          return (
            <div key={key} ref={(el) => { rowRef(key)(el); if (isOpen) openRef.current = el; }} className="turn" data-open={isOpen ? 'true' : undefined} data-busy={props.busySeq === r.seq ? 'true' : undefined} aria-hidden={leaving ? 'true' : undefined}>
              <button className="turn-row" aria-expanded={isOpen} title={r.text} tabIndex={!leaving && r.seq === stopSeq ? 0 : -1} disabled={leaving || (props.busySeq ?? null) !== null}
                onClick={() => open(i)} onFocus={() => setFocusSeq(r.seq)} onKeyDown={(e) => onRowKey(e, i)}>
                <span className="turn-when mono">{r.when}</span>
                <span className="turn-text">{firstLine(r.text)}</span>
                {r.tools > 0 && <span className="turn-tools mono">{r.tools}</span>}
              </button>
              {r.band.length > 0 && <div className="turn-band" aria-hidden="true">{r.band.map((k, j) => <i key={j} data-k={k} />)}</div>}
              {isOpen && (
                <div ref={bodyRef} className="turn-body">
                  {note && <div className="turn-note">{note}</div>}
                  {/* 指示そのものは行に出ているので、中身は返答から並べる。 */}
                  {bodyItems(props.openItems)}
                </div>
              )}
              {!isOpen && closing?.seq === r.seq && (
                <div ref={closingRef} className="turn-body" aria-hidden="true">{bodyItems(closing.items)}</div>
              )}
            </div>
          );
        })}
      </div>
      {showLatest && (
        <div className="turns-foot">
          <button className="btn" onClick={() => { if (props.onLatest) props.onLatest(); else emit({ type: 'turn.latest', sessionId: props.sessionId, runId: props.runId }); const el = listRef.current; if (el) el.scrollTop = el.scrollHeight; }}><Icon name="latest" />{t('session.toc.latest')}</button>
        </div>
      )}
    </div>
  );
}
