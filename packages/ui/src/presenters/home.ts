import { presentLocalAsk } from './localAsk.ts';
import type { AskCardModel } from './peerChat.ts';
import { asideFree, asideHead, asideOf } from '../lib/aside.ts';
import { presentGitChip, type GitChipProps } from './git.ts';
import { type TranslateSetupDto, permissionToolLabel, setupGuidePrompt, isReturnOn, isReturnTime, limitKindText, liveWithLimit, overdueDays, quietLive, resetAtText, returnDue, returnPastMinutes, stopReasonOf, type UiAction, type LiveStatus, type AgentIconKind, type PermissionAskDto, type ProjectStatus, type SessionDto, type StopReason, type Translate } from '@agent-hangar/shared';
import { SEARCH_STEP, usesServerSearch } from '../mediator/screen.ts';
import type { State, TryNow } from '../mediator/types.ts';
import type { IconName } from '../views/primitives/Icon.tsx';
import type { OverlapProps } from './overlap.ts';
import { rowAgent } from './agentIcon.ts';
import { aliveRunOf, awaitsAnswerAnywhere, hotOrAlive, hotSessions, isOrchestratorSession, liveFilterOfSession, outsideOpenOf, runningSessionIds, aliveAnywhere, remoteLockOf, remoteAsideOf, remoteLiveOf, remoteReasonOf, shownAside, unreadSessionIds, type Store } from '../store/store.ts';
import { durationLabel, percentLabel, relativeTime, shortenPaths } from './format.ts';
import { presentTodoCandidate } from './project.ts';
import { translatorOf } from './i18n.ts';
import { projectDisplayName } from './projectName.ts';
import { liveReadiness, presentReadiness, translateAskOf } from './readiness.ts';
import { clientPlatform } from '../keys.ts';
import { canLaunchGuide } from './investigate.ts';
import { presentInterrupted } from './interrupted.ts';
import { withOverlaps } from './overlap.ts';
import { presentSessionMenu, type SessionMenuProps } from './sessionMenu.ts';
import { presentSameFolder, presentUnresolved } from './unresolved.ts';
import { returnHasCome, returnKey, returnOnLabel, sortSessions } from './row.ts';
import { presentSessionList, type SessionListProps } from './sessions.ts';

/**
 * 要対応のカード。入力待ちのセッション 1 件につき 1 枚。
 * answer は確認から答える手である。
 * terminal は hangar の生きた run があり、その端末を開いて答えられること。
 * 入力待ちはマシン全体の Claude のレジストリから来るので、hangar の run が無いものも載る。
 * attach は Claude のバックグラウンドのサービスが持つもので、hangar からつないで答えられる。
 * adopt は別のターミナル（VS Code など）で動くもので、引き取れば hangar の端末で答えられる。
 * どれでもなければ null で、端末は開けない。
 * reason は止まっている理由（試作 stop-reason-proto の B1）。permission は許可待ちで、permission にその中身（ツールと命令）を持つ。
 * reset はリセット済みで、waited はリセットの時刻からの経過になる。どちらでもなければ問いの入力待ちである。
 */
export type AttentionCard = { id: string; name: string; projectName: string | null; waited: string; question: string; answer: 'terminal' | 'attach' | 'adopt' | null; reason?: StopReason | null; permission?: PermissionAskDto | null;
  /** エージェントの絵の種類（presenters/agentIcon.ts の rowAgent）。絵を出さないときは省く。 */
  agent?: AgentIconKind | null;
  /** この PC の会話の確認（許可と質問）。あれば「答える」は行の下に確認を開き、無ければ端末を開く。答えられない確認は載せない。 */
  ask?: AskCardModel;
};
/**
 * 実行中のカード。
 * intent は Claude がこのターンに書いた意図の 1 文で、書かれていなければ null である（右の欄の「いま」と同じもの。presenters/live.ts）。
 * activity があれば墨のバナーにツールと対象を、無ければ note の一言を出す。
 * aside は裏だけ動いていること。そのときは activity も intent も出さず、note で裏のものと指揮役が空いていることを言う。
 * limit は使用制限でリセットを待っていること。text は枠とリセットの時刻と自動で続くか、left はリセットまでの残り（過ぎていれば空）である。
 * meta は行のプロジェクト名である（モデルと effort は出さない、2026-10-24 の決定）。
 * idleFor はアイドルのとき最後の返答からの時間で、行の右に時刻だけを出す（本文の一言は持たない）。アイドルでなければ null。
 */
export type RunningCard = { id: string; name: string; live: LiveStatus | null; aside: boolean; elapsed: string; meta: string; intent: string | null; activity: { tool: string; summary: string } | null; note: string | null; idleFor: string | null; contextPercent: number | null; contextLabel: string; limit?: { text: string; left: string } | null;
  /** git のラベル（試作の 2-2 の A）。右端の、経過とコンテキストの左に置く。まだ到着していないものと git でないものは null。省けば出さない。 */
  git?: GitChipProps | null;
  /** エージェントの絵の種類（presenters/agentIcon.ts の rowAgent）。絵を出さないときは省く。 */
  agent?: AgentIconKind | null };
/**
 * 今日戻るのカード（C1）。要対応のカードの並びに、入力待ちのカードの後ろで置く。
 * 戻る時点が来た Paused 1 件につき 1 枚。日付だけのものはその日の朝から、時刻つきのものは時刻を過ぎてから出す（returnHasCome）。
 * 日付なしは出さない（利用者が選んだもの。一覧の Paused で見る）。暦に無い日のものは、利用者が決めるまで出す（returnOn と overdueDays は null）。
 * 動いているセッションは入力待ちか実行中のカードに出るので、ここには重ねない。
 * Paused は休みになっても止めない（parked にならない）ので、Claude が残っている間は実行中のカードに出て、ここには出ない。
 */
export type ReturnCard = { id: string; name: string; projectName: string | null; reason: string; returnOn: string | null; returnTime: string | null; overdueDays: number | null; due: boolean; pastMin: number | null; /** 今すぐ試すの送信中か失敗。 */ send?: 'sending' | 'failed' };
/** 確かめるの行のうち、TODO の完了の候補。押すとそのプロジェクトへ移る。 */
export type TodoConfirmCard = { kind: 'todo'; id: string; text: string; projectId: string; projectName: string; sessionName: string; ago: string; note: string };
/** 確かめるの行。TODO の完了の候補を、候補になった時刻の古い順に並べる（会話の状態の提案は出さない。サーバが会話の止まったときに決める）。 */
export type ConfirmCard = TodoConfirmCard;
/**
 * 未読のカード（エージェントが notify_user で知らせた会話）。latest は知らせの最後の文、ago はその時刻からの経過、count はたまった数。
 * live は点の状態で、Done や Archived でも未読は残るので、休みとして出す。
 */
