import type { PeerChatCommand, PeerChatOp, PeerChatReply } from '@agent-hangar/shared/src/peerChat.ts';
import { useEffect, useRef, useState, type ReactNode, type RefObject, type SyntheticEvent } from 'react';
import { debounce, type CommandHit, type FileHit } from '../ask.ts';
import { ChatError } from '../chat.ts';
import { usePresence, useSheetPhase } from '../presence.ts';
import { errorView, FILE_QUERY_MAX, findTrigger, insertAt, type Trigger } from './Composer.tsx';
import { Fold } from './Fold.tsx';
import { SuggestBody, type SuggestView } from './SuggestSheet.tsx';

type Call = (op: PeerChatOp) => Promise<PeerChatReply>;

type Props = {
  ta: RefObject<HTMLTextAreaElement | null>;
  value: string;
  /** 欄の打っている所。 */
  caret: number;
  /** 欄にフォーカスがある。偽ならキーの段も一覧も出さない。 */
  focused: boolean;
  /** 候補やキーで欄を書き換える。caret は書き換えたあとに打つ所。 */
  onEdit: (value: string, caret: number) => void;
  /** 会話の頼み（commands と files）。 */
  call: Call;
  pcName: string;
  /** 会話のエージェント（Claude Code は null）。宿主は Codex と opencode の commands に空で答えるので、`/` は Claude Code だけ。 */
  agent: string | null;
  /** キーの段の左に足すボタン（段 4 の画像の＋など）。 */
  extraKeys?: ReactNode;
};

/** 押しても欄のフォーカスを外さない（キーボードを閉じない）。 */
const keepFocus = (e: SyntheticEvent): void => e.preventDefault();

const KEYS_ON = ['keys'];
const NO_KEYS: string[] = [];

/**
 * 宿主の commands の答えを、新しい会話の欄と同じ候補の形にする。
 * kind の無い古い PC の答えは、組み込み（builtin）をコマンド、それ以外をスキルに分ける。
 */
export function commandHitsOf(list: readonly PeerChatCommand[]): CommandHit[] {
  return list.map((c) => ({ name: c.name, description: c.description, kind: c.kind ?? (c.source === 'builtin' ? 'command' : 'skill') }));
}

type Got = { key: string; ok: true; list: CommandHit[] | FileHit[] } | { key: string; ok: false; view: SuggestView };

/** 頼みの失敗を、新しい会話の欄と同じ見出しと文にする。PC の断り（ok: false）は「候補を取得できませんでした」。 */
function failView(e: unknown, pcName: string, what: string): SuggestView {
  if (e instanceof ChatError) return errorView(e.failure, pcName, what, e.unpairedReason === 'expired');
  return errorView('server', pcName, what);
}

/**
 * 会話のページの `/` と `@` の候補（試作の案 C）。
 * 欄にフォーカスがある間だけ、欄の上にキーの段（「/」「@」）を出し、打ちかけがあればその上に一覧を浮かべる。
 * 一覧の中身は新しい会話の欄（Composer・SuggestSheet）と同じ。問い合わせは会話の頼み（commands・files）で出す。
 */
