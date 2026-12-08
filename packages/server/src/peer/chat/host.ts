import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import {
  turnPhaseOf,
  appendPaths,
  checkPeerChatRequest,
  PEER_CHAT_AGENT_PROVIDERS,
  PEER_CHAT_COMMAND_DESCRIPTION_MAX,
  PEER_CHAT_COMMANDS_BYTES_MAX,
  PEER_CHAT_COMMANDS_MAX,
  openPeerChat,
  sealPeerChatReply,
  type PeerChatBellAsk,
  type PeerChatAsk,
  type PeerChatBellReply,
  type PeerChatCommand,
  type PeerChatDevice,
  type PeerChatQueued,
  type PeerChatReply,
  type PeerChatRequest,
  type PeerKeyring,
} from '@agent-hangar/shared';
import type { HookChoice } from '../../sessions/hookDecisions.ts';
import { pendingAskFromHook } from './hookCard.ts';
import { AgentAsks } from './agentAsk.ts';
import { createPeerAnswerer, type AnswerPane, type AnswerResult, type InterruptResult } from './answer.ts';
import { inputEmptyOf, resumeSendOp, sendOp, type ImageSource, type SendDeps } from './hostSend.ts';
import type { PeerChatHostDeps, PeerChatSender } from './hostTypes.ts';
import { ChatView, RECHECK_MS } from './hostView.ts';
import { transcriptOlder, transcriptTurns } from './tail.ts';
import { PeerQueue, type TurnState } from './queue.ts';

/**
 * この PC で動く Claude Code の会話に、ほかの PC からの頼み（常時接続の chat の問い合わせ）を受けて答える。
 *
 * 流れ。
 * 頼みの封を開く（開けなければ答えない）、期限と大きさを見る、会話を見つける、op ごとに処理して、封じた答えを返す。
 * 開けた頼みには、断りも含めて必ず 1 つ答える。
 * 同じ askId の再送には、同じ答えを返し、効果は 1 回にする。
 *
 * 頼みは、ほかの PC からは常時接続の chat の枠（handle）で、スマホからは phone-chat の枠を mobile/chatHost.ts が開いて（handleRequest）到着する。
 * どちらも同じ op の処理を通る。入り切りの設定は送り主の種類（pc か phone）ごとに読む（deps.acceptFrom）。
 *
 * 断る順番。
 * 期限切れ（expired）と本文の大きさ（too-large）→ 会話がこの PC に無い（session-unknown）→ Claude Code でない（not-claude）
 * → 送る系で、送り主の種類の設定が切れている（refused-by-setting）→ スマホからの画像（too-large。最初は文だけを受ける）。
 * 読む系（tail、files）は設定が切れていても答える（見えるが送れない）。
 *
 * op の道。
 * - tail：hostView.ts の長いポーリング。
 * - send、resume-send：hostSend.ts。
 *   キュー（queue.ts）を通す。
 * - answer：画面の確認が頼みの確認と同じと確かめて打つ（answer.ts）。
 *   答えた PC を覚え、tail の確認に「answered」を足す。
 * - interrupt：走っているターンに Escape を打つ（answer.ts）。
 * - cancel：キューの送り主だけが取り消せる。
 * - files：スマホの files と同じ本体。
 * - commands：新しいセッションの欄と同じ `/` の候補（fitCommands で上限に収める）。
 * - switch-account：同じ名前のアカウントで再開し直す（deps.switchAccount、RunManager.switchAccount と同じ道）。
 *
 * 画面への知らせ（emit）。
 * キューが変わるたびに peerChat.queue、渡したときに peerChat.delivered を出す。
 * キューは会話の ID（sessionId）で持つ。
 * run が替わっても（再開）、同じ会話のキューが続く。
 */

/**
 * 同じ頼み（頼み主と askId）の再送を覚える数の、頼み主ごとの上限。
 * 覚えは頼みの期限（expiresAt）に少しの余裕（SEEN_MARGIN_MS）を足した時刻まで残し、数では消さない。
 * 期限を過ぎた再送は、覚えが無くても expired で断られるので、時計のずれの幅までは延ばさない。
 * 実行の覚えが上限に達したら、その頼み主の新しい頼みを rate で断る（生きている覚えを追い出して、再送を通さないため）。
 * 上限は、Worker が 1 分に通す回数（120）を、期限までの 65 秒ほどの寿命で保てる数にする（120 回 × 65 秒 ÷ 60 秒 = 130）。
 * 読むだけの頼み（tail、files）は、SEEN_READ_KEEP_MS だけ覚える。監視は 2 秒おきに頼むので、忙しい会話が覚えを埋めない。
 * 断りの覚え（答えが小さい）は、別の上限を持つ。
 */
