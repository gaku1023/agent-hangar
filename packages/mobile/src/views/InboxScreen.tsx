import { agentIconKindOf } from '@agent-hangar/shared/src/agentIcons.ts';
import { isRemoteControlUrl } from '@agent-hangar/shared/src/mobileCrypto.ts';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type TouchEvent } from 'react';
import { UnpairedError, type UnpairedReason } from '../api.ts';
import { ago, clock, dayLabel, elapsed, monthDay, usageLabel, waitedFor } from '../format.ts';
import { isWorking, localDay, readInbox, type InboxView, type Row } from '../inbox.ts';
import { usePresence } from '../presence.ts';
import { clearPairing, type Keyring, type Pairing } from '../store.ts';
import { AccountTag } from './AccountTag.tsx';
import { AgentIcon } from './AgentIcon.tsx';
import { ApprovalList } from './ApprovalList.tsx';
import { LaunchApprovalList } from './LaunchApprovalList.tsx';
import { Fold } from './Fold.tsx';
import { chatTargetOf } from '../chatTarget.ts';
import type { ChatTarget } from './ChatScreen.tsx';

/** /rc の URL が取得できなかったとき、または PC から来た値が claude.ai でないときに開く先。 */
export const CLAUDE_CODE_URL = 'https://claude.ai/code';
/** 見えている間の読み直しの間隔。 */
export const POLL_MS = 30_000;
/** 下に引いて読み直すまでの距離（px）。 */
const PULL_TRIGGER = 56;
const PULL_MAX = 80;

/** PC から来た値も信じない。https://claude.ai/ の URL だけを開き、ほかは claude.ai/code にする。 */
export const openUrlOf = (rcUrl: string | null): string => (rcUrl && isRemoteControlUrl(rcUrl) ? rcUrl : CLAUDE_CODE_URL);

/** 待っている内容の本文。空なら null（本文の行を出さない。種別は下の行のラベルが示す）。 */
const waitingText = (r: Row): string | null => r.waiting?.text.trim() || null;

/**
 * 行を押して開けるか。Remote Control（claude.ai）につながるのは Claude Code の行だけである。
 * opencode などほかのエージェントの行はリンクにしない（claude.ai/code へ飛ばすと誤誘導になる）。
 */
const opensRemote = (r: Row): boolean => r.agent === null;

const waitingKind = (r: Row): string | null => (r.waiting?.kind === 'permission' ? '許可待ち' : r.waiting?.kind === 'question' ? '質問' : null);

type Props = {
  pairing: Pairing;
  /** ローカルのスマホ用の鍵（世代つき）。 */
  keys: Keyring;
  /** 素の世代がローカルより新しいときに keybox を読み直す。無ければ読み直さない。 */
  reloadKeys?: () => Promise<Keyring>;
  /** 読み直してローカルの鍵が変わった。 */
  onKeys?: (keys: Keyring) => void;
  /** 接続が外された、期限が切れた（401）か、接続し直すと決めた。参加の画面に戻る。 */
  onUnpaired: (reason?: UnpairedReason) => void;
  /** 「＋ 新しい会話」。読んだ受信箱を渡す（新しい会話の画面が PC ごとのプロジェクトとアカウントを読む）。無いとき、まだ読めていないときは押せない。 */
  onNewSession?: (view: InboxView) => void;
  /** 受信箱を読めるたびに、読んだものを渡す（起動のシートが、始まった会話の URL をここから探す）。 */
  onView?: (view: InboxView) => void;
  /**
   * 入力待ちの行を押したときの会話のページ。caps.chat のある PC の Claude Code の会話の行だけがページへ入り、ほかは今までどおり Remote Control を開く。
   * 無ければ、どの行も今までどおり。
   */
  onOpenChat?: (target: ChatTarget) => void;
  /** 見出しの右の歯車。設定の画面を開く。無ければ歯車を出さない。 */
  onSettings?: () => void;
  /** 変わったら読み直す（新しい会話を始めて戻ったときなど）。 */
  refresh?: number;
  /**
   * 通知から開いた会話。その行に印を付け、見える所まで送る。
   * n は開くたびに変わる番号で、同じ会話の通知をもう一度押したときも送り直す。
   */
  openSession?: { id: string; n: number } | null;
};

