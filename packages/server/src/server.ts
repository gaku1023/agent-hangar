import type { ToolDeps } from './mcp/tools.ts';
import { startPathRefFill } from './db/pathRef.ts';
import { BootTimeline } from './boot/timeline.ts';
import { startBootProfiler, watchBootStalls } from './boot/stallWatch.ts';
import { launchScheduled, waitScheduled } from './schedule/launch.ts';
import { answerLaunchApproval, recoverLaunchApprovals, sweepLaunchApprovals } from './mcp/launchApprovalTools.ts';
import { LAUNCH_APPROVAL_SWEEP_MS } from './sessions/launchApprovals.ts';
import { ReminderWake } from './sessions/reminderWake.ts';
import { wakePaused } from './sessions/wakePaused.ts';
import { ScheduleRunner } from './schedule/runner.ts';
import path from 'node:path';
import { createFtsTailBackfill } from './search/ftsTailBackfill.ts';
import { createContextBackfill } from './indexer/contextBackfill.ts';
import { fileURLToPath } from 'node:url';
import { CLOSE_DEADLINE_MS, STOP_WATCHDOG_MS } from './boot/budget.ts';
import { bootDelivery } from './boot/delivery.ts';
import { bootHome } from './boot/home.ts';
import { bootHttp, bootListen } from './boot/http.ts';
import { bootTrash } from './boot/trash.ts';
import { inboxApiOf } from './event/inboxClient.ts';
import { EventDispatcher } from './event/dispatcher.ts';
import { dropStaleWakes, watchWakeScope } from './event/wakeScope.ts';
import { EventHooks } from './event/githubHooks.ts';
import { EventBindingService } from './event/service.ts';
import { ghLoginResolver } from './event/ghLogin.ts';
import { migrateEventTrigger } from './event/migrateTrigger.ts';
import { EventPuller, type PulledEvent } from './event/puller.ts';
import { bootIndexing } from './boot/indexing.ts';
import { bootMobile } from './boot/mobile.ts';
import { bootPeer } from './boot/peer.ts';
import { bootPeerChat } from './boot/peerChat.ts';
import { bootOrchestratorFeed } from './boot/orchestratorFeed.ts';
import { bootOpencode } from './boot/opencode.ts';
import type { StartOptions } from './boot/options.ts';
import { bootRuns, panesOf } from './boot/runs.ts';
import { bootSummary } from './boot/summary.ts';
import { bootSync } from './boot/sync.ts';
import { bootTakeover } from './boot/takeover.ts';
import { findCodex } from './config/tools.ts';
import { LocalCodex } from './provider/codex/compat/version.ts';
import { CodexOptionsService } from './provider/codex/options.ts';
import { translatorOf } from './i18n/message.ts';
import { IdleUnloadWatch } from './provider/opencode/localModels/idleUnload.ts';
import { ramLink } from './ram/link.ts';
import { eventTriggerOf, idleUnloadOf } from '@agent-hangar/shared';
import { uploadOnOpencodeTurnEnd } from './sync/opencodeTurnEnd.ts';
import type { OpencodeExportSource } from './sync/uploader.ts';

export { CLOSE_DEADLINE_MS, STOP_WATCHDOG_MS } from './boot/budget.ts';
export { VERSION, type StartOptions } from './boot/options.ts';

/**
 * SIGINT と SIGTERM の受け口を立て、止める手続きを返す。
 *
 * **`startServer()` を待たずに呼ぶこと。**
 * HTTP の待ち受けと `/health` は `startServer()` の途中で先に生きる。
 * `.app` はその `/health` を準備完了の合図にしてウィンドウを移すので、
 * 解決を待ってから受け口を立てると、その間に到着した SIGTERM が既定の扱いでプロセスを即座に殺し、
 * `close()` が 1 行も走らない（`db.close()` も走らない）。
 * 起動の途中で信号が来たときは、起動が終わり次第 `close()` を走らせる。
 *
 * 番犬は後始末が終わらなくても必ず降りるための保険である。
 * `CLOSE_DEADLINE_MS` より後に置く（その理由は同じところに書いてある）。
 *
 * process への依存は引数で差し替えられる。試験は偽の受け口と偽の exit を渡す。
 */
