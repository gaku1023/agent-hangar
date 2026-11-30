import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LaunchApprovalDto, LaunchPrepAsk } from '@agent-hangar/shared';
import { issueMcpSecret } from '../../runs/secrets.ts';
import { listLaunchApprovals, requestLaunchApproval } from '../../sessions/launchApprovals.ts';
import { createApp } from '../app.ts';
import { H, testDeps, type TestWorld } from '../testing.ts';

const ASK: LaunchPrepAsk = { kind: 'unload-manual', model: 'qwen', want: 65_536, blocking: [] };
let t: TestWorld;
let app: ReturnType<typeof createApp>;
let sessionId: string;
let texts: { caller: string; text: string }[];
const post = (p: string, body?: unknown, headers: Record<string, string> = H) => app.request(p, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
const flush = () => new Promise((r) => setTimeout(r, 0));
const pend = (): string => (requestLaunchApproval(t.db, { fromSessionId: sessionId, launchedBy: 'session', args: { project_id: t.alphaProjectId(), agent: 'opencode', model: 'lmstudio/qwen' }, ask: ASK, now: Date.now() }) as { id: string }).id;

beforeEach(async () => {
  t = await testDeps();
  texts = [];
  t.deps.callerText = (caller, _key, text) => { texts.push({ caller, text }); };
  app = createApp(t.deps);
  sessionId = (t.db.prepare('select id from sessions limit 1').get() as { id: string }).id;
});
afterEach(() => { t.dispose(); });

describe('/api/launch-approvals', () => {
  it('bootstrap に承認待ちが載り、変わると一覧ごと配る', async () => {
    const id = pend();
    await flush();
    const ev = [...t.events].reverse().find((e) => e.type === 'launchApprovals.update') as { approvals: LaunchApprovalDto[] };
    expect(ev.approvals.map((a) => a.id)).toEqual([id]);
    const boot = await (await app.request('/api/bootstrap', { headers: H })).json() as { launchApprovals: LaunchApprovalDto[] };
    expect(boot.launchApprovals.map((a) => a.id)).toEqual([id]);
  });
  it('答えを送ると、答えを添えて起動し、呼び出し元に文を積んで、行を消す', async () => {
    const id = pend();
    const r = await post(`/api/launch-approvals/${id}/answer`, { choice: { skip: true } });
    expect(await r.json()).toEqual({ outcome: 'launched' });
    expect(t.runs.start).toHaveBeenCalledWith(expect.objectContaining({ agent: 'opencode', model: 'lmstudio/qwen', prepChoice: { skip: true } }), expect.anything());
    expect(texts).toHaveLength(1);
    expect(texts[0]!.caller).toBe(sessionId);
    expect(listLaunchApprovals(t.db)).toEqual([]);
    await flush();
    const ev = [...t.events].reverse().find((e) => e.type === 'launchApprovals.update') as { approvals: LaunchApprovalDto[] };
    expect(ev.approvals).toEqual([]);
  });
  it('中止を送ると、起動せずに行を消す', async () => {
    const id = pend();
    expect(await (await post(`/api/launch-approvals/${id}/answer`, { cancel: true })).json()).toEqual({ outcome: 'cancelled' });
    expect(t.runs.start).not.toHaveBeenCalled();
    expect(listLaunchApprovals(t.db)).toEqual([]);
  });
  it('形の違う答えは 400。無い id は missing', async () => {
    const id = pend();
    expect((await post(`/api/launch-approvals/${id}/answer`, { nonsense: 1 })).status).toBe(400);
    expect(await (await post('/api/launch-approvals/nope/answer', { cancel: true })).json()).toEqual({ outcome: 'missing' });
  });
  it('MCP の秘密では答えられない。エージェントが自分で承認できないようにする', async () => {
    const id = pend();
    const secret = issueMcpSecret(t.db, sessionId, 1);
    const r = await post(`/api/launch-approvals/${id}/answer`, { choice: {} }, { authorization: `Bearer ${secret}` });
    expect(r.status).toBe(401);
    expect(t.runs.start).not.toHaveBeenCalled();
  });
});
