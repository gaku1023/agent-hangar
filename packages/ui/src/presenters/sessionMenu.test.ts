import { describe, expect, it } from 'vitest';
import { translator, type ProjectDto, type RunDto, type SessionDto, type TabDto } from '@agent-hangar/shared';
import { initialStore, type Store } from '../store/store.ts';
import { moveTargetIds, presentSessionMenu, sessionMenuEntries, type SessionMenuProps } from './sessionMenu.ts';
import { sessionDto } from '../test/sessionDto.ts';

const NOW = new Date(2026, 9, 16, 12, 0).getTime();
const ja = translator('ja');
const en = translator('en');
const session = (over: Partial<SessionDto> = {}): SessionDto => (sessionDto({ projectId: 'p1', name: 'ログイン画面の直し', cwd: '/Users/me/src/app', firstPrompt: 'first', startedAt: NOW - 7_200_000, lastActivityAt: NOW - 60_000, hasTranscript: true, stats: { turns: 12, model: null, effort: null, filesChanged: 0, prUrl: null, inputTokens: 0, outputTokens: 0, contextPercent: null, costUsd: null }, ...over }));
const project = (over: Partial<ProjectDto> = {}): ProjectDto => ({ id: 'p1', name: 'app', status: 'active', isScratch: false, path: '/Users/me/src/app', resolved: true, lastActivityAt: null, runningCount: 0, openTodoCount: 0, updatedAt: 1, unresolved: null, ...over });
const run = (over: Partial<RunDto> = {}): RunDto => ({ id: 'r1', sessionId: 's1', deviceId: 'd', kind: 'start', tmuxName: 'hangar-r1', pid: null, startedAt: NOW - 60_000, endedAt: null, endReason: null, heartbeatAt: NOW, ...over });
const shellTab = (id: string): TabDto => ({ id, runId: 'r1', sessionId: 's1', kind: 'shell', title: 'zsh', tmuxName: `hangar-${id}`, createdAt: NOW, closedAt: null });
const storeWith = (s: SessionDto, extra: Partial<Store> = {}): Store => ({ ...initialStore(), sessions: { [s.id]: s }, projects: { p1: project(), p2: project({ id: 'p2', name: 'paper' }) }, ...extra } as Store);

const keys = (m: SessionMenuProps) => sessionMenuEntries(ja, m).map((e) => e.key);
const entry = (m: SessionMenuProps, key: string) => sessionMenuEntries(ja, m).find((e) => e.key === key)!;

describe('起動元から外す', () => {
  const child = session({ id: 'c', spawnedBy: 's1' });
  it('起動元があるときだけ、プロジェクトの変更の前に出す', () => {
    const store = { ...storeWith(session()), sessions: { s1: session(), c: child } };
    const k = keys(presentSessionMenu(store, child, ja));
    expect(k.indexOf('detachSpawn')).toBe(k.indexOf('move') - 1);
    expect(entry(presentSessionMenu(store, child, ja), 'detachSpawn').send).toEqual({ type: 'session.spawn.detach', id: 'c' });
    expect(keys(presentSessionMenu(store, session(), ja))).not.toContain('detachSpawn');
  });
  it('起動元が Done でも出す（戻したときにまた入れ子にならないように）', () => {
    const done = session({ state: { status: 'done', setBy: 'user', setAt: NOW, note: null, returnOn: null, candidate: null } as SessionDto['state'] });
    const store = { ...storeWith(done), sessions: { s1: done, c: child } };
    expect(keys(presentSessionMenu(store, child, ja))).toContain('detachSpawn');
  });
});