export type UnreadCard = { id: string; name: string; projectName: string | null; live: LiveStatus | null; aside: boolean; latest: string; ago: string; count: number; agent?: AgentIconKind | null;
  /**
   * 統括の会話。バナーの行の先頭を統括の絵にする。current は今の統括の会話で、押すと会話の画面ではなく統括のパネルを開く。
   * 前の統括の会話（作り直しや auto で切り替わる前に積んだ未読）はパネルに出ないので、押すと会話の画面を開く（開けば既読になる）。
   */
  orchestrator?: 'current' | 'past' };
/**
 * バナーの引き出しの行になる 5 つの群の中身。要対応（入力待ちと今日戻る）、未読、確認待ち、実行中である。
 * 引き出しの行は presentHomeBand が作る。
 */
/**
 * 見直しのカードが描く値（views/HeldReview.tsx）。仮に進んだ質問 1 回分で、context は質問の直前の説明、chosen は仮に選んだ選択肢の label（推奨が無ければ null）。
 */
export type HeldReview = { id: string; sessionId: string; context: string | null; questions: { header: string | null; question: string; options: { label: string; description: string | null }[]; chosen: string | null }[] };
/** ホームの要対応の、仮に進んだ質問の 1 件。age は仮に進んでからの経過。 */
export type HeldCard = { id: string; sessionId: string; name: string; projectName: string | null; age: string; review: HeldReview };
export type HomeCards = { /** 仮に進んだ質問（古い順）。無ければ空として読む。 */ held?: HeldCard[]; attention: AttentionCard[]; returning: ReturnCard[]; confirm: ConfirmCard[]; running: RunningCard[]; /** 未読の会話。無ければ空として読む。 */ unread?: UnreadCard[] };

/** 使用制限の 1 行（枠、リセットの時刻、自動で続くか）と、リセットまでの残り。 */
export function limitCardOf(t: Translate, limit: NonNullable<SessionDto['limit']>, now: number): { text: string; left: string } {
  const time = resetAtText(t, limit.resetsAt, now);
  const auto = t(limit.auto ? 'stop.limit.auto' : 'stop.limit.noAuto');
  const text = limit.kind === 'other' ? t('stop.limit.lineOther', { time, auto }) : t('stop.limit.line', { kind: limitKindText(t, limit.kind), time, auto });
  const left = limit.resetsAt > now ? t('stop.limit.left', { time: durationLabel(t, limit.resetsAt - now) }) : '';
  return { text, left };
}

/** 問いの文が取れなかった入力待ち（権限の確認など）に出す文。 */
export const noQuestionText = (t: Translate): string => t('home.card.noQuestion');

/** summary がツール名そのもの、または「ツール名+半角空白」で始まるなら、その分を削る。 */
function stripLeadingTool(tool: string, summary: string): string {
  if (summary === tool) return '';
  const prefix = `${tool} `;
  return summary.startsWith(prefix) ? summary.slice(prefix.length) : summary;
}

/**
 * 今日戻るに出すか。Paused で戻る時点が来ていて、終わっているもの（区切りを付けて休みのまま残っているものを含む）と、
 * Claude Code が休みのまま生きているもの（Paused は自動で止めないため。#206）。
 * 作業中のもの（裏の作業だけが動いているものを含む）は実行中に、入力待ちは要対応の入力待ちに出るので、ここには重ねない。
 */
export function returnsNow(store: Store, s: SessionDto, now: number, alive: Set<string> = runningSessionIds(store)): boolean {
  if (s.state?.status !== 'paused' || !returnHasCome(s.state.returnOn, s.state.returnTime, now)) return false;
  const filter = liveFilterOfSession(store, s, alive);
  if (filter === 'ended') return true;
  return filter === 'running' && quietLive(liveWithLimit(s.live, s.limit), s.state.status, s.woke) !== 'busy' && shownAside(s) === null;
}

/**
 * 今日戻るのカードの並び。ホームのバナーが読む。ヘッダーの注意（presenters/notices.ts）には入れない（2026-10-13 の決定、9a）。
 * alive は hangar の run が生きているセッションで、生きているものは出さない。
 */
