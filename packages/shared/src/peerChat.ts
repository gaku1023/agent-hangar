/**
 * ほかの PC の Claude Code の会話を、チャットの形で見て続けるための共有の型と封（互換の版 11）。
 *
 * 経路はすべて常時接続の問い合わせである。
 * 見る側の PC が POST /peer/ask で頼みを置き、Worker が元の PC へ渡し、答えを待って返す。
 * 中身（頼みも答えも）は PC どうしの鍵（e2e/peer.ts の鍵束）で封じ、Worker は読まない。
 * 封の形は e2e/peer.ts と同じ `<世代>.<base64url>` で、AAD の頭の印だけが違う（peer-chat、peer-chat-reply）。
 * AAD は from（頼んだ PC）、to（頼まれた PC）、ask_id（頼みの askId）を入れる。
 * 答えの向きは頼みと同じ値の route で封じ、向きは印で決める（e2e/peer.ts と同じ）。
 *
 * askId の名前が 2 か所に出る。
 * 外側の PeerChatRequest.askId は、この問い合わせ自体の ID（輸送の ID。AAD と期限の扱いに使う）である。
 * op が answer のときの op.askId は、答える相手の PeerChatAsk（会話の中の許可や質問）の ID である。
 * 前者は route.requestId と同じ値でなければ、封じない、開けない。
 *
 * 大きさの上限は PEER_CHAT_* の定数で決める。
 * Worker の本文の上限（96 KiB）と、答えの上限（MOBILE_REPLY_MAX_BYTES）に収める。
 */

import { openPeerPayload, PeerUnknownEpochError, sealPeerPayload, type PeerKeyring, type PeerRoute } from './e2e/peer.ts';
import { E2eOpenError } from './e2e/seal.ts';
import { openBytes, sealBytes } from './mobileCrypto.ts';
import type { LiveAsideDto, LiveDigestDto, PermissionAskDto, PromptCommandDto, PromptCommandSource, SessionActivityDto, SessionLimitDto, WaitKind } from './api.ts';
import { MOBILE_IMAGE_MAX_BYTES, MOBILE_IMAGES_PER_LAUNCH, MOBILE_REPLY_MAX_BYTES, type MobileImageRef } from './mobile.ts';
import { isSafeKeyId } from './cloud.ts';

/**
 * ほかの PC からの送信（send、answer、interrupt、resume-send）を受けるか（設定 peerChatAcceptFromPeers）。
 * この PC だけの設定で、設定の同期には載せない。項目が無いときは受ける（既定は入り）。
 */
export const peerChatAcceptOf = (s: { peerChatAcceptFromPeers?: boolean }): boolean => s.peerChatAcceptFromPeers !== false;
/**
 * スマホからの送信（send、answer、interrupt、resume-send、rush）を受けるか（設定 phoneChatAccept、互換の版 13）。
 * PC どうしの peerChatAcceptFromPeers とは分ける。この PC だけの設定で、設定の同期には載せない。項目が無いときは受ける（既定は入り）。
 */
export const phoneChatAcceptOf = (s: { phoneChatAccept?: boolean }): boolean => s.phoneChatAccept !== false;
/**
 * 起動を受けるか（設定 peerLaunchAccept はほかの PC から、phoneLaunchAccept はスマホから）。
 * 切なら、新しい会話の起動、「今すぐ試す」、止まった会話の再開（再開して送る、アカウントの切り替え）を断る。停止と、動いている会話への送信は縛らない。
 * どちらもこの PC だけの設定で、同期しない。項目が無いときは受ける（既定は入り）。
 */
export const peerLaunchAcceptOf = (s: { peerLaunchAccept?: boolean }): boolean => s.peerLaunchAccept !== false;
export const phoneLaunchAcceptOf = (s: { phoneLaunchAccept?: boolean }): boolean => s.phoneLaunchAccept !== false;

// ---- 型 ----

export type PeerChatDevice = { deviceId: string; deviceName: string };

export const PEER_CHAT_ITEM_KINDS = ['user', 'assistant', 'tool', 'permission', 'question', 'system', 'thinking'] as const;
export type PeerChatItemKind = (typeof PEER_CHAT_ITEM_KINDS)[number];

/**
 * 許可や質問。
 * options は番号の選択肢（key は画面に打つキー）。
 * answered は、どの PC がどの選択肢で答えたか。
 * answerable は、元の PC が画面の確認を照合して答えられるか。
 * 答えられない確認（MCP のツールの確認など）にだけ false が付く。無ければ答えられる（印を知らない古い接続先の確認も同じ）。
 */
export type PeerChatAsk = {
  askId: string;
  kind: 'permission' | 'question';
  tool?: string;
  input?: string;
  /** 確認の理由（Codex は reason、opencode は message、Claude Code は description）。命令の下に小さく出す。無ければ付けない。 */
  title?: string;
  /** description は選択肢の説明（AskUserQuestion の options[].description）。無い選択肢には付けない。 */
  options: { key: string; label: string; description?: string }[];
  multi: boolean;
  allowText: boolean;
  answerable?: false;
  /**
   * ログイン切れで /login に入った会話の、ブラウザで開く URL（Claude Code のコード入力の画面）。
   * 付くときの確認は、選択肢が空で allowText が true の質問のまま（古い見る側も、題と自由入力の質問として答えられる）。
   * 見る側は URL を開くボタンと、コードの入力欄を出す。コードは答えの text で送る。
   */
  loginUrl?: string;
  /** 伏せる自由記述（Codex の isSecret）。見る側は入力を伏せ字にし、答えの記録には値を残さない。 */
  secret?: true;
  /** 問いの見出し（Codex の header、opencode の title）。 */
  header?: string;
  /** 数の欄。見る側も元の PC も min・max で確かめる。 */
  textKind?: 'number' | 'integer';
  min?: number;
  max?: number;
  answered?: { by: PeerChatDevice; label: string; at: number };
  /**
   * 1 回の呼び出しに問いが複数ある質問の、今のタブ（index は 1 始まり、total は問いの数）。
   * 問いは 1 つずつ確認になり、答えると次のタブが別の askId の確認になる。
   * submit は最後の確認のタブ（送るか取り消すか）で、index は total と同じにする。
   * 問いが 1 つの確認には付けない。
   */
  step?: PeerChatAskStep;
  /**
   * この確認が言い換えた前の確認の askId（元の PC が、拠り所が決まって askId を言い換えたと見たとき）。
   * 確認を呼ぶ前の一言が後から載ると、確認の位置（uuid の @ask: より前）がずれ、見る側は位置で同じ確認と分からない。
   * 見る側はこれを見て、答えの無い前の確認を外し、同じ問いを 2 つ並べない。
   */
  replaces?: string;
  /**
   * 元の PC が中身を読み取れなかった確認の、画面の確認の枠の文字（題から選択肢まで、罫線は短くそろえる）。
   * 付く確認は、元の PC が答えるときに、今の画面の枠が一字一句同じかで照合する。見る側は input の代わりにこれを見せる。
   */
  screen?: string;
};

/**
 * 自由記述の答えを送ってよいか。数の欄（textKind）は、有限の数で、整数の欄は整数で、min と max の内側のときだけ通す。
 * 見る側（画面とスマホ）が送る前に確かめる。元の PC も同じ決まりで確かめる。
 */
export function askTextValid(ask: Pick<PeerChatAsk, 'textKind' | 'min' | 'max'>, text: string): boolean {
  const s = text.trim();
  if (s === '') return false;
  if (ask.textKind === undefined) return true;
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) return false;
  const n = Number(s);
  if (!Number.isFinite(n)) return false;
  if (ask.textKind === 'integer' && !Number.isInteger(n)) return false;
  if (ask.min !== undefined && n < ask.min) return false;
  if (ask.max !== undefined && n > ask.max) return false;
  return true;
}

export type PeerChatAskStep = { index: number; total: number; submit?: true };

