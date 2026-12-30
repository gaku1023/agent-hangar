import path from 'node:path';
import { PRIMARY_ACCOUNT_ID, peerChatAcceptOf, peerLaunchAcceptOf, phoneChatAcceptOf, phoneLaunchAcceptOf, type PeerChatBellAsk, type PeerChatBellReply, type SessionDto } from '@agent-hangar/shared';
import type { AgentAskPort } from '../agent/pendingAsk.ts';
import type { LiveHub } from '../agent/liveHub.ts';
import { onRowChange } from '../db/notify.ts';
import { accountOfSession, getSession } from '../db/queries.ts';
import { listFilesIn } from '../mobile/asks.ts';
import { createCodexAskPort } from '../provider/codex/answer.ts';
import type { CodexLive } from '../provider/codex/live.ts';
import { createOpencodeAskPort } from '../provider/opencode/answer.ts';
import type { OpencodeDriver } from '../provider/opencode/driver.ts';
import { listPromptCommandsWithKind } from '../provider/claude-code/prompt/commands.ts';
import { sanitizeInput } from '../mcp/screenTools.ts';
import { noteTurnStart } from '../mcp/waitTool.ts';
import { createPeerChatHost, type PeerChatHost } from '../peer/chat/host.ts';
import type { HostPane, HostSession, PeerChatHostDeps, PeerChatHostEvent } from '../peer/chat/hostTypes.ts';
import { createTailCache, dbTranscriptReader } from '../peer/chat/tail.ts';
import { claudeTailSource, indexTailSource, routedTailSource } from '../peer/chat/tailSource.ts';
import { turnEventsReader } from '../peer/chat/turnEvents.ts';
import type { LiveDigester } from '../live/digest.ts';
import { aliveRunForSession } from '../runs/queries.ts';
import type { RunManager } from '../runs/manager.ts';
import type { Db } from '../db/open.ts';
import { resumeCwd } from '../runs/handover.ts';
import { createAskWatch, watchesAsk, type AskWatch, type SessionAskEvent } from './askWatch.ts';
import type { HomeParts } from './home.ts';
import { createAgentScreenAnswer } from '../peer/chat/agentScreen.ts';
import { panesOf, type RunsParts } from './runs.ts';
import type { SyncParts } from './sync.ts';

/**
 * 会話の素性を覚えておく長さ。
 * 長いポーリングが 1 秒ごとに調べ直すので、毎回 DB の組み立てをしない。
 */
const SESSION_MEMO_MS = 1500;

export type PeerChatParts = {
  /** 常時接続の chat の枠に答える（boot/mobile.ts の onChat へ渡す）。 */
  handle(frame: PeerChatBellAsk): Promise<PeerChatBellReply | null>;
  /**
   * 実行中の一覧と行の変化を聞き始める。
   * ターンが変わったら保留分を確かめ、会話が消えたら保留分を捨てる。
   */
  start(): void;
  stop(): void;
  /** 試験と確認のために、中の host を返す。 */
  host: PeerChatHost;
  /** この PC の会話の確認の変化を検出して session.ask を流す（boot/askWatch.ts）。bootstrap の peerAsks と、画面が答えた後の読み直しに使う。 */
  asks: AskWatch;
  /**
   * 索引に本文が書き足されたときに呼ぶ（boot/indexing.ts の onAppended）。
   * codex と opencode の会話なら、待っている tail を再開する（本文の読み口が索引なので、書き終わりが変化の知らせになる）。
   * claude-code は jsonl の stat を RECHECK_MS ごとに見る今の作りのままで、再開しない。
   */
  onIndexed(sessionId: string): void;
};

/**
 * ほかの PC の会話の頼み（PeerChatHost、peer/chat/host.ts）を、この PC の DB、画面、run、同期の口につなぐ。
 * 常時接続（boot/mobile.ts）が chat の枠を渡し、答えを返す。
 * 頼みを受けてよいか（ほかの PC は設定 peerChatAcceptFromPeers、スマホは設定 phoneChatAccept）は、頼みのたびに設定を読み直す。
 * 保留分と答えた記録はメモリだけに持つ（再起動では残さない）。
 */
