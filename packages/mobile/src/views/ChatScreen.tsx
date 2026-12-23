import { peerChatJa } from '@agent-hangar/shared/src/i18n/ja/peerChat.ts';
import { isRemoteControlUrl } from '@agent-hangar/shared/src/mobileCrypto.ts';
import { PEER_CHAT_TEXT_MAX_BYTES, askTextValid, type PeerChatAsk, type PeerChatItem, type PeerChatOp, type PeerChatReply } from '@agent-hangar/shared/src/peerChat.ts';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { clearNoticesWhileOpen } from '../push.ts';
import { CHAT_TAIL_WAIT_MS, applyChatState, applyOlder, chatCall, ChatError, emptyChat, trimChat, type ChatFailure, type ChatState } from '../chat.ts';
import { splitSentImages } from '../chatImages.ts';
import { useAttachments, type PutImage, type Shrink } from '../images.ts';
import type { UnpairedReason } from '../api.ts';
import { usePresence } from '../presence.ts';
import type { Pairing, PhoneKey } from '../store.ts';
import { AttachSheet } from './AttachSheet.tsx';
import { BottomSheet } from './BottomSheet.tsx';
import { ChatSuggest } from './ChatSuggest.tsx';
import { Thumbs } from './Composer.tsx';
import { ImageIcon } from './icons.tsx';
import { Fold, Reveal } from './Fold.tsx';
import { groupChat, ToolGroup } from './ChatTools.tsx';
import { Markdown } from './Markdown.tsx';

/** 会話のページが開く会話。通知から開いて受信箱の素に無い会話は、title が空で waiting が偽になる。 */
export type ChatTarget = {
  sessionId: string;
  deviceId: string;
  deviceName: string;
  projectName: string;
  title: string;
  /** PC がスマホからの送信を受けるか（caps.chat.input）。偽なら入力欄と中断を出さず、確認は答えられない。 */
  input: boolean;
  /** 通知から開いた。着いたら問いの位置まで送り、確認を軽く浮かせる（試作 3B）。 */
  focusAsk?: boolean;
  /** 受信箱の素に無い会話。1 度読めなければページを閉じて受信箱に印だけ付ける（onGone）。 */
  speculative?: boolean;
  /** 行の Remote Control の URL。isRemoteControlUrl を通るときだけ、メニューに「claude.ai で開く」を出す。 */
  rcUrl?: string | null;
  /** 会話のエージェント（Claude Code は null）。アカウントの切り替えは Claude Code の会話だけ。 */
  agent?: string | null;
  /** その PC のアカウントの名前（受信箱の素の accounts）。切り替えの候補。 */
  accounts?: string[];
  /** PC が停止の頼みを受ける（caps.chat.stop）。 */
  stop?: boolean;
  /** PC がスマホからの起動・再開を受ける（caps.launch が false でない）。偽なら止まった会話の入力欄を灰色にして送れなくする（試作の案 A）。 */
  launch?: boolean;
  /** PC が会話の送信に添えた画像を受ける（caps.chat.images、互換の版 14）。偽なら添付の ＋ を出さない。 */
  images?: boolean;
};

type Call = (op: PeerChatOp, o: { sessionId: string; signal?: AbortSignal }) => Promise<PeerChatReply>;

type Props = {
  target: ChatTarget;
  pairing: Pairing;
  /** ページを開いたときの、いちばん新しい世代のスマホ用の鍵。 */
  phoneKey: PhoneKey;
  /** Worker の時刻からスマホの時刻を引いた差（ms）。 */
  skewMs?: number;
  /** 閉じる動きの間。押せないようにして、右へ出て行く。 */
  leaving?: boolean;
  onClose: () => void;
  /** 接続が外された、期限が切れた（401）。 */
  onUnpaired: (reason?: UnpairedReason) => void;
  /** speculative の会話が読めなかった。 */
  onGone?: () => void;
  /** 試験で差し替える口と、読み直しの最短の間、操作の無い時間で待ちを止めるまでの長さ。 */
  deps?: { call?: Call; gapMs?: number; idleMs?: number; awaitMs?: number; putImage?: PutImage; shrink?: Shrink };
};

/**
 * 入力・送信・スクロールの無い時間がこれだけ続いたら、長い待ちを止めて「続きを読む」を出す（設計書 5.10 節）。
 * 見ている間は Durable Object がずっと稼働するので、開いたままのページで 1 日の無料枠を使い切らないため。
 */
export const CHAT_IDLE_MS = 10 * 60_000;

/** 読み直しの最短の間（Worker は 1 台 1 分 120 回まで。長い待ちが空振りで返り続けても 1 分 30 回に収める）。 */
export const CHAT_GAP_MS = 2_000;
/**
 * 送った文を渡し終えてから、作業中を一度も見ないまま印を出しておく上限。
 * /clear や /compact のように項目にならない文、止まった会話の再開が進まない場面で、印が残り続けないため。
 */
export const CHAT_AWAIT_MS = 15_000;
/** 上端からこの距離（px）まで送ったら、古い分を読む（試作の案 A）。 */
const OLDER_EDGE_PX = 40;
/**
 * 末尾に付いているとき、手元に持つ項目の上限。上へ読み足した分は、末尾へ戻ったら手放す（設計書 5.4 節）。
 * 最初の tail は約 100 項目なので、older の 3〜4 回分を持てる。
 */
const CHAT_KEEP_ITEMS = 400;
const WORKING = ['working'];
const NONE_KEYS: string[] = [];
/** 到着しなかったときの読み直しの間（1 回目、2 回目以降）。 */
const RETRY_MS = [5_000, 15_000] as const;
/** 会話が見つからない、または Claude Code の会話でないとき、読み続けても変わらない断り。 */
const FATAL = new Set(['session-unknown', 'not-claude']);

const textBytes = (s: string): number => new TextEncoder().encode(s).length;