/**
 * 会話の 1 項目。
 * uuid はトランスクリプトの行の uuid で、tail の after に使う。
 * from は、ほかの PC から送った文のときの送り手。
 */
export type PeerChatItem = {
  uuid: string;
  at: number;
  kind: PeerChatItemKind;
  text: string;
  from?: PeerChatDevice;
  tool?: { name: string; summary: string; ok: boolean };
  ask?: PeerChatAsk;
};

/** 許可と質問の uuid の目印（`<直前の項目の uuid>@ask:<askId>`）。 */
const PEER_ASK_MARK = '@ask:';

/** 確認の uuid の、@ask: より前（確認を呼んだ位置、transcript の直前の項目の uuid）。確認でなければ uuid そのもの。 */
export function peerAskBase(uuid: string): string {
  const i = uuid.indexOf(PEER_ASK_MARK);
  return i === -1 ? uuid : uuid.slice(0, i);
}

/**
 * 項目の並びのどこに確認を入れるか（確認が呼んだ位置、直前の項目の直後）。
 * 答えの記録は、確認が閉じて transcript が伸びたあとに来る。
 * 末尾に足すと、あとの返答より下に並んでしまう。
 * 同じ位置に答え済みの確認がすでにあれば、その後ろに入れる（答えた順を保つ）。
 * 直前の項目が並びに無いときは末尾。
 * front なら先頭（直前の項目が、この並びより前にあると分かっているとき）。
 * 直前の項目が無い確認（transcript が空だった）も先頭。
 */
export function peerAskInsertIndex(items: readonly { uuid: string; ask?: { answered?: unknown } }[], ask: { uuid: string }, front = false): number {
  const base = peerAskBase(ask.uuid);
  let i: number;
  if (base === '' || front) i = 0;
  else {
    const at = items.findIndex((x) => x.uuid === base);
    if (at < 0) return items.length;
    i = at + 1;
  }
  while (i < items.length && items[i]!.ask?.answered !== undefined && peerAskBase(items[i]!.uuid) === base) i++;
  return i;
}

/** 保留（元の PC が、ターンが止まって入力欄が空くまで持っている、ほかの PC からの文）。 */
export type PeerChatQueued = { queueId: string; from: PeerChatDevice; text: string; images: number; at: number; state: 'waiting' | 'delivering' };

export const PEER_CHAT_STATUSES = ['busy', 'idle', 'waiting', 'stopped'] as const;
export type PeerChatStatus = (typeof PEER_CHAT_STATUSES)[number];

/**
 * 送った文が渡されないまま消えた知らせ（送り主の PC に返す）。
 * queue-expired は止まってから 10 分渡せなかったとき、session-unknown は会話が消えたとき。
 * 受け取った側は、自分の保留の queueId を探し、文を入力欄に戻す。
 * 到着するのは、その会話の画面が開いていて、監視が動いている間だけである（元の PC は数分のあいだ同じ知らせを載せ続けるが、見る側の画面が無ければ誰も受け取らない）。
 * 画面を閉じたあとに渡せなくなった文は、知らせない（渡せたかどうかは、会話を開き直して見るしかない）。
 * 監視が動いていても、元の PC の再起動で消えた文は、見る側が hostId の変わりで見つけて同じ知らせにする（PeerChatState.hostId）。
 * 受けない設定への切り替えで捨てた文も、reason は queue-expired で知らせる。
 */
export type PeerChatGone = { queueId: string; reason: 'queue-expired' | 'session-unknown' };


/**
 * 現在のカード（NowCard）の材料の大きさの上限（バイト）。
 * 本文の項目を押し出さないよう、カードは自前の小さな上限を持つ。超えたら元の PC が縮め、縮めきれなければ付けない。
 */
export const PEER_CHAT_CARD_MAX_BYTES = 16 * 1024;
/** カードの材料に載せる、今のターンの手（呼び出し）の数の上限。カードが出すのは直近 30 回までである。 */
export const PEER_CHAT_CARD_CALLS_MAX = 30;

/**
 * カードの材料に載せるトランスクリプトの行。
 * 見る側の presenter（presentNowCard）が読む形のうち、カードに要る欄だけを持つ。
 * tool_call の input は、引数の短い形（argOf）が読む欄だけに縮めてある。
 */
export type PeerChatCardEvent =
  | { kind: 'user'; seq: number; ts?: number; text: string }
  | { kind: 'tool_call'; seq: number; ts?: number; toolId: string; name: string; input: Record<string, string> }
  | { kind: 'tool_result'; seq: number; ts?: number; toolId: string; isError: boolean };

/**
 * 現在のカードの材料。見る側がローカルの会話と同じ presenter（presentNowCard）に通してカードを組む。
 * aside は本体が入力を受け付けていて裏だけが動いていること（status は busy のまま）。
 * digest はサブエージェントの行と意図、events は今のターンの頭の発言と直近の手と答え、droppedCalls は events より前に落とした手の数である。
 * hints は元の PC が意図を書かせる設定か。artifacts はカードに出す数である。
 */
export type PeerChatCard = {
  aside: LiveAsideDto | null;
  digest: LiveDigestDto;
  turnFrom: number;
  events: PeerChatCardEvent[];
  droppedCalls?: number;
  waitingFor: WaitKind | null;
  permission: PermissionAskDto | null;
  limit: SessionLimitDto | null;
  activity: SessionActivityDto | null;
  artifacts: number;
  hints: boolean;
};

export type PeerChatState = {
  sessionId: string;
  status: PeerChatStatus;
  items: PeerChatItem[];
  queued: PeerChatQueued[];
  cursor: string | null;
  truncated: boolean;
  /** その頼み主の保留のうち、渡せずに消えたもの（元の PC が数分のあいだ載せる。無ければ付かない）。 */
  gone?: PeerChatGone[];
  /**
   * 元の PC の hangar の起動ごとの印（プロセスごとの乱数）。
   * 保留はメモリだけなので、再起動で消える。
   * 見る側は、この値が前と替わったとき、自分が預けた文で新しい保留に無いものを、渡せなかったとして文を戻す。
   * 無い（古い接続先）ときは何もしない。
   */
  hostId?: string;
  /**
   * 会話の全ターンの数。見る側は、これが変わったときだけ turns を頼み直す。
   * 無い（古い接続先）ときは目次を頼まない。
   */
  turnCount?: number;
  /**
   * 元の PC で、この会話が動いているアカウントの名前（ID は PC ごとに違うので名前）。
   * 見る側はヘッダのアカウントの顔に、同じ名前のローカルのアカウントを出す。Claude でない会話と古い接続先は付かない。
   */
  account?: string;
  /**
   * 現在のカードの材料。実行中の会話にだけ付く。
   * 無い（古い接続先、止まっている会話）ときは、見る側は右の欄を出さない。
   */
  card?: PeerChatCard;
};

/**
 * 頼みに付ける画像 1 枚の控え。
 * スマホの起動の画像（MobileImageRef）と同じ形で、本体は /peer/blobs/:askId/:n に封をして置く。
 */
export type PeerBlobRef = MobileImageRef;

