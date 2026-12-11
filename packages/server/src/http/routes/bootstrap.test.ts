import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type RunsApi } from '../app.ts';
import { H, run, testDeps, type TestWorld } from '../testing.ts';
import { configKindsOf } from '@agent-hangar/shared';

// 起動時の取得（routes/bootstrap.ts）の試験。依存は testDeps() で組み、createApp を通して /api の下から叩く。

let t: TestWorld;
let app: ReturnType<typeof createApp>;
let dir: string;
let ws: string;
let runs: RunsApi;
const get = (p: string, headers: Record<string, string> = H) => app.request(p, { headers });
const json = async (r: Response) => ({ status: r.status, body: await r.json() });

beforeEach(async () => {
  t = await testDeps();
  ({ ws, runs } = t);
  dir = t.claudeDir;
  app = createApp(t.deps);
});
afterEach(() => { t.dispose(); });

describe('routes', () => {
  it('bootstrap は全部を返す', async () => {
    const { status, body } = await json(await get('/api/bootstrap'));
    expect(status).toBe(200);
    expect(body.device).toEqual({ id: 'd', name: 'mac' });
    expect(body.projects).toHaveLength(1);
    expect(body.sessions).toHaveLength(3);
    expect(body.index.phase).toBe('idle');
    expect(body.version).toBe('0.0.0-test');
  });
  it('保留の口があれば、bootstrap が保留を運ぶ。口が無ければ項目ごと運ばない', async () => {
    expect((await json(await get('/api/bootstrap'))).body).not.toHaveProperty('peerQueued');
    const queued = { s1: [{ queueId: 'q1', from: { deviceId: 'pc-b', deviceName: 'Mac' }, text: 'x', images: 0, at: 1, state: 'waiting' }] };
    const withQueue = createApp({ ...t.deps, peerQueued: () => queued as never });
    const r = await withQueue.request('/api/bootstrap', { headers: H });
    expect((await r.json()).peerQueued).toEqual(queued);
  });
  it('確認の口があれば、bootstrap が待っている確認を運ぶ。口が無ければ項目ごと運ばない', async () => {
    expect((await json(await get('/api/bootstrap'))).body).not.toHaveProperty('peerAsks');
    const asks = { s1: { askId: 'A', kind: 'permission', options: [], multi: false, allowText: false } };
    const r = await createApp({ ...t.deps, peerAsks: () => asks as never }).request('/api/bootstrap', { headers: H });
    expect((await r.json()).peerAsks).toEqual(asks);
  });
  it('bootstrap は runs と tabs と新しい settings を含む', async () => {
    const { body } = await json(await get('/api/bootstrap'));
    expect(body.runs).toEqual([run]);
    expect(body.tabs).toHaveLength(2);
    expect(body.settings).toEqual({ workspaceRoot: ws, trustedWorkspaceRoot: null, claudeDir: dir, tmuxPath: null, terminalApp: 'terminal', editor: { id: 'vscode', path: null, fileCmd: '', dirCmd: '', terminal: 'none' }, summaryEngine: 'off', summaryClaudeModel: 'haiku', summaryHourlyCap: 20, configApproval: 'each', configBundleSync: false, configTargets: {}, configKinds: configKindsOf({}), askStatusAtEnd: true, liveHints: true, notifyUser: true, unreadBadge: true, sidebarOtherPcs: true, unreadOs: true, unreadPhone: true, notifyPreference: null, autoDone: true, autoDoneIdleDays: 7, autoPark: true, limitAutoResume: true, remoteControl: true, defaultModel: null, nodePath: null, claudePath: null, codexPath: null, opencodePath: null, language: 'ja', codexEnabled: false, codexInjection: 'minimal', codexIntercept: false, opencodeEnabled: false, opencodeInjection: 'minimal', opencodeIntercept: false, opencodePermissionPreset: true, opencodeLocalContext: 65536, opencodeIdleUnload: 5, ramLimitGb: null, contextWarnTokens: 300000, contextAlertTokens: 400000, opencodeProviderPrep: {}, openWith: {}, codexShareInstructions: true, codexShareMcp: false, opencodeShareInstructions: true, opencodeShareMcp: false, opencodeShareSkills: true, peerChatAcceptFromPeers: true, phoneChatAccept: true, peerLaunchAccept: true, phoneLaunchAccept: true, eventTrigger: false, translateEnglish: false, translateHintDeclined: false, deferAsk: { enabled: true, minutes: 10 }, orchestrator: { enabled: false, sessionId: null, agent: 'claude-code', model: 'sonnet', effort: 'medium', account: null, history: [] }, voice: { mode: 'off', personaId: 'default', personas: [{ id: 'default', name: 'ハンガー', reading: 'はんがー', tone: '', voice: 'kokoro:jf_alpha', voiceLabel: 'jf_alpha', speed: 1.2 }] }, permissionPolicy: null });
  });
});
