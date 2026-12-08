import type { AgentKind, LiveAsideDto, LiveDigestDto, LiveStatus, PeerChatCommand, PeerChatFile, PermissionAskDto, PeerKeyring, ServerEvent, SessionActivityDto, SessionLimitDto, TranscriptEvent, WaitKind } from '@agent-hangar/shared';
import type { HookDecisions } from '../../sessions/hookDecisions.ts';
import type { AnswerPane } from './answer.ts';
import type { AgentAskDeps } from './agentAsk.ts';
import type { TailDeps } from './tail.ts';

/** ほかの PC に見せる会話の素性（元の PC の登録と索引から、呼び出し側が組む）。 */
export type HostSession = {
  provider: AgentKind;
  /**
   * 登録の状態。
   * 動いていなければ null。
   */
  live: LiveStatus | null;
  /** 本体は入力を受け付けていて、裏の作業（シェル、サブエージェント）だけが動いている（登録の aside）。キューは止まっているときと同じに渡す。 */
  aside: boolean;
  /** 登録の aside の中身（裏のシェルとサブエージェントの数）。現在のカードの材料に載せる。無ければ裏の中身は分からないものとして読む。 */
  liveAside?: LiveAsideDto | null;
  /** 使用制限で止まっていること。現在のカードの材料に載せる。 */
  limit?: SessionLimitDto | null;
  waitingFor: WaitKind | null;
  permission: PermissionAskDto | null;
  activity: SessionActivityDto | null;
  /** files の探す根。 */
  cwd: string;
  /**
   * この PC が、いまの会話の所有者でないことの印。
   * どれかが真なら、この PC のコピーは古いか、ここで動かしてはならない。
   * send、answer、interrupt、cancel、tail、files は session-unknown、resume-send と switch-account は resume-failed で断る。
   * lock：ほかの PC で動いている。
   * newerElsewhere：ほかの PC に、この PC より新しい続きがある。
   * remoteOnly：この PC に本文が無い。
   * takenOver：ほかの PC に引き継がれた。
   */
  lock: boolean;
  newerElsewhere: boolean;
  remoteOnly: boolean;
  takenOver: boolean;
};

/**
 * run の画面。
 * 色付きの取り込み（入力欄が空かの判定）も持つ。
 */
export type HostPane = AnswerPane & { captureStyled(): Promise<string | null> };

/** 頼みの送り主の種類。pc はほかの PC（常時接続の chat の枠）、phone はスマホ（常時接続の phone-chat の枠、mobile/chatHost.ts）。 */
export type PeerChatSenderKind = 'pc' | 'phone';

/**
 * 開けた頼みの送り主。
 * id は Worker が端末トークンで知る ID で、頼みの中身では名乗れない。
 * name を省けば deps.deviceName で引く。
 */
export type PeerChatSender = { id: string; kind: PeerChatSenderKind; name?: string; images?: PeerChatPhoneImages };

/**
 * スマホの送信に添えた画像の口（互換の版 14、mobile/chatHost.ts が組む）。
 * get は置き場（GET /m/blobs/<blobId>/<n>?from=<スマホ>）から取り、スマホ用の鍵で開けた中身を返す。取れない、開けないときは投げる。
 * drop は、文をキューに入れたあとで置き場を消す（DELETE /m/blobs/<blobId>?from=）。失敗は捨ててよい（24 時間の掃除が消す）。
 */
export type PeerChatPhoneImages = {
  get(blobId: string, n: number): Promise<Uint8Array>;
  drop(blobId: string): Promise<void>;
};

/** サーバから画面へ配る知らせ（T8 が受ける）。 */
export type PeerChatHostEvent = Extract<ServerEvent, { type: 'peerChat.queue' | 'peerChat.delivered' }>;

/**
 * PeerChatHost の外の世界。
 * DB、画面、run、時計、常時接続は全部ここから入れる（試験は偽物を渡す）。
 * 会話の鍵は sessionId で、キューも答えの順番も sessionId ごとに持つ（再開で run が替わっても続く）。
 */