export function installShutdown(
  startup: Promise<{ close(): Promise<void> }>,
  o: {
    on?: (signal: 'SIGINT' | 'SIGTERM', handler: () => void) => void;
    exit?: (code: number) => void;
    setTimeout?: typeof setTimeout;
    watchdogMs?: number;
    log?: (line: string) => void;
  } = {},
): (reason?: string) => void {
  const on = o.on ?? ((signal, handler) => { process.on(signal, handler); });
  const exit = o.exit ?? ((code: number) => process.exit(code));
  const setTimer = o.setTimeout ?? setTimeout;
  const watchdogMs = o.watchdogMs ?? STOP_WATCHDOG_MS;
  const log = o.log ?? ((line: string) => console.log(line));
  let stopping = false;
  // 何で止まったかを 1 行残す。.app が起動から数秒で終わる件を、ログだけで切り分けられるようにする。
  const stop = (reason = 'stop'): void => {
    if (stopping) return;
    stopping = true;
    log(`[shutdown] ${reason}`);
    // 後始末が終わらなくても必ず降りる。
    // unref してあるので、これ 1 本だけのためにイベントループは生き延びない。
    const timer = setTimer(() => exit(0), watchdogMs);
    (timer as { unref?: () => void }).unref?.();
    // 起動の途中なら、起動が終わってから閉じる。起動そのものが転んだ回は閉じるものが無い。
    void startup.then((s) => s.close(), () => undefined).catch(() => undefined).finally(() => exit(0));
  };
  on('SIGINT', () => stop('SIGINT'));
  on('SIGTERM', () => stop('SIGTERM'));
  // 起動が転んだときに、誰も受け取らない拒否を残さない。呼び手は自分の分を別に受け取る。
  void startup.catch(() => undefined);
  return stop;
}

/**
 * DB、索引、実行中セッションの監視、run の管理、HTTP と WebSocket をまとめて起動する。
 * ~/.claude は原則として読むだけで、書き込みは home 配下に限る（例外は docs/design.md の「読み取り専用」にある 4 つ）。
 *
 * ここは、boot/ の組み立て関数を順に呼び、作った部品を次へ渡すだけである。
 * 業務の処理は持たない。それぞれの持ち場（projects/、sync/、runs/ など）にある。
 * 呼ぶ順と止める順には意味がある。変えるときは docs/design.md の「起動の組み立て」を見ること。
 */