/** 断りの文。PC の画面と同じ辞書から引く。 */
function refusalText(reason: string, device: string): string {
  const t = (k: keyof typeof peerChatJa): string => peerChatJa[k].replace('{device}', device);
  switch (reason) {
    case 'offline':
    case 'pc-offline':
    case 'pc-timeout':
      return t('peerChat.refusal.offline');
    case 'refused-by-setting':
      return t('peerChat.refusal.refusedBySetting');
    case 'not-claude':
      return t('peerChat.refusal.notClaude');
    case 'session-unknown':
      return t('peerChat.refusal.sessionUnknown');
    case 'expired':
      return t('peerChat.refusal.expired');
    case 'already-answered':
      return t('peerChat.refusal.alreadyAnswered');
    case 'ask-mismatch':
      return t('peerChat.refusal.askMismatch');
    case 'code-rejected':
      return t('peerChat.refusal.codeRejected');
    case 'resume-failed':
      return t('peerChat.refusal.resumeFailed');
    case 'queue-expired':
      return t('peerChat.refusal.queueExpired');
    case 'too-large':
      return t('peerChat.refusal.tooLarge');
    case 'rate':
    case 'rate-limited':
      return t('peerChat.refusal.rate');
    case 'host-error':
      return t('peerChat.refusal.hostError');
    default:
      return t('peerChat.refusal.other');
  }
}

/**
 * 送った文。PC が渡すまで薄く出す。baseline は送ったときに見えていた項目で、新しい同じ文の項目が到着したら外す。
 * queueId は PC が預けたときの答えの ID。あれば押して取り消し・中断して送信ができる。
 */
type Local = { id: string; text: string; baseline: Set<string>; queueId?: string; /** 添えた画像のサムネイル（URL.createObjectURL）。外すときに放す。 */ images?: string[] };

/** 仮の行の画像のサムネイルを放す。 */
const releaseLocal = (l: Local): void => {
  for (const u of l.images ?? []) URL.revokeObjectURL(u);
};

/** 押して開いた預けた文（シートの中身）。 */
type Picked = { queueId: string; text: string };