export function ChatSuggest({ ta, value, caret, focused, onEdit, call, pcName, agent, extraKeys }: Props): ReactNode {
  const slash = agent === null;
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [retryNo, setRetryNo] = useState(0);
  const [got, setGot] = useState<Got | null>(null);
  /** commands はページを開いている間 1 回だけ頼む（打つたびに絞るのは手元）。 */
  const commands = useRef<CommandHit[] | null>(null);
  const lastFiles = useRef<FileHit[] | null>(null);
  const callRef = useRef(call);
  callRef.current = call;

  const raw = focused ? findTrigger(value, Math.min(caret, value.length)) : null;
  const trig = raw && (raw.kind === '@' || slash) ? raw : null;
  const trigKey = trig ? `${trig.kind}${trig.start}` : null;
  useEffect(() => {
    setDismissed((d) => (d === trigKey ? d : null));
  }, [trigKey]);
  const open = !!trig && dismissed !== trigKey;

  const fileQ = trig ? [...trig.q].slice(0, FILE_QUERY_MAX).join('') : '';
  const want = !open || !trig ? null : trig.kind === '/' ? `/\n${retryNo}` : `@\n${fileQ}\n${retryNo}`;

  useEffect(() => {
    if (!want || !trig) return;
    let stale = false;
    const key = want;
    if (trig.kind === '/') {
      const have = commands.current;
      if (have) {
        setGot({ key, ok: true, list: have });
        return;
      }
      callRef.current({ t: 'commands' }).then(
        (r) => {
          if (stale) return;
          if (!r.ok) {
            setGot({ key, ok: false, view: failView(null, pcName, 'スキルやコマンド') });
            return;
          }
          const list = commandHitsOf(r.commands ?? []);
          commands.current = list;
          setGot({ key, ok: true, list });
        },
        (e: unknown) => {
          if (!stale) setGot({ key, ok: false, view: failView(e, pcName, 'スキルやコマンド') });
        },
      );
      return () => {
        stale = true;
      };
    }
    const q = fileQ;
    const d = debounce();
    d.run(() => {
      callRef.current({ t: 'files', query: q }).then(
        (r) => {
          if (stale) return;
          if (!r.ok) {
            setGot({ key, ok: false, view: failView(null, pcName, 'パス') });
            return;
          }
          const list = r.files ?? [];
          lastFiles.current = list;
          setGot({ key, ok: true, list });
        },
        (e: unknown) => {
          if (!stale) setGot({ key, ok: false, view: failView(e, pcName, 'パス') });
        },
      );
    });
    return () => {
      stale = true;
      d.cancel();
    };
    // 問い合わせは want（種類、q、再試行の番号）が変わったときだけ出す。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [want]);

  let view: SuggestView | null = null;
  if (open && trig) {
    const loading: SuggestView = { kind: 'loading', pcName };
    if (got && got.key === want) view = got.ok ? (trig.kind === '/' ? { kind: 'commands', q: trig.q, list: got.list as CommandHit[] } : { kind: 'files', q: trig.q, list: got.list as FileHit[] }) : got.view;
    else if (trig.kind === '@') {
      // 次の答えを待つ間は、前の答えのうち今の q に合うものを残す（打つたびに骨組みへ戻さない）。
      const prev = (lastFiles.current ?? []).filter((f) => f.path.toLowerCase().includes(trig.q.toLowerCase()));
      view = prev.length > 0 ? { kind: 'files', q: trig.q, list: prev } : loading;
    } else view = loading;
  }

  const pick = (text: string): void => {
    if (!trig) return;
    const r = insertAt(value, trig, text);
    onEdit(r.value, r.caret);
  };

  /** キーの「/」「@」。打ちかけが同じ種類なら一覧を出し直し、そうでなければ打っている所に記号を入れる。 */
  const startTrigger = (k: Trigger['kind']): void => {
    const el = ta.current;
    const c = el ? (el.selectionStart ?? caret) : value.length;
    const end = el ? (el.selectionEnd ?? c) : value.length;
    el?.focus({ preventScroll: true });
    setDismissed(null);
    const t = findTrigger(value, c);
    if (t && t.kind === k && c === end) return;
    const before = value.slice(0, c);
    const pad = before && !/\s$/.test(before) ? ' ' : '';
    onEdit(before + pad + k + value.slice(end), c + pad.length + 1);
  };

  // 一覧は欄の上で下から上がって現れ、閉じる間は最後の中身のまま下がって消える。
  const { mounted, leaving } = useSheetPhase(open && !!view);
  const last = useRef<SuggestView | null>(null);
  if (open && view) last.current = view;
  const keys = usePresence(focused ? KEYS_ON : NO_KEYS, (k) => k);

  return (
    <>
      {mounted && last.current && (
        <section className={`chat-pop ${leaving ? 'leaving' : ''}`} aria-label="候補" onPointerDown={keepFocus} onMouseDown={keepFocus} inert={leaving}>
          <SuggestBody view={last.current} onPick={pick} onRetry={() => setRetryNo((x) => x + 1)} onDismiss={() => setDismissed(trigKey)} />
        </section>
      )}
      {keys.map((p) => (
        <Fold key={p.key} phase={p.phase} className="chat-keys-fold">
          {/* 段のボタンは左から並べる。段 4 の画像の＋などは extraKeys で「/」の前に足す。 */}
          <div className="chat-keys" role="toolbar" aria-label="入力の補助" onPointerDown={keepFocus} onMouseDown={keepFocus}>
            {extraKeys}
            {slash && (
              <button type="button" className="cm-tl key" aria-label="スキルとコマンド" onClick={() => startTrigger('/')}>
                /
              </button>
            )}
            <button type="button" className="cm-tl key" aria-label="ファイル" onClick={() => startTrigger('@')}>
              @
            </button>
          </div>
        </Fold>
      ))}
    </>
  );
}
