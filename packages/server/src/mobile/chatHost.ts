import { aadImage, aadPhoneChat, aadPhoneChatReply, MOBILE_IMAGE_MAX_BYTES, open, openBytes, parsePeerChatReply, parsePeerChatRequest, PEER_CHAT_REPLY_SEALED_MAX, seal, type PeerChatReply, type PeerChatRequest, type PhoneChatBellAsk, type PhoneChatBellReply } from '@agent-hangar/shared';
import type { PeerChatHost } from '../peer/chat/host.ts';
import type { PeerChatPhoneImages } from '../peer/chat/hostTypes.ts';
import type { PhoneKeySource } from '../sync/phoneKeys.ts';

/**
 * スマホの会話の頼み（常時接続の phone-chat の枠、互換の版 13）の入口。
 *
 * 封はスマホ用の鍵 M の、枠が名乗る世代で開く。AAD は aadPhoneChat(頼みの ID, この PC) で、別の PC に渡った頼みや、問い合わせ（ask:）の封は開けない。
 * 中身は peer chat の PeerChatRequest と同じ形で、開けたら peer chat の宿主の同じ op の処理へ通す（PeerChatHost.handleRequest）。
 * 送り主は枠の from（Worker が端末トークンで決めたスマホの ID）で、名前は名簿から引く。
 * 答えは同じ世代の M と aadPhoneChatReply(頼みの ID) で封じ、常時接続の上限（PEER_CHAT_REPLY_SEALED_MAX）を超えるなら too-large の断りに替える。
 * 開けない頼みには答えない（スマホの待ちは Worker が切る）。投げない。
 */

export type PhoneChatHost = Pick<PeerChatHost, 'handleRequest'>;

export type PhoneChatEntryDeps = {
  /** この PC の端末 ID（封の宛先）。 */
  deviceId: string;
  phoneKeys: Pick<PhoneKeySource, 'at'>;
  /** peer chat の宿主。組んでいなければ null で、頼みには答えない。 */
  host(): PhoneChatHost | null;
  /** スマホの名前（Worker の端末の一覧から）。分からなければ null で、宿主の既定の名前に任せる。 */
  phoneName(phoneId: string): string | null;
  /**
   * スマホの会話の送信の画像の置き場（互換の版 14 の Worker の GET・DELETE /m/blobs/<ID>?from=）。
   * 口が無い（古い Worker、クラウドにつないでいない）なら null で、送り主に画像の口を付けない（宿主は画像の付いた頼みを断る）。
   */
  blobs?(): PhoneChatBlobs | null;
  /**
   * スマホがいま開いている会話の記録（mobile/phoneViewing.ts）。
   * tail の頼みを開けたら begin を呼び、答えたら（倒れても）戻り値を呼ぶ。開いている会話にスマホの通知を送らないために使う。
   */
  viewing?: { begin(sessionId: string): () => void };
};

/** スマホの画像の置き場。get は封じたままのバイト列を返し、無ければ投げる。 */
export type PhoneChatBlobs = {
  get(phoneId: string, blobId: string, n: number): Promise<Uint8Array>;
  drop(phoneId: string, blobId: string): Promise<void>;
};

/** 封（IV 12 バイトと認証タグ 16 バイト）の分。Worker の置ける大きさ（packages/cloud の SEAL_OVERHEAD_BYTES）と同じ。 */
const SEAL_OVERHEAD_BYTES = 28;

/**
 * 送り主のスマホの画像の口。置き場から取り、フレームと同じ世代のスマホ用の鍵と aadImage(置き場の ID, 番号) で開ける。
 * スマホは、画像を置いたときの鍵の世代と同じ世代で頼みを封じる（起動の依頼と同じ）。
 */
function phoneImages(blobs: PhoneChatBlobs, phoneId: string, key: CryptoKey): PeerChatPhoneImages {
  return {
    async get(blobId, n) {
      const sealed = await blobs.get(phoneId, blobId, n);
      // 封の大きさは、開く前に確かめる（上限に封の分を足した大きさまで）。
      if (sealed.byteLength > MOBILE_IMAGE_MAX_BYTES + SEAL_OVERHEAD_BYTES) throw new RangeError('sealed image too large');
      return openBytes(key, aadImage(blobId, n), sealed);
    },
    drop: (blobId) => blobs.drop(phoneId, blobId),
  };
}

export type PhoneChatEntry = {
  handle(frame: PhoneChatBellAsk): Promise<PhoneChatBellReply | null>;
};

export function createPhoneChatEntry(d: PhoneChatEntryDeps): PhoneChatEntry {
  return {
    async handle(frame) {
      try {
        const host = d.host();
        if (!host) return null;
        const phoneKey = await d.phoneKeys.at(frame.epoch);
        if (!phoneKey) return null;
        const key = phoneKey.key;
        const seen: { end: (() => void) | null } = { end: null };
        const openReq = async (): Promise<PeerChatRequest | null> => {
          const req = parsePeerChatRequest(await open<unknown>(key, aadPhoneChat(frame.id, d.deviceId), frame.sealed));
          if (!req || req.askId !== frame.id) return null;
          // 会話のページは見えている間だけ tail を出し続けるので、tail の間を「開いている」と数える。
          if (req.op.t === 'tail' && d.viewing && !seen.end) seen.end = d.viewing.begin(req.sessionId);
          return req;
        };
        const sealReply = async (reply: PeerChatReply): Promise<string> => {
          const v = parsePeerChatReply(reply);
          if (!v) throw new TypeError('bad reply shape');
          const sealed = await seal(key, aadPhoneChatReply(frame.id), v);
          if (sealed.length > PEER_CHAT_REPLY_SEALED_MAX) throw new TypeError('sealed reply too large');
          return sealed;
        };
        const name = d.phoneName(frame.from);
        const blobs = d.blobs?.() ?? null;
        const sender = { id: frame.from, kind: 'phone' as const, ...(name ? { name } : {}), ...(blobs ? { images: phoneImages(blobs, frame.from, key) } : {}) };
        let sealed: string | null;
        try {
          sealed = await host.handleRequest(sender, frame.id, openReq, sealReply);
        } finally {
          seen.end?.();
        }
        return sealed === null ? null : { t: 'phone-chat-reply', id: frame.id, from: frame.from, sealed };
      } catch (e) {
        console.error('[mobile] could not answer the phone chat', e instanceof Error ? e.constructor.name : typeof e);
        return null;
      }
    },
  };
}
