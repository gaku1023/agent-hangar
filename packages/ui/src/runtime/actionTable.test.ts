import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { ArtifactDto, UiAction, SessionDto } from '@agent-hangar/shared';
import type { MediatedAction } from '../mediator/types.ts';
import { applyHeadlessPage, initialStore, type Store } from '../store/store.ts';
import { accountsFixture } from '../test/accounts.ts';
import { fakeApiExtras } from '../test/fakeApi.ts';
import { EditorMissingApiError, type ApiClient } from './api.ts';
import { FELL_BACK, FELL_BACK_WINDOWS, LONG_TOAST_MS, OPEN_FELL_BACK, actionCall, actionTable, isTableAction, type TableAction } from './actionTable.ts';

/** 表が使う API だけの偽物。表に無い API を呼べば、型が合わなくなるか、無い関数を呼んで落ちる。 */
function fakeApi(over: Partial<ApiClient> = {}): ApiClient {
  return { ...fakeApiExtras(), setProjectStatus: vi.fn(async () => { throw new Error('not used in this test'); }), ...over } as ApiClient;
}

/** 表の 1 行を引いて呼び、応答の扱い（Store の更新と知らせ）まで行う。Runtime の runCall と同じ順である。 */
async function runRow(action: TableAction, api: ApiClient, store: Store = initialStore()) {
  const call = actionCall(action, store);
  if (!call) return { called: false as const, store, during: store, toast: null, toastHoldMs: null };
  const during = call.before ? call.before(store) : store;
  try {
    const done = await call.run(api);
    return { called: true as const, during, store: done.apply ? done.apply(during) : during, toast: done.toast ?? null, toastHoldMs: done.toastHoldMs ?? null };
  } catch (e) {
    // 失敗の行き先を持つ行は Store に書く。持たない行は Runtime がトーストにするので、ここでは投げ直す。
    // failed が null を返した失敗も、Runtime がトーストにする。
    const next = call.failed?.(during, e) ?? null;
    if (!next) throw e;
    return { called: true as const, during, store: next, toast: null, toastHoldMs: null };
  }
}

describe('表の鍵', () => {
  it('表にある UiAction は、型でも実行時でも見分けられる', () => {
    expect(isTableAction({ type: 'project.setStatus', id: 'p1', status: 'paused' })).toBe(true);
    expect(isTableAction({ type: 'nav.back' })).toBe(false);
    // Object の持ち物（toString など）を鍵と取り違えない。
    expect(isTableAction({ type: 'toString' } as unknown as UiAction)).toBe(false);
  });
  it('表の鍵は UiAction の kind の部分集合で、Mediator の入力の型からは外れている', () => {
    expectTypeOf<TableAction['type']>().toMatchTypeOf<UiAction['type']>();
    expectTypeOf<Extract<MediatedAction, { type: TableAction['type'] }>>().toBeNever();
    // 表に無いものは、Mediator の入力に残る。
    expectTypeOf<{ type: 'nav.back' }>().toMatchTypeOf<MediatedAction>();
  });
  it('表に載っているのは、API を 1 回呼ぶだけの UiAction である', () => {
    expect(Object.keys(actionTable).sort()).toEqual([
      'account.add.preview', 'account.choose', 'account.login', 'account.login.cancel', 'account.login.code', 'account.peerLogin', 'account.refresh', 'account.update', 'accounts.load',
      'artifact.add', 'artifact.open', 'artifact.openEditor', 'away.back', 'away.load', 'away.toggle', 'codex.options', 'configSync.history.seen', 'configSync.order.cancel', 'configSync.unsent.send', 'deleteApproval.answer', 'editor.test', 'editors.load', 'events.approve', 'events.claim', 'events.create', 'events.load', 'events.remove', 'folder.inspect', 'git.changes.load', 'git.diff.load', 'git.edits.load', 'heldAsk.load', 'heldAsk.resolve', 'heldEvents.load', 'heldEvents.run', 'instructions.load', 'instructions.openEditor', 'launchApproval.answer', 'launchPrep.cancel', 'limitResume.dismiss', 'localPath.open',
      'opencode.options', 'opencode.providers.custom', 'opencode.providers.disconnect', 'opencode.providers.key', 'opencode.providers.load', 'opencode.providers.login', 'opencode.providers.login.cancel', 'opencode.providers.login.code', 'opencode.providers.login.poll', 'opencode.providers.model',
      'overlap.dismiss', 'peerQueue.rush', 'project.git.load', 'project.headless.load', 'project.openEditor', 'project.openTerminalApp', 'project.rename', 'project.setStatus',
      'schedule.confirm', 'schedule.delete', 'schedule.deleteEnded', 'schedule.loadEnded', 'schedule.run', 'session.delete', 'session.move', 'session.openEditor', 'session.openFile', 'session.openTerminalApp', 'session.state.reject', 'setupGuide.openEditor', 'share.preview', 'summarizer.test', 'summary.regenerate',
      'sync.now', 'sync.pause', 'voice.catalog.load', 'voice.engine', 'voice.preview',
    ]);
  });
});

describe('同じファイルの編集', () => {
  it('「このファイルでは表示しない」は相手とパスを渡し、応答は Store に入れない（コピーは session.upsert で消える）', async () => {
    const dismissOverlap = vi.fn(async () => {});
    const r = await runRow({ type: 'overlap.dismiss', sessionId: 's1', with: 's2', paths: ['/w/a.ts'] }, fakeApi({ dismissOverlap }));
    expect(dismissOverlap.mock.calls).toEqual([['s1', 's2', ['/w/a.ts']]]);
    expect(r.store).toBe(r.during);
  });
});

