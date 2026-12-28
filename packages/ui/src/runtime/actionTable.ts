import { sameValue } from '../lib/same.ts';
import { eventsAvailable, type AwayDto, type AccountsDto, type EventHookFailureDto, type InvestigateContext, type UiAction, type SyncStatusBody, type TerminalApp } from '@agent-hangar/shared';
import { applyConfigDetail, applyHeadlessPage, HEADLESS_PAGE, CUSTOM_PROVIDER_ROW, type EventNotice, type EventTriggerState, gitFileKey, type EditorOpenAction, type OpencodeProviderOp, type OpencodeProvidersState, type Store } from '../store/store.ts';
import type { OpencodeProvidersDto, PeerLoginOutcomeDto } from '@agent-hangar/shared';
import { EditorMissingApiError, type ApiClient } from './api.ts';
import { sameInspect } from '../store/folderInspect.ts';

/** iTerm2 で開けず、Terminal.app に落ちたときの知らせ。文そのものではなく辞書の鍵で、Runtime が現在の言語で引いて出す。 */
export const FELL_BACK = 'runtime.openTerminal.fellBack' as const;
/** Windows Terminal が無く、既定のターミナルに落ちたときの知らせ。 */
export const FELL_BACK_WINDOWS = 'runtime.openTerminal.fellBackWindows' as const;
/** 応答のあとに知らせられる文の鍵（引数の無いもの）。 */
/** 既定のブラウザが見つからず、既定のアプリで開いたときの知らせ。 */
export const OPEN_FELL_BACK = 'runtime.openPath.fellBack' as const;
export type CallToast = typeof FELL_BACK | typeof FELL_BACK_WINDOWS | typeof OPEN_FELL_BACK;

/**
 * 読み切るのに時間がかかる知らせを出しておく長さ（ミリ秒）。
 * 既定の info は 4 秒で消える（views/ToastStack.tsx の INFO_TOAST_MS）。
 * 長い文を 4 秒では読めないので、その知らせだけ、これを添えて長くする。ほかの知らせの長さは変えない。
 */
export const LONG_TOAST_MS = 8000;

/** 外部ターミナルで開いた応答の知らせ。落ちたときだけ、落ちた先で文を選ぶ。 */
const fellBackToast = (r: { app: TerminalApp; fellBack: boolean }): CallToast | null => (r.fellBack ? (r.app === 'windowsDefault' ? FELL_BACK_WINDOWS : FELL_BACK) : null);

/** 長く出す知らせ。外部ターミナルが開けず別のもので開いたという文は長く、何が起きたかを読む間が要る（Windows Terminal が無いとき、iTerm2 で開けなかったとき）。 */
const holdOf = (toast: CallToast): number | undefined => (toast === FELL_BACK_WINDOWS || toast === FELL_BACK || toast === OPEN_FELL_BACK ? LONG_TOAST_MS : undefined);

/** 応答を受けた後にすること。apply は応答が着いた時点の Store に当てる。toast は情報の知らせで、toastHoldMs は出しておく長さ（省くと既定）である。 */
export type CallDone = { apply?: (store: Store) => Store; toast?: CallToast; toastHoldMs?: number };
/**
 * API の呼び出し 1 回と、その前後の扱い。
 * before は呼ぶ前に Store に当てる（実行中だと分かるよう、前の結果を消すなど）。
 * 失敗は、ふつうは Runtime がトーストにする。
 * failed を持つ行だけは、トーストにせず failed で Store に書く（画面が入力の欄のそばに理由を出し、入れたものを残せるように）。
 * failed が null を返した失敗は、ふつうどおりトーストにする。
 * failHoldMs を持つ行の失敗は、その長さで消える error のトーストにする（押した直後に読めば足りる失敗。ほかの error は閉じるまで残る）。
 */
/** failInvestigate は、失敗のトーストに「エージェントで調査…」を付けるときの事情（エラーの文は失敗の時点で足す）。 */
export type ApiCall = { before?: (store: Store) => Store; run: (api: ApiClient) => Promise<CallDone>; failed?: (store: Store, error: unknown) => Store | null; failHoldMs?: number; failInvestigate?: Omit<InvestigateContext, 'message'> };

type After<T> = { before?: (store: Store) => Store; apply?: (store: Store, r: T) => Store; toast?: (r: T) => CallToast | null; failed?: (store: Store, error: unknown) => Store | null; failHoldMs?: number; failInvestigate?: Omit<InvestigateContext, 'message'> };