export type PeerChatOp =
  | { t: 'tail'; after: string | null; waitMs: number }
  /**
   * 古い分を読む（transcript の項目だけ。確認は出ない）。
   * from が無いとき、before の前の項目を、新しい側から PEER_CHAT_TAIL_BYTE_BUDGET の予算で返す（before は含まない）。
   * from があるとき、from から前向きに、before の手前まで（before が null なら末尾まで）を予算で返す（目次のターンの頭から読む）。
   * どちらも項目は古い順で、入りきらない分があれば more が真になる。
   * 古い hangar はこの頼みを知らず、答えない。
   */
  | { t: 'older'; before: string | null; from?: string }
  /**
   * 会話のターン（利用者の指示）の目次の行を返す。
   * before があれば、そのターンより前の行だけ。新しい側から PEER_CHAT_TAIL_BYTE_BUDGET の予算で返す。
   */
  | { t: 'turns'; before?: string }
  /**
   * waitMs は、頼み主が答えを待つ長さ（Worker に渡す waitMs と同じ値）。
   * 元の PC は、画像の取り込みと再開を含む全体をこの長さに収め、過ぎたら expired で断って何も保留しない（頼み主が諦めたあとで預けて、二重に渡さないため）。
   * 省くと PEER_CHAT_SEND_WAIT_DEFAULT_MS。
   */
  /**
   * blobId はスマホだけが付ける（互換の版 14）。スマホの画像は /m/blobs/<blobId>/<n> に、スマホ用の鍵と aadImage(blobId, n) で封じて置く。
   * PC どうしの頼みは付けず、画像は /peer/blobs/<頼みの askId>/<n> に置く。
   */
  | { t: 'send'; text: string; images: PeerBlobRef[]; waitMs?: number; blobId?: string }
  | { t: 'answer'; askId: string; keys: string[]; text?: string }
  | { t: 'interrupt' }
  | { t: 'resume-send'; text: string; images: PeerBlobRef[]; waitMs?: number; blobId?: string }
  | { t: 'cancel'; queueId: string }
  /** 預けた文を、走っているターンを中断（Escape）してから渡す。送った PC だけができる。 */
  | { t: 'rush'; queueId: string }
  | { t: 'files'; query: string }
  /** `/` の候補（元の PC のスキルとコマンド。新しいセッションの欄と同じ一覧）。 */
  | { t: 'commands' }
  /**
   * 会話を、元の PC の同じ名前のアカウントで再開し直す（動いていれば止めてから）。
   * アカウントの ID は PC ごとに違うので、名前で頼む。元の PC の既定のアカウントは変えない。
   */
  | { t: 'switch-account'; account: string }
  /**
   * 会話を止める（区切りを付けたときと同じ止め方。シェルのタブは残す）。
   * スマホの会話のページのメニューの「停止」が使う。読む PC は受信箱の素の caps.chat.stop で名乗る。
   */
  | { t: 'stop' };

/**
 * 頼み（封の中身）。
 * expiresAt は作った時刻 + PEER_CHAT_TTL_MS で、元の PC は過ぎた頼みを捨てる。
 */
export type PeerChatRequest = { v: 1; askId: string; expiresAt: number; sessionId: string; op: PeerChatOp };

/**
 * 断りの理由。
 * host-error は、元の PC の中の想定外の失敗である（つながっていないことを示す offline とは別）。
 * account-unavailable は、switch-account の名前のアカウントが元の PC に無いか、ログインしていないとき。
 * 画面は「他の PC で問題が起きた」と出し、つながっていないとは出さない。
 * code-rejected は、ログインのコードが受け付けられなかったとき（古い見る側は読めずに host-error と同じ扱いになる）。
 */
export const PEER_CHAT_REFUSALS = ['offline', 'refused-by-setting', 'not-claude', 'session-unknown', 'expired', 'already-answered', 'ask-mismatch', 'resume-failed', 'queue-expired', 'too-large', 'rate', 'host-error', 'account-unavailable', 'code-rejected'] as const;
export type PeerChatRefusal = (typeof PEER_CHAT_REFUSALS)[number];

/**
 * files の答えの 1 件。
 * スマホの files の答え（MobileReply）と同じ形。
 */
export type PeerChatFile = { path: string; changed: boolean };

/**
 * commands の答えの 1 件。
 * 新しいセッションの欄の候補（PromptCommandDto）と同じ形で、説明は元の PC が PEER_CHAT_COMMAND_DESCRIPTION_MAX 字で切る。
 * kind はスキルかコマンドかの印で、スマホの会話のページが候補を分けて並べるのに使う。印の無い古い PC の答えもあるので任意。
 */
export type PeerChatCommand = PromptCommandDto & { kind?: 'skill' | 'command' };

/**
 * 目次の 1 行（ターン = 利用者の指示の項目）。
 * uuid はその指示の項目の uuid（older の from にそのまま使える）。
 * text は指示の 1 行目（PEER_CHAT_TURN_TEXT_MAX_BYTES で切る）、tools は次の指示までのツールの呼び出しの数。
 */
export type PeerChatTurn = { uuid: string; at: number; text: string; tools: number };
/** turns の答え。rows は古い順、total は会話の全ターンの数、more は予算で落とした古い行があること。 */
export type PeerChatTurns = { rows: PeerChatTurn[]; total: number; more: boolean };
/** older の答え。items は古い順、more は予算で入りきらなかった分が範囲に残っていること。 */
export type PeerChatOlder = { items: PeerChatItem[]; more: boolean };
/** 目次の 1 行の text の上限（UTF-8 のバイト）。 */
export const PEER_CHAT_TURN_TEXT_MAX_BYTES = 200;

export type PeerChatReply = { ok: true; state?: PeerChatState; queueId?: string; files?: PeerChatFile[]; commands?: PeerChatCommand[]; older?: PeerChatOlder; turns?: PeerChatTurns } | { ok: false; reason: PeerChatRefusal };

// ---- 上限 ----

/**
 * 頼みの有効な時間。
 * 作った時刻からこれだけ経った頼みは、元の PC が捨てる（眠っていた PC が起きて、古い文を打たないため）。
 */
export const PEER_CHAT_TTL_MS = 60_000;
/**
 * 2 台の PC の時計のずれとして許す幅。
 * 頼んだ側の時計が進んでいても、expiresAt が now + PEER_CHAT_TTL_MS + この値までなら有効として扱う。
 * 家の PC の時計は数十秒ずれていることがあるので、90 秒にする（5 秒では、ずれた組の頼みが全部 expired になった）。
 * 同じ頼みの再送の覚えは expiresAt にこの値を足した時刻まで残るので、広げても再送の防ぎは変わらない。
 * 頼まれた側の時計が TTL より進んでいる組は、この値では救えない（画面は clock のつながりで時計を直すよう知らせる）。
 */
export const PEER_CHAT_CLOCK_SKEW_MS = 90_000;
/**
 * tail が答えを待たせる時間の上限。
 * Worker は waitMs + 5 秒まで待つ。
 */
export const PEER_CHAT_WAIT_MAX_MS = 20_000;
/**
 * send、resume-send の頼みが waitMs を持たないときに、元の PC が使う待ちの長さ。
 * Worker は頼み主の waitMs + 5 秒まで待つ。
 * 頼み主の send の待ち（10 秒）と同じ値にして、持たない頼みでも、Worker の待ちより先に諦める。
 * 頼み主は自分の待ちを waitMs で載せる。
 */
export const PEER_CHAT_SEND_WAIT_DEFAULT_MS = 10_000;
/** send、resume-send、answer の text の上限（UTF-8 のバイト数）。 */
export const PEER_CHAT_TEXT_MAX_BYTES = 32 * 1024;
/**
 * 1 回に付けられる画像の数。
 * スマホの起動と同じ。
 */
export const PEER_CHAT_IMAGES_MAX = MOBILE_IMAGES_PER_LAUNCH;
/** 1 回の answer に載せるキーの数と、キー 1 つの長さ。 */
export const PEER_CHAT_KEYS_MAX = 32;
export const PEER_CHAT_KEY_MAX_CHARS = 64;
/** files の問い合わせの長さ（文字数）。 */
export const PEER_CHAT_QUERY_MAX_CHARS = 512;
/** 確認の見出し（header）の上限。選択肢の説明（description）と同じ 512 バイトで、越えたら欄ごと落とす。 */
export const PEER_CHAT_ASK_HEADER_MAX_BYTES = 512;
/** commands の答えに載せる候補の数と、説明 1 件の長さ（文字数）。スマホの / の候補と同じ。 */
export const PEER_CHAT_COMMANDS_MAX = 200;
export const PEER_CHAT_COMMAND_DESCRIPTION_MAX = 120;
/**
 * commands の答えの JSON のバイト数の上限。
 * 封（gzip しない、base64url で 4/3 倍）が PEER_CHAT_REPLY_SEALED_MAX（64 KiB）に収まるよう、余裕を見て決める。元の PC は超える分を後ろから落とす。
 */