export async function startServer(opts: StartOptions = {}): Promise<{ close(): Promise<void>; port: number }> {
  const boot = new BootTimeline(performance.now());
  // 起動の CPU の標本。ready の後の見張り（watchBootStalls）が止める。
  const profiler = opts.profileBoot ? startBootProfiler() : null;
  // 同梱の hangar と UI の保存場所の既定は、この入口のファイルの場所から決める。
  const serverDir = path.dirname(fileURLToPath(import.meta.url));

  // 組み立て。待ち受けより前は、誰も外と話さず、何も監視しない。
  const home = bootHome(opts);
  // DB を開き、未適用のマイグレーションを当てた（控えもここで取る）。
  boot.mark('db');
  const delivery = bootDelivery(home, opts);
  // opencode の本文の書き出しの口は、serve の管理（下の bootOpencode）を組んだ後に入る。それまで opencode の本文は上げない。
  let opencodeExport: OpencodeExportSource | null = null;
  const sync = bootSync(home, delivery, { opencodeExport: () => opencodeExport });
  const indexing = bootIndexing(home, delivery, sync);
  // 待ち受けを始める。/health はここから返る。実際のポート番号を、この後の run と包みと MCP が使う。
  let listening: Awaited<ReturnType<typeof bootListen>>;
  try {
    listening = await bootListen(opts, home);
  } catch (e) {
    // 待ち受けに失敗したら（ポートが塞がれているなど）、ここまでに開いたものを閉じてから投げる。
    // 入口はすぐ終了するが、閉じずに残すと Windows では DB のファイルが握られたままになる。
    await delivery.stopPublishing().catch(() => {});
    delivery.compatLog.stop();
    home.stop();
    throw e;
  }
  // 起動を断る確かめ（DB の版と控え、待ち受け）が通った。読み替えた設定をここで初めて書き戻す。
  boot.mark('listen');
  home.persistSettings();
  const runs = bootRuns(home, delivery, listening, { serverDir, launcher: opts.launcher });
  // hangar の外の Codex の会話の枠（rollout の meta rate_limits）を、使用量の面へ。
  indexing.bindCodexRateLimits((value, ts, creator) => { runs.codexUsage.noteRolloutRateLimits(value, ts, creator); });
  const summary = bootSummary(home, delivery, runs, sync);
  // 別の PC から起動された会話を消すときの「終わった」は、下で組む peer の監視が書く。呼ばれるのは起動が済んでからである。
  let peerRelayEnded: (sessionId: string) => void = () => {};
  const trash = bootTrash(home, delivery, sync, indexing, (id) => peerRelayEnded(id));
  // opencode の serve の管理は下で組むので、引き継ぎの受け手には呼ばれた時点で引く口を渡す。
  let opencodeParts: ReturnType<typeof bootOpencode> | null = null;
  const takeover = bootTakeover({ home, runs, sync, delivery, opencode: () => opencodeParts });
  // opencode（ベータ）の serve の管理。前の hangar が残した serve の掃除は、設定の入り切りに関わらずここで始まる。
  // 範囲の外の版で serve を起動するたびに、画面へ知らせの種を配る（右下の通知カード、同じ版では画面が一度だけ出す）。
  // 動いている run の会話の serve は、前の hangar から引き継ぐ。Windows は serve を psmux の画面の中で起動するので、run と同じ画面の口を渡す。
  const opencode = bootOpencode(home, {
    onVersionNotice: (s) => delivery.hub.broadcast({ type: 'opencode.version', version: s.version, verdict: s.verdict }),
    panes: () => panesOf(runs.mux()),
  });
  opencodeParts = opencode;
  // opencode の driver は配る層と一緒に組んである。serve の管理をここで渡す（それまでの opencode の起動は断る）。
  delivery.bindOpencodeServes(opencode.serves);
  // opencode の本文には文脈の大きさが無いので、索引は使用量を書くときにモデルの一覧（とカタログ）から引く。
  indexing.bindContextSize((model) => opencode.options.contextOf(model));

  // opencode の本文は、ターンの終わり（serve の出来事の流れ）と run の終わり（bootSummary の flushOnRunEnded）で書き出して上げる。
  opencodeExport = opencode.exporter;
  uploadOnOpencodeTurnEnd(delivery.opencode.events, () => sync.uploader);

  // スマホの受信箱に預ける素を封じて書く。同期と run（アカウントと使用率）の後に組む。
  // スマホの opencode の問い合わせ（モードとモデル、`/` の候補）には、opencode の選択肢がローカルに持った一覧で答える。
  // Codex の検出と選択肢（ベータ）。設定の画面とスマホの問い合わせが同じ一覧を使う。
  const localCodex = new LocalCodex({ bin: () => findCodex() });
  const codex = { local: localCodex, options: new CodexOptionsService({ bin: () => findCodex(), status: localCodex.status }) };
  // 別の PC への頼みの、受ける側と呼ぶ側。常時接続の answer と result の知らせは、スマホの常時接続（bootMobile）が受けて peer.onBell へ渡す。
  // 別の PC から頼まれた「今すぐ試す」。押した PC と同じ文と起動方法（http/routes/sessions.ts の try-now）。deliver は下の scheduleTools ができてから呼ばれる。
  const peer = bootPeer({
    home, runs, sync, delivery,
    wake: (id) => {
      const tr = translatorOf(home.language);
      return wakePaused({ db: home.db, deviceId: home.device.id, deliver: (sid, text) => launchScheduled(scheduleTools, { prompt: text, target: { kind: 'session', sessionId: sid }, plannedAt: Date.now() }) }, id, (state) => (state.note ? tr('home.tryNow.prompt', { note: state.note }) : tr('home.tryNow.promptNoReason')));
    },
  });
  // ほかの PC の会話の頼み（常時接続の chat の枠）。保留と答えた記録はメモリだけに持つ。
  const peerChat = bootPeerChat({ home, runs, delivery, sync });
  // 索引に本文が足されたら、codex と opencode の会話の待っている tail を起動する。
  indexing.onAppended((id) => peerChat.onIndexed(id));
  // 外のできごと（#563）。
  // 受け箱から取った荷物を、開いて確かめ、事実にする。
  // 取った事実と断った印は dispatchEvents に渡り、結び付けに当てて動かす部品（EventDispatcher）が受ける。
  // 部品は予定の起動を使うので、下の scheduleTools の後に組む。
  // まだ組まれていない間に到着したら投げる。
  // puller はそのページを ack せず、次の取得でやり直す。
  // 今の PC の gh のユーザー名。
  // puller（同期で使う）と dispatcher（非同期で使う）が同じ引き手を分け合う。
  const ghLogin = ghLoginResolver();
  let eventMe = '';
  let eventDispatcher: EventDispatcher | null = null;
  // 起動するのは周の終わり（onPassEnd）まで待たせ、山が何ページあっても、結び付けごとに最新の事実で起動する。
  const dispatchEvents = (events: PulledEvent[]): void => {
    if (!eventDispatcher) throw new Error('event dispatcher is not ready');
    void eventDispatcher.handle(events, { more: true });
  };
  if (migrateEventTrigger(home.db, home.settings.current)) home.persistSettings();
  const eventPuller = new EventPuller({ db: home.db, enabled: () => eventTriggerOf(home.settings.current), api: () => inboxApiOf(sync.mobileLink()?.client), onPulled: (events) => { dispatchEvents(events); }, onPassEnd: () => { eventDispatcher?.flushWakes(); },
    // puller の me は同期で読む。
    // 引き手が答えを持つまでは空で、聞いた答えは次の荷物から使う。
    me: () => { void ghLogin().then((v) => { eventMe = v ?? ''; }, () => undefined); return eventMe; } });
  // 統括への出来事の送り込みと、許可待ちの通知の猶予（orchestrator/feed.ts）。猶予が明けたら、スマホの書き手を急がせる。
  let mobileForGrace: { publisher(): { nudge(): void } | null } | null = null;
  // 問いが複数ある質問は、タブが進むと確認の id が変わる。それを見て次の問いを出来事にする。
  const orchestratorFeed = bootOrchestratorFeed({ home, delivery, runs, onGraceEnd: () => { mobileForGrace?.publisher()?.nudge(); }, askId: (id) => peerChat.host.local.currentAsk(id)?.askId ?? null });
  // 使用制限のリセットの後の自動の続きは、統括そのものへは出来事の経路で送る（入力欄の確かめと送り込みの印もその経路が行う）。
  runs.limitResume.bindOrchestrator((id, text) => orchestratorFeed.sendEvent(id, text));
  const mobile = bootMobile({ home, delivery, runs, sync, opencode, codex: { options: codex.options }, chat: peerChat, trash: trash.trash, event: eventPuller, onPeer: (kind, id) => { peer.onBell(kind, id); }, noticeHold: (id) => orchestratorFeed.feed.held(id), launchAnswer: (id, answer) => answerLaunchApproval(scheduleTools, id, answer) });
  mobileForGrace = mobile;
  peerRelayEnded = (id) => peer.relay.onEnded(id);
  // 定期の実行（#549）。予定はこの PC のものだけを流す。起動方法と待ち方は MCP のツールと同じ本体を通す。
  const scheduleTools: ToolDeps = { db: home.db, deviceId: home.device.id, port: listening.port, live: () => delivery.live.current(), runs: runs.runs, language: home.language, usage: () => runs.usage.current(),
    // 予定のアカウントを id で引くための組。Claude Code と Codex は別の組を持つ。
    accounts: { store: runs.accounts.store, usage: runs.accounts.usage }, ...(runs.accounts.codex ? { codexAccounts: runs.accounts.codex.store } : {}),
    // 起動の承認待ちの期限切れを、呼び出し元の会話へ文で送る（mcp/launchApprovalTools.ts の sweepLaunchApprovals）。
    callerText: peer.callerText,
    // 別の PC を指定した起動の承認待ちの答えと期限切れ（#882）。
    peerApproval: peer.peerApproval };
  const sweepLaunchApprovalsNow = (): void => {
    try { sweepLaunchApprovals(scheduleTools); } catch (e) { console.error('[launch-approvals] could not sweep', e instanceof Error ? e.constructor.name : typeof e); }
  };
  try { recoverLaunchApprovals(scheduleTools); } catch (e) { console.error('[launch-approvals] could not recover', e instanceof Error ? e.constructor.name : typeof e); }
  sweepLaunchApprovalsNow();
  const launchApprovalSweep = setInterval(sweepLaunchApprovalsNow, LAUNCH_APPROVAL_SWEEP_MS);
  launchApprovalSweep.unref?.();
  const schedules = new ScheduleRunner({
    db: home.db, deviceId: home.device.id, now: () => Date.now(),
    launch: (s) => launchScheduled(scheduleTools, s),
    wait: (id) => waitScheduled(scheduleTools, id),
  });
  // GitHub の webhook と受け箱の登録と解除。
  // 結び付けの道（画面と MCP）がこの組を使う。
  // 受け箱を作る、消すたびに、常時接続を再構成する（受け箱だけを使う利用者にも開けるため）。
  const eventHooks = new EventHooks({ db: home.db, api: () => inboxApiOf(sync.mobileLink()?.client), baseUrl: () => sync.mobileLink()?.url ?? null, onInboxChanged: () => { mobile.settingsChanged(); } });
  const notifyEvent = (message: string): void => { delivery.hub.broadcast({ type: 'toast', level: 'info', message }); };
  eventDispatcher = new EventDispatcher({
    db: home.db, deviceId: home.device.id, now: () => Date.now(), language: () => home.language(),
    launch: (s) => launchScheduled(scheduleTools, s), wait: (id) => waitScheduled(scheduleTools, id), me: ghLogin,
    notify: notifyEvent,
    // 閉じている間に到着した分は、利用者が選ぶまで動かさない。
    // トーストは出さず、画面の右下の通知カード（HeldEventsCard）が /api/events/held から同じ文を出す。
    onHeldForUser: (n) => { delivery.hub.broadcast({ type: 'events.held', n }); },
    onWoken: (id) => { delivery.hub.broadcast({ type: 'session.woken', id, at: Date.now() }); },
    onError: (e) => { console.error('[event] dispatch failed', e instanceof Error ? e.constructor.name : typeof e); },
    releaseHooks: () => { void eventHooks.sweep(); },
  });
  eventDispatcher.start();
  // 起動する結び付けは、作った Paused のあいだだけ生きる。会話が Paused を離れたら（同期で到着した状態も含む）消す。起動のときに、前の回から残ったものも片付ける。
  try { if (dropStaleWakes(home.db) > 0) void eventHooks.sweep(); } catch (e) { console.error('[event] could not sweep stale wakes', e instanceof Error ? e.constructor.name : typeof e); }
  watchWakeScope(home.db, () => { void eventHooks.sweep(); }, (e) => { console.error('[event] could not drop wakes', e instanceof Error ? e.constructor.name : typeof e); });
  const eventBindings = new EventBindingService({ db: home.db, deviceId: home.device.id, hooks: eventHooks, enabled: () => eventTriggerOf(home.settings.current), changed: () => { mobile.settingsChanged(); }, language: () => home.language() });
  // 使っていない LM Studio のモデルを外す監視（provider/opencode/localModels/idleUnload.ts）。RAM の項目が最後に使った時刻を読むので、HTTP より先に作る。動かすのは起動の手続きの終わり。
  const idleUnload = new IdleUnloadWatch({
    home: home.home,
    minutes: () => idleUnloadOf(home.settings.current),
    isRunning: (id) => opencode.serves.get(id) !== null,
    announce: (model, minutes) => {
      const tr = translatorOf(home.language);
      const time = minutes % 60 === 0 ? tr('launchPrep.idleUnload.spanHours', { n: minutes / 60 }) : tr('launchPrep.idleUnload.spanMinutes', { n: minutes });
      delivery.hub.broadcast({ type: 'toast', level: 'info', message: tr('launchPrep.idleUnload.done', { model, time }) });
    },
  });
  ramLink.lastUsedAt = (e) => idleUnload.lastUsedAt(e);
  const reminderWake = new ReminderWake({
    db: home.db, deviceId: home.device.id, language: home.language,
    deliver: (id, text) => launchScheduled(scheduleTools, { prompt: text, target: { kind: 'session', sessionId: id }, plannedAt: Date.now() }),
    broadcast: (ev) => { delivery.hub.broadcast(ev); },
  });
  const web = bootHttp({ idleUnload, home, delivery, sync, indexing, listening, runs, summary, trash, takeover, opencode, mobile, codex, peerChat, orchestratorFeed, peer, events: { bindings: eventBindings, dispatcher: eventDispatcher }, schedules: { runNow: (id) => schedules.runNow(id), deliver: (id, text) => launchScheduled(scheduleTools, { prompt: text, target: { kind: 'session', sessionId: id }, plannedAt: Date.now() }) }, opts, serverDir });

  // 起動の手続き。実行中の一覧、索引とプロジェクト、run の順に動かし始める。
  boot.mark('wire');
  delivery.live.start();
  runs.primeLive();
  await indexing.start();
  boot.mark('index');
  // 版 65 で足した索引のパスの番号は、起動を止めないよう、起動後に背面で数千行ずつ振る。
  startPathRefFill(home.db);
  runs.start();
  // 版 66 より前の索引の行へ、末尾の区切りを背面で少しずつ足す（search/ftsTailBackfill.ts）。
  const ftsTail = createFtsTailBackfill(home.db, { onError: (e) => { console.error('[index] fts tail backfill failed', e instanceof Error ? e.constructor.name : typeof e); } });
  ftsTail.start();
  // 版 72 より前に入った会話の文脈の量を、本文の末尾から背面で一度だけ埋める（indexer/contextBackfill.ts）。
  const contextFill = createContextBackfill(home.db, { onError: (e) => { console.error('[index] context backfill failed', e instanceof Error ? e.constructor.name : typeof e); } });
  contextFill.start();
  summary.startAutoDone();
  idleUnload.start();
  web.ramWatch.start();
  // ここまでで既存のセッションの紐づけは済んでいる。以後に現れた未分類だけを知らせる。
  home.life.started = true;
  runs.startPresence({ opencodeOptions: opencode.options });
  sync.start();
  // 引き継ぎの頼みを受ける。同期が始まってから回す。起きていなかった間に到着した頼みと、tmux に残った奪われた claude も、ここで止める。
  takeover.start();
  // 受信箱の素。書いてよいか（Worker の版 7 から）は同期が決めるので、同期が始まってから回す。
  mobile.start();
  peerChat.start();
  // 別の PC からの起動の頼み。同期が始まってから回す（Worker の版が足りないあいだは何もしない）。
  peer.start();
  // 削除の印の処理（sessions/trash.ts）。索引と紐づけが済んでから回す。起きていなかった間に到着した印も、ここで処理する。
  trash.start();
  // 閉じていた間の回は、ここで最新の 1 回だけ流す。索引と紐づけが済んでから回す。
  schedules.start();
  // Paused のリマインダーの時刻が来たら、自動で再開する見回り（sessions/reminderWake.ts）。同期と実行中の一覧が立ってから回す。
  reminderWake.start();
  // 統括の会話。有効な PC では、前の回の会話を再開する（無ければ新しく起動する）。run の回復（runs.start）が済んでから回す。
  web.orchestrator.start();
  orchestratorFeed.start();

  // 起動の手続き（最初の索引づけと紐づけ）が済んだ。.app はここまで起動画面に残る。
  boot.mark('start');
  console.log(`agent-hangar ready in ${(boot.sinceStart() / 1000).toFixed(1)}s (index ${indexing.indexer.progress().total} files) [${boot.format()}]`);
  // ready の後もイベントループが止まると、/health が応えず画面が出ない。その長さと、時間を使った関数をログに残す。
  const stopStallWatch = profiler ? watchBootStalls({ home: home.home, profiler, bootMs: boot.sinceStart() }) : () => {};
  return {
    port: listening.port,
    close: async () => {
      home.life.closed = true;
      stopStallWatch();
      // 待ちの上限は 1 本の締め切りで持つ。
      // 段ごとに数えると和が番犬の上限を超え、db.close() まで到着しない（レビューの指摘 2）。
      const deadline = Date.now() + CLOSE_DEADLINE_MS;
      const left = (): number => Math.max(0, deadline - Date.now());
      // まず周期の仕事を止め、次に走っている通信を待ってから止める。
      indexing.stopTimers();
      runs.stopParkTimer();
      summary.stopAutoDone();
      ftsTail.stop();
      contextFill.stop();
      idleUnload.stop();
      web.ramWatch.stop();
      runs.stopPresence();
      sync.stopTimers();
      takeover.stop();
      mobile.stop();
      peerChat.stop();
      peer.stop();
      schedules.stop();
      reminderWake.stop();
      clearInterval(launchApprovalSweep);
      web.orchestrator.stop();
      await web.voice.stop();
      web.translator.stop();
      orchestratorFeed.stop();
      // 本文をゴミ箱へ移している最中の回は、DB を閉じる前に待ち切る。
      await trash.stop();
      // 起動した opencode の serve を止める（interrupt、SIGTERM、間をおいて SIGKILL）。
      await opencode.stop(left());
      await sync.drain(left);
      // 監視を止める。書き手が止まってから、配る層と待ち受けを終了する。
      runs.runs.stop();
      indexing.indexer.stop();
      delivery.live.stop();
      web.stopRelay();
      web.stopPeerChat();
      // WebSocket を先に閉じ、残った keep-alive の接続を切ってから listen を閉じる。
      await delivery.stopPublishing();
      await listening.stop();
      // 走っている要約は DB に書き込む。待ち切ってから DB を閉じる。
      await summary.stop(left());
      // 記録の残りを書き出す。書けなくても閉じるのは止めない。
      delivery.compatLog.stop();
      home.stop();
    },
  };
}