export function returningCards(store: Store, now: number, alive: Set<string> = runningSessionIds(store), tryNows: TryNow[] = []): ReturnCard[] {
  // 今すぐ試すの結果は、押した時点の Paused の間だけ行に効かせる。
  const tried = (s: SessionDto) => tryNows.find((x) => x.sessionId === s.id && s.state?.status === 'paused' && (s.state.setAt ?? null) === x.pausedAt)?.phase;
  const tr = translatorOf(store);
  const name = (s: SessionDto) => s.name ?? tr('common.label.noName');
  const projectName = (s: SessionDto) => (s.projectId && store.projects[s.projectId] ? projectDisplayName(store.projects[s.projectId]!, tr) : null);
  // 今日戻る（C1）。戻る日の古い順で、壊れた日を先頭に、同じ日の中は時刻の早い順（時刻なしは最後）、同じ時点は新しい順にする。
  // 「今日」はローカルの暦で、期間の「今日」（mediator/screen.ts の periodStart(1, now)）と同じ境にする。
  const keyOf = (s: SessionDto) => returnKey({ returnOn: s.state?.returnOn ?? null, returnTime: s.state?.returnTime ?? null });
  // 戻るカードは Paused だけなので、集計の並び（hotSessions）から取得する。
  return hotSessions(store.sessions)
    // 送信中の行は、再開した会話が作業中になっても残す。送れた行は、状態の更新が到着する前に消す。
    .filter((s) => tried(s) === 'sending' || (tried(s) !== 'sent' && returnsNow(store, s, now, alive)))
    .sort((a, b) => keyOf(a).localeCompare(keyOf(b)) || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
    .map((s): ReturnCard => {
      const on = s.state?.returnOn ?? null;
      const r = on !== null && isReturnOn(on) ? on : null;
      const t = r !== null && typeof s.state?.returnTime === 'string' && isReturnTime(s.state.returnTime) ? s.state.returnTime : null;
      // 当日の時刻つきは、時刻を過ぎてからカードに出す（2026-10-13。時刻の前は一覧の行に枠だけのラベルが出る）。
      const send = tried(s);
      return { ...(send === 'sending' || send === 'failed' ? { send } : {}), id: s.id, name: name(s), projectName: projectName(s), reason: s.state?.note || tr('home.card.noReason'), returnOn: r, returnTime: t, overdueDays: r ? overdueDays(r, now) : null, due: r === null || returnDue(r, t, now), pastMin: r ? returnPastMinutes(r, t, now) : null };
    });
}

export function presentHome(state: State, store: Store, now: number): HomeCards {
  const t = translatorOf(store);
  const projectName = (s: SessionDto) => (s.projectId && store.projects[s.projectId] ? projectDisplayName(store.projects[s.projectId]!, t) : null);
  const name = (s: SessionDto) => s.name ?? t('common.label.noName');
  // Claude のレジストリに載る前の run も実行中に数える。
  // 信頼確認のダイアログ待ちの run が Home のどこにも出ないと、セッション画面への戻り道がなくなる。
  // ほかの PC で動いている会話（ロックのあるもの）も実行中に出す。
  const local = runningSessionIds(store);
  const alive = aliveAnywhere(store);
  // 入力待ち、提案、実行中だけを取得するので、全件ではなく集計の並び（hotOrAlive）を見る。
  const sessions = hotOrAlive(store, alive);

  // 長く待っているものほど先に答えたいので、最後に動いた時刻の古い順に並べる。
  // Done と Archived にしたものは、live が waiting のままでも出さない（store.ts の awaitsAnswer）。
  // ほかの PC で入力待ちの会話も出す（awaitsAnswerAnywhere）。待った時間は、その PC が入力待ちになった時刻から数える。
  const waiting = sessions.filter(awaitsAnswerAnywhere).sort((a, b) => (a.lastActivityAt ?? now) - (b.lastActivityAt ?? now));
  const attention = waiting.map((s): AttentionCard => {
    // 許可待ちとリセット済みは、理由を添える（試作の B1）。リセット済みの経過は、リセットの時刻から数える。
    const remoteLock = remoteLockOf(s, local);
    const reason = remoteLock ? remoteReasonOf(remoteLock, 'waiting') : stopReasonOf(s);
    const shown = reason === 'permission' || reason === 'reset' ? reason : null;
    const since = remoteLock && typeof remoteLock.liveAt === 'number' ? remoteLock.liveAt : shown === 'reset' && s.limit ? s.limit.resetsAt : s.lastActivityAt ?? now;
    const agent = rowAgent(store, s);
    const ask = presentLocalAsk(store, s.id, t);
    return { id: s.id, name: name(s), projectName: projectName(s), waited: durationLabel(t, Math.max(0, now - since)), question: s.activity?.question ?? noQuestionText(t), answer: aliveRunOf(store, s.id) ? 'terminal' as const : outsideOpenOf(store, s), reason: shown, permission: shown === 'permission' ? s.permission : null, ...(agent !== undefined ? { agent } : {}), ...(ask !== null && ask.hostOnly === null ? { ask } : {}) };
  });

  const returning = returningCards(store, now, alive, state.tryNows);

  // 確かめる。TODO の完了の候補を、候補になった時刻の古い順に並べる。
  // 放っておくと溜まるので、長く待っているものほど先に出す。
  const candidates = Object.values(store.todos)
    .map((todo) => ({ todo, c: presentTodoCandidate(todo, store, now) }))
    .filter((x): x is { todo: typeof x.todo; c: NonNullable<typeof x.c> } => x.c !== null);
  const confirm = [
    ...candidates.map(({ todo, c }): { at: number; card: ConfirmCard } => ({ at: todo.candidate!.at, card: { kind: 'todo', id: todo.id, text: todo.text, projectId: todo.projectId, projectName: store.projects[todo.projectId] ? projectDisplayName(store.projects[todo.projectId]!, t) : t('common.label.uncategorized'), sessionName: c.sessionName, ago: c.ago, note: c.note } })),
  ].sort((a, b) => (a.at - b.at) || a.card.id.localeCompare(b.card.id)).map((x) => x.card);

  // 今日戻るに分類したもの（戻る時点が来た、休みのまま生きている Paused）は、実行中に重ねない。
  const back = new Set(returning.map((r) => r.id));
  const running = sortSessions(sessions.filter((s) => liveFilterOfSession(store, s, alive) === 'running' && !back.has(s.id))).map((s): RunningCard => {
    // 対象が取れない呼び出し（答えた後の AskUserQuestion など）は summary にツール名が入る。同じ語を 2 度並べないよう空にする。
    // summary の先頭に「ツール名+半角空白」が付くこともある（サーバの toolSummary が付けた分）。カードはツール名を <i> で先に出すので、その重なりを削る。
    // 裏だけ動いているときは、本体の手も意図も今のものではないので出さず、裏のものと指揮役が空いていることを言う。
    // 動きは、入力待ちの数え方と同じ規則を通す。Done と Archived にした入力待ちは休みとして出す（store.ts の shownLive と同じ quietLive）。
    // ほかの PC のものは、その PC が載せた状態の点（busy か idle。入力待ちは要対応に出る）で、待ちの時間も開始中の語も出さない。
    const remoteLock = remoteLockOf(s, local);
    const remote = remoteLock !== null;
    const live = remoteLock ? quietLive(remoteLiveOf(remoteLock), s.state?.status, s.woke) : quietLive(liveWithLimit(s.live, s.limit), s.state?.status, s.woke);
    const aside = asideOf(live, remoteLock ? remoteAsideOf(remoteLock) : s.liveAside);
    // 使用制限でリセットを待っているものは、実行中のまま理由と時刻を言う（試作の B1）。
    const limit = live === 'idle' && stopReasonOf(s) === 'limit' && s.limit ? limitCardOf(t, s.limit, now) : null;
    const working = live === 'busy' && aside === null;
    const activity = working && s.activity ? { tool: s.activity.tool, summary: shortenPaths(stripLeadingTool(s.activity.tool, s.activity.summary)) } : null;
    const idle = live === 'idle' && aside === null && !remote;
    // ほかの PC のものも、裏だけ動いているなら裏の語を添える（その PC が載せた印）。
    const note = activity || idle ? null : aside ? t('home.card.asideNote', { head: asideHead(t, aside), free: asideFree(t) }) : remote ? null : live === 'busy' ? t('home.card.workingNote') : t('home.card.startingNote');
    const idleFor = idle ? durationLabel(t, now - (s.lastActivityAt ?? now)) : null;
    const meta = projectName(s) ?? t('common.label.uncategorized');
    // 意図は作業中の間だけ出す。前のターンの意図は、いまの作業を言っていないので出さない。
    const said = store.liveDigests[s.id]?.intent;
    const intent = working && said && said.inThisTurn ? said.text : null;
    // エージェントの絵は一覧とサイドバーと同じ規則で出す（opencode が切で、opencode の会話が無ければ出さない）。
    const agent = rowAgent(store, s);
    return { id: s.id, name: name(s), live, aside: aside !== null, elapsed: durationLabel(t, now - (s.startedAt ?? now)), meta, intent, activity, note, idleFor, contextPercent: s.stats.contextPercent, contextLabel: percentLabel(t, s.stats.contextPercent), limit, git: presentGitChip(t, store.git, s.id, store.sessions), ...(agent !== undefined ? { agent } : {}) };
  });

  // 未読のある会話。知らせの新しいものが先。設定 unreadBadge が切なら出さない（store.ts の unreadSessionIds）。
  // 統括も混ぜる。Dock のバッジは統括の未読も数えるので、ホームで数の出どころを見られるようにする。
  const unread = unreadSessionIds(store).map((id): UnreadCard => {
    const s = store.sessions[id]!;
    const u = s.unread!;
    if (isOrchestratorSession(s)) return { id, name: t('orchestratorPane.pillar.region'), projectName: null, live: null, aside: false, latest: u.latest ?? '', ago: relativeTime(t, u.at, now), count: u.count, orchestrator: id === store.settings?.orchestrator?.sessionId ? 'current' : 'past' };
    const live = quietLive(liveWithLimit(s.live, s.limit), s.state?.status, s.woke);
    const agent = rowAgent(store, s);
    return { id, name: name(s), projectName: projectName(s), live, aside: asideOf(live, s.liveAside) !== null, latest: u.latest ?? '', ago: relativeTime(t, u.at, now), count: u.count, ...(agent !== undefined ? { agent } : {}) };
  });

  // 仮に進んだ質問。待たせた順（仮に進んだ時刻の古い順）に並べる。会話が Store に無くても（別の PC の分など）名前なしで出す。
  const held = [...store.heldAsks].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)).map((h): HeldCard => {
    const s = store.sessions[h.sessionId];
    return { id: h.id, sessionId: h.sessionId, name: s ? name(s) : t('common.label.noName'), projectName: s ? projectName(s) : null, age: durationLabel(t, Math.max(0, now - h.at)), review: { id: h.id, sessionId: h.sessionId, context: h.context, questions: h.questions.map((q) => ({ header: q.header, question: q.question, options: q.options, chosen: q.chosen })) } };
  });
  return { attention, returning, confirm, running, unread, held };
}