export const PEER_CHAT_COMMANDS_BYTES_MAX = 40_000;
/** switch-account の account（アカウントの名前）の長さの上限。 */
export const PEER_CHAT_ACCOUNT_MAX_CHARS = 200;
/** ID の欄（askId、sessionId、uuid、queueId）の長さ（文字数）。 */
export const PEER_CHAT_ID_MAX_CHARS = 256;
/**
 * 頼みの封の文字数の上限。
 * Worker の本文の上限（96 KiB）から、{ to, sealed, epoch, waitMs } の枠の分を引いて余裕を残した値である。
 * 本文は PEER_CHAT_TEXT_MAX_BYTES（32 KiB）までなので、gzip の効かない最悪の並びでも base64url で 44 KB ほどに収まる。
 * 封じる側は、この長さでも念のため断る（ほかの欄が増えたときの安全網）。
 */
export const PEER_CHAT_SEALED_MAX = 80_000;
/**
 * 答えの封の文字数の上限。
 * Worker が返せる答えの上限（MOBILE_REPLY_MAX_BYTES）と同じ。
 */
export const PEER_CHAT_REPLY_SEALED_MAX = MOBILE_REPLY_MAX_BYTES;

/** 頼みを作る時刻から expiresAt を決める。 */
export const peerChatExpiresAt = (now: number): number => now + PEER_CHAT_TTL_MS;

// ---- AAD ----

const ids = (r: PeerRoute): [string, string, string] => [r.from, r.to, r.requestId];

/**
 * 頼みの AAD。
 * route.requestId は頼みの askId と同じ値を渡す。
 */
export const aadPeerChat = (epoch: number, r: PeerRoute): string => JSON.stringify(['peer-chat', epoch, ...ids(r)]);
/**
 * 答えの AAD。
 * 向きは頼みと同じ route を渡す。
 */
export const aadPeerChatReply = (epoch: number, r: PeerRoute): string => JSON.stringify(['peer-chat-reply', epoch, ...ids(r)]);

// ---- 形の検査 ----

const isStr = (v: unknown): v is string => typeof v === 'string';
const isId = (v: unknown): v is string => isStr(v) && v.length > 0 && v.length <= PEER_CHAT_ID_MAX_CHARS;
/** スマホの画像の置き場の ID（Worker の /m/blobs の依頼の ID と同じ形。64 字まで、R2 の鍵に入れてよい形）。 */
const PEER_CHAT_BLOB_ID_MAX_CHARS = 64;
const isBlobId = (v: unknown): v is string => isStr(v) && v.length <= PEER_CHAT_BLOB_ID_MAX_CHARS && isSafeKeyId(v);
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isNat = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const optStr = (v: unknown): boolean => v === undefined || isStr(v);
const MIMES: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/webp']);
const REFUSALS: ReadonlySet<string> = new Set(PEER_CHAT_REFUSALS);
const COMMAND_SOURCES: ReadonlySet<string> = new Set<PromptCommandSource>(['project', 'user', 'plugin', 'builtin']);
const KINDS: ReadonlySet<string> = new Set(PEER_CHAT_ITEM_KINDS);
const STATUSES: ReadonlySet<string> = new Set(PEER_CHAT_STATUSES);
const encoder = new TextEncoder();
const byteLength = (s: string): number => encoder.encode(s).length;

function readImages(v: unknown): PeerBlobRef[] | null {
  if (!Array.isArray(v) || v.length > PEER_CHAT_IMAGES_MAX) return null;
  const out: PeerBlobRef[] = [];
  for (const r of v) {
    if (!isObj(r) || !isNat(r.n) || r.n >= PEER_CHAT_IMAGES_MAX || !isStr(r.mime) || !MIMES.has(r.mime) || !isNat(r.bytes)) return null;
    out.push({ n: r.n, mime: r.mime as PeerBlobRef['mime'], bytes: r.bytes });
  }
  return out;
}

function readOp(v: unknown): PeerChatOp | null {
  if (!isObj(v) || !isStr(v.t)) return null;
  switch (v.t) {
    case 'tail':
      if (!(v.after === null || isId(v.after)) || !isNat(v.waitMs) || v.waitMs > PEER_CHAT_WAIT_MAX_MS) return null;
      return { t: 'tail', after: v.after as string | null, waitMs: v.waitMs };
    case 'older':
      if (!(v.before === null || isId(v.before)) || !(v.from === undefined || isId(v.from)) || (v.before === null && v.from === undefined)) return null;
      return v.from === undefined ? { t: 'older', before: v.before as string | null } : { t: 'older', before: v.before as string | null, from: v.from };
    case 'turns':
      if (!(v.before === undefined || isId(v.before))) return null;
      return v.before === undefined ? { t: 'turns' } : { t: 'turns', before: v.before };
    case 'send':
    case 'resume-send': {
      const images = readImages(v.images);
      if (!isStr(v.text) || !images) return null;
      if (v.waitMs !== undefined && (!isNat(v.waitMs) || v.waitMs > PEER_CHAT_WAIT_MAX_MS)) return null;
      if (v.blobId !== undefined && !isBlobId(v.blobId)) return null;
      const out: Extract<PeerChatOp, { t: 'send' | 'resume-send' }> = v.waitMs === undefined ? { t: v.t, text: v.text, images } : { t: v.t, text: v.text, images, waitMs: v.waitMs };
      if (v.blobId !== undefined) out.blobId = v.blobId;
      return out;
    }
    case 'answer': {
      if (!isId(v.askId) || !Array.isArray(v.keys) || v.keys.length > PEER_CHAT_KEYS_MAX || !optStr(v.text)) return null;
      if (!v.keys.every((k) => isStr(k) && k.length > 0 && k.length <= PEER_CHAT_KEY_MAX_CHARS)) return null;
      const out: PeerChatOp = { t: 'answer', askId: v.askId, keys: [...(v.keys as string[])] };
      if (v.text !== undefined) out.text = v.text as string;
      return out;
    }
    case 'interrupt':
      return { t: 'interrupt' };
    case 'cancel':
      return isId(v.queueId) ? { t: 'cancel', queueId: v.queueId } : null;
    case 'rush':
      return isId(v.queueId) ? { t: 'rush', queueId: v.queueId } : null;
    case 'files':
      return isStr(v.query) && v.query.length <= PEER_CHAT_QUERY_MAX_CHARS ? { t: 'files', query: v.query } : null;
    case 'commands':
      return { t: 'commands' };
    case 'switch-account':
      return isStr(v.account) && v.account.length > 0 && v.account.length <= PEER_CHAT_ACCOUNT_MAX_CHARS ? { t: 'switch-account', account: v.account } : null;
    case 'stop':
      return { t: 'stop' };
    default:
      return null;
  }
}

/**
 * 頼みの形を検べ、知らない欄を捨てたコピーを返す。
 * 形が違えば null。
 * 期限と大きさは見ない（checkPeerChatRequest）。
 */
export function parsePeerChatRequest(v: unknown): PeerChatRequest | null {
  if (!isObj(v) || v.v !== 1 || !isId(v.askId) || !isTime(v.expiresAt) || !isId(v.sessionId)) return null;
  const op = readOp(v.op);
  return op ? { v: 1, askId: v.askId, expiresAt: v.expiresAt, sessionId: v.sessionId, op } : null;
}

/** 頼みの op に入る text（send、resume-send、answer）。 */
function textOf(op: PeerChatOp): string {
  return op.t === 'send' || op.t === 'resume-send' ? op.text : op.t === 'answer' ? (op.text ?? '') : '';
}

