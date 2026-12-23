import { accountsStep } from './accounts.ts';
import { arrivedStep } from './arrived.ts';
import { contextShortStep } from './contextShort.ts';
import { tryNowStep } from './tryNow.ts';
import { modelMissingStep } from './modelMissing.ts';
import { wakeGlowStep } from './wakeGlow.ts';
import { phoneLaunchStep, settlePhoneLaunches } from './phoneLaunch.ts';
import { configSyncStep } from './configSync.ts';
import { connectionStep } from './connection.ts';
import { interruptedStep } from './interrupted.ts';
import { launchStep, pushInvestigateToast } from './launch.ts';
import { muxGuideStep } from './muxGuide.ts';
import { linkRepairStep } from './linkRepair.ts';
import { setupStep } from './setup.ts';
import { liveStep, settleWaiting } from './live.ts';
import { returnStep } from './returnDue.ts';
import { heldSeenStep } from './heldSeen.ts';
import { noticesStep } from './notices.ts';
import { notifyStep } from './notify.ts';
import { updateStep } from './update.ts';
import { codexVersionStep } from './codexVersion.ts';
import { opencodeVersionStep } from './opencodeVersion.ts';
import { cloudMemberStep } from './cloudMember.ts';
import { peerChatStep } from './peerChat.ts';
import { ORCH_WIDTH_DEFAULT, orchestratorSeenStep, orchestratorStep } from './orchestrator.ts';
import { overlayStep } from './overlay.ts';
import { projectCandidatesStep } from './projectCandidates.ts';
import { projectCreateStep } from './projectCreate.ts';
import { PAGE_SIZE_DEFAULT } from './paging.ts';
import { promoteStep } from './promote.ts';
import { resumeHereStep } from './resumeHere.ts';
import { retentionStep } from './retention.ts';
import { screenStep, seenStep } from './screen.ts';
import { sessionViewStep } from './sessionView.ts';
import { settingsStep } from './settings.ts';
import { SIDEBAR_WIDTH_DEFAULT, sidebarFoldStep, sidebarLiveStep, sidebarOrderStep, sidebarStep, sidebarWidthStep } from './sidebar.ts';
import { projectRailStep } from './projectRail.ts';
import { emptyPanes, followScreen, paneStep, paneTerminals, prunePanes, savePanes } from './panes.ts';
import { syncStep } from './sync.ts';
import { todosStep } from './todos.ts';
import { diskShortStep } from './diskShort.ts';
import { workbenchStep } from './workbench.ts';
import type { Input, State, Step, Toast } from './types.ts';
import type { Store } from '../store/store.ts';

export type { State, Input, Effect, Step } from './types.ts';

export function initialState(): State {
  return { screen: { name: 'booting' }, overlay: { kind: 'none' }, connection: 'connecting', reconnectAttempt: 0, staleSince: null, nextRetryAt: null, sessionView: {}, search: { text: '', filter: {}, page: 1 }, pageSize: PAGE_SIZE_DEFAULT, searchSort: 'match', launch: { kind: 'idle' }, launchPrep: null, contextShorts: [], tryNows: [], takeovers: [], modelMissings: [], wakeGlow: [], waitingSeen: [], waitingBare: [], waitingKeys: [], waitingCarried: [], unreadSeen: 0, seenAsked: null, unreadKept: null, returnSeen: [], heldSeen: [], promote: { kind: 'idle' }, projectCreate: { kind: 'idle' }, accountAdd: { kind: 'idle' }, linkRepair: { detail: null, working: false, error: null }, toasts: [], arrivedProjects: [], phoneLaunches: [], history: { back: false, forward: false }, sidebarCollapsed: false, sidebarWidth: SIDEBAR_WIDTH_DEFAULT, sidebarOrder: [], panes: emptyPanes(), orchestratorOpen: false, orchestratorWidth: ORCH_WIDTH_DEFAULT, orchSeenAsked: null, sidebarFolded: [], projectRailFolded: {}, noticesRead: [], diskShortToasted: false, opencodeVersionSeen: null, codexVersionSeen: null, newSessionDraft: null, newSessionSent: false, launchSent: null, launchPrefs: {}, waitingToasts: [], nextToastId: 1, settingsSave: {}, copied: null, muxCheck: 'idle', setupRunning: null, todoUndo: [], resumeQueue: { queued: [], active: [], failed: {} } };
}

function pushToast(state: State, level: 'info' | 'error', message: string, holdMs?: number): State {
  return { ...state, toasts: [...state.toasts, { id: String(state.nextToastId), level, message, ...(holdMs !== undefined ? { holdMs } : {}) }], nextToastId: state.nextToastId + 1 };
}

/**
 * 直交する領域の状態機械を順に試し、最初に応答した領域の結果を採る。残りは横断的な入力。
 * Store は読むだけで、変えない。Store を変えるのは Runtime である。
 */