describe('プロジェクト', () => {
  it('状態の変更は setProjectStatus を呼び、応答は Store に入れない', async () => {
    const setProjectStatus = vi.fn(async () => ({ id: 'p1' }) as never);
    const r = await runRow({ type: 'project.setStatus', id: 'p1', status: 'paused' }, fakeApi({ setProjectStatus }));
    expect(setProjectStatus.mock.calls).toEqual([['p1', 'paused']]);
    // 画面の正は後から到着する project.upsert である。
    expect(r.called).toBe(true);
    expect(r.store).toBe(r.during);
    expect(r.toast).toBeNull();
  });
  it('名前の変更は renameProject を呼び、応答は Store に入れない（画面の正は後から到着する project.upsert）', async () => {
    const renameProject = vi.fn(async () => ({}) as never);
    const r = await runRow({ type: 'project.rename', id: 'p1', name: '新しい名前' }, fakeApi({ renameProject }));
    expect(renameProject.mock.calls).toEqual([['p1', '新しい名前']]);
    expect(r.store).toBe(r.during);
  });
  it('エディタで開く', async () => {
    const api = fakeApi();
    await runRow({ type: 'project.openEditor', id: 'p1' }, api);
    expect(vi.mocked(api.projectOpenEditor).mock.calls).toEqual([['p1', undefined]]);
  });
  it('ターミナルで開く。iTerm2 から Terminal.app に落ちたときだけ知らせる', async () => {
    const api = fakeApi();
    const a = await runRow({ type: 'project.openTerminalApp', id: 'p1' }, api);
    expect(vi.mocked(api.projectOpenTerminal).mock.calls).toEqual([['p1']]);
    expect(a.toast).toBeNull();
    const b = await runRow({ type: 'project.openTerminalApp', id: 'p1' }, fakeApi({ projectOpenTerminal: vi.fn(async () => ({ app: 'terminal' as const, fellBack: true })) }));
    expect(b.toast).toBe(FELL_BACK);
  });
});

describe('セッション', () => {
  it('外のターミナルで開く。タブの指定が無ければ null で呼び、落ちたときだけ知らせる', async () => {
    const api = fakeApi();
    const a = await runRow({ type: 'session.openTerminalApp', runId: 'r1', tabId: 't1' }, api);
    const b = await runRow({ type: 'session.openTerminalApp', runId: 'r1' }, api);
    expect(vi.mocked(api.openTerminalApp).mock.calls).toEqual([['r1', 't1'], ['r1', null]]);
    expect([a.toast, b.toast]).toEqual([null, null]);
    const c = await runRow({ type: 'session.openTerminalApp', runId: 'r1' }, fakeApi({ openTerminalApp: vi.fn(async () => ({ app: 'terminal' as const, fellBack: true })) }));
    expect(c.toast).toBe(FELL_BACK);
  });
  it('パスを開く。メニューで選んだ開き先を渡し、既定のブラウザが無く既定のアプリで開いたときだけ、長く出す知らせを出す', async () => {
    const api = fakeApi();
    const a = await runRow({ type: 'localPath.open', sessionId: 's1', path: '/d/a.pdf', mode: 'open', withApp: 'browser' }, api);
    expect(vi.mocked(api.openLocalPath).mock.calls).toEqual([['s1', '/d/a.pdf', 'open', 'browser']]);
    expect(a.toast).toBeNull();
    const b = await runRow({ type: 'localPath.open', sessionId: 's1', path: '/d/a.pdf', mode: 'open' }, fakeApi({ openLocalPath: vi.fn(async () => ({ ok: true as const, opened: 'os' as const, fellBack: true as const })) }));
    expect(b.toast).toBe(OPEN_FELL_BACK);
    expect(b.toastHoldMs).toBe(LONG_TOAST_MS);
  });
  it('Windows Terminal が無く既定のターミナルに落ちたときは、Windows の文で知らせる', async () => {
    const c = await runRow({ type: 'session.openTerminalApp', runId: 'r1' }, fakeApi({ openTerminalApp: vi.fn(async () => ({ app: 'windowsDefault' as const, fellBack: true })) }));
    expect(c.toast).toBe(FELL_BACK_WINDOWS);
    const d = await runRow({ type: 'project.openTerminalApp', id: 'p1' }, fakeApi({ projectOpenTerminal: vi.fn(async () => ({ app: 'windowsDefault' as const, fellBack: true })) }));
    expect(d.toast).toBe(FELL_BACK_WINDOWS);
  });
  it('外部ターミナルが開けず別のもので開いた知らせは、読み切れるよう長く出す。ほかの知らせの長さは変えない', async () => {
    const win = await runRow({ type: 'session.openTerminalApp', runId: 'r1' }, fakeApi({ openTerminalApp: vi.fn(async () => ({ app: 'windowsDefault' as const, fellBack: true })) }));
    expect(win.toastHoldMs).toBe(LONG_TOAST_MS);
    expect(LONG_TOAST_MS).toBeGreaterThanOrEqual(8000);
    const mac = await runRow({ type: 'session.openTerminalApp', runId: 'r1' }, fakeApi({ openTerminalApp: vi.fn(async () => ({ app: 'terminal' as const, fellBack: true })) }));
    expect(mac.toastHoldMs).toBe(LONG_TOAST_MS);
    const none = await runRow({ type: 'session.openTerminalApp', runId: 'r1' }, fakeApi({ openTerminalApp: vi.fn(async () => ({ app: 'windowsTerminal' as const, fellBack: false })) }));
    expect(none.toastHoldMs).toBeNull();
  });
  it('エディタで開く。変更したファイルを押したときだけ、そのファイルを添える', async () => {
    const openEditor = vi.fn(async (_sessionId: string, _file?: string) => {});
    const api = fakeApi({ openEditor });
    await runRow({ type: 'session.openFile', sessionId: 's1', path: '/w/a.ts' }, api);
    await runRow({ type: 'session.openEditor', sessionId: 's1' }, api);
    // ファイルの無いほうは、ファイルを渡さない。行と今回だけのエディタは、あれば添える。
    expect(openEditor.mock.calls).toEqual([['s1', '/w/a.ts', { line: undefined, once: undefined }], ['s1', undefined, { once: undefined }]]);
  });
  it('提案の却下は rejectSessionState を呼び、応答は Store に入れない', async () => {
    const api = fakeApi();
    const r = await runRow({ type: 'session.state.reject', id: 's1' }, api);
    expect(vi.mocked(api.rejectSessionState).mock.calls).toEqual([['s1']]);
    // 画面の正は後から到着する session.upsert である。
    expect(r.store).toBe(r.during);
  });
  it('セッションの移動は moveSession を呼び、応答は Store に入れない', async () => {
    const api = fakeApi();
    const r = await runRow({ type: 'session.move', id: 's1', projectId: 'p2' }, api);
    expect(vi.mocked(api.moveSession).mock.calls).toEqual([['s1', 'p2']]);
    // 画面の正は後から到着する session.upsert である。
    expect(r.store).toBe(r.during);
  });
  it('セッションの削除は deleteSession を呼び、応答は Store に入れない', async () => {
    const api = fakeApi();
    const r = await runRow({ type: 'session.delete', id: 's1' }, api);
    expect(vi.mocked(api.deleteSession).mock.calls).toEqual([['s1']]);
    // 画面の正は後から到着する session.removed である。
    expect(r.store).toBe(r.during);
  });
  it('要約の作り直しは regenerateSummary を呼ぶだけで、結果は待たない', async () => {
    const api = fakeApi();
    const r = await runRow({ type: 'summary.regenerate', sessionId: 's1' }, api);
    expect(vi.mocked(api.regenerateSummary).mock.calls).toEqual([['s1']]);
    expect(r.store).toBe(r.during);
  });
});

