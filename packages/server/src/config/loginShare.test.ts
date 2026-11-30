import { describe, expect, it } from 'vitest';
import { openDb, type Db } from '../db/open.ts';
import { LoginShare, loginShareId, peerLoginsOf } from './loginShare.ts';

const IN = { loggedIn: true, email: 'taro@example.com', plan: 'max', orgName: 'Example', checkedAt: 100 };
const changesOf = (db: Db) => db.prepare("select row_id, payload from changes where table_name = 'account_logins' order by seq").all() as { row_id: string; payload: string }[];

/** もう 1 台の PC が書いて、同期で降りてきた行。 */
function remoteRow(db: Db, device: string, name: string, loggedIn: boolean, checkedAt: number): void {
  db.prepare('insert or replace into account_logins (id, device_id, agent, account_name, logged_in, email, plan, checked_at, updated_at, origin_device) values (?,?,?,?,?,?,?,?,?,?)')
    .run(loginShareId(device, 'claude', name), device, 'claude', name, loggedIn ? 1 : 0, loggedIn ? 'hanako@example.com' : null, loggedIn ? 'pro' : null, checkedAt, checkedAt, device);
}

describe('LoginShare', () => {
  it('PC とアカウントの名前ごとに 1 行を書き、changes に積む。トークンや組織の名前は入れない', () => {
    const db = openDb(':memory:');
    const share = new LoginShare(db, 'me');
    expect(share.publish('claude', '会社', IN)).toBe(true);
    const rows = changesOf(db);
    expect(rows.map((r) => r.row_id)).toEqual([loginShareId('me', 'claude', '会社')]);
    const payload = JSON.parse(rows[0]!.payload) as Record<string, unknown>;
    expect(payload).toMatchObject({ device_id: 'me', agent: 'claude', account_name: '会社', logged_in: 1, email: 'taro@example.com', plan: 'max', checked_at: 100 });
    expect(Object.keys(payload)).not.toContain('org_name');
  });

  it('ログインの有無、メール、プランが同じなら書かない（読み直した時刻だけの違いでは書かない）', () => {
    const db = openDb(':memory:');
    const share = new LoginShare(db, 'me');
    share.publish('claude', '会社', IN);
    expect(share.publish('claude', '会社', { ...IN, checkedAt: 200 })).toBe(false);
    expect(changesOf(db)).toHaveLength(1);
    expect(share.publish('claude', '会社', { ...IN, loggedIn: false, email: null, plan: null, checkedAt: 300 })).toBe(true);
    expect(share.publish('claude', '会社', { ...IN, plan: 'pro', checkedAt: 400 })).toBe(true);
    // 送る前の変更は同じ行の新しい変更に置き換わる（db/shared.ts の dropUnpushed）。
    expect(share.read('claude', '会社')).toMatchObject({ loggedIn: true, plan: 'pro', checkedAt: 400 });
  });

  it('ログインの開始、URL、rejected、終わりでそれぞれ 1 回だけ書き、同じ状態では書かない', () => {
    const db = openDb(':memory:');
    const share = new LoginShare(db, 'me', () => 500);
    const OUT = { ...IN, loggedIn: false, email: null, plan: null };
    expect(share.publish('claude', '会社', OUT, null)).toBe(true);
    const n = () => changesOf(db).length;
    expect(share.publish('claude', '会社', OUT, { method: 'code' })).toBe(true);
    expect(share.read('claude', '会社')).toMatchObject({ running: true, url: null, rejected: 0 });
    expect(share.publish('claude', '会社', OUT, { method: 'code' })).toBe(false);
    expect(share.publish('claude', '会社', OUT, { method: 'code', verificationUrl: 'https://example.com/a' })).toBe(true);
    expect(share.read('claude', '会社')).toMatchObject({ running: true, url: 'https://example.com/a' });
    expect(share.publish('claude', '会社', OUT, { method: 'code', verificationUrl: 'https://example.com/a', rejected: 1 })).toBe(true);
    expect(share.read('claude', '会社')).toMatchObject({ rejected: 1 });
    expect(share.publish('claude', '会社', OUT, { method: 'code', verificationUrl: 'https://example.com/a', rejected: 1 })).toBe(false);
    const before = n();
    expect(share.publish('claude', '会社', IN, null)).toBe(true);
    expect(share.read('claude', '会社')).toMatchObject({ loggedIn: true, running: false, url: null, rejected: 0 });
    expect(n()).toBeLessThanOrEqual(before + 1);
  });

  it('認証が未読（null）でも、ログインの途中の状態は書く。前の行があればログインの有無は保つ。何も言うことが無ければ書かない', () => {
    const db = openDb(':memory:');
    const share = new LoginShare(db, 'me', () => 500);
    expect(share.publish('claude', '会社', null, null)).toBe(false);
    expect(share.publish('claude', '会社', null, { method: 'code' })).toBe(true);
    expect(share.read('claude', '会社')).toMatchObject({ loggedIn: false, running: true, checkedAt: 500 });
    share.publish('claude', '会社', IN, null);
    expect(share.publish('claude', '会社', null, null)).toBe(false);
    expect(share.read('claude', '会社')).toMatchObject({ loggedIn: true, email: 'taro@example.com' });
  });

  it('起動直後に前回の running の行が 0 に戻る', () => {
    const db = openDb(':memory:');
    new LoginShare(db, 'me').publish('claude', '会社', { ...IN, loggedIn: false, email: null, plan: null }, { method: 'code', verificationUrl: 'https://example.com/a' });
    const again = new LoginShare(db, 'me');
    expect(again.publish('claude', '会社', null, null)).toBe(true);
    expect(again.read('claude', '会社')).toMatchObject({ running: false, url: null, rejected: 0 });
  });

  it('remove は行に deleted_at を付けて changes に delete を積む。行が無ければ何もしない', () => {
    const db = openDb(':memory:');
    const share = new LoginShare(db, 'me');
    expect(share.remove('claude', '会社')).toBe(false);
    share.publish('claude', '会社', IN);
    expect(share.remove('claude', '会社')).toBe(true);
    expect(share.read('claude', '会社')).toBeNull();
    expect(share.remove('claude', '会社')).toBe(false);
    expect((db.prepare("select op from changes where table_name = 'account_logins' order by seq desc limit 1").get() as { op: string }).op).toBe('delete');
  });

  it('peerLoginsOf は、ほかの PC の行だけを返す', () => {
    const db = openDb(':memory:');
    new LoginShare(db, 'me').publish('claude', '会社', IN);
    remoteRow(db, 'other', '会社', true, 50);
    remoteRow(db, 'other', '大学', false, 60);
    expect(peerLoginsOf(db, 'me', 'claude')).toEqual([
      { deviceId: 'other', agent: 'claude', accountName: '会社', loggedIn: true, email: 'hanako@example.com', plan: 'pro', checkedAt: 50, running: false, url: null, rejected: 0 },
      { deviceId: 'other', agent: 'claude', accountName: '大学', loggedIn: false, email: null, plan: null, checkedAt: 60, running: false, url: null, rejected: 0 },
    ]);
    expect(peerLoginsOf(db, 'other', 'claude').map((r) => r.deviceId)).toEqual(['me']);
  });
});