export function transition(state: State, store: Store, input: Input): Step {
  // muxGuide は、セッションを始める操作（launch と resumeHere が受けるもの）を psmux が無いときに止めるので、それらより前に置く。
  // promoteStep、projectCreateStep、retentionStep は overlay.close を横取りするので overlayStep より前に置く。
  // accountsStep は確認を出す領域なので、overlayStep より前に置く。
  // linkRepair は overlay.close を横取りする（直している最中は閉じない）ので、overlayStep より前に置く。
  // configSync は適用の最中の overlay.close を握りつぶすので、overlayStep より前に置く。
  // 引き継ぎの再開が済んだときの画面の扱い（移さない）は launchStep の launch.done にある。launchStep は resumeHereStep より先に走るので、そこで takeovers を見て navigate を止める。
  // syncStep と resumeHereStep は overlayStep の後ろに置く。
  // 確認ダイアログと下見のダイアログは overlay.close で閉じたいので、横取りする領域の後ろでなければならない。
  if (input.kind === 'store') return storeChanged(state, store);
  // ストアを読む領域には、ここでストアを添える。
  const screen = (s: State, i: Input) => screenStep(s, store, i);
  const sessionView = (s: State, i: Input) => sessionViewStep(s, store, i);
  const workbench = (s: State, i: Input) => workbenchStep(s, store, i);
  const todos = (s: State, i: Input) => todosStep(s, store, i);
  const arrived = (s: State, i: Input) => arrivedStep(s, store, i);
  const phoneLaunch = (s: State, i: Input) => phoneLaunchStep(s, store, i);
  const contextShort = (s: State, i: Input) => contextShortStep(s, store, i);
  const modelMissing = (s: State, i: Input) => modelMissingStep(s, i);
  const tryNow = (s: State, i: Input) => tryNowStep(s, store, i);
  const wakeGlow = (s: State, i: Input) => wakeGlowStep(s, i);
  const update = (s: State, i: Input) => updateStep(s, store, i);
  const opencodeVersion = (s: State, i: Input) => opencodeVersionStep(s, store, i);
  const codexVersion = (s: State, i: Input) => codexVersionStep(s, store, i);
  const configSync = (s: State, i: Input) => configSyncStep(s, store, i);
  const connection = (s: State, i: Input) => connectionStep(s, store, i);
  const launch = (s: State, i: Input) => launchStep(s, store, i);
  const interrupted = (s: State, i: Input) => interruptedStep(s, store, i);
  const muxGuide = (s: State, i: Input) => muxGuideStep(s, store, i);
  const linkRepair = (s: State, i: Input) => linkRepairStep(s, store, i);
  const promote = (s: State, i: Input) => promoteStep(s, store, i);
  const projectCreate = (s: State, i: Input) => projectCreateStep(s, store, i);
  const projectCandidates = (s: State, i: Input) => projectCandidatesStep(s, store, i);
  const settings = (s: State, i: Input) => settingsStep(s, store, i);
  const pane = (s: State, i: Input) => paneStep(s, store, i);
  const orch = (s: State, i: Input) => orchestratorStep(s, i, store);
  const peerChat = (s: State, i: Input) => peerChatStep(s, store, i);
  for (const step of [connection, screen, muxGuide, setupStep, launch, interrupted, promote, projectCreate, projectCandidates, retentionStep, linkRepair, accountsStep, configSync, overlayStep, syncStep, resumeHereStep, settings, sessionView, pane, sidebarStep, sidebarOrderStep, sidebarFoldStep, sidebarWidthStep, projectRailStep, returnStep, arrived, phoneLaunch, contextShort, modelMissing, tryNow, wakeGlow, noticesStep, notifyStep, update, opencodeVersion, codexVersion, cloudMemberStep, peerChat, orch, todos, workbench]) {
    const r = step(state, input);
    if (r) return settled(state, r, store);
  }
  if (input.kind === 'server') {
    if (input.event.type === 'toast') return { state: pushToast(state, input.event.level, input.event.message, input.event.holdMs), effects: [] };
    // エージェントが会話を見てほしいと求めた。画面は切り替えず、知らせを 1 枚積む。同じ会話への求めは新しい 1 枚にまとめる。
    if (input.event.type === 'session.openPrompt') {
      const { sessionId, deviceId, fromSessionId } = input.event;
      const rest = state.toasts.filter((t) => t.openPrompt?.sessionId !== sessionId);
      const toast: Toast = { id: String(state.nextToastId), level: 'info', message: store.sessions[sessionId]?.name ?? '', openPrompt: { sessionId, deviceId, fromSessionId } };
      return { state: { ...state, toasts: [...rest, toast], nextToastId: state.nextToastId + 1 }, effects: [] };
    }
    return { state, effects: [] };
  }
  if (input.kind === 'runtime') {
    if (input.event.type === 'api.failed') {
      // 事情が付いた失敗（アカウントの切り替え）は、トーストから「エージェントで調査…」へ進める。
      if (input.event.investigate) return { state: pushInvestigateToast(state, store, input.event.investigate), effects: [] };
      return { state: pushToast(state, 'error', input.event.message, input.event.holdMs), effects: [] };
    }
    // まとめる確認を出せなかった（決めるまで閉じないダイアログが開いていた）。断られた理由だけを知らせる。
    if (input.event.type === 'api.conflict' && input.event.kind === 'sameFolder') return { state: pushToast(state, 'error', input.event.conflict.error), effects: [] };
    return { state, effects: [] };
  }
  const i = input.action;
  switch (i.type) {
    case 'index.rebuild': return { state, effects: [{ kind: 'api.rebuildIndex' }] };
    case 'toast.dismiss': return { state: { ...state, toasts: state.toasts.filter((t) => t.id !== i.id) }, effects: [] };
    default: return { state, effects: [] };
  }
}

