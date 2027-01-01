import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { translator, type SessionDto } from '@agent-hangar/shared';
import { ActionRoot } from '../action/chain.tsx';
import { presentNowCard } from '../presenters/live.ts';
import { presentTool } from '../presenters/tools.ts';
import { presentDetails, presentLeadCard, presentSessionBadges, sessionActions, type SessionProps } from '../presenters/session.ts';
import type { TerminalHost } from '../runtime/terminals.ts';
import { toolItem } from '../test/items.ts';
import { fakeMotionTokens } from '../test/motion.ts';
import { pick } from '../test/pick.ts';
import { LanguageRoot } from './primitives/language.tsx';
import { SessionScreen } from './SessionScreen.tsx';
import { TabStrip } from './TabStrip.tsx';
import { TerminalHostContext } from './TerminalPane.tsx';
import { sessionDto } from '../test/sessionDto.ts';

const ja = translator('ja');
const NOW = Date.UTC(2026, 9, 9, 3, 0, 0);
const dto = (over: Partial<SessionDto> = {}): SessionDto => (sessionDto({ providerSessionId: 'u', projectId: 'p1', name: 'name', cwd: '/w/alpha', startedAt: NOW - 7_200_000, lastActivityAt: NOW - 60_000, hasTranscript: true, stats: { turns: 2, model: 'claude-sonnet-4-5', effort: 'high', filesChanged: 3, prUrl: 'https://github.com/o/r/pull/88', inputTokens: 1_000_000, outputTokens: 200_000, contextPercent: null, costUsd: null }, summary: { title: 'T', oneLiner: 'ONE', body: 'BODY', state: 'in_progress', nextSteps: ['next1'], source: 'baseline', sourceId: null, sourceModel: null, basedOnTurns: 2, updatedAt: 1 }, ...over }));
const leadOf = (over: Partial<SessionDto> = {}, extra: { summaryPending?: boolean; summaryError?: string | null; gone?: boolean } = {}) =>
  presentLeadCard({ session: dto(over), now: NOW, gone: extra.gone ?? false, summaryPending: extra.summaryPending ?? false, summaryError: extra.summaryError ?? null, artifacts: [], files: null, windowFiles: [] }, ja);
const stripOf = (over: Partial<Parameters<typeof presentNowCard>[0]> = {}) => presentNowCard({
  digest: null, events: [], turnFrom: 0, live: 'busy', activity: null, now: NOW, viewingAgent: false, clock: () => '10:00', idleFor: '1 分', waited: '1 分',
  artifacts: [], ...over,
}, ja);

const base: SessionProps = { id: 's1', name: 'name', parent: { label: 'alpha', route: { name: 'project', id: 'p1' } }, live: null, aside: false, oneLiner: 'ONE', hasTranscript: true,
  items: [
    { kind: 'user', seq: 0, text: 'hi', when: '10:00' },
    toolItem(1, 'Agent', { description: 'x' }, { text: 'done', isError: false }, { when: '10:01', subagent: { agentId: 'abc', label: 'Agent x' } }),
    toolItem(2, 'Edit', { file_path: '/a', old_string: 'a', new_string: 'b' }, { text: 'File not found', isError: true }, { when: '10:02' }),
    { kind: 'assistant', seq: 3, text: 'bye', when: '10:03' },
  ], total: 10, loaded: 4, loading: false, hasMore: true, showThinking: false, showRaw: false, follow: true, agentId: null, subagents: ['abc'], notFound: false, loadingSession: false, run: null, tabs: [], selectedTab: null, transcriptOpen: true, trustHint: false, canResume: true,   summaryPending: false, summaryError: null, fromScratch: false, canPromote: false, split: null, canSplit: false, lock: null, remoteOnly: false, canResumeHere: false, outsideOpen: null,
  turnRows: [{ seq: 0, when: '10:00', text: 'hi', head: 'hi', tools: 2, open: false, band: [] }], turnsComplete: false, turnsPending: false, turnCount: { n: 104, plus: false }, loadingOlder: false, openTurnItems: [], turnJump: null, strip: null, lead: leadOf(), badges: [], details: [], gone: null, jump: null, hasNewer: false, promptJump: true,
  actions: { primary: { id: 'resume', label: '再開', disabled: null, note: null }, menu: [] }, transcriptBand: null, account: null };

/**
 * 見出しの操作は presenter が事実から決める。
 * 画面の試験でも同じ関数で作り、事実と操作が食い違わないようにする。
 */
const SS = (props: SessionProps) => <SessionScreen {...props} actions={sessionActions(props, ja)} />;

describe('引き継がれた側の 1 行', () => {
  it('takenOver の 1 行を見出しの下に出し、無ければ出さない', () => {
    const { container, rerender } = render(<ActionRoot onAction={() => {}}><SS {...base} takenOver="pc-a に引き継ぎ（2026-10-16 10:00）" /></ActionRoot>);
    expect(screen.getByText(/に引き継ぎ/)).toBeTruthy();
    expect(container.querySelector('.page-head .session-reason')).not.toBeNull();
    rerender(<ActionRoot onAction={() => {}}><SS {...base} takenOver={null} /></ActionRoot>);
    expect(screen.queryByText(/に引き継ぎ/)).toBeNull();
  });
});
describe('起動元と起動したセッションの印', () => {
  it('子の画面は見出しの上の行に起動元の名前のリンクを出し、押すと起動元へ移る。起動元が無ければ出さない', () => {
    const onAction = vi.fn();
    const { container, rerender } = render(<ActionRoot onAction={onAction}><SS {...base} spawnedFrom={{ id: 'p9', name: '親の会話' }} /></ActionRoot>);
    const link = screen.getByRole('link', { name: '親の会話' });
    expect(link.closest('.page-head > .page-parent')).not.toBeNull();
    fireEvent.click(link);
    expect(onAction).toHaveBeenCalledWith({ type: 'nav.go', to: { name: 'session', id: 'p9' } });
    rerender(<ActionRoot onAction={onAction}><SS {...base} spawnedFrom={null} /></ActionRoot>);
    expect(container.querySelector('.spawned-from')).toBeNull();
  });
  it('別の PC から頼まれた子は、起動元のリンクに頼んだ PC の名前のラベルを添える。結び付きが終わっていれば ended（案 3A）', () => {
    const { container, rerender } = render(<ActionRoot onAction={() => {}}><SS {...base} spawnedFrom={{ id: 'p9', name: '親の会話', peer: { name: 'Studio', ended: false } }} /></ActionRoot>);
    expect(container.querySelector('.spawned-from .pc-pill')?.textContent).toBe('Studio');
    expect(container.querySelector('.spawned-from')).not.toHaveAttribute('data-ended');
    rerender(<ActionRoot onAction={() => {}}><SS {...base} spawnedFrom={{ id: 'p9', name: '親の会話', peer: { name: 'Studio', ended: true } }} /></ActionRoot>);
    expect(container.querySelector('.spawned-from')).toHaveAttribute('data-ended', 'true');
    rerender(<ActionRoot onAction={() => {}}><SS {...base} spawnedFrom={{ id: 'p9', name: '親の会話' }} /></ActionRoot>);
    expect(container.querySelector('.spawned-from .pc-pill')).toBeNull();
  });
  it('起動元の画面は見出しの下に起動したセッションのリンクを並べ、押すとそこへ移る。子が無ければ列ごと出さない', () => {
    const onAction = vi.fn();
    const kids = [{ id: 'k1', name: '子A', live: 'busy' as const, aside: false, reason: null }, { id: 'k2', name: '子B', live: null, aside: false, reason: null }];
    const { container, rerender } = render(<ActionRoot onAction={onAction}><SS {...base} spawned={kids} /></ActionRoot>);
    const row = container.querySelector('.page-head > .spawned-row') as HTMLElement;
    expect(within(row).getAllByRole('link').map((a) => a.textContent)).toEqual(['子A', '子B']);
    fireEvent.click(within(row).getByRole('link', { name: /子B/ }));
    expect(onAction).toHaveBeenCalledWith({ type: 'nav.go', to: { name: 'session', id: 'k2' } });
    rerender(<ActionRoot onAction={onAction}><SS {...base} spawned={[]} /></ActionRoot>);
    expect(container.querySelector('.spawned-row')).toBeNull();
  });
});
/** 「…」のメニューを開いて、その中の項目を返す。 */
const menu = () => { fireEvent.click(screen.getByRole('button', { name: '他の操作' })); return within(screen.getByRole('menu', { name: '他の操作' })); };
const menuOf = (name: string) => { fireEvent.click(screen.getByRole('button', { name })); return within(screen.getByRole('menu', { name })); };
const tocCols = (c: HTMLElement) => (c.querySelector('.c-body') as HTMLElement).style.gridTemplateColumns;

