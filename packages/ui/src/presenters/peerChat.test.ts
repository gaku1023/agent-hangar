import { describe, expect, it } from 'vitest';
import { translator, type PeerChatItem, type PeerChatQueued, type SessionDto } from '@agent-hangar/shared';
import { initialState } from '../mediator/transition.ts';
import { initialStore, type Store } from '../store/store.ts';
import { emptySlice, type PeerChatSlice } from '../store/peerChat.ts';
import { isPeerChatCandidate, permissionWord, presentPeerChat } from './peerChat.ts';
import { presentSession } from './session.ts';
import { sessionDto } from '../test/sessionDto.ts';

const ja = translator('ja');
const NOW = Date.parse('2026-11-06T12:00:00Z');
const MAC = { deviceId: 'd-mac', deviceName: 'Mac' };
const stats = { turns: 3, model: null, effort: null, filesChanged: 0, prUrl: null, inputTokens: 0, outputTokens: 0, contextPercent: null, costUsd: 0 };
const session = (over: Partial<SessionDto> = {}): SessionDto => (sessionDto({ name: '同期の衝突を調べる', cwd: '/w/app', startedAt: NOW - 3_600_000, lastActivityAt: NOW - 1000, lastTurnAt: NOW - 1000, hasTranscript: true, stats, lock: { deviceId: 'd-mac', deviceName: 'Mac', runId: 'r9', heartbeatAt: NOW, stale: false }, ...over }) as SessionDto);
const user = (uuid: string, text: string, from?: typeof MAC): PeerChatItem => ({ uuid, at: 1, kind: 'user', text, ...(from ? { from } : {}) });
const ai = (uuid: string, text: string): PeerChatItem => ({ uuid, at: 2, kind: 'assistant', text });
const tool = (uuid: string): PeerChatItem => ({ uuid, at: 3, kind: 'tool', text: 'Grep', tool: { name: 'Grep', summary: '"parent row" packages/server', ok: true } });
const ask = (answered = false): PeerChatItem => ({
  uuid: 'k1', at: 4, kind: 'permission', text: 'git push origin fix',
  ask: { askId: 'ask-1', kind: 'permission', tool: 'Bash', input: 'git push origin fix', options: [{ key: 'allow', label: 'Yes' }, { key: 'deny', label: 'No' }], multi: false, allowText: false, ...(answered ? { answered: { by: MAC, label: 'Yes', at: 9 } } : {}) },
});
const queued = (queueId: string, deviceId: string, text: string): PeerChatQueued => ({ queueId, from: { deviceId, deviceName: deviceId === 'me' ? 'Win' : 'Phone-PC' }, text, images: 0, at: 5, state: 'waiting' });

function store(slice: Partial<PeerChatSlice> | null, s: SessionDto = session()): Store {
  const st = initialStore();
  st.bootstrapped = true;
  st.device = { id: 'me', name: 'Win' };
  st.sessions = { [s.id]: s };
  if (slice) st.peerChat = { s1: { ...emptySlice('v1'), phase: 'live', device: MAC, status: 'idle', ...slice } };
  return st;
}
const view = (st: Store) => presentPeerChat(st, 's1', ja);