/**
 * 開いた頼みの期限と大きさを検べる（元の PC が呼ぶ）。
 * 期限切れは expired、本文が上限を超えれば too-large（PeerChatRefusal の文字列）で断る。
 * 期限が遠い未来の頼み（now + PEER_CHAT_TTL_MS + PEER_CHAT_CLOCK_SKEW_MS より先）も expired で断る。
 * 期限を遠くへ書いた頼みが、いつまでも有効になるのを防ぐためである。
 * now は元の PC の時計。
 * 形の検査は parsePeerChatRequest（openPeerChat が済ませている）。
 */
export function checkPeerChatRequest(req: PeerChatRequest, now: number): { ok: true } | { ok: false; reason: 'expired' | 'too-large' } {
  if (now > req.expiresAt || req.expiresAt > now + PEER_CHAT_TTL_MS + PEER_CHAT_CLOCK_SKEW_MS) return { ok: false, reason: 'expired' };
  if (byteLength(textOf(req.op)) > PEER_CHAT_TEXT_MAX_BYTES) return { ok: false, reason: 'too-large' };
  return { ok: true };
}

/** ログインの URL として読む形。https で、claude.ai か anthropic.com（とその下）のホストだけ。 */
export function loginUrlValid(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 2048 || /[\s\x00-\x1f]/.test(v)) return false;
  let u: URL;
  try { u = new URL(v); } catch { return false; }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.port !== '') return false;
  const h = u.hostname.toLowerCase();
  return ['claude.ai', 'anthropic.com'].some((d) => h === d || h.endsWith(`.${d}`));
}

const isDevice = (v: unknown): v is PeerChatDevice => isObj(v) && isStr(v.deviceId) && isStr(v.deviceName);

function readAsk(v: unknown): PeerChatAsk | null {
  if (!isObj(v) || !isStr(v.askId) || (v.kind !== 'permission' && v.kind !== 'question') || !optStr(v.tool) || !optStr(v.input)) return null;
  if (!Array.isArray(v.options) || !v.options.every((o) => isObj(o) && isStr(o.key) && isStr(o.label))) return null;
  const options = (v.options as { key: string; label: string; description?: unknown }[]).map((o) => (typeof o.description === 'string' && o.description !== '' ? { key: o.key, label: o.label, description: o.description } : { key: o.key, label: o.label }));
  if (typeof v.multi !== 'boolean' || typeof v.allowText !== 'boolean') return null;
  // 印は false のときだけ意味を持つ。true は印の無いのと同じ（読み捨てる）。型の違うものは断る。
  if (v.answerable !== undefined && typeof v.answerable !== 'boolean') return null;
  if (!optStr(v.replaces)) return null;
  const a = v.answered;
  if (a !== undefined && !(isObj(a) && isDevice(a.by) && isStr(a.label) && isTime(a.at))) return null;
  const out: PeerChatAsk = { askId: v.askId, kind: v.kind, options, multi: v.multi, allowText: v.allowText };
  if (v.tool !== undefined) out.tool = v.tool as string;
  if (v.input !== undefined) out.input = v.input as string;
  if (isStr(v.title) && v.title !== '') out.title = v.title;
  if (v.answerable === false) out.answerable = false;
  if (v.replaces !== undefined) out.replaces = v.replaces as string;
  if (isStr(v.screen) && v.screen !== '') out.screen = v.screen;
  if (loginUrlValid(v.loginUrl)) out.loginUrl = v.loginUrl;
  // 足した欄は、形の違うものを欄ごと落とす（確認は捨てない）。
  if (v.secret === true) out.secret = true;
  if (isStr(v.header) && v.header !== '' && byteLength(v.header) <= PEER_CHAT_ASK_HEADER_MAX_BYTES) out.header = v.header;
  if (v.textKind === 'number' || v.textKind === 'integer') {
    out.textKind = v.textKind;
    if (typeof v.min === 'number' && Number.isFinite(v.min)) out.min = v.min;
    if (typeof v.max === 'number' && Number.isFinite(v.max)) out.max = v.max;
  }
  // タブの印は見せるためだけのもの。形の違うものは断らずに読み捨てる。
  const st = v.step;
  if (isObj(st) && Number.isInteger(st.index) && Number.isInteger(st.total) && (st.index as number) >= 1 && (st.index as number) <= (st.total as number) && (st.submit === undefined || st.submit === true)) {
    out.step = { index: st.index as number, total: st.total as number, ...(st.submit === true ? { submit: true as const } : {}) };
  }
  if (a !== undefined) {
    const x = a as { by: PeerChatDevice; label: string; at: number };
    out.answered = { by: { deviceId: x.by.deviceId, deviceName: x.by.deviceName }, label: x.label, at: x.at };
  }
  return out;
}

function readItem(v: unknown): PeerChatItem | null {
  if (!isObj(v) || !isStr(v.uuid) || !isTime(v.at) || !isStr(v.kind) || !KINDS.has(v.kind) || !isStr(v.text)) return null;
  const out: PeerChatItem = { uuid: v.uuid, at: v.at, kind: v.kind as PeerChatItemKind, text: v.text };
  if (v.from !== undefined) {
    if (!isDevice(v.from)) return null;
    out.from = { deviceId: v.from.deviceId, deviceName: v.from.deviceName };
  }
  if (v.tool !== undefined) {
    const t = v.tool;
    if (!isObj(t) || !isStr(t.name) || !isStr(t.summary) || typeof t.ok !== 'boolean') return null;
    out.tool = { name: t.name, summary: t.summary, ok: t.ok };
  }
  if (v.ask !== undefined) {
    const a = readAsk(v.ask);
    if (!a) return null;
    out.ask = a;
  }
  return out;
}

function readQueued(v: unknown): PeerChatQueued | null {
  if (!isObj(v) || !isStr(v.queueId) || !isDevice(v.from) || !isStr(v.text) || !isNat(v.images) || !isTime(v.at)) return null;
  if (v.state !== 'waiting' && v.state !== 'delivering') return null;
  return { queueId: v.queueId, from: { deviceId: v.from.deviceId, deviceName: v.from.deviceName }, text: v.text, images: v.images, at: v.at, state: v.state };
}

const nullOr = (f: (x: unknown) => boolean) => (v: unknown): boolean => v === null || f(v);
const isAgentDto = (a: unknown): boolean => isObj(a) && isStr(a.agentId) && isStr(a.title) && (a.state === 'running' || a.state === 'done' || a.state === 'error')
  && nullOr(isTime)(a.startedAt) && nullOr(isTime)(a.lastAt) && nullOr(isStr)(a.report) && nullOr(isStr)(a.endNote) && typeof a.linked === 'boolean'
  && nullOr((l) => isObj(l) && isStr(l.text) && typeof l.mono === 'boolean' && isStr(l.kind) && typeof l.isError === 'boolean')(a.last);
const isDigest = (d: unknown): d is LiveDigestDto => isObj(d) && isStr(d.sessionId) && nullOr(isTime)(d.turnStartSeq)
  && nullOr((i) => isObj(i) && isStr(i.text) && isTime(i.at) && isNat(i.stepsSince) && typeof i.inThisTurn === 'boolean')(d.intent)
  && Array.isArray(d.agents) && d.agents.every(isAgentDto);
const isCardEvent = (e: unknown): e is PeerChatCardEvent => {
  if (!isObj(e) || !isTime(e.seq) || !(e.ts === undefined || isTime(e.ts))) return false;
  if (e.kind === 'user') return isStr(e.text);
  if (e.kind === 'tool_call') return isStr(e.toolId) && isStr(e.name) && isObj(e.input) && Object.values(e.input).every(isStr);
  return e.kind === 'tool_result' && isStr(e.toolId) && typeof e.isError === 'boolean';
};

/**
 * カードの材料の形を検べる。
 * 形が違えば null（カードだけを捨てる。状態の残りは読む。新旧の版が混ざっても会話の画面を壊さないため）。
 */