describe('SessionScreen（終わった画面）', () => {
  it('見出し、切替、続きの読み込み', () => {
    const onAction = vi.fn();
    render(<ActionRoot onAction={onAction}><SS {...base} /></ActionRoot>);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('name');
    expect(screen.getByText('ONE')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('思考を表示'));
    expect(onAction).toHaveBeenCalledWith({ type: 'transcript.showThinking', sessionId: 's1', show: true });
    fireEvent.click(screen.getByText('古い行を読み込む（残り 6 件）'));
    expect(onAction).toHaveBeenCalledWith({ type: 'transcript.loadMore', sessionId: 's1' });
    fireEvent.click(screen.getByRole('radio', { name: 'abc' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'transcript.selectAgent', sessionId: 's1', agentId: 'abc' });
  });
  it('思考と詳細表示は、押した状態を aria-pressed で見せる', () => {
    render(<ActionRoot onAction={() => {}}><SS {...base} showThinking showRaw={false} /></ActionRoot>);
    expect(screen.getByRole('button', { name: '思考を表示' })).toHaveAttribute('aria-pressed', 'true');
    // 「生の記録」は用語集で使わない語になった。切り替えの語は「詳細表示」（利用者の決定）。
    const raw = screen.getByRole('button', { name: '詳細を表示' });
    expect(raw).toHaveAttribute('aria-pressed', 'false');
    expect(raw).toHaveTextContent('詳細表示');
    expect(screen.queryByText('生の記録')).toBeNull();
  });
  it('詳細表示の間は、ツールの呼び出しをまとめず、今までどおり 1 行ずつにする', () => {
    const { container, rerender } = render(<ActionRoot onAction={() => {}}><SS {...base} /></ActionRoot>);
    expect(container.querySelectorAll('.tr .tool-group')).toHaveLength(2);
    rerender(<ActionRoot onAction={() => {}}><SS {...base} showRaw /></ActionRoot>);
    expect(container.querySelector('.tr .tool-group')).toBeNull();
    expect(container.querySelectorAll('.tr .tool')).toHaveLength(2);
  });
  it('詳細表示を押すと、本文の記録の表示を切り替える', () => {
    const onAction = vi.fn();
    render(<ActionRoot onAction={onAction}><SS {...base} /></ActionRoot>);
    fireEvent.click(screen.getByRole('button', { name: '詳細を表示' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'transcript.showRaw', sessionId: 's1', show: true });
  });
  it('英語では、切り替えの語は Raw になる', () => {
    render(<ActionRoot onAction={() => {}}><LanguageRoot language="en"><SS {...base} /></LanguageRoot></ActionRoot>);
    const raw = screen.getByRole('button', { name: 'Show raw entries' });
    expect(raw).toHaveTextContent('Raw');
  });
  it('サブエージェントが 4 つ以上なら一覧にする', () => {
    const onAction = vi.fn();
    render(<ActionRoot onAction={onAction}><SS {...base} subagents={['a1', 'a2', 'a3', 'a4']} /></ActionRoot>);
    expect(screen.queryByRole('radiogroup', { name: 'サブエージェント' })).toBeNull();
    pick('サブエージェント', 'サブエージェント a3');
    expect(onAction).toHaveBeenCalledWith({ type: 'transcript.selectAgent', sessionId: 's1', agentId: 'a3' });
  });
  it('サブエージェントの切り替えの先頭は「メイン会話」で、「主線」の語は出さない', () => {
    render(<ActionRoot onAction={() => {}}><SS {...base} /></ActionRoot>);
    expect(screen.getByRole('radio', { name: 'メイン会話' })).toBeInTheDocument();
    expect(screen.queryByText('主線')).toBeNull();
  });
  it('ツール呼び出しはまとめの 1 行に折りたたまれ、エラーは印が付き、サブエージェントへ飛べる', () => {
    const onAction = vi.fn();
    render(<ActionRoot onAction={onAction}><SS {...base} /></ActionRoot>);
    const edit = document.querySelector('.tool-group[data-failed="true"]')!;
    expect(edit).toHaveAttribute('data-failed', 'true');
    expect(edit.querySelector('.tg-failed')).toHaveTextContent('失敗 1');
    // 開くと、今までのツールの行（失敗のラベルは赤）が出る。
    fireEvent.click(edit.querySelector('.tg-row')!);
    expect(edit.querySelector('.tool .badge')).toHaveAttribute('data-k', 'fail');
    fireEvent.click(screen.getByText('サブエージェント abc を表示'));
    expect(onAction).toHaveBeenCalledWith({ type: 'transcript.selectAgent', sessionId: 's1', agentId: 'abc' });
  });
  it('見つからないとき', () => {
    render(<ActionRoot onAction={() => {}}><SS {...base} notFound /></ActionRoot>);
    expect(screen.getByText('セッションが見つかりません')).toBeInTheDocument();
  });
  it('セッションの情報がまだ到着していないときは読み込み中', () => {
    render(<ActionRoot onAction={() => {}}><SS {...base} loadingSession /></ActionRoot>);
    expect(screen.getByText('セッションを読み込み中…')).toBeInTheDocument();
    expect(screen.queryByText('セッションが見つかりません')).toBeNull();
  });
});

describe('見出しの段（A1、C1）', () => {
  it('見出しの行に状態の点、名前、要約の 1 文、主の操作、「…」、(i) を置く', () => {
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} /></ActionRoot>);
    const hero = container.querySelector('.session-hero')!;
    expect(hero.getAttribute('data-morph-hero')).toBe('s1');
    expect(hero.querySelector('.dot')).not.toBeNull();
    expect(hero.querySelector('h1.session-name')).toHaveTextContent('name');
    expect(hero.querySelector('.session-oneliner')).toHaveTextContent('ONE');
    // 1 文は省略記号で切れることがあるので、全文を title に持たせる。
    expect(hero.querySelector('.session-oneliner')).toHaveAttribute('title', 'ONE');
    const buttons = within(hero as HTMLElement).getAllByRole('button');
    expect(buttons.map((b) => b.getAttribute('aria-label') ?? b.textContent)).toEqual(['再開', '他の操作', '詳細']);
    expect(buttons[0]).toHaveClass('btn-primary');
    expect(screen.getAllByText('ONE')).toHaveLength(1);
  });
  it('見出しの下に、情報の行を置かない（属性は (i)、いまの値はバー、終わった後は冒頭の 1 枚へ移った）', () => {
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} /></ActionRoot>);
    expect(container.querySelector('.session-info')).toBeNull();
  });
  it('名前は見出しにだけ出し、要約の題は出さない（C1）', () => {
    render(<ActionRoot onAction={() => {}}><SS {...base} /></ActionRoot>);
    expect(screen.queryByText('T')).toBeNull();
    expect(screen.getAllByText('name')).toHaveLength(1);
  });
  it('実行中は VS Code で開くを主にし、ターミナルで開く、要約を作り直す、停止は「…」に入れる', () => {
    const onAction = withHost(<SS {...running} />);
    fireEvent.click(screen.getByRole('button', { name: 'VS Code で開く' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'session.openEditor', sessionId: 's1' });
    const m = menu();
    expect(m.getAllByRole('menuitem').map((i) => i.querySelector('.menu-item-text > span')!.textContent)).toEqual(['ターミナルで開く', '要約を再生成', '宛先をコピー', 'セッション ID をコピー', '停止']);
    fireEvent.click(m.getByRole('menuitem', { name: /ターミナルで開く/ }));
    expect(onAction).toHaveBeenCalledWith({ type: 'session.openTerminalApp', runId: 'r1', tabId: 'r1' });
    fireEvent.click(menu().getByRole('menuitem', { name: /要約を再生成/ }));
    expect(onAction).toHaveBeenCalledWith({ type: 'summary.regenerate', sessionId: 's1' });
    fireEvent.click(menu().getByRole('menuitem', { name: /宛先をコピー/ }));
    expect(onAction).toHaveBeenCalledWith({ type: 'session.copyAddress', id: 's1' });
    fireEvent.click(menu().getByRole('menuitem', { name: /セッション ID をコピー/ }));
    expect(onAction).toHaveBeenCalledWith({ type: 'session.copyId', id: 's1' });
  });
  it('停止は危険色でメニューの最後。作業中か、シェルタブの数を添えて送り、確認は Mediator が出す', () => {
    const onAction = withHost(<SS {...running} live="waiting" />);
    const stop = menu().getByRole('menuitem', { name: /^停止/ });
    expect(stop).toHaveAttribute('data-danger', 'true');
    fireEvent.click(stop);
    expect(onAction).toHaveBeenCalledWith({ type: 'session.kill', runId: 'r1', working: true, aside: false, shellTabs: 1 });
    cleanup();
    const idle = withHost(<SS {...running} live="idle" tabs={[running.tabs[0]!]} />);
    fireEvent.click(menu().getByRole('menuitem', { name: /^停止/ }));
    expect(idle).toHaveBeenCalledWith({ type: 'session.kill', runId: 'r1', working: false, aside: false, shellTabs: 0 });
  });
  it('終わったセッションは再開を主にし、VS Code で開くは「…」から', () => {
    const onAction = vi.fn();
    render(<ActionRoot onAction={onAction}><SS {...base} /></ActionRoot>);
    fireEvent.click(screen.getByRole('button', { name: '再開' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'session.resume', id: 's1', prepKey: expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/) });
    fireEvent.click(menu().getByRole('menuitem', { name: /VS Code で開く/ }));
    expect(onAction).toHaveBeenCalledWith({ type: 'session.openEditor', sessionId: 's1' });
  });
  // disabled にすると乗せても吹き出しが出ず、キーボードでも到達しない。
  // aria-disabled にして、押しても何もしないようにする。
  it('主の操作が押せないときは、理由を title と読み上げに持たせ、押しても何もしない', () => {
    const onAction = vi.fn();
    render(<ActionRoot onAction={onAction}><SS {...base} hasTranscript={false} canResume={false} items={[]} total={0} loaded={0} hasMore={false} /></ActionRoot>);
    const resume = screen.getByRole('button', { name: '再開' });
    expect(resume).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(resume);
    expect(onAction).not.toHaveBeenCalled();
    expect(resume).toHaveAttribute('title', 'トランスクリプトがありません');
    expect(resume).toHaveAccessibleDescription('トランスクリプトがありません');
  });
  it('主の操作の名前は .btn-label に入れ、狭いウィンドウでは見出しの行（PageHeading の fitRow）が印だけに縮められる', () => {
    render(<ActionRoot onAction={() => {}}><SS {...base} /></ActionRoot>);
    expect(screen.getByRole('button', { name: '再開' }).querySelector(':scope > .btn-label')).toHaveTextContent('再開');
  });
  it('クイックセッションの昇格はメニューに置く', () => {
    const onAction = vi.fn();
    render(<ActionRoot onAction={onAction}><SS {...base} fromScratch canPromote /></ActionRoot>);
    fireEvent.click(menu().getByRole('menuitem', { name: /プロジェクトにする/ }));
    expect(onAction).toHaveBeenCalledWith({ type: 'session.promote.open', id: 's1' });
  });
});

describe('見出しの名前の横のバッジと (i)（設計書 2.3）', () => {
  const lock = { kind: 'lock' as const, label: 'mini で実行中', title: '最終確認 1 分前' };
  it('他の PC で実行中のバッジを、名前の横（要約の 1 文の前）に出す。最終確認は読み上げにも入る', () => {
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} badges={[lock]} /></ActionRoot>);
    const badge = screen.getByText('mini で実行中');
    expect(badge.closest('.session-badge')).toHaveAttribute('data-kind', 'lock');
    expect(badge.closest('.session-badge')).toHaveAttribute('title', '最終確認 1 分前');
    const row = container.querySelector('.session-hero')!;
    const order = [...row.children].map((c) => c.className.split(' ')[0]);
    expect(order.indexOf('session-badges')).toBe(order.indexOf('page-title') + 1);
    expect(order.indexOf('session-badges')).toBeLessThan(order.indexOf('session-oneliner'));
    expect(screen.getByRole('button', { name: '詳細' })).toBeInTheDocument();
  });
  it('バッジが無ければ何も出さない', () => {
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} /></ActionRoot>);
    expect(container.querySelector('.session-badges')).toBeNull();
  });
  it('トランスクリプトが他の PC にあることも、ロックと同じく見出しに出す', () => {
    render(<ActionRoot onAction={() => {}}><SS {...base} badges={[{ kind: 'remote', label: 'トランスクリプトは他の PC にあります', title: null }]} /></ActionRoot>);
    expect(screen.getByText('トランスクリプトは他の PC にあります').closest('.session-hero')).not.toBeNull();
  });
  it('(i) を押すと詳細のポップオーバーが開き、行を名前と値で読ませる。Esc で閉じて焦点が戻る', () => {
    const rows = presentDetails(dto(), null, { name: '大学', color: '#7a4a9e' }, ja);
    render(<ActionRoot onAction={() => {}}><SS {...base} details={rows} /></ActionRoot>);
    const i = screen.getByRole('button', { name: '詳細' });
    expect(i).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(i);
    const dialog = screen.getByRole('dialog', { name: '詳細' });
    expect(i).toHaveAttribute('aria-expanded', 'true');
    for (const name of ['モデル', 'effort レベル', '開始', '作業ディレクトリ', 'アカウント', 'ターンとトークン', '変更したファイル', 'PR']) expect(within(dialog).getByText(name)).toBeInTheDocument();
    expect(within(dialog).getByText('/w/alpha')).toBeInTheDocument();
    // アカウントは色の点を添える。
    const dot = within(dialog).getByText('大学').parentElement!.querySelector('.st-dot') as HTMLElement;
    expect(dot).toHaveStyle({ color: '#7a4a9e' });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '詳細' })).toBeNull();
    expect(document.activeElement).toBe(i);
  });
  it('(i) の行の操作（差分の一覧）を押すと、吹き出しを閉じてからダイアログを開く（ダイアログの上に吹き出しを残さない）', () => {
    const onAction = vi.fn();
    const rows = [{ name: 'このセッションの変更', value: '1 件', link: { label: '一覧', send: { type: 'diff.open' as const, sessionId: 's1' } } }];
    render(<ActionRoot onAction={onAction}><SS {...base} details={rows} /></ActionRoot>);
    fireEvent.click(screen.getByRole('button', { name: '詳細' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: '詳細' })).getByRole('button', { name: '一覧' }));
    expect(onAction).toHaveBeenLastCalledWith({ type: 'diff.open', sessionId: 's1' });
    expect(screen.queryByRole('dialog', { name: '詳細' })).toBeNull();
  });
  it('所有者の違いで git が断ったときは、(i) に訳と許すコマンド（コピーできる）を出す', () => {
    const rows = [{ name: 'git', value: '所有者が異なるため、git で読み取れません' }];
    render(<ActionRoot onAction={() => {}}><SS {...base} details={rows} gitFix="git config --global --add safe.directory /w/alpha" /></ActionRoot>);
    fireEvent.click(screen.getByRole('button', { name: '詳細' }));
    const dialog = screen.getByRole('dialog', { name: '詳細' });
    expect(within(dialog).getByText('git config --global --add safe.directory /w/alpha')).toBeInTheDocument();
    expect(within(dialog).getByText(/ターミナルで次のコマンドを実行します。$/)).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent('hangar は git の設定を変更しません');
    expect(within(dialog).getByRole('button', { name: /コピー/ })).toBeInTheDocument();
  });
  it('バッジの文は presenter が組む（ロックのバッジと見出しのバッジの種類）', () => {
    const badges = presentSessionBadges(dto({ lock: { deviceId: 'd', deviceName: 'mini', runId: 'r', heartbeatAt: NOW - 60_000, stale: false } }), NOW, ja);
    render(<ActionRoot onAction={() => {}}><SS {...base} badges={badges} /></ActionRoot>);
    expect(screen.getByText('mini で実行中')).toBeInTheDocument();
  });
});

