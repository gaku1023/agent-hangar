import type { AppDeps } from '../http/deps.ts';
import { serve } from '@hono/node-server';
import type http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { isAgentKind, orchestratorOf, translateEnglishOf, voiceOf, PEER_CHAT_MIN_HANGAR_VERSION, type SettingsDto } from '@agent-hangar/shared';
import { OrchestratorKeeper } from '../orchestrator/keeper.ts';
import { orchestratorResumable } from '../orchestrator/resumable.ts';
import { sendToOrchestrator } from '../http/routes/orchestrator.ts';
import { VoiceHelper, resolveVoiceBin } from '../voice/helper.ts';
import { VoiceService } from '../voice/service.ts';
import { PlamoTranslator, realPlamoDeps, TRANSLATE_START_ESTIMATE_BYTES } from '../translate/plamo.ts';
import { ramGuard } from '../ram/guard.ts';
import { ramLink } from '../ram/link.ts';
import { RamWatch } from '../ram/watch.ts';
import { TranslateService } from '../translate/service.ts';
import { WinLlamaInstaller, winLlamaDeps } from '../translate/winLlama.ts';
import { bootRam } from './ram.ts';
import type { IdleUnloadWatch } from '../provider/opencode/localModels/idleUnload.ts';
import { toSettingsDto } from '../http/routes/settings.ts';
import { attachPeerChatSocket } from '../peer/chat/wire.ts';
import { readDropImage } from '../peer/chat/viewImage.ts';
import { resolveViewTarget, localCursorOf } from '../peer/chat/viewTarget.ts';
import { PeerChatViewer } from '../peer/chat/viewer.ts';
import { applySettingsPatch } from '../config/settingsUpdate.ts';
import { setHangarPrefsApplier } from '../sync/config/targets/hangarApplier.ts';
import { findCodex, findOpencode, whichMux } from '../config/tools.ts';
import { getSession, listDevices } from '../db/queries.ts';
import { translatorOf } from '../i18n/message.ts';
import { buildHandoff, HANDOFF_USER_WORDS } from '../orchestrator/handoff.ts';
import { recentUserWords } from '../orchestrator/userWords.ts';
import type { OrchestratorInputParts } from './orchestratorInput.ts';
import { createApp } from '../http/app.ts';
import { promoteSession } from '../projects/promote.ts';
import type { MobileParts } from './mobile.ts';
import type { OpencodeParts } from './opencode.ts';
import { CodexOptionsService } from '../provider/codex/options.ts';
import { LocalCodex } from '../provider/codex/compat/version.ts';
import { LocalOpencode } from '../provider/opencode/compat/version.ts';
import { nodePtySpawn } from '../pty/nodePty.ts';
import { PtyRelay } from '../pty/relay.ts';
import { bootRemoteShell } from './remoteShell.ts';
import { sessionRunsAnywhere } from '../runs/announce.ts';
import { resumeHereFor } from '../sync/resumeHere.ts';
import { compareOpencodeForResume } from '../sync/opencodeResume.ts';
import { compareForResume } from '../sync/copy.ts';
import { stopCodexWriters } from '../sync/codexResume.ts';
import { defaultCodexHome } from '../provider/codex/transcript/discover.ts';
import { guardUpgrades } from '../ws/guard.ts';
import type { DeliveryParts } from './delivery.ts';
import type { HomeParts } from './home.ts';
import { userConfigDefinesPermissions } from '../provider/opencode/permissionPreset.ts';
import type { IndexingParts } from './indexing.ts';
import { VERSION, type StartOptions } from './options.ts';
import type { RunsParts } from './runs.ts';
import type { SummaryParts } from './summary.ts';
import type { SyncParts } from './sync.ts';
import type { TakeoverParts } from './takeover.ts';
import type { TrashParts } from './trash.ts';
import type { PeerParts } from './peer.ts';
import type { PeerCallDeps } from '../peer/caller.ts';
import { ownerOf, wakeOnOwner } from '../peer/screenWake.ts';
import type { PeerChatHost } from '../peer/chat/host.ts';
import type { AskWatch } from './askWatch.ts';

/** createApp が返すアプリの fetch。listen した後に差し込むために型だけ取る。 */
type Fetch = ReturnType<typeof createApp>['fetch'];