/** 行の共通の形。API を呼び、応答を Store に当て、知らせがあれば添える。応答の型は、ここで閉じる。 */
function call<T>(run: (api: ApiClient) => Promise<T>, after: After<T> = {}): ApiCall {
  const { before, apply, toast, failed, failHoldMs, failInvestigate } = after;
  return {
    ...(before ? { before } : {}),
    ...(failInvestigate ? { failInvestigate } : {}),
    ...(failed ? { failed } : {}),
    ...(failHoldMs !== undefined ? { failHoldMs } : {}),
    run: (api) => run(api).then((r) => {
      const message = toast?.(r) ?? null;
      const hold = message !== null ? holdOf(message) : undefined;
      return { ...(apply ? { apply: (store: Store) => apply(store, r) } : {}), ...(message !== null ? { toast: message } : {}), ...(hold !== undefined ? { toastHoldMs: hold } : {}) };
    }),
  };
}

const awayApply = (cur: Store, away: AwayDto): Store => (sameValue(cur.away, away) ? cur : { ...cur, away });

const withSync = (store: Store, sync: SyncStatusBody): Store => ({ ...store, sync });

/**
 * エディタで開く行の失敗。エディタが見つからない（409）ときは、トーストにせず「<名前> が見つかりません」の面を出す（試作の 1-3 の B）。
 * ほかの失敗は、ふつうどおりトーストにする（failHoldMs を渡せば、その長さで消える）。開けたら面を閉じる。
 */
const editorOpen = (action: EditorOpenAction, run: (api: ApiClient) => Promise<void>, failHoldMs?: number): ApiCall => call(run, {
  apply: (store) => (store.editorMissing ? { ...store, editorMissing: null } : store),
  failed: (store, e) => (e instanceof EditorMissingApiError ? { ...store, editorMissing: { ...e.body, retry: action, n: (store.editorMissing?.n ?? 0) + 1 } } : null),
  ...(failHoldMs !== undefined ? { failHoldMs } : {}),
});
const withAccounts = (store: Store, accounts: AccountsDto): Store => ({ ...store, accounts });

const EMPTY_PROVIDERS: OpencodeProvidersState = { status: 'loading', data: null, busy: null, error: null, added: null, login: null };
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** 設定のプロバイダーの面を書き換える。まだ読んでいなければ空から。 */
const withProviders = (store: Store, f: (p: OpencodeProvidersState) => Partial<OpencodeProvidersState>): Store => {
  const p = store.opencodeProviders ?? EMPTY_PROVIDERS;
  return { ...store, opencodeProviders: { ...p, ...f(p) } };
};
/**
 * プロバイダーを変える操作（接続、解除、モデル ID の追加、OpenAI 互換のサーバー）。答えは新しい一覧で、そのまま入れる。
 * 送る間はその行を busy にし、失敗はトーストにせず、その行の欄のそばに出す（入れたものを残せるように）。
 * 接続して一覧に新しく入った行を added にする（入るときに目立たせる）。
 */
function providerCall(id: string, op: OpencodeProviderOp, run: (api: ApiClient) => Promise<OpencodeProvidersDto>): ApiCall {
  return call(run, {
    before: (store) => withProviders(store, () => ({ busy: { id, op }, error: null, added: null })),
    apply: (store, data) => withProviders(store, (p) => {
      const had = new Set(p.data?.connected.map((x) => x.id) ?? []);
      const fresh = data.connected.find((x) => !had.has(x.id))?.id ?? null;
      return { status: 'ready', data, busy: null, added: op === 'disconnect' || op === 'model' ? null : fresh };
    }),
    failed: (store, e) => withProviders(store, () => ({ busy: null, error: { id, op, message: errText(e) } })),
  });
}

/**
 * webhook を付けられなかった理由の文。
 * 権限なしは画面が辞書で言い、それ以外はサーバの文をそのまま出す。
 */
const hookNotice = (h: EventHookFailureDto): EventNotice => (h.status === 'no_admin' ? { kind: 'no_admin' } : h.message ? { kind: 'text', text: h.message } : { kind: 'hook_failed' });
const failureOf = (r: unknown): EventHookFailureDto | null => {
  const h = (r as { hook?: { status?: string } }).hook;
  return h && h.status !== 'registered' ? (h as EventHookFailureDto) : null;
};
/**
 * quiet でないときは rev を進める。
 * before（まだ何も済んでいない）だけ quiet にする。
 */
