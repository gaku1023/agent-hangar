import type { LocalPathDto } from '@agent-hangar/shared';
import { isMacClient } from '../keys.ts';

/** 「Finder で表示」の文言の鍵。この画面を開いている OS で選ぶ（Windows はエクスプローラー、ほかはディレクトリ）。 */
export function revealKey(): 'transcript.localPath.revealMac' | 'transcript.localPath.revealWindows' | 'transcript.localPath.revealOther' {
  if (isMacClient()) return 'transcript.localPath.revealMac';
  return /win/i.test(navigator.userAgent) ? 'transcript.localPath.revealWindows' : 'transcript.localPath.revealOther';
}

/**
 * 返答の本文に出たローカルのパスを、会話の PC で確かめた結果の控え。
 * 描いた候補を同じ会話ごとに少し待ってまとめ、1 回の POST で聞く。答えは会話とパスの組で覚える。
 * 無かったパスは NOT_FOUND_TTL_MS の後にもう一度聞ける。Claude がパスを書いた後にファイルを作ることがあるため。
 */
export type LocalPathResolver = {
  /** 控えの答え。まだ聞いていない（聞いている途中）なら undefined、無ければ null。 */
  get(sessionId: string, path: string): LocalPathDto | null | undefined;
  /** 控えに無い（または無かったのが古い）なら、聞く列に入れる。 */
  request(sessionId: string, path: string): void;
  subscribe(cb: () => void): () => void;
};

export const NOT_FOUND_TTL_MS = 15_000;
const BATCH_MS = 30;

type Entry = { dto: LocalPathDto | null; at: number } | 'pending';

export function createLocalPathResolver(
  fetch: (sessionId: string, paths: string[]) => Promise<{ paths: LocalPathDto[] }>,
  o: { now?: () => number; schedule?: (fn: () => void) => void } = {},
): LocalPathResolver {
  const now = o.now ?? Date.now;
  const schedule = o.schedule ?? ((fn) => { setTimeout(fn, BATCH_MS); });
  const cache = new Map<string, Entry>();
  const queue = new Map<string, Set<string>>();
  const subs = new Set<() => void>();
  let scheduled = false;
  const key = (s: string, p: string) => `${s}\n${p}`;
  const notify = () => { for (const cb of subs) cb(); };

  const flush = () => {
    scheduled = false;
    const batches = [...queue];
    queue.clear();
    for (const [sid, set] of batches) {
      const paths = [...set];
      fetch(sid, paths).then((r) => {
        const found = new Map(r.paths.map((d) => [d.path, d]));
        for (const p of paths) cache.set(key(sid, p), { dto: found.get(p) ?? null, at: now() });
      }, () => {
        for (const p of paths) cache.set(key(sid, p), { dto: null, at: now() });
      }).finally(notify);
    }
  };

  return {
    get(sid, p) {
      const e = cache.get(key(sid, p));
      return e === undefined || e === 'pending' ? undefined : e.dto;
    },
    request(sid, p) {
      const k = key(sid, p);
      const e = cache.get(k);
      if (e === 'pending' || (e !== undefined && (e.dto !== null || now() - e.at < NOT_FOUND_TTL_MS))) return;
      cache.set(k, 'pending');
      let set = queue.get(sid);
      if (!set) queue.set(sid, (set = new Set()));
      set.add(p);
      if (!scheduled) { scheduled = true; schedule(flush); }
    },
    subscribe(cb) { subs.add(cb); return () => { subs.delete(cb); }; },
  };
}