/**
 * バナーの引き出しの 1 行が持つ押せるもの。send は押したときに View が発行する UiAction である。
 * ariaLabel は読み上げの名前で、見える語（label）と相手の名前を含める。
 * primary は青いボタン、ghost は地の無いボタンで、どちらでもなければ枠のボタンである。
 */
export type BandAction = { id: string; label: string; ariaLabel: string; primary: boolean; ghost: boolean; send: UiAction;
  /** 文字の前に回る印を添える（今すぐ試すの送信中）。 */
  spin?: boolean;
  /** 押せない形にする（未ログインのアカウントの「再開」など）。 */
  disabled?: boolean;
  /** 文字の代わりに出す絵（行の「再開しない」の ×）。読み上げの名前は ariaLabel のまま。 */
  icon?: IconName;
  /** 押す前に見せる一言（ボタンの title）。 */
  title?: string;
  /** send が clipboard.copy のとき、写せたら COPIED_MS のあいだ文字を「コピーしました」に替える（始める前の確認の「仕上げ」の行）。 */
  copyFeedback?: boolean;
  /** 押すと send を送らず、行の下のカード（BandRow.answerCard）を開閉する（要対応の「答える」）。 */
  reveal?: 'ask' | 'held' | 'setup';
  /** 仮に進んだ質問の「このまま」（id は keep。✓ を添えた紫）と「回答しない」（id は skip。灰色）。続けて押しても 1 度だけ送る。 */
  keep?: true };
/**
 * 行頭の印。dot は状態の点、tag は戻る日や提案のラベル（tone の due は戻る時点を過ぎて塗る、soon は時刻の前で文字だけ、cand は提案）、todo は TODO の完了の提案の印である。
 * check は始める前の確認の印で、色だけでなく形（✓、ⓘ、!、✗）でも分ける。label は読み上げの名前に添える状態の語である。
 * place は場所の不明なプロジェクトの印（フォルダの絵）である。
 * guide は始める前の確認の最後の「仕上げ」の行の印（直すものではないので、状態の語を持たない）。
 */
export type BandLead =
  | { kind: 'dot'; live: LiveStatus | null; aside: boolean; reason?: StopReason | null }
  // 仮に進んだ質問の印（紫の点）。
  | { kind: 'held' }
  | { kind: 'tag'; text: string; tone: 'due' | 'soon' | 'cand'; title?: string }
  | { kind: 'todo' }
  | { kind: 'place' }
  | { kind: 'guide' }
  | { kind: 'check'; tone: 'ok' | 'info' | 'soft' | 'ng'; label: string }
  // 中断の印（中身の無い輪）。spin は再開を頼んで返事を待っている間で、輪が回る。label は読み上げの名前に添える語。
  | { kind: 'ring'; spin: boolean; label: string }
  // 統括の絵（サイドバーの「統括」の行と同じ）。統括の未読の行の先頭に置く。
  | { kind: 'orch' };
