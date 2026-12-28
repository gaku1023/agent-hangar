import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LaunchResultDto, RunDto } from '@agent-hangar/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountStore } from '../config/accounts.ts';
import { openDb, type Db } from '../db/open.ts';
import { upsertShared } from '../db/shared.ts';
import { RunAccounts, switchAccount, type SwitchHost } from './accounts.ts';
import { RunError } from './errors.ts';

let db: Db;
let home: string;
let userHome: string;
let claudeDir: string;
let store: AccountStore;

beforeEach(() => {
  db = openDb(':memory:');
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-ra-home-'));
  userHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-ra-user-'));
  claudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-ra-claude-'));
  fs.mkdirSync(path.join(claudeDir, 'projects'));
  store = new AccountStore({ home, primaryDir: claudeDir, homeDir: userHome });
  upsertShared(db, 'sessions', { id: 's1', provider: 'claude-code', provider_session_id: 'u-s1', cwd: home, home_device: 'd', last_activity_at: 1 }, 'd');
});
afterEach(() => {
  for (const d of [home, userHome, claudeDir]) fs.rmSync(d, { recursive: true, force: true });
});

const make = (withStore = true) => new RunAccounts({ db, claudeDir, store: withStore ? store : undefined });

/** そのアカウントで動かした run の行を足す。device を省けば 'd' の PC の run である。 */
function ranWith(account: string | undefined, startedAt: number, device = 'd'): void {
  upsertShared(db, 'runs', { id: `r${startedAt}`, session_id: 's1', device_id: device, kind: 'start', tmux_name: `hangar-r${startedAt}`, pid: null, launch_params: JSON.stringify(account ? { account } : {}), started_at: startedAt, ended_at: startedAt, end_reason: 'exited', heartbeat_at: startedAt }, 'd');
}

