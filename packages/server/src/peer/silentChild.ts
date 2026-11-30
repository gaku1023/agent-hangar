import { type LiveSessionDto } from '@agent-hangar/shared';
import type { Db } from '../db/open.ts';
import { defaultLanguage, type GetLanguage } from '../i18n/language.ts';
import { isSessionMuted } from '../sessions/states.ts';
import { getSpawn } from '../sessions/spawns.ts';
import { silentChildText, silentLoginText } from './text.ts';

export type SilentChildWatchDeps = {
  db: Db;
  /** この PC の ID。親も子もこの PC にある結び付きだけを対象にする。 */
  deviceId: string;
  /** いまの実行中の一覧（agent/liveHub.ts の LiveHub.current）。 */
  live: () => LiveSessionDto[];
  /** 子の会話の題。 */
  title: (sessionId: string) => string | null;
  /** 親の会話へ入力として知らせる口（PeerOutbox.enqueueSilent）。 */
  notify: (parentId: string, childId: string, text: string) => void;
  /** 子の会話の画面がログインを求めているか（入力待ち other のときだけ呼ぶ）。画面を読めなければ偽。 */
  needsLogin?: (childId: string) => boolean;
  language?: GetLanguage;
};

type SessionRow = { id: string; provider: string; provider_session_id: string };

/**
 * ミュートした子の会話が許可か質問の待ち、またはログインを求める画面で止まったとき、起動した親の会話にだけ、入力として 1 回知らせる。
 * ミュートの会話は未読、通知、統括への出来事、答え待ちのどれにも出ないので、親が wait_for_session か read_session_screen を呼ばない限り止まりに気づけない。
 * 問いも許可も止めず、利用者と統括には出さない。知らせは親だけに送る。
 *
 * 対象は、session_spawns に行があり、親も子もこの PC にあり、子がミュートで、親がこの PC で実行中の組である。親が実行中でなければ知らせず、溜めない。
 * 同じ確認（種類と許可のツール）では繰り返さず、子が待ちを抜けて次に止まったら、また知らせる。
 * 最初の観測で既に待っている子は覚えるだけにする（再起動のたびに繰り返さない）。実行中の一覧が変わるたびに check を呼ぶ。投げない。
 */
export class SilentChildWatch {
  /** 子ごとの、いま待っている確認の印。待ちを抜けたら消す。 */
  private seen = new Map<string, string>();
  private first = true;
  private readonly language: GetLanguage;

  constructor(private readonly deps: SilentChildWatchDeps) {
    this.language = deps.language ?? defaultLanguage;
  }

  check(): void {
    try {
      this.checkOnce();
    } catch (e) {
      console.error('[peer] could not watch the silent children', e instanceof Error ? e.constructor.name : typeof e);
    }
  }

  private checkOnce(): void {
    const { db, deviceId } = this.deps;
    const live = this.deps.live();
    const first = this.first;
    this.first = false;
    const next = new Map<string, string>();
    for (const l of live) {
      const base = l.status === 'waiting' ? (l.waitingFor === 'permission' ? 'permission' : l.waitingFor === 'question' ? 'question' : l.waitingFor === 'other' ? 'other' : null) : null;
      if (!base) continue;
      const child = this.sessionOf(l);
      if (!child) continue;
      // 待ちの種類が other のうち、画面がログインを求めているものだけを login として知らせる。
      const kind = base === 'other' ? (this.deps.needsLogin?.(child.id) ? 'login' : null) : base;
      if (!kind) continue;
      const link = getSpawn(db, deviceId, child.id);
      if (!link || link.parentDeviceId !== deviceId || link.childDeviceId !== deviceId) continue;
      if (!isSessionMuted(db, child.id)) continue;
      const key = `${kind}:${kind === 'permission' ? l.permission?.tool ?? '' : ''}`;
      next.set(child.id, key);
      if (first || this.seen.get(child.id) === key) continue;
      // 親が実行中でなければ渡さない。印は付けたままにして、親が戻っても同じ確認は繰り返さない。
      if (!this.parentRunning(link.parentId, live)) continue;
      const info = { title: this.deps.title(child.id) ?? '', sessionId: child.id };
      this.deps.notify(link.parentId, child.id, kind === 'login' ? silentLoginText(this.language(), info) : silentChildText(this.language(), { ...info, kind }));
    }
    this.seen = next;
  }

  private sessionOf(l: LiveSessionDto): SessionRow | null {
    const r = this.deps.db.prepare('select id, provider, provider_session_id from sessions where provider = ? and provider_session_id = ? and deleted_at is null').get(l.agent ?? 'claude-code', l.sessionId) as SessionRow | undefined;
    return r ?? null;
  }

  private parentRunning(parentId: string, live: LiveSessionDto[]): boolean {
    const p = this.deps.db.prepare('select provider, provider_session_id from sessions where id = ? and deleted_at is null').get(parentId) as { provider: string; provider_session_id: string } | undefined;
    return !!p && live.some((x) => x.sessionId === p.provider_session_id && (x.agent ?? 'claude-code') === p.provider);
  }
}