const SEEN_PER_SENDER = 160;

/**
 * commands の答えを、数（PEER_CHAT_COMMANDS_MAX）とバイト数（PEER_CHAT_COMMANDS_BYTES_MAX）の上限に収める。
 * 説明は PEER_CHAT_COMMAND_DESCRIPTION_MAX 字で切る。
 * 落とすのは使った回数の少ないものから（同じ回数なら後ろから）で、残したものは元の並び（プロジェクト、自分の、プラグイン、組み込み）のまま返す。
 */
export function fitCommands(rows: PeerChatCommand[]): PeerChatCommand[] {
  const clipped = rows.map((c) => (c.description.length > PEER_CHAT_COMMAND_DESCRIPTION_MAX ? { ...c, description: `${c.description.slice(0, PEER_CHAT_COMMAND_DESCRIPTION_MAX - 1)}…` } : c));
  const byUse = clipped.map((c, i) => ({ c, i })).sort((a, b) => b.c.uses - a.c.uses || a.i - b.i);
  const kept: { c: PeerChatCommand; i: number }[] = [];
  // 区切りの [ ] と、件ごとの , の分。
  let bytes = 2;
  for (const x of byUse) {
    if (kept.length >= PEER_CHAT_COMMANDS_MAX) break;
    const n = Buffer.byteLength(JSON.stringify(x.c)) + 1;
    if (bytes + n > PEER_CHAT_COMMANDS_BYTES_MAX) continue;
    bytes += n;
    kept.push(x);
  }
  return kept.sort((a, b) => a.i - b.i).map((x) => x.c);
}
/** 覚えを期限より先まで残す余裕。 */
const SEEN_MARGIN_MS = 5_000;
/** 読むだけの頼みの覚えの寿命。 */
const SEEN_READ_KEEP_MS = 30_000;
const SEEN_REFUSALS_PER_SENDER = 512;

export type PeerChatHost = {
  /**
   * 常時接続の chat の枠に答える。
   * 開けない頼みは null（答えない）。
   * 投げない。
   */
  handle(frame: PeerChatBellAsk): Promise<PeerChatBellReply | null>;
  /**
   * 封を開く道と封じる道を呼び手が持つ頼み（スマホの入口、mobile/chatHost.ts）に答える。
   * open が null を返すか投げたら答えない（null）。seal が投げたら too-large の断りを封じ直し、それも投げたら null。
   * 戻りは封じた答え。投げない。
   */
  handleRequest(sender: PeerChatSender, id: string, open: () => Promise<PeerChatRequest | null>, seal: (reply: PeerChatReply) => Promise<string>): Promise<string | null>;
  /**
   * 会話の状態が変わった。
   * 待っている tail を再開させる。
   * sessionId を省けば全部。
   */
  poke(sessionId?: string): void;
  /**
   * 会話のターンが変わった（登録の状態の変化）。
   * キューが渡せるか確かめ、待っている tail を再開させる。
   */
  turnChanged(): void;
  /**
   * 会話が消えた。
   * キューを捨て、送り主に session-unknown を知らせる。
   */
  dropSession(sessionId: string): void;
  /** 全部の会話の、いまのキュー（会話の id ごと）。画面を開き直したときの最初の状態に使う。 */
  queued(): Record<string, PeerChatQueued[]>;
  /**
   * この PC のバナーの「中断して渡す」。走っているターンに Escape を打ち、先頭のキューをターンを待たずに渡す。
   * キューが無ければ queue-expired、確認が出ていれば ask-mismatch で断る。
   */
  rush(sessionId: string): Promise<PeerChatReply>;
  /**
   * この PC の中から、この PC の会話の確認に答える口（統括の answer_ask、docs/design.md「統括」）。
   * ほかの PC の答えと同じ答え手と記録を通すので、同じ確認に 2 度は打たず、先に答えた方が勝つ。
   * ほかの PC からの頼みの入り切り（peerChatAcceptFromPeers）には縛られない。答えてよいかの判断は呼び手が持つ。
   */
  local: PeerChatLocal;
  dispose(): void;
};

