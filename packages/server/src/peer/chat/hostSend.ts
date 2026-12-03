import fs from 'node:fs';
import { MOBILE_IMAGE_MAX_BYTES, openPeerChatBlob, PEER_CHAT_BLOB_MAX_BYTES, PEER_CHAT_SEND_WAIT_DEFAULT_MS, type PeerBlobRef, type PeerChatDevice, type PeerChatReply, type PeerKeyring } from '@agent-hangar/shared';
import { pruneDrops, saveDrop } from '../../prompt/drops.ts';
import { inputEmptyFor } from './inputBox.ts';
import type { ChatView } from './hostView.ts';
import type { PeerChatHostDeps, PeerChatPhoneImages } from './hostTypes.ts';
import type { PeerQueue } from './queue.ts';

/**
 * send と resume-send（ほかの PC の文を、この PC の入力欄へ送信する道）。
 *
 * どちらもキュー（PeerQueue）を通す。
 * 止まっていて入力欄が空なら、キューがすぐ渡す。
 * 作業中や打ちかけなら、渡せるまでキューに入れる。
 * 画像は、キューに入れる前に Worker から封のまま取り、開いて drops に置く（PC の指示欄の添付と同じ保存先）。
 * 渡すときに、置いたパスを文の末尾に足す。
 * 取れない画像が 1 枚でもあれば、何もキューに入れずに断る。
 *
 * 頼み主は waitMs しか待たない（Worker が 504 を返す）。
 * 画像の取り込みも再開も含めた全体を waitMs に収め、過ぎたら expired で断って何もキューに入れない。
 * 頼み主が諦めたあとでキューに入れると、画面が文を戻したうえで、元の PC でも渡ってしまう（二重になる）。
 */

/**
 * resume-send で、再開した画面が使えるのを待つ長さ。
 * Worker は waitMs + 5 秒まで待つので、PEER_CHAT_WAIT_MAX_MS に収める。
 */
export const RESUME_READY_MS = 15_000;
const READY_STEP_MS = 100;
const IMAGE_EXT: Readonly<Record<PeerBlobRef['mime'], string>> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/**
 * 画像の取り先。
 * PC どうしの頼みは鍵の束（PeerKeyring）で、画像は /peer/blobs/<頼みの askId>/<n> にある。
 * スマホの頼みは PhoneImageRoute で、画像は /m/blobs/<blobId>/<n> にある（互換の版 14）。
 * null は鍵の束も画像の口も無い頼みで、画像が付いていれば断る。
 */
export type PhoneImageRoute = { images: PeerChatPhoneImages | undefined; blobId: string | undefined };
export type ImageSource = PeerKeyring | PhoneImageRoute | null;
const isPhoneRoute = (src: ImageSource): src is PhoneImageRoute => src !== null && 'blobId' in src;

type Refuse = Extract<PeerChatReply, { ok: false }>;
const refuse = (reason: Refuse['reason']): Refuse => ({ ok: false, reason });

export type SendDeps = {
  deps: PeerChatHostDeps;
  queue: PeerQueue;
  view: ChatView;
  /**
   * 次にキューに入れる文の画像のパス。
   * add の直前に入れ、キューの ID を作る newId が pathsByQueue に結び付けて空にする。
   */
  staged: { paths: string[] | null };
  /** キューの ID から、置いた画像のパス（渡すときに文へ足し、消えたときに片付ける）。 */
  pathsByQueue: Map<string, string[]>;
};

function removeFiles(paths: string[]): void {
  for (const f of paths) { try { fs.unlinkSync(f); } catch { /* 無ければよい */ } }
}

/**
 * 画像を取って、開いて、drops に置く。
 * 1 枚でも欠ければ、置いた分を消して null（理由は too-large か expired）。
 */
async function placeImages(s: SendDeps, ring: PeerKeyring, askId: string, from: string, refs: PeerBlobRef[]): Promise<{ paths: string[] } | { reason: 'too-large' | 'expired' }> {
  const { deps } = s;
  const saved: string[] = [];
  const discard = (): void => removeFiles(saved.splice(0));
  try {
    pruneDrops(deps.dropsDir, deps.now());
    for (const r of refs) {
      const sealed = await deps.fetchBlob(askId, from, r.n);
      if (sealed.byteLength > PEER_CHAT_BLOB_MAX_BYTES) { discard(); return { reason: 'too-large' }; }
      const bytes = await openPeerChatBlob(ring, { requestId: askId, from, to: deps.deviceId }, r.n, sealed);
      if (bytes.byteLength > MOBILE_IMAGE_MAX_BYTES) { discard(); return { reason: 'too-large' }; }
      saved.push(saveDrop(deps.dropsDir, `peer-${r.n + 1}.${IMAGE_EXT[r.mime]}`, bytes, deps.now()).path);
    }
    return { paths: saved };
  } catch (e) {
    discard();
    console.error('[peer-chat] could not fetch the images', e instanceof Error ? e.constructor.name : typeof e);
    return { reason: 'expired' };
  }
}