/** 行の右端に並べる文字。tone の wait は入力待ちの色、busy は作業中の色、limit は使用制限の色である。 */
export type BandTrail = { text: string; tone?: 'wait' | 'busy' | 'limit' };
/**
 * バナーの引き出しの 1 行（1 件 1 行）。
 * 名前（name）、薄い添え（context）、本文（text）、等幅の詳細（detail、いまの手など）、右端の文字（trail）、ボタン（actions）を並べる。
 * open があれば名前がボタンになり、押すとその UiAction を発行する。tone の wait は行の地に入力待ちの色を薄く敷く。
 * badge は名前の横に添える小さなバッジで、始める前の確認の「任意」に使う。
 * ask は許可待ちのツールと命令で、本文の前にツールのラベルと等幅の命令として出す。
 * agent はセッションの行のエージェントの絵の種類で、行頭の印と名前の間に同じ幅の枠で置く（null は空の枠）。省けば枠ごと置かない。
 * どの群の行もこの形にするので、群を足すときに View を触らずに済む。
 */
export type BandRow = { /** 行の下に開く、Windows の翻訳の導入（同意、進み、中断）。 */ setupCard?: TranslateSetupDto; /** 行の下に開く確認（要対応の行）。 */ answerCard?: { sessionId: string; row: AskCardModel };
  /** 行の下に開く見直し（仮に進んだ質問の行）。 */ heldCard?: HeldReview;
  /** 本文の後ろに紫で出す仮の答え（問いの順）。決まっていない問いがあれば持たない。 */ answers?: string[];
  /** 答え待ちの行の下に、仮に進んだ行が続くときの区切り（先頭の仮の行だけが持つ）。 */ divider?: true; key: string; lead: BandLead; name: string; badge?: string | null; context: string | null; text: string; detail: string | null; tone: 'wait' | null; trail: BandTrail[]; open: UiAction | null; actions: BandAction[]; ask?: { tool: string; input: string } | null; agent?: AgentIconKind | null;
  /** 名前を押すと統括のパネルを開く（統括の未読の行）。パネルの開閉は View の状態なので、open（UiAction）ではなく印で渡す。 */
  opensOrchestrator?: true;
  /** 今すぐ試すが失敗した行。地とボタンを赤くする。 */
  failed?: true;
  /** 本文の頭に添える色の語（中断の行の「作業中だった」「再開中」「失敗」）。 */
  textHead?: { text: string; tone: 'busy' | 'wait' | 'faint' | 'error' };
  /** 行の上に小見出しを置く区切り。key が前の行と替わったところで見出しを出す（中断の群のアカウントごとの小見出し）。 */
  section?: BandSection;
  /** 同じファイルの編集の警告。行の右端に琥珀のバッジを置き、押すと中身が開く（presenters/overlap.ts）。 */
  overlap?: OverlapProps | null;
  /** 未読の数の丸を兼ねる「既読にする」のボタン（未読の行だけ）。trail の右に置き、ホバーとフォーカスで数が ✓ に替わる。 */
  markRead?: { count: number; label: string; ariaLabel: string; send: UiAction };
  /** 右端の git のラベル（実行中の行だけ）。trail の左に置く。 */
  git?: { id: string; chip: GitChipProps } | null;
  /** セッションの行の右クリックと . で開くメニュー（1A）。セッションを開く行だけが持つ（withSessionMenus）。 */
  menu?: SessionMenuProps };
/**
 * 引き出しの中の小見出し（アカウント）。color は色の点、meter は 5 時間の使用率、note は添える一言（未ログイン、制限に近い）、action は見出しのボタン（ログイン）。
 */
export type BandSection = { key: string; name: string; color: string; meter: { percent: number; label: string; high: boolean } | null; note: { text: string; tone: 'warn' | 'faint' } | null; action: BandAction | null };
/**
 * バナーの群 1 つ。錠剤 1 つとその引き出しにあたる。
 * count は錠剤の数で、0 なら薄く出して押せない。summary は引き出しの見出しに添える内訳である。
 * tone は件数の色（wait は入力待ちの赤茶、cand は確認待ちの紫、warn は直すものの黄）、icon は錠剤の絵である。
 * morning は、朝に最初に開く群の候補になること（既定の群では要対応と確認待ちだけが真。未読と実行中はサイドバーと下の一覧にも並ぶので偽。足す群は真にしてよいかを足す側が決める）。
 * 次の 3 つは、足す群だけが持てる。countText は錠剤の件数の代わりに出す文字（「6 つ中 3 つ」）、progress は錠剤の横に出す進みの棒（0 から 100）、
 * fold は引き出しの末尾に折りたたむ 1 行で、押すと rows を開く（済んだ確認の行）。
 */
export type BandGroup = {
  id: string; label: string; icon: IconName; tone: 'default' | 'wait' | 'cand' | 'warn' | 'unread'; count: number; summary: string; morning: boolean; rows: BandRow[];
  countText?: string; progress?: number; fold?: { text: string; rows: BandRow[] };
  /** 引き出しの最後（fold の後ろ）に置く行。件数には数えない（始める前の確認の「仕上げ」の行）。 */
  tail?: BandRow[];
  /** 引き出しの見出しの右に置くボタン（中断の群の「すべて再開」「閉じる」）。 */
  headActions?: BandAction[];
  /** 錠剤に添える琥珀の点（同じファイルを編集中のセッションがあること）。件数には入れない。文字は読み上げの名前に添える。 */
  mark?: string | null;
};
/**
 * バナーが受け取るもの。groups は錠剤の並びで、morning は開いたときに最初から開いている群の id（無ければ null）。
 * 開閉は View の中の状態で、ここは朝に開く群だけを決める（設計書 4.4）。
 */
export type HomeBandProps = { groups: BandGroup[]; morning: string | null };

/** 朝に開く群。件数があって morning の立っている群のうち、並びの先頭のもの。 */
export function morningGroup(groups: BandGroup[]): string | null {
  return groups.find((g) => g.morning && g.count > 0)?.id ?? null;
}

type BandInput = HomeCards;

/** 行の末尾に付ける「相手の名前」入りの読み上げの名前を持つボタン。 */
function action(t: Translate, id: string, label: string, name: string, send: UiAction, kind: 'primary' | 'ghost' | 'plain' = 'plain'): BandAction {
  return { id, label, ariaLabel: t('home.band.actionFor', { action: label, name }), primary: kind === 'primary', ghost: kind === 'ghost', send };
}