export type PeerChatLocal = {
  /** いま出ている確認（ほかの PC に見せるのと同じ askId）。この PC の会話でなければ、または確認が無ければ null。 */
  currentAsk(sessionId: string): PeerChatAsk | null;
  /** 確認が askId と同じと確かめてから keys と text で答える。答えた PC はこの PC として記録する。 */
  answer(sessionId: string, askId: string, keys: string[], text?: string): Promise<AnswerResult>;
  /**
   * この PC の会話へ、この PC から文を送る（仮に進めた質問の「変える」、asks/held.ts）。
   * ほかの PC の send と同じキューを通るので、作業中ならターンが止まって入力欄が空になるまで預かる。
   * 動いていない会話、この PC が所有者でない会話には送らない（session-unknown）。ほかの PC からの頼みの入り切りには縛られない。
   */
  send(sessionId: string, text: string): Promise<PeerChatReply>;
};

const refuse = (reason: Extract<PeerChatReply, { ok: false }>['reason']): PeerChatReply => ({ ok: false, reason });
/**
 * 送り主の種類の設定（peerChatAcceptFromPeers か phoneChatAccept）が切れていると断る op。
 * cancel は入れない（送り主が自分のキューを取り戻すだけで、この PC の入力には触れない。
 * 設定を切ったあとも、預けた文を取り戻せるようにする）。
 */
const SENDING: ReadonlySet<PeerChatRequest['op']['t']> = new Set(['send', 'answer', 'interrupt', 'resume-send', 'rush', 'switch-account', 'stop']);
/** 中断（Escape）を打ってから、急がせを始めるまでの間。Claude が中断を受けて入力欄を空けるのを待つ。 */
const RUSH_AFTER_ESCAPE_MS = 300;

const peerChatAgent = (provider: string): boolean => (PEER_CHAT_AGENT_PROVIDERS as readonly string[]).includes(provider);