describe('作業台', () => {
  it('指示とメモリを読み直すと Store に入れ、エディタで開くは種類を渡すだけ', async () => {
    const api = fakeApi();
    const r = await runRow({ type: 'instructions.load', projectId: 'p1' }, api);
    expect(vi.mocked(api.instructions).mock.calls).toEqual([['p1']]);
    expect(r.store.instructions).toEqual({ p1: { projectId: 'p1', available: true, files: [] } });
    const o = await runRow({ type: 'instructions.openEditor', projectId: 'p1', kind: 'memory' }, api);
    expect(vi.mocked(api.openInstruction).mock.calls).toEqual([['p1', 'memory', undefined]]);
    expect(o.store).toBe(o.during);
  });
  it('アーティファクトを開く、エディタで開く', async () => {
    const api = fakeApi();
    await runRow({ type: 'artifact.open', id: 'a1' }, api);
    await runRow({ type: 'artifact.openEditor', id: 'a2' }, api);
    expect(vi.mocked(api.openArtifact).mock.calls).toEqual([['a1']]);
    expect(vi.mocked(api.openArtifactEditor).mock.calls).toEqual([['a2', undefined]]);
  });
  it('エディタが見つからなければ、トーストにせず面を出し、今回だけのエディタで送り直せる。開けたら面を閉じる', async () => {
    const missing = { code: 'editor_missing' as const, error: 'Cursor が見つかりません', editor: 'cursor' as const, name: 'Cursor', lastPath: '/usr/local/bin/cursor', others: ['vscode' as const] };
    const projectOpenEditor = vi.fn(async (_id: string, once?: string) => { if (!once) throw new EditorMissingApiError(missing); });
    const r = await runRow({ type: 'project.openEditor', id: 'p1' }, fakeApi({ projectOpenEditor }));
    expect(r.store.editorMissing).toEqual({ ...missing, retry: { type: 'project.openEditor', id: 'p1' }, n: 1 });
    const again = await runRow({ type: 'project.openEditor', id: 'p1', once: 'vscode' }, fakeApi({ projectOpenEditor }), r.store);
    expect(projectOpenEditor.mock.calls).toEqual([['p1', undefined], ['p1', 'vscode']]);
    expect(again.store.editorMissing).toBeNull();
    // ほかの失敗は、ふつうどおりトーストにする（投げ直す）。
    await expect(runRow({ type: 'session.openFile', sessionId: 's1', path: '/w/a.ts', line: 3 }, fakeApi({ openEditor: vi.fn(async () => { throw new Error('boom'); }) }))).rejects.toThrow('boom');
  });
  it('セットアップのすゝめの中身を見るは、コピーした md をエディタで開く。見つからなければ同じ面を出し、今回だけのエディタで送り直せる', async () => {
    const missing = { code: 'editor_missing' as const, error: 'Cursor が見つかりません', editor: 'cursor' as const, name: 'Cursor', lastPath: null, others: ['vscode' as const] };
    const openSetupGuide = vi.fn(async (once?: string) => { if (!once) throw new EditorMissingApiError(missing); });
    const r = await runRow({ type: 'setupGuide.openEditor' }, fakeApi({ openSetupGuide }));
    expect(r.store.editorMissing).toEqual({ ...missing, retry: { type: 'setupGuide.openEditor' }, n: 1 });
    const again = await runRow({ type: 'setupGuide.openEditor', once: 'vscode' }, fakeApi({ openSetupGuide }), r.store);
    expect(openSetupGuide.mock.calls).toEqual([[undefined], ['vscode']]);
    expect(again.store.editorMissing).toBeNull();
  });
  it('アーティファクトの追加は、URL の前後の空白を落として送り、応答を Store に入れる', async () => {
    const added = { id: 'a1', projectId: 'p1' } as ArtifactDto;
    const addArtifact = vi.fn(async () => added);
    const r = await runRow({ type: 'artifact.add', projectId: 'p1', url: '  https://example.test/x ' }, fakeApi({ addArtifact }));
    expect(addArtifact.mock.calls).toEqual([['p1', 'https://example.test/x']]);
    expect(r.store.artifacts).toEqual({ a1: added });
  });
  it('追加が断られたら、理由と入れた URL を Store に残す。次の追加を始めるときと、成功したときに消す', async () => {
    const addArtifact = vi.fn(async () => { throw new Error('すでにプロジェクト「alpha」に付いています'); });
    const r = await runRow({ type: 'artifact.add', projectId: 'p1', url: ' https://claude.ai/code/artifact/x ' }, fakeApi({ addArtifact }));
    expect(r.store.artifactAddError).toEqual({ projectId: 'p1', url: 'https://claude.ai/code/artifact/x', message: 'すでにプロジェクト「alpha」に付いています' });
    const again = await runRow({ type: 'artifact.add', projectId: 'p1', url: 'https://claude.ai/code/artifact/y' }, fakeApi({ addArtifact: vi.fn(async () => ({ id: 'a2', projectId: 'p1' }) as ArtifactDto) }), r.store);
    expect(again.during.artifactAddError).toBeNull();
    expect(again.store.artifactAddError).toBeNull();
  });
  it('空の URL は、何も呼ばない', async () => {
    const addArtifact = vi.fn(async () => ({}) as ArtifactDto);
    const r = await runRow({ type: 'artifact.add', projectId: 'p1', url: ' ' }, fakeApi({ addArtifact }));
    expect(r.called).toBe(false);
    expect(addArtifact).not.toHaveBeenCalled();
  });
});