describe('RunAccounts', () => {
  it('resolve：id が無ければいまのアカウント、知らない id は 400 で断る', () => {
    const a = store.add({ name: '別' });
    const ra = make();
    expect(ra.resolve(undefined)?.id).toBe('primary');
    store.setCurrent(a.id);
    expect(ra.resolve(undefined)?.id).toBe(a.id);
    expect(ra.resolve('primary')?.id).toBe('primary');
    expect(() => ra.resolve('nope')).toThrow(expect.objectContaining({ status: 400, message: 'アカウントが見つかりません' }));
  });

  it('アカウントの一覧を持たなければ、どの問いにも null を返す', () => {
    const ra = make(false);
    expect(ra.resolve(undefined)).toBeNull();
    expect(ra.resolve('nope')).toBeNull();
    expect(ra.lastUsed('s1')).toBeNull();
    expect(ra.byDir(claudeDir)).toBeNull();
    expect(ra.accountFor('s1')).toBe('primary');
  });

  it('accountFor：最後の run のアカウント。記録が無い、またはアカウントが消えていれば最初のアカウント', () => {
    const a = store.add({ name: '別' });
    const ra = make();
    expect(ra.accountFor('s1')).toBe('primary');
    ranWith(undefined, 1);
    expect(ra.accountFor('s1')).toBe('primary');
    ranWith(a.id, 2);
    expect(ra.accountFor('s1')).toBe(a.id);
    expect(ra.lastUsed('s1')?.id).toBe(a.id);
    store.remove(a.id);
    expect(ra.accountFor('s1')).toBe('primary');
    expect(ra.lastUsed('s1')?.id).toBe('primary');
  });

  it('accountFor：PC を持てば、その PC の最後の run のアカウント。ほかの PC の後の run は見ない（A → B → A）', () => {
    const a = store.add({ name: '大学' });
    const ra = new RunAccounts({ db, claudeDir, store, deviceId: 'mac' });
    ranWith(a.id, 1, 'mac');
    // ほかの PC の run の id（その PC の名前の付け方）は、この PC では引かない。
    ranWith('primary', 2, 'win');
    expect(ra.accountFor('s1')).toBe(a.id);
    expect(ra.lastUsed('s1')?.id).toBe(a.id);
  });

  it('accountFor：この PC に run が無ければ、この PC でいま選んでいるアカウント。ほかの PC の run のアカウントは引かない', () => {
    const a = store.add({ name: '大学' });
    const ra = new RunAccounts({ db, claudeDir, store, deviceId: 'mac' });
    ranWith(a.id, 1, 'win');
    expect(ra.accountFor('s1')).toBe('primary');
    store.setCurrent(a.id);
    ranWith('primary', 2, 'win');
    expect(ra.accountFor('s1')).toBe(a.id);
  });

  describe('ほかの PC で最後に動いた会話の持ち主', () => {
    const setup = (owner: string | null) => {
      const a = store.add({ name: '大学' });
      fs.mkdirSync(a.dir, { recursive: true });
      fs.writeFileSync(path.join(userHome, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'uuid-main' } }));
      fs.writeFileSync(path.join(a.dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'uuid-univ' } }));
      const file = path.join(claudeDir, 'projects', 'u-s1.jsonl');
      fs.writeFileSync(file, [{ type: 'mode' }, ...(owner ? [{ type: 'session-owner', accountUuid: owner }] : []), { type: 'user' }].map((r) => JSON.stringify(r) + '\n').join(''));
      db.prepare("insert into transcript_files (path, session_id, size, mtime, indexed_bytes, indexer_version) values (?, 's1', 1, 1, 1, 1)").run(file);
      return { a, ra: new RunAccounts({ db, claudeDir, store, deviceId: 'mac', homeDir: userHome }) };
    };

    it('同じ人のアカウントがこの PC にあれば、選択中のものや前にここで使ったものより先に採る', () => {
      const { a, ra } = setup('uuid-univ');
      ranWith('primary', 1, 'mac');
      ranWith('win-id', 2, 'win');
      expect(ra.accountFor('s1')).toBe(a.id);
    });

    it('最初のアカウントが持ち主なら、ホームの直下の設定で見分ける', () => {
      const { a, ra } = setup('uuid-main');
      store.setCurrent(a.id);
      ranWith('win-id', 1, 'win');
      expect(ra.accountFor('s1')).toBe('primary');
    });

    it('最後に動かしたのがこの PC なら、持ち主を見ない', () => {
      const { ra } = setup('uuid-univ');
      ranWith('win-id', 1, 'win');
      ranWith('primary', 2, 'mac');
      expect(ra.accountFor('s1')).toBe('primary');
    });

    it('持ち主が分からない、同じ人のアカウントが無い、ログアウト済みなら、いま選んでいるアカウントのまま', () => {
      const { a, ra } = setup('uuid-univ');
      ranWith('win-id', 1, 'win');
      upsertShared(db, 'account_logins', { id: 'mac:claude:大学', device_id: 'mac', agent: 'claude', account_name: '大学', logged_in: 0, checked_at: 1, login_running: 0, login_rejected: 0 }, 'mac');
      expect(ra.accountFor('s1')).toBe('primary');
      db.prepare('update account_logins set logged_in = 1').run();
      expect(ra.accountFor('s1')).toBe(a.id);
      fs.writeFileSync(path.join(a.dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'someone' } }));
      expect(ra.accountFor('s1')).toBe('primary');
    });
  });

  it('byDir：登録済みのディレクトリならそのアカウント、未登録なら null', () => {
    const a = store.add({ name: '別' });
    expect(make().byDir(a.dir)?.id).toBe(a.id);
    expect(make().byDir('/elsewhere')).toBeNull();
  });

  it('envFor：最初のアカウントは何も足さない。別のアカウントはリンクを張ってディレクトリを渡す', () => {
    const a = store.add({ name: '別' });
    const ra = make();
    expect(ra.envFor(null)).toEqual({});
    expect(ra.envFor(store.get('primary')!)).toEqual({});
    expect(ra.envFor(a)).toEqual({ CLAUDE_CONFIG_DIR: a.dir });
    expect(fs.readlinkSync(path.join(a.dir, 'projects'))).toBe(path.join(claudeDir, 'projects'));
  });

  it('envFor：リンクの場所に別のものがあれば 400 で断り、触らない', () => {
    const a = store.add({ name: '別' });
    fs.mkdirSync(path.join(a.dir, 'projects'), { recursive: true });
    expect(() => make().envFor(a)).toThrow(expect.objectContaining({ status: 400, message: expect.stringContaining('設定ディレクトリの projects が共有のリンクではありません') }));
    expect(fs.lstatSync(path.join(a.dir, 'projects')).isDirectory()).toBe(true);
  });

  it('envFor：中身が違うファイルだけの衝突は、修復の符号と直せるファイル名を載せて断る', () => {
    fs.writeFileSync(path.join(claudeDir, 'settings.json'), 'shared');
    const a = store.add({ name: '別' });
    fs.mkdirSync(a.dir, { recursive: true });
    fs.writeFileSync(path.join(a.dir, 'settings.json'), 'mine');
    let err: unknown;
    try { make().envFor(a); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(RunError);
    expect(err).toMatchObject({ status: 400, body: { code: 'account_link_conflict', accountId: a.id, agent: 'claude-code', files: ['settings.json'] } });
    expect(fs.readFileSync(path.join(a.dir, 'settings.json'), 'utf8')).toBe('mine');
  });

  it('envFor：ディレクトリの衝突が混じるときは、符号を付けない', () => {
    fs.writeFileSync(path.join(claudeDir, 'settings.json'), 'shared');
    const a = store.add({ name: '別' });
    fs.mkdirSync(path.join(a.dir, 'projects'), { recursive: true });
    fs.writeFileSync(path.join(a.dir, 'settings.json'), 'mine');
    expect(() => make().envFor(a)).toThrow(expect.objectContaining({ status: 400, body: undefined }));
  });

  it('envFor：中身が同じ実ファイルは、断らずに張り直す', () => {
    fs.writeFileSync(path.join(claudeDir, 'settings.json'), 'same');
    const a = store.add({ name: '別' });
    fs.mkdirSync(a.dir, { recursive: true });
    fs.writeFileSync(path.join(a.dir, 'settings.json'), 'same');
    expect(make().envFor(a)).toEqual({ CLAUDE_CONFIG_DIR: a.dir });
    expect(fs.lstatSync(path.join(a.dir, 'settings.json')).isSymbolicLink()).toBe(true);
  });

  it('envFor：張れない項目（Windows の開発者モードが切のファイル）があっても断らず、残りは張ってディレクトリを渡す', () => {
    const a = store.add({ name: '別' });
    fs.writeFileSync(path.join(claudeDir, 'settings.json'), '{}');
    const real = fs.symlinkSync;
    const spy = vi.spyOn(fs, 'symlinkSync').mockImplementation((t, l, ty) => {
      if (String(l).endsWith('settings.json')) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      return real(t, l, ty);
    });
    try {
      expect(make().envFor(a)).toEqual({ CLAUDE_CONFIG_DIR: a.dir });
      expect(fs.existsSync(path.join(a.dir, 'settings.json'))).toBe(false);
      expect(fs.readlinkSync(path.join(a.dir, 'projects'))).toBe(path.join(claudeDir, 'projects'));
    } finally { spy.mockRestore(); }
  });
});

