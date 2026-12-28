import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LiveSessionDto } from '@agent-hangar/shared';
import { openDb, type Db } from './open.ts';
import { softDeleteShared, upsertShared } from './shared.ts';
import { IndexerService } from '../indexer/service.ts';
import { claudeTranscriptSource } from '../provider/claude-code/transcript/source.ts';
import { assignSessions, syncProjectsFromWorkspace } from '../projects/registry.ts';
import { copyFixtureClaudeDir, SESSION_ALPHA, SESSION_BETA, SESSION_OTHER } from '../../test/fixtures.ts';
import { setSessionName } from '../sessions/notes.ts';
import { PEER_STALE_MS, PEERS_FRESH_MS, recordPeers } from '../sync/peers.ts';
import { proposeSessionState, rejectSessionState, setSessionState } from '../sessions/states.ts';
import { orchestratorIdsSource } from '../orchestrator/peerLineage.ts';
import { displayName, getProject, getSession, listDevices, listProjects, listSessions, sessionLock, setOrchestratorSource, setParkingSwitch } from './queries.ts';

let dir: string;
let db: Db;
const live: LiveSessionDto[] = [
  { sessionId: SESSION_ALPHA, status: 'waiting', name: 'renamed', nameSource: 'user', cwd: '/Users/me/workspace/alpha', pid: 1 },
];