describe('設定', () => {
  it('要約の試しは、前の結果を先に消してから呼び、応答を Store に入れる', async () => {
    const result = { ok: true, id: 'lmstudio', ms: 12 } as unknown as NonNullable<Store['summarizerTest']>;
    const testSummarizer = vi.fn(async () => result);
    const old = { ok: false } as unknown as NonNullable<Store['summarizerTest']>;
    const r = await runRow({ type: 'summarizer.test' }, fakeApi({ testSummarizer }), { ...initialStore(), summarizerTest: old });
    expect(testSummarizer).toHaveBeenCalledTimes(1);
    // 試している最中だと分かるように、呼ぶ前に消す。
    expect(r.during.summarizerTest).toBeNull();
    expect(r.store.summarizerTest).toBe(result);
  });
});

describe('同期', () => {
  const status = { state: 'paused', pending: 4 } as unknown as NonNullable<Store['sync']>;
  it('今すぐ同期は syncNow を呼び、応答の状態を Store に入れる', async () => {
    const syncNow = vi.fn(async () => status);
    const r = await runRow({ type: 'sync.now' }, fakeApi({ syncNow }));
    expect(syncNow).toHaveBeenCalledTimes(1);
    expect(r.store.sync).toBe(status);
  });
  it('一時停止と再開は syncPause を呼び、応答の状態を Store に入れる', async () => {
    const syncPause = vi.fn(async () => status);
    const r = await runRow({ type: 'sync.pause', paused: true }, fakeApi({ syncPause }));
    expect(syncPause).toHaveBeenCalledWith(true);
    expect(r.store.sync).toBe(status);
    await runRow({ type: 'sync.pause', paused: false }, fakeApi({ syncPause }));
    expect(syncPause).toHaveBeenLastCalledWith(false);
  });
});

describe('アカウント', () => {
  const next = { ...accountsFixture, accounts: [accountsFixture.accounts[0]!] };
  it('読み込み、選択、ログインの取り消し、取り直しは、それぞれの API を呼び、応答の一覧を Store に入れる', async () => {
    const api = fakeApi({ accounts: vi.fn(async () => next), setCurrentAccount: vi.fn(async () => next), cancelAccountLogin: vi.fn(async () => next), refreshAccount: vi.fn(async () => next) });
    const stores = [
      await runRow({ type: 'accounts.load' }, api),
      await runRow({ type: 'account.choose', accountId: 'a1' }, api),
      await runRow({ type: 'account.login.cancel', accountId: 'a2' }, api),
      await runRow({ type: 'account.refresh', accountId: 'a3' }, api),
    ].map((r) => r.store.accounts);
    expect(vi.mocked(api.accounts).mock.calls).toEqual([[]]);
    expect(vi.mocked(api.setCurrentAccount).mock.calls).toEqual([['a1']]);
    expect(vi.mocked(api.cancelAccountLogin).mock.calls).toEqual([['a2']]);
    expect(vi.mocked(api.refreshAccount).mock.calls).toEqual([['a3']]);
    expect(stores).toEqual([next, next, next, next]);
  });
  it('認証コードは submitAccountLoginCode に URL と一緒に渡し、応答の一覧を Store に入れる', async () => {
    const submitAccountLoginCode = vi.fn(async () => next);
    const r = await runRow({ type: 'account.login.code', accountId: 'a1', code: 'abc#def', url: 'https://claude.ai/oauth/authorize?x' }, fakeApi({ submitAccountLoginCode }));
    expect(submitAccountLoginCode.mock.calls).toEqual([['a1', 'abc#def', 'https://claude.ai/oauth/authorize?x']]);
    expect(r.store.accounts).toEqual(next);
  });
  it('ログインは loginAccount を呼ぶだけで、進みは後から到着する', async () => {
    const loginAccount = vi.fn(async () => {});
    const r = await runRow({ type: 'account.login', accountId: 'a1' }, fakeApi({ loginAccount }));
    expect(loginAccount.mock.calls).toEqual([['a1']]);
    expect(r.store).toBe(r.during);
  });
  it('agent が codex なら、同じ行が Codex の API を呼ぶ（A7）', async () => {
    const api = fakeApi({ setCurrentCodexAccount: vi.fn(async () => next), previewCodexAccountDir: vi.fn(async () => ({ name: 'x', input: '', dir: '/h/.codex-x', suggested: true, exists: false, conflicts: [], registeredAs: null })), updateCodexAccount: vi.fn(async () => next), loginCodexAccount: vi.fn(async () => {}), cancelCodexAccountLogin: vi.fn(async () => next), refreshCodexAccount: vi.fn(async () => next) });
    const choose = await runRow({ type: 'account.choose', agent: 'codex', accountId: 'cw' }, api);
    await runRow({ type: 'account.add.preview', agent: 'codex', name: 'x', dir: '' }, api);
    await runRow({ type: 'account.update', agent: 'codex', accountId: 'cw', name: ' 会社 ' }, api);
    await runRow({ type: 'account.login', agent: 'codex', accountId: 'cw', method: 'deviceCode' }, api);
    await runRow({ type: 'account.login', agent: 'codex', accountId: 'cw' }, api);
    await runRow({ type: 'account.login.cancel', agent: 'codex', accountId: 'cw' }, api);
    await runRow({ type: 'account.refresh', agent: 'codex', accountId: 'cw' }, api);
    expect(choose.store.accounts).toEqual(next);
    expect(vi.mocked(api.setCurrentCodexAccount).mock.calls).toEqual([['cw']]);
    expect(vi.mocked(api.previewCodexAccountDir).mock.calls).toEqual([['x', '']]);
    expect(vi.mocked(api.updateCodexAccount).mock.calls).toEqual([['cw', { name: '会社' }]]);
    expect(vi.mocked(api.loginCodexAccount).mock.calls).toEqual([['cw', 'deviceCode'], ['cw', undefined]]);
    expect(vi.mocked(api.cancelCodexAccountLogin).mock.calls).toEqual([['cw']]);
    expect(vi.mocked(api.refreshCodexAccount).mock.calls).toEqual([['cw']]);
    expect(vi.mocked(api.setCurrentAccount)).not.toHaveBeenCalled();
  });
  it('更新は、渡された項目だけを送り、応答の一覧を Store に入れる', async () => {
    const updateAccount = vi.fn(async () => next);
    const api = fakeApi({ updateAccount });
    const r = await runRow({ type: 'account.update', accountId: 'a1', name: '研究室', color: '#7a4a9e' }, api);
    await runRow({ type: 'account.update', accountId: 'a1', color: '#7a4a9e' }, api);
    expect(updateAccount.mock.calls).toEqual([['a1', { name: '研究室', color: '#7a4a9e' }], ['a1', { color: '#7a4a9e' }]]);
    expect(r.store.accounts).toEqual(next);
  });
  it('更新の名前は前後の空白を落とし、空になれば送らず、送るものが無ければ何も呼ばない', async () => {
    const updateAccount = vi.fn(async () => next);
    const api = fakeApi({ updateAccount });
    await runRow({ type: 'account.update', accountId: 'a1', name: '  研究室 ' }, api);
    await runRow({ type: 'account.update', accountId: 'a1', name: '   ', color: '#7a4a9e' }, api);
    expect(updateAccount.mock.calls).toEqual([['a1', { name: '研究室' }], ['a1', { color: '#7a4a9e' }]]);
    const a = await runRow({ type: 'account.update', accountId: 'a1', name: '   ' }, api);
    const b = await runRow({ type: 'account.update', accountId: 'a1' }, api);
    expect([a.called, b.called]).toEqual([false, false]);
    expect(updateAccount).toHaveBeenCalledTimes(2);
  });
});

