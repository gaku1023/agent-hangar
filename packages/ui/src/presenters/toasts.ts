import { overlayReplaceable } from '../mediator/overlay.ts';
import type { State, Toast } from '../mediator/types.ts';
import { permissionToolLabel, providerFactOf, settingsSectionOf, stopReasonOf, type Translate } from '@agent-hangar/shared';
import { PERMISSION_BYPASS, permissionLabel } from '../views/primitives/permissionModel.ts';
import { projectDisplayName } from './projectName.ts';
import { presentSessionMenu, type SessionMenuStop } from './sessionMenu.ts';
import { osLabel, sasText } from './cloudMember.ts';
import type { Store } from '../store/store.ts';
import { durationLabel } from './format.ts';
import { translatorOf } from './i18n.ts';
import { askOf, presentLaunchPrep, type LaunchPrepAskView } from './launchPrep.ts';
import { arrivedCount } from './unresolved.ts';
import { presentUpdateCard, presentWhatsNew, type UpdateCardProps, type WhatsNewCardProps } from './update.ts';
import { presentCodexVersionCard, type CodexVersionCardProps } from './codexNotice.ts';
import { presentHeldEvents, type HeldEventsCardProps } from './heldEvents.ts';
import { sessionDotOf, type SessionDot } from './sessionLink.ts';
import { presentOpencodeVersionCard, type OpencodeVersionCardProps } from './opencodeNotice.ts';

/**
 * 入力待ちのカード 1 枚。
 * 押すとそのセッションを開いてターミナルにフォーカスする。
 * question は、問いが取れない入力待ち（許可待ちなど）では null である。
 * reason は止まっている理由（試作 stop-reason-proto の K1）。許可待ちは見出しを「許可待ち」にし、ask（ツールと命令）を問いの場所に出す。
 * リセット済みは見出しを「リセット済み」にし、question に続きを指示するよう言う文を入れる。使用制限そのものは手を出せないので通知カードにしない。
 */
export type WaitingCardProps = { sessionId: string; name: string; waited: string; question: string | null; reason: 'permission' | 'reset' | null; ask: { tool: string; input: string } | null };
/**
 * 右下に積む知らせ。
 * waiting は入力待ちのカードで、古いものが上、新しいものが下（ウィンドウの角に近い側）に来る。
 * ホームと、そのセッション自身の画面では、その件のカードは出さない（shownOnScreen）。
 * more は並べきれなかった入力待ちの数で、ホームへの案内に使う。
 * toasts は操作の結果（保存しました、コピーしました）と、操作の失敗である。
 * 戻る時刻の通知カード、通知の誘い、保持期間のバナー、互換の知らせは右下に積まない。戻る時刻はホームのバナーに、通知の誘いは始める前の確認に、残りはヘッダーの注意の行にある（presenters/notices.ts）。
 * blocked は、確認や入力のあるダイアログが開いていてカードを押せないことを表す。
 * 押しても Mediator が画面を移さないので、押せないように見せる。
 * arrived は、同期で他の PC から到着したプロジェクトの通知カード（設計書 2.11.5）で、count は、いまも到着したままのものの数である。0 なら null で、通知カードは出さない。
 * update は、アプリの更新の通知カード（presenters/update.ts）。どの画面でも出す（画面を移さないので、ダイアログが開いていても押せる）。
 * opencodeVersion は、未検証の opencode の版の通知カード（C7、presenters/opencodeNotice.ts）。同じ版では一度だけ出す。
 * join は、発行した参加コードへの参加リクエストの通知（試作 C1）。承認か拒否か期限切れで消える。設定のクラウド同期を開いている間は、そこの欄が同じことを言うので出さない。
 * phoneUndo は、スマホの解除の「元に戻す」（試作 E2）。Runtime が 5 秒を数え、解除を送るか元に戻すと消える。どの画面でも出す。
 * phoneLaunches は、スマホからの依頼でこの PC が起動した会話の通知（試作 F1）。受信した順で、その会話の画面を開いている間は出さない。
 * 入力待ちと同じく新しい SHOWN 枚までを並べ、並べきれない数を phoneLaunchMore に置く。
 */