describe('switchAccount（run の寿命は偽物）', () => {
  const launched = { run: { id: 'r-new' } as RunDto, sessionId: 's1', tabs: [] } satisfies LaunchResultDto;
  /** 呼ばれた順を記録する偽の寿命。 */
  function host(o: { body?: boolean; background?: boolean; alive?: boolean; liveFor?: number; cwdOk?: boolean } = {}) {
    const calls: string[] = [];
    let liveLeft = o.liveFor ?? 0;
    const h: SwitchHost = {
      session: (id) => { if (id !== 's1') throw new RunError(404, 'セッションが見つかりません'); return { id: 's1', provider: 'claude-code', provider_session_id: 'u-s1', cwd: home }; },
      hasBody: () => o.body ?? true,
      precheck: () => { if (o.cwdOk === false) throw new RunError(400, 'ディレクトリが見つかりません: x'); },
      isBackground: () => o.background ?? false,
      isLive: () => liveLeft-- > 0,
      aliveRun: () => (o.alive ? ({ id: 'r-old' } as RunDto) : null),
      kill: (runId) => { calls.push(`kill ${runId}`); },
      resume: (sessionId, extra) => { calls.push(`resume ${sessionId} ${extra.account}`); return launched; },
      sleep: async (ms) => { calls.push(`sleep ${ms}`); },
    };
    return { h, calls };
  }

  it('動いている run を止め、レジストリから消えるのを待ってから、選んだアカウントで再開する', async () => {
    const a = store.add({ name: '別' });
    // 断る前の確かめで 1 回は読まれない（run があるので）。止めた後の 2 回はまだ残っている。
    const { h, calls } = host({ alive: true, liveFor: 2 });
    expect(await switchAccount(make(), h, 's1', a.id)).toBe(launched);
    expect(calls).toEqual(['kill r-old', 'sleep 250', 'sleep 250', `resume s1 ${a.id}`]);
  });

  it('止まっているセッションは、何も止めずに再開する', async () => {
    const a = store.add({ name: '別' });
    const { h, calls } = host();
    await switchAccount(make(), h, 's1', a.id);
    expect(calls).toEqual([`resume s1 ${a.id}`]);
  });

  it('断る理由は、止める前に確かめる', async () => {
    const a = store.add({ name: '別' });
    const cases: [Parameters<typeof host>[0], string, number, string][] = [
      [{ alive: true }, 'nope', 400, 'アカウントが見つかりません'],
      [{ alive: true }, 'primary', 409, 'このセッションはすでにそのアカウントで実行中です'],
      [{ alive: true, body: false }, a.id, 400, 'このセッションにはまだトランスクリプトがありません。そのアカウントで新しいセッションを開始してください'],
      [{ alive: true, cwdOk: false }, a.id, 400, 'ディレクトリが見つかりません: x'],
      [{ alive: true, background: true }, a.id, 409, 'バックグラウンドセッションはアカウントを切り替えられません。停止してから、そのアカウントで再開してください'],
      [{ alive: false, liveFor: 99 }, a.id, 409, 'このセッションは hangar の外部で実行中です'],
    ];
    for (const [o, account, status, message] of cases) {
      const { h, calls } = host(o);
      await expect(switchAccount(make(), h, 's1', account), message).rejects.toThrow(expect.objectContaining({ status, message }));
      expect(calls, message).toEqual([]);
    }
  });

  it('知らないセッションは 404 で断る', async () => {
    await expect(switchAccount(make(), host().h, 'nope', 'primary')).rejects.toThrow(expect.objectContaining({ status: 404 }));
  });

  it('アカウントの一覧を持たなければ 400 で断る', async () => {
    await expect(switchAccount(make(false), host().h, 's1', 'primary')).rejects.toThrow(expect.objectContaining({ status: 400, message: 'アカウントが見つかりません' }));
  });

  it('止めたあとも 5 秒残り続けたら 409 で断り、再開しない', async () => {
    const a = store.add({ name: '別' });
    const { h, calls } = host({ alive: true, liveFor: 999 });
    await expect(switchAccount(make(), h, 's1', a.id)).rejects.toThrow(expect.objectContaining({ status: 409, message: expect.stringContaining('直前の Claude Code がまだ終了していません') }));
    expect(calls[0]).toBe('kill r-old');
    expect(calls.filter((c) => c.startsWith('sleep'))).toHaveLength(20);
    expect(calls.some((c) => c.startsWith('resume'))).toBe(false);
  });
});