function readCard(v: unknown): PeerChatCard | null {
  if (!isObj(v) || !(v.aside === null || (isObj(v.aside) && typeof v.aside.shell === 'boolean' && isNat(v.aside.agents)))) return null;
  if (!isDigest(v.digest) || !isTime(v.turnFrom) || !Array.isArray(v.events) || !v.events.every(isCardEvent)) return null;
  if (!(v.droppedCalls === undefined || isNat(v.droppedCalls)) || !isNat(v.artifacts) || typeof v.hints !== 'boolean') return null;
  if (!(v.waitingFor === null || v.waitingFor === 'permission' || v.waitingFor === 'question' || v.waitingFor === 'other')) return null;
  const p = v.permission;
  if (!(p === null || (isObj(p) && isStr(p.tool) && isStr(p.input) && (p.description === null || isStr(p.description))))) return null;
  const l = v.limit;
  if (!(l === null || (isObj(l) && (l.kind === 'five_hour' || l.kind === 'weekly' || l.kind === 'other') && isTime(l.resetsAt) && typeof l.auto === 'boolean' && typeof l.reset === 'boolean'))) return null;
  const a = v.activity;
  if (!(a === null || (isObj(a) && isStr(a.tool) && isStr(a.summary) && (a.question === null || isStr(a.question))))) return null;
  const out = v as unknown as PeerChatCard;
  // 知らない欄は捨てたコピーを返す。
  return {
    aside: out.aside === null ? null : { shell: out.aside.shell, agents: out.aside.agents },
    digest: { sessionId: out.digest.sessionId, turnStartSeq: out.digest.turnStartSeq, intent: out.digest.intent, agents: out.digest.agents },
    turnFrom: out.turnFrom, events: out.events, ...(out.droppedCalls !== undefined ? { droppedCalls: out.droppedCalls } : {}),
    waitingFor: out.waitingFor, permission: out.permission, limit: out.limit, activity: out.activity, artifacts: out.artifacts, hints: out.hints,
  };
}

/** 状態のカードの材料を読む。付いていなければ undefined、形が違えば null（カードだけ捨てる）。 */
export function parsePeerChatCard(v: unknown): PeerChatCard | null {
  return readCard(v);
}

function readState(v: unknown): PeerChatState | null {
  if (!isObj(v) || !isStr(v.sessionId) || !isStr(v.status) || !STATUSES.has(v.status)) return null;
  if (!Array.isArray(v.items) || !Array.isArray(v.queued) || !(v.cursor === null || isStr(v.cursor)) || typeof v.truncated !== 'boolean') return null;
  const items = v.items.map(readItem);
  const queued = v.queued.map(readQueued);
  if (items.some((i) => !i) || queued.some((q) => !q)) return null;
  const out: PeerChatState = { sessionId: v.sessionId, status: v.status as PeerChatStatus, items: items as PeerChatItem[], queued: queued as PeerChatQueued[], cursor: v.cursor, truncated: v.truncated };
  if (v.gone !== undefined) {
    if (!Array.isArray(v.gone) || !v.gone.every((g) => isObj(g) && isStr(g.queueId) && (g.reason === 'queue-expired' || g.reason === 'session-unknown'))) return null;
    out.gone = (v.gone as PeerChatGone[]).map((g) => ({ queueId: g.queueId, reason: g.reason }));
  }
  if (v.hostId !== undefined) {
    if (!isStr(v.hostId)) return null;
    out.hostId = v.hostId;
  }
  if (v.turnCount !== undefined) {
    if (!isNat(v.turnCount)) return null;
    out.turnCount = v.turnCount;
  }
  // 会話のアカウントの名前は顔に出すだけなので、形が違えば欄だけ捨てる（状態ごと捨てない）。
  if (isStr(v.account) && v.account.length > 0 && v.account.length <= PEER_CHAT_ACCOUNT_MAX_CHARS) out.account = v.account;
  if (v.card !== undefined) {
    const c = readCard(v.card);
    if (c) out.card = c;
  }
  return out;
}

/**
 * 答えの形を検べ、知らない欄を捨てたコピーを返す。
 * 形が違う、知らない断りの理由は null。
 */
export function parsePeerChatReply(v: unknown): PeerChatReply | null {
  if (!isObj(v)) return null;
  if (v.ok === false) return isStr(v.reason) && REFUSALS.has(v.reason) ? { ok: false, reason: v.reason as PeerChatRefusal } : null;
  if (v.ok !== true) return null;
  const out: { ok: true; state?: PeerChatState; queueId?: string; files?: PeerChatFile[]; commands?: PeerChatCommand[]; older?: PeerChatOlder; turns?: PeerChatTurns } = { ok: true };
  if (v.state !== undefined) {
    const s = readState(v.state);
    if (!s) return null;
    out.state = s;
  }
  if (v.queueId !== undefined) {
    if (!isStr(v.queueId)) return null;
    out.queueId = v.queueId;
  }
  if (v.files !== undefined) {
    if (!Array.isArray(v.files) || !v.files.every((f) => isObj(f) && isStr(f.path) && typeof f.changed === 'boolean')) return null;
    out.files = (v.files as PeerChatFile[]).map((f) => ({ path: f.path, changed: f.changed }));
  }
  if (v.commands !== undefined) {
    if (!Array.isArray(v.commands)) return null;
    const cmds: PeerChatCommand[] = [];
    for (const c of v.commands) {
      if (!isObj(c) || !isStr(c.name) || !isStr(c.description) || !(c.argumentHint === null || isStr(c.argumentHint)) || !isStr(c.source) || !COMMAND_SOURCES.has(c.source) || typeof c.uses !== 'number' || !Number.isFinite(c.uses)) return null;
      const kind: Pick<PeerChatCommand, 'kind'> = c.kind === 'skill' || c.kind === 'command' ? { kind: c.kind } : {};
      cmds.push({ name: c.name, description: c.description, argumentHint: c.argumentHint, source: c.source as PromptCommandSource, uses: c.uses, ...kind });
    }
    out.commands = cmds;
  }
  if (v.older !== undefined) {
    if (!isObj(v.older) || !Array.isArray(v.older.items) || typeof v.older.more !== 'boolean') return null;
    const items = v.older.items.map(readItem);
    if (items.some((i) => !i)) return null;
    out.older = { items: items as PeerChatItem[], more: v.older.more };
  }
  if (v.turns !== undefined) {
    const t = v.turns;
    if (!isObj(t) || !Array.isArray(t.rows) || !isNat(t.total) || typeof t.more !== 'boolean') return null;
    if (!t.rows.every((r) => isObj(r) && isStr(r.uuid) && isTime(r.at) && isStr(r.text) && isNat(r.tools))) return null;
    out.turns = { rows: (t.rows as PeerChatTurn[]).map((r) => ({ uuid: r.uuid, at: r.at, text: r.text, tools: r.tools })), total: t.total, more: t.more };
  }
  return out;
}

// ---- 封 ----

function checkRoute(r: PeerRoute): void {
  if (!r || !isStr(r.requestId) || !isStr(r.from) || !isStr(r.to) || !r.requestId || !r.from || !r.to) throw new TypeError('頼みの宛先の形が違います');
}

/**
 * 会話の頼みを今の世代の鍵で封じる（見る側の PC が呼ぶ）。
 * route.requestId は req.askId と同じ値にする。
 * 形が違う、封が PEER_CHAT_SEALED_MAX を超えるときは TypeError を投げる。
 */
export async function sealPeerChat(ring: PeerKeyring, route: PeerRoute, req: PeerChatRequest): Promise<string> {
  checkRoute(route);
  const v = parsePeerChatRequest(req);
  if (!v) throw new TypeError('頼みの形が違います');
  if (v.askId !== route.requestId) throw new TypeError('頼みの askId が宛先の requestId と違います');
  if (byteLength(textOf(v.op)) > PEER_CHAT_TEXT_MAX_BYTES) throw new TypeError('頼みの本文が大きすぎます');
  const sealed = await sealPeerPayload(ring, (e) => aadPeerChat(e, route), v);
  if (sealed.length > PEER_CHAT_SEALED_MAX) throw new TypeError('頼みの封が大きすぎます');
  return sealed;
}

