import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { PEER_CHAT_MIN_WORKER_COMPAT } from '@agent-hangar/shared';
import { useBackgroundEmit, useEmit } from '../action/chain.tsx';
import type { SessionAction, SessionActionId, SessionProps } from '../presenters/session.ts';
import { EndedAgentLine, EndedFacts } from './EndedFacts.tsx';
import { InvestigateButton } from './InvestigateButton.tsx';
import { NowCard } from './NowCard.tsx';
import { PageHeading } from './PageHeading.tsx';
import { PeerChatPane, usePeerChatWatch } from './PeerChatPane.tsx';
import { PaneHeader, type PaneView } from './PaneHeader.tsx';
import { SessionBadges } from './SessionBadges.tsx';
import { StatusDot } from './primitives/StatusDot.tsx';
import { SummaryCard } from './SummaryCard.tsx';
import { ToggleChip } from './primitives/Chip.tsx';
import { Icon, type IconName } from './primitives/Icon.tsx';
import { useT } from './primitives/language.tsx';
import { ariaKeyShortcuts, keyLabel } from '../keys.ts';
import { Listbox } from './primitives/Listbox.tsx';
import { MenuButton, type MenuItem } from './primitives/MenuButton.tsx';
import { PANE_SHAPE, playPaneMotion } from './primitives/paneMotion.ts';
import { InfoPopover, type PopoverRow } from './primitives/Popover.tsx';
import { GitUnsafeNote } from './GitUnsafeNote.tsx';
import { Segmented } from './primitives/Segmented.tsx';
import { StatusSelect } from './primitives/StatusSelect.tsx';
import { usePresence } from './primitives/usePresence.ts';
import { collapseOut } from './primitives/motionKit.ts';
import { useLate } from './useLate.ts';
import { SpawnedFrom, SpawnedPills } from './SpawnedLinks.tsx';
import { SplitPane } from './SplitPane.tsx';
import { TabStrip } from './TabStrip.tsx';
import { TerminalHostContext, TerminalPane } from './TerminalPane.tsx';
import { remoteBusy } from '../presenters/remoteShell.ts';
import { TocPane, TocToggle } from './TocPane.tsx';
import { Transcript } from './Transcript.tsx';
import { TurnIndex } from './TurnIndex.tsx';
import { useNarrow } from './useNarrow.ts';
import { newPrepKey } from '../lib/prepKey.ts';
import { LocalPathSessionContext } from './primitives/Markdown.tsx';

const ACTION_ICON: Record<SessionActionId, IconName> = {
  tryNow: 'play', openEditor: 'openEditor', resume: 'resume', resumeHere: 'resumeHere', openTerminal: 'openTerminal',
  attach: 'shell', adopt: 'resumeHere', regenerate: 'rebuild', promote: 'promote', copyAddress: 'copy', copyId: 'copy', stop: 'stop',
};

/**
 * セッション画面（設計は docs/superpowers/specs/2026-10-09-stage4-screens-design.md の 2.3、試作は 2026-10-09-session-screen/options.html の C）。
 * 上から、見出しの段（点、名前、ロックのバッジ、要約の 1 文、ステータス、主の操作、「…」、(i)）、実行中ならタブの列、そして残りの高さを全部使う本体を置く。
 * 本体は左に主役（実行中はターミナル、終わった後はトランスクリプト）、右に 240px の列を置く。
 * 実行中は、右の列の上に現在のカード（NowCard）、その下に目次を積む。
 * 終わった後は、見出しの下に事実の小さい 1 行（EndedFacts）を置き、右の列は書かれた要約があれば要約のカード（SummaryCard）、その下に目次を積む（2026-10-16 の試作の H1 と S5）。
 * ターンが少なく要約のカードも無い終わった会話は、右の列をはじめ折りたたむ（presenters の tocFolds。開閉は presenter が transcriptOpen に入れて渡す）。
 * 右の列はカードも目次もひとまとめに、⌘J と列の右上のボタンで折りたためる。折りたたむと列が 0px になり、本文（ターミナル）が右端まで広がる。
 * 折りたたむボタンは、タブの列のある画面では右の列の頭の行（タブの列と同じ高さ、2026-10-12 の試作の A）の右端に、タブの列の無い画面では目次の見出しの行の右端に置く。
 * 折りたたむと、同じ右上の場所に、タブの列（終わった後は切り替えの行）の「目次 N」のバッジが出る。開閉はセッションごとに覚える（sessionView.transcriptOpen）。
 * ウィンドウが狭いとき（useNarrow）は、右の列を持たず、バッジを押すとカードと目次が上に重なって開く（上乗せの頭の行がバッジの場所を覆う）。
 */