/** 通知から開いた会話の行を探す受信箱の読み込みの回数（今の一覧と、読み直した一覧）。見つからなければ諦める。 */
const OPEN_TRIES = 2;

type Pull = { phase: 'idle' } | { phase: 'pulling'; dist: number } | { phase: 'refreshing' };

export function InboxScreen({ pairing, keys, reloadKeys, onKeys, onUnpaired, onNewSession, onView, onSettings, onOpenChat, refresh, openSession }: Props): ReactNode {
  const [view, setView] = useState<InboxView | null>(null);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [pull, setPull] = useState<Pull>({ phase: 'idle' });
  const inFlight = useRef<Promise<void> | null>(null);
  const alive = useRef(true);
  const start = useRef<number | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const viewHandler = useRef(onView);
  viewHandler.current = onView;
  // 鍵は読み直しのたびに変わりうるので、読み込みの関数を作り直さないよう ref で持つ。
  const keysRef = useRef(keys);
  keysRef.current = keys;
  const keyDeps = useRef({ reloadKeys, onKeys });
  keyDeps.current = { reloadKeys, onKeys };

  const load = useCallback((): Promise<void> => {
    if (inFlight.current) return inFlight.current;
    const run = (async () => {
      try {
        const before = keysRef.current;
        const reload = keyDeps.current.reloadKeys ?? (async () => before);
        const { view: v, keys: after } = await readInbox(pairing, before, { reloadKeys: reload });
        if (after !== before) {
          keysRef.current = after;
          keyDeps.current.onKeys?.(after);
        }
        if (!alive.current) return;
        setView(v);
        viewHandler.current?.(v);
        setFailed(false);
        setNow(Date.now());
      } catch (e) {
        if (!alive.current) return;
        if (e instanceof UnpairedError) {
          void clearPairing();
          onUnpaired(e.reason);
          return;
        }
        setFailed(true);
      }
    })().finally(() => {
      inFlight.current = null;
    });
    inFlight.current = run;
    return run;
  }, [pairing, onUnpaired]);

  // 開いたとき、見えたとき、見えている間 30 秒ごとに読み直す。
  useEffect(() => {
    alive.current = true;
    void load();
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVisible);
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, POLL_MS);
    return () => {
      alive.current = false;
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(timer);
    };
  }, [load]);

  // 呼び手が読み直しを頼んだ（最初の描画では読まない。開いたときの読み込みは上で済む）。
  const lastRefresh = useRef(refresh);
  useEffect(() => {
    if (lastRefresh.current === refresh) return;
    lastRefresh.current = refresh;
    void load();
  }, [refresh, load]);

  // 通知から開いた会話の行に印を付け、見えていなければ見える所まで送る（動きは付けない）。
  // 受信箱を読むたびに探し、見つかるか OPEN_TRIES 回読んでも無ければやめる。
  const [target, setTarget] = useState<string | null>(null);
  const pendingOpen = useRef<{ id: string; n: number; tries: number } | null>(null);
  const lastOpen = useRef<number | null>(null);
  if (openSession && openSession.n !== lastOpen.current) {
    lastOpen.current = openSession.n;
    pendingOpen.current = { ...openSession, tries: 0 };
  }
  useEffect(() => {
    const want = pendingOpen.current;
    const box = scroller.current;
    if (!want || !view || !box) return;
    want.tries += 1;
    const el = [...box.querySelectorAll<HTMLElement>('[data-session-id]')].find((e) => e.dataset.sessionId === want.id);
    if (!el) {
      if (want.tries >= OPEN_TRIES) pendingOpen.current = null;
      return;
    }
    pendingOpen.current = null;
    setTarget(want.id);
    const r = el.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    if (r.top < b.top || r.bottom > b.bottom) box.scrollTop += r.top - b.top - 12;
  }, [view, openSession]);

  // 下に引いて読み直す。いちばん上までスクロールしているときだけ引ける。
  const onTouchStart = (e: TouchEvent): void => {
    const top = scroller.current?.scrollTop ?? 0;
    start.current = top <= 0 && pull.phase !== 'refreshing' ? (e.touches[0]?.clientY ?? null) : null;
  };
  const onTouchMove = (e: TouchEvent): void => {
    if (start.current === null) return;
    const dy = (e.touches[0]?.clientY ?? start.current) - start.current;
    if (dy <= 0) {
      setPull({ phase: 'idle' });
      return;
    }
    setPull({ phase: 'pulling', dist: Math.min(PULL_MAX, dy / 2) });
  };
  const onTouchEnd = (): void => {
    if (start.current === null) return;
    start.current = null;
    if (pull.phase === 'pulling' && pull.dist >= PULL_TRIGGER * 0.9) {
      setPull({ phase: 'refreshing' });
      void load().finally(() => {
        if (alive.current) setPull({ phase: 'idle' });
      });
    } else setPull({ phase: 'idle' });
  };

  const reconnect = (): void => {
    void clearPairing();
    onUnpaired();
  };

  const allUnreadable = !!view && view.unreadable.length > 0 && view.feeds.length === 0;
  const pullHeight = pull.phase === 'pulling' ? pull.dist : pull.phase === 'refreshing' ? 44 : 0;
  const pullLabel = pull.phase === 'refreshing' ? '再読み込み中…' : pull.phase === 'pulling' && pull.dist >= PULL_TRIGGER * 0.9 ? '離すと再読み込み' : '引いて再読み込み';
  const today = new Date(now);
  // PC と Worker の時刻（statusAt、startedAt、lastSeenAt）との差は、Worker の時刻に揃えたスマホの時刻で測る（スマホの時計のずれを消す）。
  const pcNow = now + (view?.skewMs ?? 0);

  return (
    <div className="inbox">
      <div className="inbox-scroll" ref={scroller} data-testid="inbox-scroll" onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} onTouchCancel={onTouchEnd}>
        <div className={`pull ${pull.phase === 'pulling' ? 'dragging' : ''}`} style={{ height: pullHeight }} aria-live="polite">
          {pull.phase !== 'idle' && (
            <span className="pull-label">
              <span className={`pull-ring ${pull.phase === 'refreshing' ? 'spin' : ''}`} style={pull.phase === 'pulling' ? { transform: `rotate(${pull.dist * 4}deg)` } : undefined} aria-hidden="true" />
              {pullLabel}
            </span>
          )}
        </div>

        <header className="inbox-head">
          <div className="inbox-title-row">
            <h1 className="inbox-title">
              入力待ち{view && !allUnreadable ? <span className="inbox-count"> {view.waiting.length}</span> : null}
            </h1>
            <span className="inbox-head-r">
              <span className="inbox-date">{dayLabel(today)}</span>
              {onSettings && (
                <button type="button" className="gear" aria-label="設定" onClick={onSettings}>
                  <GearIcon />
                </button>
              )}
            </span>
          </div>
          {view && view.devices.length > 0 && (
            <div className="alive-line">
              {view.devices.map((d) => (
                <span key={d.id} className={`alive ${d.alive ? '' : 'stale'}`}>
                  <span className="dot" aria-hidden="true" />
                  <span className="alive-name">{d.name}</span>
                  <span className="alive-age">{d.alive && d.lastSeenAt !== null ? ago(pcNow - d.lastSeenAt) : 'オフライン'}</span>
                </span>
              ))}
            </div>
          )}
        </header>

        {failed && (
          <p className="strip warn m-fade" role="status">
            読み込めませんでした。通信を確認して、下に引いて再読み込みしてください。
          </p>
        )}

        {!view && !failed && <p className="inbox-loading m-fade">読み込み中…</p>}

        {allUnreadable && (
          <section className="card reconnect m-fade">
            <p className="reconnect-h">受信箱を開けません</p>
            <p className="reconnect-t">このスマホのキーが PC と合っていません。PC の設定 › クラウド同期 で QR を表示し、このスマホを接続し直してください。</p>
            <button type="button" className="btn-primary" onClick={reconnect}>
              接続し直す
            </button>
          </section>
        )}

        {view && !allUnreadable && (
          <>
            {view.unreadable.length > 0 && (
              <p className="strip warn m-fade" role="status">
                {view.unreadable.join('、')} の一覧を開けません。その PC の hangar が古いか、キーが合っていません。
              </p>
            )}
            <ApprovalList rows={view.approvals} pairing={pairing} keys={keysRef.current} onAnswered={() => void load()} />
            <LaunchApprovalList rows={view.launchApprovals} pairing={pairing} keys={keysRef.current} onAnswered={() => void load()} />
            <WaitingList rows={view.waiting} now={pcNow} target={target} icons={view.agentIcons} chatOf={onOpenChat ? (r) => chatTargetOf(view, r) : undefined} onOpenChat={onOpenChat} />
            <Sections view={view} now={pcNow} today={localDay(today)} target={target} chatOf={onOpenChat ? (r) => chatTargetOf(view, r) : undefined} onOpenChat={onOpenChat} />
          </>
        )}
      </div>

      <div className="bottom-bar">
        <button type="button" className="new-btn" onClick={view && onNewSession ? () => onNewSession(view) : undefined} disabled={!onNewSession || !view || allUnreadable}>
          ＋ 新しい会話
        </button>
      </div>
    </div>
  );
}

