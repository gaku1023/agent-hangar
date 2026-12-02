import { ORCHESTRATOR_CONTEXT_LIMIT, permissionToolLabel, stripPasted, VOICE_MARK, VOICE_WINDOW_MARK, type OrchestratorStateDto, type Translate, type TranscriptEvent } from '@agent-hangar/shared';
import { contextTokensLabel } from './format.ts';
import { unreadOf, type Store } from '../store/store.ts';
import type { PeerChatRow } from './peerChat.ts';

/**
 * 統括のパネル（views/OrchestratorPillar.tsx、docs/design.md「統括」）の描き分け。
 * 画面は state を読まず、ここで決めた値だけを描く。
 * 会話の列は PeerChatLog と同じ行（PeerChatRow）にして、ほかの PC の会話の表示の部品をそのまま使う。
 */

/** 出来事（hangar が送り込む文）の印。この印で始まる入力は利用者の言葉ではない。 */
export const HANGAR_TAG = '[hangar]';
/** 音声入力の印（強い声と弱い声）。サーバが由来から付ける（shared の markOrchestratorText）。利用者が話した入力で、返答を読み上げる。 */
const VOICE_TAGS = [VOICE_WINDOW_MARK, VOICE_MARK] as const;
const voiceTagOf = (text: string): string | undefined => VOICE_TAGS.find((m) => text.startsWith(m));

export type Speak = { key: string; text: string };

/**
 * 読み上げる文の決まり（docs/design.md「統括」の読み上げ）。
 * reply は、最後のターンが音声で始まったときの最後の返答。typedReply は、最後のターンが打った文のときの最後の返答で、パネルの読み上げが入のときだけ読む。
 * notices は、出来事で始まったターンの notify_user の文。出来事で始まったターンの返答は読まない。
 * voiceOn は、利用者の最後の入力が音声だったか（出来事のターンは数えない。画面がマイクを使った印と合わせて、notify_user を読むかを決める）。
 * 読む文は speechText を通し、会話の ID と URL を読まない（リンクは字の部分だけを読む）。
 */
export type SpeakPlan = { reply: Speak | null; typedReply?: Speak | null; notices: Speak[]; voiceOn: boolean };