describe('設定の同期（作り直した実装）', () => {
  it('指示書の取り消しは DELETE を呼ぶだけで、応答は Store に入れない', async () => {
    const configDeleteOrder = vi.fn(async () => {});
    const r = await runRow({ type: 'configSync.order.cancel' }, fakeApi({ configDeleteOrder }));
    expect(configDeleteOrder).toHaveBeenCalledTimes(1);
    expect(r.store).toBe(r.during);
  });
  it('履歴を開いたときの既読は、POST を呼ぶだけで、応答は Store に入れない', async () => {
    const configHistorySeen = vi.fn(async () => {});
    const r = await runRow({ type: 'configSync.history.seen' }, fakeApi({ configHistorySeen }));
    expect(configHistorySeen).toHaveBeenCalledTimes(1);
    expect(r.store).toBe(r.during);
  });
  it('それでも送るは、更新後の送らなかった項目の一覧を Store に入れる', async () => {
    const list = { items: [{ id: 'u', kind: 'secret' as const, itemId: 'i', label: 'x', reason: 'secret:ghp_', allowed: true }] };
    const configSendUnsent = vi.fn(async () => list);
    const r = await runRow({ type: 'configSync.unsent.send', id: 'u' }, fakeApi({ configSendUnsent }));
    expect(configSendUnsent.mock.calls).toEqual([['u']]);
    expect(r.store.configDetail.unsent).toEqual(list);
  });
});

describe('非対話の会話', () => {
  it('件数だけを読み、ページは後ろへ足し、DTO は sessions に入れる', async () => {
    const dto = (id: string) => ({ id, projectId: 'p1', headless: true as const }) as never;
    const api = fakeApi({ headless: vi.fn(async (_p: string, limit?: number, offset?: number) => ({ total: 3, sessions: limit === undefined ? [] : offset === 0 ? [dto('a'), dto('b')] : [dto('c')] })) });
    const count = await runRow({ type: 'project.headless.load', projectId: 'p1' }, api);
    expect(vi.mocked(api.headless).mock.calls).toEqual([['p1', undefined, undefined]]);
    expect(count.store.headless).toEqual({ p1: { total: 3, ids: [] } });
    const first = applyHeadlessPage(count.store, 'p1', 0, { total: 3, sessions: [dto('a'), dto('b')] });
    expect(first.headless.p1).toEqual({ total: 3, ids: ['a', 'b'] });
    expect(Object.keys(first.sessions)).toEqual(expect.arrayContaining(['a', 'b']));
    const next = await runRow({ type: 'project.headless.load', projectId: 'p1', offset: 2 }, api, first);
    expect(vi.mocked(api.headless).mock.calls[1]).toEqual(['p1', 50, 2]);
    expect(next.store.headless.p1).toEqual({ total: 3, ids: ['a', 'b', 'c'] });
    // 件数だけを読み直しても、読んだ分は残る。
    expect(applyHeadlessPage(next.store, 'p1', undefined, { total: 4, sessions: [] }).headless.p1).toEqual({ total: 4, ids: ['a', 'b', 'c'] });
  });
});

describe('git の表示', () => {
  it('差分の一覧、プロジェクトの git は、答えを Store に入れる', async () => {
    const changes = { state: 'nogit' as const, root: null, tree: null, files: [], others: [], othersCapped: false };
    const api = fakeApi({ sessionChanges: vi.fn(async () => changes), projectGit: vi.fn(async () => ({ root: null, worktrees: [] })) });
    expect((await runRow({ type: 'git.changes.load', sessionId: 's1' }, api)).store.gitChanges).toEqual({ s1: changes });
    expect((await runRow({ type: 'project.git.load', projectId: 'p1' }, api)).store.projectGit).toEqual({ p1: { root: null, worktrees: [] } });
  });
  it('差分と編集は、ファイルの組で入れる。読めなければ理由を入れ、トーストにしない', async () => {
    const diff = { file: '/w/a.ts', rel: 'a.ts', status: 'M' as const, text: '', truncated: false, binary: false };
    const ok = await runRow({ type: 'git.diff.load', sessionId: 's1', file: '/w/a.ts' }, fakeApi({ sessionDiff: vi.fn(async () => diff) }));
    expect(ok.store.gitDiffs).toEqual({ 's1\n/w/a.ts': diff });
    const bad = await runRow({ type: 'git.edits.load', sessionId: 's1', file: '/w/a.ts' }, fakeApi({ sessionEdits: vi.fn(async () => { throw new Error('ありません'); }) }));
    expect(bad.store.gitEdits).toEqual({ 's1\n/w/a.ts': { error: 'ありません' } });
  });
});