describe('ほかの PC の会話の画面の描き分け（presenters/peerChat）', () => {
  it('作業中は Claude Code なら「送信」、Codex は「預ける」で、どちらも中断を出す', () => {
    const v = view(store({ status: 'busy', items: [user('u1', '調べて')] }))!;
    // Claude Code は作業中でも入力を受け付けるので、保留せずに送る（元の PC がターンを切らずに入力欄へ渡す）。
    expect(v).toMatchObject({ status: 'busy', statusLabel: '作業中', tone: 'busy', composer: { kind: 'send', sendLabel: '送る', hint: null, canInterrupt: true, offline: null } });
    // Codex と opencode は今までどおり保留する。
    const codex = view(store({ status: 'busy', items: [user('u1', '調べて')] }, session({ provider: 'codex' })))!;
    expect(codex.composer).toMatchObject({ kind: 'queue', sendLabel: '送信予約', canInterrupt: true });
    expect(codex.composer.hint).toContain('作業の終了後に送信します');
  });

  it('アイドルは「送る」で、中断は出さない', () => {
    const v = view(store({ status: 'idle' }))!;
    expect(v).toMatchObject({ tone: 'idle', composer: { kind: 'send', sendLabel: '送る', canInterrupt: false, hint: null, placeholder: 'Mac の会話に送る' } });
  });

  it('許可待ちは入力待ちで、送った文は保留する。中断は出さない（確認が出ている間の Escape は確認の断りになる）', () => {
    const v = view(store({ status: 'waiting', items: [ask()] }))!;
    expect(v).toMatchObject({ statusLabel: '入力待ち', tone: 'waiting', composer: { kind: 'queue', canInterrupt: false } });
    expect(v.composer.hint).toContain('許可か質問に答えるまで');
  });

  it('停止中は「{device} で再開して送る」で、再開して渡す', () => {
    const v = view(store({ status: 'stopped' }))!;
    expect(v).toMatchObject({ statusLabel: '停止中', tone: 'ended', composer: { kind: 'resume', sendLabel: 'Mac で再開して送る', canInterrupt: false } });
    expect(v.composer.hint).toContain('Mac は接続中です');
  });

  it('接続が切れていると、入力欄は閉じ、「この PC で再開」を出す。最後に知った状態の会話は残す', () => {
    const v = view(store({ link: 'offline', status: 'busy', items: [ai('a1', '見ます')] }))!;
    expect(v).toMatchObject({ statusLabel: '接続なし', composer: { kind: 'blocked', offline: 'Mac に接続できません', canTakeOver: true, canInterrupt: false } });
    expect(v.rows).toHaveLength(1);
  });

  describe('他の PC の名前（監視が一度も返事を得ていないとき）', () => {
    const peerRun = (over: Record<string, unknown> = {}) => ({ id: 'r1', sessionId: 's1', deviceId: 'd-mac', kind: 'resume', tmuxName: 't', pid: null, startedAt: 10, endedAt: null, endReason: null, heartbeatAt: 10, ...over }) as never;
    const device = (id: string, name: string) => ({ id, name, platform: 'darwin', lastSeenAt: null, self: false, shell: null });

    it('監視の答えに名前が無くても、会話のロックの PC の名前を出す（案内にも使う）', () => {
      const v = view(store({ link: 'offline', device: null, status: null }))!;
      expect(v.device).toBe('Mac');
      expect(v.composer.offline).toBe('Mac に接続できません');
    });

    it('ロックが無くても（ほかの PC にだけ本文がある会話）、run の PC を同期の名簿で引いて名前を出す', () => {
      const st = store({ link: 'offline', device: null, status: null }, session({ lock: null, remoteOnly: true }));
      st.devices = [device('d-mac', 'MacBook-Pro.local')];
      st.runs = { r1: peerRun({ endedAt: 20, endReason: 'exit' }) };
      const v = presentPeerChat(st, 's1', ja)!;
      expect(v.device).toBe('MacBook-Pro.local');
      expect(v.composer.offline).toBe('MacBook-Pro.local に接続できません');
    });

    it('名前が空の答えでも、id を名簿で引いて補う。この PC の run は数えない', () => {
      const st = store({ link: 'offline', device: { deviceId: 'd-mac', deviceName: '' }, status: null }, session({ lock: null, remoteOnly: true }));
      st.devices = [device('d-mac', 'Mac'), device('me', 'Win')];
      st.runs = { r1: peerRun({ deviceId: 'me', startedAt: 99 }) };
      expect(presentPeerChat(st, 's1', ja)!.device).toBe('Mac');
    });

    const lockOf = (over: Record<string, unknown> = {}) => ({ deviceId: 'd-mac', deviceName: 'Mac', runId: 'r9', heartbeatAt: NOW, stale: false, ...over }) as never;

    it('複数の PC に run があって、ロックも無いときは、取り違えるので名前を出さない', () => {
      const st = store({ link: 'offline', device: null, status: null }, session({ lock: null, remoteOnly: true }));
      st.devices = [device('d-mac', 'Mac'), device('d-lin', 'Linux')];
      st.runs = { r1: peerRun({ endedAt: 20 }), r2: peerRun({ id: 'r2', deviceId: 'd-lin', startedAt: 30, endedAt: 40 }) };
      expect(presentPeerChat(st, 's1', ja)!.device).toBe('');
    });

    it('古い未終了の run が別の PC にあっても、複数の PC の run なら使わない', () => {
      const st = store({ link: 'offline', device: null, status: null }, session({ lock: null, remoteOnly: true }));
      st.devices = [device('d-mac', 'Mac'), device('d-lin', 'Linux')];
      st.runs = { r1: peerRun({ endedAt: null, startedAt: 1 }), r2: peerRun({ id: 'r2', deviceId: 'd-lin', startedAt: 30, endedAt: 40 }) };
      expect(presentPeerChat(st, 's1', ja)!.device).toBe('');
    });

    it('応答のあるロックは、run が別の PC にあっても優先する（サーバが応答のある run を先に採る）', () => {
      const st = store({ link: 'offline', device: null, status: null }, session({ lock: lockOf(), remoteOnly: true }));
      st.devices = [device('d-mac', 'Mac'), device('d-lin', 'Linux')];
      st.runs = { r2: peerRun({ id: 'r2', deviceId: 'd-lin', startedAt: 30, endedAt: 40 }) };
      expect(presentPeerChat(st, 's1', ja)!.device).toBe('Mac');
    });

    it('応答が途絶えたロックは、run が 1 台の別の PC にあればその PC を採る（サーバは古い PC の run を数えず最後の run を採る）', () => {
      const st = store({ link: 'offline', device: null, status: null }, session({ lock: lockOf({ stale: true }), remoteOnly: true }));
      st.devices = [device('d-mac', 'Mac'), device('d-lin', 'Linux')];
      st.runs = { r2: peerRun({ id: 'r2', deviceId: 'd-lin', startedAt: 30, endedAt: 40 }) };
      expect(presentPeerChat(st, 's1', ja)!.device).toBe('Linux');
    });

    it('応答が途絶えたロックだけで run が分からなければロックの名前、複数の PC の run と食い違えば出さない', () => {
      const alone = store({ link: 'offline', device: null, status: null }, session({ lock: lockOf({ stale: true }), remoteOnly: true }));
      expect(presentPeerChat(alone, 's1', ja)!.device).toBe('Mac');
      const mixed = store({ link: 'offline', device: null, status: null }, session({ lock: lockOf({ stale: true }), remoteOnly: true }));
      mixed.devices = [device('d-mac', 'Mac'), device('d-lin', 'Linux')];
      mixed.runs = { r1: peerRun(), r2: peerRun({ id: 'r2', deviceId: 'd-lin', startedAt: 30 }) };
      expect(presentPeerChat(mixed, 's1', ja)!.device).toBe('');
    });

    it('どの出どころにも無ければ空のまま（落ちない）', () => {
      const st = store({ link: 'offline', device: null, status: null }, session({ lock: null, remoteOnly: true }));
      expect(presentPeerChat(st, 's1', ja)!.device).toBe('');
    });
  });

  it('元の PC の中の失敗（host-error）は、接続なしとは言わず、再試行を伝える。引き継ぎは出さない', () => {
    const v = view(store({ link: 'host-error', status: 'busy' }))!;
    expect(v).toMatchObject({ statusLabel: '再試行中', composer: { kind: 'blocked', offline: null, canTakeOver: false, canInterrupt: false, hint: '今は送れません。再試行しています' } });
  });

  it('読み込み中は loading で、状態はまだ無い', () => {
    const v = view(store({ phase: 'loading', status: null }))!;
    expect(v.loading).toBe(true);
    expect(v.status).toBeNull();
  });

  it('項目は種類ごとの行になり、ほかの PC から送った文には送り主が付く', () => {
    const v = view(store({ items: [user('u1', '調べて'), user('u2', '続けて', MAC), ai('a1', '見ます'), tool('t1')] }))!;
    expect(v.rows.map((r) => r.kind)).toEqual(['user', 'user', 'assistant', 'tool']);
    expect(v.rows[0]).toMatchObject({ from: null });
    expect(v.rows[1]).toMatchObject({ from: 'Mac から' });
    expect(v.rows[3]).toMatchObject({ name: 'Grep', ok: true });
  });

  it('続けて呼んだツールは「ツール呼び出し N 回」の 1 行に折りたたみ、名前は 1 回だけ、MCP の頭は外す', () => {
    const call = (uuid: string, name: string, summary: string, ok = true): PeerChatItem => ({ uuid, at: 3, kind: 'tool', text: summary, tool: { name, summary, ok } });
    const v = view(store({ items: [ai('a1', '見ます'), call('t1', 'Bash', 'Bash ssh vm systemctl'), call('t2', 'mcp__hangar__set_session_summary', 'mcp__hangar__set_session_summary'), call('t3', 'mcp__hangar__notify_user', 'mcp__hangar__notify_user', false), ai('a2', '済みました'), call('t4', 'Read', 'Read /w/app/a.ts')] }))!;
    expect(v.rows.map((r) => r.kind)).toEqual(['assistant', 'tools', 'assistant', 'tool']);
    expect(v.rows[1]).toEqual({ kind: 'tools', key: 't1', label: 'ツール呼び出し 3 回', failed: '失敗 1', items: [
      { key: 't1', name: 'Bash', summary: 'ssh vm systemctl', ok: true },
      { key: 't2', name: 'set_session_summary', summary: '', ok: true },
      { key: 't3', name: 'notify_user', summary: '', ok: false },
    ] });
    expect(v.rows[3]).toMatchObject({ kind: 'tool', name: 'Read', summary: '/w/app/a.ts' });
  });

  it('許可の確認は askId で行になり、答えが付けば答えの行（「Mac で許可」）になる', () => {
    const open = view(store({ status: 'waiting', items: [ask()] }))!.rows[0]!;
    expect(open).toMatchObject({ kind: 'ask', askId: 'ask-1', askKind: 'permission', title: '実行の許可', input: 'git push origin fix', answered: null });
    const closed = view(store({ status: 'busy', items: [ask(true)] }))!.rows[0]!;
    expect(closed).toMatchObject({ kind: 'ask', answered: 'Mac で許可' });
  });

  it('保留は会話の末尾に並び、自分の保留だけ取り消せる印が付く', () => {
    const v = view(store({ status: 'busy', items: [ai('a1', '見ます')], queued: [queued('q1', 'me', 'あとで'), queued('q2', 'phone', '別の PC の文')] }))!;
    expect(v.rows.map((r) => r.kind)).toEqual(['assistant', 'queued', 'queued']);
    expect(v.rows[1]).toMatchObject({ queueId: 'q1', mine: true, from: null, tag: '作業終了後に送信' });
    expect(v.rows[2]).toMatchObject({ queueId: 'q2', mine: false, from: 'Phone-PC から受信して保留中の文' });
    // 保留があるときは、保留の案内は出さない。
    expect(v.composer.hint).toBeNull();
  });

  it('渡している最中の保留は、その旨を出す', () => {
    const v = view(store({ status: 'busy', queued: [{ ...queued('q1', 'me', 'あとで'), state: 'delivering' }] }))!;
    expect(v.rows[0]).toMatchObject({ delivering: true, tag: '送信しています' });
  });

  it('中断して渡すを押した保留は、その旨を出し、もう押せない', () => {
    const v = view(store({ status: 'busy', queued: [queued('q1', 'me', 'あとで'), queued('q2', 'me', 'つぎ')], rushing: ['q1'] }))!;
    expect(v.rows[0]).toMatchObject({ rushing: true, tag: '中断して送信しています' });
    expect(v.rows[1]).toMatchObject({ rushing: false, tag: '作業終了後に送信' });
  });

  it('入力欄へ戻す文と、断りの理由の一言を運ぶ', () => {
    const v = view(store({ restore: { n: 2, text: '戻す文', images: [] }, notice: { n: 1, reason: 'resume-failed' } }))!;
    expect(v.restore).toEqual({ n: 2, text: '戻す文', images: [] });
    expect(v.notice).toEqual({ n: 1, text: 'Mac で再開できませんでした' });
    expect(view(store({ notice: { n: 1, reason: 'gone' } }))!.notice?.text).toBe('送信できなかったため入力欄に戻しました');
  });

  it('断りの理由は、全部に文がある（知らない理由は「送れませんでした」）', () => {
    for (const reason of ['offline', 'refused-by-setting', 'not-claude', 'session-unknown', 'expired', 'already-answered', 'ask-mismatch', 'resume-failed', 'queue-expired', 'too-large', 'rate', 'host-error', 'too-many'] as const) {
      expect(view(store({ notice: { n: 1, reason } }))!.notice?.text, reason).not.toBe('送れませんでした');
    }
    expect(view(store({ notice: { n: 1, reason: 'unreachable' } }))!.notice?.text).toBe('送れませんでした');
  });
});