export function ChatScreen({ target, pairing, phoneKey, skewMs, leaving, onClose, onUnpaired, onGone, deps }: Props): ReactNode {
  const [chat, setChat] = useState<ChatState>(emptyChat);
  const [phase, setPhase] = useState<'loading' | 'live' | 'failed'>('loading');
  const [failure, setFailure] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [draft, setDraft] = useState('');
  /** 入力欄。`/` と `@` の候補が打っている所とフォーカスを読む（段 3）。 */
  const ta = useRef<HTMLTextAreaElement>(null);
  const [focused, setFocused] = useState(false);
  const [caret, setCaret] = useState(0);
  /** 候補やキーで書き換えたあと、打っている所を動かす先。 */
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const c = pendingCaret.current;
    if (c === null) return;
    pendingCaret.current = null;
    ta.current?.setSelectionRange(c, c);
    setCaret(c);
  }, [draft]);
  const [sending, setSending] = useState(false);
  /**
   * 送ってから、元の PC が作業中と答えるまでの間（試作の案 B）。tail は最短 2 秒の間を空けるので、その間も作業中の印を出す。
   * 作業中か入力待ちを見たら状態に任せて外す。送れなかったときも外す。
   * 送った文が届いた tail がまだアイドルなら残し、そのあとのアイドルの tail をもう 1 回受けたら外す（届いた直後に消えて、次の周期で出直すちらつきを避ける）。
   * 渡し終えてから CHAT_AWAIT_MS のうちに作業中を見なければ外す。
   */
  const [awaiting, setAwaiting] = useState(false);
  /** 受けた tail の数。送った文が届いた tail のあとに、もう 1 回受けたかを数える。 */
  const [tailSeq, setTailSeq] = useState(0);
  /** 送った文が届いた（仮の行が無くなった）ときの tailSeq。まだなら null。 */
  const arrivedSeq = useRef<number | null>(null);
  const awaitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (awaitTimer.current) clearTimeout(awaitTimer.current); }, []);
  const [locals, setLocals] = useState<Local[]>([]);
  const localsRef = useRef(locals);
  localsRef.current = locals;
  // 閉じたら、仮の行の画像のサムネイルを放す。
  useEffect(() => () => { for (const l of localsRef.current) releaseLocal(l); }, []);
  /** 押して開いた預けた文。閉じる動きの間も文を出しておくため、最後のものを lastPicked に残す。 */
  const [picked, setPicked] = useState<Picked | null>(null);
  const lastPicked = useRef<Picked | null>(null);
  if (picked) lastPicked.current = picked;
  /** 取り消した、中断して送信を頼んだ預けた文の queueId。 */
  const [cancelled, setCancelled] = useState<string[]>([]);
  const [rushing, setRushing] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  /** 答えを送って、結果を待っている確認の askId と、自分が答えた確認の選択肢の名前。 */
  const [answering, setAnswering] = useState<string[]>([]);
  const [answered, setAnswered] = useState<Record<string, string>>({});
  /** 操作の無い時間で待ちを止めている。 */
  const [idle, setIdle] = useState(false);
  /** older を頼んでいる。 */
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderBusy = useRef(false);
  /** older の答えを足す直前の箱の高さと位置。足したあと、増えた高さだけ下げて見ている位置を保つ。 */
  const anchor = useRef<{ height: number; top: number } | null>(null);
  /** メニュー（⋯）。accounts はアカウントの切り替えの候補を出している。 */
  const [menu, setMenu] = useState<'closed' | 'main' | 'accounts'>('closed');
  const [key] = useState(() => phoneKey);
  const lastActive = useRef(Date.now());
  /** 止めた待ちを再開する口（止めている間だけある）。 */
  const wake = useRef<(() => void) | null>(null);
  /** 操作を数える。待ちを止めていたら、すぐ読み直して再開する。 */
  const touch = useCallback((): void => {
    lastActive.current = Date.now();
    const w = wake.current;
    wake.current = null;
    w?.();
  }, []);
  const scroller = useRef<HTMLDivElement>(null);
  const seen = useRef<Set<string> | null>(null);
  const focusDone = useRef(false);
  const stick = useRef(true);
  const alive = useRef(true);
  const handlers = useRef({ onUnpaired, onGone });
  handlers.current = { onUnpaired, onGone };
  const skew = useRef(skewMs);
  skew.current = skewMs;
  const call = useCallback<Call>(
    (op, o) => (deps?.call ? deps.call(op, o) : chatCall(pairing, key, target.deviceId, op, { ...o, skewMs: skew.current })),
    [deps, pairing, key, target.deviceId],
  );
  /** 添付の画像の置き場の ID（/m/blobs/<ID>/<番号>）。送れたら次の置き場に替える。 */
  const [blobId, setBlobId] = useState(() => globalThis.crypto.randomUUID());
  const att = useAttachments({ pairing, key, launchId: blobId, put: deps?.putImage, shrink: deps?.shrink });
  const [attachOpen, setAttachOpen] = useState(false);
  /** PC が画像を受ける（caps.chat.images）ときだけ、入力中に ＋ を出す。 */
  const canAttach = target.input && target.images === true;
  const gapMs = deps?.gapMs ?? CHAT_GAP_MS;
  const idleMs = deps?.idleMs ?? CHAT_IDLE_MS;
  const awaitMs = deps?.awaitMs ?? CHAT_AWAIT_MS;

  // 会話を開いている間は、この会話の通知を閉じる（開いたときと、画面に戻ったとき）。
  useEffect(() => clearNoticesWhileOpen(target.sessionId), [target.sessionId]);

  // 監視：tail を長く待ち、返ったらすぐ次を頼む（見えている間だけ）。
  useEffect(() => {
    alive.current = true;
    const ctl = new AbortController();
    let cursor: string | null = null;
    let first = true;
    let errors = 0;
    const nap = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        const t = setTimeout(resolve, ms);
        ctl.signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
      });
    const visible = (): Promise<void> =>
      document.visibilityState === 'visible' || ctl.signal.aborted
        ? Promise.resolve()
        : new Promise((resolve) => {
            const on = (): void => {
              if (document.visibilityState !== 'visible') return;
              document.removeEventListener('visibilitychange', on);
              // 画面に戻ったのは、見に来た操作として数える（戻った直後に「続きを読む」で止めない）。
              lastActive.current = Date.now();
              resolve();
            };
            document.addEventListener('visibilitychange', on);
            ctl.signal.addEventListener('abort', () => (document.removeEventListener('visibilitychange', on), resolve()), { once: true });
          });
    const fail = (reason: string): void => {
      if (!alive.current) return;
      if (target.speculative) handlers.current.onGone?.();
      setFailure(reason);
      setPhase('failed');
    };
    // 操作の無い時間が続いたら、操作か「続きを読む」まで待ちを止める。
    const awake = (): Promise<void> =>
      first || Date.now() - lastActive.current < idleMs
        ? Promise.resolve()
        : new Promise((resolve) => {
            setIdle(true);
            const done = (): void => {
              wake.current = null;
              if (alive.current) setIdle(false);
              resolve();
            };
            wake.current = done;
            ctl.signal.addEventListener('abort', done, { once: true });
          });
    void (async () => {
      while (!ctl.signal.aborted) {
        await visible();
        await awake();
        if (ctl.signal.aborted) return;
        const began = Date.now();
        try {
          const reply = await call({ t: 'tail', after: cursor, waitMs: first ? 0 : CHAT_TAIL_WAIT_MS }, { sessionId: target.sessionId, signal: ctl.signal });
          if (ctl.signal.aborted) return;
          if (!reply.ok) {
            if (FATAL.has(reply.reason)) return fail(reply.reason);
            if (first && target.speculative) return fail(reply.reason);
            throw new ChatError('pc-offline');
          }
          if (reply.state) {
            const st = reply.state;
            cursor = st.cursor ?? cursor;
            // 渡せずに消えた自分の文は、仮の行を外して入力欄に戻す（PC の画面と同じ）。
            const gone = new Set((st.gone ?? []).map((g) => g.queueId));
            const back = localsRef.current.filter((l) => l.queueId !== undefined && gone.has(l.queueId));
            if (back.length > 0) {
              const ids = new Set(back.map((l) => l.id));
              setLocals((ls) => ls.filter((l) => !ids.has(l.id)));
              setDraft((d) => [d.trim(), ...back.map((l) => l.text)].filter(Boolean).join('\n'));
            }
            setChat((c) => {
              const n = applyChatState(c, st);
              return stick.current ? trimChat(n, CHAT_KEEP_ITEMS) : n;
            });
          }
          first = false;
          errors = 0;
          setOffline(false);
          setPhase('live');
          setTailSeq((n) => n + 1);
        } catch (e) {
          if (ctl.signal.aborted) return;
          if (e instanceof ChatError) {
            if (e.failure === 'unpaired') {
              handlers.current.onUnpaired(e.unpairedReason);
              return;
            }
            if (first && (target.speculative || e.failure === 'not-found' || e.failure === 'unsupported')) return fail(e.failure);
          }
          setOffline(true);
          await nap(RETRY_MS[Math.min(errors, RETRY_MS.length - 1)]!);
          errors += 1;
          continue;
        }
        const rest = gapMs - (Date.now() - began);
        if (rest > 0) await nap(rest);
      }
    })();
    return () => {
      alive.current = false;
      ctl.abort();
    };
  }, [call, target.sessionId, target.speculative, gapMs, idleMs]);

  // 送ってからの印を外す（awaiting の説明を見る）。
  useEffect(() => {
    if (!awaiting) return;
    if (chat.status === 'busy' || chat.status === 'waiting') return setAwaiting(false);
    if (locals.length > 0) return;
    if (arrivedSeq.current === null) arrivedSeq.current = tailSeq;
    else if (tailSeq > arrivedSeq.current) setAwaiting(false);
  }, [awaiting, chat.status, locals.length, tailSeq]);

  // 送った文が会話の項目として到着したら、薄い仮の行を外す。
  useEffect(() => {
    setLocals((ls) => {
      // 画像を添えた文は、PC が末尾にパスの行を足して渡すので、その行を外して比べる。
      const next = ls.filter((l) => !chat.items.some((i) => i.kind === 'user' && !l.baseline.has(i.uuid) && splitSentImages(i.text).body.trim() === l.text.trim()));
      if (next.length === ls.length) return ls;
      for (const l of ls) if (!next.includes(l)) releaseLocal(l);
      return next;
    });
  }, [chat.items]);

  // 新しく受信した項目は軽く浮かせる（一度に来たものは少しずつ遅らせる）。最初に並べたものは動かさない。
  const fresh = new Map<string, number>();
  if (seen.current) {
    let n = 0;
    for (const i of chat.items) if (!seen.current.has(i.uuid)) fresh.set(i.uuid, n++);
  }
  useLayoutEffect(() => {
    if (phase === 'live' && !seen.current) seen.current = new Set(chat.items.map((i) => i.uuid));
    else if (seen.current) for (const i of chat.items) seen.current.add(i.uuid);
  });

  const busy = chat.status === 'busy';
  /** 末尾の作業中の印（試作の案 B）。入力待ちは確認のカードが代わりに出るので出さない。 */
  const working = phase === 'live' && (busy || (awaiting && chat.status !== 'waiting'));
  const workingNow = usePresence(working ? WORKING : NONE_KEYS, (k) => k);
  const activity = busy && chat.activity ? [chat.activity.tool, chat.activity.summary].map((x) => x.trim()).filter(Boolean).join(' · ') : '';

  // 位置：最初は末尾（通知から開いたときは問いの位置）。あとは、末尾にいれば末尾に付いていく。
  useLayoutEffect(() => {
    const box = scroller.current;
    if (!box || phase !== 'live') return;
    const a = anchor.current;
    if (a) {
      anchor.current = null;
      box.scrollTop = a.top + (box.scrollHeight - a.height);
      return;
    }
    if (!focusDone.current) {
      focusDone.current = true;
      const ask = target.focusAsk ? [...box.querySelectorAll<HTMLElement>('[data-open-ask]')].pop() : undefined;
      if (ask) box.scrollTop = Math.max(0, ask.offsetTop - box.offsetTop - 120);
      else box.scrollTop = box.scrollHeight;
      return;
    }
    if (stick.current) box.scrollTop = box.scrollHeight;
  }, [chat.items, locals.length, phase, target.focusAsk, working, activity]);
  const onScroll = (): void => {
    const box = scroller.current;
    if (!box) return;
    stick.current = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    if (box.scrollTop <= OLDER_EDGE_PX) void loadOlder();
  };

  // 古い分：上端まで送ったら 1 回だけ頼み、答えを先頭に足す。断りは more を変えない（また上端へ送れば頼み直す）。
  const loadOlder = async (): Promise<void> => {
    const before = chat.items[0]?.uuid;
    if (olderBusy.current || phase !== 'live' || !chat.olderMore || !before) return;
    olderBusy.current = true;
    setLoadingOlder(true);
    let r: PeerChatReply | null = null;
    try {
      r = await call({ t: 'older', before }, { sessionId: target.sessionId });
    } catch (e) {
      if (e instanceof ChatError && e.failure === 'unpaired') onUnpaired(e.unpairedReason);
    }
    if (!alive.current) return;
    olderBusy.current = false;
    setLoadingOlder(false);
    if (!r?.ok) return;
    // 古い接続先（older が付かない）は、無いものとして止める。
    const older = r.older ?? { items: [], more: false };
    const box = scroller.current;
    if (box && older.items.length > 0) anchor.current = { height: box.scrollHeight, top: box.scrollTop };
    setChat((c) => applyOlder(c, older.items, older.more));
  };

  /** 操作を送る。断りは欄の下に出す。say で、その操作に固有の断りの文に差し替える。 */
  const run = async (op: PeerChatOp, say: Partial<Record<string, string>> = {}): Promise<PeerChatReply | null> => {
    try {
      const r = await call(op, { sessionId: target.sessionId });
      if (!r.ok) setNotice(say[r.reason] ?? refusalText(r.reason, target.deviceName));
      return r;
    } catch (e) {
      if (e instanceof ChatError && e.failure === 'unpaired') onUnpaired(e.unpairedReason);
      else setNotice(refusalText(e instanceof ChatError ? (e.failure satisfies ChatFailure) : 'other', target.deviceName));
      return null;
    }
  };

  /** 止まった会話は、送るボタンを「再開」にし、resume-send で再開して送る（試作の案 A）。 */
  const stopped = chat.status === 'stopped';
  /** PC がスマホからの再開を受けない（phoneLaunchAccept が切）。止まった会話の入力欄を灰色にする（試作の案 A）。 */
  const noResume = stopped && target.launch === false;
  /** 置き終えた画像（PC が受けないときは添えない）。置いている途中か失敗した画像があれば送れない。 */
  const ready = canAttach ? att.ready : [];
  const canSend = !sending && !noResume && textBytes(draft) <= PEER_CHAT_TEXT_MAX_BYTES && (draft.trim() !== '' || ready.length > 0) && !(canAttach && (att.busy || att.failed));
  const send = async (): Promise<void> => {
    const text = draft.trim();
    if (!canSend) return;
    setSending(true);
    setAwaiting(true);
    arrivedSeq.current = null;
    if (awaitTimer.current) clearTimeout(awaitTimer.current);
    awaitTimer.current = null;
    setNotice(null);
    touch();
    const images = ready.map((i) => ({ n: i.n, mime: i.mime, bytes: i.data.length }));
    const local: Local = { id: globalThis.crypto.randomUUID(), text, baseline: new Set(chat.items.map((i) => i.uuid)), ...(ready.length > 0 ? { images: ready.map((i) => URL.createObjectURL(new Blob([i.data as BlobPart], { type: i.mime }))) } : {}) };
    setLocals((ls) => [...ls, local]);
    setDraft('');
    stick.current = true;
    // 画像は置き場の ID（blobId）で渡す。PC は /m/blobs/<blobId>/<番号> から取る（互換の版 14）。
    const extra = images.length > 0 ? { blobId } : {};
    const r = await run(stopped ? { t: 'resume-send', text, images, waitMs: 10_000, ...extra } : { t: 'send', text, images, waitMs: 10_000, ...extra });
    if (!alive.current) return;
    setSending(false);
    if (!r?.ok) {
      setAwaiting(false);
      // 画像は残し、同じ置き場のまま送り直せるようにする（PC は断ったときに置き場を消さない）。
      releaseLocal(local);
      setLocals((ls) => ls.filter((l) => l.id !== local.id));
      setDraft((d) => d || text);
      return;
    }
    awaitTimer.current = setTimeout(() => {
      awaitTimer.current = null;
      if (alive.current) setAwaiting(false);
    }, awaitMs);
    if (images.length > 0) {
      att.clear();
      setBlobId(globalThis.crypto.randomUUID());
    }
    if (r.queueId) {
      const queueId = r.queueId;
      setLocals((ls) => ls.map((l) => (l.id === local.id ? { ...l, queueId } : l)));
    }
  };

  // 預けた文（試作の案 B）：押すとシートを出し、中断して送信か取り消すを選ぶ。
  const cancelQueued = async (p: Picked): Promise<void> => {
    setPicked(null);
    setNotice(null);
    touch();
    const r = await run({ t: 'cancel', queueId: p.queueId }, { 'queue-expired': peerChatJa['peerChat.notice.cancelLate'] });
    if (!alive.current || !r?.ok) return;
    setCancelled((c) => [...c, p.queueId]);
    setLocals((ls) => ls.filter((l) => l.queueId !== p.queueId));
    setDraft((d) => [d.trim(), p.text].filter(Boolean).join('\n'));
  };
  const rushQueued = async (p: Picked): Promise<void> => {
    setPicked(null);
    setNotice(null);
    touch();
    setRushing((s) => [...s, p.queueId]);
    const r = await run({ t: 'rush', queueId: p.queueId }, { 'ask-mismatch': peerChatJa['peerChat.notice.rushAskOpen'].replace('{device}', target.deviceName) });
    // 通ったら、吹き出しが会話の項目に変わるまで「中断して送信しています」を出しておく。
    if (alive.current && !r?.ok) setRushing((s) => s.filter((x) => x !== p.queueId));
  };

  const answer = async (ask: PeerChatAsk, keys: string[], label: string, text?: string): Promise<'code-rejected' | void> => {
    touch();
    setAnswering((a) => [...a, ask.askId]);
    setNotice(null);
    const r = await run({ t: 'answer', askId: ask.askId, keys, ...(text ? { text } : {}) });
    if (!alive.current) return;
    setAnswering((a) => a.filter((x) => x !== ask.askId));
    if (r?.ok) setAnswered((m) => ({ ...m, [ask.askId]: label }));
    // ログインのコードが断られた。確認は元の PC が方法の選択へ戻すまで残るので、欄で知らせる。
    else if (r && !r.ok && r.reason === 'code-rejected') return 'code-rejected';
  };

  const interrupt = async (): Promise<void> => {
    setNotice(null);
    touch();
    await run({ t: 'interrupt' });
  };

  // メニュー（試作の案 A）：claude.ai で開く、アカウントの切り替え、停止。出せる項目が無ければボタンも出さない。
  const rcUrl = target.rcUrl && isRemoteControlUrl(target.rcUrl) ? target.rcUrl : null;
  const otherAccounts = (target.accounts ?? []).filter((a) => a !== chat.account);
  const canSwitch = target.input && (target.agent ?? null) === null && (target.accounts ?? []).length > 1 && otherAccounts.length > 0;
  const canStop = target.input && target.stop === true && chat.status !== null && chat.status !== 'stopped';
  const hasMenu = rcUrl !== null || canSwitch || canStop;
  const stopSession = async (): Promise<void> => {
    setMenu('closed');
    setNotice(null);
    touch();
    await run({ t: 'stop' });
  };
  const switchTo = async (account: string): Promise<void> => {
    setMenu('closed');
    setNotice(null);
    touch();
    await run({ t: 'switch-account', account });
  };

  const empty = phase === 'live' && chat.items.length === 0 && locals.length === 0;
  const sub = [target.projectName, target.deviceName].filter(Boolean).join(' · ');
  const hostOnly = peerChatJa['peerChat.ask.hostOnly'].replace('{device}', target.deviceName);
  const unanswerable = peerChatJa['peerChat.ask.unanswerable'].replace('{device}', target.deviceName);

  return (
    <div className={`chat ${leaving ? 'leaving' : ''}`} role="dialog" aria-modal="true" aria-label={target.title || target.projectName} inert={leaving}>
      <div className="chat-head">
        <button type="button" className="chat-back" aria-label="戻る" onClick={onClose}>
          ‹
        </button>
        <div className="chat-title">
          <b>{target.title || target.projectName}</b>
          <span>
            <i className={`st ${chat.status ?? ''}`} aria-hidden="true" />
            {sub}
          </span>
        </div>
        <div className="chat-tools">
          {target.input && busy && (
            <button type="button" className="chat-icon chat-stop" aria-label={peerChatJa['peerChat.composer.interrupt']} onClick={() => void interrupt()}>
              <span aria-hidden="true">■</span>
            </button>
          )}
          {hasMenu && (
            <button type="button" className="chat-icon chat-more" aria-label="メニュー" aria-haspopup="dialog" aria-expanded={menu !== 'closed'} onClick={() => { touch(); setMenu('main'); }}>
              <span aria-hidden="true">⋯</span>
            </button>
          )}
        </div>
      </div>

      <div className="chat-scroll" ref={scroller} onScroll={onScroll} onWheel={touch} onTouchStart={touch} onTouchMove={touch} onKeyDown={touch} data-testid="chat-scroll">
        <div className="chat-items">
          {loadingOlder && <span className="chat-older-spin m-fade" role="status" aria-label={peerChatJa['peerChat.log.loading']} />}
          {phase === 'loading' && <p className="chat-note m-fade">{peerChatJa['peerChat.log.loading']}</p>}
          {phase === 'failed' && <p className="chat-note m-fade" role="status">{refusalText(failure ?? 'other', target.deviceName)}</p>}
          {empty && <p className="chat-note m-fade">{peerChatJa['peerChat.log.empty']}</p>}
          {groupChat(chat.items).map((row) => {
            if (row.kind === 'tools') {
              const rises = row.items.map((it) => fresh.get(it.uuid)).filter((n): n is number => n !== undefined);
              const rise = rises.length > 0 ? Math.min(...rises) : null;
              return <ToolGroup key={row.key} items={row.items} cls={rise === null ? '' : ' m-rise'} style={riseStyle(rise)} />;
            }
            const it = row.item;
            return (
            <ChatItem
              key={it.uuid}
              item={it}
              rise={fresh.has(it.uuid) ? fresh.get(it.uuid)! : null}
              focus={!!target.focusAsk && !focusDone.current && !!it.ask && !it.ask.answered}
              input={target.input}
              hostOnly={hostOnly}
              unanswerable={unanswerable}
              busyAsk={!!it.ask && answering.includes(it.ask.askId)}
              myLabel={it.ask ? (answered[it.ask.askId] ?? null) : null}
              onAnswer={answer}
            />
            );
          })}
          {chat.queued
            .filter((q) => !cancelled.includes(q.queueId) && !locals.some((l) => l.queueId === q.queueId))
            .map((q) =>
              q.from.deviceId === pairing.deviceId ? (
                <Pending key={q.queueId} text={q.text} tap={q.state === 'waiting' ? { queueId: q.queueId, text: q.text } : null} rushing={rushing.includes(q.queueId)} onPick={setPicked} />
              ) : (
                <div key={q.queueId} className="it-user pending">
                  {q.text}
                  <small>{q.from.deviceName}</small>
                </div>
              ),
            )}
          {locals.map((l) => {
            const q = l.queueId !== undefined ? chat.queued.find((x) => x.queueId === l.queueId) : undefined;
            const tap = l.queueId !== undefined && q?.state !== 'delivering' ? { queueId: l.queueId, text: l.text } : null;
            return <Pending key={l.id} text={l.text} images={l.images} tap={tap} rushing={l.queueId !== undefined && rushing.includes(l.queueId)} rise onPick={setPicked} />;
          })}
          {workingNow.map((p) => (
            // 入りは高さを伸ばさず薄れから現す（末尾に付いているときのスクロールがずれないように）。出るときは折りたたむ。
            <Fold key={p.key} phase={p.phase === 'enter' ? 'initial' : p.phase} className="chat-working-f">
              <div className="chat-working" role="img" aria-label={peerChatJa['peerChat.status.busy']}>
                <span className="chat-working-mk" aria-hidden="true" />
                {activity && (
                  <span key={activity} className="chat-working-tx">
                    {activity}
                  </span>
                )}
              </div>
            </Fold>
          ))}
          {idle && phase === 'live' && (
            <button type="button" className="chat-more-read m-fade" onClick={touch}>
              続きを読む
            </button>
          )}
        </div>
      </div>

      {notice && (
        <p className="chat-notice m-fade" role="status">
          {notice}
        </p>
      )}
      {offline && phase === 'live' && (
        <p className="chat-notice m-fade" role="status">
          {peerChatJa['peerChat.status.offline']}
        </p>
      )}
      {canAttach && att.notice && (
        <p className="chat-notice m-fade" role="status">
          {att.notice}
        </p>
      )}
      {target.input && phase !== 'failed' && (
        <div className="chat-bottom">
          {/* 添えた画像は、入力欄の上に新規の欄と同じサムネイルで並べる（試作の案 A）。 */}
          {canAttach && att.items.length > 0 && (
            <div className="chat-attach">
              <Thumbs att={att} />
            </div>
          )}
          {!noResume && (
            <ChatSuggest
              ta={ta}
              value={draft}
              caret={caret}
              focused={focused}
              onEdit={(v, c) => {
                pendingCaret.current = c;
                setDraft(v);
                touch();
              }}
              call={(op) => call(op, { sessionId: target.sessionId })}
              pcName={target.deviceName}
              agent={target.agent ?? null}
              extraKeys={
                canAttach ? (
                  <button type="button" className="cm-tl plus" aria-label="画像を添付" onClick={() => setAttachOpen(true)}>
                    ＋
                  </button>
                ) : undefined
              }
            />
          )}
          <div className={`chat-composer${noResume ? ' off' : ''}`}>
            <textarea
              ref={ta}
              rows={1}
              aria-label={peerChatJa['peerChat.composer.label']}
              disabled={noResume}
              placeholder={noResume ? `${target.deviceName} では再開できません` : stopped ? '再開して送る…' : '返信'}
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                setCaret(e.target.selectionStart ?? e.target.value.length);
                touch();
              }}
              onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
              onFocus={(e) => {
                setFocused(true);
                setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
              }}
              onBlur={() => setFocused(false)}
              onInput={(e) => {
                const el = e.currentTarget;
                el.style.height = 'auto';
                el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
              }}
            />
            {stopped ? (
              <button type="button" className="chat-send resume m-fade" disabled={!canSend} onClick={() => void send()}>
                再開
              </button>
            ) : (
              <button type="button" className="chat-send" aria-label={peerChatJa['peerChat.composer.send']} disabled={!canSend} onClick={() => void send()}>
                ↑
              </button>
            )}
          </div>
        </div>
      )}
      <AttachSheet open={attachOpen && canAttach} onClose={() => setAttachOpen(false)} onFiles={(files) => void att.add(files)} />
      <BottomSheet open={menu !== 'closed'} title={menu === 'accounts' ? 'アカウントを切り替え' : target.title || target.projectName} titleHidden={menu !== 'accounts'} onClose={() => setMenu('closed')}>
        {/* 「アカウントを切り替え」を押すと、同じシートの中身を候補の一覧に差し替える（2026-12-03 に利用者が試作の案 A を選んだ）。 */}
        {menu === 'accounts' ? (
          <div className="chat-menu m-fade" key="accounts">
            {(target.accounts ?? []).map((a) => (
              <button key={a} type="button" className="chat-menu-it" disabled={a === chat.account} aria-current={a === chat.account ? 'true' : undefined} onClick={() => void switchTo(a)}>
                <span className="ic" aria-hidden="true">{a === chat.account ? '✓' : ''}</span>
                {a}
              </button>
            ))}
          </div>
        ) : (
          <div className="chat-menu">
            {rcUrl && (
              <a className="chat-menu-it" href={rcUrl} target="_blank" rel="noopener noreferrer" onClick={() => setMenu('closed')}>
                <span className="ic" aria-hidden="true">↗</span>
                claude.ai で開く
              </a>
            )}
            {canSwitch && (
              <button type="button" className="chat-menu-it" onClick={() => setMenu('accounts')}>
                <span className="ic" aria-hidden="true">⇄</span>
                アカウントを切り替え
              </button>
            )}
            {canStop && (
              <button type="button" className="chat-menu-it danger" onClick={() => void stopSession()}>
                <span className="ic" aria-hidden="true">■</span>
                停止
              </button>
            )}
          </div>
        )}
      </BottomSheet>
      {/* 預けた文のシート（試作の案 B）。⋯ のメニューと同じ形で、文を上に引いて出す。 */}
      <BottomSheet open={picked !== null} title={lastPicked.current?.text ?? ''} titleHidden onClose={() => setPicked(null)}>
        {lastPicked.current && (
          <div className="chat-menu">
            <p className="chat-quote" aria-hidden="true">
              {lastPicked.current.text}
            </p>
            <button type="button" className="chat-menu-it" onClick={() => picked && void rushQueued(picked)}>
              <span className="ic" aria-hidden="true">⏭</span>
              {peerChatJa['peerChat.queued.rush']}
            </button>
            <button type="button" className="chat-menu-it danger" onClick={() => picked && void cancelQueued(picked)}>
              <span className="ic" aria-hidden="true">✕</span>
              {peerChatJa['peerChat.queued.cancel']}
            </button>
          </div>
        )}
      </BottomSheet>
    </div>
  );
}