function GearIcon(): ReactNode {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

const rowKey = (r: Row): string => r.sessionId;

/** 行の印（通知から開いた会話）の class。 */
const targetCls = (row: Row, target: string | null): string => (target !== null && row.sessionId === target ? ' is-target' : '');

function WaitingList({ rows, now, target, icons, chatOf, onOpenChat }: { rows: Row[]; now: number; target: string | null; icons: boolean; chatOf?: (r: Row) => ChatTarget | null; onOpenChat?: (t: ChatTarget) => void }): ReactNode {
  const list = usePresence(rows, rowKey);
  return (
    <section className="waiting" aria-label="入力待ち">
      {rows.length === 0 && <p className="empty m-fade">なし</p>}
      {list.map((p) => (
        <Fold key={p.key} phase={p.phase}>
          <WaitingCard row={p.item} now={now} target={target} icons={icons} chat={chatOf?.(p.item) ?? null} onOpenChat={onOpenChat} />
        </Fold>
      ))}
    </section>
  );
}

function AccountDot({ color, name }: { color: string | null; name?: string | null }): ReactNode {
  return <span className="acct-dot" style={color ? { background: color } : undefined} title={name ?? undefined} aria-hidden="true" />;
}

/** 行の題名の左の絵。opencode を使っていない画面（icons が偽）では何も置かず、今までと同じ見た目にする。 */
function RowIcon({ row, icons }: { row: Row; icons: boolean }): ReactNode {
  return icons ? <AgentIcon kind={agentIconKindOf(row.agent)} /> : null;
}

/**
 * 押して開ける行は Remote Control へのリンク（a）、開けない行（opencode）はただの箱（div）にする。
 * 開けない行は押しても何も起きない。
 */
function RowBox({ row, className, children, onOpen }: { row: Row; className: string; children: ReactNode; onOpen?: () => void }): ReactNode {
  // 会話のページへ入る行は、リンクでなく押せる箱にする（ページは自分の中で読み書きする）。
  if (onOpen) {
    return (
      <div
        className={className}
        data-session-id={row.sessionId}
        role="button"
        tabIndex={0}
        onClick={onOpen}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onOpen();
          }
        }}
      >
        {children}
      </div>
    );
  }
  if (opensRemote(row)) {
    return (
      <a className={className} data-session-id={row.sessionId} href={openUrlOf(row.rcUrl)} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  }
  return (
    <div className={className} data-session-id={row.sessionId}>
      {children}
    </div>
  );
}