/**
 * 会話の頼みを開く（元の PC が呼ぶ）。
 * 鍵、AAD、中身の形、askId と requestId の食い違いのどれでも E2eOpenError を投げる。
 * 世代の鍵が無いときは PeerUnknownEpochError（E2eOpenError の仲間）。
 * 期限と大きさは開けた後に checkPeerChatRequest で検べる。
 */
export async function openPeerChat(ring: PeerKeyring, route: PeerRoute, sealed: string): Promise<PeerChatRequest> {
  const v = parsePeerChatRequest(await openPeerPayload(ring, (e) => aadPeerChat(e, route), sealed));
  if (!v || v.askId !== route.requestId) throw new E2eOpenError();
  return v;
}

/**
 * 会話の答えを封じる（元の PC が呼ぶ）。
 * route は頼みと同じ値を渡す。
 * 形が違う、封が PEER_CHAT_REPLY_SEALED_MAX を超えるときは TypeError。
 */
export async function sealPeerChatReply(ring: PeerKeyring, route: PeerRoute, reply: PeerChatReply): Promise<string> {
  checkRoute(route);
  const v = parsePeerChatReply(reply);
  if (!v) throw new TypeError('答えの形が違います');
  const sealed = await sealPeerPayload(ring, (e) => aadPeerChatReply(e, route), v);
  if (sealed.length > PEER_CHAT_REPLY_SEALED_MAX) throw new TypeError('答えの封が大きすぎます');
  return sealed;
}

/** 会話の答えを開く（見る側の PC が呼ぶ）。 */
export async function openPeerChatReply(ring: PeerKeyring, route: PeerRoute, sealed: string): Promise<PeerChatReply> {
  const v = parsePeerChatReply(await openPeerPayload(ring, (e) => aadPeerChatReply(e, route), sealed));
  if (!v) throw new E2eOpenError();
  return v;
}

/**
 * 常時接続の枠（Worker の Durable Object と PC の間）。中身の sealed は封のまま運び、Worker は開かない。
 * 頼まれた PC に到着する枠。
 * id は頼みの askId（封の AAD の ask_id と同じ値）、from は頼んだ PC の端末 ID、epoch は封の世代である。
 * PC は from と id から route（{ requestId: id, from, to: 自分 }）を組んで開く。
 */
export type PeerChatBellAsk = { t: 'chat'; id: string; from: string; epoch: number; sealed: string };
/**
 * 頼まれた PC が返す枠。
 * id と from は到着した枠のものをそのまま返す。
 * Durable Object は、この 2 つが待ちの鍵と合い、送ってきた WebSocket が宛先の PC のものであるときだけ答えにする。
 */
export type PeerChatBellReply = { t: 'chat-reply'; id: string; from: string; sealed: string };
/** POST /peer/ask の本文。askId は頼む側が振り、封の AAD の ask_id と同じ値にする。 */
export type PeerAskIn = { askId: string; to: string; sealed: string; epoch: number; waitMs: number };
/** POST /peer/ask の断り。offline はすぐ、duplicate は同じ askId が待っているとき、rate は 1 分 120 回を超えたときである。 */
export type PeerAskRefusal = { error: string; reason: 'offline' | 'duplicate' | 'rate' };

// ---- 画像の封（PC どうし） ----

/**
 * 封をした画像（sealPeerChatBlob の戻り）が、元の画像より増える分（バイト）。
 * 世代 4 バイト、IV 12 バイト、タグ 16 バイトである（スマホの封は世代が無く 28 バイト）。
 */
export const PEER_CHAT_BLOB_OVERHEAD_BYTES = 4 + 12 + 16;
/** 封をした画像 1 枚の大きさの上限。Worker の PUT /peer/blobs の上限と、元の PC の取り込みの上限に使う。 */
export const PEER_CHAT_BLOB_MAX_BYTES = MOBILE_IMAGE_MAX_BYTES + PEER_CHAT_BLOB_OVERHEAD_BYTES;

/**
 * 画像 1 枚の AAD（AES-GCM の additionalData、UTF-8）。
 * 形は JSON 配列の文字列 `["peer-chat-blob", 世代, 頼み主の端末 ID, 頼まれた端末 ID, askId, 画像の番号]` である。
 * 世代は封の頭の 4 バイトと同じ整数、端末 ID は route.from と route.to、askId は route.requestId、番号は 0 から始まる整数（数字のまま、文字列にしない）。
 * 頼みの AAD（`["peer-chat", ...]`）とは頭の印が違うので、頼みの封を画像として開くことはできない。
 * 見る側の PC は、封じるときに sealPeerChatBlob を使う（AAD を自分で組まない）。
 */
export const aadPeerChatBlob = (epoch: number, r: PeerRoute, n: number): string => JSON.stringify(['peer-chat-blob', epoch, ...ids(r), n]);

/**
 * 画像のバイト列を今の世代の鍵で封じる（見る側の PC が呼び、PUT /peer/blobs/:askId/:n に置く）。
 * 戻りは 4 バイトの世代（大きい桁から）に、封じたバイト列（IV、暗号文、タグ）を続けたもの。
 * 画像の封は文字列でなく生のバイト列なので、世代は頭に 4 バイトで持つ。
 */
export async function sealPeerChatBlob(ring: PeerKeyring, route: PeerRoute, n: number, bytes: Uint8Array): Promise<Uint8Array> {
  checkRoute(route);
  if (!isNat(n) || n >= PEER_CHAT_IMAGES_MAX) throw new TypeError('画像の番号の形が違います');
  const keys = ring.current();
  const body = await sealBytes(keys.peer, aadPeerChatBlob(keys.epoch, route, n), bytes);
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, keys.epoch, false);
  out.set(body, 4);
  return out;
}

/**
 * 画像の封を開く（元の PC が呼ぶ）。
 * 封が名乗る世代の鍵で開く。鍵、AAD、中身のどれが違っても E2eOpenError、世代の鍵が無ければ PeerUnknownEpochError を投げる。
 */
export async function openPeerChatBlob(ring: PeerKeyring, route: PeerRoute, n: number, sealed: Uint8Array): Promise<Uint8Array> {
  if (sealed.length < 4) throw new E2eOpenError();
  const epoch = new DataView(sealed.buffer, sealed.byteOffset, sealed.byteLength).getUint32(0, false);
  const keys = ring.at(epoch);
  if (!keys) throw new PeerUnknownEpochError(epoch);
  try {
    return await openBytes(keys.peer, aadPeerChatBlob(epoch, route, n), sealed.subarray(4));
  } catch {
    throw new E2eOpenError();
  }
}

// ---- 見る側の画面へ ----

/**
 * 画面が見る前に、見る側の PC が断る理由。
 * not-remote はこの PC の会話（他の PC が無い）、device-unknown は他の PC が名簿に無い、
 * device-outdated は他の PC の hangar がこの機能の版に達しない、worker-outdated はクラウドの Worker の版が足りない、
 * no-link は同期に参加していない、unreachable は Worker に到達できなかった、image-missing は添えた画像が読めない、
 * too-many は同時に見られる会話の数の上限（接続ごと、全体）を超えた。
 * 画面は、これらのときは読み取り専用のトランスクリプトのままにする。
 */
export const PEER_CHAT_VIEW_REFUSALS = ['not-remote', 'not-claude', 'session-unknown', 'device-unknown', 'device-outdated', 'worker-outdated', 'no-link', 'unreachable', 'image-missing', 'too-many'] as const;
export type PeerChatViewRefusal = (typeof PEER_CHAT_VIEW_REFUSALS)[number];
/**
 * 画面に返す理由。
 * 元の PC の断り（PeerChatRefusal）と、見る側が断る理由（PeerChatViewRefusal）を合わせたもの。
 */
export type PeerChatReason = PeerChatRefusal | PeerChatViewRefusal;