/** 自分の預けた文の吹き出し。PC がまだ渡していなければ押せる（tap）。 */
function Pending({ text, images, tap, rushing, rise, onPick }: { text: string; images?: string[]; tap: Picked | null; rushing: boolean; rise?: boolean; onPick: (p: Picked) => void }): ReactNode {
  const cls = `it-user pending${rise ? ' m-rise' : ''}`;
  const body = (
    <>
      {images && images.length > 0 && (
        <span className="it-ims" aria-hidden="true">
          {images.map((u, i) => (
            <img key={i} src={u} alt="" />
          ))}
        </span>
      )}
      {text}
      {rushing && <small>{peerChatJa['peerChat.queued.rushing']}</small>}
    </>
  );
  if (!tap || rushing) return <div className={cls}>{body}</div>;
  return (
    <button type="button" className={`${cls} tap`} aria-haspopup="dialog" onClick={() => onPick(tap)}>
      {body}
    </button>
  );
}

type ItemProps = {
  item: PeerChatItem;
  rise: number | null;
  focus: boolean;
  input: boolean;
  hostOnly: string;
  unanswerable: string;
  busyAsk: boolean;
  myLabel: string | null;
  onAnswer: (ask: PeerChatAsk, keys: string[], label: string, text?: string) => Promise<'code-rejected' | void>;
};