function attentionRow(t: Translate, a: AttentionCard): BandRow {
  const row = attentionRowBody(t, a);
  const withAsk = a.ask !== undefined && a.answer === 'terminal'
    ? { ...row, answerCard: { sessionId: a.id, row: a.ask }, actions: row.actions.map((x) => (x.id === 'answer' ? action(t, 'answer', t('home.band.answerHere'), a.name, x.send, 'primary') : x)).map((x) => (x.id === 'answer' ? { ...x, reveal: 'ask' as const } : x)) }
    : row;
  return a.agent !== undefined ? { ...withAsk, agent: a.agent } : withAsk;
}

function attentionRowBody(t: Translate, a: AttentionCard): BandRow {
  const open: UiAction = { type: 'session.open', id: a.id };
  // 許可待ちは「ターミナルで許可」、リセット済みは「ターミナルで続ける」で答える。
  const answerLabel = a.reason === 'permission' ? t('stop.action.allow') : a.reason === 'reset' ? t('stop.action.continue') : t('home.band.answer');
  const answer = a.answer === 'terminal' ? action(t, 'answer', answerLabel, a.name, { type: 'session.open', id: a.id, focus: 'terminal' }, 'primary')
    : a.answer === 'attach' ? action(t, 'answer', answerLabel, a.name, { type: 'session.attach', id: a.id }, 'primary')
      : a.answer === 'adopt' ? action(t, 'answer', t('home.band.move'), a.name, { type: 'session.adopt', id: a.id }, 'primary')
        : action(t, 'open', t('home.band.open'), a.name, open);
  const project = a.projectName ?? t('common.label.uncategorized');
  // 端末の無い入力待ち（外部ターミナルで動くもの）は、答えが hangar の外にあることを添える。
  const outside = a.answer === 'adopt' || a.answer === null;
  const context = outside ? `${project} · ${t('home.band.external')}` : project;
  const lead: BandLead = { kind: 'dot', live: 'waiting', aside: false, reason: a.reason ?? null };
  if (a.reason === 'permission') {
    const p = a.permission ?? null;
    // 中身（hook）が到着していなければ、ターミナルに出ていると言う。外部ターミナルの run は中身を受け取れない。
    const text = p ? p.description ?? '' : t('stop.permission.unknown');
    return { key: `wait:${a.id}`, lead, name: a.name, context, text, detail: null, tone: 'wait', trail: [{ text: t('stop.waited.permission', { time: a.waited }), tone: 'wait' }], open, actions: [answer], ask: p ? { tool: permissionToolLabel(t, p.tool), input: p.input } : null };
  }
  if (a.reason === 'reset') return { key: `wait:${a.id}`, lead, name: a.name, context, text: t('stop.notify.reset'), detail: null, tone: 'wait', trail: [{ text: t('stop.waited.reset', { time: a.waited }), tone: 'wait' }], open, actions: [answer] };
  return { key: `wait:${a.id}`, lead: { kind: 'dot', live: 'waiting', aside: false }, name: a.name, context, text: a.question, detail: null, tone: 'wait', trail: [{ text: t('home.band.waited', { time: a.waited }), tone: 'wait' }], open, actions: [answer] };
}

/** 仮に進んだ質問の行。仮の答えが全部決まっていれば、答えを行に出して「このまま」を「見直す」の隣に置く。決まっていない問いがあれば、認める答えが無いので「回答しない」にする（どちらも送るのは keep で、会話には何も送らない）。 */
function heldRow(t: Translate, h: HeldCard, divider: boolean): BandRow {
  const chosen = h.review.questions.map((q) => q.chosen);
  const answers = chosen.every((c) => c !== null) ? chosen : null;
  const keep: BandAction = { ...action(t, answers ? 'keep' : 'skip', t(answers ? 'home.held.keep' : 'home.held.skip'), h.name, { type: 'heldAsk.resolve', id: h.id, body: { action: 'keep' } }), keep: true };
  const review = action(t, 'review', t('home.held.review'), h.name, { type: 'session.open', id: h.sessionId }, 'primary');
  return { key: `held:${h.id}`, lead: { kind: 'held' }, name: h.name, context: h.projectName, text: h.review.questions[0]?.question ?? '', detail: null, tone: null, trail: [{ text: h.age }], open: { type: 'session.open', id: h.sessionId }, actions: [keep, { ...review, primary: false, reveal: 'held' }], heldCard: h.review, ...(answers ? { answers } : {}), ...(divider ? { divider: true as const } : {}) };
}

function returnRow(t: Translate, r: ReturnCard): BandRow {
  const open: UiAction = { type: 'session.open', id: r.id };
  const text = r.returnOn === null ? t('home.band.noDate') : returnOnLabel(t, r.returnOn, r.overdueDays, r.returnTime, r.pastMin);
  const lead: BandLead = { kind: 'tag', text, tone: r.due ? 'due' : 'soon', ...(r.returnTime ? { title: t('home.band.reminderTime', { time: r.returnTime }) } : {}) };
  return {
    ...(r.send === 'failed' ? { failed: true as const } : {}),
    key: `return:${r.id}`, lead, name: r.name, context: r.projectName ?? t('common.label.uncategorized'), text: r.reason, detail: null, tone: null, trail: [], open,
    actions: [
      r.send === 'sending'
        ? { ...action(t, 'tryNow', t('home.tryNow.sending'), r.name, { type: 'session.tryNow', id: r.id }), disabled: true, spin: true }
        : action(t, 'tryNow', t(r.send === 'failed' ? 'home.tryNow.retry' : 'home.tryNow.action'), r.name, { type: 'session.tryNow', id: r.id }),
      action(t, 'open', t('home.band.open'), r.name, open),
      action(t, 'changeDate', t('home.band.changeDate'), r.name, { type: 'session.pause.open', id: r.id, from: 'menu' }, 'ghost'),
      action(t, 'done', 'Done', r.name, { type: 'session.state.set', id: r.id, status: 'done' }, 'ghost'),
    ],
  };
}

function runningRow(t: Translate, r: RunningCard): BandRow {
  const row = runningRowBody(t, r);
  return r.agent !== undefined ? { ...row, agent: r.agent } : row;
}