describe('セッションのメニューの中身（presentSessionMenu）', () => {
  it('終わった会話は、状態の 4 つ、プロジェクトを変更、削除を並べ、停止は出さない', () => {
    const s = session({ state: { status: 'done', setBy: 'user', setAt: NOW, note: null, returnOn: null, candidate: null } as SessionDto['state'] });
    const m = presentSessionMenu(storeWith(s), s, ja);
    expect(m).toMatchObject({ id: 's1', name: 'ログイン画面の直し', status: 'done', stop: null, moveBlocked: null, resumeHere: null });
    expect(keys(m)).toEqual(['active', 'paused', 'done', 'archived', 'markUnread', 'pin', 'hide', 'snooze', 'duplicate', 'splitRight', 'splitDown', 'move', 'copyId', 'delete']);
  });
  it('スヌーズの項目はピン留めの隣に置き、押すたびに語と向きが入れ替わる。「ミュートする」は出さない。スヌーズ中は「未読に戻す」を出さない', () => {
    const s = session({ live: 'busy' });
    const m = presentSessionMenu(storeWith(s), s, ja);
    expect(entry(m, 'snooze')).toMatchObject({ label: '完了までスヌーズ', icon: 'moon', disabled: null, send: { type: 'session.snooze', id: 's1', snoozed: true } });
    expect(keys(m)).not.toContain('mute');
    const z = session({ live: 'busy', snoozedAt: NOW });
    const mz = presentSessionMenu(storeWith(z), z, ja);
    expect(entry(mz, 'snooze')).toMatchObject({ label: 'スヌーズを解除する', icon: 'moon', send: { type: 'session.snooze', id: 's1', snoozed: false } });
    expect(keys(mz)).not.toContain('markUnread');
    expect(keys(mz)).not.toContain('mute');
  });
  describe('スヌーズの項目は、作業中（running）か裏だけ（aside）のときだけ押せる。それ以外は灰色にし、理由はホバーで出す', () => {
    const has = (s: SessionDto) => { const e = entry(presentSessionMenu(storeWith(s), s, ja), 'snooze'); return e !== undefined && e.disabled === null; };
    it('押せないときも項目は残し、理由をホバーだけで出す（quietReason）', () => {
      const s = session({ live: 'idle' });
      expect(entry(presentSessionMenu(storeWith(s), s, ja), 'snooze')).toMatchObject({ label: '完了までスヌーズ', icon: 'moon', disabled: '作業中の会話のみスヌーズできます', quietReason: true });
    });
    const lock = (over: Record<string, unknown>) => ({ deviceId: 'd2', deviceName: 'B', startedAt: NOW, stale: false, live: 'busy', aside: null, reason: null, ...over }) as unknown as SessionDto['lock'];
    it('busy（running）と、busy で裏の作業が残る（aside）では出す', () => {
      expect(has(session({ live: 'busy' }))).toBe(true);
      expect(has(session({ live: 'busy', liveAside: { shell: true, agents: 0 } }))).toBe(true);
    });
    it('idle、waiting、登録に居ない（none）、終了では出ない', () => {
      expect(has(session({ live: 'idle' }))).toBe(false);
      expect(has(session({ live: 'waiting' }))).toBe(false);
      expect(has(session({ live: null }))).toBe(false);
      expect(has(session({ live: null, state: { status: 'done', setBy: 'user', setAt: NOW, note: null, returnOn: null, candidate: null } as SessionDto['state'] }))).toBe(false);
    });
    it('スヌーズ中は、段階によらず「スヌーズを解除する」を出す', () => {
      for (const live of ['busy', 'idle', 'waiting', null] as const) {
        const z = session({ live, snoozedAt: NOW });
        expect(entry(presentSessionMenu(storeWith(z), z, ja), 'snooze')).toMatchObject({ label: 'スヌーズを解除する', send: { type: 'session.snooze', id: 's1', snoozed: false } });
      }
    });
    it('別の PC の会話は、ロックの状態（サイドバーの点と同じ読み方）で決める。busy と裏だけは出し、idle、waiting、黙った PC、未知は出ない', () => {
      expect(has(session({ lock: lock({ live: 'busy' }) }))).toBe(true);
      expect(has(session({ lock: lock({ live: 'busy', aside: { shell: false, agents: 1 } }) }))).toBe(true);
      expect(has(session({ lock: lock({ live: 'idle' }) }))).toBe(false);
      expect(has(session({ lock: lock({ live: 'waiting' }) }))).toBe(false);
      expect(has(session({ lock: lock({ live: 'busy', stale: true }) }))).toBe(false);
      expect(has(session({ lock: lock({ live: null }) }))).toBe(false);
    });
  });
  it('ミュート中の会話にだけ「ミュートを解除する」を、スヌーズの項目の隣に残す。ミュート中は「未読に戻す」を出さない', () => {
    const q = session({ mutedAt: NOW, live: 'busy' });
    const mq = presentSessionMenu(storeWith(q), q, ja);
    const k = keys(mq);
    expect(k.slice(k.indexOf('pin'), k.indexOf('pin') + 4)).toEqual(['pin', 'hide', 'snooze', 'mute']);
    expect(entry(mq, 'mute')).toMatchObject({ label: 'ミュートを解除する', icon: 'bell', send: { type: 'session.mute', id: 's1', muted: false } });
    expect(keys(mq)).not.toContain('markUnread');
  });
  it('hangar で動いている会話は停止を押せ、削除は出さない（止めると出る）', () => {
    const s = session({ live: 'busy' });
    const m = presentSessionMenu(storeWith(s, { runs: { r1: run() }, tabs: { t2: shellTab('t2') } }), s, ja);
    expect(m.stop).toEqual({ runId: 'r1', working: true, aside: false, shellTabs: 1 });
    expect(keys(m)).toEqual(['active', 'paused', 'done', 'archived', 'markUnread', 'pin', 'hide', 'snooze', 'duplicate', 'splitRight', 'splitDown', 'move', 'copyId', 'stop']);
    expect(entry(m, 'stop')).toMatchObject({ label: '停止', danger: true, disabled: null, send: { type: 'session.kill', runId: 'r1', working: true, aside: false, shellTabs: 1 } });
  });
  it('外部ターミナルで動いている会話は、停止を外部ターミナルの理由で押せず、削除は出さない', () => {
    const s = session({ live: 'idle' });
    const m = presentSessionMenu(storeWith(s), s, ja);
    expect(m.stop).toBe('external');
    expect(entry(m, 'stop')).toMatchObject({ disabled: '外部ターミナルで実行中', danger: true, send: null });
    expect(keys(m)).not.toContain('delete');
  });
  it('ほかの PC で動いている会話は、その PC に頼む停止を出し、削除は出さない。黙った PC の会話は今までどおり削除', () => {
    const lock = (over: Partial<NonNullable<SessionDto['lock']>> = {}): SessionDto['lock'] => ({ deviceId: 'd2', deviceName: 'Mac', runId: 'r9', heartbeatAt: NOW, stale: false, live: 'busy', ...over });
    const busy = session({ lock: lock() });
    const m = presentSessionMenu(storeWith(busy), busy, ja);
    expect(m.stop).toEqual({ peer: true, working: true, aside: false });
    expect(keys(m)).not.toContain('delete');
    expect(entry(m, 'stop')).toMatchObject({ label: '停止', danger: true, disabled: null, send: { type: 'session.peerStop', id: 's1', working: true, aside: false } });
    const idle = session({ lock: lock({ live: 'idle' }) });
    expect(presentSessionMenu(storeWith(idle), idle, ja).stop).toEqual({ peer: true, working: false, aside: false });
    const aside = session({ lock: lock({ aside: { shell: true, agents: 0 } }) });
    expect(presentSessionMenu(storeWith(aside), aside, ja).stop).toEqual({ peer: true, working: true, aside: true });
    const stale = session({ lock: lock({ stale: true }) });
    const ms = presentSessionMenu(storeWith(stale), stale, ja);
    expect(ms.stop).toBeNull();
    expect(keys(ms)).toContain('delete');
  });
  it('本文の消えた会話も、移動と削除は押せる（消すのは hangar の行と印だけになる）', () => {
    const s = session({ hasTranscript: false });
    const m = presentSessionMenu(storeWith(s), s, ja);
    expect(entry(m, 'move').disabled).toBeNull();
    expect(entry(m, 'copyId')).toMatchObject({ label: 'セッション ID をコピー', disabled: null, send: { type: 'session.copyId', id: m.id } });
    expect(entry(m, 'delete').disabled).toBeNull();
  });
  it('ほかに移せるプロジェクトが無ければ、プロジェクトを変更を理由を添えて押せない', () => {
    const s = session();
    const m = presentSessionMenu({ ...storeWith(s), projects: { p1: project() } } as Store, s, ja);
    expect(entry(m, 'move').disabled).toBe('移動できるプロジェクトがありません');
  });
  it('ほかの PC の会話は、先頭に「この PC で再開」を置く', () => {
    const s = session({ remoteOnly: true });
    const m = presentSessionMenu(storeWith(s), s, ja);
    expect(keys(m)[0]).toBe('resumeHere');
    expect(entry(m, 'resumeHere')).toMatchObject({ label: 'この PC で再開', disabled: null, send: { type: 'session.resumeHere.open', id: 's1' } });
  });
});

