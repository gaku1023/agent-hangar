import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { AskCard } from './AskCard.tsx';
import { HeldReview } from './HeldReview.tsx';
import { GitChip } from './GitChip.tsx';
import { useEmit } from '../action/chain.tsx';
import type { BandAction, BandGroup, BandLead, BandRow, BandSection, HomeBandProps } from '../presenters/home.ts';
import { OverlapChip } from './OverlapPopover.tsx';
import { AgentIcon } from './primitives/AgentIcon.tsx';
import { CountChip } from './primitives/Chip.tsx';
import { useCopy } from './primitives/CommandLine.tsx';
import { Icon, type IconName } from './primitives/Icon.tsx';
import { useT } from './primitives/language.tsx';
import { collapseOut, fadeIn, fadeOut, growIn, motionOn, resizeFrom } from './primitives/motionKit.ts';
import { StatusDot } from './primitives/StatusDot.tsx';
import { useMotionList } from './primitives/useMotionList.ts';
import type { MenuAnchor, MenuCloseHow } from './primitives/MenuButton.tsx';
import { boxAnchor, pointAnchor, SessionMenuPop } from './sessionMenu.tsx';
import { usePresence } from './primitives/usePresence.ts';
import { TranslateSetup } from './TranslateSetup.tsx';
import type { TranslateSetupDto } from '@agent-hangar/shared';
import { setOrchestratorOpen } from './orchestratorOpen.ts';

/** 開いてから、遅れて届いた朝の群を受け付ける長さ（ms）。 */
const MORNING_SETTLE_MS = 3_000;

/**
 * ホームのバー（試作 B）。上の細いバーに件数の錠剤を並べ、押した群だけがバーの下に引き出しで開く。
 * 錠剤は groups の並びのまま出す。群を足す（確認の要約、未解決のプロジェクト）には、presentHomeBand の extra に群を渡すだけでよい。
 * 開いている群は View の中に持つ（設計書 4.4）。はじめは Presenter の morning（朝に開く群）で、あとは利用者が決める。
 * 開いて 3 秒の間は、錠剤に触れていなければ、遅れて届いた朝の群を開く（開いている群より並びで前の群のときだけ替える）。
 * 押した群が開き、開いている群をもう一度押すと閉じる。引き出しは 1 つずつしか開かない。
 * 0 件の群は薄いラベルにして押せない。件数が 0 になった群の引き出しは残さない。
 * searching の間は引き出しを閉じ、錠剤を件数だけのバッジにする（注記は添えない。押せない錠剤がそれを言う）。検索が終われば、元の開き方へ戻る。
 * どの群も 0 件のときは何も描かない。「実行中のセッションはありません」の 1 行は、画面の側が出す。
 * note はバーの右端に添える 1 行の注記で、画面が渡す（始める前の確認の要約など）。
 * 群が progress を持てば錠剤の横に進みの棒を、fold を持てば引き出しの末尾に折りたたんだ 1 行を出す（始める前の確認）。折りたたんだ行を押すと、済んだものの行が開く。
 * 動き（設計書「Home のバーと引き出し」）：引き出しは伸びて開き、折りたたんで閉じる（閉じる間は前の中身のまま、役も焦点も持たない）。
 * 群を替えたら、引き出しの高さを補間し、中身を --dur-fast で薄れから現す。引き出しの行は伸びて入り、折りたたんで出る。並びが替わったら滑らせず、上がった行に淡い黄の印を付ける。件数は回す。注記は薄く出入りする。
 */
