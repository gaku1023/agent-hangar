import type { LiveSessionDto } from '@agent-hangar/shared';
import { isFolderTrustRow } from '../runs/folderTrust.ts';
import type { LiveSource } from './types.ts';

/** 実行中の一覧に印を足す 1 段。now は読み直し 1 回の時刻で、どの段にも同じ値を渡す。 */
export type LiveEnrich = (live: LiveSessionDto[], now: number) => LiveSessionDto[];

/**
 * 実行中の一覧を、エージェントごとのソース（agent/types.ts の LiveSource）から 1 つにまとめる。
 * 一覧を読む側（配る層、索引、要約、スマホ、run の管理）は、どのエージェントのソースかを知らずに、ここの current() と onChange だけを見る。
 *
 * 足し付けの鎖（裏だけの印、許可の中身）は、ここが持つ。
 * ソースは、読み直しのたびに enrich を通してから、変わったかを見る。
 * 本文の索引が進んだだけでも印は変わるので、ソースの元（登録のファイルなど）が変わらなくても、次の読み直しで知らせられるようにするためである。
 * だから、ここで読み終えた一覧に足すのではなく、ソースの側から呼んでもらう。
 */
export class LiveHub {
  private readonly sources: LiveSource[] = [];
  private readonly listeners = new Set<(live: LiveSessionDto[]) => void>();
  private readonly chain: readonly LiveEnrich[];
  private readonly now: () => number;
  /** 最後に合わせた一覧と、そのときの各ソースの一覧。 */
  private merged: { parts: LiveSessionDto[][]; live: LiveSessionDto[] } | null = null;

  constructor(o: { enrich?: readonly LiveEnrich[]; now?: () => number } = {}) {
    this.chain = o.enrich ?? [];
    this.now = o.now ?? Date.now;
  }

  /** ソースを 1 つ加える。そのソースが変わるたびに、合わせた一覧で onChange を出す。 */
  add(source: LiveSource): void {
    this.sources.push(source);
    source.onChange(() => {
      const live = this.current();
      for (const cb of this.listeners) cb(live);
    });
  }

  /** 足し付けの鎖を順に通す。ソースが読み直しのたびに呼ぶ。 */
  enrich(live: LiveSessionDto[]): LiveSessionDto[] {
    const now = this.now();
    return this.chain.reduce((l, f) => f(l, now), live);
  }

  start(): void { for (const s of this.sources) s.start(); }
  stop(): void { for (const s of this.sources) s.stop(); }
  /** 次の読み直しを ms 後へ繰り上げる。足し付けの結果がソースの外で変わったとき（hook から許可の中身が到着したとき）に呼ぶ。 */
  kick(ms: number): void { for (const s of this.sources) s.kick(ms); }

  /**
   * 合わせた一覧。並びはセッションの id の順である。
   * ソースが 1 つなら、そのソースをそのまま返す。ソースが 2 つ以上なら、どのソースも前と同じものを返している間は、前に合わせた一覧を返す。
   * ソースの中身は変わったときだけ差し替わるので、受け手は同じものかで変化を見られる（呼ぶたびに並べ直さない）。
   */
  current(): LiveSessionDto[] {
    if (this.sources.length === 1) return this.sources[0]!.current();
    const parts = this.sources.map((s) => s.current());
    const m = this.merged;
    if (m && m.parts.length === parts.length && m.parts.every((p, i) => p === parts[i])) return m.live;
    const all = parts.flat();
    // 信頼の確認の行（runs/folderTrust.ts）は、登録の行が現れたら捨てる（確認が消えた直後の 1 回が重ならないように）。
    const taken = new Set(all.filter((l) => !isFolderTrustRow(l)).map((l) => l.sessionId));
    const live = all.filter((l) => !isFolderTrustRow(l) || !taken.has(l.sessionId)).sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    this.merged = { parts, live };
    return live;
  }

  /** そのセッション（エージェントの側の id）が、どれかのソースに載っているか。 */
  isLive(providerSessionId: string): boolean {
    return this.current().some((l) => l.sessionId === providerSessionId);
  }

  onChange(cb: (live: LiveSessionDto[]) => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }
}