export type ToastsProps = { toasts: Toast[]; waiting: WaitingCardProps[]; more: number; blocked: boolean; arrived: { count: number } | null; update: UpdateCardProps | null; whatsNew: WhatsNewCardProps | null; opencodeVersion?: OpencodeVersionCardProps | null; codexVersion?: CodexVersionCardProps | null; join: JoinCardProps | null; phoneUndo?: { name: string } | null; phoneLaunches?: PhoneLaunchCardProps[]; phoneLaunchMore?: number; prepProgress?: PrepProgressCardProps | null; launchApprovals?: LaunchApprovalCardProps[]; contextShorts?: ContextShortCardProps[]; modelMissings?: ModelMissingCardProps[]; heldEvents?: HeldEventsCardProps | null; openPrompts?: Record<string, OpenPromptCardProps>; tryNows?: TryNowCardProps[] };

/** 今すぐ試すのカード。where は送り先のプロジェクトの名前で、別の PC で再開したときは PC の名前を続ける。message は失敗の理由。 */
export type TryNowCardProps = { sessionId: string; phase: 'sending' | 'sent' | 'failed'; name: string; where: string; message: string | null };

function presentTryNows(state: State, store: Store, t: Translate): TryNowCardProps[] {
  return state.tryNows.flatMap((x): TryNowCardProps[] => {
    const s = store.sessions[x.sessionId];
    if (!s || x.cardClosed) return [];
    const p = s.projectId ? store.projects[s.projectId] : undefined;
    const project = p ? projectDisplayName(p, t) : t('common.label.uncategorized');
    return [{ sessionId: x.sessionId, phase: x.phase, name: s.name ?? t('common.label.noName'), where: x.device ? `${project} · ${x.device}` : project, message: x.message }];
  });
}

/**
 * ダイアログを閉じた後に走り続けている起動前の準備の進みの通知カード（試作の「途中で閉じる」）。line は今の段の 1 行、startedAt から経過時間を数える。
 * 準備が走っている間だけ出し、済んだら「開始しました」の知らせ（mediator/launch.ts）に替わる。key は「準備を中止」に添える。
 */
/** MCP の起動が準備の問いで止まった承認待ち 1 件のカード（#882）。launching があれば問いの代わりに起動中の 1 行を出す。 */
export type LaunchApprovalCardProps = { id: string; from: string | null; device: string | null; ask: LaunchPrepAskView; cancel: string; launching: string | null };

export type PrepProgressCardProps ={ key: string; line: string; startedAt: number };
/**
 * 起動した後にコンテキストが足りなかった会話の通知カード（試作の §3）。fix は整え直しの最中の 1 行（鍵の進みがまだ到着しなければ確認中の文、startedAt は null）、done は済んだこと。
 */
/** model は `provider/model` の形（分からなければ文から取れた名前、それも無ければ空）、name は接続先の表示名（分からなければ provider の ID）、projectId は会話のプロジェクト（無ければ null）。 */
export type ModelMissingCardProps = { sessionId: string; model: string; name: string; projectId: string | null };
/**
 * エージェントが会話を見てほしいと求めた知らせ（session.openPrompt）の中身。トーストの id で引く。
 * 状態の丸と、開く先の会話の題（1 行目）、求めた会話の題（2 行目。共通の URL から呼ばれたときと、この PC で分からない会話は null で出さない）。
 */
export type OpenPromptCardProps = SessionDot & { sessionId: string; name: string; fromName: string | null };

function presentOpenPrompts(state: State, store: Store, t: Translate): Record<string, OpenPromptCardProps> {
  const out: Record<string, OpenPromptCardProps> = {};
  for (const toast of state.toasts) {
    const p = toast.openPrompt;
    if (!p) continue;
    const s = store.sessions[p.sessionId];
    const from = p.fromSessionId ? store.sessions[p.fromSessionId] : undefined;
    out[toast.id] = { sessionId: p.sessionId, name: s?.name ?? t('common.label.noName'), ...(s ? sessionDotOf(s) : { live: null, aside: false, reason: null }), fromName: from ? from.name ?? t('common.label.noName') : null };
  }
  return out;
}