function WaitingCard({ row, now, target, icons, chat, onOpenChat }: { row: Row; now: number; target: string | null; icons: boolean; chat: ChatTarget | null; onOpenChat?: (t: ChatTarget) => void }): ReactNode {
  const kind = waitingKind(row);
  const text = waitingText(row);
  return (
    <RowBox row={row} className={`card wait-card${targetCls(row, target)}`} onOpen={chat && onOpenChat ? () => onOpenChat(chat) : undefined}>
      <div className="wait-top">
        <AccountDot color={row.accountColor} />
        <span className="wait-proj">{row.projectName}</span>
        {/* 絵を出す画面では、題の前の「·」を絵に置き換える（試作 L1）。 */}
        <RowIcon row={row} icons={icons} />
        <span className="wait-title">{icons ? row.title : `· ${row.title}`}</span>
        <AccountTag name={row.accountName} color={row.accountColor} />
        <span className="wait-for">{row.at !== null ? waitedFor(now - row.at) : ''}</span>
      </div>
      {text && <div className="wait-text">{text}</div>}
      <div className="wait-foot">
        <span className="wait-left">
          <span className="wait-meta">{row.deviceName}</span>
          {kind && <span className="wait-kind">{kind}</span>}
        </span>
        {chat || opensRemote(row) ? <span className="wait-open">開く ›</span> : <span className="wait-pc">PC で答えてください</span>}
      </div>
    </RowBox>
  );
}

