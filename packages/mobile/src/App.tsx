import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { InboxView } from './inbox.ts';
import { exitMs } from './presence.ts';
import { readPairText, type UnpairedReason } from './api.ts';
import { refreshPhoneKeys } from './keyring.ts';
import { openMessageOf, type OpenTarget } from './push.ts';
import { chatTargetOfNotice } from './chatTarget.ts';
import { ChatScreen, type ChatTarget } from './views/ChatScreen.tsx';
import { startLaunch, type LaunchRun, type LaunchSpec, type RunState } from './launchRun.ts';
import { clearPairing, currentKey, loadPairing, loadPhoneKeys, loadPhonePair, type Keyring, type Pairing, type PhoneKey, type PhonePair } from './store.ts';
import { isIosSafari, isStandalone } from './platform.ts';
import { InstallGuide } from './views/InstallGuide.tsx';
import { InboxScreen } from './views/InboxScreen.tsx';
import { LaunchSheet } from './views/LaunchSheet.tsx';
import { NewSessionScreen } from './views/NewSessionScreen.tsx';
import { JoinScreen, type JoinNotice, type Resume } from './views/JoinScreen.tsx';
import { SettingsScreen } from './views/SettingsScreen.tsx';
import { ChatGhost, SwipeNav } from './views/SwipeNav.tsx';

type Screen =
  | { kind: 'loading' }
  | { kind: 'join'; pairText: string | null; guide: boolean; notice?: JoinNotice | null; resume?: Resume | null; rescan?: boolean }
  | { kind: 'inbox'; pairing: Pairing; pair: PhonePair; keys: Keyring; current: PhoneKey };

/** 入口の案内（A1）を先に出すか。iPhone と iPad の Safari で、ホーム画面のアプリでなく、未接続のとき。 */
const needsGuide = (): boolean => isIosSafari() && !isStandalone() && !loadPairing();

/** 開いた QR の期限。QR から開いたのでなければ、読めなければ null。 */
function expiryOf(pairText: string | null): number | null {
  if (!pairText) return null;
  try {
    return readPairText(pairText).expiresAt;
  } catch {
    return null;
  }
}

/**
 * 画面の切り替え。
 * #pair= 付きで開かれたら、ローカルの接続があっても参加の画面を先に出す（新しい QR で接続し直す）。
 * 接続と鍵ペアとスマホ用の鍵がそろっていれば受信箱。
 * 接続と鍵ペアだけなら（keybox を待っている間に閉じた）、参加の画面の待ちから続ける。どれかが無ければ参加の画面（④）。
 */
type Launch = { spec: LaunchSpec; state: RunState; open: boolean };

type AppProps = {
  pairText: string | null;
  /** 起動の依頼の状態を読む間隔と、諦めるまでの長さ。試験で縮める。 */
  launchEveryMs?: number;
  launchGiveUpMs?: number;
  /** 接続の後に keybox を読む間隔と、待つ長さ。試験で縮める。 */
  keyboxWait?: { everyMs?: number; giveUpMs?: number };
  /** 通知を押して開いたときの会話の ID（URL の #open=、main.tsx が読む）。 */
  openSession?: OpenTarget | null;
};

const inboxOf = (pairing: Pairing, pair: PhonePair, keys: Keyring): Screen | null => {
  const current = currentKey(keys);
  return current ? { kind: 'inbox', pairing, pair, keys, current } : null;
};