function runningRowBody(t: Translate, r: RunningCard): BandRow {
  // 使用制限でリセットを待っているものは、砂時計と時刻を主役にする。利用者にできることは無いので、ボタンは「開く」だけ。
  if (r.limit) {
    const open: UiAction = { type: 'session.open', id: r.id };
    return { key: `run:${r.id}`, lead: { kind: 'dot', live: r.live, aside: false, reason: 'limit' }, name: r.name, context: r.meta, text: r.limit.text, detail: null, tone: null, trail: r.limit.left ? [{ text: r.limit.left, tone: 'limit' }] : [], open, actions: [action(t, 'open', t('home.band.open'), r.name, open)] };
  }
  const working = r.live === 'busy' && !r.aside;
  // 作業中は意図が本文で、いまの手は等幅の詳細にする。手が取れない間は note を本文にする。
  // 起動中と裏だけ動くものは note の一言が本文である。アイドルは本文を空にし、右に最後の返答からの時間だけを出す。
  const detail = working && r.activity ? (r.activity.summary === '' ? r.activity.tool : `${r.activity.tool} ${r.activity.summary}`) : null;
  const text = r.intent ?? (detail !== null ? '' : r.note ?? '');
  const trail: BandTrail[] = [];
  if (working) trail.push({ text: r.elapsed, tone: 'busy' });
  if (r.idleFor !== null) trail.push({ text: r.idleFor });
  if (r.contextPercent !== null) trail.push({ text: r.contextLabel });
  return { key: `run:${r.id}`, lead: { kind: 'dot', live: r.live, aside: r.aside }, name: r.name, context: r.meta, text, detail, tone: null, trail, open: { type: 'session.open', id: r.id }, actions: [], git: r.git ? { id: r.id, chip: r.git } : null };
}

function unreadRow(t: Translate, c: UnreadCard): BandRow {
  // 数の丸は「既読にする」のボタンを兼ねる（会話を開かずに既読にする）。
  const label = t('home.band.markRead');
  const markRead = { count: c.count, label, ariaLabel: t('home.band.actionFor', { action: label, name: c.name }), send: { type: 'session.seen.mark', ids: [c.id] } } satisfies BandRow['markRead'];
  // 統括は時刻の順のまま混ぜ、先頭の印だけ統括の絵にする。会話の画面には出さないので、押すとパネルを開く（パネルを開けば既読になる）。
  if (c.orchestrator) {
    const row: BandRow = { key: `unread:${c.id}`, lead: { kind: 'orch' }, name: c.name, context: null, text: c.latest, detail: null, tone: null, trail: [{ text: c.ago }], markRead, open: null, actions: [] };
    return c.orchestrator === 'current' ? { ...row, opensOrchestrator: true } : { ...row, open: { type: 'session.open', id: c.id } };
  }
  const row: BandRow = { key: `unread:${c.id}`, lead: { kind: 'dot', live: c.live, aside: c.aside }, name: c.name, context: c.projectName, text: c.latest, detail: null, tone: null, trail: [{ text: c.ago }], markRead, open: { type: 'session.open', id: c.id }, actions: [] };
  return c.agent !== undefined ? { ...row, agent: c.agent } : row;
}

function confirmRow(t: Translate, c: ConfirmCard): BandRow {
  // 別のプロジェクトに同じ本文の候補があっても、ボタンの名前が 1 つに決まるよう、読み上げの名前にプロジェクトを添える。
  const who = `${c.text}（${c.projectName}）`;
  return {
    key: `todo:${c.id}`, lead: { kind: 'todo' }, name: c.text, context: `${c.projectName} · ${c.ago}`, text: c.note, detail: null, tone: null, trail: [], open: { type: 'project.open', id: c.projectId },
    actions: [
      action(t, 'confirm', t('home.band.confirm'), who, { type: 'todo.confirm', id: c.id }, 'primary'),
      action(t, 'dismiss', t('home.band.dismiss'), who, { type: 'todo.reject', id: c.id }),
    ],
  };
}

/**
 * 確認待ちの群の見出しのボタン（2026-10-13 の決定、知らせの 9d）。中断の群と同じ並びで、確定が先、却下は控えめ（ghost）にする。
 * いまある提案を全部渡す。提案が無ければ置かない。
 */
function pendingHeadActions(t: Translate, confirm: ConfirmCard[]): BandAction[] {
  if (confirm.length === 0) return [];
  const todoIds = confirm.map((c) => c.id);
  const group = t('home.band.pending');
  return [
    action(t, 'confirmAll', t('home.band.confirmAll'), group, { type: 'pending.resolve', accept: true, sessionIds: [], todoIds }),
    action(t, 'dismissAll', t('home.band.dismissAll'), group, { type: 'pending.resolve', accept: false, sessionIds: [], todoIds }, 'ghost'),
  ];
}

/** 未読の群の見出しの「すべて既読」。並んでいる会話を全部渡す。0 件なら置かない。 */
function unreadHeadActions(t: Translate, unread: UnreadCard[]): BandAction[] {
  if (unread.length === 0) return [];
  return [action(t, 'readAll', t('home.band.readAll'), t('home.band.unread'), { type: 'session.seen.mark', ids: unread.map((c) => c.id) })];
}

/**
 * ホームのバナー（上の件数の細いバーと、押した群の引き出し）に渡すものを組む。
 * 4 つの群は要対応、未読、実行中、確認待ちの順で、0 件でも群は残す（薄い錠剤として出す）。
 * extra は後ろに足す群で、足したものがそのまま 4 つ目以降の錠剤になる（未解決のプロジェクトなど）。
 * 要対応は入力待ちのカードに、今日戻るのカードを続ける。実行中の見出しには内訳を添えない（件数は錠剤が言い、動きは行の点が言う）。
 */