export type ListeningParts = {
  server: http.Server;
  host: string;
  /** 実際に待ち受けているポート。port: 0 のときは、ここで初めて決まる。 */
  port: number;
  /** 組み上がったアプリを差し込む。差し込むまでは、どの要求にも 503 を返す。 */
  serve(handler: Fetch): void;
  /** 残った keep-alive の接続を切ってから listen を閉じる。WebSocket を終了した後に呼ぶ。 */
  stop(): Promise<void>;
};

/**
 * 待ち受けを始める。
 * 実際のポート番号は listen するまで決まらない（port: 0 のとき）。
 * MCP の URL と run の起動はその番号を使うので、先に listen してから app を組み立てて差し込む。
 */
export async function bootListen(opts: Pick<StartOptions, 'port' | 'host'>, home: Pick<HomeParts, 'settings'>): Promise<ListeningParts> {
  const host = opts.host ?? '127.0.0.1';
  let handler: Fetch | null = null;
  const serving: Fetch = (req, env, ctx) => (handler ? handler(req, env, ctx) : new Response('starting', { status: 503 }));
  const server = await new Promise<http.Server>((resolve, reject) => {
    const s = serve({ fetch: serving, port: opts.port ?? 4177, hostname: host }, () => resolve(s as http.Server)) as http.Server;
    s.once('error', reject);
  });
  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : opts.port ?? 4177;
  // 待ち受けは起動の手続きより先に始まる。/health はこの時点から返るので、ここで一度知らせる。
  console.log(`agent-hangar listening on http://${host}:${port}${home.settings.current.tmuxPath ? '' : '（tmux が見つからないため起動は使えません）'}`);
  return {
    server, host, port,
    serve: (h) => { handler = h; },
    stop: async () => {
      // この順でないと server.close が開いたままの接続を待ち続ける。
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

export type HttpParts = {
  /** 端末の中継を閉じる。 */
  stopRelay(): void;
  /** ほかの PC の会話の監視を全部止める（長いポーリングを出し切らない）。 */
  stopPeerChat(): void;
  /** 統括の keeper。起動の手続きの最後に start() を呼び、閉じるときに stop() を呼ぶ。 */
  orchestrator: OrchestratorKeeper;
  /** 机の音声のサービス。閉じるときに stop() を呼ぶ。補助が無い環境では何も起動しない。 */
  voice: VoiceService;
  /** 翻訳のサーバの監視。閉じるときに stop() を呼び、hangar が起動した plamo-translate を止める。 */
  translator: PlamoTranslator;
  /** Windows の翻訳の導入。閉じるときにダウンロードを止める（途中のファイルは残す）。 */
  translateSetup?: WinLlamaInstaller;
  /** RAM の動作中の見回り（30 秒ごと）。動かすのと止めるのは server.ts。 */
  ramWatch: RamWatch;
};

/**
 * HTTP と MCP のアプリを組んで待ち受けに差し込み、WebSocket の経路を結ぶ。
 * ここで作る部品は端末の中継（PtyRelay）だけで、残りは前の関数が作った部品を createApp の依存へ並べる。
 * serverDir は、サーバの入口のファイルがある場所である。UI のディレクトリの既定をそこから決める。
 */
export function bootHttp(p: {
  home: HomeParts; delivery: DeliveryParts; sync: SyncParts; indexing: IndexingParts; listening: ListeningParts; runs: RunsParts; schedules: AppDeps['schedules']; summary: SummaryParts; trash: TrashParts; takeover: Pick<TakeoverParts, 'setNotePane' | 'service'>;
  opencode: Pick<OpencodeParts, 'options' | 'providers' | 'exporter' | 'transfer' | 'serves'>;
  /** スマホの受信箱の素。opencode の入り切りで再構成させる。 */
  mobile: Pick<MobileParts, 'settingsChanged'>;
  /** Codex の検出と選択肢。スマホの問い合わせと同じ一覧を使う（server.ts で 1 つ作る）。 */
  codex: { local: LocalCodex; options: CodexOptionsService };
  /** 外のできごとで動く結び付けの流れと、閉じている間に溜まったできごとを流す部品（#563）。 */
  events: AppDeps['events'];
  opts: Pick<StartOptions, 'uiDist'>; serverDir: string;
  /** 使っていない LM Studio のモデルの監視（server.ts で作る）。RAM の外す順に、最後に使った時刻を読む。 */
  idleUnload?: Pick<IdleUnloadWatch, 'lastUsedAt'>;
  /** 別の PC への起動の承認待ち（boot/peer.ts）。渡せば、承認の口と、MCP からの承認待ちの預け口を持つ。 */
  peer?: Pick<PeerParts, 'syncNow' | 'callerText' | 'peerApproval'>;
  /** ほかの PC の会話の頼みを受ける部品（boot/peerChat.ts）。渡せば、bootstrap が保留を運ぶ。 */
  peerChat?: { host: Pick<PeerChatHost, 'queued' | 'local' | 'rush'>; asks: Pick<AskWatch, 'snapshot' | 'check'> };
  /** 統括の入力欄への口（boot/orchestratorInput.ts）。渡せば、統括を新しい会話へ切り替えられる（申し送りと引き継ぎを渡す口）。 */
  orchestratorInput?: Pick<OrchestratorInputParts, 'inputEmpty' | 'sendEvent' | 'handoffFacts'>;
}): HttpParts {
  const { home, delivery, sync, indexing, listening, runs, summary, trash, takeover } = p;
  const { db, settings, device } = home;
  const { server, port } = listening;
  // 終了した run の Claude のタブには繋がせない。attachTarget がその判断を持つ。
  // attach が終わったら、画面が閉じたかもしれないので run の監視を急がせる（待機中の監視は間が空く）。
  // ほかの PC の会話の画面から開く SSH のシェルタブ。relay は tmux のタブより先にこちらへ分ける（ローカルに tmux が無くても開ける）。
  const remoteShell = bootRemoteShell({ db, selfId: device.id, spawn: nodePtySpawn, broadcast: (ev) => { delivery.hub.broadcast(ev); } });
  const relay = new PtyRelay({ token: home.token, port, tmux: runs.mux(), remote: (id) => remoteShell.connector(id), resolveTab: (id) => runs.runs.attachTarget(id)?.tmuxName ?? null, spawn: nodePtySpawn, controlTab: (id) => runs.runs.attachTarget(id)?.kind === 'shell', onExit: () => runs.runs.stir() });
  // 引き継がれて止める claude の端末へ、止める理由の 1 行を差し込めるようにする。
  takeover.setNotePane((tmuxName, text) => { relay.note(tmuxName, text); });
  // 配布版（Tauri のバンドル）では UI のディレクトリを環境変数 HANGAR_UI_DIST で受ける。
  // 入口（main.ts）が読んで消してから opts.uiDist で渡す。無ければリポジトリ内の packages/ui/dist を使う。
  const uiDist = p.opts.uiDist ?? path.resolve(p.serverDir, '../../ui/dist');
  // opencode の検出（ベータ）。版は聞かれたときに 1 度だけ読み、同じファイルなら覚えた版を返す。
  const opencode = new LocalOpencode({ bin: () => findOpencode() });
  // Codex の検出と選択肢（ベータ）。版は 1 度だけ読んで覚え、ログインの有無は聞かれるたびに読む。codex debug models は空の環境で打つ。
  const { local: codex, options: codexOptions } = p.codex;
  // 設定の書き替えは 1 か所で受ける。設定の同期で受信した hangar の好み（hangar:）も、同じ口でサーバの中の設定に入れる
  // （ファイルだけ書くと、走っているサーバの入れ物が古いまま、次の書き替えで上書きされる）。
  const updateSettings = (patch: Partial<SettingsDto>) => applySettingsPatch({
    home: home.home, box: settings,
    applyTmux: (s) => { relay.setTmux(runs.applyTmux(s)); },
    onTmuxPath: runs.writeShellScript,
    onClaudePath: () => {
      runs.runs.setClaudeBin(runs.claudeBin());
      summary.rebuildClaude();
      void runs.localClaude.refreshSubcommands();
      void runs.localClaude.refreshVersion();
    },
    onSummaryCap: summary.rebuildClaude,
    publishConfigSync: sync.publishConfigSync,
    onOpencodeEnabled: () => { p.mobile.settingsChanged(); indexing.onSettingsChanged(); runs.agentUsage.refresh(); },
    // 統括の入り切りとモデルの変更を、keeper が受けて起動する・止まる。
    // 系譜が変わったら、devices の自分の行の様子に載せ直す（ほかの PC がサイドバーから外すため）。
    onOrchestrator: () => { orchestrator.apply(); runs.refreshStatus(); },
    onPeerLaunchAccept: () => { runs.refreshStatus(); },
    onVoice: () => { voice.onSettingsChanged(); },
  }, patch);
  // 実行中の一覧にある、その会話（hangar の id）のいまの status。動いていなければ null。
  const providerIdOf = db.prepare('select provider, provider_session_id psid from sessions where id = ? and deleted_at is null');
  const liveStatusOf = (id: string | null) => {
    const r = id ? (providerIdOf.get(id) as { provider: string; psid: string | null } | undefined) : undefined;
    if (!r?.psid) return null;
    return delivery.live.current().find((l) => (l.agent ?? 'claude-code') === r.provider && l.sessionId === r.psid)?.status ?? null;
  };
  const tr = translatorOf(home.language);
  const switchDeps = (f: NonNullable<typeof p.orchestratorInput>) => ({
    quiet: async (id: string) => liveStatusOf(id) === 'idle' && (await f.inputEmpty(id)),
    send: (id: string, text: string) => f.sendEvent(id, text),
    memoRequest: () => tr('mcp.orchestrator.handoffRequest'),
    handoff: (h: { previousId: string; memo: string | null }) => buildHandoff(tr, {
      previousId: h.previousId, ...f.handoffFacts(), memo: h.memo,
      policy: settings.current.permissionPolicy?.text ?? null,
      userWords: recentUserWords(db, h.previousId, HANDOFF_USER_WORDS),
    }),
  });
  // 統括の keeper（orchestrator/keeper.ts）。会話の id と、利用者が止めたときの入り切りは、ここから設定へ書き、全部の画面へ配る。
  const orchestrator: OrchestratorKeeper = new OrchestratorKeeper({
    settings: () => orchestratorOf(settings.current.orchestrator),
    save: (patch) => {
      updateSettings({ orchestrator: { ...orchestratorOf(settings.current.orchestrator), ...patch } });
      delivery.hub.broadcast({ type: 'settings.changed', settings: toSettingsDto(settings.current), keys: ['orchestrator'] });
    },
    runs: { on: (l) => runs.runs.on(l), aliveRun: (id) => runs.runs.aliveRun(id), kill: (runId) => runs.runs.kill(runId), resumeWith: (id, o) => runs.runs.resumeWith(id, o), startOrchestrator: (o) => runs.runs.startOrchestrator(o ?? {}), roleHash: (runId) => runs.runs.roleHashOf(runId) },
    // 役の文の版。動いている統括の版と違えば、手すきのときに同じ会話を再開し直す（アプリの入れ替え、口調の変更）。
    role: () => runs.runs.orchestratorRoleHash(),
    providerOf: (id) => { const r = providerIdOf.get(id) as { provider: string } | undefined; return r && isAgentKind(r.provider) ? r.provider : null; },
    liveStatus: (id) => liveStatusOf(id),
    onLiveChange: (cb) => delivery.live.onChange(cb),
    // 切り替え（docs/design.md「統括」の切り替えの手順）と、起こしてから渡す文と、眠らせる時機。手すきは、idle で入力欄が空のとき。
    ...(p.orchestratorInput ? switchDeps(p.orchestratorInput) : {}),
    startedAt: (id) => (db.prepare('select started_at s from sessions where id = ?').get(id) as { s: number | null } | undefined)?.s ?? null,
    contextTokens: (id) => getSession(db, delivery.live.current(), id, { deviceId: device.id, now: Date.now })?.stats.contextTokens ?? null,
    // 再開できる会話か（orchestrator/resumable.ts）。Claude Code は本文のコピーがあるとき、Codex と opencode はエージェント側の会話の id があるとき。
    resumable: (id) => orchestratorResumable(db, id),
  });
  // 監視の状態（止まった、切り替え中）が変わったら、全部の画面へ配る。パネルのメニューと上端の棒が読む。
  orchestrator.onState((state) => { delivery.hub.broadcast({ type: 'orchestrator.state', state }); });
  // AI の英語の返答と思考の翻訳（translate/）。plamo-translate のサーバは訳すときに起動し、使わなければ止める。
  // Windows では plamo-translate が動かないので、ダウンロードした llama.cpp とモデルを直接使う（translate/winLlama.ts）。
  const translateLog = (m: string) => { console.log(`[translate] ${m}`); };
  const winTranslateDir = process.platform === 'win32' ? path.join(home.home, 'translate') : null;
  const translateSetup = winTranslateDir === null ? undefined : new WinLlamaInstaller({
    dir: winTranslateDir, supported: process.arch === 'x64', log: translateLog,
    publish: (setup) => { delivery.hub.broadcast({ type: 'translate.setup', setup }); },
    // 利用者は「同意してダウンロード」で翻訳を頼んでいるので、済んだら入にする。
    onReady: () => {
      updateSettings({ translateEnglish: true });
      delivery.hub.broadcast({ type: 'settings.changed', settings: toSettingsDto(settings.current), keys: ['translateEnglish'] });
    },
  });
  const plamo = new PlamoTranslator(winTranslateDir === null ? realPlamoDeps(translateLog) : winLlamaDeps(winTranslateDir, translateLog), () => translateEnglishOf(home.settings.current), ramGuard(() => ramLink.port, TRANSLATE_START_ESTIMATE_BYTES));
  plamo.startWatch();
  const translate = new TranslateService(plamo, () => translateEnglishOf(home.settings.current));
  // 机の音声（voice/service.ts）。補助は常に聞くのときと、押す・切り替え・読み上げ・準備が来たときだけ起動する。
  const voiceBin = resolveVoiceBin(process.env, process.platform, fs.existsSync);
  const titles = db.prepare('select coalesce(n.name, s.custom_title, s.ai_title, s.first_prompt) t from sessions s left join session_notes n on n.session_id = s.id where s.deleted_at is null order by s.last_activity_at desc limit 100');
  const projectNames = db.prepare('select name from projects where deleted_at is null');
  const voice = new VoiceService({
    helper: new VoiceHelper({ bin: voiceBin }),
    hasHelper: voiceBin !== null,
    settings: () => ({ voice: voiceOf(settings.current.voice), orchestratorSessionId: orchestratorOf(settings.current.orchestrator).sessionId }),
    send: (text, origin) => sendToOrchestrator({ db, settings: () => settings.current, runs: runs.runs, language: home.language, orchestratorKeeper: orchestrator }, text, origin),
    broadcast: (ev) => { delivery.hub.broadcast(ev); },
    hintSource: () => ({
      sessionTitles: (titles.all() as { t: string | null }[]).map((r) => r.t ?? '').filter((x) => x !== ''),
      projectNames: (projectNames.all() as { name: string }[]).map((r) => r.name),
    }),
    orchestratorStatus: () => liveStatusOf(orchestratorOf(settings.current.orchestrator).sessionId),
  });
  voice.start();
  // 強い声のターンの終わり（統括が入力待ちに戻った）を、実行中の一覧の変化で見る。
  delivery.live.onChange(() => { voice.onLiveChange(); });
  setHangarPrefsApplier((_home, patch) => { updateSettings(patch as Partial<SettingsDto>); });
  // ほかの PC の会話の監視。
  // 画面の WebSocket の peerChat.watch と peerChat.unwatch、切断で見ている人を数え、いなくなれば止める。
  const dropsDir = path.join(home.home, 'drops');
  const peerChat = new PeerChatViewer({
    selfId: device.id,
    resolve: (sessionId) => resolveViewTarget(db, device.id, sessionId, Date.now()),
    link: () => sync.peerChatLink(),
    workerOk: () => sync.canCarryPeerChat(),
    version: PEER_CHAT_MIN_HANGAR_VERSION,
    localCursor: (sessionId) => localCursorOf(db, sessionId),
    readImage: (ref) => readDropImage(dropsDir, ref),
    publish: (ev) => { delivery.hub.broadcast(ev); },
  });
  attachPeerChatSocket(delivery.sockets, peerChat);
  // 仮に進めた質問の「変える」を会話へ送る口。この PC の会話はホストの local.send、別の PC の会話は peer chat の send（相手のキューが空くまで預かる）。
  delivery.held.setPorts({
    sendLocal: async (sessionId, text) => {
      if (!p.peerChat) return { ok: false, reason: 'no-host' };
      const r = await p.peerChat.host.local.send(sessionId, text);
      return r.ok ? { ok: true } : { ok: false, reason: r.reason };
    },
    sendRemote: async (sessionId, text) => {
      try {
        const r = await peerChat.op(sessionId, { t: 'send', text });
        return r.ok ? { ok: true } : { ok: false, reason: r.reason };
      } catch (e) {
        return { ok: false, reason: e instanceof Error ? e.constructor.name : 'error' };
      }
    },
  });
  const peerCallOf = (): PeerCallDeps => ({ link: () => (sync.canCarryPeer() ? sync.peerLink() : null), workerOk: () => sync.canCarryPeer(), workerCompat: () => sync.workerCompat(), creator: () => sync.creator(), version: VERSION,
    images: { readImage: (ref) => readDropImage(dropsDir, ref), putBlob: () => { const l = sync.canCarryPeerChat() ? sync.peerChatLink() : null; return l ? l.api.putBlob.bind(l.api) : null; } } });
  const ram = bootRam({ home: home.home, settings: () => settings.current, translator: plamo, voice, isSessionRunning: (id) => p.opencode.serves.get(id) !== null, idleUnload: p.idleUnload });
  // 起動前の準備と翻訳の関門が RAM の上限を見る口。動作中の見回りは server.ts が動かす。
  ramLink.port = ram;
  const ramWatch = new RamWatch({ service: ram, log: (m) => { console.log(m); } });
  const app = createApp({
    voice,
    translate,
    ...(translateSetup ? { translateSetup } : {}),
    ram,
    orchestratorKeeper: orchestrator,
    peerChat,
    remoteShell,
    // 同期は起動のあとに始まることがある（boot/sync.ts）。同期の部品は呼ぶたびに引く。
    cloudUsage: { current: () => sync.cloudUsage.current(), refresh: () => sync.cloudUsage.refresh() },
    accounts: runs.accounts,
    events: p.events,
    db, deviceId: device.id, deviceName: device.name, token: home.token, home: home.home, port, version: VERSION,
    // 最初の索引づけと紐づけが済むまで偽。.app はこれを見て起動画面に残る。
    ready: () => home.life.started,
    settings: () => settings.current,
    // 経路と MCP のツールも、起動の管理や要約と同じ言語の関数で文を出す。
    language: home.language,
    updateSettings,
    live: () => delivery.live.current(), indexer: indexing.indexer, git: indexing.git, hub: delivery.hub, runs: runs.runs, schedules: p.schedules, external: runs.external, usage: runs.usage, digester: delivery.digester, permissionAsks: delivery.permissionAsks, hookDecisions: delivery.hookDecisions, away: delivery.away, held: delivery.held, asksOf: (provider) => delivery.agents.of(provider).asks, osNotices: delivery.osNotices,
    // 保留（UnreadHold）は boot/runs.ts が必ず起動するので、未読の数も保留する。
    holdUnread: true,
    summary: summary.api,
    trash: trash.trash,
    trustWorkspace: runs.trustWorkspace,
    promote: (o) => promoteSession({
      db, deviceId: device.id, home: home.home, workspaceRoot: settings.current.workspaceRoot,
      runAlive: (id) => sessionRunsAnywhere({ db, deviceId: device.id, live: () => delivery.live.current() }, id),
    }, o),
    sync: {
      status: () => sync.engine.status(),
      syncNow: sync.syncNow,
      setPaused: (paused) => sync.engine.setPaused(paused),
      onFocus: () => sync.engine.onFocus(),
      pullBeforeLaunch: (timeoutMs) => sync.engine.pullBeforeLaunch(timeoutMs),
    },
    // ダウンロードするのを諦めた項目。onError は 1 度しか鳴らないので、状態にも載せて後から見られるようにする。
    syncSkipped: () => sync.feed.skipped(),
    syncSweep: () => sync.feed.sweep(),
    syncOncePass: () => sync.feed.oncePass(),
    syncDiskShort: () => sync.feed.diskShort(),
    takeover: takeover.service,
    // ローカルを置き換えるかの確認。opencode の会話は、上げるために書き出した最後のファイルとメッセージの ID で比べる（sync/opencodeResume.ts）。
    resumeHereReplace: (sessionId) => compareOpencodeForResume({ db, home: home.home, deviceId: device.id, sessionId }) ?? compareForResume({ db, home: home.home, claudeDir: home.claudeDir, sessionId }),
    // Claude は本文を ~/.claude にコピーして再開し、opencode はダウンロードした export を opencode に取り込んでから、Codex は rollout を $CODEX_HOME にコピーしてから再開する（sync/resumeHere.ts の resumeHereFor）。
    resumeHere: (sessionId, overwrite) => resumeHereFor({
      db,
      claude: { db, home: home.home, claudeDir: home.claudeDir, check: (id) => { runs.runs.resumeCwdOf(id); }, resume: (id) => runs.runs.resume(id), pruneTranscripts: () => sync.pruneBackups('transcripts') },
      opencode: () => ({
        db, home: home.home, deviceId: device.id,
        prepare: (id) => runs.runs.prepareResumeDir(id),
        exportLocal: (id) => p.opencode.exporter.export(id),
        transfer: p.opencode.transfer,
        stopServe: (id) => p.opencode.serves.stop(id),
        resume: (id) => runs.runs.resumeWith(id),
        pruneTranscripts: () => sync.pruneBackups('transcripts'),
      }),
      // Codex はダウンロードした rollout を $CODEX_HOME（索引と同じディレクトリ）にコピーし、thread を握るこの PC の app-server を止めてから再開する（sync/codexResume.ts）。
      codex: () => ({
        db, home: home.home, deviceId: device.id,
        codexHome: () => defaultCodexHome(),
        prepare: (id) => runs.runs.prepareResumeDir(id),
        stopWriters: async (id, threadId) => { await stopCodexWriters(delivery.codex, id, threadId); },
        resume: (id) => runs.runs.resumeWith(id),
      }),
    }, sessionId, overwrite),
    get configBundle() { return sync.configBundle; },
    joinApprover: sync.joinApprover,
    recoveryKey: sync.recoveryKey,
    devices: () => listDevices(db, device.id),
    cloudDevices: sync.cloudDevices,
    cloudRevoke: sync.cloudRevoke,
    mobileLink: sync.mobileLink,
    shellHook: runs.shellHook,
    retention: sync.retention,
    readiness: translateSetup ? async () => {
      const r = await runs.readiness();
      const setup = translateSetup.state();
      return { ...r, translate: { installed: setup.state === 'ready', setup } };
    } : runs.readiness,
    findMux: () => whichMux(),
    compat: runs.compat,
    // 利用者の opencode.json が許可を決めているかも、聞かれるたびに読み直して添える（設定の画面の許可のひな形の行）。
    opencodeStatus: async () => ({ ...(await opencode.status()), configPermissions: userConfigDefinesPermissions(home.home) }),
    codexOptions: (o) => codexOptions.get(o),
    // 「今すぐ試す」を、その会話が最後に動いた PC で起動する（peer/screenWake.ts）。
    ...(p.peer ? { wakeOwner: { ownerOf: (id: string) => ownerOf(home.db, home.device.id, id), wake: (id: string) => wakeOnOwner({ db: home.db, deviceId: home.device.id, peer: peerCallOf(), language: home.language, sync: () => p.peer!.syncNow() }, id) } } : {}),
    ...(p.peer ? { peerSync: () => p.peer!.syncNow(), callerText: p.peer.callerText, peerApproval: p.peer.peerApproval } : {}),
    // 画面からの起動・停止・ログインの口。添付の画像の口（images）も持つ peerCallOf と同じものを使う（別に組むと画像の口が抜ける）。
    peerCall: peerCallOf(),
    ...(p.peerChat ? { peerQueued: () => p.peerChat!.host.queued(), peerRush: (id: string) => p.peerChat!.host.rush(id) } : {}),
    limitResumes: runs.limitResume,
    // 統括がこの PC の会話の質問に答える口。ほかの PC の答えと同じ答え手と記録を通す（同じ確認に 2 度打たない）。
    ...(p.peerChat ? { askLocal: p.peerChat.host.local, peerAsks: () => p.peerChat!.asks.snapshot(), askChanged: (id: string) => { p.peerChat!.asks.check(id); } } : {}),
    codexStatus: () => codex.status(),
    opencodeOptions: (dir, o) => p.opencode.options.get(dir, o),
    opencodeProviders: p.opencode.providers,
    overlapRefresh: () => runs.overlaps.tick(),
    uiDist,
  });
  listening.serve(app.fetch);

  delivery.sockets.attach(server, { path: '/ws', token: home.token, port });
  relay.attach(server, '/ws/pty');
  // 経路を握る側は path が違えば黙って返すので、最後に未知の経路を切る番人を置く。
  guardUpgrades(server);
  return { stopRelay: () => { remoteShell.stop(); relay.close(); }, stopPeerChat: () => peerChat.stop(), orchestrator, voice, translator: plamo, translateSetup, ramWatch };
}