describe('チャットを出さない会話は、今までの読み取り専用のトランスクリプトのまま', () => {
  it('見続けられなかった（理由つき）ときは null にして、トランスクリプトへ戻す', () => {
    expect(view(store({ phase: 'fallback', fallback: 'device-outdated' }))).toBeNull();
    expect(view(store({ phase: 'fallback', fallback: 'too-many' }))).toBeNull();
  });

  it('ほかの PC の Codex と opencode の会話も、監視を張ってチャットにする', () => {
    for (const provider of ['codex', 'opencode'] as const) {
      expect(isPeerChatCandidate(session({ provider }))).toBe(true);
      const p = presentSession(initialState(), store(null, session({ provider })), NOW, 's1');
      expect(p.peerChat).toMatchObject({ watch: true, view: { loading: true, device: 'Mac' } });
    }
  });

  it('この PC の Codex と opencode の会話は、監視を張らない', () => {
    for (const provider of ['codex', 'opencode'] as const) {
      expect(presentSession(initialState(), store(null, session({ provider, lock: null, remoteOnly: false })), NOW, 's1').peerChat).toEqual({ watch: false, view: null });
    }
  });

  it('この PC の会話（ロックもリモートだけの印も無い）は、監視を張らない', () => {
    const p = presentSession(initialState(), store(null, session({ lock: null, remoteOnly: false })), NOW, 's1');
    expect(p.peerChat?.watch).toBe(false);
  });

  it('ほかの PC の Claude Code の会話は、監視を張る。ロックの無い本文だけ（remoteOnly）の会話も同じ', () => {
    expect(presentSession(initialState(), store(null), NOW, 's1').peerChat).toMatchObject({ watch: true, view: { loading: true, device: 'Mac' } });
    expect(presentSession(initialState(), store(null, session({ lock: null, remoteOnly: true })), NOW, 's1').peerChat?.watch).toBe(true);
  });

  it('監視の状態が live なら、セッションの props に画面の値を載せる', () => {
    const p = presentSession(initialState(), store({ status: 'busy' }), NOW, 's1');
    expect(p.peerChat?.view).toMatchObject({ device: 'Mac', composer: { kind: 'send' } });
  });

  it('ほかの PC にローカルより新しい続きがある（A → B → A、止まっていてローカルに古いコピー）会話も、チャットの対象。この PC で再開も出せる', () => {
    const newer = session({ lock: null, remoteOnly: false, newerElsewhere: true });
    expect(isPeerChatCandidate(newer)).toBe(true);
    expect(isPeerChatCandidate(session({ lock: null, remoteOnly: false, newerElsewhere: false }))).toBe(false);
    const v = view(store({ status: 'idle', link: 'offline' }, newer))!;
    expect(v.composer.canTakeOver).toBe(true);
  });

  it('間に合わなかった取り消し（cancel-late）の一言は、渡せなかったとは別の文', () => {
    const v = view(store({ status: 'busy', notice: { n: 1, reason: 'cancel-late' } }))!;
    expect(v.notice).toEqual({ n: 1, text: 'すでに送信したため取り消せません' });
  });

  it('中断して渡すが質問の確認で止められなかった（rush-ask-open）ときは、答えれば渡ると出す', () => {
    const v = view(store({ status: 'waiting', notice: { n: 1, reason: 'rush-ask-open' } }))!;
    expect(v.notice).toEqual({ n: 1, text: 'Mac で質問が開いているため、中断できませんでした。質問に答えると、保留した文が送信されます' });
  });

  it('時計のずれ（link が clock）は、入力欄を閉じ、時計を合わせるよう一言を出す。つながっていない表示にはしない', () => {
    const v = view(store({ status: 'busy', link: 'clock' }))!;
    expect(v).toMatchObject({ statusLabel: '時刻が一致しません', tone: 'ended', composer: { kind: 'blocked', offline: null, canInterrupt: false, canTakeOver: false } });
    expect(v.composer.hint).toBe('Mac と時刻が一致しないため送信できません。時刻を修正してください');
  });

  it('元の PC のローカルで答えた確認（label が空）は、選択肢を出さず「{device} で答えました」の行になる', () => {
    const it0 = { ...ask(true), ask: { ...ask(true).ask!, answered: { by: MAC, label: '', at: 9 } } };
    expect(view(store({ status: 'busy', items: [it0] }))!.rows[0]).toMatchObject({ kind: 'ask', answered: 'Mac で答えました' });
  });

  it('答えの付かない確認でも、会話が入力待ちでなくなったか、後ろに項目が続いたら、閉じた確認にする（開いたままにしない）', () => {
    const closed = (r: unknown) => (r as { answered: string | null }).answered;
    expect(closed(view(store({ status: 'busy', items: [ask()] }))!.rows[0])).toBe('確認は終わりました');
    expect(closed(view(store({ status: 'idle', items: [ask()] }))!.rows[0])).toBe('確認は終わりました');
    expect(closed(view(store({ status: 'waiting', items: [ask(), ai('a2', '続き')] }))!.rows[0])).toBe('確認は終わりました');
    // 入力待ちの最後の確認と、状態がまだ分からない間（読み込み中）は開いている。
    expect(closed(view(store({ status: 'waiting', items: [ai('a0', '前'), ask()] }))!.rows[1])).toBeNull();
    expect(closed(view(store({ status: null, items: [ask()] }))!.rows[0])).toBeNull();
  });

  it('答えの行は、許可の選択肢の画面の文（Yes、Yes, and ask-again の形、No）を固定の語にする。合わなければ引用する', () => {
    expect(permissionWord(ja, 'Yes')).toBe('許可');
    expect(permissionWord(ja, "Yes, and don't ask again for mkdir -p zz commands in C:\\work\\w1")).toBe('今後も許可');
    expect(permissionWord(ja, 'No')).toBe('拒否');
    expect(permissionWord(ja, 'Yes, and switch to auto mode')).toBeNull();
    const ans = (label: string, kind: 'permission' | 'question' = 'permission') => view(store({ status: 'busy', items: [{ ...ask(true), kind, ask: { ...ask(true).ask!, kind, answered: { by: MAC, label, at: 9 } } }] }))!.rows[0] as { answered: string };
    expect(ans("Yes, and don't ask again for x").answered).toBe('Mac で今後も許可');
    expect(ans('No').answered).toBe('Mac で拒否');
    expect(ans('Yes, and switch to auto mode').answered).toBe('Mac で「Yes, and switch to auto mode」');
    // 質問は、許可の形に見えても引用する。
    expect(ans('Yes', 'question').answered).toBe('Mac で「Yes」');
  });

  it('ディレクトリの信頼の確認は題名を「ディレクトリの信頼」にし、パスと画面のままの選択肢を出す。答えた行は質問の形で引用する', () => {
    const trust = (answered = false): PeerChatItem => ({ uuid: 'k2', at: 4, kind: 'permission', text: '/w/app', ask: { askId: 'ask-t', kind: 'permission', tool: 'FolderTrust', input: '/w/app', options: [{ key: '1', label: 'Yes, I trust this folder' }, { key: '2', label: 'No, exit' }], multi: false, allowText: false, ...(answered ? { answered: { by: MAC, label: 'Yes, I trust this folder', at: 9 } } : {}) } });
    expect(view(store({ status: 'waiting', items: [trust()] }))!.rows[0]).toMatchObject({ kind: 'ask', title: 'ディレクトリの信頼', input: '/w/app', options: [{ key: '1', label: 'Yes, I trust this folder' }, { key: '2', label: 'No, exit' }], answered: null });
    expect((view(store({ status: 'busy', items: [trust(true)] }))!.rows[0] as { answered: string }).answered).toBe('Mac で「Yes, I trust this folder」');
  });

  it('この PC から答えた確認は、接続先の返事を待たずに答えた形（この PC の名前と選んだ答え）で見せ、状態も答えたあとにする', () => {
    const st = store({ status: 'waiting', items: [ask()], answering: ['ask-1'], picked: { 'ask-1': 'Yes' } });
    st.peerAnswered = { s1: { askId: 'ask-1', sig: '', raw: st.sessions.s1!.lock!, live: 'busy', at: 1 } };
    const v = view(st)!;
    expect(v.rows[0]).toMatchObject({ pending: true, answered: 'Win で許可' });
    expect(v).toMatchObject({ status: 'busy', statusLabel: '作業中' });
    // 拒否は入力待ちのまま見せる。
    st.peerAnswered = { s1: { ...st.peerAnswered.s1!, live: 'waiting' } };
    st.peerChat.s1 = { ...st.peerChat.s1!, picked: { 'ask-1': 'No' } };
    expect(view(st)!.rows[0]).toMatchObject({ answered: 'Win で拒否' });
    expect(view(st)!.status).toBe('waiting');
  });

  it('答えが到着せずに外したら、確認はまた押せる形に戻る', () => {
    const v = view(store({ status: 'waiting', items: [ask()], answering: [], picked: {}, notice: { n: 1, reason: 'answer-timeout' } }))!;
    expect(v.rows[0]).toMatchObject({ pending: false, answered: null });
    expect(v.notice?.text).toBe('Mac が答えを受信しませんでした');
  });

  it('答えを待っている確認は pending、受け付けない設定の PC では確認も入力欄も閉じる（理由を先に出す）', () => {
    const v = view(store({ status: 'waiting', items: [ask()], answering: ['ask-1'] }))!;
    expect(v.rows[0]).toMatchObject({ pending: true, locked: false });
    const l = view(store({ status: 'waiting', items: [ask()], locked: true }))!;
    expect(l.rows[0]).toMatchObject({ locked: true });
    expect(l.composer).toMatchObject({ kind: 'blocked', canInterrupt: false, offline: null, hint: 'Mac は、この操作を受け付けない設定です' });
  });

  it('画面の枠の文字（screen）の付いた確認は、それを中身の箱に出し、選択肢で答えさせる', () => {
    const screen = ' Tool use · from the general-purpose agent\n WebFetch(https://example.com)\n Do you want to proceed?';
    const withScreen = { ...ask(), ask: { ...ask().ask!, input: undefined, screen } };
    expect(view(store({ status: 'waiting', items: [withScreen] }))!.rows[0]).toMatchObject({ input: screen, hostOnly: null });
  });

  it('元の PC が答えられないと印を付けた確認（answerable が false）は、元の PC で答える案内を出す。印の無い確認は出さない', () => {
    const unanswerable = { ...ask(), ask: { ...ask().ask!, answerable: false as const } };
    expect(view(store({ status: 'waiting', items: [unanswerable] }))!.rows[0]).toMatchObject({ hostOnly: 'この質問は中身をここから確認できないため、答えられません。Mac の画面で答えると進みます' });
    expect(view(store({ status: 'waiting', items: [ask()] }))!.rows[0]).toMatchObject({ hostOnly: null });
    // 閉じた確認（入力待ちでなくなった、後ろに項目が続いた）にも案内は出さない。
    expect(view(store({ status: 'idle', items: [unanswerable] }))!.rows[0]).toMatchObject({ hostOnly: null, answered: '確認は終わりました' });
    expect(view(store({ status: 'waiting', items: [unanswerable, ai('a2', '続き')] }))!.rows[0]).toMatchObject({ hostOnly: null, answered: '確認は終わりました' });
    // 答えが付いた確認は、答えの行を優先する（案内は出さない）。
    const answered = { ...unanswerable, ask: { ...unanswerable.ask, answered: { by: MAC, label: '', at: 9 } } };
    expect(view(store({ status: 'waiting', items: [answered] }))!.rows[0]).toMatchObject({ hostOnly: null, answered: 'Mac で答えました' });
  });

  it('確認の見出し・伏せる印・数の欄の範囲を、行にそのまま載せる。無ければ載せない', () => {
    const q = (extra: object): PeerChatItem => ({ ...ask(), kind: 'question', ask: { ...ask().ask!, kind: 'question', allowText: true, ...extra } });
    const row = (it: PeerChatItem) => view(store({ status: 'waiting', items: [it] }))!.rows[0] as Record<string, unknown>;
    expect(row(q({ header: 'API キー', secret: true, textKind: 'integer', min: 1, max: 9 }))).toMatchObject({ header: 'API キー', secret: true, textKind: 'integer', min: 1, max: 9 });
    const plain = row(q({}));
    expect(plain.header).toBeNull();
    expect(plain.secret).toBe(false);
    expect(plain.textKind).toBeNull();
  });

  it('伏せる欄の答えの行は、値を出さず「<PC> で入力完了」だけにする（この PC で答えた直後も）', () => {
    const secret = (label: string): PeerChatItem => ({ ...ask(), kind: 'question', ask: { ...ask().ask!, kind: 'question', allowText: true, secret: true, answered: { by: MAC, label, at: 9 } } });
    expect(view(store({ status: 'busy', items: [secret('sk-1234')] }))!.rows[0]).toMatchObject({ answered: 'Mac で入力完了' });
    expect(view(store({ status: 'busy', items: [secret('')] }))!.rows[0]).toMatchObject({ answered: 'Mac で入力完了' });
    const mine: PeerChatItem = { ...secret('x'), ask: { ...secret('x').ask!, answered: undefined } };
    expect(view(store({ status: 'waiting', items: [mine], answering: ['ask-1'], picked: { 'ask-1': 'sk-1234' } }))!.rows[0]).toMatchObject({ answered: 'Win で入力完了' });
  });

  it('Codex・opencode の許可の答え（label がそのまま日本語）は「<PC> で <label>」にする', () => {
    const a: PeerChatItem = { ...ask(), ask: { ...ask().ask!, options: [{ key: 'once', label: '1 回だけ許可' }], answered: { by: MAC, label: '1 回だけ許可', at: 9 } } };
    expect(view(store({ status: 'busy', items: [a] }))!.rows[0]).toMatchObject({ answered: 'Mac で 1 回だけ許可' });
  });
});