/**
 * ストアが変わった。ストアから決まる状態を、順に合わせる。
 * 入力待ちの知らせ（live.ts の liveStep）、サイドバーの「動いている」の並び（sidebar.ts の sidebarLiveStep）の順である。
 * どちらも、ストアの顔ぶれが前に見たものと同じなら何もしない。
 */
function storeChanged(prev: State, store: Store): Step {
  const state = diskShortStep(prev, store);
  const waiting = liveStep(state, store);
  const live = sidebarLiveStep(waiting.state, store);
  // 開いて見ているセッションに未読が増えたら、すぐ既読にする。
  const seen = seenStep(live.state, store, true);
  // 統括のパネルを開いている間は、統括の会話の未読も同じく既読にする。
  const orchSeen = orchestratorSeenStep(seen.state, store, true);
  // 開いて見ているセッションに仮に進んだ質問が届いたら、すぐ見たことにする。
  const held = heldSeenStep(orchSeen.state, store);
  // Store から消えたセッションのペインは外す。
  const pruned = prunePanes(held.state, store);
  // どちらも動かなかったら、整え（settled）を通さずそのまま返す。
  // ストアは本文が伸びるたびに変わるので、そのたびにカードを触ると、無関係な更新でカードが動いてしまう。
  if (pruned === state && waiting.effects.length === 0 && live.effects.length === 0 && seen.effects.length === 0 && orchSeen.effects.length === 0 && held.effects.length === 0) return { state, effects: [] };
  return settled(state, { state: pruned, effects: [...waiting.effects, ...live.effects, ...seen.effects, ...orchSeen.effects, ...held.effects] }, store);
}

/**
 * 領域が応答した後の整え。
 * 開いたセッションの入力待ちのカードは、見えているので下げる（live.ts の settleWaiting）。
 * スマホから起動した会話の通知も、その画面を開いたか、その run へ停止を送ったら下げる（phoneLaunch.ts の settlePhoneLaunches）。
 */
function settled(prev: State, r: Step, store: Store): Step {
  const state = followScreen(prev.screen, settlePhoneLaunches(settleWaiting(r.state), store, r.effects));
  // 分割の木か操作中が変わったら、1 回だけ保存する（mediator/panes.ts）。
  // 並べたペインの端末の接続も、木と画面に合わせる（同じ所）。
  const panes = savePanes(prev, state, paneTerminals(prev, state, r.effects));
  // 会話を開いたら、その会話の仮に進んだ質問を見たことにする（mediator/heldSeen.ts）。
  const held = prev.screen === state.screen ? null : heldSeenStep(state, store);
  const next = held && held.state !== state ? held.state : state;
  const effects = held && held.effects.length > 0 ? [...panes, ...held.effects] : panes;
  return fetchDirsOnOpen(prev, next === r.state && effects === r.effects ? r : { state: next, effects });
}

/**
 * 新しいセッションのダイアログか作成のダイアログが開いたら、未登録のフォルダの一覧を取りに行く。
 * 開く経路（⌘N、ヘッダー、カード、パレット、作成して始める）が多いので、開いた瞬間をここで 1 か所で見る。
 */
function fetchDirsOnOpen(prev: State, r: Step): Step {
  const k = r.state.overlay.kind;
  // 予定の画面のフォームも、新しいセッションと同じプロジェクトのチップを出すので、画面を開いたときに取る。
  const opened = ((k === 'newSession' || k === 'newProject') && prev.overlay.kind !== k) || (r.state.screen.name === 'schedules' && prev.screen.name !== 'schedules');
  // 新しいセッションのダイアログは、PC の選択のために、ほかの PC の様子も取る（読めなくても、この PC への起動は今までどおりできる）。
  return opened ? { ...r, effects: [...r.effects, { kind: 'api.workspaceDirs' }, ...(k === 'newSession' ? [{ kind: 'api.peers' as const }] : [])] } : r;
}