describe('Codex のアカウント', () => {
  let codexPrimary: string;
  let codexStore: AccountStore;
  const makeCodex = (withCodex = true) => new RunAccounts({ db, claudeDir, store, deviceId: 'd', ...(withCodex ? { codex: { store: codexStore, primaryDir: codexPrimary } } : {}) });
  beforeEach(() => {
    codexPrimary = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-ra-codex-'));
    codexStore = new AccountStore({ home, primaryDir: codexPrimary, homeDir: userHome, file: 'codex-accounts.json', dirPrefix: '.codex-' });
    upsertShared(db, 'sessions', { id: 'c1', provider: 'codex', provider_session_id: 't-c1', cwd: home, home_device: 'd', last_activity_at: 1 }, 'd');
  });
  afterEach(() => { fs.rmSync(codexPrimary, { recursive: true, force: true }); });

  it('Codex の store で引く。Claude のいまのアカウントとは別である', () => {
    const a = codexStore.add({ name: '別' });
    codexStore.setCurrent(a.id);
    const r = makeCodex();
    expect(r.resolve(undefined, 'codex')?.id).toBe(a.id);
    expect(r.resolve(undefined)?.id).toBe('primary');
    expect(() => r.resolve('nope', 'codex')).toThrow(expect.objectContaining({ status: 400 }));
  });

  it('envFor：最初のアカウントは何も足さず、2 つ目は CODEX_HOME を足す', () => {
    const a = codexStore.add({ name: '別' });
    const r = makeCodex();
    expect(r.envFor(codexStore.primary(), 'codex')).toEqual({});
    expect(r.envFor(a, 'codex')).toEqual({ CODEX_HOME: a.dir });
  });

  it('envFor：リンクの場所に別のものがあれば断る', () => {
    fs.writeFileSync(path.join(codexPrimary, 'config.toml'), 'x');
    const a = codexStore.add({ name: '別' });
    fs.mkdirSync(a.dir, { recursive: true });
    fs.writeFileSync(path.join(a.dir, 'config.toml'), 'mine');
    expect(() => makeCodex().envFor(a, 'codex')).toThrow(expect.objectContaining({ status: 400, body: { code: 'account_link_conflict', accountId: a.id, agent: 'codex', files: ['config.toml'] } }));
  });

  it('Codex の store を持たなければ、アカウント無しで起動する', () => {
    const r = makeCodex(false);
    expect(r.resolve('x', 'codex')).toBeNull();
    expect(r.lastUsed('c1', 'codex')).toBeNull();
    expect(r.envFor(null, 'codex')).toEqual({});
  });

  it('lastUsed：この会話の最後の run の Codex のアカウント', () => {
    const a = codexStore.add({ name: '別' });
    upsertShared(db, 'runs', { id: 'rc1', session_id: 'c1', device_id: 'd', kind: 'start', tmux_name: 'hangar-rc1', pid: null, launch_params: JSON.stringify({ account: a.id }), started_at: 5, ended_at: 6, end_reason: 'exited', heartbeat_at: 6 }, 'd');
    expect(makeCodex().lastUsed('c1', 'codex')?.id).toBe(a.id);
  });

  it('switchAccount：Codex の会話は Codex のアカウントで再開し、Codex のいまのアカウントだけ変える', async () => {
    const a = codexStore.add({ name: '別' });
    const calls: string[] = [];
    const h: SwitchHost = {
      session: () => ({ id: 'c1', provider: 'codex', provider_session_id: 't-c1', cwd: home }),
      hasBody: () => false,
      precheck: () => undefined,
      isBackground: () => false,
      isLive: () => false,
      aliveRun: () => ({ id: 'r-old' } as RunDto),
      kill: (id) => { calls.push(`kill ${id}`); },
      resume: async (id, extra) => { calls.push(`resume ${id} ${extra.account}`); return { run: { id: 'r-new' } as RunDto, sessionId: id, tabs: [] }; },
      sleep: async () => undefined,
    };
    await switchAccount(makeCodex(), h, 'c1', a.id);
    expect(calls).toEqual(['kill r-old', `resume c1 ${a.id}`]);
    expect(codexStore.current().id).toBe(a.id);
    expect(store.current().id).toBe('primary');
  });
});