export function bootPeerChat(p: {
  home: Pick<HomeParts, 'db' | 'device' | 'settings' | 'home' | 'language'>;
  runs: { runs: Pick<RunManager, 'sendInput' | 'resumeWith' | 'switchAccount' | 'park'>; mux: RunsParts['mux']; accounts?: Pick<RunsParts['accounts'], 'store' | 'auth'> };
  delivery: { live: Pick<LiveHub, 'current' | 'onChange'>; /** 現在のカードの材料（サブエージェントと意図）。無ければ別の PC の画面は右の欄を出さない。 */ digester?: Pick<LiveDigester, 'digest'>; hub: { broadcast(ev: PeerChatHostEvent | SessionAskEvent): void }; hookDecisions?: PeerChatHostDeps['hookDecisions']; /** 「戻ってきた」の印（asks/away.ts）。 */ away?: { back(): void };
    /** Codex の状態の面と opencode の driver（確認の口と API での中断に使う）。無ければ Codex と opencode の確認を出さず、API で止めない。 */
    codexLive?: Pick<CodexLive, 'askHandle' | 'turnHandle'>; opencode?: Pick<OpencodeDriver, 'pendingOf'>;
    /** 画面の道で答える口（codexDialog.ts、opencodeDialog.ts を束ねたもの）。 */
    screenAnswer?: NonNullable<PeerChatHostDeps['agentAsk']>['screenAnswer'] };
  sync: Pick<SyncParts, 'peerLink'>;
  now?: () => number;
}): PeerChatParts {
  const { db } = p.home;
  const deviceId = p.home.device.id;
  const now = p.now ?? Date.now;
  const memo = new Map<string, { at: number; s: SessionDto | null }>();
  const sessionOf = (sessionId: string): SessionDto | null => {
    const t = now();
    const hit = memo.get(sessionId);
    if (hit && t - hit.at < SESSION_MEMO_MS) return hit.s;
    const s = getSession(db, p.delivery.live.current(), sessionId, { deviceId, now });
    memo.set(sessionId, { at: t, s });
    if (memo.size > 64) memo.delete(memo.keys().next().value!);
    return s;
  };
  const artifactCount = db.prepare('select count(distinct v.artifact_id) c from artifact_versions v join artifacts a on a.id = v.artifact_id where v.session_id = ? and v.deleted_at is null and a.deleted_at is null');
  const deviceName = db.prepare('select name from devices where id = ? and deleted_at is null');
  const link = () => p.sync.peerLink();
  const providerSessionIdOf = db.prepare('select provider_session_id psid from sessions where id = ? and deleted_at is null');
  const psidOf = (sessionId: string): string | null => (providerSessionIdOf.get(sessionId) as { psid: string | null } | undefined)?.psid ?? null;
  // 画面の道（既定）。会話の生きている run の画面を読み、読み手が決めたキーを打つ。
  const screenAnswer = p.delivery.screenAnswer ?? createAgentScreenAnswer({
    pane: (sessionId) => {
      const run = aliveRunForSession(db, sessionId, deviceId, now());
      const panes = run && run.deviceId === deviceId ? panesOf(p.runs.mux()) : null;
      if (!run || !panes?.captureStyled) return null;
      const name = run.tmuxName;
      return { captureStyled: () => panes.captureStyled!(name), sendKey: (key) => panes.sendKey(name, key), sendText: (text) => panes.sendText(name, text) };
    },
  });
  const agentAsk = agentAskOf({ ...p.delivery, screenAnswer }, psidOf);

  const host = createPeerChatHost({
    deviceId,
    now,
    ring: async () => link()?.ring() ?? null,
    acceptFrom: (kind) => (kind === 'phone' ? phoneChatAcceptOf(p.home.settings.current) : peerChatAcceptOf(p.home.settings.current)),
    acceptLaunchFrom: (kind) => (kind === 'phone' ? phoneLaunchAcceptOf(p.home.settings.current) : peerLaunchAcceptOf(p.home.settings.current)),
    deviceName: (id) => (deviceName.get(id) as { name: string } | undefined)?.name ?? id.slice(0, 8),
    session: (sessionId): HostSession | null => {
      const s = sessionOf(sessionId);
      // ほかの PC で作った会話の cwd は、その PC のパスのままである。この PC の場所に読み替えて使う。
      return s ? { provider: s.provider, live: s.live, aside: s.liveAside !== null, liveAside: s.liveAside, limit: s.limit, waitingFor: s.waitingFor, permission: s.permission, activity: s.activity, cwd: resumeCwd(db, deviceId, { id: s.id, cwd: s.cwd, project_id: s.projectId }) ?? s.cwd, lock: s.lock !== null, newerElsewhere: s.newerElsewhere, remoteOnly: s.remoteOnly, takenOver: s.takenOver !== null } : null;
    },
    run: (sessionId) => {
      const run = aliveRunForSession(db, sessionId, deviceId, now());
      return run && run.deviceId === deviceId ? { tmuxName: run.tmuxName } : null;
    },
    pane: (tmuxName): HostPane | null => {
      const panes = panesOf(p.runs.mux());
      if (!panes) return null;
      return {
        capture: () => panes.capture(tmuxName),
        captureStyled: async () => (panes.captureStyled ? panes.captureStyled(tmuxName) : null),
        sendKey: (key) => panes.sendKey(tmuxName, key),
        sendText: (text) => panes.sendText(tmuxName, text),
      };
    },
    ...(p.delivery.digester ? { digest: (id: string) => p.delivery.digester!.digest(id) } : {}),
    turnEvents: turnEventsReader(db),
    artifactCount: (id) => (artifactCount.get(id) as { c: number }).c,
    liveHints: () => p.home.settings.current.liveHints !== false,
    readTranscript: dbTranscriptReader(db),
    // codex と opencode は索引（event_index と readEvents）から読む。claude-code は今のまま jsonl。
    source: routedTailSource(db, claudeTailSource(dbTranscriptReader(db)), indexTailSource(db)),
    cache: createTailCache(),
    // 貼る前に印を残す。
    // mcp/screenTools.ts の sendToSessionTool と同じで、wait_for_session が前のターンの idle を終わりと読まないためである。
    sendInput: async (sessionId, tmuxName, text) => {
      noteTurnStart(db, sessionId, { at: now() });
      await p.runs.runs.sendInput(tmuxName, sanitizeInput(text), true);
    },
    resume: (sessionId) => p.runs.runs.resumeWith(sessionId),
    ...(p.runs.accounts ? { switchAccount: switchAccountOf(p.runs.runs, p.runs.accounts) } : {}),
    stop: async (sessionId) => {
      p.runs.runs.park(sessionId);
    },
    ...(p.runs.accounts ? { accountName: accountNameOf(db, deviceId, (id) => sessionOf(id)?.provider ?? null, p.runs.accounts) } : {}),
    fetchBlob: (askId, from, n) => {
      const get = link()?.getBlob;
      return get ? get(askId, from, n) : Promise.reject(new Error('peer blobs are not available'));
    },
    dropsDir: path.join(p.home.home, 'drops'),
    files: (root, q) => listFilesIn(root, q),
    // 新しいセッションの欄（GET /api/prompt/commands）と同じ一覧。スマホの会話のページが分けて並べるよう、スキルかコマンドかの印（kind）を添える。
    commands: (root) => listPromptCommandsWithKind({ claudeDir: p.home.settings.current.claudeDir, projectPath: root, language: p.home.language() }),
    emit: (ev) => { p.delivery.hub.broadcast(ev); },
    ...(agentAsk ? { agentAsk } : {}),
    interruptApi: interruptApiOf(p.delivery, psidOf),
    ...(p.delivery.hookDecisions ? { hookDecisions: p.delivery.hookDecisions } : {}),
    ...(p.delivery.away ? { onUserBack: () => { p.delivery.away!.back(); } } : {}),
  });

  // 確認の変化。待っている会話（Claude Code の hook、Codex と opencode の要求も実行中の一覧の待ちに映る）と、覚えている会話を、一覧が変わるたびに読み直す。
  const idOfProvider = db.prepare('select id from sessions where provider = ? and provider_session_id = ? and deleted_at is null');
  const asks = createAskWatch({
    currentAsk: (sessionId) => host.local.currentAsk(sessionId),
    candidates: () => {
      const out: string[] = [];
      for (const l of p.delivery.live.current()) {
        if (!watchesAsk(l.waitingFor)) continue;
        const row = idOfProvider.get(l.agent ?? 'claude-code', l.sessionId) as { id: string } | undefined;
        if (row) out.push(row.id);
      }
      return out;
    },
    emit: (ev) => { p.delivery.hub.broadcast(ev); },
  });

  let offs: (() => void)[] = [];
  const providerOf = db.prepare('select provider from sessions where id = ?');
  return {
    host,
    asks,
    onIndexed: (sessionId) => {
      const provider = (providerOf.get(sessionId) as { provider: string } | undefined)?.provider;
      if (provider === 'codex' || provider === 'opencode') host.poke(sessionId);
    },
    handle: (frame) => host.handle(frame),
    start() {
      if (offs.length > 0) return;
      // 実行中の一覧が変わったら、ターンの状態が変わったかもしれない。
      // 保留分が渡せるか確かめ、待っている tail を再開する。
      offs.push(p.delivery.live.onChange(() => { memo.clear(); host.turnChanged(); asks.checkAll(); }));
      // 会話が消えた（ゴミ箱へ入れた）ら、その会話の保留分を捨てる。
      const gone = db.prepare('select 1 from sessions where id = ? and deleted_at is not null');
      offs.push(onRowChange((c) => {
        if (c.db !== db || (c.table !== 'sessions' && c.table !== 'runs')) return;
        memo.clear();
        if (c.table === 'sessions' && gone.get(c.rowId)) host.dropSession(c.rowId);
      }));
    },
    stop() {
      for (const off of offs.splice(0)) off();
      host.dispose();
    },
  };
}