describe('移せる先（moveTargetIds）', () => {
  it('クイックセッションは全 PC で 1 つなので、この PC の場所がまだ無くても移せる先に並べる。しまったプロジェクトといまの所属は除く', () => {
    const store = { ...initialStore(), projects: {
      p1: project(), p2: project({ id: 'p2', name: 'paper', status: 'archived' }),
      q: project({ id: 'q', name: 'quick', isScratch: true, path: null }),
    } } as Store;
    expect(moveTargetIds(store, 'p1')).toEqual(['q']);
    expect(moveTargetIds(store, 'q')).toEqual(['p1']);
  });
});

describe('セッションのメニューの項目（sessionMenuEntries）', () => {
  const base = (over: Partial<SessionMenuProps> = {}): SessionMenuProps => ({ id: 's1', name: 'n', status: null, resumeHere: null, stop: null, moveBlocked: null, snoozable: true, ...over });
  it('状態の 4 つは、いまの状態に ✓ を付け、色の点と打鍵の印 u・p・d・a を持つ', () => {
    for (const status of [null, 'paused', 'done', 'archived'] as const) {
      const states = sessionMenuEntries(ja, base({ status })).filter((e) => e.dot);
      expect(states.map((e) => [e.label, e.dot, e.kbd])).toEqual([['Active', 'active', 'u'], ['Paused', 'paused', 'p'], ['Done', 'done', 'd'], ['Archived', 'archived', 'a']]);
      expect(states.filter((e) => e.checked).map((e) => e.key)).toEqual([status ?? 'active']);
      expect(states.every((e) => e.checked !== undefined)).toBe(true);
    }
  });
  it('状態を選ぶと、その状態にする。Paused は戻る日のダイアログを開く', () => {
    const e = sessionMenuEntries(ja, base({ status: 'done' }));
    expect(e.find((x) => x.key === 'active')!.send).toEqual({ type: 'session.state.set', id: 's1', status: null });
    expect(e.find((x) => x.key === 'paused')!.send).toEqual({ type: 'session.pause.open', id: 's1', from: 'menu' });
    expect(e.find((x) => x.key === 'archived')!.send).toEqual({ type: 'session.state.set', id: 's1', status: 'archived' });
  });
  it('いまの状態を選び直したときは、Paused ならダイアログを開き、ほかは何もしない', () => {
    expect(sessionMenuEntries(ja, base({ status: 'paused' })).find((x) => x.key === 'paused')!.send).toEqual({ type: 'session.pause.open', id: 's1', from: 'menu' });
    expect(sessionMenuEntries(ja, base({ status: 'done' })).find((x) => x.key === 'done')!.send).toBeNull();
    expect(sessionMenuEntries(ja, base({ status: 'archived' })).find((x) => x.key === 'archived')!.send).toBeNull();
    expect(sessionMenuEntries(ja, base({ status: null })).find((x) => x.key === 'active')!.send).toBeNull();
  });
  it('自動で付いた Done と、動いたまま残っている Done・Archived は、選び直すとその状態を送る', () => {
    const st = (status: 'done' | 'archived' | 'paused', setBy: 'user' | 'import') => ({ status, setBy, setAt: NOW, note: null, returnOn: null, returnTime: null, candidate: null }) as SessionDto['state'];
    const doneOf = (s: SessionDto, key = 'done') => entry(presentSessionMenu(storeWith(s), s, ja), key).send;
    const set = { type: 'session.state.set', id: 's1', status: 'done' };
    expect(doneOf(session({ state: st('done', 'import') }))).toEqual(set);
    expect(doneOf(session({ state: st('done', 'user'), live: 'idle' }))).toEqual(set);
    expect(doneOf(session({ state: st('archived', 'user'), live: 'idle' }), 'archived')).toEqual({ ...set, status: 'archived' });
    // 終わった会話と、もう停止の対象になっているもの（parked）では何もしない。
    expect(doneOf(session({ state: st('done', 'user') }))).toBeNull();
    expect(doneOf(session({ state: st('done', 'user'), live: 'idle', parked: true }))).toBeNull();
  });
  it('プロジェクトを変更（m）の前と、停止の前に区切りを置く。動いている間は削除を出さず、危険色は停止だけ', () => {
    const e = sessionMenuEntries(ja, base({ stop: { runId: 'r1', working: false, aside: false, shellTabs: 0 } }));
    const move = e.find((x) => x.key === 'move')!;
    expect(move).toMatchObject({ label: 'プロジェクトを変更…', kbd: 'm', separatorBefore: true, send: { type: 'session.move.open', id: 's1' } });
    expect(e.find((x) => x.key === 'stop')!.separatorBefore).toBe(true);
    expect(e.filter((x) => x.danger).map((x) => x.key)).toEqual(['stop']);
    // 停止の補足の 1 行は出さない。
    expect(e.find((x) => x.key === 'stop')!.note).toBeUndefined();
  });
  it('停止が無いときは、削除の前に区切りを置く。削除は確認のダイアログを開く', () => {
    const del = sessionMenuEntries(ja, base()).find((x) => x.key === 'delete')!;
    expect(del).toMatchObject({ separatorBefore: true, disabled: null, send: { type: 'session.delete.open', id: 's1' } });
  });
  it('英語の画面では英語の短い語にする', () => {
    expect(sessionMenuEntries(en, base({ stop: 'external' })).map((x) => x.label)).toEqual(['Active', 'Paused', 'Done', 'Archived', 'Mark as Unread', 'Pin', 'Hide from sidebar', 'Snooze until done', 'New Session with Same Settings…', 'Split Right', 'Split Down', 'Change project…', 'Copy session ID', 'Stop']);
    expect(sessionMenuEntries(en, base()).map((x) => x.label)).toEqual(['Active', 'Paused', 'Done', 'Archived', 'Mark as Unread', 'Pin', 'Hide from sidebar', 'Snooze until done', 'New Session with Same Settings…', 'Split Right', 'Split Down', 'Change project…', 'Copy session ID', 'Delete…']);
  });
});