/**
 * スマホの画像を取って drops に置く（中身は route.images.get が開けて返す）。
 * 1 枚でも欠ければ、置いた分を消して理由を返す。
 */
async function placePhoneImages(s: SendDeps, images: PeerChatPhoneImages, blobId: string, refs: PeerBlobRef[]): Promise<{ paths: string[] } | { reason: 'too-large' | 'expired' }> {
  const { deps } = s;
  const saved: string[] = [];
  const discard = (): void => removeFiles(saved.splice(0));
  try {
    pruneDrops(deps.dropsDir, deps.now());
    for (const r of refs) {
      const bytes = await images.get(blobId, r.n);
      if (bytes.byteLength > MOBILE_IMAGE_MAX_BYTES) { discard(); return { reason: 'too-large' }; }
      saved.push(saveDrop(deps.dropsDir, `phone-chat-${r.n + 1}.${IMAGE_EXT[r.mime]}`, bytes, deps.now()).path);
    }
    return { paths: saved };
  } catch (e) {
    discard();
    console.error('[peer-chat] could not fetch the phone images', e instanceof Error ? e.constructor.name : typeof e);
    return { reason: 'expired' };
  }
}

/**
 * 画像を取る（無ければ何もしない）。
 * 取れなければ断りを返す。
 */
async function stageImages(s: SendDeps, src: ImageSource, askId: string, from: string, images: PeerBlobRef[]): Promise<{ paths: string[] } | Refuse> {
  if (images.length === 0) return { paths: [] };
  // 鍵の束も画像の口も無い、置き場の ID（blobId）の無いスマホの頼みは、画像を開けない。
  if (src === null) return refuse('too-large');
  if (isPhoneRoute(src)) {
    if (!src.images || src.blobId === undefined) return refuse('too-large');
    const placed = await placePhoneImages(s, src.images, src.blobId, images);
    return 'reason' in placed ? refuse(placed.reason) : { paths: placed.paths };
  }
  const placed = await placeImages(s, src, askId, from, images);
  return 'reason' in placed ? refuse(placed.reason) : { paths: placed.paths };
}

/**
 * スマホの画像を添えた文がキューに入ったら、置き場を消す（失敗は捨てる。24 時間の掃除が消す）。
 * 断ったときは消さない（スマホが同じ置き場のまま送り直せるように）。
 */
function dropPhoneBlobs(src: ImageSource, images: PeerBlobRef[], reply: PeerChatReply): PeerChatReply {
  if (reply.ok && images.length > 0 && isPhoneRoute(src) && src.images && src.blobId !== undefined) {
    const blobId = src.blobId;
    void src.images.drop(blobId).catch((e: unknown) => console.error('[peer-chat] could not drop the phone images', e instanceof Error ? e.constructor.name : typeof e));
  }
  return reply;
}

/**
 * 文をキューに入れる（同期）。
 * キューに入れられなければ画像を消して rate。
 */
function commit(s: SendDeps, sessionId: string, from: PeerChatDevice, text: string, images: PeerBlobRef[], paths: string[]): PeerChatReply {
  s.staged.paths = paths.length > 0 ? paths : null;
  const queueId = s.queue.add(sessionId, from, text, [...images]);
  s.staged.paths = null;
  if (queueId === null) {
    removeFiles(paths);
    return refuse('rate');
  }
  s.view.poke(sessionId);
  return { ok: true, queueId };
}

/**
 * 頼み主の待ち（waitMs）に収まる処理にする。
 * 待ちを過ぎたら、すぐ expired を返す（Worker が 504 を返す前に、画面が文を戻せるように）。
 * 過ぎたあとに work が続いていても、late() が真になるので、work はキューに入れず、置いた画像も消す。
 */