export function SessionScreen(props: SessionProps & { variant?: 'pane'; pane?: PaneView }) {
  // variant="pane" は画面の分割の 1 区画。大きな見出しの代わりに PaneHeader を出し、右パネルはペインの toc に従う（PaneWorkspace が渡す）。
  const pv = props.variant === 'pane' ? props.pane ?? null : null;
  const emit = useEmit();
  const t = useT();
  const termHost = useContext(TerminalHostContext);
  const reasonId = useId();
  const deviceId = useId();
  // 狭いペイン（tiny）で、⋯ の「詳しく」から ⓘ の面を開く合図。増えるたびに ⓘ の面を開いた状態で作り直す。
  const [infoNonce, setInfoNonce] = useState(0);
  // 目次の開閉。狭いウィンドウでは列にせず、バッジから開く上乗せ（drawer）にする。はじめは閉じている。
  // フックなので、下の早い return より前に置く。
  // ペインの中はウィンドウの幅ではなくペインの toc で開閉する。狭いウィンドウの上乗せ（drawer）は使わない。
  const narrow = useNarrow() && !pv;
  const [drawer, setDrawer] = useState(false);
  // 見ている間に動いていた会話か。終わった画面の 1 行（E1）は、見ている間に終わったときだけ伸ばして入れ、開いたときにもう終わっていた会話では動かさない。
  const seenAlive = useRef<string | null>(null);
  if (props.run?.alive === true || props.live !== null) seenAlive.current = props.id;
  // 開いているセッションの git を取ってもらい（git の表示）、(i) の「このセッションの変更」のために差分の一覧も読む。
  // 作業ツリーの件数が替わったら、一覧も読み直す。
  const gitCount = props.git?.chip?.count ?? null;
  const bg = useBackgroundEmit();
  useEffect(() => {
    // 分割では複数のセッションを同時に見るので、ペインごとに鍵を分ける（同じ鍵だと後の 1 つが前を上書きする）。
    const key = pv ? `session:${pv.id}` : 'session';
    bg({ type: 'git.watch', key, sessionIds: [props.id] });
    return () => bg({ type: 'git.watch', key, sessionIds: [] });
  }, [bg, props.id, pv?.id]);
  const hasGit = props.git != null;
  // ほかの PC の Claude Code の会話は、チャットの形で見て続ける（監視は、この画面が開いている間だけ）。
  usePeerChatWatch(props.id, props.peerChat?.watch === true);
  useEffect(() => { if (hasGit) bg({ type: 'git.changes.load', sessionId: props.id }); }, [bg, props.id, gitCount, hasGit]);
  const tocOpen = pv ? pv.toc : narrow ? drawer : props.transcriptOpen;
  // 現在のカードは生きた run があるときだけ。カードは目次と同じ右の列に入っていて、列ごと折りたたまれる。
  const hasCard = props.strip !== null && props.run?.alive === true;
  // ⌘J（transcript.toggle）は、狭いウィンドウでは上乗せの開閉にする。セッションが替わった描画は切り替えなので、開閉とは見なさない。
  const seen = useRef({ id: props.id, open: props.transcriptOpen });
  useEffect(() => {
    const was = seen.current;
    seen.current = { id: props.id, open: props.transcriptOpen };
    if (was.id !== props.id) { setDrawer(false); return; }
    if (was.open !== props.transcriptOpen && narrow) setDrawer((d) => !d);
  }, [props.id, props.transcriptOpen, narrow]);
  // 右の列の開閉。閉じる動きが終わるまで中身を描き続け、開いたら滑らせて広げる。
  // 開閉はセッションごとに覚えているので、別のセッションへ替えると開閉も替わることがある。それは切り替えなので動かさず、すぐその形にする。
  // 最後に描き終えたセッションを覚えておき、替わった描画では開く動きも閉じる動きも出さない。
  const boxRef = useRef<HTMLDivElement>(null);
  const paneSession = useRef(props.id);
  const pane = usePresence<HTMLElement>(tocOpen, (inner) => (!narrow && paneSession.current === props.id && boxRef.current ? playPaneMotion(boxRef.current, PANE_SHAPE.toc.open, inner, false) : null));
  const oneLinerLate = useLate(props.id, props.oneLiner ?? '');
  const paneFirst = useRef(true);
  useLayoutEffect(() => {
    if (paneFirst.current) { paneFirst.current = false; return; }
    if (paneSession.current !== props.id) return;
    if (!narrow && tocOpen && boxRef.current) void playPaneMotion(boxRef.current, PANE_SHAPE.toc.closed, pane.ref.current, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tocOpen]);
  // 上の 2 つ（usePresence の中のものも含む）が今の描画を見終えてから、描き終えたセッションを書き換える。
  useLayoutEffect(() => { paneSession.current = props.id; });
  if (props.notFound) return <div className="screen"><div className="empty">{t('session.error.notFound')}</div></div>;
  // run は知っているのに、そのセッションの情報がまだ到着していない状態。
  if (props.loadingSession) return <div className="screen"><div className="empty">{t('session.screen.loading')}</div></div>;
  const id = props.id;
  const run = props.run;

  const act = (a: SessionActionId) => {
    switch (a) {
      // ホームの行と同じ送信。行き先（最後に動いた PC かこの PC）はサーバが決め、結果は右下の通知カードに出る。
      case 'tryNow': emit({ type: 'session.tryNow', id }); return;
      case 'openEditor': emit({ type: 'session.openEditor', sessionId: id }); return;
      // 鍵は opencode の接続先の準備の進みを右下の通知カードで受けるため。準備の無い再開では何も到着しない。
      case 'resume': emit({ type: 'session.resume', id, prepKey: newPrepKey() }); return;
      // 確認の 1 枚（前の PC とこの PC）を出してから写す。確認に出すものは Mediator が取りに行く。
      // この PC にプロジェクトのフォルダが無ければ、先に場所の指定を開く（押せないまま止めない）。
      case 'resumeHere': emit(props.noRoot ? { type: 'project.resolve.open', id: props.noRoot.projectId } : { type: 'session.resumeHere.open', id }); return;
      case 'openTerminal': if (run) emit({ type: 'session.openTerminalApp', runId: run.id, tabId: props.selectedTab ?? undefined }); return;
      // hangar の外で動いているあいだは本文しか見せられない。
      // 引き取りは外のターミナルの claude を終わらせるので、Mediator が確認に回す。
      case 'attach': emit({ type: 'session.attach', id }); return;
      case 'adopt': emit({ type: 'session.adopt', id }); return;
      case 'regenerate': emit({ type: 'summary.regenerate', sessionId: id }); return;
      case 'promote': emit({ type: 'session.promote.open', id }); return;
      case 'copyAddress': emit({ type: 'session.copyAddress', id }); return;
      case 'copyId': emit({ type: 'session.copyId', id }); return;
      // 停止は取り消せない。
      // 作業中か、シェルタブを巻き込むときは Mediator が先に確認を出す。
      case 'stop': if (run) emit({ type: 'session.kill', runId: run.id, working: props.live === 'busy' || props.live === 'waiting', aside: props.aside, shellTabs: props.tabs.filter((t) => t.kind === 'shell').length }); return;
    }
  };
  const item = (a: SessionAction): MenuItem => ({ key: a.id, label: a.label, icon: ACTION_ICON[a.id], note: a.note, title: a.title ?? null, disabled: a.disabled, danger: a.danger, onSelect: () => act(a.id) });
  const primary = props.actions.primary;
  // 行の操作（差分の一覧など）はダイアログを開くので、先に (i) の面を閉じる（ダイアログの上に面を残さない）。
  const detailRows = (api: { close: () => void }): PopoverRow[] => props.details.map((d) => ({
    name: d.name,
    value: (
      <>
        {d.dot && <span className="st-dot" style={{ color: d.dot }} aria-hidden="true" />}{d.link ? <span className="detail-value" title={d.value}>{d.value}</span> : d.value}
        {d.note && <span className="faint detail-note"> {d.note}</span>}
        {d.link && <> <button type="button" className="btn-link" onClick={() => { api.close(); emit(d.link!.send); }}>{d.link.label}</button></>}
      </>
    ),
    mono: d.mono,
  }));

  // この PC にプロジェクトのフォルダが無いほかの PC の会話。「この PC で再開」を押せない理由を見出しの下に常に出し、同じ行に場所の指定を置く（試作の 1a）。
  const noRoot = props.noRoot ?? null;
  const noRootLine = noRoot ? (
    <div className="session-reason" role="note">
      <Icon name="info" /><span>{noRoot.reason}</span>
      <button type="button" className="btn-link" onClick={() => emit({ type: 'project.resolve.open', id: noRoot.projectId })}>{t('session.action.setLocation')}</button>
    </div>
  ) : null;
  // ほかの PC に引き継がれたことを、見出しの下の灰色の 1 行で伝える（D1）。自分で奪った操作の裏側なので、知らせの通知カードは出さない。
  const takenOverLine = props.takenOver ? (
    <div className="session-reason" role="note">
      <Icon name="info" /><span>{props.takenOver}</span>
    </div>
  ) : null;
  // 終わった画面の事実の 1 行（H1）。押せない理由の行があれば、その下に並べる。
  // 状態は見出しのステータス（4A）が持つので、ステータスのある間は 1 行の側にステータスを出さない（二重に出さない）。
  const statusPick = props.statusPick ?? null;
  const facts = props.lead ? <EndedFacts sessionId={id} {...props.lead} git={props.git} statusInHeading={statusPick !== null} /> : null;
  // ステータスで選んだ状態。Active は状態を外し、Paused は戻る日を決めるダイアログを開く（その場では付けない）。
  // Paused のときに Paused を選び直したときも、戻る日を決め直せるようにダイアログを開く。
  const setStatus = (status: NonNullable<typeof statusPick>['value']) => {
    if (status === 'paused') emit({ type: 'session.pause.open', id, from: 'menu' });
    else emit({ type: 'session.state.set', id, status: status === 'active' ? null : status });
  };
  // 自動で付いた Done と、付けた後に開き直して動いたままの Done・Archived も、選び直しで送る（canSetAgain）。
  const reselectStatus = (status: NonNullable<typeof statusPick>['value']) => { if (status === 'paused' || statusPick?.again) setStatus(status); };
  // 要約のカード（S5）。書かれた要約か、作成中と失敗の知らせがあるときだけ描く（SummaryCard が自分で決める）。
  const summaryCard = props.lead ? <SummaryCard sessionId={id} {...props.lead} ctx={props.ctx ?? null} /> : null;
  // 見出しの下の押せない理由の行など。大きな見出しの below と同じものを、ペインの見出しの下にも出す。
  // クラウドの Worker が古くて監視できず、ほかの PC の会話が読み取り専用のままのとき。直す入口を同じ行に置く。
  const workerLine = props.peerChat?.workerOutdated ? (
    <div className="session-reason" role="note">
      <Icon name="info" /><span>{t('peerChat.readOnly.workerOutdated')}</span>
      <InvestigateButton ctx={{ op: 'workerOutdated', message: t('peerChat.readOnly.workerOutdated'), worker: { feature: 'peerChat', need: PEER_CHAT_MIN_WORKER_COMPAT } }} />
    </div>
  ) : null;
  const belowLines = <><SpawnedPills sessionId={id} kids={props.spawned} />{facts}{noRootLine}{takenOverLine}{workerLine}</>;
  // 押せない主の操作は、乗せても読み上げでも理由が分かるように、disabled ではなく aria-disabled にする。
  // 今すぐ試すがほかの PC で再開するときは、行き先の PC のバッジをボタンの左に付けて一つの塊にする（試作 paused-try-now v3 の H）。
  const tryDevice = primary.id === 'tryNow' ? primary.device ?? null : null;
  const primaryButton = (
    <span className="primary-unit">
      <TryNowDevice device={tryDevice} id={deviceId} />
      <button type="button" className="btn btn-primary" aria-disabled={primary.disabled ? 'true' : undefined} title={primary.disabled ?? primary.note ?? primary.title ?? undefined}
        aria-describedby={[primary.disabled ? reasonId : '', tryDevice ? deviceId : ''].filter(Boolean).join(' ') || undefined} onClick={() => { if (!primary.disabled) act(primary.id); }}>
        {primary.spin ? <span className="btn-spin" aria-hidden="true" /> : <Icon name={ACTION_ICON[primary.id]} />}{!pv?.tight && <span className="btn-label">{primary.label}</span>}
      </button>
      {primary.disabled && <span id={reasonId} className="sr-only">{primary.disabled}</span>}
    </span>
  );
  const statusNode = statusPick ? <StatusSelect label={t('session.screen.status')} value={statusPick.value} auto={statusPick.auto} title={statusPick.title} onChange={setStatus} onReselect={reselectStatus} isolate={false} /> : null;
  const paneHeader = pv ? (
    <>
      <PaneHeader pane={pv} title={props.name} project={props.parent?.label ?? null} lead={<StatusDot status={props.live} aside={props.aside} reason={props.reason ?? null} />} badges={<SessionBadges badges={props.badges} />}
        oneLiner={props.oneLiner} status={statusNode}
        primary={pv.tiny ? null : primaryButton}
        // tiny では主の操作を ⋯ の中の先頭へ移す。ⓘ は細くて入れる所が無いので出さない。
        // 試作どおり、主の操作の次に「詳細（ID、モデル、ブランチ）」を置き、押すとそのペインの ⓘ と同じ中身を出す。
        menu={pv.tiny ? [item(primary), { key: 'details', label: t('pane.menu.details'), icon: 'info', onSelect: () => setInfoNonce((n) => n + 1) }, ...props.actions.menu.map(item)] : props.actions.menu.map(item)}
        info={pv.tiny ? (infoNonce > 0 ? <span className="pane-head-anchor"><InfoPopover key={infoNonce} defaultOpen rows={detailRows} width={360}>{props.gitFix ? <GitUnsafeNote command={props.gitFix} /> : null}</InfoPopover></span> : null) : <InfoPopover rows={detailRows} width={360}>{props.gitFix ? <GitUnsafeNote command={props.gitFix} /> : null}</InfoPopover>}
        sessionId={id} sessionStatus={statusPick && statusPick.value !== 'active' ? statusPick.value : null} statusAgain={statusPick?.again} />
      {(facts || noRoot || props.takenOver || props.spawnedFrom || (props.spawned?.length ?? 0) > 0) && <div className="pane-below"><SpawnedFrom from={props.spawnedFrom} />{belowLines}</div>}
    </>
  ) : null;
  const header = paneHeader ?? (
    // 見出しの行。
    // 一覧の行や Home のカードから開くと、その行がここへ広がる（runtime/present.ts が data-morph-hero を探す）。
    // 名前は見出しにだけ出し、要約の題は出さない（C1）。
    // 名前の横に、他の PC で実行中のバッジ（操作できない理由なので隠さない）。右端の (i) に、毎回は見ない属性を入れる。
    // 操作は状態に合う 1 つだけを主にし、残りは「…」に入れる（A1）。
    <PageHeading title={props.name} parent={props.parent} lead={<StatusDot status={props.live} aside={props.aside} reason={props.reason ?? null} />} titleClassName="session-name" rowClassName="session-hero" hero={id} below={belowLines} origin={<SpawnedFrom from={props.spawnedFrom} />}>
      <SessionBadges badges={props.badges} />
      {props.oneLiner ? <span key={props.oneLiner} className="session-oneliner" data-late={oneLinerLate ? 'true' : undefined} title={props.oneLiner}>{props.oneLiner}</span> : <span className="spacer" />}
      {/* ステータス（4A）。操作の並びの先頭、主の操作の左に置く。見た目と一言はプロジェクト画面のステータスと同じ。 */}
      {statusNode}
      {primaryButton}
      <MenuButton label={t('session.screen.moreActions')} items={props.actions.menu.map(item)} />
      <InfoPopover rows={detailRows} width={360}>{props.gitFix ? <GitUnsafeNote command={props.gitFix} /> : null}</InfoPopover>
    </PageHeading>
  );

  // 目次の数。見出しと同じ数（props.turnCount）で、到着するまでは数を添えない。
  const tocCount = props.turnCount ? `${props.turnCount.n}${props.turnCount.plus ? '+' : ''}` : null;
  const toggleToc = () => (pv ? emit({ type: 'pane.toc', pane: pv.id }) : narrow ? setDrawer((d) => !d) : emit({ type: 'transcript.toggle' }));
  // タブの列があるか（生きた run か、終わった run のタブを見ている）。あれば本体の 1 行目に入れ、右の列はその行から始める。
  const withStrip = Boolean(run && props.selectedTab);
  // 閉じている間は、タブの列（終わった後は切り替えの行）の右端に「目次 N」のバッジを置く。開いている間は、同じ右上の TocToggle を使う。
  // 現在のカードも中に折りたたまれているので、カードのある間はその状態の点を添える。
  const opener = (
    <button type="button" className="btn btn-sm tab-pane-open" aria-expanded="false" aria-keyshortcuts={ariaKeyShortcuts('transcript.toggle')} title={t('session.toc.shortcut')} onClick={toggleToc}>
      {hasCard && props.strip && <span className="live-dot" data-tone={props.strip.tone} aria-hidden="true" />}
      <Icon name="paneOpen" /><span>{tocCount === null ? t('session.toc.label') : t('session.toc.opener', { n: tocCount })}</span>{!narrow && <kbd className="mono">{keyLabel('⌘J')}</kbd>}
    </button>
  );
  // 右の列（折りたためる器）。実行中は上に現在のカード、下に目次（TurnIndex）。終わった後は目次だけを、同じ場所に置く。
  // タブの列のある画面では、列の上端にタブの列と同じ高さの頭の行を置き、右端に折りたたむボタンを置く（カードにも目次にも属さない）。
  const toggle = <TocToggle open onToggle={toggleToc} />;
  const toc = (
    <div className="toc-slot" data-collapsed={tocOpen ? undefined : 'true'} data-leaving={pane.leaving ? 'true' : undefined} data-drawer={narrow ? 'true' : undefined}>
      {pane.mounted && (
        <div ref={(el) => { pane.ref.current = el; }} className="toc-slot-inner">
          {withStrip && <div className="toc-slot-head">{!narrow && <kbd className="mono">{keyLabel('⌘J')}</kbd>}{toggle}</div>}
          {/* 現在のカードはタブにもターミナルにもくっつけず、右の列の上に置く（中身はセッションのもので、タブを替えても変わらない）。 */}
          {hasCard && props.strip && <NowCard sessionId={id} {...props.strip} ctx={props.ctx ?? null} overlap={props.overlap ?? null} git={props.git} />}
          {/* 終わった画面の要約のカードも、同じ場所（目次の上）に置き、目次といっしょに折りたたむ。 */}
          {!hasCard && summaryCard}
          <TocPane>
            <TurnIndex sessionId={id} runId={run?.alive && props.promptJump ? run.id : null} rows={props.turnRows} complete={props.turnsComplete} openItems={props.openTurnItems} turnJump={props.turnJump} hasMore={props.hasMore} loading={props.loadingOlder} count={props.turnCount} pending={props.turnsPending} agentId={props.agentId} trail={withStrip ? undefined : toggle} />
          </TocPane>
        </div>
      )}
    </div>
  );
  const bodyStyle = narrow ? undefined : { gridTemplateColumns: tocOpen ? PANE_SHAPE.toc.open.cols : PANE_SHAPE.toc.closed.cols, columnGap: tocOpen ? undefined : PANE_SHAPE.toc.closed.gap };

  // 本文が消えた会話は、会話の欄も目次も持たない。
  // 右の欄が無いので、残っている要約を本文の場所に出す（土台の要約も、残った手がかりとして出す）。
  if (props.gone) {
    return (
      <div className="screen session-screen" data-variant={pv ? 'pane' : undefined}>
        {header}
        <div className="session-body" data-gone="true">
          <div className="gone-note" role="note">
            {props.gone.note}
            {props.gone.canExtend && <> <button type="button" className="btn-link" onClick={() => emit({ type: 'retention.edit', days: props.gone!.extendTo, from: 'session' })}>{t('session.screen.extendRetention')}</button></>}
          </div>
          {props.lead && (props.lead.summary || props.lead.notice) && summaryCard}
        </div>
      </div>
    );
  }

  if (run && props.selectedTab) {
    // 案内と transcript のバナーは Claude のタブにだけ出す。
    // 分割で 2 つ並ぶときも、シェルの側には出さない。
    const terminal = (tabId: string) => {
      const agentTab = tabId === run.id;
      // 終わった run は、タブの印と再開のボタンが見せるので、案内では言い直さない。
      const hint = agentTab && props.trustHint ? t('session.screen.trustHint') : null;
      const transcript = agentTab && run.alive && props.transcriptBand ? { when: props.transcriptBand.when, onLatest: () => emit({ type: 'turn.latest', sessionId: id, runId: run.id }) } : null;
      return <TerminalPane key={tabId} tabId={tabId} hint={hint} live={props.live} aside={props.aside} reason={props.reason ?? null} agent={agentTab} transcript={transcript} peer={agentTab ? props.peerOrigin ?? null : null} onPeerRush={() => emit({ type: 'peerQueue.rush', sessionId: id })} replies={agentTab && run.alive ? props.termReplies ?? null : null} fields={agentTab && run.alive ? props.termFields ?? null : null} />;
    };
    // 分割は .c-main の中でさらに 2 列に割る。高さは .c-main から 100% で伝わる。
    const terminals = props.split ? <SplitPane left={terminal(props.split.left)} right={terminal(props.split.right)} /> : terminal(props.selectedTab);
    return (
      <div className="screen session-screen" data-variant={pv ? 'pane' : undefined}>
        {header}
        {/* 右は会話の全文ではなくターンの目次にする。
            全文は左のターミナルと重なるので、押したターンだけを開き、左もそこへ跳ばす。
            .c-body は縦の flex でウィンドウの残りの高さを全部受け取る（session.css）。
            タブの列は本体の 1 行目に入れ、右の列はその行から下端までを占める。列の頭の折りたたむボタンと、折りたたんだ後の「目次 N」が同じ右上に来る。 */}
        <div ref={boxRef} className="c-body" data-strip="true" data-folded={tocOpen ? undefined : 'true'} data-narrow={narrow ? 'true' : undefined} style={bodyStyle}>
          <TabStrip sessionId={id} tabs={props.tabs} canAdd={run.alive} canSplit={props.canSplit} split={props.split !== null} trailing={tocOpen || pv ? null : opener} />
          <div className="c-main">{terminals}</div>
          {toc}
        </div>
      </div>
    );
  }

  // サブエージェントは、メイン会話と 3 つまでならタブバーに並べ、それより多ければ一覧にする。
  // タブバーが横にあふれないようにするため。
  const agentOptions = [{ value: '', label: t('session.screen.mainConversation') }, ...props.subagents.map((a) => ({ value: a, label: a }))];
  const selectAgent = (v: string) => emit({ type: 'transcript.selectAgent', sessionId: id, agentId: v || null });
  const toggles = (
    <div className="transcript-toggles">
      <ToggleChip label={t('session.screen.thinkingLabel')} text={t('session.screen.thinkingText')} icon="thinking" pressed={props.showThinking} onChange={(show) => emit({ type: 'transcript.showThinking', sessionId: id, show })} />
      <ToggleChip label={t('session.transcript.rawToggleLabel')} text={t('session.transcript.rawToggle')} icon="rawLog" pressed={props.showRaw} onChange={(show) => emit({ type: 'transcript.showRaw', sessionId: id, show })} />
      {props.subagents.length > 0 && <span className="transcript-toggles-sep" aria-hidden="true" />}
      {props.subagents.length > 0 && (props.subagents.length <= 3
        ? <Segmented label={t('session.screen.subagents')} value={props.agentId ?? ''} options={agentOptions.map((o) => (o.value ? { ...o, lead: <Icon name="agent" /> } : o))} onChange={selectAgent} />
        : <Listbox label={t('session.screen.subagents')} value={props.agentId ?? ''} options={agentOptions.map((o) => (o.value ? { ...o, label: t('session.toc.subagent', { id: o.value }), icon: 'agent' as const } : o))} onChange={selectAgent} faceClassName="listbox-face listbox-pill" minWidth={260} />)}
      <span className="spacer" /><span className="faint mono">{props.loaded} / {props.total}</span>
      {/* 目次は閉じている間だけ、ここに「目次 N」のバッジを置く（⌘J でも開閉できる）。 */}
      {props.hasTranscript && !tocOpen && !pv && opener}
    </div>
  );
  // 続けて呼んだツールは 1 行にまとめる（T1）。詳細表示の間は、今までどおり 1 件ずつにする。
  // 本文のローカルのパスは、この PC に記録のある会話だけリンクにする（別の PC の会話のパスは、その PC のもの）。
  const transcript = (
    <LocalPathSessionContext.Provider value={props.remoteOnly ? null : id}>
      <Transcript sessionId={id} items={props.items} hasMore={props.hasMore} loading={props.loading} follow={props.follow} live={props.live !== null} remaining={Math.max(props.total - props.loaded, 0)} jump={props.jump} hasNewer={props.hasNewer} groupTools={!props.showRaw} />
    </LocalPathSessionContext.Provider>
  );

  // ほかの PC の Claude Code の会話は、読み取り専用のトランスクリプトの代わりにチャットを出す。
  // 元の PC が現在のカードの材料を送ってきたときは、この PC の会話と同じ右の欄（折りたためる器）にカードを置く。
  // 目次も、元の PC が全ターンの数（turnCount）を送ってきたときだけ、カードの下に置く（行は元の PC の turns から写す）。カードが無い間（入力待ち、終わった画面）は目次だけ。
  // カードも目次も無い間（古い接続先、止まった会話）は右の欄を出さず、本文が全幅のままである。
  // 読み込み中と見続けられなかったとき（view が無い間）は、今までのトランスクリプトのままにする。
  if (props.peerChat?.view) {
    const peerCard = props.peerChat.card ?? null;
    const peerToc = props.peerChat.toc ?? null;
    const peerSide = peerCard !== null || peerToc !== null;
    // 折りたたんでいる間は、状態の行の右端に開くボタンを置く（丸はカードの状態の色）。分割のペインは見出しの側が開閉を持つ。
    const peerOpener = peerSide && !tocOpen && !pv ? (
      <button type="button" className="btn btn-sm tab-pane-open" aria-expanded="false" aria-keyshortcuts={ariaKeyShortcuts('transcript.toggle')} aria-label={t('session.toc.shortcut')} title={t('session.toc.shortcut')} onClick={toggleToc}>
        {peerCard && <span className="live-dot" data-tone={peerCard.tone} aria-hidden="true" />}
        <Icon name="paneOpen" />{!narrow && <kbd className="mono">{keyLabel('⌘J')}</kbd>}
      </button>
    ) : null;
    const peerSlot = peerSide ? (
      <div className="toc-slot" data-collapsed={tocOpen ? undefined : 'true'} data-leaving={pane.leaving ? 'true' : undefined} data-drawer={narrow ? 'true' : undefined}>
        {pane.mounted && (
          <div ref={(el) => { pane.ref.current = el; }} className="toc-slot-inner">
            <div className="toc-slot-head">{!narrow && <kbd className="mono">{keyLabel('⌘J')}</kbd>}{toggle}</div>
            {/* context の量は、この PC の会話と同じくカードの状態の行の右端に出す（チャットの状態の行からは外す）。 */}
            {peerCard && <NowCard sessionId={id} {...peerCard} ctx={props.peerChat.view.ctx ?? null} readOnly />}
            {peerToc && (
              <TocPane>
                <TurnIndex sessionId={id} runId={null} rows={peerToc.rows} complete openItems={[]} turnJump={null} hasMore={peerToc.hasMore} loading={peerToc.loading} count={peerToc.count} pending={peerToc.pending} agentId={null} busySeq={peerToc.busySeq}
                  onOpen={(row) => { const uuid = peerToc.uuids[row.seq]; if (uuid) emit({ type: 'peerChat.jump', sessionId: id, uuid }); }}
                  onLoadMore={() => emit({ type: 'peerChat.turnsMore', sessionId: id })} onLatest={() => {}} />
              </TocPane>
            )}
          </div>
        )}
      </div>
    ) : null;
    // タブ列は、チャット本体（Claude）と SSH のシェルタブ。つないでいる間の印の輪は、Host の状態から足す。
    // 開くボタンは、タブ列があるのでその右端に置く（本文の頭には置かない）。
    const shells = props.peerShell?.shell ?? null;
    const peerTabs = props.peerShell ? props.peerShell.tabs.map((x) => (x.kind === 'remote' ? { ...x, busy: remoteBusy(termHost?.remote(x.id) ?? null) } : x)) : null;
    return (
      <div className="screen session-screen" data-variant={pv ? 'pane' : undefined}>
        {header}
        <div ref={peerSide ? boxRef : undefined} className="c-body" data-strip={peerTabs ? 'true' : undefined} data-folded={peerTabs && peerSide && !tocOpen ? 'true' : undefined} data-toc={peerSide ? undefined : 'none'} data-narrow={peerSide && narrow ? 'true' : undefined} style={peerSide ? bodyStyle : undefined}>
          {peerTabs && <TabStrip sessionId={id} tabs={peerTabs} canAdd canSplit={false} split={false} showSplit={false} addKind="remote" trailing={peerSide && !tocOpen && !pv ? peerOpener : null} />}
          <div className="c-main">
            {shells
              ? <TerminalPane key={shells.tabId} tabId={shells.tabId} hint={null} live={null} remote={{ deviceId: shells.deviceId, deviceName: shells.deviceName, host: shells.host }} />
              : <section className="tr-sheet pchat-sheet"><PeerChatPane view={peerCard ? { ...props.peerChat.view, ctx: null } : props.peerChat.view} trailing={peerTabs ? null : peerOpener} /></section>}
          </div>
          {peerSlot}
        </div>
      </div>
    );
  }

  // 終わった画面。
  // 本文の右に、要約のカードと、実行中と同じ目次を置く。変更したファイル、アーティファクト、PR は見出しの下の 1 行にある。
  // 本文の無い会話は右の列を持たないので、要約のカードを本文の欄の上に置く。
  return (
    <div className="screen session-screen" data-variant={pv ? 'pane' : undefined}>
      {header}
      <div ref={boxRef} className="c-body" data-narrow={narrow ? 'true' : undefined} data-toc={props.hasTranscript ? undefined : 'none'} style={props.hasTranscript ? bodyStyle : undefined}>
        <div className="c-main">{!props.hasTranscript && summaryCard}<section className="tr-sheet">{toggles}{transcript}{props.endedLine && <EndedAgentLine grow={seenAlive.current === id} line={props.endedLine} />}</section></div>
        {props.hasTranscript && toc}
      </div>
    </div>
  );
}

/**
 * 今すぐ試すの行き先の PC のバッジ（試作 paused-try-now v3 の H）。主のボタンの左に付いて一つの塊になる。
 * 行き先が無くなったら（再開して主の操作が替わった、この PC で再開した）、横に畳んで消し、この PC の会話と同じ形にする。
 */
function TryNowDevice(props: { device: string | null; id: string }) {
  const last = useRef(props.device);
  if (props.device) last.current = props.device;
  const p = usePresence<HTMLSpanElement>(props.device !== null, (el) => collapseOut(el, 'x'));
  if (!p.mounted) return null;
  return <span ref={p.ref} id={props.id} className="try-device"><span className="try-device-dot" aria-hidden="true" />{last.current}</span>;
}