/**
 * この PC で会話が動いているアカウントの名前（peer/chat/hostTypes.ts の accountName）。
 * 最後の run のアカウント（画面の対応と同じ accountOfSession）で、run に記録が無ければメイン。Claude でない会話は null。
 */
export function accountNameOf(db: Db, deviceId: string, provider: (sessionId: string) => string | null, accounts: Pick<RunsParts['accounts'], 'store'>): NonNullable<PeerChatHostDeps['accountName']> {
  return (sessionId) => {
    if (provider(sessionId) !== 'claude-code') return null;
    return accounts.store.get(accountOfSession(db, sessionId, deviceId) ?? PRIMARY_ACCOUNT_ID)?.name ?? null;
  };
}

/**
 * ほかの PC からの switch-account（peer/chat/hostTypes.ts の switchAccount）。
 * アカウントの ID は PC ごとに違うので、名前で引く（別の PC への起動の accountByName と同じ決め方、boot/peer.ts）。
 * 画面の切り替え（POST /api/sessions/:id/switch-account）と違い、この PC の既定のアカウントは変えない。
 */
export function switchAccountOf(runs: Pick<RunManager, 'switchAccount'>, accounts: Pick<RunsParts['accounts'], 'store' | 'auth'>): NonNullable<PeerChatHostDeps['switchAccount']> {
  return async (sessionId, name) => {
    const a = accounts.store.list().find((x) => x.name === name);
    if (!a) return 'account-unavailable';
    if (accounts.auth.get(a.id) === null) accounts.auth.ensureChecked(a);
    if (accounts.auth.get(a.id)?.loggedIn === false) return 'account-unavailable';
    try {
      await runs.switchAccount(sessionId, a.id);
      return 'ok';
    } catch (e) {
      console.error('[peer-chat] could not switch the account of a session', e instanceof Error ? e.constructor.name : typeof e);
      return 'resume-failed';
    }
  };
}