const withEventTrigger = (store: Store, f: (e: EventTriggerState) => Partial<EventTriggerState>, quiet = false): Store => ({ ...store, eventTrigger: { ...store.eventTrigger, ...f(store.eventTrigger), rev: store.eventTrigger.rev + (quiet ? 0 : 1) } });
const heldSnapshot = (api: ApiClient) => api.heldEvents().then((r) => r.held);
const eventSnapshot = (api: ApiClient) => Promise.all([api.eventBindings(), api.prClaims()]).then(([b, c]) => ({ ready: true, bindings: b.bindings, claims: c.claims }));
/**
 * 書き込みが済んだあとの読み直し。
 * 読み直しだけが失敗しても、書き込みは済んでいるので null を返して前の一覧を残す。
 * 失敗にすると、利用者が同じ操作を打ち直して二重に作る（次の間隔の読み直しが追いつく）。
 */
const reloadAfterWrite = (api: ApiClient) => eventSnapshot(api).catch(() => null);
/**
 * 一覧に影響する操作の共通の形。
 * 済んだら読み直す。
 * 失敗は、トーストにせず一覧の頭の一文にする。
 */
const eventOp = (run: (api: ApiClient) => Promise<unknown>): ApiCall => call(
  (api) => run(api).then((r) => reloadAfterWrite(api).then((snap) => ({ snap, failure: failureOf(r) }))),
  {
    before: (store) => withEventTrigger(store, () => ({ error: null }), true),
    apply: (store, { snap, failure }) => withEventTrigger(store, () => ({ ...(snap ?? {}), error: failure ? hookNotice(failure) : null })),
    failed: (store, e) => withEventTrigger(store, () => ({ error: { kind: 'text', text: errText(e) } })),
  },
);

type Rows = { [K in UiAction['type']]?: (action: Extract<UiAction, { type: K }>, store: Store) => ApiCall | null };

/**
 * API を 1 回呼ぶだけの UiAction の表。
 * ここにある UiAction は、Mediator も Effect も通らない。Runtime が受けて、この表で引いた呼び出しをそのまま実行する。
 * 行は、UiAction の中身と Store（読むだけ）から呼び出しを組む。null を返せば何も呼ばない。
 * State を読むもの、State を変えるもの、応答を Mediator へ戻すもの、API を 2 回以上呼ぶものは、ここへ置かず Mediator に残す。
 */