describe('opencode のプロバイダー（設定）', () => {
  const SECRET = 'sk-ui-secret-123';
  const row = (id: string) => ({ id, name: id, via: 'key' as const, envName: null, url: null, where: 'remote' as const, price: null, canChangeKey: true, canDisconnect: true });
  const dto = (...ids: string[]) => ({ connected: ids.map(row), catalog: [], configPath: '/u/.config/opencode/opencode.json' });

  it('一覧を読む。読み直しが失敗しても前の一覧を残す', async () => {
    const opencodeProviders = vi.fn(async () => dto('opencode'));
    const r = await runRow({ type: 'opencode.providers.load' }, fakeApi({ opencodeProviders }));
    expect(r.during.opencodeProviders?.status).toBe('loading');
    expect(r.store.opencodeProviders).toMatchObject({ status: 'ready', data: dto('opencode') });
    const failed = await runRow({ type: 'opencode.providers.load' }, fakeApi({ opencodeProviders: vi.fn(async () => { throw new Error('boom'); }) }), r.store);
    expect(failed.store.opencodeProviders).toMatchObject({ status: 'ready', data: dto('opencode'), error: { op: 'load', message: 'boom' } });
  });

  it('API キーは呼び出しに渡すだけで、Store には置かない。接続して新しく入った行を added にする', async () => {
    const opencodeProviderKey = vi.fn(async () => dto('opencode', 'deepseek'));
    const start = { ...initialStore(), opencodeProviders: { status: 'ready' as const, data: dto('opencode'), busy: null, error: null, added: null, login: null } };
    const r = await runRow({ type: 'opencode.providers.key', id: 'deepseek', key: SECRET }, fakeApi({ opencodeProviderKey }), start);
    expect(opencodeProviderKey.mock.calls).toEqual([['deepseek', SECRET]]);
    expect(r.during.opencodeProviders?.busy).toEqual({ id: 'deepseek', op: 'key' });
    expect(r.store.opencodeProviders).toMatchObject({ busy: null, added: 'deepseek', data: dto('opencode', 'deepseek') });
    expect(JSON.stringify(r.store)).not.toContain(SECRET);
    expect(JSON.stringify(r.during)).not.toContain(SECRET);
  });

  it('失敗はトーストにせず、その行の欄のそばに出す理由として持つ', async () => {
    const r = await runRow({ type: 'opencode.providers.custom', name: 'gpu', url: 'http://x/v1', apiKey: SECRET }, fakeApi({ opencodeCustomProvider: vi.fn(async () => { throw new Error('モデル一覧を取得できませんでした。'); }) }));
    expect(r.store.opencodeProviders?.error).toEqual({ id: ':custom', op: 'custom', message: 'モデル一覧を取得できませんでした。' });
    expect(JSON.stringify(r.store)).not.toContain(SECRET);
  });

  it('ログインを始めて進みを聞く。始め直したあとに到着した古い答えは捨て、取り消すと消える', async () => {
    const opencodeLoginStatus = vi.fn(async () => ({ status: 'complete' as const, message: null }));
    const started = await runRow({ type: 'opencode.providers.login', id: 'github-copilot', method: 'device' }, fakeApi());
    expect(started.store.opencodeProviders?.login).toMatchObject({ id: 'github-copilot', status: 'pending', attempt: { attemptId: 'a1' } });
    const polled = await runRow({ type: 'opencode.providers.login.poll' }, fakeApi({ opencodeLoginStatus }), started.store);
    expect(opencodeLoginStatus.mock.calls).toEqual([['github-copilot', 'a1']]);
    expect(polled.store.opencodeProviders?.login?.status).toBe('complete');
    // 終わったものには聞かない。
    expect((await runRow({ type: 'opencode.providers.login.poll' }, fakeApi(), polled.store)).called).toBe(false);
    const call = actionCall({ type: 'opencode.providers.login.poll' }, started.store)!;
    const restarted = { ...started.store, opencodeProviders: { ...started.store.opencodeProviders!, login: { ...started.store.opencodeProviders!.login!, attempt: { ...started.store.opencodeProviders!.login!.attempt, attemptId: 'a2' } } } };
    const done = await call.run(fakeApi({ opencodeLoginStatus }));
    expect(done.apply!(restarted).opencodeProviders?.login?.status).toBe('pending');
    const cancelled = await runRow({ type: 'opencode.providers.login.cancel' }, fakeApi(), started.store);
    expect(cancelled.during.opencodeProviders?.login).toBeNull();
  });
});