async function bounded(s: SendDeps, waitMs: number | undefined, work: (late: () => boolean) => Promise<PeerChatReply>): Promise<PeerChatReply> {
  const limit = waitMs ?? PEER_CHAT_SEND_WAIT_DEFAULT_MS;
  const deadline = s.deps.now() + limit;
  let over = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<PeerChatReply>((resolve) => { timer = setTimeout(() => { over = true; resolve(refuse('expired')); }, limit); });
  const late = (): boolean => over || s.deps.now() >= deadline;
  try {
    return await Promise.race([work(late), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 画像を置き、文をキューに入れる。
 * 待ちを過ぎていたら、キューに入れず画像を消して expired。
 */
async function enqueue(s: SendDeps, src: ImageSource, sessionId: string, askId: string, from: PeerChatDevice, text: string, images: PeerBlobRef[], late: () => boolean): Promise<PeerChatReply> {
  const staged = await stageImages(s, src, askId, from.deviceId, images);
  if ('ok' in staged) return staged;
  if (late()) { removeFiles(staged.paths); return refuse('expired'); }
  return commit(s, sessionId, from, text, images, staged.paths);
}

export async function sendOp(s: SendDeps, src: ImageSource, sessionId: string, askId: string, from: PeerChatDevice, text: string, images: PeerBlobRef[], waitMs?: number): Promise<PeerChatReply> {
  // 止まった会話に預けても、いつ動き出すか分からない。
  // 再開して送るは resume-send で頼む。
  if (!s.deps.run(sessionId)) return refuse('session-unknown');
  return dropPhoneBlobs(src, images, await bounded(s, waitMs, (late) => enqueue(s, src, sessionId, askId, from, text, images, late)));
}

/**
 * その会話の入力欄が空で、渡してよいか。capture は色付きの画面。
 * 入力欄の読み方は provider で分ける（inputEmptyFor）。
 * 確認が出ているかは、Claude は画面の形（入力欄の 1 行目が ❯ でない）で分かるが、Codex と opencode は登録の待ち（waitingFor、permission）で見る。
 */
export function inputEmptyOf(deps: Pick<PeerChatHostDeps, 'session'>, sessionId: string, capture: string): boolean {
  const session = deps.session(sessionId);
  const provider = session?.provider ?? 'claude-code';
  if (!inputEmptyFor(provider, capture)) return false;
  return provider === 'claude-code' || !session || (session.waitingFor === null && session.permission === null);
}

/** 画面が使える（動いていて、入力欄が空）か。 */
async function ready(s: SendDeps, sessionId: string): Promise<boolean> {
  const run = s.deps.run(sessionId);
  const pane = run ? s.deps.pane(run.tmuxName) : null;
  if (!pane) return false;
  try {
    const cap = await pane.captureStyled();
    return cap !== null && inputEmptyOf(s.deps, sessionId, cap);
  } catch { return false; }
}

/**
 * 動いている会話は send と同じ。
 * 止まっていれば、まず画像を取り（再開のあとに取ると、頼み主の待ちを使い果たす。取れなければ再開もしない）、
 * 画面の再開と同じ道（deps.resume）で起動し、画面が使えるのを待ってからキューへ入れる。
 * 再開が投げる、または待つ間に画面が現れなければ resume-failed で、何もキューに入れない。
 * 頼み主の待ち（waitMs）を過ぎたら expired で、何もキューに入れない。
 * 画面は現れたが、まだ入力欄が空でない（起動の確認など）ときは、キューに入れる（空いたら渡す。
 * 10 分で捨てる）。
 */
export async function resumeSendOp(s: SendDeps, src: ImageSource, sessionId: string, askId: string, from: PeerChatDevice, text: string, images: PeerBlobRef[], waitMs?: number): Promise<PeerChatReply> {
  return dropPhoneBlobs(src, images, await resumeSend(s, src, sessionId, askId, from, text, images, waitMs));
}

async function resumeSend(s: SendDeps, src: ImageSource, sessionId: string, askId: string, from: PeerChatDevice, text: string, images: PeerBlobRef[], waitMs?: number): Promise<PeerChatReply> {
  const { deps } = s;
  if (deps.run(sessionId)) return bounded(s, waitMs, (late) => enqueue(s, src, sessionId, askId, from, text, images, late));
  return bounded(s, waitMs, async (late) => {
    const staged = await stageImages(s, src, askId, from.deviceId, images);
    if ('ok' in staged) return staged;
    const { paths } = staged;
    const giveUp = (reason: 'expired' | 'resume-failed'): PeerChatReply => { removeFiles(paths); return refuse(reason); };
    if (late()) return giveUp('expired');
    try {
      await deps.resume(sessionId);
    } catch (e) {
      console.error('[peer-chat] could not resume the session', e instanceof Error ? e.constructor.name : typeof e);
      return giveUp('resume-failed');
    }
    const limit = deps.resumeWaitMs ?? RESUME_READY_MS;
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const t0 = deps.now();
    while (!deps.run(sessionId)) {
      if (late()) return giveUp('expired');
      if (deps.now() - t0 >= limit) return giveUp('resume-failed');
      await sleep(READY_STEP_MS);
    }
    // 起動の直後は、入力欄が現れるまで少しかかる。
    // 待つ時間は残りの分だけで、尽きたらキューに任せる。
    while (!late() && !(await ready(s, sessionId)) && deps.now() - t0 < limit) await sleep(READY_STEP_MS);
    if (late()) return giveUp('expired');
    return commit(s, sessionId, from, text, images, paths);
  });
}