export type ContextShortCardProps = { sessionId: string; fix: { text: string; startedAt: number | null } | null; done: boolean };

/**
 * この画面が起動した準備を先に出す。無ければ、ほかから起動した準備（MCP の create_session、ほかのウィンドウ）のうち、
 * 会話に結び付いて段が動いている最新のものを同じ通知カードで出す。MCP の起動は準備を待たずに返るので、進みはここでしか見えない（#545）。
 */
function presentPrepProgress(state: State, store: Store, t: Translate): PrepProgressCardProps | null {
  const mark = state.launchPrep;
  const prep = mark ? store.launchPreps[mark.key] : undefined;
  if (mark && prep && prep.phase === 'running' && state.overlay.kind !== 'newSession' && (state.newSessionSent || mark.resume)) {
    return { key: mark.key, line: presentLaunchPrep(prep, t, mark.model).line.text, startedAt: prep.startedAt };
  }
  const other = Object.values(store.launchPreps)
    .filter((p) => p.key !== mark?.key && p.phase === 'running' && p.sessionId && p.steps.length > 0)
    .sort((a, b) => b.startedAt - a.startedAt)[0];
  return other ? { key: other.key, line: presentLaunchPrep(other, t, null).line.text, startedAt: other.startedAt } : null;
}

function presentContextShorts(state: State, store: Store, t: Translate): ContextShortCardProps[] {
  return state.contextShorts.map((c) => {
    const prep = c.fix ? store.launchPreps[c.fix.key] : undefined;
    return { sessionId: c.sessionId, fix: c.fix ? { text: prep ? presentLaunchPrep(prep, t, null).line.text : t('launchPrep.step.check'), startedAt: prep?.startedAt ?? null } : null, done: c.done };
  });
}

function presentModelMissings(state: State, store: Store): ModelMissingCardProps[] {
  const providers = store.opencodeOptions?.data?.providers ?? [];
  return state.modelMissings.map((c) => {
    const s = store.sessions[c.sessionId];
    const known = s?.stats.model ?? null;
    // 会話のモデルが provider/model で分かり、文から取れた名前と合うときだけ使う（合わなければ、文の名前のまま出す）。
    const ref = known && known.includes('/') && (!c.model || known.endsWith(`/${c.model}`)) ? known : c.model ?? '';
    const provider = ref.includes('/') ? ref.slice(0, ref.indexOf('/')) : '';
    // 表示名はポップアップのまとまりの見出しと同じ順（手書きの表、opencode の一覧、ID）。一覧はポップアップを開くまで無いことがある。
    const name = (provider ? providerFactOf(provider).name : null) ?? providers.find((p) => p.id === provider)?.name ?? (provider || 'opencode');
    return { sessionId: c.sessionId, model: ref, name, projectId: s?.projectId ?? null };
  });
}

/**
 * スマホから起動した会話の通知の中身（試作 F1）。
 * title は「〈スマホの名前〉から起動：〈プロジェクト〉（〈権限モード〉）」、name は会話の名前（まだ一覧に無ければ依頼の題）。
 * bypass は Bypass permissions で起動したことで、赤い通知にして「停止」を置く。stop は止める run（セッションのメニューの停止と同じ中身）で、動いていなければ null。
 */
export type PhoneLaunchCardProps = { sessionId: string; title: string; name: string; bypass: boolean; stop: SessionMenuStop | null };

function presentPhoneLaunches(state: State, store: Store, t: Translate): PhoneLaunchCardProps[] {
  return state.phoneLaunches.flatMap((l): PhoneLaunchCardProps[] => {
    if (state.screen.name === 'session' && state.screen.id === l.sessionId) return [];
    const s = store.sessions[l.sessionId];
    const projectId = s?.projectId ?? l.projectId;
    const p = projectId ? store.projects[projectId] : undefined;
    const project = p ? projectDisplayName(p, t) : l.scratch ? t('project.name.quick') : t('common.label.uncategorized');
    const mode = permissionLabel(l.permissionMode, t);
    const title = l.phone ? t('phoneLaunch.notice.title', { phone: l.phone, project, mode }) : t('phoneLaunch.notice.titleUnknown', { project, mode });
    const menu = s ? presentSessionMenu(store, s, t).stop : null;
    return [{ sessionId: l.sessionId, title, name: s?.name ?? l.title, bypass: l.permissionMode === PERMISSION_BYPASS, stop: menu && menu !== 'external' && !('peer' in menu) ? menu : null }];
  });
}