/** 到着したばかりの項目の浮かせ方（riseIn、一度に来たものは 40ms ずつ遅らせる）。 */
const riseStyle = (n: number | null): CSSProperties | undefined => (n === null ? undefined : { animationDelay: `${n * 40}ms` });

function ChatItem({ item, rise, focus, input, hostOnly, unanswerable, busyAsk, myLabel, onAnswer }: ItemProps): ReactNode {
  const cls = rise === null ? '' : ' m-rise';
  if (item.ask) return <AskCard item={item} ask={item.ask} cls={rise === null && !focus ? '' : ' m-rise'} style={riseStyle(rise ?? 0)} input={input} hostOnly={hostOnly} unanswerable={unanswerable} busy={busyAsk} myLabel={myLabel} onAnswer={onAnswer} />;
  if (item.kind === 'user') {
    // PC が末尾に足した画像のパスの行は出さず、画像の印を枚数だけ出す（試作の案 A）。
    const sent = splitSentImages(item.text);
    return (
      <div className={`it-user${cls}`} style={riseStyle(rise)}>
        {sent.body}
        {sent.images > 0 && (
          <span className="it-imgs">
            {Array.from({ length: sent.images }, (_, i) => (
              <i key={i} role="img" aria-label="画像">
                <ImageIcon size={13} />
              </i>
            ))}
          </span>
        )}
        {item.from && <small>{item.from.deviceName}</small>}
      </div>
    );
  }
  if (item.kind === 'tool') {
    return (
      <div className={`it-tool${item.tool?.ok === false ? '' : ' ok'}${cls}`} style={riseStyle(rise)}>
        {item.tool ? `${item.tool.name} ${item.tool.summary}`.trim() : item.text}
      </div>
    );
  }
  if (item.kind === 'system') return <div className={`it-tool${cls}`} style={riseStyle(rise)}>{item.text}</div>;
  return (
    <div className={`it-as${cls}`} style={riseStyle(rise)}>
      <Markdown text={item.text} />
    </div>
  );
}

