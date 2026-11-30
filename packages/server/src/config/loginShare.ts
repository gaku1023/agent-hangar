import type { AccountAuthDto } from '@agent-hangar/shared';
import type { Db } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';

/** ログインの状態を共有するエージェント。いまは Claude だけである。 */
export type LoginShareAgent = 'claude';

/** 共有表 account_logins の 1 行。checkedAt は認証を読んだ時刻（ミリ秒）。 */
export type SharedLogin = { deviceId: string; agent: LoginShareAgent; accountName: string; loggedIn: boolean; email: string | null; plan: string | null; checkedAt: number };

/** 主キー。アカウントの一覧は PC ごとの設定なので、PC とアカウントの名前で結ぶ。 */
export const loginShareId = (deviceId: string, agent: LoginShareAgent, name: string): string => `${deviceId}:${agent}:${name}`;

type Row = { device_id: unknown; agent: unknown; account_name: unknown; logged_in: unknown; email: unknown; plan: unknown; checked_at: unknown };
const textOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function loginOf(r: Row): SharedLogin | null {
  if (typeof r.device_id !== 'string' || r.agent !== 'claude' || typeof r.account_name !== 'string' || typeof r.checked_at !== 'number') return null;
  return { deviceId: r.device_id, agent: r.agent, accountName: r.account_name, loggedIn: r.logged_in === 1, email: textOrNull(r.email), plan: textOrNull(r.plan), checkedAt: r.checked_at };
}

/**
 * この PC のアカウントのログインの状態を、PC とアカウントの名前ごとに 1 行で 2 台に共有する（表 account_logins）。
 * 別の PC の設定が、この PC のどのアカウントがログイン済みかを知るのに使う。
 * 入れるのはログインの有無、表示用のメール、プラン、読んだ時刻だけで、トークンも URL もコードも入れない。
 * 書くのは状態（ログインの有無、メール、プラン）が変わったときだけにする。読み直しのたびに書くと同期の書き込みが増える。
 */
export class LoginShare {
  constructor(private readonly db: Db, private readonly deviceId: string) {}

  /** この PC の行。 */
  read(agent: LoginShareAgent, name: string): SharedLogin | null {
    const r = this.db.prepare('select device_id, agent, account_name, logged_in, email, plan, checked_at from account_logins where id = ? and deleted_at is null').get(loginShareId(this.deviceId, agent, name)) as Row | undefined;
    return r ? loginOf(r) : null;
  }

  /** 状態が表の行と違うときだけ書く。書いたら true。 */
  publish(agent: LoginShareAgent, name: string, auth: AccountAuthDto): boolean {
    const prev = this.read(agent, name);
    if (prev && prev.loggedIn === auth.loggedIn && prev.email === auth.email && prev.plan === auth.plan) return false;
    upsertShared(this.db, 'account_logins', {
      id: loginShareId(this.deviceId, agent, name), device_id: this.deviceId, agent, account_name: name,
      logged_in: auth.loggedIn ? 1 : 0, email: auth.email, plan: auth.plan, checked_at: auth.checkedAt, deleted_at: null,
    }, this.deviceId);
    return true;
  }
}

/** ほかの PC の行の一覧（PC、アカウントの名前の順）。 */
export function peerLoginsOf(db: Db, deviceId: string, agent: LoginShareAgent): SharedLogin[] {
  const rows = db.prepare('select device_id, agent, account_name, logged_in, email, plan, checked_at from account_logins where agent = ? and device_id <> ? and deleted_at is null order by device_id, account_name').all(agent, deviceId) as Row[];
  return rows.map(loginOf).filter((r): r is SharedLogin => r !== null);
}