/** idle は実行中の節の末尾に「アイドル N 件」の 1 行で畳む行（running の節だけが持つ）。 */
type SectionDef = { key: 'running' | 'returning' | 'done'; label: string; rows: Row[]; idle?: Row[] };

type OpenChat = { chatOf?: (r: Row) => ChatTarget | null; onOpenChat?: (t: ChatTarget) => void };

function Sections({ view, now, today, target, chatOf, onOpenChat }: { view: InboxView; now: number; today: string; target: string | null } & OpenChat): ReactNode {
  // 読み直したときだけ作り直す（描くたびに新しい並びを渡すと usePresence が揃え直し続ける）。
  const defs = useMemo(
    (): SectionDef[] =>
      [
        { key: 'running' as const, label: '実行中', rows: view.running.filter(isWorking), idle: view.running.filter((r) => !isWorking(r)) },
        { key: 'returning' as const, label: '今日のリマインダー', rows: view.returning },
        { key: 'done' as const, label: '今日終わった', rows: view.doneToday },
      ].filter((d) => d.rows.length > 0 || (d.idle?.length ?? 0) > 0),
    [view],
  );
  const shown = usePresence(defs, (d) => d.key);
  return (
    <>
      {shown.map((p) => (
        <Fold key={p.key} phase={p.phase}>
          <section className="sec" aria-label={p.item.label}>
            <h2 className="sec-h">{p.item.label}</h2>
            <SectionRows def={p.item} now={now} today={today} target={target} icons={view.agentIcons} chatOf={chatOf} onOpenChat={onOpenChat} />
            {p.item.idle && p.item.idle.length > 0 && <IdleFold rows={p.item.idle} now={now} today={today} target={target} icons={view.agentIcons} chatOf={chatOf} onOpenChat={onOpenChat} />}
          </section>
        </Fold>
      ))}
    </>
  );
}

function SectionRows({ def, now, today, target, icons, chatOf, onOpenChat }: { def: SectionDef; now: number; today: string; target: string | null; icons: boolean } & OpenChat): ReactNode {
  return <RowList kind={def.key} rows={def.rows} now={now} today={today} target={target} icons={icons} chatOf={chatOf} onOpenChat={onOpenChat} />;
}

function RowList({ kind, rows, now, today, target, icons, chatOf, onOpenChat }: { kind: SectionDef['key']; rows: Row[]; now: number; today: string; target: string | null; icons: boolean } & OpenChat): ReactNode {
  const list = usePresence(rows, rowKey);
  return (
    <>
      {list.map((p) => (
        <Fold key={p.key} phase={p.phase}>
          <ThinRow kind={kind} row={p.item} now={now} today={today} target={target} icons={icons} onOpen={openOf(p.item, chatOf, onOpenChat)} />
        </Fold>
      ))}
    </>
  );
}

/**
 * アイドルの会話を「アイドル N 件」の 1 行に畳む（試作 2026-12-08-mobile-running の案 B）。
 * 押すと高さを伸ばして開く。閉じている間の行は inert にして、押せず読み上げにも出さない。
 * 通知から開いた会話がこの中にあれば開いておく。
 */