describe('ログインのコードの確認（loginUrl）', () => {
  const URL_ = 'https://claude.ai/oauth/authorize?z-EXAMPLEexampleEXAMPLE0123456789';
  const login = (answered = false): PeerChatItem => ({
    uuid: 'k2', at: 4, kind: 'question', text: 'Log in to Claude Code',
    ask: { askId: 'ask-login', kind: 'question', tool: 'AskUserQuestion', options: [], multi: false, allowText: true, loginUrl: URL_, ...(answered ? { answered: { by: MAC, label: 'SECRET-CODE#x', at: 9 } } : {}) },
  });
  const row = (st: Store) => view(st)!.rows.find((r) => r.kind === 'ask') as Record<string, unknown>;
  it('題は「ログイン」で、loginUrl を通す', () => {
    expect(row(store({ status: 'waiting', items: [login()] }))).toMatchObject({ title: 'ログイン', loginUrl: URL_, allowText: true, options: [], answered: null, rejected: 0 });
  });
  it('済みの記録は「ログインしました」で、コードを出さない（答えた文にも、この PC で送った文にも）', () => {
    expect(row(store({ status: 'busy', items: [login(true)] })).answered).toBe('ログインしました');
    expect(row(store({ status: 'waiting', items: [login()], answering: ['ask-login'], picked: { 'ask-login': 'SECRET-CODE#x' } })).answered).toBe('ログインしました');
  });
  it('コードが断られた知らせ（code-rejected）の回数を rejected に通す。ほかの断りは数えない', () => {
    expect(row(store({ status: 'waiting', items: [login()], notice: { n: 3, reason: 'code-rejected' } })).rejected).toBe(3);
    expect(row(store({ status: 'waiting', items: [login()], notice: { n: 4, reason: 'ask-mismatch' } })).rejected).toBe(0);
    expect(view(store({ status: 'waiting', items: [login()], notice: { n: 3, reason: 'code-rejected' } }))!.notice).toMatchObject({ text: '無効なコードです' });
  });
  it('loginUrl の無い確認は loginUrl を null にする', () => {
    expect(row(store({ status: 'waiting', items: [ask()] })).loginUrl).toBeNull();
  });
});