/** 参加リクエストの通知の中身。os は表示名、sas は区切りつきの確認コード（123 456）。 */
export type JoinCardProps = { name: string; os: string; sas: string };

function presentJoinCard(state: State, store: Store): JoinCardProps | null {
  const a = store.cloudMember.add;
  if (a.kind !== 'requested') return null;
  if (state.screen.name === 'settings' && settingsSectionOf(state.screen.at) === 'cloud') return null;
  return { name: a.request.name, os: osLabel(a.request.os), sas: sasText(a.request.sas) };
}

/**
 * 並べるカードの上限。
 * 入力待ちは 4 件目からは数だけにして、ホームの要対応へ案内する。
 * スマホから起動した会話の通知も 4 件目からは数だけにする（前の通知を下げると、隠れていた古いものが順に出る）。
 */
const SHOWN = 3;

/**
 * いま見ている画面が、その入力待ちを既に知らせているか。
 * ホームは「要対応」のカードが、そのセッション自身の画面は端末の枠線の灯と端末そのものが言っている。
 * 同じ件を右下にも積むと、一覧や右の欄を覆うだけになる。ほかの画面では今までどおり出す。
 */
function shownOnScreen(state: State, sessionId: string): boolean {
  return state.screen.name === 'home' || (state.screen.name === 'session' && state.screen.id === sessionId);
}

export function presentToasts(state: State, store: Store, now: number): ToastsProps {
  const t = translatorOf(store);
  const cards = state.waitingToasts.flatMap((id): WaitingCardProps[] => {
    const s = store.sessions[id];
    if (!s || shownOnScreen(state, id)) return [];
    const reason = stopReasonOf(s);
    const name = s.name ?? t('common.label.noName');
    if (reason === 'permission') return [{ sessionId: s.id, name, waited: durationLabel(t, now - (s.lastActivityAt ?? now)), question: null, reason, ask: s.permission ? { tool: permissionToolLabel(t, s.permission.tool), input: s.permission.input } : null }];
    if (reason === 'reset') return [{ sessionId: s.id, name, waited: durationLabel(t, Math.max(0, now - (s.limit?.resetsAt ?? now))), question: t('stop.notify.reset'), reason, ask: null }];
    return [{ sessionId: s.id, name, waited: durationLabel(t, now - (s.lastActivityAt ?? now)), question: s.activity?.question ?? null, reason: null, ask: null }];
  });
  const waiting = cards.slice(-SHOWN);
  const arrived = arrivedCount(store, state.arrivedProjects);
  const launches = presentPhoneLaunches(state, store, t);
  const phoneLaunches = launches.slice(-SHOWN);
  return { toasts: state.toasts, waiting, more: cards.length - waiting.length, blocked: !overlayReplaceable(state.overlay), arrived: arrived > 0 ? { count: arrived } : null, update: presentUpdateCard(store), whatsNew: presentWhatsNew(store), opencodeVersion: presentOpencodeVersionCard(state, store), codexVersion: presentCodexVersionCard(state, store), join: presentJoinCard(state, store), phoneUndo: store.cloudMember.phoneUndo ? { name: store.cloudMember.phoneUndo.name } : null, phoneLaunches, phoneLaunchMore: launches.length - phoneLaunches.length, prepProgress: presentPrepProgress(state, store, t), launchApprovals: store.launchApprovals.map((a) => ({ id: a.id, from: a.from, device: a.device, ask: askOf(a.ask, t, a.model), cancel: t('launchPrep.approval.cancel'), launching: a.state === 'launching' ? t('launchPrep.approval.launching') : null })), contextShorts: presentContextShorts(state, store, t), modelMissings: presentModelMissings(state, store), heldEvents: presentHeldEvents(store, t), openPrompts: presentOpenPrompts(state, store, t), tryNows: presentTryNows(state, store, t) };
}