/** 会話の ID（UUID か、その頭の 8 桁）。 */
const SESSION_ID = /(?<![\w/\-[(#])([0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?)(?![\w-])(\s*[（(]([^（）()\n]{1,80})[）)])?/g;
/** インラインのコードとコードの囲み。中の字は変えない。 */
const CODE = /(```[\s\S]*?```|`[^`\n]*`)/;

/**
 * 統括の返答の中の、素の会話の ID を、その会話を開く hangar のリンク（`[題名](hangar://session/<id>)`）にする（純粋）。
 * 本文の Markdown の部品が会話のチップ（状態の丸と題名）で描く。この PC で分かる会話だけで、頭の 8 桁は 1 つに決まるときだけ替える。
 * ID の直後の括弧書き（「01a1ff46（検索の並べ替え）」）は題名と重なるので一緒に外す。コードの中、リンクの中の ID は替えない。
 */
export function linkSessionIds(text: string, sessions: Readonly<Record<string, { name?: string | null }>>): string {
  const ids = Object.keys(sessions);
  if (ids.length === 0) return text;
  const find = (raw: string): string | null => {
    if (raw.length > 8) return sessions[raw] ? raw : null;
    const hit = ids.filter((id) => id.startsWith(raw));
    return hit.length === 1 ? hit[0]! : null;
  };
  return text.split(CODE).map((part, i) => (i % 2 === 1 ? part : part.replace(SESSION_ID, (all, raw: string, _p: string | undefined, paren: string | undefined) => {
    const id = find(raw);
    if (!id) return all;
    const name = (sessions[id]?.name ?? paren ?? '').replace(/[[\]]/g, '').trim();
    return `[${name}](hangar://session/${id})`;
  }))).join('');
}

/** 読み上げる文（純粋）。リンクは字の部分だけにし、URL と会話の ID とコードの印を落とす。 */
export function speechText(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(?:https?|hangar):\/\/\S+/g, '')
    .replace(/(?<![\w-])[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?(?![\w-])/g, '')
    .replace(/`/g, '')
    .replace(/[（(]\s*[)）]/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** 統括の会話の利用者の入力を、パネルに出す文にする。出来事（[hangar]）なら null。 */
export function userTextOfOrchestrator(text: string): string | null {
  if (text.startsWith(HANGAR_TAG)) return null;
  const tag = voiceTagOf(text);
  return stripPasted(tag !== undefined ? text.slice(tag.length) : text).trim();
}

type Turn = 'typed' | 'voice' | 'hangar';

const turnOf = (text: string): Turn => (text.startsWith(HANGAR_TAG) ? 'hangar' : voiceTagOf(text) !== undefined ? 'voice' : 'typed');
const isNotify = (e: TranscriptEvent): e is Extract<TranscriptEvent, { kind: 'tool_call' }> => e.kind === 'tool_call' && /(^|__)notify_user$/.test(e.name);
const notifyText = (e: Extract<TranscriptEvent, { kind: 'tool_call' }>): string => {
  const t = (e.input as { text?: unknown } | null)?.text;
  return typeof t === 'string' ? t.trim() : '';
};

/** 統括の会話の本文を、パネルの列と読み上げの計画にする（純粋）。link は返答の文の会話の ID をリンクにする（linkSessionIds）。 */
export function orchestratorRows(events: readonly TranscriptEvent[], link: (text: string) => string = (x) => x): { rows: PeerChatRow[]; speak: SpeakPlan } {
  const rows: PeerChatRow[] = [];
  const notices: Speak[] = [];
  let turn: Turn = 'typed';
  let last: Speak | null = null;
  let voiceOn = false;
  // notify_user は、成功の結果が付いた呼び出しだけを描く（失敗の再試行で同じ文が重なるため）。
  const ok = new Set<string>();
  for (const e of events) if (e.kind === 'tool_result' && !e.isError) ok.add(e.toolId);
  for (const e of events) {
    if (e.kind === 'user') {
      turn = turnOf(e.text);
      last = null;
      if (turn !== 'hangar') voiceOn = turn === 'voice';
      if (turn === 'hangar') continue;
      const text = stripPasted(turn === 'voice' ? e.text.slice(voiceTagOf(e.text)!.length) : e.text).trim();
      if (text !== '') rows.push({ kind: 'user', key: String(e.seq), text, from: null });
    } else if (e.kind === 'assistant') {
      if (turn === 'hangar' || e.text.trim() === '') continue;
      const text = link(e.text);
      rows.push({ kind: 'assistant', key: String(e.seq), text });
      last = { key: String(e.seq), text: speechText(text) };
    } else if (isNotify(e)) {
      const text = notifyText(e);
      if (text === '' || !ok.has(e.toolId)) continue;
      const shown = link(text);
      rows.push({ kind: 'assistant', key: `n${e.seq}`, text: shown });
      if (turn === 'hangar') notices.push({ key: `n${e.seq}`, text: speechText(shown) });
    }
  }
  return { rows, speak: { reply: turn === 'voice' ? last : null, typedReply: turn === 'typed' ? last : null, notices, voiceOn } };
}

export type ApprovalRowView = { id: string; sessionId: string; title: string; tool: string; head: string };

export type OrchestratorPillarProps = {
  sessionId: string;
  tone: 'busy' | 'idle' | 'waiting' | 'ended';
  statusLabel: string;
  /** 方針の 1 行（利用者の言葉そのまま）。無ければ null。 */
  policy: string | null;
  /** 自動許可の記録（新しい順）。 */
  approvals: ApprovalRowView[];
  rows: PeerChatRow[];
  loading: boolean;
  /** 送れるか。統括が動いているか眠っている（送れば起こす）ときは送れ、起動の失敗で止まったときと切り替えの最中は送れない。 */
  canSend: boolean;
  sending: boolean;
  speak: SpeakPlan;
  /** 机の音声の状態。補助が使えるとき（available）だけ丸が VoicePill になる。 */
  voice?: import('@agent-hangar/shared').VoiceStateDto | null;
  /** 監視の状態（パネルのメニュー）。stopped は起動の失敗が続いて止まったときで、停止の代わりに再開を出す。asleep は眠っている（常駐しない統括が手すきで止まった）とき。switching の間は操作を押せない。 */
  keeper: { stopped: null | 'failures'; asleep: boolean; switching: boolean };
  /** 眠っている統括へ送って、起動を待っている間だけ真。丸が脈打つ。 */
  waking?: boolean;
  /** 文脈の量（パネルの上端の棒）。ratio は棒の幅（0〜1）、over は自動の切り替えの閾値を超えたか、label はラベル。量が分からなければ null。 */
  context: { ratio: number; over: boolean; label: string } | null;
};

/** 棒の右端の量。閾値が棒の 3/4 の位置に来るようにする。 */
const CONTEXT_FULL = (ORCHESTRATOR_CONTEXT_LIMIT * 4) / 3;

/** 監視の状態を、メニューと棒の値にする（純粋）。 */
export function keeperView(k: OrchestratorStateDto | null, t: Translate): Pick<OrchestratorPillarProps, 'keeper' | 'context'> {
  const tokens = k?.contextTokens;
  return {
    keeper: { stopped: k?.status === 'stopped' ? k.reason : null, asleep: k?.status === 'asleep', switching: k?.switching === true },
    context: tokens === undefined ? null : { ratio: Math.min(1, tokens / CONTEXT_FULL), over: tokens > ORCHESTRATOR_CONTEXT_LIMIT, label: t('orchestratorPane.context.label', { tokens: contextTokensLabel(tokens) }) },
  };
}

const STATUS_KEY = { busy: 'peerChat.status.busy', idle: 'peerChat.status.idle', waiting: 'peerChat.status.waiting', ended: 'peerChat.status.stopped' } as const;

/** 記録の中身の先頭（最初の空でない行）。 */
const headOf = (input: string): string => input.split('\n').find((l) => l.trim() !== '')?.trim() ?? '';

/** パネルの中身。統括が無効か、会話がまだ無ければ null（パネルごと出さない）。 */
export function presentOrchestrator(store: Store, t: Translate): OrchestratorPillarProps | null {
  const o = store.settings?.orchestrator;
  if (!o?.enabled || !o.sessionId) return null;
  const sessionId = o.sessionId;
  const live = store.live.find((l) => l.sessionId === sessionId)?.status ?? store.sessions[sessionId]?.live ?? null;
  const kv = keeperView(store.orchestrator.keeper, t);
  // 止めた会話は、run が消えるまでの間も止まった色で見せる。
  const tone = kv.keeper.stopped ? 'ended' : live ?? 'ended';
  const waking = store.orchestrator.waking === true && live === null;
  const statusLabel = kv.keeper.switching ? t('orchestratorPane.status.switching')
    : kv.keeper.stopped === 'failures' ? t('orchestratorPane.status.stoppedFailures')
    : waking ? t('orchestratorPane.status.waking')
    : kv.keeper.asleep && live === null ? t('orchestratorPane.status.asleep')
    : t(STATUS_KEY[tone]);
  const { rows: logged, speak } = orchestratorRows(store.orchestrator.events, (x) => linkSessionIds(x, store.sessions));
  // 送ったがまだ会話に出ていない文は、吹き出しを先に出す（眠っている統括は起動してから受け取る）。
  const rows = [...logged, ...(store.orchestrator.pending ?? []).map((text, i): PeerChatRow => ({ kind: 'user', key: `pending-${i}`, text, from: null }))];
  return {
    sessionId, tone, statusLabel, ...kv, waking,
    policy: store.settings?.permissionPolicy?.text ?? null,
    approvals: store.orchestrator.approvals.map((a) => ({ id: a.id, sessionId: a.sessionId, title: a.title, tool: permissionToolLabel(t, a.tool), head: headOf(a.input) })),
    rows, loading: !store.orchestrator.loaded, canSend: (live !== null || kv.keeper.asleep) && !kv.keeper.stopped && !kv.keeper.switching, sending: store.orchestrator.sending, speak, voice: store.voice,
  };
}

/**
 * サイドバーの上の「統括」の行（views/Sidebar.tsx）。無効か会話がまだ無ければ null（行ごと出さない）。
 * 色はパネルの丸と同じ tone。数は、判断待ちの 1 に統括の会話の未読の数を足したもの（ホームの行の数と同じ組み方）。
 */
export type OrchestratorNavProps = { label: string; tone: OrchestratorPillarProps['tone']; statusLabel: string; count: number; waiting: number; unread: number };

export function presentOrchestratorNav(store: Store, t: Translate): OrchestratorNavProps | null {
  const o = store.settings?.orchestrator;
  if (!o?.enabled || !o.sessionId) return null;
  const live = store.live.find((l) => l.sessionId === o.sessionId)?.status ?? store.sessions[o.sessionId]?.live ?? null;
  const tone = live ?? 'ended';
  const waiting = tone === 'waiting' ? 1 : 0;
  const unread = unreadOf(store, o.sessionId)?.count ?? 0;
  return { label: t('orchestratorPane.pillar.region'), tone, statusLabel: t(STATUS_KEY[tone]), count: waiting + unread, waiting, unread };
}
