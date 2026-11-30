import type { AccountAuthDto } from '@agent-hangar/shared';
import type { Db } from '../db/open.ts';
import { softDeleteShared, upsertShared } from '../db/shared.ts';
import type { ClaudeLoginState } from '../provider/claude-code/config/accountAuth.ts';

/** ログインの状態を共有するエージェント。いまは Claude だけである。 */
export type LoginShareAgent = 'claude';

/**
 * 共有表 account_logins の 1 行。checkedAt は認証を読んだ時刻（ミリ秒）。
 * running、url、rejected はログインの途中の状態で、終われば false、null、0 に戻る（コードは載せない）。
 */
export type SharedLogin = { deviceId: string; agent: LoginShareAgent; accountName: string; loggedIn: boolean; email: string | null; plan: string | null; checkedAt: number; running: boolean; url: string | null; rejected: number };

/** 主キー。アカウントの一覧は PC ごとの設定なので、PC とアカウントの名前で結ぶ。 */
export const loginShareId = (deviceId: string, agent: LoginShareAgent, name: string): string => `${deviceId}:${agent}:${name}`;

type Row = { device_id: unknown; agent: unknown; account_name: unknown; logged_in: unknown; email: unknown; plan: unknown; checked_at: unknown; login_running: unknown; login_url: unknown; login_rejected: unknown };
const COLUMNS = 'device_id, agent, account_name, logged_in, email, plan, checked_at, login_running, login_url, login_rejected';
const textOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function loginOf(r: Row): SharedLogin | null {
  if (typeof r.device_id !== 'string' || r.agent !== 'claude' || typeof r.account_name !== 'string' || typeof r.checked_at !== 'number') return null;
  return { deviceId: r.device_id, agent: r.agent, accountName: r.account_name, loggedIn: r.logged_in === 1, email: textOrNull(r.email), plan: textOrNull(r.plan), checkedAt: r.checked_at,
    running: r.login_running === 1, url: textOrNull(r.login_url), rejected: typeof r.login_rejected === 'number' ? r.login_rejected : 0 };
}

/**
 * この PC のアカウントのログインの状態を、PC とアカウントの名前ごとに 1 行で 2 台に共有する（表 account_logins）。
 * 別の PC の設定が、この PC のどのアカウントがログイン済みか、ログインの途中かを知るのに使う。
 * 入れるのはログインの有無、表示用のメール、プラン、読んだ時刻と、ログインの途中の状態（走っているか、URL、断られた数）だけで、トークンもコードも入れない。
 * 書くのは状態が変わったときだけにする。読み直しのたびに書くと同期の書き込みが増える。
 */
export class LoginShare {
  constructor(private readonly db: Db, private readonly deviceId: string, private readonly now: () => number = () => Date.now()) {}

  /** この PC の行。 */
  read(agent: LoginShareAgent, name: string): SharedLogin | null {
    const r = this.db.prepare(`select ${COLUMNS} from account_logins where id = ? and deleted_at is null`).get(loginShareId(this.deviceId, agent, name)) as Row | undefined;
    return r ? loginOf(r) : null;
  }

  /**
   * 認証とログインの途中の状態が、表の行のどれかと違うときだけ書く。書いたら true。
   * auth が null（まだ読んでいない、読めなかった）のときは、前の行のログインの有無、メール、プランを保つ。前の行が無ければ未ログインとする。
   * 前の行が無く、auth も login も無いときは、書くことが無いので書かない。
   */
  publish(agent: LoginShareAgent, name: string, auth: AccountAuthDto | null, login: ClaudeLoginState | null = null): boolean {
    const prev = this.read(agent, name);
    if (!prev && !auth && !login) return false;
    const next = { loggedIn: auth ? auth.loggedIn : (prev?.loggedIn ?? false), email: auth ? auth.email : (prev?.email ?? null), plan: auth ? auth.plan : (prev?.plan ?? null),
      running: login !== null, url: login?.verificationUrl ?? null, rejected: login?.rejected ?? 0 };
    if (prev && prev.loggedIn === next.loggedIn && prev.email === next.email && prev.plan === next.plan && prev.running === next.running && prev.url === next.url && prev.rejected === next.rejected) return false;
    upsertShared(this.db, 'account_logins', {
      id: loginShareId(this.deviceId, agent, name), device_id: this.deviceId, agent, account_name: name,
      logged_in: next.loggedIn ? 1 : 0, email: next.email, plan: next.plan, checked_at: auth ? auth.checkedAt : this.now(),
      login_running: next.running ? 1 : 0, login_url: next.url, login_rejected: next.rejected, deleted_at: null,
    }, this.deviceId);
    return true;
  }

  /** この PC でアカウントを外したとき、その行を消す。行があって消したら true。 */
  remove(agent: LoginShareAgent, name: string): boolean {
    if (!this.read(agent, name)) return false;
    softDeleteShared(this.db, 'account_logins', loginShareId(this.deviceId, agent, name), this.deviceId);
    return true;
  }
}

/** ほかの PC の行の一覧（PC、アカウントの名前の順）。 */
export function peerLoginsOf(db: Db, deviceId: string, agent: LoginShareAgent): SharedLogin[] {
  const rows = db.prepare(`select ${COLUMNS} from account_logins where agent = ? and device_id <> ? and deleted_at is null order by device_id, account_name`).all(agent, deviceId) as Row[];
  return rows.map(loginOf).filter((r): r is SharedLogin => r !== null);
}