const OPEN = ['open'];
const NONE: string[] = [];

type AskProps = {
  item: PeerChatItem;
  ask: PeerChatAsk;
  cls: string;
  style: CSSProperties | undefined;
  input: boolean;
  hostOnly: string;
  unanswerable: string;
  busy: boolean;
  myLabel: string | null;
  onAnswer: ItemProps['onAnswer'];
};

/**
 * 選択肢の中身。番号の印は数字のキーにだけ付ける（Codex と opencode の once・deny などは印にしない）。
 * 説明（description）は名前の下に小さく出す。
 */
function OptBody({ o }: { o: PeerChatAsk['options'][number] }): ReactNode {
  return (
    <>
      {/^\d+$/.test(o.key) && <span className="k">{o.key}</span>}
      <span className="ask-opt-lb">
        <span>{o.label}</span>
        {o.description && <span className="ask-opt-desc">{o.description}</span>}
      </span>
    </>
  );
}

/** 許可・質問の確認。選択肢のボタンは、答えると折りたたまれ、答えの 1 行が伸びて出る（collapseOut、growIn）。 */
function AskCard({ item, ask, cls, style, input, hostOnly, unanswerable, busy, myLabel, onAnswer }: AskProps): ReactNode {
  const [picked, setPicked] = useState<string[]>([]);
  const [text, setText] = useState('');
  // 伏せる入力は、値も選んだ行も残さず「入力完了」だけにする。
  const login = ask.loginUrl !== undefined;
  const [refused, setRefused] = useState(false);
  const [shakes, setShakes] = useState(0);
  const [copied, setCopied] = useState(false);
  const doneLabel = login && (ask.answered || myLabel !== null) ? peerChatJa['peerChat.ask.loginDone'] : ask.secret && (ask.answered || myLabel !== null) ? peerChatJa['peerChat.ask.secretDone'] : (ask.answered?.label ?? myLabel);
  const sendCode = async (): Promise<void> => {
    const code = text.trim();
    if (!code || busy) return;
    setRefused(false);
    if ((await onAnswer(ask, [], code, code)) === 'code-rejected') { setRefused(true); setShakes((n) => n + 1); }
  };
  const copyUrl = (): void => {
    try { void navigator.clipboard.writeText(ask.loginUrl ?? '').then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }, () => {}); } catch { /* 書けない環境では何もしない */ }
  };
  const textOk = askTextValid(ask, text);
  const invalid = ask.textKind !== undefined && text.trim() !== '' && !textOk;
  const doneBy = ask.answered?.by.deviceName ?? null;
  const canAnswer = input && ask.answerable !== false && !ask.answered && myLabel === null;
  const opts = usePresence(doneLabel === null ? OPEN : NONE, (k) => k);
  const labelOf = (key: string): string => ask.options.find((o) => o.key === key)?.label ?? key;
  const head = login ? peerChatJa['peerChat.ask.loginTitle'] : ask.kind === 'permission' ? '許可' : '質問';

  return (
    <div className={`card ask${cls}`} style={style} data-open-ask={doneLabel === null ? '' : undefined}>
      <div className="ask-h">
        {head}
        {ask.step && ask.step.total > 1 ? ` ${ask.step.index}/${ask.step.total}` : ''}
      </div>
      {ask.header && <div className="ask-title">{ask.header}</div>}
      {(ask.screen ?? ask.input) && <div className="ask-in">{ask.screen ?? ask.input}</div>}
      {ask.title && ask.title !== ask.input && <div className="ask-why">{ask.title}</div>}
      {!login && !ask.input && item.text && ask.kind === 'question' && <div className="ask-in">{item.text}</div>}
      {opts.map((p) => (
        <Fold key={p.key} phase={p.phase}>
          {canAnswer && login ? (
            <div className="ask-login">
              <div className="ask-login-row">
                <a className="ask-opt go ask-link" href={ask.loginUrl} target="_blank" rel="noreferrer noopener">{peerChatJa['peerChat.ask.loginOpen']}</a>
                <button type="button" className="ask-opt ask-icon" aria-label={peerChatJa['peerChat.ask.loginCopy']} onClick={copyUrl}>{copied ? '✓' : '⧉'}</button>
              </div>
              <div className="ask-login-row ask-text">
                <input key={shakes} className={`input${shakes > 0 ? ' shake' : ''}`} type="text" autoComplete="off" autoCapitalize="off" spellCheck={false} aria-invalid={refused ? 'true' : undefined} title={refused ? peerChatJa['peerChat.ask.loginRejected'] : undefined}
                  value={text} placeholder={peerChatJa['peerChat.ask.loginCode']} disabled={busy} onChange={(e) => { setText(e.target.value); setRefused(false); }}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) void sendCode(); }} />
                <button type="button" className="ask-opt go" disabled={busy || text.trim() === ''} onClick={() => void sendCode()}>{peerChatJa['peerChat.ask.loginSend']}</button>
              </div>
            </div>
          ) : canAnswer ? (
            <div className="ask-opts">
              {ask.options.map((o, n) =>
                ask.multi ? (
                  <button key={o.key} type="button" className={`ask-opt${picked.includes(o.key) ? ' go' : ''}`} aria-pressed={picked.includes(o.key)} disabled={busy} onClick={() => setPicked((s) => (s.includes(o.key) ? s.filter((x) => x !== o.key) : [...s, o.key]))}>
                    <OptBody o={o} />
                  </button>
                ) : (
                  <button key={o.key} type="button" className={`ask-opt${n === 0 ? ' go' : ''}`} data-danger={o.key === 'cancel' ? 'true' : undefined} disabled={busy} onClick={() => void onAnswer(ask, [o.key], o.label)}>
                    <OptBody o={o} />
                  </button>
                ),
              )}
              {ask.multi && (
                <button type="button" className="ask-opt go" disabled={busy || picked.length === 0} onClick={() => void onAnswer(ask, picked, picked.map(labelOf).join('、'))}>
                  {peerChatJa['peerChat.ask.multiSend']}
                </button>
              )}
              {ask.allowText && (
                <div className="ask-text">
                  <input className="input" type={ask.secret ? 'password' : 'text'} autoComplete={ask.secret ? 'off' : undefined} inputMode={ask.textKind === 'integer' ? 'numeric' : ask.textKind === 'number' ? 'decimal' : undefined} aria-invalid={invalid ? 'true' : undefined} value={text} placeholder={peerChatJa['peerChat.ask.textPlaceholder']} onChange={(e) => setText(e.target.value)} />
                  <button type="button" className="ask-opt go" disabled={busy || !textOk} onClick={() => void onAnswer(ask, [], text.trim(), text.trim())}>
                    {peerChatJa['peerChat.ask.textSend']}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="ask-opts ro">
              {ask.options.map((o) => (
                <span key={o.key} className="ask-opt ro">
                  <OptBody o={o} />
                </span>
              ))}
              <p className="ask-host">{input && ask.answerable === false ? unanswerable : hostOnly}</p>
            </div>
          )}
        </Fold>
      ))}
      {doneLabel !== null && (
        <Reveal>
          {/* 選んだ行の分からない答え（元の PC で答えた、任せるで仮に進めた）は、答えた PC だけを文で出す（デスクトップの presenters/peerChat.ts と同じ）。 */}
          <div className="ask-done">
            {doneLabel === '' && doneBy ? peerChatJa['peerChat.ask.answeredHere'].replace('{device}', doneBy) : (
              <>
                {doneLabel ? <b>{doneLabel}</b> : null}
                {doneBy ? (doneLabel ? ` · ${doneBy}` : doneBy) : ''}
              </>
            )}
          </div>
        </Reveal>
      )}
    </div>
  );
}