export function createPeerChatHost(deps: PeerChatHostDeps): PeerChatHost {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const paneOf = (sessionId: string) => {
    const run = deps.run(sessionId);
    return run ? deps.pane(run.tmuxName) : null;
  };
  const turnState = (sessionId: string): TurnState => {
    const s = deps.session(sessionId);
    if (!s || s.live === null || !deps.run(sessionId)) return 'stopped';
    // 裏の作業だけが動いている間は、本体は入力を受け付けているので、止まっているのと同じに扱う。
    return turnPhaseOf({ status: s.live, aside: s.aside }) === 'aside' ? 'idle' : s.live;
  };
  const pathsByQueue = new Map<string, string[]>();
  /**
   * 次にキューに入れる文の画像のパス。
   * newId がキューの ID と結び付ける（add の中で同期に呼ばれる）。
   */
  const staged: { paths: string[] | null } = { paths: null };
  const newId = deps.newId ?? randomUUID;
  const active = new Set<string>();
  /**
   * スマホの送り主の ID。スマホの入口から頼みが到着したときに覚える。
   * 送り主の ID は Worker が端末トークンで決めるので、PC の ID とスマホの ID は重ならず、頼みの中身では名乗れない。
   * キューを渡す直前の確かめ（deliver）とキューの見直し（accepting）が、送り主の種類を引くのに使う。
   */
  const phones = new Set<string>();
  const acceptsSender = (fromId: string): boolean => deps.acceptFrom(phones.has(fromId) ? 'phone' : 'pc');

  const queue: PeerQueue = new PeerQueue({
    now: deps.now,
    turnState,
    accepting: acceptsSender,
    // Claude Code は作業中に打った文をターンを切らずに受け付ける。手元で打つのと同じに、ターンの終わりを待たずに渡す。
    // Codex と opencode は作業中の入力の扱いを確かめていないので、今までどおりターンが止まるまで保留する。
    deliverWhileBusy: (sessionId) => deps.session(sessionId)?.provider === 'claude-code',
    inputEmpty: async (sessionId) => {
      const cap = await paneOf(sessionId)?.captureStyled();
      return cap != null && inputEmptyOf(deps, sessionId, cap);
    },
    // 貼る直前にもう一度、入力欄が空であることを確かめる（人が打ち始めたら渡さず、キューに戻す）。
    deliver: async (sessionId, text, _images, queueId, fromId) => {
      // 預けたあとに送り主の種類の設定が切れたら、渡さない（次の確認で捨てて、送り主に文を返す）。
      if (!acceptsSender(fromId)) return false;
      const run = deps.run(sessionId);
      const pane = paneOf(sessionId);
      if (!run || !pane) return false;
      const cap = await pane.captureStyled();
      if (cap === null || !inputEmptyOf(deps, sessionId, cap)) return false;
      await deps.sendInput(sessionId, run.tmuxName, appendPaths(text, pathsByQueue.get(queueId) ?? []));
      return true;
    },
    newId: () => {
      const id = newId();
      if (staged.paths) pathsByQueue.set(id, staged.paths);
      staged.paths = null;
      return id;
    },
    ...deps.queue,
  });

  const agentAsks = deps.agentAsk ? new AgentAsks(deps.agentAsk) : undefined;
  const view = new ChatView({
    now: deps.now,
    sleep,
    recheckMs: deps.recheckMs ?? RECHECK_MS,
    session: deps.session,
    run: deps.run,
    pane: deps.pane,
    ...(deps.digest ? { digest: deps.digest } : {}),
    ...(deps.turnEvents ? { turnEvents: deps.turnEvents } : {}),
    ...(deps.artifactCount ? { artifactCount: deps.artifactCount } : {}),
    ...(deps.liveHints ? { liveHints: deps.liveHints } : {}),
    ...(deps.accountName ? { accountName: deps.accountName } : {}),
    ...(agentAsks ? { agentAsks } : {}),
    tail: { readTranscript: deps.readTranscript, ...(deps.source ? { source: deps.source } : {}), ...(deps.cache ? { cache: deps.cache } : {}) },
    queued: (sessionId) => queue.list(sessionId),
    self: () => ({ deviceId: deps.deviceId, deviceName: deps.deviceName(deps.deviceId) }),
    // 起動ごとに替わる印。キューはメモリだけなので、再起動を見る側に知らせる。
    hostId: randomUUID(),
    ...(deps.hookDecisions ? { hookAsk: (sessionId: string) => { const d = deps.hookDecisions!.peek(sessionId); return d ? pendingAskFromHook(d, deps.session(sessionId)?.permission?.description ?? null) : null; } } : {}),
  });

  const answerer = createPeerAnswerer({
    pane: (sessionId): AnswerPane | null => paneOf(sessionId),
    // ファイルのツールの確認は cwd からの相対のパスを出すので、cwd で絶対にして突き合わせる。
    cwd: (sessionId) => deps.session(sessionId)?.cwd || null,
    now: deps.now,
    ...(deps.hookDecisions ? { hook: { decide: (runId: string, ask: PeerChatAsk & { screenChecked?: boolean }, choice: HookChoice) => deps.hookDecisions!.decide(runId, ask, choice), delivered: (id: string) => deps.hookDecisions!.isDelivered(id), withdraw: (id: string) => { deps.hookDecisions!.withdraw(id); } } } : {}),
  });

  /**
   * 走っているターンを止める。
   * Claude Code は画面の Escape（answerer）。
   * Codex と opencode は API（deps.interruptApi）を先に使い、使えなければ（口が無い、投げた、false）Escape を打つ。
   * 確認が出ている間（登録の待ち）は ask-mismatch で断り、何も打たない。
   */
  async function interruptRun(sessionId: string): Promise<InterruptResult> {
    const session = deps.session(sessionId);
    if (!session) return { ok: false, reason: 'session-unknown' };
    if (session.provider === 'claude-code') return answerer.interruptRun(sessionId);
    if (session.waitingFor !== null || session.permission !== null) return { ok: false, reason: 'ask-mismatch' };
    if (turnState(sessionId) !== 'busy') return { ok: true, sent: false };
    if (deps.interruptApi) {
      try {
        if (await deps.interruptApi(sessionId, session.provider)) return { ok: true, sent: true };
      } catch { /* 画面の Escape に落ちる */ }
    }
    const pane = paneOf(sessionId);
    if (!pane) return { ok: false, reason: 'session-unknown' };
    pane.sendKey('escape');
    return { ok: true, sent: true };
  }

  const forget = (queueId: string, remove: boolean): void => {
    const paths = pathsByQueue.get(queueId);
    pathsByQueue.delete(queueId);
    // 渡した画像は、Claude が読むので残す。
    // 渡さずに消えたキューの画像だけ片付ける。
    if (remove) for (const f of paths ?? []) { try { fs.unlinkSync(f); } catch { /* 無ければよい */ } }
  };

  const offQueue = queue.subscribe((e) => {
    active.add(e.runId);
    const list = queue.list(e.runId);
    if (list.length === 0) active.delete(e.runId);
    deps.emit?.({ type: 'peerChat.queue', sessionId: e.runId, queued: list });
    if (e.type === 'delivered') {
      view.recordDelivered(e.runId, e.from, e.item.text);
      forget(e.item.queueId, false);
      deps.emit?.({ type: 'peerChat.delivered', sessionId: e.runId, from: e.from, at: deps.now() });
    } else if (e.type === 'expired') {
      view.recordGone(e.runId, e.item.from.deviceId, { queueId: e.item.queueId, reason: 'queue-expired' });
      forget(e.item.queueId, true);
    } else if (e.type === 'dropped') {
      view.recordGone(e.runId, e.item.from.deviceId, { queueId: e.item.queueId, reason: 'session-unknown' });
      forget(e.item.queueId, true);
    } else if (e.type === 'cancelled') {
      forget(e.item.queueId, true);
    }
    view.poke(e.runId);
  });

  const sendDeps: SendDeps = { deps, queue, view, staged, pathsByQueue };

  /**
   * 中断して渡す。by を渡せばそのキュー（送った PC だけ）、省けば先頭（この PC のバナー）。
   * キューを確かめてから Escape を打ち、少し待ってから急がせる。先に急がせると、Escape の前に文を貼ってしまう。
   * 確認が出ているとき（Escape が断りになる）は ask-mismatch で断り、何も打たない。
   */
  async function rush(sessionId: string, by?: { queueId: string; byDeviceId: string }): Promise<PeerChatReply> {
    const list = queue.list(sessionId);
    const item = by ? list.find((q) => q.queueId === by.queueId) : list[0];
    if (!item || item.state !== 'waiting' || (by && item.from.deviceId !== by.byDeviceId)) return refuse('queue-expired');
    const r = await interruptRun(sessionId);
    if (!r.ok) return refuse(r.reason);
    if (r.sent) await sleep(RUSH_AFTER_ESCAPE_MS);
    const q = queue.rush(sessionId, by);
    view.poke(sessionId);
    return q.ok ? { ok: true } : refuse('queue-expired');
  }

  /**
   * Codex と opencode の答えを、会話ごとに 1 つずつ流す。
   * 問いが複数ある質問は、貯めた答えを順に進めるので、2 台から同じ問いに答えが来ても、後の答えが先の答えの結果を見てから動く。
   */
  const agentChains = new Map<string, Promise<unknown>>();
  function agentAnswer(sessionId: string, provider: 'codex' | 'opencode', current: PeerChatAsk, keys: string[], text: string | undefined): Promise<AnswerResult> {
    const run = async (): Promise<AnswerResult> => {
      // 前の答えが記録された後で、同じ確認にもう答えがあれば断る。
      if (view.answeredAsk(sessionId, current.askId)) return { ok: false, reason: 'already-answered' };
      return agentAsks!.answer(sessionId, provider, current, keys, text);
    };
    const next = (agentChains.get(sessionId) ?? Promise.resolve()).catch(() => undefined).then(run);
    agentChains.set(sessionId, next);
    void next.finally(() => { if (agentChains.get(sessionId) === next) agentChains.delete(sessionId); }).catch(() => undefined);
    return next;
  }

  /** ほかの PC からの答えと、この PC の中からの答え（local.answer）が通る道。 */
  async function answerCurrent(sessionId: string, from: PeerChatDevice, askId: string, keys: string[], text: string | undefined): Promise<AnswerResult> {
    // この PC で答えた確認が、まだ tail に見られていなくても、記録にしてから見る。
    view.observe(sessionId);
    // 同じ確認に先に答えた PC があれば、画面を見るまでもなく断る（確認が閉じた後に遅れて来た答えも）。
    if (view.answeredAsk(sessionId, askId)) return { ok: false, reason: 'already-answered' };
    const current = view.currentAsk(sessionId);
    if (!current) return { ok: false, reason: 'ask-mismatch' };
    // 拠り所が決まって askId が言い換わった確認には、言い換え前の askId で来た答えを、今の確認のものとして受ける。
    if (view.resolveAskId(askId, current.askId) !== current.askId) return { ok: false, reason: 'ask-mismatch' };
    if (current.askId !== askId && view.answeredAsk(sessionId, current.askId)) return { ok: false, reason: 'already-answered' };
    const asked = view.askItem(sessionId, current.askId);
    const provider = deps.session(sessionId)?.provider;
    // Codex と opencode は確認の口（API）を先に使い、到着しなければ画面の道へ（agentAsk.ts）。Claude は今のまま（hook → 画面）。
    const r = provider && provider !== 'claude-code' && agentAsks?.handles(provider)
      ? await agentAnswer(sessionId, provider, current, keys, text)
      : await answerer.answerAsk(sessionId, current, keys, text);
    if (!r.ok) return r;
    if (asked) view.recordAnswer(sessionId, asked, from, r.label);
    view.poke(sessionId);
    deps.onUserBack?.();
    return r;
  }

  async function answerOp(sessionId: string, from: PeerChatDevice, op: Extract<PeerChatRequest['op'], { t: 'answer' }>): Promise<PeerChatReply> {
    const r = await answerCurrent(sessionId, from, op.askId, op.keys, op.text);
    return r.ok ? { ok: true } : refuse(r.reason);
  }

  /** この PC が所有者の、host が受ける provider の会話か（dispatch の断りと同じ条件。入り切りの設定は見ない）。 */
  const ownedHere = (sessionId: string): boolean => {
    const session = deps.session(sessionId);
    return !!session && peerChatAgent(session.provider) && !session.lock && !session.newerElsewhere && !session.remoteOnly && !session.takenOver;
  };

  const local: PeerChatLocal = {
    currentAsk(sessionId) {
      if (!ownedHere(sessionId)) return null;
      view.observe(sessionId);
      return view.currentAsk(sessionId);
    },
    answer(sessionId, askId, keys, text) {
      if (!ownedHere(sessionId)) return Promise.resolve({ ok: false, reason: 'session-unknown' });
      return answerCurrent(sessionId, { deviceId: deps.deviceId, deviceName: deps.deviceName(deps.deviceId) }, askId, keys, text);
    },
    send(sessionId, text) {
      if (!ownedHere(sessionId)) return Promise.resolve(refuse('session-unknown'));
      return sendOp(sendDeps, null, sessionId, randomUUID(), { deviceId: deps.deviceId, deviceName: deps.deviceName(deps.deviceId) }, text, []);
    },
  };

  /**
   * 画像の取り先。ほかの PC は鍵の束（頼みの blobId は使わない）。
   * スマホは送り主の画像の口と頼みの blobId（互換の版 14。無い古いスマホと口の無い入口は、画像の付いた頼みを too-large で断る）。
   */
  const imageSource = (ring: PeerKeyring | null, sender: PeerChatSender, blobId: string | undefined): ImageSource =>
    sender.kind === 'phone' ? { images: sender.images, blobId } : ring;

  async function dispatch(ring: PeerKeyring | null, req: PeerChatRequest, sender: PeerChatSender): Promise<PeerChatReply> {
    const fromId = sender.id;
    const { sessionId, op } = req;
    const session = deps.session(sessionId);
    if (!session) return refuse('session-unknown');
    if (!peerChatAgent(session.provider)) return refuse('not-claude');
    // この PC が会話の所有者でなければ（ほかの PC で動いている、続きが新しい、本文が無い、引き継がれた）、この PC の古いコピーを見せも動かしもしない。
    if (session.lock || session.newerElsewhere || session.remoteOnly || session.takenOver) return refuse(op.t === 'resume-send' || op.t === 'switch-account' ? 'resume-failed' : 'session-unknown');
    if (SENDING.has(op.t) && !deps.acceptFrom(sender.kind)) return refuse('refused-by-setting');
    // 止まっている会話を起こす頼みは、起動の受け付けにも従う。
    if ((op.t === 'resume-send' || op.t === 'switch-account') && !deps.run(sessionId) && deps.acceptLaunchFrom?.(sender.kind) === false) return refuse('refused-by-setting');
    const from: PeerChatDevice = { deviceId: fromId, deviceName: sender.name ?? deps.deviceName(fromId) };
    // スマホやほかの PC からの送信と中断は「戻ってきた」の印（手元の画面の送信と同じ。http/routes/peerChat.ts）。
    if (op.t === 'send' || op.t === 'resume-send' || op.t === 'interrupt') deps.onUserBack?.();
    switch (op.t) {
      case 'tail':
        return { ok: true, state: await view.tail(sessionId, fromId, op.after, op.waitMs) };
      case 'older':
        return { ok: true, older: transcriptOlder(sessionId, { before: op.before, ...(op.from !== undefined ? { from: op.from } : {}) }, view.tailDeps) };
      case 'turns':
        return { ok: true, turns: transcriptTurns(sessionId, op.before !== undefined ? { before: op.before } : {}, view.tailDeps) };
      case 'send':
        return sendOp(sendDeps, imageSource(ring, sender, op.blobId), sessionId, req.askId, from, op.text, op.images, op.waitMs);
      case 'resume-send':
        return resumeSendOp(sendDeps, imageSource(ring, sender, op.blobId), sessionId, req.askId, from, op.text, op.images, op.waitMs);
      case 'answer':
        return answerOp(sessionId, from, op);
      case 'interrupt': {
        const r = await interruptRun(sessionId);
        view.poke(sessionId);
        return r.ok ? { ok: true } : refuse(r.reason);
      }
      case 'cancel': {
        const r = queue.cancel(op.queueId, fromId);
        // 無い（渡した、捨てた）、ほかの PC のキュー、渡している最中は、どれも取り消せない。
        // ほかの PC のキューの有無は教えない。
        // どれも queue-expired で返す（もう渡した、またはキューに無い）。already-answered は確認の答えの断りで、取り消しには合わない。
        return r.ok ? { ok: true } : refuse('queue-expired');
      }
      case 'rush':
        return rush(sessionId, { queueId: op.queueId, byDeviceId: fromId });
      case 'files': {
        if (!session.cwd) return refuse('session-unknown');
        return { ok: true, files: await deps.files(session.cwd, op.query) };
      }
      case 'commands':
        // Codex と opencode の / の候補は、新しいセッションの欄の一覧（Claude のスキル）と別物なので、空で返す。
        return { ok: true, commands: session.provider === 'claude-code' ? fitCommands(deps.commands(session.cwd || null)) : [] };
      case 'switch-account': {
        // 付け替えは Claude のアカウントの話。Codex と opencode は断る。
        if (session.provider !== 'claude-code') return refuse('account-unavailable');
        const r = deps.switchAccount ? await deps.switchAccount(sessionId, op.account) : 'resume-failed';
        view.poke(sessionId);
        return r === 'ok' ? { ok: true } : refuse(r);
      }
      case 'stop': {
        if (!deps.stop) return refuse('host-error');
        try {
          await deps.stop(sessionId);
        } catch {
          return refuse('host-error');
        }
        view.poke(sessionId);
        return { ok: true };
      }
    }
  }

  /**
   * 開けた頼みの覚え（頼み主と askId が鍵）。
   * 同じ頼みの再送（捕まえた封の使い回し）には、同じ答えを返し、効果は 1 回にする。
   * 覚えるのは、実行した頼みと、将来のいつか通るようになる頼みの断り（期限が遠い未来の expired、上限での rate）である。
   * 開けない頼みと、期限が過ぎた頼み、大きすぎる頼みは覚えない（どれも何もしないので、再送されても害が無い）。
   * 覚えは expiresAt に少しの余裕を足した時刻まで残す（読むだけの頼みは短く）。その後の再送は期限切れで断られるので、隙間は無い。
   * 数は頼み主ごとに数える。refusal は、答えが小さい断りの覚えで、実行の覚えとは別の上限を持つ。
   */
  const seen = new Map<string, { from: string; until: number; refusal: boolean; reply: Promise<string | null> }>();
  const countOf = (from: string, refusal: boolean): number => {
    let n = 0;
    for (const v of seen.values()) if (v.from === from && v.refusal === refusal) n++;
    return n;
  };

  const kind = (e: unknown): string => (e instanceof Error ? e.constructor.name : typeof e);

  /** 答えを封じる道。封じられなければ too-large の断りを封じ直し、それも駄目なら null（答えない）。 */
  type Sealer = (reply: PeerChatReply) => Promise<string>;
  async function sealOrRefuse(sealer: Sealer, reply: PeerChatReply): Promise<string | null> {
    try {
      return await sealer(reply);
    } catch {
      try { return await sealer(refuse('too-large')); } catch { return null; }
    }
  }

  /**
   * 開けた頼みに答える（ほかの PC とスマホが分け合う本体）。
   * ring は PC どうしの鍵の束で、画像を開くのに使う。スマホの頼みでは null（画像は送り主の画像の口 sender.images から取る）。
   */
  function respondTo(sender: PeerChatSender, id: string, req: PeerChatRequest, ring: PeerKeyring | null, sealer: Sealer): Promise<string | null> {
    if (sender.kind === 'phone') phones.add(sender.id);
    // ここから先は同期で、覚えの確かめと登録の間に別の頼みが割り込まない。
    const from = sender.id;
    const key = `${from}|${id}`;
    const t = deps.now();
    for (const [k, v] of seen) if (t > v.until) seen.delete(k);
    const hit = seen.get(key);
    if (hit) return hit.reply;
    // 覚えは期限の少し先まで残す（期限を過ぎた再送は expired で断られる）。時計のずれの幅までは延ばさない（延ばすと、忙しい監視の覚えが上限を埋める）。
    // 読むだけの頼み（tail、files）は、再送されても害が無いので、短い間だけ覚える。
    const keep = req.expiresAt + SEEN_MARGIN_MS;
    const until = req.op.t === 'tail' || req.op.t === 'files' || req.op.t === 'commands' || req.op.t === 'older' || req.op.t === 'turns' ? Math.min(keep, t + SEEN_READ_KEEP_MS) : keep;
    /** 断りを覚えて返す。覚えの上限に達していれば、覚えずに返す（頼み主 1 台が覚えを埋め尽くせないように）。 */
    const refused = (r: PeerChatReply): Promise<string | null> => {
      const reply = sealOrRefuse(sealer, r);
      if (countOf(from, true) < SEEN_REFUSALS_PER_SENDER) seen.set(key, { from, until: keep, refusal: true, reply });
      return reply;
    };
    const check = checkPeerChatRequest(req, t);
    if (!check.ok) {
      // 期限が遠い未来の頼みは、時がたてば通るようになる。覚えて、再送を断り続ける。
      return check.reason === 'expired' && req.expiresAt > t ? refused(refuse('expired')) : sealOrRefuse(sealer, refuse(check.reason));
    }
    if (countOf(from, false) >= SEEN_PER_SENDER) return refused(refuse('rate'));
    const reply = (async (): Promise<string | null> => {
      let r: PeerChatReply;
      try {
        r = await dispatch(ring, req, sender);
      } catch (e) {
        // 想定外の失敗。画面が「PC がつながらない」と取り違えないよう、専用の断り host-error で返す。
        console.error('[peer-chat] request failed inside the host', req.op.t, kind(e));
        r = refuse('host-error');
      }
      return sealOrRefuse(sealer, r);
    })();
    seen.set(key, { from, until, refusal: false, reply });
    return reply;
  }

  async function respond(frame: PeerChatBellAsk): Promise<PeerChatBellReply | null> {
    const ring = await deps.ring();
    if (!ring) return null;
    const route = { requestId: frame.id, from: frame.from, to: deps.deviceId };
    let req: PeerChatRequest;
    try {
      req = await openPeerChat(ring, route, frame.sealed);
    } catch {
      return null;
    }
    const sealed = await respondTo({ id: frame.from, kind: 'pc' }, frame.id, req, ring, (r) => sealPeerChatReply(ring, route, r));
    return sealed === null ? null : { t: 'chat-reply', id: frame.id, from: frame.from, sealed };
  }

  async function respondPhone(sender: PeerChatSender, id: string, open: () => Promise<PeerChatRequest | null>, sealer: Sealer): Promise<string | null> {
    let req: PeerChatRequest | null;
    try {
      req = await open();
    } catch {
      return null;
    }
    if (!req) return null;
    return respondTo(sender, id, req, null, sealer);
  }

  return {
    handle(frame) {
      return respond(frame).catch((e: unknown) => {
        console.error('[peer-chat] could not answer', kind(e));
        return null;
      });
    },
    handleRequest(sender, id, open, sealer) {
      return respondPhone(sender, id, open, sealer).catch((e: unknown) => {
        console.error('[peer-chat] could not answer', kind(e));
        return null;
      });
    },
    poke: (sessionId) => view.poke(sessionId),
    turnChanged() {
      for (const sessionId of [...active]) queue.notifyTurnChanged(sessionId);
      view.poke();
    },
    dropSession(sessionId) {
      queue.dropRun(sessionId);
      view.poke(sessionId);
    },
    queued: () => queue.listAll(),
    rush: (sessionId) => (ownedHere(sessionId) ? rush(sessionId) : Promise.resolve(refuse('session-unknown'))),
    local,
    dispose() {
      offQueue();
      queue.dispose();
      view.dispose();
    },
  };
}