describe('見出しの下の 1 行、要約のカード、目次（終わった画面）', () => {
  const written = { title: 'T', oneLiner: 'ONE', body: 'WRITTEN', state: 'done' as const, nextSteps: ['next1'], source: 'in_session' as const, sourceId: null, sourceModel: null, basedOnTurns: 2, updatedAt: 1 };
  it('トランスクリプトの先頭にカードを置かず、事実は見出しの下の 1 行に置く（土台の要約は出さない）', () => {
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} /></ActionRoot>);
    const tr = container.querySelector('.tr-sheet .tr')!;
    expect(tr.querySelector('.lead-card')).toBeNull();
    expect(tr.querySelector('.ended-facts')).toBeNull();
    const facts = container.querySelector('.page-head > .ended-facts')!;
    expect(facts).toHaveAccessibleName('このセッションのまとめ');
    expect(facts).toHaveTextContent('2 ターン');
    expect(screen.queryByText('BODY')).toBeNull();
    expect(container.querySelector('.summary-card')).toBeNull();
  });
  it('押せない理由の行があるときは、事実の 1 行の下に並べる', () => {
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} noRoot={{ reason: 'R', projectId: 'p1' }} /></ActionRoot>);
    const head = container.querySelector('.page-head')!;
    expect([...head.children].map((c) => c.className.split(' ')[0]).slice(-2)).toEqual(['ended-facts', 'session-reason']);
  });
  it('書かれた要約は、右の欄の目次の上に要約のカードとして置く（実行中の現在のカードと同じ場所）', () => {
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} lead={leadOf({ summary: written })} /></ActionRoot>);
    const inner = container.querySelector('.toc-slot-inner')!;
    expect([...inner.children].map((c) => c.className.split(' ')[0])).toEqual(['summary-card', 'toc-pane']);
    expect(within(inner.querySelector('.summary-card') as HTMLElement).getByText('WRITTEN')).toBeInTheDocument();
    expect(within(inner.querySelector('.summary-card') as HTMLElement).getByText('next1')).toBeInTheDocument();
  });
  it('右の欄を折りたたむと、要約のカードも目次と一緒に消える', () => {
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} lead={leadOf({ summary: written })} transcriptOpen={false} /></ActionRoot>);
    expect(container.querySelector('.summary-card')).toBeNull();
    expect(screen.getByRole('button', { name: /目次 104/ })).toBeInTheDocument();
  });
  it('右の欄と右上の折りたたむボタンは、要約のカードがあっても目次の見出しの行の右端に置く', () => {
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} lead={leadOf({ summary: written })} /></ActionRoot>);
    expect(container.querySelector('.turns-head > :last-child')).toBe(screen.getByRole('button', { name: '右パネルを閉じる' }));
  });
  it('右には、要約のカードと目次のほかに箱を置かない（TODO、変更したファイルの箱は無い）', () => {
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} /></ActionRoot>);
    const pane = container.querySelector('.toc-pane')!;
    expect(pane).toHaveAccessibleName('目次');
    expect(pane.querySelector('.turn-row')?.textContent).toContain('hi');
    expect(container.querySelector('.session-rail')).toBeNull();
    expect(container.querySelector('.rail-panel')).toBeNull();
    expect(screen.queryByText('TODO')).toBeNull();
  });
  it('終わったセッションに、ノートの欄もボタンも無い（ノートは 0.4.0 で外した）', () => {
    const { container } = render(<ActionRoot onAction={vi.fn()}><SS {...base} /></ActionRoot>);
    expect(screen.queryByRole('button', { name: /ノート/ })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'ノート' })).toBeNull();
    expect(container.querySelector('.lead-note')).toBeNull();
  });
  it('要約の再生成は要約のカードにあり、作成中と失敗もカードで言う', () => {
    const onAction = vi.fn();
    const { rerender } = render(<ActionRoot onAction={onAction}><SS {...base} lead={leadOf({ summary: written })} /></ActionRoot>);
    fireEvent.click(screen.getByRole('button', { name: '要約を再生成' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'summary.regenerate', sessionId: 's1' });
    rerender(<ActionRoot onAction={onAction}><SS {...base} lead={leadOf({}, { summaryPending: true })} /></ActionRoot>);
    expect(screen.getByText('要約を作成中…').closest('.summary-card')).not.toBeNull();
    rerender(<ActionRoot onAction={onAction}><SS {...base} lead={leadOf({}, { summaryError: 'LM Studio に繋がりません' })} /></ActionRoot>);
    expect(screen.getByText('要約を作成できませんでした').closest('.summary-card')).not.toBeNull();
  });
  it('目次の見出しは「目次」と、ターンの数', () => {
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} /></ActionRoot>);
    expect(container.querySelector('.turns-head')).toHaveTextContent('目次');
    expect(container.querySelector('.turns-head')).toHaveTextContent('104 ターン');
  });
  it('目次は ⌘J と同じ開閉のボタンを持ち、閉じると列が 0px になって、切り替えの行に「目次 N」のバッジが出る', () => {
    const onAction = vi.fn();
    const { container, rerender } = render(<ActionRoot onAction={onAction}><SS {...base} /></ActionRoot>);
    expect(tocCols(container)).toBe('minmax(0, 1fr) 240px');
    // タブの列が無いので、折りたたむボタンは目次の見出しの行の右端（閉じた後のバッジと同じ高さ）に置く。
    const close = screen.getByRole('button', { name: '右パネルを閉じる' });
    expect(container.querySelector('.turns-head > :last-child')).toBe(close);
    expect(container.querySelector('.toc-slot-head')).toBeNull();
    fireEvent.click(close);
    expect(onAction).toHaveBeenCalledWith({ type: 'transcript.toggle' });
    rerender(<ActionRoot onAction={onAction}><SS {...base} transcriptOpen={false} /></ActionRoot>);
    expect(tocCols(container)).toBe('minmax(0, 1fr) 0px');
    expect(container.querySelector('.toc-pane')).toBeNull();
    const opener = screen.getByRole('button', { name: /目次 104/ });
    expect(opener.closest('.transcript-toggles')).not.toBeNull();
    fireEvent.click(opener);
    expect(onAction).toHaveBeenLastCalledWith({ type: 'transcript.toggle' });
  });
  it('数が到着するまでは、見出しにも閉じたバッジにも数を出さない', () => {
    const { container, rerender } = render(<ActionRoot onAction={() => {}}><SS {...base} turnCount={null} turnsPending turnRows={[]} /></ActionRoot>);
    expect(container.querySelector('.turns-head')).not.toHaveTextContent('ターン');
    rerender(<ActionRoot onAction={() => {}}><SS {...base} turnCount={null} turnsPending turnRows={[]} transcriptOpen={false} /></ActionRoot>);
    expect(screen.getByRole('button', { name: /目次/ })).not.toHaveTextContent(/\d/);
  });
  it('トランスクリプトの無いセッションは、目次を持たず、見出しの下の 1 行でそう言う。書かれた要約は本文の欄の上に置く', () => {
    const lead = leadOf({ hasTranscript: false, summary: written });
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} hasTranscript={false} canResume={false} items={[]} total={0} loaded={0} hasMore={false} turnRows={[]} lead={lead} /></ActionRoot>);
    expect(container.querySelector('.toc-pane')).toBeNull();
    expect(screen.getByText('トランスクリプトがありません', { selector: '.ef-line span' })).toBeInTheDocument();
    expect(container.querySelector('.c-body')).toHaveAttribute('data-toc', 'none');
    expect(container.querySelector('.c-main > .summary-card')).not.toBeNull();
  });
});

const host: TerminalHost = { connect: vi.fn(), disconnect: vi.fn(), mount: vi.fn(), status: () => 'connected', fit: vi.fn(), focus: vi.fn(), remote: () => null, retry: () => {}, paste: vi.fn(), input: vi.fn(), zoom: vi.fn(), fontSize: () => 13, painted: () => true, subscribe: () => () => {}, dispose: vi.fn(), link: () => ({ retryAt: null, dropped: false, gaveUp: false, detached: false }), reconnect: vi.fn() };
const running: SessionProps = { ...base, live: 'busy', run: { id: 'r1', kind: 'start', alive: true, started: '1 分前' }, selectedTab: 'r1', canResume: false, lead: null, strip: stripOf(),
  tabs: [{ id: 'r1', title: 'Claude', kind: 'agent', selected: true, closable: false }, { id: 't1', title: 'シェル 1', kind: 'shell', selected: false, closable: true }] };
const withHost = (ui: ReactElement, onAction = vi.fn(), h: TerminalHost = host) => { render(<ActionRoot onAction={onAction}><TerminalHostContext.Provider value={h}>{ui}</TerminalHostContext.Provider></ActionRoot>); return onAction; };