export const actionTable = {
  // 画面の正は後から到着する project.upsert なので、返り値は Store に入れない。
  'project.setStatus': (i) => call((api) => api.setProjectStatus(i.id, i.status)),
  'project.rename': (i) => call((api) => api.renameProject(i.id, i.name)),
  // 外で開けなかった（この PC にパスが無い、プロジェクトが消えた）知らせは、押した直後に読めば足りるので、長く出してから消す。
  'project.openEditor': (i) => editorOpen(i, (api) => api.projectOpenEditor(i.id, i.once), LONG_TOAST_MS),
  'project.openTerminalApp': (i) => call((api) => api.projectOpenTerminal(i.id), { toast: fellBackToast, failHoldMs: LONG_TOAST_MS }),

  'session.openTerminalApp': (i) => call((api) => api.openTerminalApp(i.runId, i.tabId ?? null), { toast: fellBackToast }),
  'session.openEditor': (i) => editorOpen(i, (api) => api.openEditor(i.sessionId, undefined, { once: i.once })),
  // 変更したファイルを押したとき。path は本文に出てきた綴りのまま渡す。line は差分から開くときの行。
  'session.openFile': (i) => editorOpen(i, (api) => api.openEditor(i.sessionId, i.path, { line: i.line, once: i.once })),
  'localPath.open': (i) => call((api) => api.openLocalPath(i.sessionId, i.path, i.mode, i.withApp), { toast: (r) => (r.fellBack ? OPEN_FELL_BACK : null) }),
  // 画面の正は後から到着する session.upsert なので、返り値は Store に入れない。
  'session.state.reject': (i) => call((api) => api.rejectSessionState(i.id)),
  // 別のプロジェクトへ移す。画面の正は後から到着する session.upsert なので、返り値は Store に入れない。
  'session.move': (i) => call((api) => api.moveSession(i.id, i.projectId)),
  // 消す。画面の正は後から到着する session.removed なので、返り値は Store に入れない。
  'session.delete': (i) => call((api) => api.deleteSession(i.id)),
  // MCP の削除の依頼への答え。画面の正は後から到着する deleteApprovals.update なので、返り値は Store に入れない。
  'schedule.delete': (i) => call((api) => api.deleteSchedule(i.id)),
  'schedule.run': (i) => call((api) => api.runSchedule(i.id)),
  'schedule.confirm': (i) => call((api) => api.confirmSchedules(i.ids)),
  'schedule.loadEnded': (i) => call((api) => api.endedSchedules(i.month), { apply: (store, r) => ({ ...store, scheduleEnded: { ...store.scheduleEnded, [i.month]: r.schedules } }) }),
  'schedule.deleteEnded': (i) => call((api) => api.deleteEndedSchedules(i.ids)),
  // イベント（#563）。
  // 読み直しの失敗は、間隔で何度も来るので黙って前の一覧を残す。
  // 読み直しで一覧が変わっていなければ、Store も rev も動かさない（15 秒ごとの読み直しで repo のラベルが取り直さないように）。
  'events.load': () => call(eventSnapshot, {
    apply: (store, snap) => {
      const e = store.eventTrigger;
      if (e.ready && JSON.stringify([e.bindings, e.claims]) === JSON.stringify([snap.bindings, snap.claims])) return store;
      return withEventTrigger(store, () => snap);
    },
    failed: (store) => store,
  }),
  'events.create': (i) => call(
    (api) => api.createEventBinding(i.input).then(async (r) => ({ failure: failureOf(r), created: 'binding' in r, snap: 'binding' in r ? await reloadAfterWrite(api) : null })),
    {
      before: (store) => withEventTrigger(store, (e) => ({ form: { ...e.form, busy: true, error: null } }), true),
      apply: (store, { failure, created, snap }) => withEventTrigger(store, (e) => (created && !failure
        ? { ...(snap ?? {}), form: { busy: false, error: null, done: e.form.done + 1 } }
        : { form: { ...e.form, busy: false, error: failure ? hookNotice(failure) : null } })),
      failed: (store, e) => withEventTrigger(store, (cur) => ({ form: { ...cur.form, busy: false, error: { kind: 'text', text: errText(e) } } })),
    },
  ),
  // 閉じている間に溜まったイベントの通知カード（#563）。
  // イベントを使えない PC では読まない。
  // 読み直しの失敗は黙って前の山を残す。
  'heldEvents.load': (_i, store) => (eventsAvailable(store.sync) ? call(heldSnapshot, {
    apply: (cur, held) => (JSON.stringify(cur.heldEvents) === JSON.stringify(held) ? cur : { ...cur, heldEvents: held }),
    failed: (cur) => cur,
  }) : null),
  // 選びを送る。
  // 送れなかったときは、ふつうどおりエラーのトーストにして通知カードは残す（サーバは 409 で選びを断ることがある）。
  // 送れたら山を読み直す。
  // 読み直しだけが失敗しても送った分は済んでいるので、選んだ結び付けの分をこの PCの山から外す。
  'heldEvents.run': (i) => call(
    (api) => api.runHeldEvents(i.choices).then(() => api.heldEvents().then((r) => r.held, () => null)),
    { apply: (cur, held) => ({ ...cur, heldEvents: held ?? cur.heldEvents.filter((h) => !i.choices.some((c) => c.bindingId === h.bindingId)) }) },
  ),
  // 任せる（離席）。返った状態をそのまま入れる（同じ値は Store を動かさない）。away.changed も同じ値を運ぶ。
  'away.load': () => call((api) => api.away(), { apply: awayApply, failed: (cur) => cur }),
  'away.toggle': (_i, store) => call((api) => api.setAway(!(store.away?.on === true)), { apply: awayApply }),
  'away.back': () => call((api) => api.awayBack(), { apply: awayApply, failed: (cur) => cur }),
  // 仮に進んだ質問。読み直しの失敗は黙って前の一覧を残す。送れたら、その行をこの PC の Store から外す（held.changed が全件で正す）。
  'heldAsk.load': () => call((api) => api.heldAsks(), { apply: (cur, held) => (sameValue(cur.heldAsks, held) ? cur : { ...cur, heldAsks: held }), failed: (cur) => cur }),
  'heldAsk.resolve': (i) => call((api) => api.resolveHeldAsk(i.id, i.body), { apply: (cur) => ({ ...cur, heldAsks: cur.heldAsks.filter((h) => h.id !== i.id) }) }),
  'events.approve': (i) => eventOp((api) => api.approveEventBinding(i.id)),
  'events.remove': (i) => eventOp((api) => api.deleteEventBinding(i.id)),
  'events.claim': (i) => eventOp((api) => api.answerPrClaim(i.op, { sessionId: i.sessionId, repo: i.repo, pr: i.pr })),
  // 自動で続行の束を閉じる。サーバが limitResume.update を配るが、待たずに外す。
  'limitResume.dismiss': (i) => call((api) => api.dismissLimitResume(i.id), { apply: (cur) => ({ ...cur, limitResumes: cur.limitResumes.filter((b) => b.id !== i.id) }) }),
  'deleteApproval.answer': (i) => call((api) => api.answerDeleteApproval(i.id, i.answer)),
  'launchApproval.answer': (i) => call((api) => api.answerLaunchApproval(i.id, i.answer)),
  // 保留の中断して渡す。渡した結果は peerChat.queue と peerChat.delivered で到着するので、返り値は Store に入れない。
  'peerQueue.rush': (i) => call((api) => api.rushPeerQueue(i.sessionId)),
  // 同じファイルの編集の「このファイルでは表示しない」。コピーは監視が書き直し、session.upsert で消える。
  'overlap.dismiss': (i) => call((api) => api.dismissOverlap(i.sessionId, i.with, i.paths)),
  // 起動前の準備をやめる。やめる直前に準備が済んでいた（走っていない）ときの 404 は、利用者に見せることではないので黙る。
  'launchPrep.cancel': (i) => ({ run: (api) => api.cancelPrep(i.key).catch(() => undefined).then(() => ({})) }),
  // 進みと結果は summary.pending と summary.updated で到着するので、ここでは待たない。
  'summary.regenerate': (i) => call((api) => api.regenerateSummary(i.sessionId)),

  // TODO の操作は取り消し（⌘Z）のために State を変えるので、表に置かず Mediator（mediator/todos.ts）に置く。
  // 指示とメモリ。ファイルは外で書き換わるので、表示するたびに読み直す。
  'instructions.load': (i) => call((api) => api.instructions(i.projectId), { apply: (store, d) => ({ ...store, instructions: { ...store.instructions, [d.projectId]: d } }) }),
  'instructions.openEditor': (i) => editorOpen(i, (api) => api.openInstruction(i.projectId, i.kind, i.once)),
  // セットアップのすゝめの中身を見る。コピーした md を、ほかの「<名前> で開く」と同じ道で開く（見つからなければ同じ面を出す）。
  'setupGuide.openEditor': (i) => editorOpen(i, (api) => api.openSetupGuide(i.once)),
  'artifact.open': (i) => call((api) => api.openArtifact(i.id)),

  // git の表示（0.5.0）。見えている行の git（git.watch）は取り直しの周期を持つので表に置かず、Runtime が受ける。
  // 差分の一覧、差、編集、プロジェクトの git は、開いた面が出すたびに読み直す（ファイルは外で変わる）。
  'git.changes.load': (i) => call((api) => api.sessionChanges(i.sessionId), { apply: (store, d) => ({ ...store, gitChanges: { ...store.gitChanges, [i.sessionId]: d } }) }),
  // 差と編集が読めないときは、ダイアログの右に理由を出す（トーストにしない）。
  'git.diff.load': (i) => call((api) => api.sessionDiff(i.sessionId, i.file), {
    apply: (store, d) => ({ ...store, gitDiffs: { ...store.gitDiffs, [gitFileKey(i.sessionId, i.file)]: d } }),
    failed: (store, e) => ({ ...store, gitDiffs: { ...store.gitDiffs, [gitFileKey(i.sessionId, i.file)]: { error: e instanceof Error ? e.message : String(e) } } }),
  }),
  'git.edits.load': (i) => call((api) => api.sessionEdits(i.sessionId, i.file), {
    apply: (store, d) => ({ ...store, gitEdits: { ...store.gitEdits, [gitFileKey(i.sessionId, i.file)]: d } }),
    failed: (store, e) => ({ ...store, gitEdits: { ...store.gitEdits, [gitFileKey(i.sessionId, i.file)]: { error: e instanceof Error ? e.message : String(e) } } }),
  }),
  'project.git.load': (i) => call((api) => api.projectGit(i.projectId), { apply: (store, d) => ({ ...store, projectGit: { ...store.projectGit, [i.projectId]: d } }) }),
  'project.headless.load': (i) => call((api) => api.headless(i.projectId, i.offset === undefined ? undefined : HEADLESS_PAGE, i.offset), { apply: (store, d) => applyHeadlessPage(store, i.projectId, i.offset, d) }),
  'artifact.openEditor': (i) => editorOpen(i, (api) => api.openArtifactEditor(i.id, i.once)),
  'artifact.add': (i) => {
    const url = i.url.trim();
    if (!url) return null;
    return call((api) => api.addArtifact(i.projectId, url), {
      // 前の断りは、次の追加を始めたときに消す。
      before: (store) => ({ ...store, artifactAddError: null }),
      apply: (store, a) => ({ ...store, artifacts: { ...store.artifacts, [a.id]: a }, artifactAddError: null }),
      // 断られた理由は欄のそばに出す。トーストにはしない。
      failed: (store, e) => ({ ...store, artifactAddError: { projectId: i.projectId, url, message: e instanceof Error ? e.message : String(e) } }),
    });
  },

  // エディタの欄。候補の一覧はファイルの有無と PATH から読むだけなので、開くたびに取り直す。
  'editors.load': () => call((api) => api.editors(), { apply: (store, editors) => ({ ...store, editors, editorTest: null }) }),
  // テストは、答えが到着するまで「起動しています」を出す。答えは開けなかった理由も含めて欄の下に出す（トーストにしない）。
  'editor.test': () => call((api) => api.testEditor(), { before: (store) => ({ ...store, editorTest: 'running' }), apply: (store, editorTest) => ({ ...store, editorTest }), failed: (store) => ({ ...store, editorTest: null }) }),
  // 統括の声。一覧は補助が無いと 409 で返るので、読めなかったときは一覧を空に戻し、画面は声の欄を出さない（トーストにしない）。
  'voice.catalog.load': () => call((api) => api.voiceVoices(), { apply: (store, voiceCatalog) => ({ ...store, voiceCatalog }), failed: (store) => ({ ...store, voiceCatalog: null }) }),
  'voice.preview': (i) => call((api) => api.voicePreview(i.voice, i.speed)),
  'voice.engine': (i) => call((api) => api.voiceEngine(i.source)),
  // 前回の結果を先に消して、試している最中だと分かるようにする。
  'summarizer.test': () => call((api) => api.testSummarizer(), { before: (store) => ({ ...store, summarizerTest: null }), apply: (store, r) => ({ ...store, summarizerTest: r }) }),

  // 同期。応答の状態は Store に直に当てる（サーバの sync.status と同じ形）。同期の状態は Store だけが持つので、Mediator へは流さない。
  'sync.now': () => call((api) => api.syncNow(), { apply: withSync }),
  'sync.pause': (i) => call((api) => api.syncPause(i.paused), { apply: withSync }),

  // 設定の同期（作り直した実装）。件数と状態は config.update で到着するので、応答は中身の一覧だけを Store に入れる。
  'configSync.order.cancel': () => call((api) => api.configDeleteOrder()),
  'configSync.history.seen': () => call((api) => api.configHistorySeen()),
  'configSync.unsent.send': (i) => call((api) => api.configSendUnsent(i.id), { apply: (store, u) => applyConfigDetail(store, 'unsent', u) }),

  // Claude Code のアカウント。一覧を返すものは、応答をそのまま Store に入れる（サーバの accounts.update と同じ形）。
  'accounts.load': () => call((api) => api.accounts(), { apply: withAccounts }),
  // アカウントを足す前の確かめ。打つたびに読み、答えは問いのコピーごと Store に置く（画面は今の欄と合う答えだけを使う）。読めない場所（相対パスなど）はトーストにせず答えを消し、理由は登録を押したときにダイアログで言う。
  // 選んだ 1 つのフォルダの事前の問い合わせ（0.6.1）。後から頼んだ問いがあれば、古い問いの答えは捨てる。
  // 読めなくてもトーストにしない。ダイアログは今までどおり、選んだフォルダを登録して始める。
  'folder.inspect': (i) => {
    const name = i.name ?? null;
    return call((api) => api.inspectFolder(i.path, i.name), {
      before: (store) => ({ ...store, folderInspect: { path: i.path, name, status: 'loading' } }),
      apply: (store, data) => (sameInspect(store.folderInspect, i.path, name) ? { ...store, folderInspect: { path: i.path, name, status: 'ready', data } } : store),
      failed: (store) => (sameInspect(store.folderInspect, i.path, name) ? { ...store, folderInspect: { path: i.path, name, status: 'failed' } } : store),
    });
  },
  // 新しいセッションで opencode を選んだときのモードとモデル。後から頼んだ場所があれば、古い場所の答えは捨てる。
  // 同じ場所を読み直す間と失敗したときは、前の答えを残す。読めなくてもトーストにせず、ダイアログがチップの下で言う。
  'opencode.options': (i) => call((api) => (i.refresh ? api.opencodeOptions(i.dir, true) : api.opencodeOptions(i.dir)), {
    before: (store) => ({ ...store, opencodeOptions: { dir: i.dir, status: 'loading', data: store.opencodeOptions?.dir === i.dir ? store.opencodeOptions.data : null } }),
    apply: (store, data) => (store.opencodeOptions?.dir === i.dir ? { ...store, opencodeOptions: { dir: i.dir, status: 'ready', data } } : store),
    failed: (store) => (store.opencodeOptions?.dir === i.dir ? { ...store, opencodeOptions: { ...store.opencodeOptions, status: 'failed' } } : store),
  }),
  // 新しいセッションで Codex を選んだときのモデルと推論の段階。読み直しの間と失敗したときは、前の答えを残す。読めなくてもトーストにせず、ダイアログがチップの下で言う。
  'codex.options': (i) => call((api) => api.codexOptions(i.refresh), {
    before: (store) => ({ ...store, codexOptions: { status: 'loading', data: store.codexOptions?.data ?? null } }),
    apply: (store, data) => ({ ...store, codexOptions: { status: 'ready', data } }),
    failed: (store) => ({ ...store, codexOptions: { status: 'failed', data: store.codexOptions?.data ?? null } }),
  }),
  // 設定の「連携 › opencode › プロバイダー」。読み直しの間と失敗したときは、前の一覧を残す。
  'opencode.providers.load': () => call((api) => api.opencodeProviders(), {
    before: (store) => withProviders(store, (p) => ({ status: p.data ? 'ready' : 'loading', error: null })),
    // ログインが終わったあとの読み直しなら、ログインの欄を閉じ、その行を接続した行として目立たせる。
    apply: (store, data) => withProviders(store, (p) => (p.login?.status === 'complete' ? { status: 'ready', data, login: null, added: p.login.id } : { status: 'ready', data })),
    failed: (store, e) => withProviders(store, (p) => ({ status: p.data ? 'ready' : 'failed', error: { id: '', op: 'load', message: errText(e) } })),
  }),
  // API キーはこの呼び出しに渡すだけで、Store に置かない。
  'opencode.providers.key': (i) => providerCall(i.id, 'key', (api) => api.opencodeProviderKey(i.id, i.key)),
  'opencode.providers.disconnect': (i) => providerCall(i.id, 'disconnect', (api) => api.opencodeProviderDisconnect(i.id)),
  'opencode.providers.model': (i) => providerCall(i.id, 'model', (api) => api.opencodeProviderModel(i.id, i.model)),
  'opencode.providers.custom': (i) => providerCall(CUSTOM_PROVIDER_ROW, 'custom', (api) => api.opencodeCustomProvider({ name: i.name, url: i.url, ...(i.apiKey ? { apiKey: i.apiKey } : {}) })),
  'opencode.providers.login': (i) => call((api) => api.opencodeLogin(i.id, i.method), {
    before: (store) => withProviders(store, () => ({ busy: { id: i.id, op: 'login' }, error: null, login: null })),
    apply: (store, attempt) => withProviders(store, () => ({ busy: null, login: { id: i.id, attempt, status: 'pending', message: null } })),
    failed: (store, e) => withProviders(store, () => ({ busy: null, error: { id: i.id, op: 'login', message: errText(e) } })),
  }),
  // ログインの進み。画面が数秒おきに頼む。終わったら画面が一覧を読み直す。始め直したあとに到着した古い答えは捨てる。
  'opencode.providers.login.poll': (_i, store) => {
    const login = store.opencodeProviders?.login;
    if (!login || login.status !== 'pending') return null;
    const same = (p: OpencodeProvidersState) => p.login?.attempt.attemptId === login.attempt.attemptId;
    return call((api) => api.opencodeLoginStatus(login.id, login.attempt.attemptId), {
      apply: (s, st) => withProviders(s, (p) => (same(p) && p.login ? { login: { ...p.login, status: st.status, message: st.message } } : {})),
      failed: (s, e) => withProviders(s, (p) => (same(p) && p.login ? { login: { ...p.login, status: 'failed', message: errText(e) } } : {})),
    });
  },
  'opencode.providers.login.code': (i, store) => {
    const login = store.opencodeProviders?.login;
    if (!login) return null;
    return call((api) => api.opencodeLoginComplete(login.id, login.attempt.attemptId, i.code), {
      before: (s) => withProviders(s, () => ({ busy: { id: login.id, op: 'login' }, error: null })),
      apply: (s) => withProviders(s, () => ({ busy: null })),
      failed: (s, e) => withProviders(s, () => ({ busy: null, error: { id: login.id, op: 'login', message: errText(e) } })),
    });
  },
  'opencode.providers.login.cancel': (_i, store) => {
    const login = store.opencodeProviders?.login;
    if (!login) return null;
    return call((api) => api.opencodeLoginCancel(login.id, login.attempt.attemptId), {
      before: (s) => withProviders(s, () => ({ login: null })),
      // 取り消せなくても（serve が止まって試みが消えたなど）、画面からは消えたままでよい。
      failed: (s) => s,
    });
  },
  'share.preview': (i) => call((api) => api.sharePreview(i.agent), { apply: (store, d) => ({ ...store, sharePreview: { ...store.sharePreview, [i.agent]: d } }) }),
  'account.add.preview':(i) => call((api) => (i.agent === 'codex' ? api.previewCodexAccountDir(i.name, i.dir) : api.previewAccountDir(i.name, i.dir)), { apply: (store, accountPreview) => ({ ...store, accountPreview }), failed: (store) => ({ ...store, accountPreview: null }) }),
  'account.choose': (i) => call((api) => (i.agent === 'codex' ? api.setCurrentCodexAccount(i.accountId) : api.setCurrentAccount(i.accountId)), { apply: withAccounts, failInvestigate: { op: 'accountSwitch', agent: i.agent ?? 'claude-code', accountId: i.accountId } }),
  'account.update': (i) => {
    // 名前は前後の空白を落とす。空になった名前は送らず、送るものが無ければ何も呼ばない。
    const name = i.name?.trim();
    const patch = { ...(name ? { name } : {}), ...(i.color !== undefined ? { color: i.color } : {}) };
    return Object.keys(patch).length === 0 ? null : call((api) => (i.agent === 'codex' ? api.updateCodexAccount(i.accountId, patch) : api.updateAccount(i.accountId, patch)), { apply: withAccounts });
  },
  // ログインの進みは accounts.update で到着するので、応答は使わない。
  'account.login': (i) => call((api) => (i.agent === 'codex' ? api.loginCodexAccount(i.accountId, i.method) : api.loginAccount(i.accountId))),
  'account.login.cancel': (i) => call((api) => (i.agent === 'codex' ? api.cancelCodexAccountLogin(i.accountId) : api.cancelAccountLogin(i.accountId)), { apply: withAccounts }),
  'account.login.code': (i) => call((api) => api.submitAccountLoginCode(i.accountId, i.code, i.url), { apply: withAccounts }),
  'account.peerLogin': (i) => {
    const { deviceId, account, op } = i;
    const put = (store: Store, outcome: PeerLoginOutcomeDto): Store => ({ ...store, peerLogin: { deviceId, account, op, n: (store.peerLogin?.n ?? 0) + 1, outcome } });
    return call((api) => api.peerAccountLogin({ deviceId, account, op, ...(i.code !== undefined ? { code: i.code } : {}), ...(i.url !== undefined ? { url: i.url } : {}) }), {
      apply: put,
      // 通信の失敗も行の下に出す（押した行の回る印を止めるため、トーストにはしない）。
      failed: (store, e) => put(store, { ok: false, reason: 'error', message: errText(e) }),
    });
  },
  'account.refresh': (i) => call((api) => (i.agent === 'codex' ? api.refreshCodexAccount(i.accountId) : api.refreshAccount(i.accountId)), { apply: withAccounts }),
} satisfies Rows;

/** 表にある UiAction。Mediator の入力の型からは、これを外す（mediator/types.ts の MediatedAction）。 */
export type TableAction = Extract<UiAction, { type: keyof typeof actionTable }>;

export function isTableAction(action: UiAction): action is TableAction {
  return Object.hasOwn(actionTable, action.type);
}

/** 表を引く。行と UiAction の型は鍵で対になっているので、ここで 1 度だけ型を合わせる。 */
export function actionCall(action: TableAction, store: Store): ApiCall | null {
  const row = actionTable[action.type] as (action: TableAction, store: Store) => ApiCall | null;
  return row(action, store);
}