/**
 * hangar の会話の ID で引ける確認の口（peer/chat/agentAsk.ts）。
 * provider 側の口は provider の会話の ID（Codex は thread の ID、opencode は会話の ID）で引くので、会話の行から引き換える。
 * 行が無い、引き換えられないときは、確認は無い（current は null）、答えは 'unreachable'（画面の道へ）。
 */
export function agentAskOf(
  d: { codexLive?: Pick<CodexLive, 'askHandle'>; opencode?: Pick<OpencodeDriver, 'pendingOf'>; screenAnswer?: NonNullable<PeerChatHostDeps['agentAsk']>['screenAnswer'] },
  psidOf: (sessionId: string) => string | null,
): PeerChatHostDeps['agentAsk'] | undefined {
  const wrap = (port: AgentAskPort): AgentAskPort => ({
    current: (sessionId) => { const id = psidOf(sessionId); return id === null ? null : port.current(id); },
    answer: async (sessionId, ask, reply) => { const id = psidOf(sessionId); return id === null ? 'unreachable' : port.answer(id, ask, reply); },
  });
  const ports: NonNullable<PeerChatHostDeps['agentAsk']>['ports'] = {};
  if (d.codexLive) ports.codex = wrap(createCodexAskPort(d.codexLive));
  if (d.opencode) { const oc = d.opencode; ports.opencode = wrap(createOpencodeAskPort({ pending: (id) => oc.pendingOf(id) })); }
  if (!ports.codex && !ports.opencode) return undefined;
  return { ports, ...(d.screenAnswer ? { screenAnswer: d.screenAnswer } : {}) };
}

/**
 * Codex と opencode の走っているターンを API で止める（peer/chat/hostTypes.ts の interruptApi）。
 * opencode は POST /api/session/{id}/interrupt、Codex は live の今のターンの ID で turn/interrupt。
 * 止めにいったら true。会話がコピーに無い、Codex でターンの ID が分からない（購読していない）ときは false（host は画面の Escape に落ちる）。
 */
export function interruptApiOf(
  d: { codexLive?: Pick<CodexLive, 'turnHandle'>; opencode?: Pick<OpencodeDriver, 'pendingOf'> },
  psidOf: (sessionId: string) => string | null,
): NonNullable<PeerChatHostDeps['interruptApi']> {
  return async (sessionId, provider) => {
    const id = psidOf(sessionId);
    if (id === null) return false;
    if (provider === 'opencode') {
      const h = d.opencode?.pendingOf(id);
      if (!h) return false;
      await h.client.interrupt(id);
      return true;
    }
    if (provider === 'codex') {
      const h = d.codexLive?.turnHandle(id);
      if (!h || h.turnId === null || h.rpc.isClosed) return false;
      await h.rpc.request('turn/interrupt', { threadId: id, turnId: h.turnId });
      return true;
    }
    return false;
  };
}