describe('SessionScreen（実行中）', () => {
  it('タブ列、ターミナル、目次の開閉', () => {
    const onAction = withHost(<SS {...running} />);
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(host.mount).toHaveBeenCalledWith('r1', expect.anything());
    fireEvent.click(screen.getByRole('tab', { name: /シェル 1/ }));
    expect(onAction).toHaveBeenCalledWith({ type: 'tab.select', tabId: 't1' });
    fireEvent.click(screen.getByLabelText('シェル 1 を閉じる'));
    expect(onAction).toHaveBeenCalledWith({ type: 'tab.close', tabId: 't1' });
    fireEvent.click(screen.getByLabelText('シェルタブを追加'));
    expect(onAction).toHaveBeenCalledWith({ type: 'tab.open', sessionId: 's1', kind: 'shell' });
    fireEvent.click(screen.getByLabelText('右パネルを閉じる'));
    expect(onAction).toHaveBeenCalledWith({ type: 'transcript.toggle' });
    expect(screen.getByText('hi')).toBeInTheDocument();
  });
  it('現在のカードは右の欄の上（目次の上、同じ折りたためる器の中）に置き、タブの列とターミナルの側には何も挟まない', () => {
    const { container } = render(<ActionRoot onAction={vi.fn()}><TerminalHostContext.Provider value={host}><SS {...running} /></TerminalHostContext.Provider></ActionRoot>);
    const main = container.querySelector('.c-main')!;
    expect([...main.children].map((c) => c.className.split(' ')[0])).toEqual(['term-pane']);
    expect(container.querySelector('.session-info')).toBeNull();
    const side = container.querySelector('.c-body > .toc-slot > .toc-slot-inner')!;
    expect([...side.children].map((c) => c.className.split(' ')[0])).toEqual(['toc-slot-head', 'now-card', 'toc-pane']);
    expect(within(side as HTMLElement).getByRole('region', { name: 'セッションの現在の状態' })).toBeInTheDocument();
  });
  it('カードは生きた run があるときだけで、終わった run には出さない', () => {
    const { container } = render(<ActionRoot onAction={vi.fn()}><TerminalHostContext.Provider value={host}><SS {...running} strip={null} run={{ ...running.run!, alive: false }} /></TerminalHostContext.Provider></ActionRoot>);
    expect(container.querySelector('.now-card')).toBeNull();
  });
  it('右の欄を閉じたら、カードも目次も欄ごと消える。開くと両方が戻る（カードのある実行中の画面でも）', () => {
    const { container, rerender } = render(<ActionRoot onAction={vi.fn()}><TerminalHostContext.Provider value={host}><SS {...running} transcriptOpen={false} /></TerminalHostContext.Provider></ActionRoot>);
    expect(container.querySelector('.now-card')).toBeNull();
    expect(container.querySelector('.toc-pane')).toBeNull();
    expect(screen.getByRole('button', { name: /^目次/ })).toBeInTheDocument();
    rerender(<ActionRoot onAction={vi.fn()}><TerminalHostContext.Provider value={host}><SS {...running} transcriptOpen /></TerminalHostContext.Provider></ActionRoot>);
    expect(container.querySelector('.toc-slot .now-card')).not.toBeNull();
    expect(container.querySelector('.toc-slot .toc-pane')).not.toBeNull();
  });
  it('実行中の見出しの行に「ノート」のチップは無い（ノートは 0.4.0 で外した）', () => {
    withHost(<SS {...running} />);
    expect(screen.queryByRole('button', { name: /^ノート/ })).toBeNull();
    expect(document.querySelector('.session-hero .nc-note')).toBeNull();
  });
  it('目次のターンを押すと、跳べるエージェント（Claude Code）だけ左のターミナルを跳ばす', () => {
    // opencode の画面に Claude Code の跳び方のキー（ctrl+o など）を送ると、opencode の別のポップオーバーが開く。
    // 跳べないエージェントでは run を渡さず、終わった会話と同じく、目次のターンを開くだけにする。
    const turnRows = [{ seq: 0, when: '10:00', text: 'hi', head: 'hi', tools: 0, open: false, band: [] }, { seq: 5, when: '10:05', text: 'next', head: 'next', tools: 0, open: false, band: [] }];
    const claude = withHost(<SS {...running} turnRows={turnRows} turnsComplete />);
    fireEvent.click(document.querySelectorAll('.toc-pane .turn-row')[0]!);
    expect(claude).toHaveBeenCalledWith({ type: 'turn.open', sessionId: 's1', seq: 0, runId: 'r1', jump: { heads: ['hi', 'next'], index: 0, from: 'top' } });
    cleanup();
    const opencode = withHost(<SS {...running} turnRows={turnRows} turnsComplete promptJump={false} />);
    fireEvent.click(document.querySelectorAll('.toc-pane .turn-row')[0]!);
    expect(opencode).toHaveBeenCalledWith({ type: 'turn.open', sessionId: 's1', seq: 0, runId: null, jump: null });
  });
  it('右は会話の全文ではなくターンの目次にする', () => {
    withHost(<SS {...running} />);
    expect(document.querySelector('.toc-pane .turn-row')?.textContent).toContain('hi');
    expect(document.querySelector('.toc-pane .tr')).toBeNull();
  });
  it('「いま」の段と境目は無い（右パネルは目次だけ）', () => {
    withHost(<SS {...running} />);
    expect(document.querySelector('.live')).toBeNull();
    expect(document.querySelector('.live-divider')).toBeNull();
    expect(screen.queryByRole('separator')).toBeNull();
  });
  it('実行中も終わった後も、画面はウィンドウの残りの高さを受け取る縦の器（session-screen）になる', () => {
    withHost(<SessionScreen {...running} />);
    expect(document.querySelector('.screen')).toHaveClass('session-screen');
    cleanup();
    withHost(<SessionScreen {...base} />);
    expect(document.querySelector('.screen')).toHaveClass('session-screen');
  });
  it('実行中も終わった後も、目次は同じ器（toc-slot の toc-pane）にあり、同じ幅の列になる', () => {
    const a = render(<ActionRoot onAction={vi.fn()}><TerminalHostContext.Provider value={host}><SS {...running} /></TerminalHostContext.Provider></ActionRoot>);
    expect(a.container.querySelector('.c-body > .toc-slot .toc-pane')).not.toBeNull();
    expect(tocCols(a.container)).toBe('minmax(0, 1fr) 240px');
    cleanup();
    const b = render(<ActionRoot onAction={vi.fn()}><SS {...base} /></ActionRoot>);
    expect(b.container.querySelector('.c-body > .toc-slot .toc-pane')).not.toBeNull();
    expect(tocCols(b.container)).toBe('minmax(0, 1fr) 240px');
  });
  it('実行中に右の欄を閉じたら、列ごと 0px にし（本体が右端まで広がる）、「目次 N」のバッジをタブバーの右端に出す', () => {
    withHost(<SS {...running} transcriptOpen={false} />);
    expect((document.querySelector('.c-body') as HTMLElement).style.gridTemplateColumns).toBe('minmax(0, 1fr) 0px');
    const open = screen.getByRole('button', { name: /目次 104/ });
    expect(open.closest('.tabs')).not.toBeNull();
    expect(open).toHaveTextContent('⌘J');
    expect(document.querySelector('.toc-pane')).toBeNull();
    expect(document.querySelector('.now-card')).toBeNull();
  });
  it('カードの無い画面（終わった後）で目次を閉じたら、列ごと消す', () => {
    render(<ActionRoot onAction={vi.fn()}><SS {...base} transcriptOpen={false} /></ActionRoot>);
    expect((document.querySelector('.c-body') as HTMLElement).style.gridTemplateColumns).toBe('minmax(0, 1fr) 0px');
    expect(document.querySelector('.toc-pane')).toBeNull();
  });
  it('開いている間は、折りたたむボタンを右の列の頭の行（タブの列と同じ高さ）の右端に置き、カードにも目次の見出しにもタブバーにも出さない', () => {
    withHost(<SS {...running} />);
    const close = screen.getByRole('button', { name: '右パネルを閉じる' });
    const head = close.closest('.toc-slot-head')!;
    expect(head).not.toBeNull();
    expect(head.lastElementChild).toBe(close);
    expect(head).toHaveTextContent('⌘J');
    expect(close).toHaveAttribute('aria-keyshortcuts', 'Meta+J');
    expect(close).toHaveAttribute('title', '右パネルの開閉');
    expect(close.closest('.toc-pane')).toBeNull();
    expect(close.closest('.now-card')).toBeNull();
    expect(document.querySelector('.turns-head .tr-toggle')).toBeNull();
    expect(document.querySelector('.tabs .tab-pane-open')).toBeNull();
  });
  it('タブの列は本体（.c-body）の 1 行目に入り、右の列はその行から下端までを占める（折りたたむボタンと「目次 N」が同じ右上に来る）', () => {
    const { container, rerender } = render(<ActionRoot onAction={vi.fn()}><TerminalHostContext.Provider value={host}><SS {...running} /></TerminalHostContext.Provider></ActionRoot>);
    const body = container.querySelector('.c-body')!;
    expect(body).toHaveAttribute('data-strip', 'true');
    expect([...body.children].map((c) => c.className.split(' ')[0])).toEqual(['tabs', 'c-main', 'toc-slot']);
    expect(body).not.toHaveAttribute('data-folded');
    rerender(<ActionRoot onAction={vi.fn()}><TerminalHostContext.Provider value={host}><SS {...running} transcriptOpen={false} /></TerminalHostContext.Provider></ActionRoot>);
    expect(body).toHaveAttribute('data-folded', 'true');
    cleanup();
    const ended = render(<ActionRoot onAction={vi.fn()}><SS {...base} /></ActionRoot>);
    expect(ended.container.querySelector('.c-body')).not.toHaveAttribute('data-strip');
  });
  it('カードのある画面で折りたたんだ「目次 N」には、カードの状態の点を添える（カードが中に折りたたまれている手がかり）', () => {
    withHost(<SS {...running} transcriptOpen={false} />);
    const dot = screen.getByRole('button', { name: /目次 104/ }).querySelector('.live-dot');
    expect(dot).not.toBeNull();
    expect(dot).toHaveAttribute('data-tone', 'busy');
    expect(dot).toHaveAttribute('aria-hidden', 'true');
    cleanup();
    withHost(<SS {...running} strip={null} run={{ ...running.run!, alive: false }} transcriptOpen={false} />);
    expect(screen.getByRole('button', { name: /目次 104/ }).querySelector('.live-dot')).toBeNull();
    cleanup();
    render(<ActionRoot onAction={vi.fn()}><SS {...base} transcriptOpen={false} /></ActionRoot>);
    expect(screen.getByRole('button', { name: /目次 104/ }).querySelector('.live-dot')).toBeNull();
  });
  it('折りたたむとトランスクリプトを描かない', () => {
    withHost(<SS {...running} transcriptOpen={false} />);
    expect(screen.queryByText('hi')).toBeNull();
  });
  describe('狭いウィンドウ（目次をバッジに折りたたむ）', () => {
    let restore: () => void = () => {};
    beforeEach(() => {
      const original = window.matchMedia;
      window.matchMedia = ((q: string) => ({ matches: true, media: q, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia;
      restore = () => { window.matchMedia = original; };
    });
    afterEach(() => restore());
    it('はじめは列を持たず、バッジは「目次 N」。押すと目次が上に重なって開き、状態機械は動かさない', () => {
      const onAction = withHost(<SS {...running} />);
      const c = document.querySelector('.c-body') as HTMLElement;
      expect(c).toHaveAttribute('data-narrow', 'true');
      expect(c.style.gridTemplateColumns).toBe('');
      expect(document.querySelector('.toc-pane')).toBeNull();
      const opener = screen.getByRole('button', { name: /目次 104/ });
      expect(opener.closest('.tabs')).not.toBeNull();
      expect(opener).not.toHaveTextContent('⌘J');
      fireEvent.click(opener);
      expect(document.querySelector('.toc-slot')).toHaveAttribute('data-drawer', 'true');
      expect(document.querySelector('.toc-pane .turn-row')).not.toBeNull();
      expect(onAction).not.toHaveBeenCalled();
      // 上乗せの頭の行（「目次 N」のバッジがあった場所）のボタンで閉じる。狭いウィンドウではキーの表示を添えない。
      const close = screen.getByRole('button', { name: '右パネルを閉じる' });
      expect(close.closest('.toc-slot-head')).not.toBeNull();
      expect(close.closest('.toc-slot-head')).not.toHaveTextContent('⌘J');
      fireEvent.click(close);
      expect(document.querySelector('.toc-pane')).toBeNull();
      expect(onAction).not.toHaveBeenCalled();
    });
    it('⌘J（transcript.toggle の状態の変化）でも、上に重なる目次を開閉する', () => {
      const ui = (open: boolean) => <ActionRoot onAction={vi.fn()}><TerminalHostContext.Provider value={host}><SS {...running} transcriptOpen={open} /></TerminalHostContext.Provider></ActionRoot>;
      const { rerender } = render(ui(true));
      expect(document.querySelector('.toc-pane')).toBeNull();
      rerender(ui(false));
      expect(document.querySelector('.toc-pane')).not.toBeNull();
      rerender(ui(true));
      expect(document.querySelector('.toc-pane')).toBeNull();
    });
    it('別のセッションへ替えたときは、開閉の違いを開閉の操作とは見なさず、閉じる', () => {
      const ui = (id: string, open: boolean) => <ActionRoot onAction={vi.fn()}><TerminalHostContext.Provider value={host}><SS {...running} id={id} transcriptOpen={open} /></TerminalHostContext.Provider></ActionRoot>;
      const { rerender } = render(ui('s1', true));
      fireEvent.click(screen.getByRole('button', { name: /目次 104/ }));
      expect(document.querySelector('.toc-pane')).not.toBeNull();
      rerender(ui('s2', false));
      expect(document.querySelector('.toc-pane')).toBeNull();
    });
    it('終わった画面でも、バッジは切り替えの行にある', () => {
      render(<ActionRoot onAction={vi.fn()}><SS {...base} /></ActionRoot>);
      expect(screen.getByRole('button', { name: /目次 104/ }).closest('.transcript-toggles')).not.toBeNull();
      expect(document.querySelector('.toc-pane')).toBeNull();
    });
  });
  describe('動く環境', () => {
    let restore: () => void = () => {};
    afterEach(() => { restore(); delete (HTMLElement.prototype as unknown as { animate?: unknown }).animate; });
    it('閉じる動きが終わるまで目次の中身を残し、終わったら外す（列は先に 0px になる）', async () => {
      restore = fakeMotionTokens(undefined, { everywhere: true });
      let finish: () => void = () => {};
      const finished = new Promise<void>((r) => { finish = r; });
      (HTMLElement.prototype as unknown as { animate: unknown }).animate = function () { return { finished, cancel: vi.fn() }; };
      const ui = (open: boolean) => <ActionRoot onAction={vi.fn()}><SS {...base} transcriptOpen={open} /></ActionRoot>;
      const { rerender } = render(ui(true));
      rerender(ui(false));
      expect(document.querySelector('.toc-slot')).toHaveAttribute('data-leaving', 'true');
      expect(document.querySelector('.toc-slot-inner')).not.toBeNull();
      await act(async () => { finish(); await finished; });
      expect(document.querySelector('.toc-slot-inner')).toBeNull();
      expect(document.querySelector('.toc-slot')).not.toHaveAttribute('data-leaving');
    });
    it('別のセッションへ替えて目次の開閉が替わっても、列を滑らせずにすぐその形にする', () => {
      restore = fakeMotionTokens(undefined, { everywhere: true });
      const animate = vi.fn(function () { return { finished: new Promise<void>(() => {}), cancel: vi.fn() }; });
      (HTMLElement.prototype as unknown as { animate: unknown }).animate = animate;
      const ui = (id: string, open: boolean) => <ActionRoot onAction={vi.fn()}><SS {...base} id={id} transcriptOpen={open} /></ActionRoot>;
      const { rerender } = render(ui('s1', true));
      animate.mockClear();
      rerender(ui('s2', false));
      expect(document.querySelector('.toc-slot-inner')).toBeNull();
      expect(document.querySelector('[data-leaving]')).toBeNull();
      expect(animate.mock.calls.length).toBe(0);
      rerender(ui('s1', true));
      expect(document.querySelector('.toc-slot-inner')).not.toBeNull();
      expect(animate.mock.calls.length).toBe(0);
      // 同じセッションの中での開閉は、これまでどおり動かす。
      rerender(ui('s1', false));
      expect(document.querySelector('.toc-slot')).toHaveAttribute('data-leaving', 'true');
      expect(animate.mock.calls.length).toBeGreaterThan(0);
    });
    it('カードのある画面（実行中）でも、右の欄の開閉は列を滑らせ、閉じる間はカードと目次を残して、終わったら外す', async () => {
      restore = fakeMotionTokens(undefined, { everywhere: true });
      let finish: () => void = () => {};
      const finished = new Promise<void>((r) => { finish = r; });
      const animate = vi.fn(function () { return { finished, cancel: vi.fn() }; });
      (HTMLElement.prototype as unknown as { animate: unknown }).animate = animate;
      const ui = (open: boolean) => <ActionRoot onAction={vi.fn()}><TerminalHostContext.Provider value={host}><SS {...running} transcriptOpen={open} /></TerminalHostContext.Provider></ActionRoot>;
      const { rerender } = render(ui(true));
      animate.mockClear();
      rerender(ui(false));
      expect(document.querySelector('.toc-slot')).toHaveAttribute('data-leaving', 'true');
      expect(document.querySelector('.toc-slot .now-card')).not.toBeNull();
      expect(animate.mock.calls.length).toBeGreaterThan(0);
      await act(async () => { finish(); await finished; });
      expect(document.querySelector('.toc-slot-inner')).toBeNull();
      expect(document.querySelector('.now-card')).toBeNull();
    });
  });
  it('要約の一行は、文が替わると作り直す（入る動きをもう一度出す）', () => {
    const { rerender } = render(<ActionRoot onAction={vi.fn()}><SS {...base} /></ActionRoot>);
    const first = document.querySelector('.session-oneliner');
    rerender(<ActionRoot onAction={vi.fn()}><SS {...base} oneLiner="TWO" /></ActionRoot>);
    expect(document.querySelector('.session-oneliner')).not.toBe(first);
  });
  it('信頼ダイアログの案内と終了の表示（終了は言い直さない）', () => {
    withHost(<SS {...running} live={null} trustHint />);
    expect(screen.getAllByRole('status').some((e) => e.textContent === '信頼確認が表示されたらターミナルで回答')).toBe(true);
    cleanup();
    withHost(<SS {...running} live={null} strip={null} run={{ ...running.run!, alive: false }} canResume />);
    expect(document.querySelector('.term-hint')).toBeNull();
    // 終了した run では新しいシェルを開けないので、＋ を出さない。
    expect(screen.queryByLabelText('シェルタブを追加')).toBeNull();
    expect(screen.getByRole('button', { name: '再開' })).toBeEnabled();
    expect(menu().queryByRole('menuitem', { name: /^停止/ })).toBeNull();
  });
  it('分割の指定があれば 2 つのターミナルを並べ、バナーは 1 つだけ置く', () => {
    withHost(<SS {...running} canSplit split={{ left: 'r1', right: 't1' }} />);
    expect(screen.getByTestId('split')).toBeInTheDocument();
    expect(screen.getAllByTestId(/^term-/)).toHaveLength(2);
    expect(host.mount).toHaveBeenCalledWith('t1', expect.anything());
    expect(document.querySelectorAll('.now-card')).toHaveLength(1);
  });
  it('分割していなければターミナルは 1 つ', () => {
    withHost(<SS {...running} canSplit />);
    expect(screen.queryByTestId('split')).toBeNull();
    expect(screen.getAllByTestId(/^term-/)).toHaveLength(1);
  });
});

describe('ターミナルの知らせ（F1）', () => {
  it('分割中は枠ごとの接続の様子を出す。切れた枠だけに再接続のカードを出す', () => {
    const h: TerminalHost = { ...host, reconnect: vi.fn(), status: (id) => (id === 't1' ? 'closed' : 'connected'), link: (id) => (id === 't1' ? { retryAt: Date.now() + 5000, dropped: true, gaveUp: false, detached: false } : { retryAt: null, dropped: false, gaveUp: false, detached: false }) };
    withHost(<SS {...running} canSplit split={{ left: 'r1', right: 't1' }} />, vi.fn(), h);
    expect(within(screen.getByTestId('term-r1')).queryByText('ターミナルとの接続が切れました')).toBeNull();
    const right = within(screen.getByTestId('term-t1'));
    expect(right.getByText('ターミナルとの接続が切れました')).toBeInTheDocument();
    expect(right.getByText(/シェルは実行を続けています。5 秒後に再接続します。/)).toBeInTheDocument();
    fireEvent.click(right.getByRole('button', { name: '再接続' }));
    expect(h.reconnect).toHaveBeenCalledWith('t1');
  });
  it('目次から跳ばしている間は、Claude の枠の上端にバナーと「最新へ戻る」を出す', () => {
    const onAction = withHost(<SS {...running} canSplit split={{ left: 'r1', right: 't1' }} transcriptBand={{ when: '12:09' }} />);
    const left = within(screen.getByTestId('term-r1'));
    expect(left.getByText('トランスクリプト表示中')).toBeInTheDocument();
    expect(left.getByText('12:09', { selector: '.term-band-sub' })).toBeInTheDocument();
    expect(within(screen.getByTestId('term-t1')).queryByText('トランスクリプト表示中')).toBeNull();
    fireEvent.click(left.getByRole('button', { name: /最新へ移動/ }));
    expect(onAction).toHaveBeenCalledWith({ type: 'turn.latest', sessionId: 's1', runId: 'r1' });
  });
  it('ほかの PC から来た文のバナーと通知は、Claude の枠にだけ出し、シェルの枠には出さない', () => {
    withHost(<SS {...running} canSplit split={{ left: 'r1', right: 't1' }} peerOrigin={{ band: 'Mac から 1 件を預かっています。止まったら渡します', flash: null }} />);
    expect(within(screen.getByTestId('term-r1')).getByTestId('peer-band')).toBeInTheDocument();
    expect(within(screen.getByTestId('term-t1')).queryByTestId('peer-band')).toBeNull();
  });
  it('バナーが出ていても、枠の中の Esc は横取りせずに Claude へ渡す', () => {
    // Esc は Claude の中断に要る。
    // 利用者が xterm で自分で transcript を抜けた後に横取りすると、中断が「最新へ」に化けて失われる。
    const onAction = withHost(<SS {...running} transcriptBand={{ when: '12:09' }} />);
    const outer = vi.fn();
    document.addEventListener('keydown', outer);
    try {
      const target = screen.getByTestId('term-r1').querySelector('.term-host')!;
      for (const init of [{ key: 'Escape' }, { key: 'Escape', shiftKey: true }, { key: 'Escape', isComposing: true }]) {
        // 既定を止めず、外へも伝わる（Root の器も xterm も受け取れる）。
        expect(fireEvent.keyDown(target, init)).toBe(true);
      }
      expect(outer).toHaveBeenCalledTimes(3);
      expect(onAction).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', outer);
    }
  });
});

describe('SessionScreen のアイコン', () => {
  it('操作は文字の名前を保ったままアイコンを持つ', () => {
    withHost(<SS {...running} />);
    expect(iconOf(screen.getByRole('button', { name: 'VS Code で開く' }))).toBe('openEditor');
    expect(iconOf(screen.getByRole('button', { name: '他の操作' }))).toBe('more');
    expect(iconOf(screen.getByRole('button', { name: '詳細' }))).toBe('info');
    const m = menu();
    expect(iconOf(m.getByRole('menuitem', { name: /ターミナルで開く/ }))).toBe('openTerminal');
    expect(iconOf(m.getByRole('menuitem', { name: /^停止/ }))).toBe('stop');
    expect(m.queryByRole('menuitem', { name: /フォーク/ })).toBeNull();
  });
  it('タブは種類ごとのアイコンを持ち、閉じると追加は読み上げ名を保つ', () => {
    withHost(<SS {...running} />);
    expect(iconOf(screen.getByRole('tab', { name: /Claude/ }))).toBe('agent');
    expect(iconOf(screen.getByRole('tab', { name: /シェル 1/ }))).toBe('shell');
    expect(iconOf(screen.getByRole('button', { name: 'シェル 1 を閉じる' }))).toBe('close');
    expect(iconOf(screen.getByRole('button', { name: 'シェルタブを追加' }))).toBe('add');
  });
  it('目次の開閉は向きの違うアイコンになる', () => {
    withHost(<SS {...running} />);
    expect(iconOf(screen.getByRole('button', { name: '右パネルを閉じる' }))).toBe('paneClose');
    cleanup();
    withHost(<SS {...running} transcriptOpen={false} />);
    expect(iconOf(screen.getByRole('button', { name: /目次 104/ }))).toBe('paneOpen');
  });
  it('ツール呼び出しとサブエージェントと折りたたみの矢印', () => {
    render(<ActionRoot onAction={vi.fn()}><SS {...base} /></ActionRoot>);
    const tool = document.querySelector('.tool-group')!;
    expect(tool.querySelector('.chev svg')?.getAttribute('data-icon')).toBe('chevron');
    expect(tool.querySelector('.tg-badge')?.textContent).toBe('ツール呼び出し 1 回');
    expect(iconOf(screen.getByRole('button', { name: 'サブエージェント abc を表示' }))).toBe('subagent');
  });
});

describe('フェーズ 4 のセッション画面', () => {
  it('他の PC で実行中なら、この PC で再開を主にして押せるまま、再開はメニューで止める', () => {
    const lock = { deviceName: 'mini', stale: false, heartbeat: '1 分前', label: 'mini で実行中' };
    render(<ActionRoot onAction={() => {}}><SS {...base} canResume={false} lock={lock} badges={[{ kind: 'lock', label: 'mini で実行中', title: '最終確認 1 分前' }]} /></ActionRoot>);
    expect(screen.getByText('mini で実行中')).toBeInTheDocument();
    // 生きたロックでも「この PC で再開」は押せる（確認の 1 枚で停止して引き継ぐ）。
    expect(screen.getByRole('button', { name: 'この PC で再開' })).not.toHaveAttribute('aria-disabled', 'true');
    const m = menu();
    expect(m.getByRole('menuitem', { name: /再開/ })).toHaveAttribute('aria-disabled', 'true');
  });
  it('応答が無いロックのバッジは、別の種類（色）で出る', () => {
    render(<ActionRoot onAction={() => {}}><SS {...base} badges={[{ kind: 'stale', label: 'mini から応答がありません', title: '最終確認 5 分前' }]} /></ActionRoot>);
    expect(screen.getByText('mini から応答がありません').closest('.session-badge')).toHaveAttribute('data-kind', 'stale');
  });
  it('外で動くセッションには、引き取りと attach を「…」に出す', () => {
    const onAction = vi.fn();
    const { rerender } = render(<ActionRoot onAction={onAction}><SS {...base} live="waiting" canResume={false} outsideOpen="adopt" /></ActionRoot>);
    fireEvent.click(menu().getByRole('menuitem', { name: /hangar に移動/ }));
    expect(onAction).toHaveBeenLastCalledWith({ type: 'session.adopt', id: 's1' });
    rerender(<ActionRoot onAction={onAction}><SS {...base} live="waiting" canResume={false} outsideOpen="attach" /></ActionRoot>);
    fireEvent.click(menu().getByRole('menuitem', { name: /hangar で接続/ }));
    expect(onAction).toHaveBeenLastCalledWith({ type: 'session.attach', id: 's1' });
    rerender(<ActionRoot onAction={onAction}><SS {...base} live="waiting" canResume={false} /></ActionRoot>);
    const m = menu();
    expect(m.queryByRole('menuitem', { name: /hangar に移動/ })).toBeNull();
    expect(m.queryByRole('menuitem', { name: /hangar で接続/ })).toBeNull();
  });
  it('コピーだけのセッションはこの PC で再開を主にする', () => {
    const onAction = vi.fn();
    render(<ActionRoot onAction={onAction}><SS {...base} canResume={false} remoteOnly canResumeHere badges={[{ kind: 'remote', label: 'トランスクリプトは他の PC にあります', title: null }]} /></ActionRoot>);
    fireEvent.click(screen.getByRole('button', { name: 'この PC で再開' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'session.resumeHere.open', id: 's1' });
    expect(screen.getByText('トランスクリプトは他の PC にあります')).toBeInTheDocument();
  });
  // Ruling 14。他の PC が落ちて heartbeat だけ残った状態を行き止まりにしない。
  it('応答の無いロックからもこの PC で再開に逃げられる', () => {
    const onAction = vi.fn();
    const staleLock = { deviceName: 'mini', stale: true, heartbeat: '5 分前', label: 'mini から応答がありません' };
    render(<ActionRoot onAction={onAction}><SS {...base} canResume={false} lock={staleLock} canResumeHere /></ActionRoot>);
    fireEvent.click(screen.getByRole('button', { name: 'この PC で再開' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'session.resumeHere.open', id: 's1' });
  });
  it('この PC にプロジェクトのフォルダが無ければ、この PC で再開を押すと場所の指定を開き、見出しの下に理由と場所の指定を常に出す', () => {
    const onAction = vi.fn();
    const reason = 'この PC にこのプロジェクトのディレクトリがありません。先にパスを指定してください。';
    render(<ActionRoot onAction={onAction}><SS {...base} canResume={false} remoteOnly canResumeHere noRoot={{ reason, projectId: 'p1' }} /></ActionRoot>);
    const button = screen.getByRole('button', { name: 'この PC で再開' });
    expect(button).not.toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(button);
    expect(onAction).not.toHaveBeenCalledWith({ type: 'session.resumeHere.open', id: 's1' });
    expect(onAction).toHaveBeenCalledWith({ type: 'project.resolve.open', id: 'p1' });
    onAction.mockClear();
    const line = document.querySelector('.session-reason')!;
    expect(line).toHaveTextContent(reason);
    fireEvent.click(screen.getByRole('button', { name: 'パスを指定' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'project.resolve.open', id: 'p1' });
  });
  it('フォルダがあれば理由の行は出さない', () => {
    render(<ActionRoot onAction={() => {}}><SS {...base} canResume={false} remoteOnly canResumeHere /></ActionRoot>);
    expect(document.querySelector('.session-reason')).toBeNull();
  });
  it('ロックが無ければこの PC で再開は出ない', () => {
    render(<ActionRoot onAction={() => {}}><SS {...base} /></ActionRoot>);
    expect(screen.queryByRole('button', { name: 'この PC で再開' })).toBeNull();
    expect(screen.queryByText('トランスクリプトは他の PC にあります')).toBeNull();
    expect(screen.getByRole('button', { name: '再開' })).not.toBeDisabled();
  });
  // 引き継ぎはこのフェーズでは作らない（利用者の決定 1）。
  it('引き継ぎの操作は出さない', () => {
    const lock = { deviceName: 'mini', stale: false, heartbeat: '1 分前', label: 'mini で実行中' };
    render(<ActionRoot onAction={() => {}}><SS {...base} canResume={false} lock={lock} /></ActionRoot>);
    expect(screen.queryByRole('button', { name: /引き継/ })).toBeNull();
    expect(menu().queryByRole('menuitem', { name: /引き継/ })).toBeNull();
  });
});

const iconOf = (el: Element | null) => el?.querySelector('svg')?.getAttribute('data-icon') ?? null;


describe('TabStrip の横に並べるボタン', () => {
  const one = [{ id: 't1', title: 'Claude', kind: 'agent' as const, selected: true, closable: false }];
  const two = [...one, { id: 't2', title: 'シェル 1', kind: 'shell' as const, selected: false, closable: true }];
  it('タブが 1 つなら押せない', () => {
    const onAction = vi.fn();
    const { rerender } = render(<ActionRoot onAction={onAction}><TabStrip sessionId="s1" tabs={one} canAdd canSplit={false} split={false} /></ActionRoot>);
    expect(screen.getByLabelText('横に並べる')).toBeDisabled();
    rerender(<ActionRoot onAction={onAction}><TabStrip sessionId="s1" tabs={two} canAdd canSplit split={false} /></ActionRoot>);
    fireEvent.click(screen.getByLabelText('横に並べる'));
    expect(onAction).toHaveBeenCalledWith({ type: 'split.toggle' });
  });
  it('分割中は押された状態にする', () => {
    render(<ActionRoot onAction={() => {}}><TabStrip sessionId="s1" tabs={two} canAdd canSplit split /></ActionRoot>);
    expect(screen.getByLabelText('横に並べる')).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('TabStrip の出入り', () => {
  const one = [{ id: 't1', title: 'Claude', kind: 'agent' as const, selected: true, closable: false }];
  const two = [...one, { id: 't2', title: 'シェル 1', kind: 'shell' as const, selected: false, closable: true }];
  let restore: () => void = () => {};
  afterEach(() => { restore(); delete (HTMLElement.prototype as unknown as { animate?: unknown }).animate; });
  it('選んでいたタブを閉じても、出ていく影は選択の形を持たない', () => {
    restore = fakeMotionTokens(undefined, { everywhere: true });
    (HTMLElement.prototype as unknown as { animate: unknown }).animate = function () { return { finished: new Promise<void>(() => {}), cancel: vi.fn() }; };
    const picked = [{ ...one[0]!, selected: false }, { ...two[1]!, selected: true }];
    const ui = (tabs: typeof two) => <ActionRoot onAction={vi.fn()}><TabStrip sessionId="s1" tabs={tabs} canAdd canSplit split={false} /></ActionRoot>;
    const { rerender } = render(ui(picked));
    rerender(ui(one));
    const ghost = document.querySelector('.tabs [role="presentation"]') as HTMLElement;
    expect(ghost).not.toBeNull();
    expect(ghost).not.toHaveClass('tab-selected');
    expect(document.querySelectorAll('.tab-selected')).toHaveLength(1);
  });
  it('閉じたタブは折りたたんで出るあいだ、操作できない影として残し、終わったら外す', async () => {
    restore = fakeMotionTokens(undefined, { everywhere: true });
    let finish: () => void = () => {};
    const finished = new Promise<void>((r) => { finish = r; });
    (HTMLElement.prototype as unknown as { animate: unknown }).animate = function () { return { finished, cancel: vi.fn() }; };
    const onAction = vi.fn();
    const ui = (tabs: typeof two) => <ActionRoot onAction={onAction}><TabStrip sessionId="s1" tabs={tabs} canAdd canSplit split={false} /></ActionRoot>;
    const { rerender } = render(ui(two));
    rerender(ui(one));
    // 出ていくタブは tab の役を外し、読み上げにも、フォーカスにも、クリックにも出さない。
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    const ghost = document.querySelector('.tabs [role="presentation"]') as HTMLElement;
    expect(ghost).not.toBeNull();
    expect(ghost).toHaveAttribute('aria-hidden', 'true');
    expect(ghost).not.toHaveAttribute('tabindex');
    expect(ghost.querySelector('.tab-close')).toBeNull();
    fireEvent.click(ghost);
    expect(onAction).not.toHaveBeenCalled();
    await act(async () => { finish(); await finished; });
    expect(document.querySelector('.tabs [role="presentation"]')).toBeNull();
  });
  it('セッションが替わるときは、前のセッションのタブを折りたたまず入れ替える', () => {
    restore = fakeMotionTokens(undefined, { everywhere: true });
    (HTMLElement.prototype as unknown as { animate: unknown }).animate = function () { return { finished: new Promise<void>(() => {}), cancel: vi.fn() }; };
    const ui = (id: string, tabs: typeof two) => <ActionRoot onAction={vi.fn()}><TabStrip sessionId={id} tabs={tabs} canAdd canSplit split={false} /></ActionRoot>;
    const { rerender } = render(ui('s1', two));
    rerender(ui('s2', [{ ...one[0]!, id: 'u1' }]));
    expect(document.querySelector('.tabs [role="presentation"]')).toBeNull();
    expect(screen.getAllByRole('tab')).toHaveLength(1);
  });
});

describe('TabStrip のキー操作（C3）', () => {
  const three = [
    { id: 't1', title: 'Claude', kind: 'agent' as const, selected: false, closable: false },
    { id: 't2', title: 'シェル 1', kind: 'shell' as const, selected: true, closable: true },
    { id: 't3', title: 'シェル 2', kind: 'shell' as const, selected: false, closable: true },
  ];
  const mount = () => {
    const onAction = vi.fn();
    render(<ActionRoot onAction={onAction}><TabStrip sessionId="s1" tabs={three} canAdd canSplit split={false} /></ActionRoot>);
    return { onAction, tabs: () => screen.getAllByRole('tab') };
  };

  it('Tab で止まるのは選ばれたタブだけで、選ばれたことを aria-selected で伝える', () => {
    const { tabs } = mount();
    expect(tabs().map((t) => t.tabIndex)).toEqual([-1, 0, -1]);
    expect(tabs().map((t) => t.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false']);
  });

  it('← と → でフォーカスを隣のタブへ動かし、端では反対の端へ回る。選ぶのは Enter まで待つ', () => {
    const { tabs, onAction } = mount();
    act(() => tabs()[1]!.focus());
    fireEvent.keyDown(tabs()[1]!, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tabs()[2]);
    fireEvent.keyDown(tabs()[2]!, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tabs()[0]);
    fireEvent.keyDown(tabs()[0]!, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(tabs()[2]);
    fireEvent.keyDown(tabs()[2]!, { key: 'Home' });
    expect(document.activeElement).toBe(tabs()[0]);
    fireEvent.keyDown(tabs()[0]!, { key: 'End' });
    expect(document.activeElement).toBe(tabs()[2]);
    // 選ぶとフォーカスはターミナルへ移るので、矢印で動くたびに選ぶと続けて動けない。
    expect(onAction).not.toHaveBeenCalled();
    expect(tabs().map((t) => t.tabIndex)).toEqual([-1, -1, 0]);
    fireEvent.keyDown(tabs()[2]!, { key: 'Enter' });
    expect(onAction).toHaveBeenCalledWith({ type: 'tab.select', tabId: 't3' });
    fireEvent.keyDown(tabs()[2]!, { key: ' ' });
    expect(onAction).toHaveBeenCalledTimes(2);
  });

  it('⌘← や ⌘→ は戻る進むの打鍵なので、タブでは使わない', () => {
    const { tabs } = mount();
    act(() => tabs()[1]!.focus());
    fireEvent.keyDown(tabs()[1]!, { key: 'ArrowRight', metaKey: true });
    expect(document.activeElement).toBe(tabs()[1]);
  });

  it('各タブの閉じるボタンは Tab で止まらない（⌘W で閉じられる）。追加と分割は止まる', () => {
    mount();
    expect(screen.getByLabelText('シェル 1 を閉じる').tabIndex).toBe(-1);
    expect(screen.getByLabelText('シェル 2 を閉じる').tabIndex).toBe(-1);
    expect(screen.getByLabelText('シェルタブを追加').tabIndex).toBe(0);
    expect(screen.getByLabelText('横に並べる').tabIndex).toBe(0);
  });

  it('閉じるボタンの Enter ではタブを選ばない', () => {
    const { onAction } = mount();
    fireEvent.keyDown(screen.getByLabelText('シェル 2 を閉じる'), { key: 'Enter' });
    expect(onAction).not.toHaveBeenCalledWith({ type: 'tab.select', tabId: 't3' });
  });

  it('タブの列を離れたら、止まり先は選ばれたタブに戻る', () => {
    const { tabs } = mount();
    act(() => tabs()[1]!.focus());
    fireEvent.keyDown(tabs()[1]!, { key: 'ArrowRight' });
    act(() => screen.getByLabelText('横に並べる').focus());
    expect(tabs().map((t) => t.tabIndex)).toEqual([-1, 0, -1]);
  });
});


// 見た目の規則（base.css、session.css）が掴む印を、画面の側で固定する。印が消えると、規則は黙って効かなくなる。
describe('SessionScreen の読む面の印', () => {
  it('折りたたんだ目次の列だけが data-collapsed を持つ', () => {
    const { container, rerender } = render(<ActionRoot onAction={vi.fn()}><TerminalHostContext.Provider value={host}><SS {...running} transcriptOpen={false} /></TerminalHostContext.Provider></ActionRoot>);
    expect(container.querySelector('.toc-slot')).toHaveAttribute('data-collapsed', 'true');
    rerender(<ActionRoot onAction={vi.fn()}><TerminalHostContext.Provider value={host}><SS {...running} transcriptOpen /></TerminalHostContext.Provider></ActionRoot>);
    expect(container.querySelector('.toc-slot')).not.toHaveAttribute('data-collapsed');
  });
  it('実行していないセッションでは、切替と会話を 1 枚の白い面に載せる', () => {
    const { container } = render(<ActionRoot onAction={vi.fn()}><SS {...base} /></ActionRoot>);
    const sheet = container.querySelector('.tr-sheet');
    expect(sheet).not.toBeNull();
    expect(sheet!.querySelector('.tr')).not.toBeNull();
    expect(sheet).toContainElement(screen.getByLabelText('思考を表示'));
  });
  // 画面は縦の flex でウィンドウの残りを取る。
  // 本体の段がその残りを受け取る印。
  it('画面の器と、残りの高さを受け取る段に印を付ける', () => {
    const { container } = render(<ActionRoot onAction={vi.fn()}><SS {...base} /></ActionRoot>);
    expect(container.querySelector('.screen.session-screen > .c-body')).not.toBeNull();
    cleanup();
    withHost(<SS {...running} />);
    expect(document.querySelector('.screen.session-screen > .c-body')).not.toBeNull();
  });
});

describe('SessionScreen（本文が消えた会話）', () => {
  const gone = { note: 'トランスクリプトは、Claude Code の保持期間（30 日）を過ぎて削除された可能性があります。表示できるのは要約のみです。', canExtend: true, extendTo: 365 };
  const props = { ...base, hasTranscript: false, items: [], total: 0, loaded: 0, hasMore: false, turnRows: [], canResume: false, gone, lead: leadOf({ hasTranscript: false }, { gone: true }) };
  it('注記と要約のみの印を出し、延ばす手を添え、本文の欄と目次は出さない', () => {
    const onAction = vi.fn();
    const { container } = render(<ActionRoot onAction={onAction}><SS {...props} /></ActionRoot>);
    expect(screen.getByText('要約のみ')).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent(gone.note);
    expect(screen.getByText('BODY')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '保持期間を延長…' }));
    expect(onAction).toHaveBeenCalledWith({ type: 'retention.edit', days: 365, from: 'session' });
    expect(container.querySelector('.tr-sheet')).toBeNull();
    expect(container.querySelector('.toc-pane')).toBeNull();
  });
  it('本文が無いので、冒頭の 1 枚の要約の作り直しは出さない', () => {
    render(<ActionRoot onAction={() => {}}><SS {...props} /></ActionRoot>);
    expect(screen.queryByRole('button', { name: '要約を再生成' })).toBeNull();
    expect(menu().queryByRole('menuitem', { name: /要約を再生成/ })).toBeNull();
  });
  it('延ばせないときは手を出さず、要約も無ければ何も言わない', () => {
    const lead = leadOf({ summary: null, hasTranscript: false }, { gone: true });
    render(<ActionRoot onAction={() => {}}><SS {...props} lead={lead} oneLiner={null} gone={{ ...gone, canExtend: false }} /></ActionRoot>);
    expect(screen.queryByRole('button', { name: '保持期間を延長…' })).toBeNull();
    expect(screen.queryByText('要約はありません')).toBeNull();
  });
});

describe('SessionScreen（英語）', () => {
  const en = translator('en');
  const JAPANESE = /[぀-ヿ㐀-鿿]/;
  const noJapanese = () => expect(document.body.textContent ?? '').not.toMatch(JAPANESE);
  const call = (name: string, input: unknown) => ({ kind: 'tool_call' as const, seq: 1, toolId: 't1', name, input, summary: name });
  const enTool = (name: string, input: unknown, result: { text: string; isError: boolean }) => ({ ...toolItem(1, name, input, result, { subagent: { agentId: 'abc', label: 'x' } }), view: presentTool(call(name, input), result, '/w/app', en) });
  const enProps = (over: Partial<SessionProps> = {}): SessionProps => {
    const props: SessionProps = { ...base, items: [{ kind: 'user', seq: 0, text: 'hi', when: '10:00' }, enTool('Write', { file_path: '/w/app/a.ts', content: 'a\nb' }, { text: 'File created successfully', isError: false })], turnRows: [], lead: null, ...over };
    return { ...props, actions: sessionActions(props, en) };
  };
  it('終わった画面：操作、切り替え、続きの読み込み、ツールの行が英語で出る', () => {
    render(<ActionRoot onAction={() => {}}><LanguageRoot language="en"><SessionScreen {...enProps()} /></LanguageRoot></ActionRoot>);
    expect(screen.getByRole('button', { name: 'Resume' })).toBeInTheDocument();
    expect(menuOf('More actions').queryByRole('menuitem', { name: /Fork/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Show thinking' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Main conversation' })).toBeInTheDocument();
    expect(screen.getByText('Load older lines (6 left)')).toBeInTheDocument();
    fireEvent.click(document.querySelector('.tg-row')!);
    expect(screen.getByText(/New file/)).toBeInTheDocument();
    expect(screen.getAllByText('2 lines').length).toBeGreaterThan(0);
    expect(screen.getByText('View subagent abc')).toBeInTheDocument();
    noJapanese();
  });
  it('押せない再開の理由と、本文が消えた会話の注記が英語で出る', () => {
    const reason = en('session.action.resumeHereNoRoot');
    const blocked = enProps({ canResume: false, remoteOnly: true, canResumeHere: true, hasTranscript: false, noRoot: { reason, projectId: 'p1' } });
    const { unmount } = render(<ActionRoot onAction={() => {}}><LanguageRoot language="en"><SessionScreen {...blocked} /></LanguageRoot></ActionRoot>);
    expect(screen.getAllByText(reason).length).toBeGreaterThan(0);
    unmount();
    const gone = { note: en('session.gone.note', { period: '30 days' }), canExtend: true, extendTo: 365 };
    render(<ActionRoot onAction={() => {}}><LanguageRoot language="en"><SessionScreen {...enProps({ gone, hasTranscript: false, items: [] })} /></LanguageRoot></ActionRoot>);
    expect(screen.getByRole('note')).toHaveTextContent('Claude Code retention period (30 days)');
    expect(screen.getByRole('button', { name: 'Extend retention period…' })).toBeInTheDocument();
  });
  it('実行中の画面：タブ、案内、ターミナルのバナーと切断のカードが英語で出る', () => {
    const h: TerminalHost = { ...host, status: (id) => (id === 't1' ? 'closed' : 'connected'), link: (id) => (id === 't1' ? { retryAt: Date.now() + 5000, dropped: true, gaveUp: false, detached: false } : { retryAt: null, dropped: false, gaveUp: false, detached: false }) };
    const props = enProps({ live: 'busy', run: { id: 'r1', kind: 'start', alive: true, started: '1 minute ago' }, selectedTab: 'r1', canSplit: true, split: { left: 'r1', right: 't1' }, trustHint: true, transcriptBand: { when: '12:09' },
      tabs: [{ id: 'r1', title: 'Claude', kind: 'agent', selected: true, closable: false }, { id: 't1', title: 'Shell 1', kind: 'shell', selected: false, closable: true }] });
    render(<ActionRoot onAction={() => {}}><LanguageRoot language="en"><TerminalHostContext.Provider value={h}><SessionScreen {...props} /></TerminalHostContext.Provider></LanguageRoot></ActionRoot>);
    expect(screen.getByLabelText('Close Shell 1')).toBeInTheDocument();
    expect(screen.getByLabelText('Add shell tab')).toBeInTheDocument();
    expect(screen.getByLabelText('Split side by side')).toBeInTheDocument();
    expect(screen.getByRole('separator', { name: 'Left and right width' })).toHaveAttribute('aria-valuetext', 'Left 50%');
    expect(screen.getByText('Transcript view')).toBeInTheDocument();
    expect(screen.getByText('12:09', { selector: '.term-band-sub' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Jump to latest/ }).length).toBeGreaterThan(0);
    const right = within(screen.getByTestId('term-t1'));
    expect(right.getByText('Terminal disconnected')).toBeInTheDocument();
    expect(right.getByText('The shell is still running. Reconnecting in 5 seconds.')).toBeInTheDocument();
    expect(right.getByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
    expect(screen.getAllByRole('status').some((e) => (e.textContent ?? '').includes('trust prompt'))).toBe(true);
  });
});

describe('見出しのステータス（4A）', () => {
  const active = { value: 'active' as const, auto: false, title: '進行中のもの' };
  const LABEL = 'セッションのステータス';
  it('主の操作の左にステータスを置き、一言はプロジェクト画面と同じものを並べる', () => {
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} statusPick={active} /></ActionRoot>);
    const hero = container.querySelector('.session-hero') as HTMLElement;
    const buttons = within(hero).getAllByRole('button');
    expect(buttons.map((b) => b.getAttribute('aria-label') ?? b.textContent)).toEqual([LABEL, '再開', '他の操作', '詳細']);
    expect(buttons[0]).toHaveClass('status-pill');
    expect(buttons[0]).toHaveAttribute('data-status', 'active');
    fireEvent.click(buttons[0]!);
    expect(screen.getByRole('option', { name: 'Done' })).toHaveAccessibleDescription('完了したもの');
    expect(screen.getByRole('option', { name: 'Active' })).toHaveAttribute('aria-selected', 'true');
  });
  it('Done を選ぶと session.state.set を出し、Active に戻すと状態を外す', () => {
    const onAction = vi.fn();
    render(<ActionRoot onAction={onAction}><SS {...base} statusPick={active} /></ActionRoot>);
    pick(LABEL, 'Done');
    expect(onAction).toHaveBeenCalledWith({ type: 'session.state.set', id: 's1', status: 'done' });
    cleanup();
    const back = vi.fn();
    render(<ActionRoot onAction={back}><SS {...base} statusPick={{ ...active, value: 'done' }} /></ActionRoot>);
    pick(LABEL, 'Active');
    expect(back).toHaveBeenCalledWith({ type: 'session.state.set', id: 's1', status: null });
  });
  it('選び直せる Done（自動で付いたものなど）は、Done を選び直すと session.state.set を出す', () => {
    const done = { ...active, value: 'done' as const };
    const again = vi.fn();
    render(<ActionRoot onAction={again}><SS {...base} statusPick={{ ...done, auto: true, again: true }} /></ActionRoot>);
    pick(LABEL, 'Done');
    expect(again).toHaveBeenCalledWith({ type: 'session.state.set', id: 's1', status: 'done' });
    cleanup();
    const plain = vi.fn();
    render(<ActionRoot onAction={plain}><SS {...base} statusPick={done} /></ActionRoot>);
    pick(LABEL, 'Done');
    expect(plain).not.toHaveBeenCalled();
  });
  it('Paused は戻る日のダイアログを開く（その場では付けない）', () => {
    const onAction = vi.fn();
    render(<ActionRoot onAction={onAction}><SS {...base} statusPick={active} /></ActionRoot>);
    pick(LABEL, 'Paused');
    expect(onAction).toHaveBeenCalledWith({ type: 'session.pause.open', id: 's1', from: 'menu' });
    expect(onAction.mock.calls.some(([i]) => i.type === 'session.state.set')).toBe(false);
  });
  it('実行中の画面にも出す', () => {
    const onAction = withHost(<SS {...running} statusPick={active} />);
    pick(LABEL, 'Archived');
    expect(onAction).toHaveBeenCalledWith({ type: 'session.state.set', id: 's1', status: 'archived' });
  });
  it('終わった画面では、見出しの下の 1 行からステータスを外し（二重に出さない）、設定した日は残す', () => {
    const lead = leadOf({ state: { status: 'done', note: null, returnOn: null, returnTime: null, setBy: 'user', setAt: NOW - 86_400_000, candidate: null } });
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} lead={lead} statusPick={{ ...active, value: 'done' }} /></ActionRoot>);
    expect(container.querySelector('.ended-facts .lead-status')).toBeNull();
    expect(within(container.querySelector('.ended-facts') as HTMLElement).getByText(/に設定$/)).toBeInTheDocument();
  });
  it('自動で付いた状態は、ステータスの頭に ✦ を置き、理由をツールチップで言う', () => {
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} statusPick={{ value: 'done', auto: true, title: '自動の理由' }} /></ActionRoot>);
    const pill = screen.getByRole('button', { name: LABEL });
    expect(pill.querySelector('.icon')).toHaveAttribute('data-icon', 'autoMark');
    expect(container.querySelector('.status-host')).toHaveAttribute('title', '自動の理由');
    // ツールチップの理由は、読み上げでもステータスの説明として到達する。
    expect(pill).toHaveAccessibleDescription(/自動の理由/);
  });
  it('ステータスに焦点があっても、全体のショートカット（window の keydown）へ打鍵が到達する。選んだ直後も同じ', () => {
    const onWindow = vi.fn();
    window.addEventListener('keydown', onWindow);
    try {
      render(<ActionRoot onAction={() => {}}><SS {...base} statusPick={active} /></ActionRoot>);
      const pill = screen.getByRole('button', { name: LABEL });
      pill.focus();
      fireEvent.keyDown(pill, { key: 'k', metaKey: true });
      expect(onWindow).toHaveBeenCalledTimes(1);
      pick(LABEL, 'Done');
      expect(document.activeElement).toBe(pill);
      fireEvent.keyDown(pill, { key: 'Escape' });
      expect(onWindow).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener('keydown', onWindow);
    }
  });
  it('Paused のときに Paused を選び直すと、戻る日のダイアログを開く', () => {
    const onAction = vi.fn();
    render(<ActionRoot onAction={onAction}><SS {...base} statusPick={{ ...active, value: 'paused' }} /></ActionRoot>);
    pick(LABEL, 'Paused');
    expect(onAction).toHaveBeenCalledWith({ type: 'session.pause.open', id: 's1', from: 'menu' });
    expect(onAction.mock.calls.some(([i]) => i.type === 'session.state.set')).toBe(false);
  });
  it('本文が消えた会話（statusPick が null）にはステータスを出さず、1 行の状態も残す', () => {
    const gone = { note: 'n', canExtend: false, extendTo: 365 };
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} hasTranscript={false} items={[]} gone={gone} lead={leadOf({ hasTranscript: false }, { gone: true })} statusPick={null} /></ActionRoot>);
    expect(screen.queryByRole('button', { name: LABEL })).toBeNull();
    expect(container.querySelector('.ended-facts .lead-status')).not.toBeNull();
  });
});

describe('終わった Codex の会話の 1 行（C5）', () => {
  it('Codex：同じ形の 1 行で、「再開」を強めて示す', () => {
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} endedLine="codex" /></ActionRoot>);
    const line = container.querySelector<HTMLElement>('.tr-sheet > .ended-line')!;
    expect(line).toHaveTextContent('Codex を終了しました。続きは「再開」から開けます。');
    expect(line.querySelector('em')).toHaveTextContent('再開');
  });
  it('最初の入力の前に終わった会話：再開を言わず、できない旨だけ言う', () => {
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} endedLine="codex-pending" /></ActionRoot>);
    const line = container.querySelector<HTMLElement>('.tr-sheet > .ended-line')!;
    expect(line).toHaveTextContent('この会話はまだ最初の入力が送られていないため、再開できません。');
    expect(line.querySelector('em')).toBeNull();
  });
});

