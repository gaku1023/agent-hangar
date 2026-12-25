import type { LiveSessionDto, PermissionAskDto } from '@agent-hangar/shared';
import type { Db } from '../db/open.ts';
import type { PermissionHook } from '../provider/claude-code/hooks/permission.ts';

/**
 * 待ちに入らないまま残った中身を捨てるまでの長さ。
 * hook と登録の waiting のどちらが先に到着するかは決まらない。hook が先なら、登録が追いつくまで残す。
 * 自動で許された（許可の規則に当たった）確認でも hook は走るので、待ちに入らなかった中身はこの長さで捨てる。
 */
export const PERMISSION_ASK_TTL_MS = 30_000;
/**
 * 答えが済んだ中身を、待ちが続いていても捨てるまでの長さ。
 * 登録は答えの少し後に待ちを抜けるので、それまでは残し、中身の無い待ちを一瞬見せない。
 */
export const PERMISSION_SETTLE_MS = 2_000;

/**
 * Claude が求めている許可の中身を、会話（Claude のセッションの id）ごとに保留する。
 * ローカルだけの一時の事実なので、DB にも同期にも載せない。サーバを再起動したら忘れる（確認は「内容はターミナルに出ています」に戻る）。
 * 実行中の一覧の読み直し（agent/liveHub.ts の LiveHub が持つ足し付けの鎖）のたびに apply を通し、入力待ちの登録に permission を足す。
 * 待ちに入ったのを見た後、待ちを抜けたら忘れる（許可した、断った）。
 * 許可でない待ち（waitingFor が other、たとえば許可した直後に Claude Code が出すダイアログ）には足さず、
 * 許可の待ちを見た後にそこへ移ったら忘れる。status は waiting のまま続くので、待ちを抜けるのを待つと前の命令が残る。
 * 答えが済んだと分かった確認（settle）も忘れる。子エージェントの許可（hook が来ない）が後ろで待っていると、登録は待ちを抜けないからである。
 * 問いの待ち（question）は AskUserQuestion の確認だけを足す（Claude Code が問いにどの waitingFor を書くかは版で変わる）。
 */
export class PermissionAsks {
  private asks = new Map<string, { ask: PermissionAskDto; at: number; seen: boolean; settledAt?: number }>();

  /**
   * onPut は預けたときに呼ぶ。実行中の一覧（LiveHub.kick）に、次の読み直しを繰り上げさせる。
   * 待機中の読み直しは間が空くので、hook が登録の後に到着したとき、許可の中身を確認と通知に載せるのが遅れないようにする。
   */
  constructor(private readonly onPut: () => void = () => {}) {}

  put(providerSessionId: string, ask: PermissionAskDto, now: number): void {
    this.asks.set(providerSessionId, { ask, at: now, seen: false });
    this.onPut();
  }

  /**
   * 確認の答えが済んだ（質問の PostToolUse、hook の答えがスクリプトに渡った）。PERMISSION_SETTLE_MS の後に忘れる。
   * 保留しているのが別の確認（ツールか主な引数が違う）なら何もしない。input を省くとツールだけで見る。
   */
  settle(providerSessionId: string, done: { tool: string; input?: string }, now: number): void {
    const a = this.asks.get(providerSessionId);
    if (!a || a.settledAt !== undefined || a.ask.tool !== done.tool || (done.input !== undefined && a.ask.input !== done.input)) return;
    a.settledAt = now;
  }

  apply(live: LiveSessionDto[], now: number): LiveSessionDto[] {
    if (this.asks.size === 0) return live;
    const present = new Set(live.map((l) => l.sessionId));
    for (const [id, a] of this.asks) if (!present.has(id) && now - a.at > PERMISSION_ASK_TTL_MS) this.asks.delete(id);
    return live.map((l) => {
      const a = this.asks.get(l.sessionId);
      if (!a) return l;
      if (a.settledAt !== undefined && now - a.settledAt >= PERMISSION_SETTLE_MS) {
        this.asks.delete(l.sessionId);
        return l;
      }
      if (l.status === 'waiting') {
        if (!forThisWait(a.ask, l)) {
          if (a.seen) this.asks.delete(l.sessionId);
          return l;
        }
        a.seen = true;
        return { ...l, permission: a.ask };
      }
      if (a.seen || now - a.at > PERMISSION_ASK_TTL_MS) this.asks.delete(l.sessionId);
      return l;
    });
  }
}

/** 保留した確認が、その入力待ちの中身か。waitingFor の無い登録（古い Claude Code）は今までどおり足す。 */
function forThisWait(ask: PermissionAskDto, l: LiveSessionDto): boolean {
  if (l.waitingFor === undefined || l.waitingFor === 'permission') return true;
  return l.waitingFor === 'question' && ask.tool === 'AskUserQuestion';
}

/**
 * hook から受信した許可の確認を保留する。
 * sessionId は受け口の URL のセッション（hangar の id）で、run の秘密はそのセッションの入口だけを開ける。
 * hook の会話がそのセッションのものでなければ預けない（/clear で会話が替わった後など）。預けたら true。
 */
export function applyPermissionHook(db: Db, sessionId: string, hook: PermissionHook, asks: Pick<PermissionAsks, 'put'>, now: number): boolean {
  const s = db.prepare('select provider_session_id from sessions where id = ? and deleted_at is null').get(sessionId) as { provider_session_id: string } | undefined;
  if (!s || s.provider_session_id !== hook.providerSessionId) return false;
  asks.put(hook.providerSessionId, hook.ask, now);
  return true;
}