export function App({ pairText, launchEveryMs, launchGiveUpMs, keyboxWait, openSession }: AppProps): ReactNode {
  const [screen, setScreen] = useState<Screen>(() => (pairText ? { kind: 'join', pairText, guide: needsGuide() } : { kind: 'loading' }));
  // 通知から開いた会話。受信箱がその行に印を付ける。
  // 開いている hangar で通知を押したときは、サービスワーカーが message で会話の ID を渡すので、受信箱を読み直してから探す。
  // stale は、押したときの受信箱の読み込み（開いている hangar に message で到着したときだけ持つ。読み直した新しいものを待つ）。
  const [openTarget, setOpenTarget] = useState<(OpenTarget & { n: number; stale: InboxView | null }) | null>(() => (openSession ? { ...openSession, n: 1, stale: null } : null));
  // 通知の会話を受信箱の行で示す印（会話のページを開けないとき）。
  const [mark, setMark] = useState<{ id: string; n: number } | null>(null);

  useEffect(() => {
    if (screen.kind !== 'loading') return;
    let off = false;
    void (async () => {
      const pairing = loadPairing();
      const pair = pairing ? await loadPhonePair() : null;
      const keys = pair ? await loadPhoneKeys() : new Map<number, CryptoKey>();
      if (off) return;
      const inbox = pairing && pair ? inboxOf(pairing, pair, keys) : null;
      if (inbox) setScreen(inbox);
      else if (pairing && pair) setScreen({ kind: 'join', pairText: null, guide: false, resume: { pairing, pair } });
      else setScreen({ kind: 'join', pairText: null, guide: !pairing && needsGuide() });
    })();
    return () => {
      off = true;
    };
  }, [screen.kind]);

  const onEnter = useCallback((pairing: Pairing, pair: PhonePair, keys: Keyring) => {
    setScreen(inboxOf(pairing, pair, keys) ?? { kind: 'join', pairText: null, guide: false, resume: { pairing, pair } });
  }, []);
  // 受信箱が keybox を読み直してローカルの鍵が変わった。次に開く新しい会話の画面から、新しい世代で封じる。
  const onKeys = useCallback((keys: Keyring) => {
    setScreen((s) => (s.kind === 'inbox' ? (inboxOf(s.pairing, s.pair, keys) ?? s) : s));
  }, []);
  // 新しい会話の画面は受信箱の上に重ねる（受信箱は読んだものと位置を保ったまま裏に残る）。
  // 閉じるときは下がって消える動きの間だけ残す（動きを減らす設定ではすぐ外す）。
  // n は開くたびに増やす番号。折りたたんでいる間に開き直しても、前の画面の選択を持ち越さない（key に使う）。
  const [sheet, setSheet] = useState<{ view: InboxView; leaving: boolean; n: number } | null>(null);
  const opened = useRef(0);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
    if (!sw) return;
    const onMessage = (e: MessageEvent): void => {
      const t = openMessageOf(e.data);
      if (!t) return;
      setOpenTarget((o) => ({ ...t, n: (o?.n ?? 0) + 1, stale: inboxViewRef.current }));
      setRefresh((n) => n + 1);
    };
    sw.addEventListener('message', onMessage);
    return () => sw.removeEventListener('message', onMessage);
  }, []);
  // 「始める」のあとの依頼。フォームを閉じても続き、起動のシートが進みを見せる。
  const [launch, setLaunch] = useState<Launch | null>(null);
  const run = useRef<LaunchRun | null>(null);
  const launchNo = useRef(0);
  // 受信箱で最後に読めたもの。起動のシートが、始まった会話の URL をここから探す。
  const [inboxView, setInboxView] = useState<InboxView | null>(null);
  const inboxViewRef = useRef<InboxView | null>(null);
  inboxViewRef.current = inboxView;
  useEffect(() => () => run.current?.cancel(), []);
  // 設定の画面。n は開くたびに増やす番号で、開き直すたびに一覧から始める（key に使う）。
  const [settings, setSettings] = useState<{ open: boolean; n: number } | null>(null);
  // 会話のページ。n は開くたびに増やす番号（key に使う）。鍵は開いたときのものに固める。
  // entry は開き方（drag は右端から左へ払って進んだとき。指に合わせて入る）。
  // ghost は進むの指を動かしている間。見出しだけを出し、会話を読みに行くのは進みきってから。
  const [chat, setChat] = useState<{ target: ChatTarget; key: PhoneKey; leaving: boolean; n: number; entry: 'tap' | 'drag'; ghost?: boolean } | null>(null);
  const chatNo = useRef(0);
  const chatRef = useRef(chat);
  chatRef.current = chat;
  // 戻った会話。右端から左へ払うと、同じ会話をまた開く（進む）。別の画面を開いたら消す。
  const [ahead, setAhead] = useState<{ target: ChatTarget; key: PhoneKey } | null>(null);
  // 増えるたびに、右端に進むの目印を出す。
  const [peek, setPeek] = useState(0);
  const underRef = useRef<HTMLDivElement>(null);
  const leaveChat = useCallback(() => {
    const c = chatRef.current;
    if (!c) return;
    setAhead({ target: c.target, key: c.key });
    setPeek((n) => n + 1);
  }, []);
  const toJoin = useCallback((notice: JoinNotice | null) => {
    setChat(null);
    setAhead(null);
    run.current?.cancel();
    run.current = null;
    setLaunch(null);
    setSheet(null);
    setSettings(null);
    setScreen({ kind: 'join', pairText: null, guide: false, notice });
  }, []);
  const onUnpaired = useCallback((reason?: UnpairedReason) => toJoin(reason === 'expired' ? 'expired' : null), [toJoin]);
  // 設定でこのスマホの接続を外した。古い Worker（口が無い）なら、PC の設定からも解除してもらう。
  const onLeft = useCallback((kind: 'left' | 'old') => toJoin(kind === 'old' ? 'left-old' : null), [toJoin]);
  const onSettings = useCallback(() => {
    setAhead(null);
    setSettings((s) => ({ open: true, n: (s?.n ?? 0) + 1 }));
  }, []);
  const onCloseSettings = useCallback(() => setSettings((s) => (s ? { ...s, open: false } : s)), []);
  // 「QR を読んで接続し直す」。今の接続は消さずに参加の画面へ進み、「受信箱に戻る」で戻れる（新しい QR で接続できたら置き換わる）。
  const onRescan = useCallback(() => {
    setSettings(null);
    setScreen({ kind: 'join', pairText: null, guide: false, rescan: true });
  }, []);
  const onNewSession = useCallback((view: InboxView) => {
    setAhead(null);
    opened.current += 1;
    setSheet({ view, leaving: false, n: opened.current });
  }, []);
  const onCloseSheet = useCallback(() => {
    const n = opened.current;
    const ms = exitMs();
    if (ms <= 0) {
      setSheet(null);
      return;
    }
    setSheet((s) => (s ? { ...s, leaving: true } : s));
    setTimeout(() => setSheet((s) => (s?.leaving && s.n === n ? null : s)), ms);
  }, []);

  const openChat = useCallback((target: ChatTarget) => {
    if (screen.kind !== 'inbox') return;
    chatNo.current += 1;
    setAhead(null);
    setChat({ target, key: screen.current, leaving: false, n: chatNo.current, entry: 'tap' });
  }, [screen]);
  const onCloseChat = useCallback(() => {
    leaveChat();
    const n = chatNo.current;
    const ms = exitMs();
    if (ms <= 0) {
      setChat(null);
      return;
    }
    setChat((c) => (c ? { ...c, leaving: true } : c));
    setTimeout(() => setChat((c) => (c?.leaving && c.n === n ? null : c)), ms);
  }, [leaveChat]);
  // 指で払って戻りきった。ページはもう画面の外にあるので、退場の動きを付けずに外す。
  const onSwipeBack = useCallback(() => {
    leaveChat();
    setChat(null);
  }, [leaveChat]);
  // 右端から左へ払い始めた。戻った会話を、指に合わせて開く。
  const onForwardStart = useCallback(() => {
    if (!ahead) return;
    chatNo.current += 1;
    setChat({ target: ahead.target, key: ahead.key, leaving: false, n: chatNo.current, entry: 'drag', ghost: true });
  }, [ahead]);
  const onForwardCancel = useCallback(() => {
    setChat(null);
    setPeek((n) => n + 1);
  }, []);
  const onForwardDone = useCallback(() => {
    setAhead(null);
    setChat((c) => (c?.ghost ? { ...c, ghost: false } : c));
  }, []);
  // 通知から開いた会話。受信箱の素から宛先を決めて会話のページを開く。決められなければ受信箱のその行に印だけ付ける。
  const handled = useRef(0);
  useEffect(() => {
    if (!openTarget || !inboxView || handled.current === openTarget.n) return;
    if (openTarget.stale && inboxView === openTarget.stale) return;
    handled.current = openTarget.n;
    const t = chatTargetOfNotice(inboxView, openTarget);
    if (t) openChat(t);
    else setMark({ id: openTarget.id, n: openTarget.n });
  }, [openTarget, inboxView, openChat]);
  // 読み直しが返らなくても、押した通知を放っておかない（ローカルの受信箱で決める）。
  useEffect(() => {
    if (!openTarget?.stale) return;
    const n = openTarget.n;
    const t = setTimeout(() => setOpenTarget((o) => (o && o.n === n ? { ...o, stale: null } : o)), 6000);
    return () => clearTimeout(t);
  }, [openTarget]);
  // 読めなかった会話はページを閉じ、受信箱に印だけ付ける（今までの振る舞い）。
  const onChatGone = useCallback(() => {
    setChat(null);
    setOpenTarget((o) => {
      if (o) setMark({ id: o.id, n: o.n });
      return o;
    });
  }, []);
  const onChatUnpaired = useCallback(
    (reason?: UnpairedReason) => {
      void clearPairing();
      onUnpaired(reason);
    },
    [onUnpaired],
  );

  const onWantRefresh = useCallback(() => setRefresh((n) => n + 1), []);
  // key は新しい会話の画面を開いたときの鍵。画像もこの鍵で封じてあるので、依頼も同じ世代で封じる（受信箱が後で新しい世代を読んでも替えない）。
  const onLaunch = (spec: LaunchSpec, key: PhoneKey): void => {
    if (screen.kind !== 'inbox') return;
    run.current?.cancel();
    launchNo.current += 1;
    const no = launchNo.current;
    setLaunch({ spec, state: { kind: 'sending' }, open: true });
    run.current = startLaunch(screen.pairing, key, spec, {
      everyMs: launchEveryMs,
      giveUpMs: launchGiveUpMs,
      onState: (state) => {
        if (launchNo.current !== no) return;
        if (state.kind === 'unpaired') {
          void clearPairing();
          onUnpaired(state.reason);
          return;
        }
        setLaunch((l) => (l ? { ...l, state } : l));
        // 始まったら受信箱を読み直す（実行中の行に出る）。
        if (state.kind === 'started') setRefresh((n) => n + 1);
      },
    });
    onCloseSheet();
  };
  const reconnect = (): void => {
    void clearPairing();
    onUnpaired();
  };
  const reloadKeys = useCallback(async (): Promise<Keyring> => {
    if (screen.kind !== 'inbox') return new Map();
    return refreshPhoneKeys(screen.pairing, screen.pair);
  }, [screen]);

  if (screen.kind === 'loading') return <div className="boot" />;
  if (screen.kind === 'join' && screen.guide) return <InstallGuide expiresAt={expiryOf(screen.pairText)} onContinue={() => setScreen({ ...screen, guide: false })} />;
  if (screen.kind === 'join')
    return (
      <JoinScreen
        pairText={screen.pairText}
        onEnter={onEnter}
        notice={screen.notice ?? null}
        resume={screen.resume ?? null}
        wait={keyboxWait}
        onBack={screen.rescan ? () => setScreen({ kind: 'loading' }) : undefined}
      />
    );
  return (
    <>
      <div ref={underRef} className={`under${chat && !chat.leaving ? ' pushed' : ''}`} inert={(!!sheet && !sheet.leaving) || !!launch?.open || !!settings?.open || (!!chat && !chat.leaving)}>
        <InboxScreen
          pairing={screen.pairing}
          keys={screen.keys}
          reloadKeys={reloadKeys}
          onKeys={onKeys}
          onUnpaired={onUnpaired}
          onNewSession={onNewSession}
          onSettings={onSettings}
          onView={setInboxView}
          refresh={refresh}
          onOpenChat={openChat}
          openSession={mark}
        />
      </div>
      {settings && (
        <SettingsScreen
          key={settings.n}
          open={settings.open}
          pairing={screen.pairing}
          view={inboxView}
          onClose={onCloseSettings}
          onRescan={onRescan}
          onLeft={onLeft}
        />
      )}
      <SwipeNav
        page={
          chat &&
          (chat.ghost ? (
            <ChatGhost target={chat.target} />
          ) : (
            <ChatScreen
              key={chat.n}
              target={chat.target}
              pairing={screen.pairing}
              phoneKey={chat.key}
              skewMs={inboxView?.skewMs}
              leaving={chat.leaving}
              onClose={onCloseChat}
              onUnpaired={onChatUnpaired}
              onGone={onChatGone}
            />
          ))
        }
        entry={chat?.entry ?? 'tap'}
        under={underRef}
        forward={!!ahead && !sheet && !settings?.open && !launch?.open}
        peek={peek}
        onBack={onSwipeBack}
        onForwardStart={onForwardStart}
        onForwardDone={onForwardDone}
        onForwardCancel={onForwardCancel}
      />

      {sheet && (
        <NewSessionScreen key={sheet.n} view={sheet.view} pairing={screen.pairing} phoneKey={screen.current} leaving={sheet.leaving} onClose={onCloseSheet} onLaunch={onLaunch} />
      )}
      {launch && (
        <LaunchSheet
          spec={launch.spec}
          state={launch.state}
          view={inboxView}
          open={launch.open}
          onClose={() => setLaunch((l) => (l ? { ...l, open: false } : l))}
          onRetry={() => run.current?.retry()}
          onReconnect={reconnect}
          onWantRefresh={onWantRefresh}
          onOpenChat={(t) => {
            setLaunch((l) => (l ? { ...l, open: false } : l));
            openChat(t);
          }}
        />
      )}
    </>
  );
}