describe('閉じている間に溜まったイベントの通知カード', () => {
  const held = [{ bindingId: 'b1', facts: [{ source: 'github' as const, event: 'ci_done', repo: 'o/r', number: 3, receivedAt: 1 }] }];
  const SYNC = { state: 'ok', revoked: false, workerCompat: 12 } as never;
  const ready = (): Store => ({ ...initialStore(), sync: SYNC });
  it('読み直すと山を Store に入れる。同じ山なら Store を動かさず、失敗は黙って残す', async () => {
    const heldEvents = vi.fn(async () => ({ held }));
    const r = await runRow({ type: 'heldEvents.load' }, fakeApi({ heldEvents }), ready());
    expect(r.store.heldEvents).toEqual(held);
    const again = await runRow({ type: 'heldEvents.load' }, fakeApi({ heldEvents }), r.store);
    expect(again.store).toBe(r.store);
    const f = await runRow({ type: 'heldEvents.load' }, fakeApi({ heldEvents: vi.fn(async () => { throw new Error('down'); }) }), r.store);
    expect(f.store).toBe(f.during);
    expect(f.toast).toBeNull();
  });
  it('イベントを使えない PC（クラウドなし、Worker が古い）では読みに行かない', async () => {
    const heldEvents = vi.fn(async () => ({ held }));
    for (const sync of [null, { state: 'off', revoked: false, workerCompat: 12 }, { state: 'ok', revoked: false, workerCompat: 11 }]) {
      const r = await runRow({ type: 'heldEvents.load' }, fakeApi({ heldEvents }), { ...initialStore(), sync: sync as never });
      expect(r.called).toBe(false);
    }
    expect(heldEvents).not.toHaveBeenCalled();
  });
  it('選びを送ったら山を読み直す。送れなかったときは、エラーのトーストにする（Runtime が出す）', async () => {
    const runHeldEvents = vi.fn(async () => ({ ok: true }));
    const heldEvents = vi.fn(async () => ({ held: [] }));
    const choices = [{ bindingId: 'b1', mode: 'latest' as const }];
    const r = await runRow({ type: 'heldEvents.run', choices }, fakeApi({ runHeldEvents, heldEvents }), { ...ready(), heldEvents: held });
    expect(runHeldEvents.mock.calls).toEqual([[choices]]);
    expect(r.store.heldEvents).toEqual([]);
    await expect(runRow({ type: 'heldEvents.run', choices }, fakeApi({ runHeldEvents: vi.fn(async () => { throw new Error('busy'); }) }), ready())).rejects.toThrow('busy');
  });
  it('選びを送ったあとの読み直しだけが失敗しても、送った分は済んでいるので通知カードは下げる', async () => {
    const r = await runRow({ type: 'heldEvents.run', choices: [{ bindingId: 'b1', mode: 'skip' }] }, fakeApi({ runHeldEvents: vi.fn(async () => ({ ok: true })), heldEvents: vi.fn(async () => { throw new Error('down'); }) }), { ...ready(), heldEvents: held });
    expect(r.store.heldEvents).toEqual([]);
  });
});

describe('自動で続行の束を閉じる', () => {
  it('束の id で API を呼び、その束を Store から外す', async () => {
    const dismissLimitResume = vi.fn(async () => ({ ok: true }));
    const b = (id: string) => ({ id, kind: 'weekly' as const, resetsAt: 1, at: 2, sessions: [] });
    const r = await runRow({ type: 'limitResume.dismiss', id: 'b1' }, fakeApi({ dismissLimitResume }), { ...initialStore(), limitResumes: [b('b1'), b('b2')] });
    expect(dismissLimitResume.mock.calls).toEqual([['b1']]);
    expect(r.store.limitResumes.map((x) => x.id)).toEqual(['b2']);
  });
});