export type PeerChatHostDeps = {
  /** この PC の端末 ID（封の宛先）。 */
  deviceId: string;
  now(): number;
  /**
   * 長いポーリングの待ち。
   * 既定は setTimeout。
   */
  sleep?(ms: number): Promise<void>;
  /**
   * PC どうしの鍵の束。
   * 無ければ（同期していない）null で、頼みを開けない。
   */
  ring(): Promise<PeerKeyring | null>;
  /**
   * 送り主の種類ごとの入り切り。
   * pc は設定 peerChatAcceptFromPeers（peerChatAcceptOf）、phone は設定 phoneChatAccept（phoneChatAcceptOf）を読む。
   * 偽なら、その種類の送り主の送る系の頼み（send、answer、interrupt、resume-send、rush、switch-account）を断り、キューに入れていた文は渡さずに捨てる。
   * cancel は断らない（預けた文を取り戻すだけ）。
   * 読む系（tail、files）は通す。
   */
  acceptFrom(kind: PeerChatSenderKind): boolean;
  /**
   * 送り主の種類ごとの、起動を受けるか（pc は設定 peerLaunchAccept、phone は phoneLaunchAccept）。
   * 偽なら、止まっている会話を起こす頼み（resume-send、switch-account）を断る。動いている会話への頼みは縛らない。省けば受ける。
   */
  acceptLaunchFrom?(kind: PeerChatSenderKind): boolean;
  /**
   * 端末の名前。
   * 「Mac で許可」の表示に使う。
   * 知らない ID は ID の先頭を返してよい。
   */
  deviceName(deviceId: string): string;
  /**
   * 会話の素性。
   * この PC に無ければ null。
   */
  session(sessionId: string): HostSession | null;
  /**
   * この PC で動いている run（tmux の名前）。
   * 無ければ null。
   */
  run(sessionId: string): { tmuxName: string } | null;
  pane(tmuxName: string): HostPane | null;
  /**
   * 現在のカード（NowCard）の材料を取る口（LiveDigester.digest）。
   * 無ければ（組み立てが渡さない、古い構成）、状態にカードの材料を付けない。見る側は右の欄を出さない。
   */
  digest?(sessionId: string): LiveDigestDto;
  /**
   * 今のターンの主線の行（呼び出しと答え、頭の発言）。fromSeq は digest.turnStartSeq。
   * 長いターンは新しい側だけを返し、落とした手の数を dropped に入れる。
   */
  turnEvents?(sessionId: string, fromSeq: number | null): { events: TranscriptEvent[]; dropped: number };
  /** この会話のアーティファクトの数（カードのチップ）。 */
  artifactCount?(sessionId: string): number;
  /** 設定「ターンの意図と操作の短い説明を送る」（liveHints）が入りか。省けば入り。 */
  liveHints?(): boolean;
  /**
   * 本文（jsonl）の手がかりと解析の覚え。
   * 許可と質問の確認は host が画面から組んで渡す。
   */
  readTranscript: TailDeps['readTranscript'];
  /** 本文の読み口。渡せば readTranscript より先に使う（会話の provider で Claude の jsonl と codex、opencode の索引を選ぶ。tailSource.ts の routedTailSource）。 */
  source?: TailDeps['source'];
  cache?: TailDeps['cache'];
  /**
   * 入力欄へ貼って確定する。
   * 道は RunManager.sendInput と同じで、掃除と、wait_for_session のための印は呼び出し側がする。
   */
  sendInput(sessionId: string, tmuxName: string, text: string): Promise<void>;
  /**
   * 止まった会話を、画面の再開と同じ道（RunManager.resumeWith）で起動する。
   * 投げれば resume-failed。
   */
  resume(sessionId: string): Promise<unknown>;
  /**
   * 会話を、この PC の同じ名前のアカウントで再開し直す（switch-account。動いていれば止めてから。RunManager.switchAccount と同じ道）。
   * 名前のアカウントが無いかログインしていなければ account-unavailable、付け替えに失敗すれば resume-failed。
   * この PC の既定のアカウントは変えない（頼んだのはほかの PC の人である）。
   * 無い組み立てでは resume-failed で断る。
   */
  /**
   * この PC で会話が動いているアカウントの名前（PeerChatState.account）。見る側のヘッダの顔に使う。
   * Claude でない会話と、分からないときは null。無い組み立てでは載せない。
   */
  accountName?(sessionId: string): string | null;
  switchAccount?(sessionId: string, accountName: string): Promise<'ok' | 'account-unavailable' | 'resume-failed'>;
  /**
   * 会話を止める（stop。区切りを付けたときと同じ RunManager.park の道で、シェルのタブは残す）。
   * 投げれば host-error。無い組み立てでは host-error で断る。
   */
  stop?(sessionId: string): Promise<void>;
  /**
   * Codex と opencode の走っているターンを API で止める（Codex は turn/interrupt、opencode は POST /api/session/{id}/interrupt）。
   * 止めにいったら true。口が無い、つながらない、止める相手が居ないときは false か投げる（host は画面の Escape に落ちる）。
   * 無い組み立てでは、Escape だけで止める。
   */
  interruptApi?(sessionId: string, provider: AgentKind): Promise<boolean>;
  /**
   * Codex と opencode の確認の口（agentAsk.ts）。hangar の会話の ID で引ける口を provider ごとに渡す。
   * 無い provider の会話は確認を出さず、答えない。
   * screenAnswer は画面の道（codexDialog.ts、opencodeDialog.ts）。無ければ、API で到達できない確認は ask-mismatch で断る（answerable: false）。
   */
  agentAsk?: AgentAskDeps;
  /**
   * 頼み主が置いた画像の封（GET /peer/blobs/:askId/:n?from=）。
   * 取れなければ投げる。
   */
  fetchBlob(askId: string, from: string, n: number): Promise<Uint8Array>;
  /** 画像を置く場所（PC の指示欄の添付と同じ drops）。 */
  dropsDir: string;
  /** `@` の候補（スマホの files と同じ本体、mobile/asks.ts の listFilesIn）。 */
  files(root: string, query: string): Promise<PeerChatFile[]>;
  /**
   * `/` の候補（新しいセッションの欄と同じ一覧、listPromptCommands）。root は会話の場所で、無ければ自分のとプラグインと組み込みだけ。
   * 数とバイト数の上限での切り詰めは host が行う。
   */
  commands(root: string | null): PeerChatCommand[];
  /**
   * 画面への知らせ。
   * 省けば配らない。
   */
  emit?(ev: PeerChatHostEvent): void;
  /**
   * PermissionRequest の hook の待ちの表（sessions/hookDecisions.ts）。
   * あれば、確認への答えは、待ちがあり hook で言えるとき（hookAnswer.ts）に、画面にキーを打たずにここへ決める。
   */
  hookDecisions?: Pick<HookDecisions, 'decide' | 'isDelivered' | 'withdraw' | 'peek'>;
  /**
   * 利用者が操作したときに呼ぶ（「戻ってきた」の印。asks/away.ts）。確認への答えが通ったとき（この PC の画面とほかの PC のどちらの答えでも）と、
   * スマホやほかの PC から send・resume-send・interrupt を受けたとき（頼みを動かす前。送った文で開く確認を、任せる側で即座に断らないため）。
   */
  onUserBack?(): void;
  newId?(): string;
  /** キューの時計（試験で縮める）。deliverWhileBusy を渡すと、作業中でも渡すかの既定（provider が claude-code なら真）を上書きする。 */
  queue?: { pollMs?: number; expireMs?: number; settleMs?: number; deliverWhileBusy?: (sessionId: string) => boolean };
  /**
   * resume-send で、再開した画面が使えるのを待つ長さ。
   * 既定は RESUME_READY_MS。
   */
  resumeWaitMs?: number;
  /**
   * 長いポーリングが、知らせが無くても確かめ直す間隔。
   * 既定は RECHECK_MS。
   */
  recheckMs?: number;
};