describe('終わった opencode の会話の 1 行（C7、試作の E1）', () => {
  const LINE = 'opencode を終了しました。続きは「再開」から開けます。';
  it('opencode の会話だけ、本文の面の最後に区切りと 1 行を置き、「再開」を強めて示す', () => {
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} endedLine="opencode" /></ActionRoot>);
    const line = container.querySelector<HTMLElement>('.tr-sheet > .ended-line')!;
    expect(line).toHaveTextContent(LINE);
    expect(line.querySelector('em')).toHaveTextContent('再開');
    expect(line).toBe(container.querySelector('.tr-sheet')!.lastElementChild);
  });
  it('Claude の会話には出さない', () => {
    const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} endedLine={null} /></ActionRoot>);
    expect(container.querySelector('.ended-line')).toBeNull();
    expect(screen.queryByText(/opencode を終了しました/)).toBeNull();
  });
  describe('動き', () => {
    let restore: (() => void) | null = null;
    let animations: { el: Element; frames: Keyframe[] }[] = [];
    beforeEach(() => {
      restore = fakeMotionTokens(undefined, { everywhere: true });
      animations = [];
      (HTMLElement.prototype as unknown as { getAnimations: unknown }).getAnimations = () => [];
      (HTMLElement.prototype as unknown as { animate: unknown }).animate = function (this: Element, frames: Keyframe[]) {
        animations.push({ el: this, frames });
        return { finished: new Promise<void>(() => {}), cancel: vi.fn() };
      };
    });
    afterEach(() => {
      restore?.(); restore = null;
      delete (HTMLElement.prototype as unknown as { animate?: unknown }).animate;
      delete (HTMLElement.prototype as unknown as { getAnimations?: unknown }).getAnimations;
    });
    const lineAnims = (c: HTMLElement) => animations.filter((a) => a.el === c.querySelector('.ended-line'));
    it('終わった会話を開いたときは動かさない', () => {
      const { container } = render(<ActionRoot onAction={() => {}}><SS {...base} endedLine="opencode" /></ActionRoot>);
      expect(lineAnims(container)).toEqual([]);
    });
    it('見ている間に終わったら、1 行を高さ 0 から伸ばして入れる（growIn）', () => {
      const ui = (p: SessionProps) => <ActionRoot onAction={() => {}}><TerminalHostContext.Provider value={host}><SS {...p} /></TerminalHostContext.Provider></ActionRoot>;
      const { container, rerender } = render(ui({ ...running, endedLine: null }));
      rerender(ui({ ...base, endedLine: 'opencode' }));
      expect(lineAnims(container).map((a) => a.frames[0])).toEqual([expect.objectContaining({ height: '0px', opacity: 0 })]);
    });
  });
});
describe('Paused の会話の今すぐ試す', () => {
  const TN = (props: SessionProps & { tryNow: { device: string | null; phase: 'sending' | 'sent' | 'failed' | null } }) => <SessionScreen {...props} actions={sessionActions(props, ja)} />;
  it('ほかの PC で再開するときは、行き先の PC のバッジをボタンの左に付け、押すと session.tryNow を送る', () => {
    const onAction = vi.fn();
    const { container } = render(<ActionRoot onAction={onAction}><TN {...base} tryNow={{ device: 'Windows', phase: null }} /></ActionRoot>);
    const unit = container.querySelector('.page-head .primary-unit');
    expect(unit?.querySelector('.try-device')?.textContent).toBe('Windows');
    fireEvent.click(screen.getByRole('button', { name: /今すぐ試す/ }));
    expect(onAction).toHaveBeenCalledWith({ type: 'session.tryNow', id: base.id });
  });
  it('この PC で再開するときは、バッジを付けない', () => {
    const { container } = render(<ActionRoot onAction={() => {}}><TN {...base} tryNow={{ device: null, phase: null }} /></ActionRoot>);
    expect(container.querySelector('.try-device')).toBeNull();
    expect(screen.getByRole('button', { name: /今すぐ試す/ })).toBeTruthy();
  });
  it('送信中は回る印を出し、押しても送らない', () => {
    const onAction = vi.fn();
    const { container } = render(<ActionRoot onAction={onAction}><TN {...base} tryNow={{ device: 'Windows', phase: 'sending' }} /></ActionRoot>);
    expect(container.querySelector('.primary-unit .btn-spin')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /送信中/ }));
    expect(onAction).not.toHaveBeenCalled();
  });
});