beforeEach(async () => {
  dir = copyFixtureClaudeDir();
  db = openDb(':memory:');
  await new IndexerService({ db, deviceId: 'd', transcript: claudeTranscriptSource({ claudeDir: dir }), isRunning: () => false }).fullScan();
  upsertShared(db, 'projects', { id: 'p1', name: 'alpha', status: 'active', is_scratch: 0 }, 'd');
  upsertShared(db, 'project_roots', { id: 'r1', project_id: 'p1', device_id: 'd', path: '/Users/me/workspace/alpha', resolved: 1 }, 'd');
  assignSessions(db, 'd');
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('統括の印（role）', () => {
  it('設定の sessionId と同じ会話にだけ role が付き、ほかの会話は鍵ごと持たない。一覧と 1 件で同じ', () => {
    const all = listSessions(db, []);
    const target = all.find((s) => s.providerSessionId === SESSION_ALPHA)!;
    expect(all.every((s) => !('role' in s))).toBe(true);
    let id: string | null = target.id;
    setOrchestratorSource(db, () => id);
    const withRole = listSessions(db, []);
    expect(withRole.filter((s) => 'role' in s).map((s) => s.id)).toEqual([target.id]);
    expect(withRole.find((s) => s.id === target.id)!.role).toBe('orchestrator');
    expect(getSession(db, [], target.id)!.role).toBe('orchestrator');
    expect('role' in getSession(db, [], withRole.find((s) => s.id !== target.id)!.id)!).toBe(false);
    // 設定が変われば、次に組むときから変わる（DB の列は持たない）。
    id = null;
    expect(listSessions(db, []).every((s) => !('role' in s))).toBe(true);
  });
  it('系譜にある前の統括の会話にも role を付ける（サイドバーに出さない）', () => {
    const all = listSessions(db, []);
    const [a, b] = [all[0]!.id, all[1]!.id];
    setOrchestratorSource(db, () => [a, b]);
    expect(listSessions(db, []).filter((s) => 'role' in s).map((s) => s.id).sort()).toEqual([a, b].sort());
  });
  it('別の PC の devices の行に載った統括の系譜の会話にも role を付ける（この PC で統括を切っていても）', () => {
    const all = listSessions(db, []);
    const [a, b] = [all[0]!.id, all[1]!.id];
    setOrchestratorSource(db, orchestratorIdsSource(db, 'd', () => []));
    expect(listSessions(db, []).every((s) => !('role' in s))).toBe(true);
    const status = JSON.stringify({ accounts: [], agents: [], lan_ips: [], ssh_host_key: null, hangar_version: '1.0.0', orchestrator_ids: [a] });
    upsertShared(db, 'devices', { id: 'host', name: 'host', platform: 'darwin', status }, 'host');
    expect(listSessions(db, []).filter((s) => 'role' in s).map((s) => s.id)).toEqual([a]);
    expect(getSession(db, [], a)!.role).toBe('orchestrator');
    expect('role' in getSession(db, [], b)!).toBe(false);
  });
});

describe('listSessions', () => {
  it('新しい順に、要約と統計と実行状態を付けて返す', () => {
    const list = listSessions(db, live);
    expect(list.map((s) => s.providerSessionId)).toEqual([SESSION_BETA, SESSION_ALPHA, SESSION_OTHER]);
    const alpha = list[1]!;
    expect(alpha).toMatchObject({ projectId: 'p1', name: 'renamed', live: 'waiting', hasTranscript: true, cwd: '/Users/me/workspace/alpha' });
    expect(alpha.summary).toMatchObject({ title: '動画チャンネルの整理', source: 'baseline' });
    expect(alpha.stats).toMatchObject({ turns: 2, model: 'claude-fable-5-1', effort: 'high', filesChanged: 1, prUrl: 'https://github.com/me/alpha/pull/12' });
    const beta = list[0]!;
    expect(beta).toMatchObject({ hasTranscript: false, live: null, name: 'beta の README を書いて', projectId: null });
  });

  it('裏だけ動いている印を、登録から写す', () => {
    const aside = { shell: true, agents: 0 };
    const list = listSessions(db, [{ sessionId: SESSION_ALPHA, status: 'busy', name: null, nameSource: null, cwd: '/Users/me/workspace/alpha', pid: 1, aside }]);
    expect(list.find((s) => s.providerSessionId === SESSION_ALPHA)).toMatchObject({ live: 'busy', liveAside: aside });
    expect(list.find((s) => s.providerSessionId === SESSION_BETA)!.liveAside).toBeNull();
    expect(listSessions(db, live).find((s) => s.providerSessionId === SESSION_ALPHA)!.liveAside).toBeNull();
  });

  it('projectId と ids で絞る', () => {
    expect(listSessions(db, live, { projectId: 'p1' })).toHaveLength(1);
    const id = listSessions(db, live)[0]!.id;
    expect(listSessions(db, live, { ids: [id] }).map((s) => s.id)).toEqual([id]);
    expect(listSessions(db, live, { ids: [] })).toEqual([]);
  });

  it('論理削除したセッションは返さない', () => {
    const alpha = listSessions(db, live).find((s) => s.providerSessionId === SESSION_ALPHA)!;
    db.prepare('update sessions set deleted_at = ? where id = ?').run(Date.now(), alpha.id);
    expect(listSessions(db, live).map((s) => s.providerSessionId)).toEqual([SESSION_BETA, SESSION_OTHER]);
  });
});

describe('getSession', () => {
  it('無ければ null', () => {
    expect(getSession(db, live, 'nope')).toBeNull();
  });

  it('あれば listSessions と同じ形で返す', () => {
    const alpha = listSessions(db, live).find((s) => s.providerSessionId === SESSION_ALPHA)!;
    expect(getSession(db, live, alpha.id)).toEqual(alpha);
  });

  it('名前は session_notes から載せ、DTO の鍵は増やさない。ノート（memo）の鍵は無い', () => {
    const id = listSessions(db, []).find((s) => s.providerSessionId === SESSION_BETA)!.id;
    const before = getSession(db, [], id)!;
    setSessionName(db, 'd', id, 'hangar で付けた名前');
    const after = getSession(db, [], id)!;
    expect(after).toEqual({ ...before, name: 'hangar で付けた名前' });
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    for (const k of ['custom_title', 'customTitle', 'sn_name', 'sn_memo', 'memo']) expect(Object.keys(after)).not.toContain(k);
    expect(listSessions(db, []).find((s) => s.id === id)).toEqual(after);
  });

  it('本文から取得した題名があれば、hangar で付けた名前より先に出す。無ければ hangar の名前、ai-title の順', () => {
    // alpha の本文には Claude Code の側で付けた名前（custom-title）がある。
    const alpha = listSessions(db, []).find((s) => s.providerSessionId === SESSION_ALPHA)!;
    expect(alpha.name).toBe('channels-cleanup');
    setSessionName(db, 'd', alpha.id, 'hangar で付けた名前');
    expect(getSession(db, [], alpha.id)!.name).toBe('channels-cleanup');
    db.prepare('update sessions set custom_title = null where id = ?').run(alpha.id);
    expect(getSession(db, [], alpha.id)!.name).toBe('hangar で付けた名前');
    setSessionName(db, 'd', alpha.id, null);
    expect(getSession(db, [], alpha.id)!.name).toBe(alpha.aiTitle);
  });

  it('論理削除された名前とメモは載せない', () => {
    const id = listSessions(db, []).find((s) => s.providerSessionId === SESSION_BETA)!.id;
    const before = getSession(db, [], id)!;
    setSessionName(db, 'd', id, '名前');
    softDeleteShared(db, 'session_notes', id, 'd', 'session_id');
    expect(getSession(db, [], id)).toEqual(before);
  });

  it('lastTurnAt は、この PC の統計の最後の入力・返答の時刻（last_turn_ts）。統計が無ければ null', () => {
    const alpha = listSessions(db, live).find((s) => s.providerSessionId === SESSION_ALPHA)!;
    expect(alpha.lastTurnAt).toBe((db.prepare('select last_turn_ts t from session_stats where session_id = ?').get(alpha.id) as { t: number }).t);
    expect(alpha.lastTurnAt).toBeTypeOf('number');
    db.prepare('delete from session_stats where session_id = ?').run(alpha.id);
    expect(getSession(db, live, alpha.id)!.lastTurnAt).toBeNull();
  });

  it('transcriptMtime は、この PC の主線の本文の更新時刻だけを見る', () => {
    const alpha = listSessions(db, live).find((s) => s.providerSessionId === SESSION_ALPHA)!;
    db.prepare('update transcript_files set mtime = 1234 where session_id = ? and agent_id is null').run(alpha.id);
    db.prepare('update transcript_files set mtime = 9999 where session_id = ? and agent_id is not null').run(alpha.id);
    db.prepare('insert into transcript_files (path, session_id, agent_id, size, mtime, indexed_bytes, indexer_version, device_id) values (?, ?, null, 1, 5555, 1, 1, ?)').run('/remote/x.jsonl', alpha.id, 'x');
    expect(getSession(db, live, alpha.id)!.transcriptMtime).toBe(1234);
    db.prepare('delete from transcript_files where session_id = ?').run(alpha.id);
    expect(getSession(db, live, alpha.id)!.transcriptMtime).toBeNull();
  });
});

describe('displayName', () => {
  it('利用者が付けた名前、本文の題名、hangar の名前、ai-title、最初の発言の順', () => {
    const l = (nameSource: string): LiveSessionDto => ({ sessionId: 'x', status: 'idle', name: 'L', nameSource, cwd: '', pid: 1 });
    expect(displayName({ custom_title: 'C', name: 'N', ai_title: 'T', first_prompt: 'P' }, l('user'))).toBe('L');
    // 本文の題名は hangar の名前に勝つ。2 つが同じ列にあった頃、後から書く索引の側が残ったのと同じである。
    expect(displayName({ custom_title: 'C', name: 'N', ai_title: 'T', first_prompt: 'P' }, l('derived'))).toBe('C');
    // 写しに自動で付く名前は、索引が題名として採ったとき（/branch の会話）だけ使う。
    const branch = { ...l('user'), name: 'X (Branch)' };
    expect(displayName({ custom_title: 'C', name: null, ai_title: null, first_prompt: null }, branch)).toBe('C');
    expect(displayName({ custom_title: 'X (Branch)', name: null, ai_title: 'T', first_prompt: null }, branch)).toBe('X (Branch)');
    expect(displayName({ custom_title: null, name: 'N', ai_title: 'T', first_prompt: 'P' }, l('derived'))).toBe('N');
    expect(displayName({ custom_title: null, name: null, ai_title: 'T', first_prompt: 'P' }, undefined)).toBe('T');
    expect(displayName({ custom_title: null, name: null, ai_title: null, first_prompt: 'あ'.repeat(50) }, undefined)).toBe('あ'.repeat(40));
    expect(displayName({ custom_title: null, name: null, ai_title: null, first_prompt: null }, undefined)).toBeNull();
  });
});

describe('listProjects', () => {
  it('パス、最終活動、実行中の数を付ける', () => {
    const [p] = listProjects(db, 'd', live);
    expect(p).toMatchObject({
      id: 'p1', name: 'alpha', status: 'active', isScratch: false,
      path: '/Users/me/workspace/alpha', resolved: true,
      runningCount: 1, openTodoCount: 0,
      lastActivityAt: Date.parse('2026-09-01T10:04:00.000Z'),
    });
  });

  it('この端末にルートが無いプロジェクトは path が null で resolved が false', () => {
    upsertShared(db, 'projects', { id: 'p2', name: 'remote-only', status: 'active', is_scratch: 0 }, 'd');
    upsertShared(db, 'project_roots', { id: 'r2', project_id: 'p2', device_id: 'other-device', path: '/elsewhere', resolved: 1 }, 'other-device');
    const p2 = listProjects(db, 'd', live).find((p) => p.id === 'p2')!;
    expect(p2).toMatchObject({ path: null, resolved: false, lastActivityAt: null, runningCount: 0 });
  });

  describe('unresolved（この PC で場所が無いもの）', () => {
    it('場所のあるプロジェクトは null', () => {
      expect(listProjects(db, 'd', live)[0]!.unresolved).toBeNull();
    });

    it('この PC のルートが未解決なら missing で、前のパスを持つ。他の PC の名前は付けない', () => {
      upsertShared(db, 'project_roots', { id: 'r1', project_id: 'p1', device_id: 'd', path: '/Users/me/workspace/alpha', resolved: 0 }, 'd');
      const p = listProjects(db, 'd', live)[0]!;
      expect(p).toMatchObject({ resolved: false, path: '/Users/me/workspace/alpha', unresolved: { kind: 'missing', previousPath: '/Users/me/workspace/alpha', deviceName: null } });
    });

    it('この PC にルートの行が無く、他の PC に行があれば elsewhere で、その PC の名前とパスを持つ', () => {
      upsertShared(db, 'devices', { id: 'other-device', name: 'Work Mac mini', platform: 'darwin', last_seen_at: 1 }, 'other-device');
      upsertShared(db, 'projects', { id: 'p2', name: 'remote-only', status: 'active', is_scratch: 0 }, 'd');
      upsertShared(db, 'project_roots', { id: 'r2', project_id: 'p2', device_id: 'other-device', path: '/elsewhere', resolved: 1 }, 'other-device');
      const p2 = listProjects(db, 'd', live).find((p) => p.id === 'p2')!;
      expect(p2.unresolved).toEqual({ kind: 'elsewhere', previousPath: '/elsewhere', deviceName: 'Work Mac mini' });
    });

    it('どの PC にもルートが無いものは、前のパスも PC の名前も持たない elsewhere', () => {
      upsertShared(db, 'projects', { id: 'p3', name: 'no-roots', status: 'active', is_scratch: 0 }, 'd');
      expect(listProjects(db, 'd', live).find((p) => p.id === 'p3')!.unresolved).toEqual({ kind: 'elsewhere', previousPath: null, deviceName: null });
    });

    it('他の PC に複数の行があれば、いちばん新しく書かれたものを選ぶ', () => {
      upsertShared(db, 'devices', { id: 'old-dev', name: 'Old', platform: 'darwin', last_seen_at: 1 }, 'old-dev');
      upsertShared(db, 'devices', { id: 'new-dev', name: 'New', platform: 'darwin', last_seen_at: 1 }, 'new-dev');
      upsertShared(db, 'projects', { id: 'p2', name: 'multi', status: 'active', is_scratch: 0 }, 'd');
      upsertShared(db, 'project_roots', { id: 'ra', project_id: 'p2', device_id: 'old-dev', path: '/old', resolved: 1 }, 'old-dev');
      db.prepare('update project_roots set updated_at = 100 where id = ?').run('ra');
      upsertShared(db, 'project_roots', { id: 'rb', project_id: 'p2', device_id: 'new-dev', path: '/new', resolved: 1 }, 'new-dev');
      db.prepare('update project_roots set updated_at = 200 where id = ?').run('rb');
      expect(listProjects(db, 'd', live).find((p) => p.id === 'p2')!.unresolved).toMatchObject({ kind: 'elsewhere', previousPath: '/new', deviceName: 'New' });
    });

    it('クイックセッションは、この PC にルートが無くても unresolved にしない', () => {
      upsertShared(db, 'projects', { id: 'sc', name: 'scratch', status: 'active', is_scratch: 1 }, 'd');
      expect(listProjects(db, 'd', live).find((p) => p.id === 'sc')!.unresolved).toBeNull();
    });
  });

  it('ワークスペース登録と組み合わせて動く', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-ws-test-'));
    try {
      const beta = path.join(ws, 'beta');
      fs.mkdirSync(beta, { recursive: true });
      upsertShared(db, 'sessions', { id: 'x', provider: 'claude-code', provider_session_id: 'x', cwd: beta, home_device: 'd' }, 'd');
      syncProjectsFromWorkspace(db, 'd', ws);
      expect(listProjects(db, 'd', live).map((p) => p.name).sort()).toEqual(['alpha', 'beta']);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('getProject', () => {
  it('無ければ null、あれば listProjects と同じ形で返す', () => {
    expect(getProject(db, 'd', live, 'nope')).toBeNull();
    expect(getProject(db, 'd', live, 'p1')).toEqual(listProjects(db, 'd', live)[0]);
  });
});

describe('フェーズ 3 の項目', () => {
  it('openTodoCount はプロジェクトに付く', () => {
    upsertShared(db, 'todos', { id: 't1', project_id: 'p1', text: 'a', done: 0, position: 1, session_id: null }, 'd');
    upsertShared(db, 'todos', { id: 't2', project_id: 'p1', text: 'b', done: 1, position: 2, session_id: null }, 'd');
    upsertShared(db, 'todos', { id: 't3', project_id: 'p1', text: 'c', done: 0, position: 3, session_id: null }, 'd');
    db.prepare('update todos set deleted_at = 1 where id = ?').run('t3');
    // Claude の提案は、利用者が受け入れるまで未完に数えない。
    upsertShared(db, 'todos', { id: 't4', project_id: 'p1', text: 'd', done: 0, position: 4, session_id: null, suggested_at: 1, suggested_note: null }, 'd');
    const p = getProject(db, 'd', live, 'p1')!;
    expect(p.openTodoCount).toBe(1);
    expect(listProjects(db, 'd', live)[0]).toMatchObject({ openTodoCount: 1 });
  });
  it('statusline の値が stats に乗り、無ければ索引の値', () => {
    const alpha = listSessions(db, live).find((s) => s.providerSessionId === SESSION_ALPHA)!;
    expect(alpha.stats).toMatchObject({ model: 'claude-fable-5-1', effort: 'high', contextPercent: null, costUsd: null });
    db.prepare('insert into session_live_stats (provider_session_id, model, effort, context_used, context_size, cost_usd, updated_at) values (?,?,?,?,?,?,?)').run(SESSION_ALPHA, 'claude-opus-4-1', 'max', 50_000, 200_000, 0.1234, 1);
    const again = getSession(db, live, alpha.id)!;
    expect(again.stats).toMatchObject({ model: 'claude-opus-4-1', effort: 'max', contextPercent: 25, costUsd: 0.1234 });
  });
  it('文脈の量（context_used）も stats の contextTokens に乗り、無ければ記録の値', () => {
    const alpha = listSessions(db, live).find((s) => s.providerSessionId === SESSION_ALPHA)!;
    expect(alpha.stats.contextTokens).toEqual(expect.any(Number));
    db.prepare('insert into session_live_stats (provider_session_id, model, effort, context_used, context_size, cost_usd, updated_at) values (?,?,?,?,?,?,?)').run(SESSION_ALPHA, 'lmstudio/qwen3.8-27b', null, 13_600, null, 0, 1);
    expect(getSession(db, live, alpha.id)!.stats).toMatchObject({ contextTokens: 13_600, contextPercent: null, costUsd: 0 });
  });
  describe('記録から出した文脈の量（statusline が無い会話）', () => {
    const alphaId = () => listSessions(db, []).find((s) => s.providerSessionId === SESSION_ALPHA)!.id;
    const setRecord = (tokens: number | null, model: string | null) => db.prepare('update session_stats set context_tokens = ?, context_model = ? where session_id = ?').run(tokens, model, alphaId());
    const liveRow = (sid: string, model: string, used: number | null, size: number | null, at = 1) =>
      db.prepare('insert into session_live_stats (provider_session_id, model, effort, context_used, context_size, cost_usd, updated_at) values (?,?,?,?,?,?,?)').run(sid, model, null, used, size, null, at);
    it('statusline が無ければ記録の値を使い、コンテキストウィンドウが分からなければ contextSize と割合は null', () => {
      setRecord(448_000, 'claude-x');
      expect(getSession(db, live, alphaId())!.stats).toMatchObject({ contextTokens: 448_000, contextSize: null, contextPercent: null });
    });
    it('コンテキストウィンドウは、同じモデルで statusline が最後に送った大きさから引く', () => {
      setRecord(448_000, 'claude-x');
      liveRow('other-1', 'claude-x', 10, 200_000, 1);
      liveRow('other-2', 'claude-x', 10, 1_000_000, 5);
      liveRow('other-3', 'claude-y', 10, 64_000, 9);
      expect(getSession(db, live, alphaId())!.stats).toMatchObject({ contextTokens: 448_000, contextSize: 1_000_000, contextPercent: 44.8 });
    });
    it('statusline がコンテキストウィンドウを持つ会話は、その値を使う（記録より優先）', () => {
      setRecord(1, 'claude-x');
      liveRow(SESSION_ALPHA, 'claude-x', 50_000, 200_000);
      expect(getSession(db, live, alphaId())!.stats).toMatchObject({ contextTokens: 50_000, contextSize: 200_000, contextPercent: 25 });
    });
    it('どちらも無ければ、渡された contextSizeOf でモデルから引く', () => {
      setRecord(32_000, 'claude-z');
      expect(getSession(db, live, alphaId(), { contextSizeOf: (m) => (m === 'claude-z' ? 128_000 : null) })!.stats).toMatchObject({ contextSize: 128_000, contextPercent: 25 });
    });
  });
  it('cwd がちょうどクイックセッションのディレクトリなら fromScratch は偽', () => {
    upsertShared(db, 'projects', { id: 'scratch', name: 'クイックセッション', status: 'active', is_scratch: 1 }, 'd');
    upsertShared(db, 'project_roots', { id: 'rs', project_id: 'scratch', device_id: 'd', path: '/Users/me/.agent-hangar/scratch', resolved: 1 }, 'd');
    const alpha = listSessions(db, live).find((s) => s.providerSessionId === SESSION_ALPHA)!;
    // クイックセッションの起動は必ず <root>/<yyyymmdd-HHmmss> に入るので、ルート自身は下に含めない。
    db.prepare('update sessions set cwd = ? where id = ?').run('/Users/me/.agent-hangar/scratch', alpha.id);
    expect(getSession(db, live, alpha.id)!.fromScratch).toBe(false);
    // 名前がルートで始まるだけの隣のディレクトリも下ではない。
    db.prepare('update sessions set cwd = ? where id = ?').run('/Users/me/.agent-hangar/scratchpad', alpha.id);
    expect(getSession(db, live, alpha.id)!.fromScratch).toBe(false);
  });
  it('別の端末のクイックセッションのディレクトリでは fromScratch が反転しない', () => {
    upsertShared(db, 'projects', { id: 'scratch', name: 'クイックセッション', status: 'active', is_scratch: 1 }, 'd');
    upsertShared(db, 'project_roots', { id: 'rs', project_id: 'scratch', device_id: 'd', path: '/Users/me/.agent-hangar/scratch', resolved: 1 }, 'd');
    upsertShared(db, 'projects', { id: 'scratch-other', name: 'クイックセッション', status: 'active', is_scratch: 1 }, 'other');
    upsertShared(db, 'project_roots', { id: 'rs-other', project_id: 'scratch-other', device_id: 'other', path: '/Users/other/.agent-hangar/scratch', resolved: 1 }, 'other');
    // 別の端末のルートの方が新しくても、この端末のセッションの判定には使わない。
    db.prepare('update project_roots set updated_at = ? where id = ?').run(Date.now() + 1000, 'rs-other');
    const alpha = listSessions(db, live).find((s) => s.providerSessionId === SESSION_ALPHA)!;
    db.prepare('update sessions set cwd = ? where id = ?').run('/Users/me/.agent-hangar/scratch/20260901-100000', alpha.id);
    expect(getSession(db, live, alpha.id)!.fromScratch).toBe(true);
    db.prepare('update sessions set cwd = ? where id = ?').run('/Users/other/.agent-hangar/scratch/20260901-100000', alpha.id);
    expect(getSession(db, live, alpha.id)!.fromScratch).toBe(false);
  });
  it('場所が quick-sessions に替わった後も、前のディレクトリ（scratch）の下で始めた会話は fromScratch のまま。利用者の scratch という名前のフォルダは入れない', () => {
    upsertShared(db, 'projects', { id: 'scratch', name: 'クイックセッション', status: 'active', is_scratch: 1 }, 'd');
    upsertShared(db, 'project_roots', { id: 'rs', project_id: 'scratch', device_id: 'd', path: '/Users/me/.agent-hangar/quick-sessions', resolved: 1 }, 'd');
    const alpha = listSessions(db, live).find((s) => s.providerSessionId === SESSION_ALPHA)!;
    for (const cwd of ['/Users/me/.agent-hangar/quick-sessions/20261016-100000', '/Users/me/.agent-hangar/scratch/20260901-100000']) {
      db.prepare('update sessions set cwd = ? where id = ?').run(cwd, alpha.id);
      expect(getSession(db, live, alpha.id)!.fromScratch).toBe(true);
    }
    for (const cwd of ['/Users/me/.agent-hangar/scratch', '/Users/me/workspace/scratch/notes', '/Users/me/.agent-hangar/scratchpad/x']) {
      db.prepare('update sessions set cwd = ? where id = ?').run(cwd, alpha.id);
      expect(getSession(db, live, alpha.id)!.fromScratch).toBe(false);
    }
  });
  it('fromScratch はクイックセッションの下にあって別のプロジェクトに属するときだけ真', () => {
    upsertShared(db, 'projects', { id: 'scratch', name: 'クイックセッション', status: 'active', is_scratch: 1 }, 'd');
    upsertShared(db, 'project_roots', { id: 'rs', project_id: 'scratch', device_id: 'd', path: '/Users/me/.agent-hangar/scratch', resolved: 1 }, 'd');
    const alpha = listSessions(db, live).find((s) => s.providerSessionId === SESSION_ALPHA)!;
    expect(alpha.fromScratch).toBe(false);
    db.prepare('update sessions set cwd = ? where id = ?').run('/Users/me/.agent-hangar/scratch/20260901-100000', alpha.id);
    expect(getSession(db, live, alpha.id)!.fromScratch).toBe(true);
    db.prepare("update sessions set project_id = 'scratch' where id = ?").run(alpha.id);
    expect(getSession(db, live, alpha.id)!.fromScratch).toBe(false);
  });
});

describe('ロックと remoteOnly と端末一覧', () => {
  const NOW = 1_700_000_000_000;
  const setup = (): Db => {
    const d2 = openDb(':memory:');
    upsertShared(d2, 'devices', { id: 'dev-a', name: 'mac', platform: 'darwin', last_seen_at: NOW }, 'dev-a');
    upsertShared(d2, 'devices', { id: 'dev-b', name: 'mini', platform: 'darwin', last_seen_at: NOW - 1000 }, 'dev-b');
    upsertShared(d2, 'sessions', { id: 's1', provider: 'claude-code', provider_session_id: 'u1', cwd: '/w/a', home_device: 'dev-b' }, 'dev-b');
    return d2;
  };
  const addRun = (d2: Db, o: { id: string; device: string; heartbeat: number; ended?: number | null; startedAt?: number; live?: Record<string, unknown> }) =>
    upsertShared(d2, 'runs', { id: o.id, session_id: 's1', device_id: o.device, kind: 'start', tmux_name: `hangar-${o.id}`, pid: null, launch_params: '{}', started_at: o.startedAt ?? NOW - 60_000, ended_at: o.ended ?? null, end_reason: o.ended ? 'exited' : null, heartbeat_at: o.heartbeat, ...o.live }, o.device);
  const one = (d2: Db) => listSessions(d2, [], { deviceId: 'dev-a', now: () => NOW })[0]!;

  /** dev-b を、Worker が ageMs 前に見た PC として覚える（pull の応答の peers）。 */
  const seen = (d2: Db, peers: { id: string; age: number | null }[], localNow = NOW) =>
    recordPeers(d2, { selfDeviceId: 'dev-a', peers: peers.map((p) => ({ id: p.id, lastSeenAt: p.age === null ? null : 9_000_000 - p.age })), workerNow: 9_000_000, localNow });

  it('他端末の生きた run をロックとして出し、自端末と終わった run は出さない。heartbeatAt はその PC の最終接続', () => {
    const d2 = setup();
    seen(d2, [{ id: 'dev-b', age: 30_000 }]);
    expect(one(d2).lock).toBeNull();
    addRun(d2, { id: 'r-old', device: 'dev-b', heartbeat: NOW - 300_000, ended: NOW - 200_000 });
    expect(one(d2).lock).toBeNull();
    addRun(d2, { id: 'r-self', device: 'dev-a', heartbeat: NOW });
    expect(one(d2).lock).toBeNull();
    addRun(d2, { id: 'r-b', device: 'dev-b', heartbeat: 1 });
    expect(one(d2).lock).toEqual({ deviceId: 'dev-b', deviceName: 'mini', runId: 'r-b', heartbeatAt: NOW - 30_000, stale: false, live: null, liveAt: null, reason: null, aside: null });
    expect(getSession(d2, [], 's1', { deviceId: 'dev-a', now: () => NOW })!.lock!.runId).toBe('r-b');
  });

  it('run の行の live_status・live_reason・live_at をロックに載せる（lockMap と sessionLock の両方）', () => {
    const d2 = setup();
    seen(d2, [{ id: 'dev-b', age: 0 }]);
    addRun(d2, { id: 'r-b', device: 'dev-b', heartbeat: 1, live: { live_status: 'waiting', live_reason: 'permission', live_at: NOW - 5000 } });
    expect(one(d2).lock).toMatchObject({ live: 'waiting', liveAt: NOW - 5000, reason: 'permission' });
    expect(getSession(d2, [], 's1', { deviceId: 'dev-a', now: () => NOW })!.lock).toMatchObject({ live: 'waiting', liveAt: NOW - 5000, reason: 'permission' });
  });

  it('run の行の live_aside（裏だけの印）をロックに載せる。読めない値は無いものとする', () => {
    const d2 = setup();
    seen(d2, [{ id: 'dev-b', age: 0 }]);
    addRun(d2, { id: 'r-b', device: 'dev-b', heartbeat: 1, live: { live_status: 'busy', live_at: NOW - 5000, live_aside: JSON.stringify({ shell: true, agents: 0 }) } });
    expect(one(d2).lock).toMatchObject({ live: 'busy', aside: { shell: true, agents: 0 } });
    expect(sessionLock(d2, 'dev-a', 's1', NOW)!.aside).toEqual({ shell: true, agents: 0 });
    addRun(d2, { id: 'r-b', device: 'dev-b', heartbeat: 1, live: { live_status: 'busy', live_at: NOW - 5000, live_aside: 'oops' } });
    expect(one(d2).lock!.aside).toBeNull();
  });

  it('同じ端末に生きた run が複数あれば、後から起きた 1 件を採る', () => {
    const d2 = setup();
    seen(d2, [{ id: 'dev-b', age: 0 }]);
    addRun(d2, { id: 'r-b2', device: 'dev-b', heartbeat: 1, startedAt: NOW - 10_000 });
    addRun(d2, { id: 'r-b1', device: 'dev-b', heartbeat: 1, startedAt: NOW - 90_000 });
    expect(one(d2).lock).toMatchObject({ runId: 'r-b2' });
  });

  it('論理削除した run はロックにしない', () => {
    const d2 = setup();
    addRun(d2, { id: 'r-b', device: 'dev-b', heartbeat: NOW });
    expect(one(d2).lock).not.toBeNull();
    softDeleteShared(d2, 'runs', 'r-b', 'dev-b');
    expect(one(d2).lock).toBeNull();
  });

  it('devices に行が無ければ端末 ID をそのまま名前にする', () => {
    const d2 = setup();
    addRun(d2, { id: 'r-c', device: 'dev-c', heartbeat: NOW });
    expect(one(d2).lock).toMatchObject({ deviceId: 'dev-c', deviceName: 'dev-c' });
  });

  it('その PC の年齢が PEER_STALE_MS を超えたら stale。ちょうどはまだ stale ではない', () => {
    const d2 = setup();
    addRun(d2, { id: 'r-b', device: 'dev-b', heartbeat: NOW });
    seen(d2, [{ id: 'dev-b', age: PEER_STALE_MS + 1 }]);
    expect(one(d2).lock).toMatchObject({ stale: true, heartbeatAt: NOW - PEER_STALE_MS - 1 });
    seen(d2, [{ id: 'dev-b', age: PEER_STALE_MS }]);
    expect(one(d2).lock).toMatchObject({ stale: false });
  });

  it('run の heartbeat が新しくても、受け取ったばかりの peers に居ない、Worker がまだ見ていない PC は stale', () => {
    const d2 = setup();
    addRun(d2, { id: 'r-b', device: 'dev-b', heartbeat: NOW });
    seen(d2, [{ id: 'dev-a', age: 0 }]);
    expect(one(d2).lock).toMatchObject({ stale: true });
    seen(d2, [{ id: 'dev-b', age: null }]);
    expect(one(d2).lock).toMatchObject({ stale: true });
  });

  it('peers を受け取っていないか、受け取ってから PEERS_FRESH_MS を過ぎていれば、分からないので stale にしない', () => {
    const d2 = setup();
    addRun(d2, { id: 'r-b', device: 'dev-b', heartbeat: NOW });
    // 受け取っていない。最終接続は分からないので、run の行の時刻を見せる。
    expect(one(d2).lock).toMatchObject({ stale: false, heartbeatAt: NOW });
    // 古い覚えでは、居ない、まだ見ていない、年齢超過のどれでも stale にしない。
    seen(d2, [{ id: 'dev-a', age: 0 }], NOW - PEERS_FRESH_MS - 1);
    expect(one(d2).lock).toMatchObject({ stale: false });
    seen(d2, [{ id: 'dev-b', age: null }], NOW - PEERS_FRESH_MS - 1);
    expect(one(d2).lock).toMatchObject({ stale: false });
    seen(d2, [{ id: 'dev-b', age: PEER_STALE_MS + 1 }], NOW - PEERS_FRESH_MS - 1);
    expect(one(d2).lock).toMatchObject({ stale: false });
    // ちょうど PEERS_FRESH_MS ならまだ新しい覚えとして使う。
    seen(d2, [{ id: 'dev-b', age: null }], NOW - PEERS_FRESH_MS);
    expect(one(d2).lock).toMatchObject({ stale: true });
  });

  it('sessionLock はほかの PC の生きた run を返し、一覧のロックと同じ値になる', () => {
    const d2 = setup();
    seen(d2, [{ id: 'dev-b', age: 10_000 }]);
    addRun(d2, { id: 'r1', device: 'dev-b', heartbeat: NOW - 10_000 });
    expect(sessionLock(d2, 'dev-a', 's1', NOW)).toEqual({ deviceId: 'dev-b', deviceName: 'mini', runId: 'r1', heartbeatAt: NOW - 10_000, stale: false, live: null, liveAt: null, reason: null, aside: null });
    expect(sessionLock(d2, 'dev-a', 's1', NOW)).toEqual(one(d2).lock);
  });

  it('sessionLock はその PC を Worker が PEER_STALE_MS より前から見ていなければ stale、自分の run や終わった run、別の会話なら null', () => {
    const d2 = setup();
    seen(d2, [{ id: 'dev-b', age: PEER_STALE_MS + 1 }]);
    addRun(d2, { id: 'r1', device: 'dev-b', heartbeat: NOW });
    expect(sessionLock(d2, 'dev-a', 's1', NOW)).toMatchObject({ stale: true });
    expect(sessionLock(d2, 'dev-b', 's1', NOW)).toBeNull();
    expect(sessionLock(d2, 'dev-a', 's2', NOW)).toBeNull();
    d2.prepare("update runs set ended_at = ?, end_reason = 'exited' where id = 'r1'").run(NOW);
    expect(sessionLock(d2, 'dev-a', 's1', NOW)).toBeNull();
  });

  it('ほかの PC の run の始まりより後に Done か Archived を付けたら、止まるのを待たずに parked にする。ロックは残す', () => {
    const d2 = setup();
    addRun(d2, { id: 'r-b', device: 'dev-b', heartbeat: NOW, startedAt: NOW - 60_000 });
    expect(one(d2).parked).toBe(false);
    setSessionState(d2, 'dev-a', 's1', { status: 'done', setBy: 'user', now: NOW - 1000 });
    expect(one(d2).parked).toBe(true);
    expect(one(d2).lock).toMatchObject({ runId: 'r-b' });
    expect(getSession(d2, [], 's1', { deviceId: 'dev-a', now: () => NOW })!.parked).toBe(true);
    setSessionState(d2, 'dev-a', 's1', { status: 'archived', setBy: 'conversation', now: NOW - 500 });
    expect(one(d2).parked).toBe(true);
  });

  it('到着した動き（runs.live_status）が作業中か入力待ちなら、印があっても parked にしない。休みなら parked', () => {
    const d2 = setup();
    addRun(d2, { id: 'r-b', device: 'dev-b', heartbeat: NOW, startedAt: NOW - 60_000 });
    setSessionState(d2, 'dev-a', 's1', { status: 'done', setBy: 'conversation', now: NOW - 1000 });
    const liveAs = (v: string) => d2.prepare('update runs set live_status = ?, live_at = ? where id = ?').run(v, NOW, 'r-b');
    liveAs('busy');
    expect(one(d2).parked).toBe(false);
    liveAs('waiting');
    expect(one(d2).parked).toBe(false);
    liveAs('idle');
    expect(one(d2).parked).toBe(true);
  });

  it('ほかの PC の run が印より後に起きた（再開した）、Paused、自動の停止が切、なら parked にしない', () => {
    const d2 = setup();
    setSessionState(d2, 'dev-a', 's1', { status: 'done', setBy: 'user', now: NOW - 60_000 });
    addRun(d2, { id: 'r-b', device: 'dev-b', heartbeat: NOW, startedAt: NOW - 10_000 });
    expect(one(d2).parked).toBe(false);
    const d3 = setup();
    addRun(d3, { id: 'r-b', device: 'dev-b', heartbeat: NOW, startedAt: NOW - 60_000 });
    setSessionState(d3, 'dev-a', 's1', { status: 'paused', setBy: 'user', now: NOW - 1000 });
    expect(one(d3).parked).toBe(false);
    setSessionState(d3, 'dev-a', 's1', { status: 'done', setBy: 'user', now: NOW - 1000 });
    setParkingSwitch(d3, () => false);
    expect(one(d3).parked).toBe(false);
  });

  it('deviceId を渡さなければロックを計算しない', () => {
    const d2 = setup();
    addRun(d2, { id: 'r-b', device: 'dev-b', heartbeat: NOW });
    expect(listSessions(d2, [])[0]!.lock).toBeNull();
    expect(getSession(d2, [], 's1')!.lock).toBeNull();
  });

  it('コピーだけのセッションは hasTranscript が true で remoteOnly も true', () => {
    const d2 = setup();
    const ins = d2.prepare('insert into transcript_files (path, session_id, agent_id, device_id, size, mtime, indexed_bytes, indexer_version) values (?,?,?,?,?,?,?,?)');
    expect(one(d2)).toMatchObject({ hasTranscript: false, remoteOnly: false });
    ins.run('/h/remote/dev-b/projects/-w-a/u1.jsonl', 's1', null, 'dev-b', 10, 1, 10, 1);
    expect(one(d2)).toMatchObject({ hasTranscript: true, remoteOnly: true });
    ins.run('/h/.claude/projects/-w-a/u1.jsonl', 's1', null, null, 10, 1, 10, 1);
    expect(one(d2)).toMatchObject({ hasTranscript: true, remoteOnly: false });
  });

  it('副エージェントのコピーだけでは hasTranscript を立てない', () => {
    const d2 = setup();
    d2.prepare('insert into transcript_files (path, session_id, agent_id, device_id, size, mtime, indexed_bytes, indexer_version) values (?,?,?,?,?,?,?,?)')
      .run('/h/remote/dev-b/projects/-w-a/sub.jsonl', 's1', 'agent-1', 'dev-b', 10, 1, 10, 1);
    expect(one(d2)).toMatchObject({ hasTranscript: false, remoteOnly: false });
  });

  it('端末一覧は最終確認の新しい順で、自端末に印を付ける', () => {
    const d2 = setup();
    expect(listDevices(d2, 'dev-a')).toEqual([
      { id: 'dev-a', name: 'mac', platform: 'darwin', lastSeenAt: NOW, self: true, shell: null },
      { id: 'dev-b', name: 'mini', platform: 'darwin', lastSeenAt: NOW - 1000, self: false, shell: null },
    ]);
    softDeleteShared(d2, 'devices', 'dev-b', 'dev-a');
    expect(listDevices(d2, 'dev-a').map((d) => d.id)).toEqual(['dev-a']);
  });
  it('端末ごとの包み方の状態を読み、知らない値と古い端末は null にする', () => {
    const d2 = setup();
    d2.prepare("update devices set shell_hook = 'on' where id = 'dev-a'").run();
    d2.prepare("update devices set shell_hook = 'garbage' where id = 'dev-b'").run();
    expect(listDevices(d2, 'dev-a').map((d) => d.shell)).toEqual(['on', null]);
  });

  it('last_seen_at が null の端末は末尾で、同順位は名前順', () => {
    const d2 = setup();
    upsertShared(d2, 'devices', { id: 'dev-z', name: 'zulu', platform: 'linux', last_seen_at: null }, 'dev-z');
    upsertShared(d2, 'devices', { id: 'dev-c', name: 'charlie', platform: 'linux', last_seen_at: null }, 'dev-c');
    expect(listDevices(d2, 'dev-a').map((d) => d.id)).toEqual(['dev-a', 'dev-b', 'dev-c', 'dev-z']);
    expect(listDevices(d2, 'dev-a').find((d) => d.id === 'dev-z')).toMatchObject({ lastSeenAt: null, self: false, shell: null });
  });
});

describe('実行中のセッションの activity', () => {
  const put = () => db.prepare('insert or replace into session_activity (session_id, tool, summary, tool_id, question, updated_at) values (?,?,?,?,?,?)');
  it('実行中なら最後の呼び出しと問いを載せ、実行中でなければ null', () => {
    const all = listSessions(db, live);
    const alpha = all.find((s) => s.providerSessionId === SESSION_ALPHA)!;
    const beta = all.find((s) => s.providerSessionId === SESSION_BETA)!;
    put().run(alpha.id, 'AskUserQuestion', 'AskUserQuestion', 'q1', 'どちらにしますか？', 1);
    put().run(beta.id, 'Edit', 'b.ts', 't1', null, 1);
    const again = listSessions(db, live);
    expect(again.find((s) => s.id === alpha.id)!.activity).toEqual({ tool: 'AskUserQuestion', summary: 'AskUserQuestion', question: 'どちらにしますか？' });
    expect(again.find((s) => s.id === beta.id)!.activity).toBeNull();
  });
  it('実行中でも、呼び出しがまだ無ければ null', () => {
    db.prepare('delete from session_activity').run();
    expect(listSessions(db, live).find((s) => s.providerSessionId === SESSION_ALPHA)!.activity).toBeNull();
  });
});

describe('セッションの状態', () => {
  const alphaId = () => (db.prepare('select id from sessions where provider_session_id = ?').get(SESSION_ALPHA) as { id: string }).id;
  it('行が無ければ null、あれば状態と提案を載せ、rejected_at は載せない', () => {
    expect(getSession(db, [], alphaId())!.state).toBeNull();
    proposeSessionState(db, 'd', alphaId(), { status: 'paused', note: '明日 CPU を見る', returnOn: '2026-10-02', source: 'exit', now: 500 });
    expect(getSession(db, [], alphaId())!.state).toEqual({ status: null, note: null, returnOn: null, returnTime: null, setBy: null, setAt: null, candidate: { status: 'paused', note: '明日 CPU を見る', returnOn: '2026-10-02', returnTime: null, source: 'exit', at: 500, onReminder: 'notify' } });
    rejectSessionState(db, 'd', alphaId(), 600);
    const rejected = getSession(db, [], alphaId())!.state!;
    expect(rejected.candidate).toBeNull();
    expect(Object.keys(rejected)).not.toContain('rejectedAt');
    setSessionState(db, 'd', alphaId(), { status: 'done', note: '直した', setBy: 'conversation', now: 700 });
    expect(listSessions(db, []).find((s) => s.id === alphaId())!.state).toEqual({ status: 'done', note: '直した', returnOn: null, returnTime: null, setBy: 'conversation', setAt: 700, candidate: null });
  });
  it('状態を付けても一覧の件数と並びは変わらない', () => {
    const before = listSessions(db, []).map((s) => s.id);
    setSessionState(db, 'd', alphaId(), { status: 'archived', setBy: 'user' });
    expect(listSessions(db, []).map((s) => s.id)).toEqual(before);
  });
});

describe('止まっている理由（waitingFor、permission、limit）', () => {
  const alphaId = () => (db.prepare('select id from sessions where provider_session_id = ?').get(SESSION_ALPHA) as { id: string }).id;
  const one = (o: Partial<LiveSessionDto>): LiveSessionDto[] => [{ sessionId: SESSION_ALPHA, status: 'idle', name: null, nameSource: null, cwd: '/Users/me/workspace/alpha', pid: 1, ...o }];
  const RESETS = 1_800_000_000_000;
  const putLimit = (auto = 1) => db.prepare('insert or replace into session_limits (session_id, kind, resets_at, auto, hit_at) values (?,?,?,?,?)').run(alphaId(), 'five_hour', RESETS, auto, RESETS - 3_600_000);

  it('登録の waitingFor と許可の中身を写す。無ければ null', () => {
    const ask = { tool: 'Bash', input: 'npm test', description: null };
    expect(getSession(db, one({ status: 'waiting', waitingFor: 'permission', permission: ask }), alphaId())).toMatchObject({ waitingFor: 'permission', permission: ask });
    expect(getSession(db, one({ status: 'busy' }), alphaId())).toMatchObject({ waitingFor: null, permission: null });
  });
  it('使用制限の行は実行中のときだけ載せ、猶予を過ぎたら reset にする', () => {
    putLimit();
    expect(getSession(db, one({}), alphaId(), { now: () => RESETS - 1000 })!.limit).toEqual({ kind: 'five_hour', resetsAt: RESETS, auto: true, reset: false, autoSentAt: null, autoFailed: false });
    // 自動で続く予約のあるものは、自動の続きの遅れ（実測で 70 秒から 90 秒）を見込んで長めに待つ。
    expect(getSession(db, one({}), alphaId(), { now: () => RESETS + 90_000 })!.limit).toMatchObject({ reset: false });
    expect(getSession(db, one({}), alphaId(), { now: () => RESETS + 150_000 })!.limit).toMatchObject({ reset: true });
    putLimit(0);
    expect(getSession(db, one({}), alphaId(), { now: () => RESETS + 90_000 })!.limit).toMatchObject({ auto: false, reset: true });
    expect(getSession(db, [], alphaId())!.limit).toBeNull();
    expect(listSessions(db, one({}), { now: () => RESETS - 1000 }).find((s) => s.id === alphaId())!.limit).toMatchObject({ kind: 'five_hour' });
  });
  it('使用制限の行の自動の続きの印（送った時刻と、送れなかったこと）を載せる', () => {
    putLimit(0);
    db.prepare('update session_limits set auto_sent_at = 7, auto_failed_at = 9').run();
    expect(getSession(db, one({}), alphaId(), { now: () => RESETS + 90_000 })!.limit).toMatchObject({ reset: true, autoSentAt: 7, autoFailed: true });
  });
  it('使用制限で止まっている間は、区切りを付けていても parked にしない。猶予を過ぎたら parked に戻る', () => {
    setSessionState(db, 'd', alphaId(), { status: 'done', setBy: 'user', now: 5000 });
    db.prepare("insert into runs (id, session_id, device_id, kind, tmux_name, pid, launch_params, started_at, heartbeat_at, updated_at, origin_device) values ('r1', ?, 'd', 'start', 'h', null, '{}', 1000, 1000, 1000, 'd')").run(alphaId());
    putLimit(0);
    expect(getSession(db, one({}), alphaId(), { deviceId: 'd', now: () => RESETS - 1000 })!.parked).toBe(false);
    expect(getSession(db, one({}), alphaId(), { deviceId: 'd', now: () => RESETS + 90_000 })!.parked).toBe(true);
  });
});

describe('区切りを付けて休みのまま残っているセッション（parked）', () => {
  const alphaId = () => (db.prepare('select id from sessions where provider_session_id = ?').get(SESSION_ALPHA) as { id: string }).id;
  // 登録の procStart は UTC の ps の lstart で、秒までしか持たない。
  const PROC_START = 'Fri Oct  2 02:30:05 2026';
  const STARTED = Date.UTC(2026, 9, 2, 2, 30, 5);
  const idle = (o: Partial<LiveSessionDto> = {}): LiveSessionDto[] => [{ sessionId: SESSION_ALPHA, status: 'idle', name: null, nameSource: null, cwd: '/Users/me/workspace/alpha', pid: 1, procStart: PROC_START, ...o }];
  const addRun = (o: { id: string; started: number; ended?: number; reason?: string }) =>
    upsertShared(db, 'runs', { id: o.id, session_id: alphaId(), device_id: 'd', kind: 'start', tmux_name: `hangar-${o.id}`, pid: null, launch_params: '{}', started_at: o.started, ended_at: o.ended ?? null, end_reason: o.reason ?? null, heartbeat_at: o.started }, 'd');

  it('印が付いていて、休みで、プロセスの起動が印より前なら真', () => {
    setSessionState(db, 'd', alphaId(), { status: 'done', setBy: 'conversation', now: STARTED + 60_000 });
    expect(getSession(db, idle(), alphaId())!.parked).toBe(true);
    expect(listSessions(db, idle()).find((s) => s.id === alphaId())!.parked).toBe(true);
  });
  it('自動の停止を設定で切っている間は偽。止めないので、動いているものとして見せる', () => {
    setSessionState(db, 'd', alphaId(), { status: 'done', setBy: 'conversation', now: STARTED + 60_000 });
    let on = false;
    setParkingSwitch(db, () => on);
    expect(getSession(db, idle(), alphaId())!.parked).toBe(false);
    expect(listSessions(db, idle()).find((s) => s.id === alphaId())!.parked).toBe(false);
    on = true;
    expect(getSession(db, idle(), alphaId())!.parked).toBe(true);
  });
  it('印なし、作業中、入力待ち、動いていないものは偽', () => {
    expect(getSession(db, idle(), alphaId())!.parked).toBe(false);
    setSessionState(db, 'd', alphaId(), { status: 'done', setBy: 'user', now: STARTED + 60_000 });
    expect(getSession(db, idle({ status: 'busy' }), alphaId())!.parked).toBe(false);
    expect(getSession(db, idle({ status: 'waiting' }), alphaId())!.parked).toBe(false);
    expect(getSession(db, [], alphaId())!.parked).toBe(false);
  });
  it('印より後に起動したプロセス（再開したもの）は偽', () => {
    setSessionState(db, 'd', alphaId(), { status: 'done', setBy: 'user', now: STARTED - 60_000 });
    expect(getSession(db, idle(), alphaId())!.parked).toBe(false);
  });
  it('登録に起動時刻が無ければ、生きた run の始まりで比べる', () => {
    setSessionState(db, 'd', alphaId(), { status: 'done', setBy: 'user', now: 5000 });
    const noStart = idle();
    delete noStart[0]!.procStart;
    // run も無ければ分からないので偽。
    expect(getSession(db, noStart, alphaId())!.parked).toBe(false);
    addRun({ id: 'r-old', started: 1000, ended: 2000, reason: 'exited' });
    expect(getSession(db, noStart, alphaId())!.parked).toBe(false);
    addRun({ id: 'r-alive', started: 3000 });
    expect(getSession(db, noStart, alphaId())!.parked).toBe(true);
  });
  it('生きた run の始まりは、この端末の run だけを見る。他の端末に残った行で止めない', () => {
    setSessionState(db, 'd', alphaId(), { status: 'done', setBy: 'user', now: 5000 });
    const noStart = idle();
    delete noStart[0]!.procStart;
    upsertShared(db, 'runs', { id: 'r-other', session_id: alphaId(), device_id: 'other', kind: 'start', tmux_name: 'hangar-r-other', pid: null, launch_params: '{}', started_at: 3000, ended_at: null, end_reason: null, heartbeat_at: 3000 }, 'other');
    expect(getSession(db, noStart, alphaId(), { deviceId: 'd' })!.parked).toBe(false);
    expect(listSessions(db, noStart, { deviceId: 'd' }).find((s) => s.id === alphaId())!.parked).toBe(false);
    addRun({ id: 'r-mine', started: 3000 });
    expect(getSession(db, noStart, alphaId(), { deviceId: 'd' })!.parked).toBe(true);
  });
  it('導入時の一括 Done は偽', () => {
    db.prepare("insert into session_states (session_id, status, set_by, set_at, updated_at, origin_device) values (?, 'done', 'import', ?, ?, 'import')").run(alphaId(), STARTED + 60_000, STARTED + 60_000);
    expect(getSession(db, idle(), alphaId())!.state!.status).toBe('done');
    expect(getSession(db, idle(), alphaId())!.parked).toBe(false);
  });
  it('再開した run が生きていれば、登録に起動時刻が無くても偽', () => {
    setSessionState(db, 'd', alphaId(), { status: 'paused', note: '明日見る', returnOn: '2026-10-03', setBy: 'user', now: 5000 });
    addRun({ id: 'r-resumed', started: 6000 });
    const noStart = idle();
    delete noStart[0]!.procStart;
    expect(getSession(db, noStart, alphaId())!.parked).toBe(false);
  });
});

describe('区切りを付けたので止めたセッション（stoppedByStatus）', () => {
  const alphaId = () => (db.prepare('select id from sessions where provider_session_id = ?').get(SESSION_ALPHA) as { id: string }).id;
  const addRun = (o: { id: string; started: number; ended?: number; reason?: string }) =>
    upsertShared(db, 'runs', { id: o.id, session_id: alphaId(), device_id: 'd', kind: 'start', tmux_name: `hangar-${o.id}`, pid: null, launch_params: '{}', started_at: o.started, ended_at: o.ended ?? null, end_reason: o.reason ?? null, heartbeat_at: o.started }, 'd');

  it('最後の run が parked で終わり、印が残っていれば真', () => {
    setSessionState(db, 'd', alphaId(), { status: 'paused', note: '明日見る', returnOn: '2026-10-03', setBy: 'user', now: 1500 });
    addRun({ id: 'r1', started: 1000, ended: 2000, reason: 'parked' });
    expect(getSession(db, [], alphaId())!.stoppedByStatus).toBe(true);
  });
  it('印が無ければ偽', () => {
    addRun({ id: 'r1', started: 1000, ended: 2000, reason: 'parked' });
    expect(getSession(db, [], alphaId())!.stoppedByStatus).toBe(false);
  });
  it('止めた後に付け直した印では偽。その印のために止めたのではない', () => {
    setSessionState(db, 'd', alphaId(), { status: 'paused', note: '明日見る', returnOn: '2026-10-03', setBy: 'user', now: 1500 });
    addRun({ id: 'r1', started: 1000, ended: 2000, reason: 'parked' });
    setSessionState(db, 'd', alphaId(), { status: null, setBy: 'user', now: 2500 });
    setSessionState(db, 'd', alphaId(), { status: 'done', setBy: 'user', now: 3000 });
    expect(getSession(db, [], alphaId())!.stoppedByStatus).toBe(false);
  });
  it('ほかの理由で終わった run と、その後に起動した run では偽', () => {
    setSessionState(db, 'd', alphaId(), { status: 'done', setBy: 'user', now: 1500 });
    addRun({ id: 'r1', started: 1000, ended: 2000, reason: 'killed' });
    expect(getSession(db, [], alphaId())!.stoppedByStatus).toBe(false);
    addRun({ id: 'r2', started: 3000, ended: 4000, reason: 'parked' });
    expect(getSession(db, [], alphaId())!.stoppedByStatus).toBe(true);
    addRun({ id: 'r3', started: 5000 });
    expect(getSession(db, [], alphaId())!.stoppedByStatus).toBe(false);
  });
});

describe('中断（interrupted）と同じファイルの編集（overlap）', () => {
  const alphaId = () => (db.prepare('select id from sessions where provider_session_id = ?').get(SESSION_ALPHA) as { id: string }).id;
  const addRun = (o: { id: string; started: number; ended?: number; reason?: string }) =>
    upsertShared(db, 'runs', { id: o.id, session_id: alphaId(), device_id: 'd', kind: 'start', tmux_name: `hangar-${o.id}`, pid: null, launch_params: '{}', started_at: o.started, ended_at: o.ended ?? null, end_reason: o.reason ?? null, heartbeat_at: o.started }, 'd');

  it('ステータスの無いセッションの最後の run が lost なら、閉じた時刻と記録した原因を持つ', () => {
    addRun({ id: 'r1', started: 1000, ended: 2000, reason: 'lost' });
    expect(getSession(db, [], alphaId())!.interrupted).toEqual({ at: 2000, cause: null });
    db.prepare("insert into interrupted_runs (run_id, session_id, at, cause, last_live, dismissed_at) values ('r1', ?, 2100, 'restart', null, null)").run(alphaId());
    expect(getSession(db, [], alphaId())!.interrupted).toEqual({ at: 2000, cause: 'restart' });
  });

  it('ステータスを付けたもの、後から起動した run、ほかの終わり方では null', () => {
    addRun({ id: 'r1', started: 1000, ended: 2000, reason: 'exited' });
    expect(getSession(db, [], alphaId())!.interrupted).toBeNull();
    addRun({ id: 'r2', started: 3000, ended: 4000, reason: 'lost' });
    setSessionState(db, 'd', alphaId(), { status: 'done', setBy: 'user', now: 5000 });
    expect(getSession(db, [], alphaId())!.interrupted).toBeNull();
    setSessionState(db, 'd', alphaId(), { status: null, setBy: 'user', now: 6000 });
    expect(getSession(db, [], alphaId())!.interrupted).toEqual({ at: 4000, cause: null });
    addRun({ id: 'r3', started: 7000 });
    expect(getSession(db, [], alphaId())!.interrupted).toBeNull();
  });

  it('同じファイルの編集は、実行中のときだけコピーを載せる', () => {
    const overlap = { with: ['s9'], files: [{ path: '/w/a.ts', with: 's9', mineAt: 1, theirsAt: 2, alternating: true }] };
    db.prepare('insert into session_overlaps (session_id, payload, updated_at) values (?, ?, 1)').run(alphaId(), JSON.stringify(overlap));
    expect(getSession(db, live, alphaId())!.overlap).toEqual(overlap);
    expect(getSession(db, [], alphaId())!.overlap).toBeNull();
  });
});

describe('spawnedBy（MCP の create_session で起動した起動元）', () => {
  it('この PC の session_spawns に起動元があれば spawnedBy に載せる。無ければ null', () => {
    const d2 = openDb(':memory:');
    for (const id of ['s-parent', 's-child']) upsertShared(d2, 'sessions', { id, provider: 'claude-code', provider_session_id: `u-${id}`, cwd: '/w/a', home_device: 'pc-a' }, 'pc-a');
    d2.prepare('insert into session_spawns (session_id, parent_id, created_at) values (?, ?, 1)').run('s-child', 's-parent');
    expect(getSession(d2, [], 's-child')?.spawnedBy).toBe('s-parent');
    expect(getSession(d2, [], 's-parent')?.spawnedBy).toBeNull();
    expect(Object.fromEntries(listSessions(d2, []).map((s) => [s.id, s.spawnedBy]))).toEqual({ 's-parent': null, 's-child': 's-parent' });
  });
});

describe('spawnPeer（別の PC にまたがる起動元の結び付き）', () => {
  const seed = () => {
    const d2 = openDb(':memory:');
    upsertShared(d2, 'devices', { id: 'pc-a', name: 'Win', platform: 'win32' }, 'pc-a');
    upsertShared(d2, 'devices', { id: 'pc-b', name: 'Mac', platform: 'darwin' }, 'pc-a');
    for (const id of ['s-parent', 's-child']) upsertShared(d2, 'sessions', { id, provider: 'claude-code', provider_session_id: `u-${id}`, cwd: '/w/a', home_device: id === 's-parent' ? 'pc-a' : 'pc-b' }, 'pc-a');
    return d2;
  };
  it('子が別の PC なら child に PC の名前、親が別の PC なら parent に名前を載せ、この PC の側は null', () => {
    const d2 = seed();
    d2.prepare("insert into session_spawns (session_id, parent_id, created_at, parent_device_id, child_device_id, relay) values ('s-child', 's-parent', 1, 'pc-a', 'pc-b', 'on')").run();
    expect(getSession(d2, [], 's-child', { deviceId: 'pc-a' })?.spawnPeer).toEqual({ parent: null, child: 'Mac', closed: false });
    expect(getSession(d2, [], 's-child', { deviceId: 'pc-b' })?.spawnPeer).toEqual({ parent: 'Win', child: null, closed: false });
  });
  it('終わった（relay が off）結び付きは closed、同じ PC の中の結び付きと結び付きの無い会話は null', () => {
    const d2 = seed();
    d2.prepare("insert into session_spawns (session_id, parent_id, created_at, parent_device_id, child_device_id, relay, closed_at) values ('s-child', 's-parent', 1, 'pc-a', 'pc-b', 'off', 5)").run();
    expect(getSession(d2, [], 's-child', { deviceId: 'pc-a' })?.spawnPeer?.closed).toBe(true);
    expect(getSession(d2, [], 's-parent', { deviceId: 'pc-a' })?.spawnPeer).toBeNull();
    d2.prepare("update session_spawns set child_device_id = 'pc-a', relay = 'on', closed_at = null").run();
    expect(getSession(d2, [], 's-child', { deviceId: 'pc-a' })?.spawnPeer).toBeNull();
  });
});

describe('fromPhone（この PC がスマホの依頼で起動した会話）', () => {
  it('この PC の mobile_launches に会話があれば fromPhone を載せ、Bypass permissions なら bypass が真。無ければ null', () => {
    const d2 = openDb(':memory:');
    for (const id of ['s-auto', 's-bypass', 's-pc']) upsertShared(d2, 'sessions', { id, provider: 'claude-code', provider_session_id: `u-${id}`, cwd: '/w/a', home_device: 'pc-a' }, 'pc-a');
    const ins = d2.prepare('insert into mobile_launches (id, handled_at, result, answered, session_id, permission_mode) values (?, 1, ?, 1, ?, ?)');
    ins.run('l1', 'started', 's-auto', '');
    ins.run('l2', 'started', 's-bypass', 'bypassPermissions');
    ins.run('l3', 'project-missing', null, null);
    const of = (id: string) => getSession(d2, [], id)?.fromPhone;
    expect(of('s-auto')).toEqual({ bypass: false });
    expect(of('s-bypass')).toEqual({ bypass: true });
    expect(of('s-pc')).toBeNull();
    expect(Object.fromEntries(listSessions(d2, []).map((s) => [s.id, s.fromPhone]))).toEqual({ 's-auto': { bypass: false }, 's-bypass': { bypass: true }, 's-pc': null });
  });
});

describe('takenOver（ほかの PC に引き継がれたこの PC の会話）', () => {
  const setup = (): Db => {
    const d2 = openDb(':memory:');
    upsertShared(d2, 'devices', { id: 'pc-a', name: 'pc-a', platform: 'darwin', last_seen_at: 1 }, 'pc-a');
    upsertShared(d2, 'devices', { id: 'pc-b', name: 'pc-b', platform: 'darwin', last_seen_at: 1 }, 'pc-b');
    upsertShared(d2, 'sessions', { id: 's1', provider: 'claude-code', provider_session_id: 'u1', cwd: '/w/a', home_device: 'pc-b' }, 'pc-b');
    return d2;
  };
  const addRun = (d2: Db, o: { id: string; device: string; startedAt: number; endedAt?: number | null; reason?: string | null }) =>
    upsertShared(d2, 'runs', { id: o.id, session_id: 's1', device_id: o.device, kind: 'start', tmux_name: `hangar-${o.id}`, pid: null, launch_params: '{}', started_at: o.startedAt, ended_at: o.endedAt ?? null, end_reason: o.reason ?? null, heartbeat_at: o.startedAt }, o.device);
  const ask = (d2: Db, o: { runId: string; from: string; target: string }) =>
    upsertShared(d2, 'takeovers', { id: `t-${o.runId}`, session_id: 's1', run_id: o.runId, target_device: o.target, from_device: o.from, requested_at: 4000, mode: 'ask', cancelled_at: null }, o.from);
  const taken = (d2: Db) => getSession(d2, [], 's1', { deviceId: 'pc-b' })?.takenOver;

  it('この PC の最後の run が taken_over なら、頼んだ PC の名前と止めた時刻を載せる', () => {
    const d2 = setup();
    addRun(d2, { id: 'r1', device: 'pc-b', startedAt: 1000, endedAt: 5000, reason: 'taken_over' });
    ask(d2, { runId: 'r1', from: 'pc-a', target: 'pc-b' });
    expect(taken(d2)).toEqual({ deviceName: 'pc-a', at: 5000 });
    expect(listSessions(d2, [], { deviceId: 'pc-b' })[0]?.takenOver).toEqual({ deviceName: 'pc-a', at: 5000 });
  });
  it('引き継ぎの行が無いときは、その後に始まったほかの PC の run の PC の名前を使う', () => {
    const d2 = setup();
    addRun(d2, { id: 'r1', device: 'pc-b', startedAt: 1000, endedAt: 5000, reason: 'taken_over' });
    addRun(d2, { id: 'r2', device: 'pc-a', startedAt: 6000 });
    expect(taken(d2)).toEqual({ deviceName: 'pc-a', at: 5000 });
  });
  it('devices に行が無ければ ID をそのまま名前にし、手がかりが何も無ければ null', () => {
    const d2 = setup();
    addRun(d2, { id: 'r1', device: 'pc-b', startedAt: 1000, endedAt: 5000, reason: 'taken_over' });
    ask(d2, { runId: 'r1', from: 'pc-gone', target: 'pc-b' });
    expect(taken(d2)).toEqual({ deviceName: 'pc-gone', at: 5000 });
    const d3 = setup();
    addRun(d3, { id: 'r1', device: 'pc-b', startedAt: 1000, endedAt: 5000, reason: 'taken_over' });
    expect(taken(d3)).toBeNull();
  });
  it('この PC で後から run を起動したら null。ほかの理由で終わった run も、PC を渡さないときも null', () => {
    const d2 = setup();
    addRun(d2, { id: 'r1', device: 'pc-b', startedAt: 1000, endedAt: 5000, reason: 'taken_over' });
    ask(d2, { runId: 'r1', from: 'pc-a', target: 'pc-b' });
    expect(getSession(d2, [], 's1')?.takenOver).toBeNull();
    addRun(d2, { id: 'r2', device: 'pc-b', startedAt: 7000 });
    expect(taken(d2)).toBeNull();
    const d3 = setup();
    addRun(d3, { id: 'r1', device: 'pc-b', startedAt: 1000, endedAt: 5000, reason: 'exited' });
    expect(taken(d3)).toBeNull();
  });
});