export function presentHomeBand(home: BandInput, t: Translate, extra: BandGroup[] = []): HomeBandProps {
  const permission = home.attention.filter((a) => a.reason === 'permission').length;
  const reset = home.attention.filter((a) => a.reason === 'reset').length;
  const asking = home.attention.length - permission - reset;
  const reminders = home.returning.length;
  const attentionSummary = reset > 0 ? t('stop.band.attentionSummaryReset', { waiting: asking, permission, reset, reminders })
    : permission > 0 ? t('stop.band.attentionSummary', { waiting: asking, permission, reminders })
      : t('home.band.attentionSummary', { waiting: asking, reminders });
  const unread = home.unread ?? [];
  const held = home.held ?? [];
  const groups: BandGroup[] = [
    { id: 'attention', label: t('home.band.attention'), icon: 'alert', tone: 'wait', count: home.attention.length + home.returning.length + held.length, summary: attentionSummary, morning: true, rows: [...home.attention.map((a) => attentionRow(t, a)), ...home.returning.map((r) => returnRow(t, r)), ...held.map((h, i) => heldRow(t, h, i === 0 && home.attention.length + home.returning.length > 0))] },
    { id: 'unread', label: t('home.band.unread'), icon: 'unread', tone: 'unread', count: unread.reduce((n, c) => n + c.count, 0), summary: '', morning: false, rows: unread.map((c) => unreadRow(t, c)), headActions: unreadHeadActions(t, unread) },
    { id: 'running', label: t('home.band.running'), icon: 'tool', tone: 'default', count: home.running.length, summary: '', morning: false, rows: home.running.map((r) => runningRow(t, r)) },
    { id: 'pending', label: t('home.band.pending'), icon: 'check', tone: 'cand', count: home.confirm.length, summary: t('home.band.pendingSummary', { n: home.confirm.length }), morning: true, rows: home.confirm.map((c) => confirmRow(t, c)), headActions: pendingHeadActions(t, home.confirm) },
    ...extra,
  ];
  return { groups, morning: morningGroup(groups) };
}

/** 「さらに読み込む」の表示。remaining は全件から持っている行を引いた数、step は 1 回に読む件数、loading は読んでいる最中。 */
export type LoadMoreProps = { remaining: number; step: number; loading: boolean };

/**
 * ホームの画面に渡すもの（設計書 2.2、試作 B）。
 * band は上のバナーと引き出し、idle は 3 つの群がどれも 0 件のこと（バナーの代わりに「実行中のセッションはありません」の 1 行を出す）、
 * searching は語か触ったファイルで探している最中のこと（引き出しを閉じ、バナーの件数だけを残す）である。
 * list はステータスのタブ、欄、絞り込み、行を持つ平らな一覧で、loadMore は検索の結果の末尾の「さらに読み込む」（検索でないときは null）。
 * note はバナーの右端に添える 1 行で、始める前の確認のうち始めるのに要るツールが足りないあいだだけ持つ（2.11.4）。
 * setup は始める前の確認の群がバナーにあること（一覧の空の表示の文を選ぶ）。
 * 始める前の確認は、直すものがあるあいだ、バナーの最後の群（錠剤と引き出し）になる。
 * 要対応と実行中と確認待ちがどれも 0 件のときは、その 3 つの薄い錠剤を出さず、確認の群だけをバナーに置き、「実行中のセッションはありません」の 1 行は出さない。
 * 4 つ目の錠剤（場所の不明なプロジェクト）は、この PC で場所が消えたものがあるときだけ、3 つの群と確認の群のあいだに足す（presenters/unresolved.ts、2.11.5）。
 */
export type HomeScreenProps = { band: HomeBandProps; idle: boolean; searching: boolean; list: SessionListProps; allCount: number; loadMore: LoadMoreProps | null; note: string | null; setup: boolean };

/**
 * バナーの行のうち、セッションを開く行（入力待ち、戻る、実行中、確認待ち、中断）に、セッションのメニューを添える。
 * どの群から来た行でも、開く先（open の session.open）でセッションを見分ける。セッションが Store に無い行には付けない。
 */
export function withSessionMenus(group: BandGroup, store: Store, t: Translate): BandGroup {
  const add = (rows: BandRow[]) => rows.map((r) => {
    const s = r.open?.type === 'session.open' ? store.sessions[r.open.id] : undefined;
    return s ? { ...r, menu: presentSessionMenu(store, s, t) } : r;
  });
  return {
    ...group,
    rows: add(group.rows),
    ...(group.fold ? { fold: { ...group.fold, rows: add(group.fold.rows) } } : {}),
    ...(group.tail ? { tail: add(group.tail) } : {}),
  };
}

export function presentHomeScreen(state: State, store: Store, now: number): HomeScreenProps {
  const t = translatorOf(store);
  // 準備の確かめは起動のたびに取る。到着するまで、また到着しても直すものが無ければ、確認の群は出さない。
  // プロジェクトの行は、画面が持っているプロジェクトの数で決める（登録した直後に、準備の確かめを取り直す前でも行を消す）。
  const ready = store.readiness ? presentReadiness(liveReadiness(store.readiness, Object.values(store.projects)), t, undefined, state.muxCheck, { desktop: store.desktop, running: state.setupRunning, notifyAsk: store.notify.ask === true, translateAsk: translateAskOf(store.settings, store.readiness, clientPlatform()), guide: store.setupGuide ? setupGuidePrompt(t, store.setupGuide) : null, launch: canLaunchGuide(store) }) : null;
  const band0 = presentHomeBand(presentHome(state, store, now), t);
  // 実行中の行に、同じファイルの編集のバッジを重ねる（presenters/overlap.ts）。
  const base = { ...band0, groups: band0.groups.map((g) => withOverlaps(g, store, now)) };
  // 3 つの群の後ろに足す群は、前回実行中（中断の群）、場所の不明なプロジェクト、同じフォルダのプロジェクト、始める前の確認の順に並べる。0 件の群は足さない。
  const extra = [presentInterrupted(state, store, now), presentUnresolved(store, t), presentSameFolder(store, t), ready?.group ?? null].filter((g): g is BandGroup => g !== null);
  // 静かな日は、3 つの群がどれも 0 件のこと。足す群があれば、薄い 3 つの錠剤は出さず、足す群だけをバナーに置く。
  const quiet = base.groups.every((g) => g.count === 0);
  const groups = quiet ? extra : [...base.groups, ...extra];
  const band: HomeBandProps = { groups: (groups.length === 0 ? base.groups : groups).map((g) => withSessionMenus(g, store, t)), morning: morningGroup(groups) };
  const list = presentSessionList(state, store, now);
  const remaining = list.total - list.rows.length;
  return {
    band,
    idle: quiet && extra.length === 0,
    searching: usesServerSearch(state.search),
    list,
    allCount: list.allCount,
    loadMore: list.mode === 'search' && remaining > 0 ? { remaining, step: SEARCH_STEP, loading: list.loading } : null,
    note: ready?.note ?? null,
    setup: ready !== null,
  };
}