/**
 * 他の PC とのつながり。
 * offline は常時接続がつながっていない（または到達しない）。
 * host-error は、つながっているが元の PC の中で想定外の失敗が続いている（監視は間を空けて頼み直している）。
 * 画面は「PC がつながらない」ではなく「いまは届かない、頼み直します」と読ませる。
 * clock は、つながっているが、2 台の時計がずれていて、元の PC が頼みを期限切れと断っている（tail が expired で返る）。
 * 画面は「時計を合わせてください」と読ませる。監視は間を空けて頼み直す。
 */
export type PeerChatLink = 'online' | 'offline' | 'host-error' | 'clock';

/**
 * 見ている会話の更新（WebSocket の peerChat.update、GET /api/sessions/:id/peer-chat の update）。
 * items は uuid で重ね書きする（同じ uuid は置き換え、新しい uuid は末尾に足す）。
 * 許可と質問は、答えが付いたときに同じ uuid で到着する。
 * replace が真のときは、ローカルのコピーを捨てて items で差し替える（元の PC が truncated を返した、またはこの側の覚えが溢れた）。
 * status と queued は、そのときの全体である（差分ではない）。
 * つながっていない間は、最後に知った値のまま link だけが offline になる。
 * reason があるときは、この会話を見続けられない（監視は止まっている）。
 */
export type PeerChatUpdate = {
  sessionId: string;
  link: PeerChatLink;
  replace: boolean;
  status: PeerChatStatus | null;
  items: PeerChatItem[];
  queued: PeerChatQueued[];
  cursor: string | null;
  /** 渡せずに消えた保留（今回新しく分かったもの。GET では数分以内のもの全部）。画面は queueId で重ねず、文を入力欄に戻す。 */
  gone?: PeerChatGone[];
  /** 現在のカードの材料（PeerChatState.card）。そのときの全体で、無ければカードは無い。 */
  card?: PeerChatCard;
  reason?: PeerChatReason;
  /** 元の PC が知らせた全ターンの数。変わったときだけ目次を頼み直す。古い接続先は付かない。 */
  turnCount?: number;
  /** 元の PC での会話のアカウントの名前（PeerChatState.account）。古い接続先と Claude でない会話は付かない。 */
  account?: string;
};

/** 他の PC。 */
export type PeerChatTargetDto = { deviceId: string; deviceName: string };

/**
 * GET /api/sessions/:id/peer-chat の答え。
 * startedAfter は、この監視が元の PC から取り始めた位置（after）。
 * ローカルのコピーの続きなら、update.items はコピーの後ろの項目である。
 * 監視がすでに動いていれば、動き始めてから貯めた項目の全部が update.items に入る。
 */
export type PeerChatViewDto = { ok: true; device: PeerChatTargetDto; startedAfter: string | null; update: PeerChatUpdate } | { ok: false; reason: PeerChatReason; device?: PeerChatTargetDto };

/**
 * 画面から見る側の PC への WebSocket の知らせ。
 * viewer は画面が振る見ている人の ID（64 字まで）。
 */
export type PeerChatClientMsg =
  | { type: 'peerChat.watch'; sessionId: string; viewer: string; after?: string | null }
  | { type: 'peerChat.unwatch'; sessionId: string; viewer: string }
  /** 古い分と目次を読む（PeerChatReadIn）。答えは同じ req の ServerEvent peerChat.read で、全接続に流れる（viewer と req で受け取る）。 */
  | { type: 'peerChat.read'; sessionId: string; viewer: string; req: string; op: PeerChatReadIn };

/** 古い分と目次の頼み（PeerChatOp の older と turns と同じ形）。 */
export type PeerChatReadIn = Extract<PeerChatOp, { t: 'older' | 'turns' }>;

/** older と turns の頼みの形を検べる（HTTP の ops と WebSocket が使う）。形が違えば null。 */
export function parsePeerChatReadIn(v: unknown): PeerChatReadIn | null {
  const op = readOp(v);
  return op && (op.t === 'older' || op.t === 'turns') ? op : null;
}

/**
 * peerChat.read の答え（ServerEvent）。
 * 接続先が古くてこの頼みを知らないときは、ok が真で older も turns も付かない（無いものとして扱う）。
 */
export type PeerChatReadEvent = { sessionId: string; viewer: string; req: string } & ({ ok: true; older?: PeerChatOlder; turns?: PeerChatTurns } | { ok: false; reason: PeerChatReason });

const VIEWER_RE = /^[A-Za-z0-9._:-]{1,64}$/;
/** viewer の形（HTTP と WebSocket で同じ）。 */
export const isPeerChatViewerId = (v: unknown): v is string => typeof v === 'string' && VIEWER_RE.test(v);

/**
 * 画面からの WebSocket の本文を読む。
 * 形が違えば null。
 */
export function parsePeerChatClientMsg(raw: string): PeerChatClientMsg | null {
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!isObj(v) || !isId(v.sessionId) || !isPeerChatViewerId(v.viewer)) return null;
  if (v.type === 'peerChat.unwatch') return { type: 'peerChat.unwatch', sessionId: v.sessionId, viewer: v.viewer };
  if (v.type === 'peerChat.read') {
    if (!isId(v.req)) return null;
    const op = parsePeerChatReadIn(v.op);
    if (!op) return null;
    return { type: 'peerChat.read', sessionId: v.sessionId, viewer: v.viewer, req: v.req, op };
  }
  if (v.type !== 'peerChat.watch') return null;
  if (v.after !== undefined && v.after !== null && !isId(v.after)) return null;
  return v.after === undefined ? { type: 'peerChat.watch', sessionId: v.sessionId, viewer: v.viewer } : { type: 'peerChat.watch', sessionId: v.sessionId, viewer: v.viewer, after: v.after };
}

/**
 * POST /api/sessions/:id/peer-chat/ops の本文（tail 以外の op）。
 * 画像は、画面が POST /api/drops で置いたファイルの名前か絶対パス（DropDto.path）の並びで渡す。
 */
export type PeerChatOpIn =
  | { t: 'send'; text: string; images?: string[] }
  | { t: 'resume-send'; text: string; images?: string[] }
  | { t: 'answer'; askId: string; keys: string[]; text?: string }
  | { t: 'interrupt' }
  | { t: 'cancel'; queueId: string }
  | { t: 'rush'; queueId: string }
  | { t: 'files'; query: string }
  | { t: 'commands' }
  | { t: 'switch-account'; account: string }
  | PeerChatReadIn;

/**
 * ops の答え。
 * 元の PC の答え（PeerChatReply）に、見る側の断りの理由を足したもの。
 * ok が偽のときは、画面が入力欄に文を戻す。
 */
export type PeerChatOpResult = { ok: true; state?: PeerChatState; queueId?: string; files?: PeerChatFile[]; commands?: PeerChatCommand[]; older?: PeerChatOlder; turns?: PeerChatTurns } | { ok: false; reason: PeerChatReason };

/** 見る側の PC が、監視の 1 周で元の PC に頼む tail の待ち（ミリ秒）。 */
export const PEER_CHAT_TAIL_WAIT_MS = PEER_CHAT_WAIT_MAX_MS;

// ---- 頼みの口（Worker との線） ----

/**
 * POST /peer/ask の結果。
 * Worker の断り（409 の offline と duplicate、429 の rate、413、400、502、504）は例外にせず ok が偽で返す。
 */
export type PeerAskResult = { ok: true; sealed: string } | { ok: false; status: number; reason: 'offline' | 'duplicate' | 'rate' | null };

/** 見る側の PC が使う、会話の問い合わせの口（互換の版 11 の Worker から）。 */
export interface PeerChatApi {
  /**
   * POST /peer/ask。
   * signal を中止すると、待っている要求を切る。
   */
  ask(body: PeerAskIn, signal?: AbortSignal): Promise<PeerAskResult>;
  /**
   * PUT /peer/blobs/:askId/:n?to=。
   * 封じたバイト列をそのまま置く。
   * 失敗は CloudError（status を持つ）で投げる。
   */
  putBlob(askId: string, n: number, to: string, sealed: Uint8Array): Promise<void>;
}