describe('画面の分割の項目（sessionMenuEntries）', () => {
  const base = (over: Partial<SessionMenuProps> = {}): SessionMenuProps => ({ id: 's1', name: 'n', status: null, resumeHere: null, stop: null, moveBlocked: null, snoozable: true, ...over });
  it('「右に分割して開く」「下に分割して開く」が、操作中のペイン（target は null）へ向けた pane.open を出す', () => {
    const e = sessionMenuEntries(ja, base());
    expect(e.slice(9, 11)).toMatchObject([
      { key: 'splitRight', label: '右に分割して開く', send: { type: 'pane.open', sessionId: 's1', target: null, side: 'right' }, disabled: null },
      { key: 'splitDown', label: '下に分割して開く', send: { type: 'pane.open', sessionId: 's1', target: null, side: 'down' }, disabled: null },
    ]);
    // 状態が先頭で、分割の項目はその後ろ。状態と分割のあいだに区切りを置く。
    expect(e.slice(0, 4).map((x) => x.key)).toEqual(['active', 'paused', 'done', 'archived']);
    expect(e.find((x) => x.key === 'active')!.separatorBefore).toBeFalsy();
    expect(e.find((x) => x.key === 'splitRight')!.separatorBefore).toBe(true);
    expect(e.find((x) => x.key === 'splitDown')!.separatorBefore).toBeFalsy();
  });
  it('そのセッションが木にあるときは、分割のまとまりの先頭に「表示中のペインへ移動」（pane.focus）が付く。木に無ければ出ない', () => {
    const e = sessionMenuEntries(ja, base({ pane: 'p7' }));
    expect(e[9]).toMatchObject({ key: 'goToPane', label: '表示中のペインへ移動', send: { type: 'pane.focus', pane: 'p7' }, disabled: null });
    expect(e.slice(10, 12).map((x) => x.key)).toEqual(['splitRight', 'splitDown']);
    expect(e[4]!.separatorBefore).toBe(true);
    expect(e[5]!.separatorBefore).toBeFalsy();
    expect(sessionMenuEntries(ja, base({ pane: null })).map((x) => x.key)).not.toContain('goToPane');
    expect(sessionMenuEntries(ja, base()).map((x) => x.key)).not.toContain('goToPane');
  });
  it('ほかの PC の会話では「この PC で再開」を、状態より先（先頭）に置く', () => {
    expect(sessionMenuEntries(ja, base({ resumeHere: { setLocation: null } })).slice(0, 2).map((x) => x.key)).toEqual(['resumeHere', 'active']);
  });
  it('英語の画面では Split Right、Split Down、Go to Pane', () => {
    expect(sessionMenuEntries(en, base({ pane: 'p1' })).slice(9, 12).map((x) => x.label)).toEqual(['Go to Pane', 'Split Right', 'Split Down']);
  });
});