export function HomeBand(props: HomeBandProps & { searching?: boolean; note?: string | null }) {
  const t = useT();
  const uid = useId();
  const pills = useRef(new Map<string, HTMLButtonElement | null>());
  const [open, setOpen] = useState<string | null>(props.morning);
  // 起動の直後は件数が数百 ms ずつ遅れて届き、最初の描画では朝の群が決まっていないことがある。
  // 開いてから MORNING_SETTLE_MS の間は、錠剤に触れていなければ、届いた朝の群を開く。開いている群があれば、並びでそれより前の群のときだけ替える
  // （後から届いた要対応が、先に届いたセットアップの確認より前に立つ。開いている群が 0 件になっても、後ろの群へは移らない）。
  // それより後に届いた群は開かない（読んでいる一覧を下へずらさない）。
  const mountedAt = useRef(Date.now());
  const touched = useRef(false);
  useEffect(() => {
    if (touched.current || props.morning === null) return;
    if (Date.now() - mountedAt.current > MORNING_SETTLE_MS) return;
    const at = (id: string | null) => props.groups.findIndex((g) => g.id === id);
    if (open !== null && at(open) !== -1 && at(props.morning) > at(open)) return;
    setOpen(props.morning);
  }, [props.morning]); // eslint-disable-line react-hooks/exhaustive-deps -- 朝の群が替わったときだけ見る
  const [foldOpen, setFoldOpen] = useState(false);
  const empty = props.groups.every((g) => g.count === 0);
  const searching = props.searching === true;
  const shown = empty || searching ? null : props.groups.find((g) => g.id === open && g.count > 0) ?? null;
  // 閉じる間も中身を読めるように、最後に開いていた群を控えておく。
  const lastShown = useRef(shown);
  if (shown) lastShown.current = shown;
  const drawer = usePresence<HTMLDivElement>(shown !== null, (el) => (motionOn(el) ? collapseOut(el) : null));
  const body = useRef<HTMLDivElement>(null);
  // 群を替える前の引き出しの高さ。錠剤を押した時点で測り、替えた描画で補間する。
  const switchFrom = useRef<number | null>(null);
  const wasOpen = useRef(shown !== null);
  useLayoutEffect(() => {
    const el = drawer.ref.current;
    if (el && shown && !wasOpen.current) growIn(el);
    else if (el && shown && switchFrom.current !== null) {
      resizeFrom(el, switchFrom.current);
      if (body.current) fadeIn(body.current, '--dur-fast');
    }
    switchFrom.current = null;
    wasOpen.current = shown !== null;
    // 開いている群が替わったときだけ動かす。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown?.id ?? null]);
  if (empty) return null;
  const drawerId = (g: BandGroup) => `${uid}-${g.id}`;
  const note = searching ? null : props.note ?? null;
  const d = shown ?? (drawer.mounted ? lastShown.current : null);
  const leaving = drawer.leaving;
  const pick = (g: BandGroup, expanded: boolean) => {
    touched.current = true;
    if (!expanded && shown && drawer.ref.current) switchFrom.current = drawer.ref.current.offsetHeight;
    setOpen(expanded ? null : g.id);
  };
  return (
    <section className="home-band" aria-label={t('home.band.label')}>
      <div className="band">
        {props.groups.map((g) => {
          const chip = { label: g.label, count: g.count, countText: g.countText, icon: g.icon, tone: g.tone, rolling: true, mark: g.mark ?? null } as const;
          // 検索の間と 0 件は、onClick を渡さず、読むだけのラベルにする。
          const bar = g.progress !== undefined ? <span className="band-prog" aria-hidden="true"><span style={{ width: `${g.progress}%` }} /></span> : null;
          if (searching || g.count === 0) return <Fragment key={g.id}><CountChip {...chip} />{bar}</Fragment>;
          const expanded = shown?.id === g.id;
          return (
            <Fragment key={g.id}>
              <CountChip {...chip} expanded={expanded} aria-controls={expanded ? drawerId(g) : undefined}
                ref={(el) => { pills.current.set(g.id, el); }}
                onClick={() => pick(g, expanded)} />
              {bar}
            </Fragment>
          );
        })}
        <BandNote text={note} />
      </div>
      {d && drawer.mounted && (
        // 閉じる間（leaving）は、見た目だけを残す。役も、焦点も、読み上げも持たせない。
        <div ref={drawer.ref} className="drawer" id={leaving ? undefined : drawerId(d)} data-group={d.id} role={leaving ? undefined : 'region'} aria-label={leaving ? undefined : d.label} aria-hidden={leaving ? true : undefined} inert={leaving || undefined}>
          <div ref={body} className="drawer-body">
            <div className="drawer-h">
              <b>{d.label}</b>
              {d.summary !== '' && <span className="faint">{d.summary}</span>}
              {d.headActions && d.headActions.length > 0 && (
                <span className="drawer-acts">
                  {d.headActions.map((a) => <BandButton key={a.id} action={a} />)}
                </span>
              )}
              {/* 閉じるのは記号だけにする。名前は読み上げとツールチップに残す。 */}
              <button type="button" className="drawer-close" aria-label={t('home.band.collapse')} title={t('home.band.collapse')} onClick={() => { touched.current = true; setOpen(null); pills.current.get(d.id)?.focus(); }}>
                <Icon name="chevronUp" />
              </button>
            </div>
            <BandRows rows={d.rows} scope={d.id} />
            {d.fold && (
              <>
                <button type="button" className="drawer-fold" aria-expanded={foldOpen} aria-controls={foldOpen ? `${drawerId(d)}-fold` : undefined} onClick={() => setFoldOpen(!foldOpen)}>
                  <Icon name="check" /><span>{d.fold.text}</span><Icon name={foldOpen ? 'chevronDown' : 'chevron'} />
                </button>
                {foldOpen && <BandRows rows={d.fold.rows} scope={`${d.id}:fold`} folded id={`${drawerId(d)}-fold`} />}
              </>
            )}
            {/* 最後に置く行（始める前の確認の「仕上げ」）。済んだものの折りたたみより後ろに置き、件数には数えない。 */}
            {d.tail && d.tail.length > 0 && <div className="drawer-tail"><BandRows rows={d.tail} scope={`${d.id}:tail`} /></div>}
          </div>
        </div>
      )}
    </section>
  );
}

/**
 * バーの右端の 1 行の注記。出るときは --dur-fast で薄れから現し、消えるときは薄れてから外す。文が替わったら、新しい文を薄れから現す。
 */
function BandNote(props: { text: string | null }) {
  const last = useRef(props.text);
  if (props.text !== null) last.current = props.text;
  const p = usePresence<HTMLSpanElement>(props.text !== null, (el) => (motionOn(el) ? fadeOut(el) : null));
  const prev = useRef(props.text);
  useLayoutEffect(() => {
    if (props.text !== null && props.text !== prev.current && p.ref.current) fadeIn(p.ref.current, '--dur-fast');
    prev.current = props.text;
    // 文が替わったときだけ動かす。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.text]);
  if (!p.mounted) return null;
  return <span ref={p.ref} className="band-text" aria-hidden={p.leaving ? true : undefined}>{props.text ?? last.current}</span>;
}

/**
 * 引き出しの行の並び。来た行は伸びて入り、解けた行は折りたたんで出る（useMotionList の grow）。
 * 並びが替わっても滑らせず、上がった行の地だけを淡い黄から薄れさせる（一覧の ⑤ の c と同じ。実行中の並びは数秒おきに替わるので、滑らせると目がうるさい）。
 * scope は群で、群を替えた描画は出入りに見せない。折りたたんで出る行は、役も焦点も持たない見た目だけにする。
 */
function BandRows(props: { rows: BandRow[]; scope: string; folded?: boolean; id?: string }) {
  const { list, ref } = useMotionList(props.rows, (r) => r.key, { enter: 'grow', flip: false, hitRisen: true, scope: props.scope });
  return (
    <ul className={props.folded ? 'drawer-list drawer-folded' : 'drawer-list'} id={props.id}>
      {list.map((e, i) => {
        // 小見出し（アカウント）は、区切りが前の行と替わったところに置く。
        const sec = e.item.section;
        const head = sec && (i === 0 || list[i - 1]!.item.section?.key !== sec.key) ? <BandSectionHead key={`sec:${sec.key}`} section={sec} /> : null;
        return <Fragment key={e.key}>{head}<BandRowView row={e.item} leaving={e.leaving} rowRef={ref(e.key)} /></Fragment>;
      })}
    </ul>
  );
}

/** 始める前の確認の印。色だけでなく形（✓、ⓘ、!、✗）でも分ける。 */
const CHECK_ICON: Record<'ok' | 'info' | 'soft' | 'ng', IconName> = { ok: 'ok', info: 'info', soft: 'alert', ng: 'ng' };

/** 行頭の印。 */
function Lead(props: { lead: BandLead }) {
  const l = props.lead;
  const t = useT();
  switch (l.kind) {
    case 'dot': return <StatusDot status={l.live} aside={l.aside} reason={l.reason ?? null} />;
    case 'tag': return l.tone === 'cand'
      ? <span className="home-cand">{l.text}</span>
      : <span className="return-when" data-due={l.tone === 'due' ? 'true' : undefined} title={l.title}>{l.text}</span>;
    case 'todo': return <span className="cand-mark" aria-hidden="true" />;
    case 'place': return <span className="place-mark" aria-hidden="true"><Icon name="folder" /></span>;
    case 'guide': return <span className="guide-mark" aria-hidden="true"><Icon name="agent" /></span>;
    case 'check': return <span className="ck-mark" data-tone={l.tone} role="img" aria-label={l.label}><Icon name={CHECK_ICON[l.tone]} /></span>;
    case 'ring': return <span className="int-ring" data-spin={l.spin ? 'true' : undefined} role="img" aria-label={l.label} />;
    case 'held': return <span className="held-mark" role="img" aria-label={t('home.held.region')} />;
    case 'orch': return <span className="orch-mark" aria-hidden="true"><Icon name="orchestrator" /></span>;
  }
}

/** 行と見出しのボタン。icon があれば絵だけを出し、読み上げの名前は ariaLabel のままにする。 */
function BandButton(props: { action: BandAction }) {
  const a = props.action;
  if (a.copyFeedback && a.send.type === 'clipboard.copy') return <BandCopyButton action={a} text={a.send.text} />;
  if (a.keep) return <BandKeepButton action={a} />;
  return <BandPlainButton action={a} />;
}

/** 「このまま」を送ってから、行が残っていればまた押せるようにするまでの長さ（送れなかったとき）。 */
const KEEP_RETRY_MS = 4000;

/** 仮に進んだ質問の「このまま」と「回答しない」。押すと塗りつぶし、行が消えるまで 2 度目は送らない。 */
function BandKeepButton(props: { action: BandAction }) {
  const emit = useEmit();
  const a = props.action;
  const [sent, setSent] = useState(false);
  useEffect(() => {
    if (!sent) return;
    const id = setTimeout(() => setSent(false), KEEP_RETRY_MS);
    return () => clearTimeout(id);
  }, [sent]);
  const press = () => {
    if (sent) return;
    setSent(true);
    emit(a.send);
  };
  return <button type="button" className={`btn btn-sm ${a.id === 'keep' ? 'held-keep' : 'held-skip'}`} data-sent={sent ? 'true' : undefined} aria-disabled={sent || undefined} aria-label={a.ariaLabel} onClick={press}>{a.id === 'keep' && <Icon name="check" />}{a.label}</button>;
}

const bandButtonClass = (a: BandAction) => `btn btn-sm${a.primary ? ' btn-primary' : ''}${a.ghost ? ' btn-ghost' : ''}${a.icon ? ' btn-icon' : ''}`;

/** コピーしたら COPIED_MS のあいだ「コピーしました」に替わるボタン（始める前の確認の「仕上げ」の行）。読み上げの名前は ariaLabel のまま。 */
function BandCopyButton(props: { action: BandAction; text: string }) {
  const t = useT();
  const a = props.action;
  const { copied, press } = useCopy(props.text);
  return (
    <button type="button" className={bandButtonClass(a)} data-copied={copied ? 'true' : undefined} aria-label={a.ariaLabel} disabled={a.disabled} onClick={press}>
      {copied ? t('common.button.copied') : a.label}
    </button>
  );
}

function BandPlainButton(props: { action: BandAction }) {
  const emit = useEmit();
  const a = props.action;
  const cls = bandButtonClass(a);
  return (
    <button type="button" className={cls} aria-label={a.ariaLabel} title={a.icon ? a.label : a.title} disabled={a.disabled} onClick={() => emit(a.send)}>
      {a.spin && <span className="btn-spin" aria-hidden="true" />}
      {a.icon ? <Icon name={a.icon} /> : a.label}
    </button>
  );
}

/** 引き出しの中の小見出し（中断の群のアカウント）。色の点、名前、5 時間の使用率、添える一言、ボタン（ログイン）。 */
function BandSectionHead(props: { section: BandSection }) {
  const s = props.section;
  return (
    <li className="crow-sec">
      <span className="sec-dot" style={{ background: s.color }} aria-hidden="true" />
      <b>{s.name}</b>
      {s.meter && (
        <span className="sec-meter" data-high={s.meter.high ? 'true' : undefined}>
          <span>{s.meter.label}</span>
          <span className="sec-bar" aria-hidden="true"><span style={{ width: `${Math.min(100, Math.max(0, s.meter.percent))}%` }} /></span>
        </span>
      )}
      {s.note && <span className="sec-note" data-tone={s.note.tone}>{s.note.text}</span>}
      {s.action && <BandButton action={s.action} />}
    </li>
  );
}

/**
 * 引き出しの 1 行。1 件を 1 行で読み、ボタンは右端に置く。
 * セッションの行（menu を持つ行）は、右クリックで押した点に、行の中の部品にフォーカスがあるときの . で行に、セッションのメニュー（1A）を出す。
 * 閉じたら（選んだとき、Esc のとき）、開く前にフォーカスのあった部品へ戻す。行が消えていれば戻す先は無い。
 */
function BandRowView(props: { row: BandRow; leaving?: boolean; rowRef?: (el: HTMLElement | null) => void }) {
  const emit = useEmit();
  const r = props.row;
  const open = r.open;
  const [menuAt, setMenuAt] = useState<MenuAnchor | null>(null);
  const [askOpen, setAskOpen] = useState(false);
  const back = useRef<HTMLElement | null>(null);
  const li = useRef<HTMLLIElement | null>(null);
  const setLi = (el: HTMLLIElement | null) => { li.current = el; props.rowRef?.(el); };
  const show = (at: MenuAnchor) => {
    back.current = document.activeElement instanceof HTMLElement && li.current?.contains(document.activeElement) ? document.activeElement : null;
    setMenuAt(at);
  };
  const closeMenu = (how: MenuCloseHow) => {
    setMenuAt(null);
    if (how !== 'outside') (back.current?.isConnected ? back.current : li.current?.querySelector<HTMLElement>('button'))?.focus();
  };
  const onKeyDown = (e: ReactKeyboardEvent<HTMLLIElement>) => {
    if (!r.menu || e.key !== '.' || e.metaKey || e.ctrlKey || e.altKey) return;
    // メニューの中の打鍵は、portal の中から React の木を伝ってここへ上がってくる。開き直さない。
    if ((e.target as HTMLElement).closest('input, textarea, [contenteditable="true"], [role="menu"]')) return;
    e.preventDefault();
    if (li.current) show(boxAnchor(li.current));
  };
  const onContextMenu = (e: ReactMouseEvent<HTMLLIElement>) => {
    // 開いたメニューは portal だが、React の右クリックは木を伝ってここへ上がってくる。メニューの中からのものは行の右クリックとして扱わない。
    if ((e.target as HTMLElement).closest('[role="menu"]')) return;
    e.preventDefault();
    show(pointAnchor(e.clientX, e.clientY));
  };
  return (
    <>
    <li ref={setLi} className="crow" data-k={r.tone ?? (r.lead.kind === 'check' ? 'check' : r.lead.kind === 'place' ? 'place' : r.lead.kind === 'guide' ? 'guide' : undefined)} aria-hidden={props.leaving ? true : undefined} inert={props.leaving || undefined}
      data-menu={menuAt ? 'true' : undefined}
      data-divider={r.divider ? 'true' : undefined}
      data-fail={r.failed ? 'true' : undefined}
      onContextMenu={r.menu && !props.leaving ? onContextMenu : undefined}
      onKeyDown={r.menu ? onKeyDown : undefined}>
      <Lead lead={r.lead} />
      {/* エージェントの絵（一覧の行と同じ 20px の枠）。出さないとき（agent が無い）は枠ごと置かない。 */}
      {r.agent !== undefined && <span className="c-agent" data-agent={r.agent ?? 'none'}>{r.agent && <AgentIcon kind={r.agent} />}</span>}
      {/* ラベル（「任意」、提案の出どころ）は名前の後ろに置く。名前がボタンの行では、ボタンの外に置いて読み上げの名前に混ぜない。 */}
      {r.opensOrchestrator
        ? <button type="button" className="c-name c-link" onClick={() => setOrchestratorOpen(true)}>{r.name}</button>
        : open
        ? <><button type="button" className="c-name c-link" onClick={() => emit(open)}>{r.name}</button>{r.badge && <span className="c-badge c-src">{r.badge}</span>}</>
        : <span className="c-name">{r.name}{r.badge && <span className="c-badge">{r.badge}</span>}</span>}
      {r.context !== null && <span className="c-proj">{r.context}</span>}
      {r.textHead && <span className="c-head" data-tone={r.textHead.tone}>{r.textHead.text}</span>}
      {r.lead.kind === 'check'
        // 確認の行は、説明を先に切り、命令（コピーする文）を残す。
        ? <span className="c-text"><span className="c-desc">{r.text}</span>{r.detail !== null && <i>{r.detail}</i>}</span>
        : r.ask
          // 許可待ちは、ツールのラベルと命令（等幅）を先に、Claude の説明を後ろに置く（試作の B1）。
          ? <span className="c-text"><span className="c-tool">{r.ask.tool}</span>{r.ask.input !== '' && <code className="c-cmd">{r.ask.input}</code>}{r.text !== '' && <span className="c-why">{r.text}</span>}</span>
          : r.answers
          ? <span className="c-text c-held"><span className="c-q">{r.text}</span><span className="c-answers">{r.answers.map((a, i) => <span key={i} className="c-ans" title={a}>{a}</span>)}</span></span>
          : <span className="c-text">{r.text}{r.text !== '' && r.detail !== null && '　'}{r.detail !== null && <i>{r.detail}</i>}</span>}
      <span className="c-end">
        {r.overlap && <OverlapChip overlap={r.overlap} name={r.name} />}
        {r.git && <GitChip id={r.git.id} chip={r.git.chip} />}
        {r.trail.map((x, i) => <span key={i} data-tone={x.tone}>{x.text}</span>)}
        {r.markRead && <MarkReadButton mark={r.markRead} />}
        {r.actions.map((a) => (a.reveal ? <RevealButton key={a.id} action={a} open={askOpen} onToggle={() => setAskOpen((v) => !v)} /> : <BandButton key={a.id} action={a} />))}
      </span>
      {menuAt && r.menu && !props.leaving && <SessionMenuPop menu={r.menu} at={menuAt} onClose={closeMenu} />}
    </li>
    {r.answerCard && !props.leaving && <RowAsk card={r.answerCard} open={askOpen} />}
    {r.heldCard && !props.leaving && <RowHeld card={r.heldCard} open={askOpen} />}
    {r.setupCard && !props.leaving && <RowSetup setup={r.setupCard} open={askOpen || r.setupCard.state !== 'none'} onClose={() => setAskOpen(false)} />}
    </>
  );
}

/** 未読の数の丸を兼ねる「既読にする」。行にホバーするか、フォーカスが来ると数が ✓ に替わる（styles/home.css）。 */
function MarkReadButton(props: { mark: NonNullable<BandRow['markRead']> }) {
  const emit = useEmit();
  const m = props.mark;
  return (
    <button type="button" className="c-read" aria-label={m.ariaLabel} title={m.label} onClick={() => emit(m.send)}>
      <span className="c-read-n">{m.count}</span>
      <Icon name="check" />
    </button>
  );
}

/** 「答える」。押すと行の下の確認を開閉する（端末は開かない）。 */
function RevealButton(props: { action: BandAction; open: boolean; onToggle: () => void }) {
  const a = props.action;
  return <button type="button" className={bandButtonClass(a)} aria-label={a.ariaLabel} aria-expanded={props.open} disabled={a.disabled} onClick={props.onToggle}>{a.label}</button>;
}

/** 行の下に開く、仮に進んだ質問の見直し。開閉の動きは RowAsk と同じ（growIn と collapseOut）。 */
function RowHeld(props: { card: NonNullable<BandRow['heldCard']>; open: boolean }) {
  const box = usePresence<HTMLLIElement>(props.open, (el) => collapseOut(el));
  const born = useRef(props.open);
  useLayoutEffect(() => {
    if (props.open && !born.current && box.ref.current) growIn(box.ref.current);
    born.current = props.open;
  }, [props.open]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!box.mounted) return null;
  return (
    <li ref={box.ref} className="crow-ask crow-held">
      <HeldReview card={props.card} />
    </li>
  );
}

/** 行の下に開く、Windows の翻訳の導入。 */
function RowSetup(props: { setup: TranslateSetupDto; open: boolean; onClose: () => void }) {
  const box = usePresence<HTMLLIElement>(props.open, (el) => collapseOut(el));
  const born = useRef(props.open);
  useLayoutEffect(() => {
    if (props.open && !born.current && box.ref.current) growIn(box.ref.current);
    born.current = props.open;
  }, [props.open]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!box.mounted) return null;
  return <li ref={box.ref} className="crow-setup"><TranslateSetup setup={props.setup} onClose={props.onClose} /></li>;
}

/** 行の下に開く確認。開くと growIn、閉じると collapseOut。選択肢は横並びの丸ボタン（styles/home.css）。 */
function RowAsk(props: { card: NonNullable<BandRow['answerCard']>; open: boolean }) {
  const emit = useEmit();
  const { card } = props;
  const box = usePresence<HTMLLIElement>(props.open, (el) => collapseOut(el));
  const born = useRef(props.open);
  useLayoutEffect(() => {
    if (props.open && !born.current && box.ref.current) growIn(box.ref.current);
    born.current = props.open;
  }, [props.open]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!box.mounted) return null;
  return (
    <li ref={box.ref} className="crow-ask">
      <AskCard row={card.row}
        onAnswer={(askId, keys, text) => emit({ type: 'ask.answer', sessionId: card.sessionId, askId, keys, ...(text ? { text } : {}) })}
        onOpenTerminal={() => emit({ type: 'session.open', id: card.sessionId, focus: 'terminal' })} />
    </li>
  );
}