describe('予定の画面のイベント', () => {
  const binding = { id: 'b1', source: { kind: 'hook' }, action: { kind: 'new', projectId: null }, prompt: 'p', passBody: false, allowAuthors: [], state: 'active', hookUrl: null, createdAt: 1, expiresAt: null, runs: [] } as never;
  const claim = { sessionId: 's1', repo: 'o/r', pr: 3, claimedAt: 1, sessionTitle: 'T' };
  const apiWith = (over: Partial<ApiClient> = {}) => fakeApi({ eventBindings: vi.fn(async () => ({ bindings: [binding] })), prClaims: vi.fn(async () => ({ claims: [claim] })), ...over });
  const input = { source: { kind: 'hook' }, action: { kind: 'new', projectId: null }, prompt: 'p', passBody: false, allowAuthors: [] } as never;

  it('読み直すと結び付けと PR の印を入れる。失敗は黙って前の一覧を残す', async () => {
    const r = await runRow({ type: 'events.load' }, apiWith());
    expect(r.store.eventTrigger).toMatchObject({ ready: true, bindings: [binding], claims: [claim] });
    const f = await runRow({ type: 'events.load' }, apiWith({ eventBindings: vi.fn(async () => { throw new Error('down'); }) }));
    expect(f.store).toBe(f.during);
    expect(f.toast).toBeNull();
  });
  it('作れたら読み直して、作れた回数を 1 つ進める', async () => {
    const createEventBinding = vi.fn(async () => ({ binding }));
    const r = await runRow({ type: 'events.create', input }, apiWith({ createEventBinding }));
    expect(createEventBinding.mock.calls).toEqual([[input]]);
    expect(r.during.eventTrigger.form.busy).toBe(true);
    expect(r.store.eventTrigger).toMatchObject({ bindings: [binding], form: { busy: false, error: null, done: 1 } });
  });
  it('webhook を付けられなかったときは何も読み直さず、フォームの理由にする', async () => {
    const noAdmin = await runRow({ type: 'events.create', input }, apiWith({ createEventBinding: vi.fn(async () => ({ hook: { status: 'no_admin' as const } })) }));
    expect(noAdmin.store.eventTrigger.form).toEqual({ busy: false, error: { kind: 'no_admin' }, done: 0 });
    expect(noAdmin.store.eventTrigger.bindings).toEqual([]);
    const failed = await runRow({ type: 'events.create', input }, apiWith({ createEventBinding: vi.fn(async () => ({ hook: { status: 'failed' as const, message: 'gh が見つかりません' } })) }));
    expect(failed.store.eventTrigger.form.error).toEqual({ kind: 'text', text: 'gh が見つかりません' });
  });
  it('作成の失敗はトーストにせず、フォームの理由にする', async () => {
    const r = await runRow({ type: 'events.create', input }, apiWith({ createEventBinding: vi.fn(async () => { throw new Error('イベントの設定は 50 件までです'); }) }));
    expect(r.store.eventTrigger.form).toEqual({ busy: false, error: { kind: 'text', text: 'イベントの設定は 50 件までです' }, done: 0 });
  });
  it('承認、削除、PR の印の答えは済んだら読み直し、承認の webhook の失敗は一覧の頭の理由にする', async () => {
    const approve = vi.fn(async () => ({ binding }));
    const a = await runRow({ type: 'events.approve', id: 'b1' }, apiWith({ approveEventBinding: approve }));
    expect(approve.mock.calls).toEqual([['b1']]);
    expect(a.store.eventTrigger).toMatchObject({ ready: true, bindings: [binding], error: null });
    const held = await runRow({ type: 'events.approve', id: 'b1' }, apiWith({ approveEventBinding: vi.fn(async () => ({ hook: { status: 'no_admin' as const } })) }));
    expect(held.store.eventTrigger.error).toEqual({ kind: 'no_admin' });
    const del = vi.fn(async () => ({ ok: true }));
    await runRow({ type: 'events.remove', id: 'b1' }, apiWith({ deleteEventBinding: del }));
    expect(del.mock.calls).toEqual([['b1']]);
    const ans = vi.fn(async () => ({ ok: true }));
    await runRow({ type: 'events.claim', op: 'reject', sessionId: 's1', repo: 'o/r', pr: 3 }, apiWith({ answerPrClaim: ans }));
    expect(ans.mock.calls).toEqual([['reject', { sessionId: 's1', repo: 'o/r', pr: 3 }]]);
    const bad = await runRow({ type: 'events.remove', id: 'x' }, apiWith({ deleteEventBinding: vi.fn(async () => { throw new Error('イベントの設定が見つかりません'); }) }));
    expect(bad.store.eventTrigger.error).toEqual({ kind: 'text', text: 'イベントの設定が見つかりません' });
  });
  it('書き込みが済んで読み直しだけが失敗したときは、済んだことにする（作ったフォームは閉じ、打ち直しの二重を避ける）', async () => {
    const down = { eventBindings: vi.fn(async () => { throw new Error('down'); }) };
    const made = await runRow({ type: 'events.create', input }, apiWith({ ...down, createEventBinding: vi.fn(async () => ({ binding })) }));
    expect(made.store.eventTrigger.form).toEqual({ busy: false, error: null, done: 1 });
    const approved = await runRow({ type: 'events.approve', id: 'b1' }, apiWith({ ...down, approveEventBinding: vi.fn(async () => ({ binding })) }));
    expect(approved.store.eventTrigger.error).toBeNull();
    const removed = await runRow({ type: 'events.remove', id: 'b1' }, apiWith(down));
    expect(removed.store.eventTrigger.error).toBeNull();
  });
  it('rev は読み直しと操作が済んだときに進み、始めたときには進めない（repo のラベルが取り直す合図）', async () => {
    const r = await runRow({ type: 'events.load' }, apiWith());
    expect(r.store.eventTrigger.rev).toBe(r.during.eventTrigger.rev + 1);
    // 一覧が同じままの読み直しでは、Store も rev も動かさない。
    // 変わったときだけ進む。
    const again = await runRow({ type: 'events.load' }, apiWith(), r.store);
    expect(again.store).toBe(r.store);
    const changed = await runRow({ type: 'events.load' }, apiWith({ eventBindings: vi.fn(async () => ({ bindings: [] })) }), r.store);
    expect(changed.store.eventTrigger.rev).toBe(r.store.eventTrigger.rev + 1);
    const a = await runRow({ type: 'events.approve', id: 'b1' }, apiWith({ approveEventBinding: vi.fn(async () => ({ binding })) }));
    expect(a.during.eventTrigger.rev).toBe(0);
    expect(a.store.eventTrigger.rev).toBe(1);
    const bad = await runRow({ type: 'events.approve', id: 'b1' }, apiWith({ approveEventBinding: vi.fn(async () => { throw new Error('x'); }) }));
    expect(bad.store.eventTrigger.rev).toBe(1);
  });
  it('webhook を付けられず理由の文が無いときは、決めた一文の印にする', async () => {
    const r = await runRow({ type: 'events.create', input }, apiWith({ createEventBinding: vi.fn(async () => ({ hook: { status: 'failed' as const } })) }));
    expect(r.store.eventTrigger.form.error).toEqual({ kind: 'hook_failed' });
  });
});

describe('任せる（away）と仮に進んだ質問（heldAsk）', () => {
  const away = { on: true, since: 5, by: 'manual' as const, deferAt: null };
  const held = [{ id: 'h1', sessionId: 's1', deviceId: 'd1', questions: [{ question: 'Q', header: null, options: [{ label: 'A', description: null }, { label: 'B', description: null }], chosen: 'A' }], context: null, by: 'away' as const, at: 1 }];
  it('away.load は状態を Store に入れる', async () => {
    const r = await runRow({ type: 'away.load' }, fakeApi({ away: vi.fn(async () => away) }));
    expect(r.store.away).toEqual(away);
  });
  it('away.toggle は今の反対を送り、返った状態を入れる。点灯中なら消灯を送る', async () => {
    const setAway = vi.fn(async (on: boolean) => ({ ...away, on }));
    const r = await runRow({ type: 'away.toggle' }, fakeApi({ setAway }), { ...initialStore(), away });
    expect(setAway).toHaveBeenCalledWith(false);
    expect(r.store.away?.on).toBe(false);
    const r2 = await runRow({ type: 'away.toggle' }, fakeApi({ setAway }), initialStore());
    expect(setAway).toHaveBeenLastCalledWith(true);
    expect(r2.store.away?.on).toBe(true);
  });
  it('away.back は戻った印を送り、返った状態を入れる', async () => {
    const awayBack = vi.fn(async () => ({ on: false, since: null, by: null, deferAt: null }));
    const r = await runRow({ type: 'away.back' }, fakeApi({ awayBack }), { ...initialStore(), away });
    expect(awayBack).toHaveBeenCalledTimes(1);
    expect(r.store.away?.on).toBe(false);
  });
  it('heldAsk.load は全件を入れる。heldAsk.resolve は送って、その行を外す', async () => {
    const l = await runRow({ type: 'heldAsk.load' }, fakeApi({ heldAsks: vi.fn(async () => held) }));
    expect(l.store.heldAsks).toEqual(held);
    const resolveHeldAsk = vi.fn(async () => ({ ok: true }));
    const r = await runRow({ type: 'heldAsk.resolve', id: 'h1', body: { action: 'keep' } }, fakeApi({ resolveHeldAsk }), l.store);
    expect(resolveHeldAsk).toHaveBeenCalledWith('h1', { action: 'keep' });
    expect(r.store.heldAsks).toEqual([]);
  });
});