function IdleFold({ rows, now, today, target, icons, chatOf, onOpenChat }: { rows: Row[]; now: number; today: string; target: string | null; icons: boolean } & OpenChat): ReactNode {
  const [open, setOpen] = useState(false);
  const hasTarget = target !== null && rows.some((r) => r.sessionId === target);
  useEffect(() => {
    if (hasTarget) setOpen(true);
  }, [hasTarget, target]);
  return (
    <div className={`idle-fold${open ? ' open' : ''}`}>
      <button type="button" className="thin idle-sum" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="dot idle" aria-hidden="true" />
        <span className="thin-text">{`アイドル ${rows.length} 件`}</span>
        <span className="idle-chev" aria-hidden="true">›</span>
      </button>
      <div className="idle-body" inert={!open}>
        <div className="idle-in">
          <RowList kind="running" rows={rows} now={now} today={today} target={target} icons={icons} chatOf={chatOf} onOpenChat={onOpenChat} />
        </div>
      </div>
    </div>
  );
}

/** コンテキストの使用率がこれを超えたら、バーを作業中の橙にする（試作 U2）。 */
const CTX_HOT = 80;

/** 行を押して会話のページを開く口。PC が caps.chat を持たない行は undefined（今までどおり）。 */
const openOf = (row: Row, chatOf: OpenChat['chatOf'], onOpenChat: OpenChat['onOpenChat']): (() => void) | undefined => {
  const t = chatOf?.(row) ?? null;
  return t && onOpenChat ? () => onOpenChat(t) : undefined;
};

function ThinRow({ kind, row, now, today, target, icons, onOpen }: { kind: SectionDef['key']; row: Row; now: number; today: string; target: string | null; icons: boolean; onOpen?: () => void }): ReactNode {
  const mark = targetCls(row, target);
  if (kind === 'running') {
    // 案 B：1 行目に題名と経過、2 行目に小さくアカウントの色の点と「プロジェクト · PC」。作業中は橙の点が脈打つ。
    const u = row.usage;
    return (
      <RowBox row={row} className={`thin run${u ? ' has-usage' : ''}${mark}`} onOpen={onOpen}>
        <span className={`dot ${isWorking(row) ? 'busy' : 'idle'}`} aria-hidden="true" />
        <RowIcon row={row} icons={icons} />
        <span className="thin-two">
          <span className="thin-l1">
            <span className="thin-title">{row.title.trim() || row.projectName}</span>
            <span className="thin-el">{row.startedAt !== null ? elapsed(now - row.startedAt) : ''}</span>
          </span>
          <span className="thin-sub">
            <AccountDot color={row.accountColor} name={row.accountName} />
            <span className="thin-where">{`${row.projectName} · ${row.deviceName}`}</span>
            {u && <span className="thin-usage">{usageLabel(u)}</span>}
          </span>
        </span>
        {u && u.ctx !== null && (
          <span className="ctx-band" aria-hidden="true">
            <i className={u.ctx > CTX_HOT ? 'hot' : undefined} style={{ width: `${u.ctx}%` }} />
          </span>
        )}
      </RowBox>
    );
  }
  if (kind === 'returning') {
    return (
      <PlainOrOpen row={row} className={`thin${mark}`} onOpen={onOpen}>
        <span className="dot returning" aria-hidden="true" />
        <RowIcon row={row} icons={icons} />
        <span className="thin-text">{row.title || row.projectName}</span>
        <AccountTag name={row.accountName} color={row.accountColor} />
        <span className="thin-meta">{row.returnOn && row.returnOn < today ? monthDay(row.returnOn) : (row.returnTime ?? '今日')}</span>
      </PlainOrOpen>
    );
  }
  return (
    <PlainOrOpen row={row} className={`thin${mark}`} onOpen={onOpen}>
      <span className="dot done" aria-hidden="true" />
      <RowIcon row={row} icons={icons} />
      <span className="thin-text">{row.oneLiner?.trim() || row.title}</span>
      <span className="thin-meta">{row.at !== null ? clock(row.at) : ''}</span>
    </PlainOrOpen>
  );
}

/** 戻り予定と今日の完了の行。会話のページを開ける PC なら押せる箱、それ以外は今までどおり押せない箱（Remote Control へはつながない）。 */
function PlainOrOpen({ row, className, onOpen, children }: { row: Row; className: string; onOpen?: () => void; children: ReactNode }): ReactNode {
  if (onOpen) return <RowBox row={row} className={className} onOpen={onOpen}>{children}</RowBox>;
  return (
    <div className={className} data-session-id={row.sessionId}>
      {children}
    </div>
  );
}
