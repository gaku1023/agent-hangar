// セッション画面 C の部品の試験用の例（試作は docs/superpowers/specs/2026-10-09-session-screen/options.html の C）。
// 値はすべて作り物で、試作の web-shop のセッションに合わせてある。primitives.tsx の ?only=session から使う。
import type { CSSProperties } from 'react';
import { translator, type LiveAgentDto, type SessionDto, type StepCell, type TranscriptEvent } from '@agent-hangar/shared';
import { presentNowCard, type CardInput, type NowCardProps } from '../src/presenters/live.ts';
import type { ArtifactCardProps } from '../src/presenters/project.ts';
import { presentLeadCard, presentSessionBadges, type LeadCardProps, type TurnRowProps } from '../src/presenters/session.ts';
import { EndedFacts } from '../src/views/EndedFacts.tsx';
import { SummaryCard } from '../src/views/SummaryCard.tsx';
import { NowCard } from '../src/views/NowCard.tsx';
import { PageHeading } from '../src/views/PageHeading.tsx';
import { InfoPopover } from '../src/views/primitives/Popover.tsx';
import { StatusDot } from '../src/views/primitives/StatusDot.tsx';
import { Icon } from '../src/views/primitives/Icon.tsx';
import { SessionBadges } from '../src/views/SessionBadges.tsx';
import { TocPane, TocToggle } from '../src/views/TocPane.tsx';
import { TurnIndex } from '../src/views/TurnIndex.tsx';

const ja = translator('ja');
const NOW = Date.UTC(2026, 9, 9, 3, 0, 0);
const DAY = 86_400_000;

let seq = 0;
const call = (name: string, input: unknown): TranscriptEvent => ({ kind: 'tool_call', seq: seq++, ts: 0, toolId: `t${seq}`, name, input, summary: name });
const res = (c: TranscriptEvent): TranscriptEvent => ({ kind: 'tool_result', seq: seq++, toolId: (c as { toolId: string }).toolId, text: '', isError: false });
const agent = (p: Partial<LiveAgentDto>): LiveAgentDto => ({ agentId: 'a', title: '担当', state: 'running', startedAt: NOW - 120_000, lastAt: NOW - 60_000, last: null, report: null, endNote: null, linked: true, ...p });
const artifact = (id: string, title: string, when: string, canOpenEditor = false): ArtifactCardProps => ({ id, title, description: null, icon: 'document', url: 'https://example.invalid', lastPublished: when, versionCount: 1, canOpenEditor });

/** 試作の「入力待ち」の例。読んだ 2 回と、答えを待っている問い。 */
function waitingEvents(): TranscriptEvent[] {
  seq = 0;
  const r1 = call('Read', { file_path: '/code/web-shop/src/checkout/form.ts' });
  const r2 = call('Read', { file_path: '/code/web-shop/src/checkout/form.test.ts' });
  return [{ kind: 'user', seq: seq++, text: '決済フォームの入力の検証を、サーバ側にも足して' }, r1, res(r1), r2, res(r2), call('AskUserQuestion', { questions: [] })];
}
/** 作業中の例。直近の 3 回を超える呼び出しと、サブエージェント 3 本と、アーティファクト 2 件。 */
function busyEvents(): TranscriptEvent[] {
  seq = 0;
  const out: TranscriptEvent[] = [{ kind: 'user', seq: seq++, text: 'カード番号の検証を Luhn に' }];
  const step = (name: string, input: unknown, open = false) => { const c = call(name, input); out.push(c); if (!open) out.push(res(c)); };
  step('Read', { file_path: '/code/web-shop/src/checkout/card.ts' });
  step('Grep', { pattern: 'luhn' });
  step('Edit', { file_path: '/code/web-shop/src/checkout/card.ts', old_string: 'a', new_string: 'b' });
  step('Write', { file_path: '/code/web-shop/src/checkout/luhn.ts', content: 'x' });
  step('Bash', { command: 'npm test -- card', description: 'カードの検証のテストを走らせる' });
  step('Edit', { file_path: '/code/web-shop/src/checkout/card.test.ts', old_string: 'a', new_string: 'b' }, true);
  return out;
}

const base = (p: Partial<CardInput>): CardInput => ({
  digest: { sessionId: 's1', turnStartSeq: 0, intent: null, agents: [] }, events: [], turnFrom: 0, live: 'busy', activity: null, now: NOW, viewingAgent: false, clock: () => '10:01', idleFor: '3 分',
  waited: '4 分', artifacts: [], ...p,
});
const intent = { text: 'フォームの検証をサーバ側へ揃える', at: 0, stepsSince: 3, inThisTurn: true };

export const CARD_CASES: { id: string; title: string; card: NowCardProps }[] = [
  { id: 'waiting', title: '入力待ち（試作 C の実行中）', card: presentNowCard(base({
    live: 'waiting', activity: { tool: 'AskUserQuestion', summary: 'q', question: '既存のテストを書き換えてよいですか？' }, events: waitingEvents(), turnFrom: 0,
    digest: { sessionId: 's1', turnStartSeq: 0, intent, agents: [agent({ agentId: 'a1', title: 'テストの一覧を集める', state: 'done', report: 'checkout/ の 12 件を列挙した' })] },
    artifacts: [artifact('a1', '検証の仕様', '12 分前')],
  }), ja) },
  { id: 'busy', title: '作業中（呼び出しが 3 つを超える。サブエージェントが動いている）', card: presentNowCard(base({
    events: busyEvents(), turnFrom: 0,
    digest: { sessionId: 's1', turnStartSeq: 0, intent: { ...intent, text: 'カード番号の検証を Luhn のアルゴリズムにする', stepsSince: 6 }, agents: [
      agent({ agentId: 'a1', title: '型を直す', last: { text: 'form.ts の型を読んだ', mono: false, kind: 'read', isError: false } }),
      agent({ agentId: 'a2', title: 'テストの一覧を集める', state: 'done', report: 'checkout/ の 12 件を列挙した' }),
      agent({ agentId: 'a3', title: 'lint を通す', state: 'error', report: 'eslint が見つからない' }),
    ] },
    artifacts: [artifact('a1', '検証の仕様', '12 分前', true), artifact('a2', '計測の結果', '3 日前')],
  }), ja) },
  { id: 'aside', title: '裏だけ動いている（メイン会話は入力を受け付けている）', card: presentNowCard(base({
    aside: { shell: false, agents: 2 }, digest: { sessionId: 's1', turnStartSeq: 0, intent: null, agents: [agent({ agentId: 'a1', title: '型を直す' }), agent({ agentId: 'a2', title: 'テストを書く' })] },
  }), ja) },
  { id: 'idle', title: 'アイドルで、意図もツール呼び出しも無い', card: presentNowCard(base({ live: 'idle', events: [], digest: { sessionId: 's1', turnStartSeq: 0, intent: null, agents: [] } }), ja) },
  { id: 'permission', title: '許可待ち（試作 stop-reason-proto の N1）', card: presentNowCard(base({
    live: 'waiting', activity: null, events: waitingEvents(), turnFrom: 0, reason: 'permission',
    permission: { tool: 'Bash', input: 'rm -rf ./build/cache && npm run build -- --filter checkout', description: '古いキャッシュを消してから書き出し直す' },
  }), ja) },
  { id: 'limit', title: '使用制限（自動で続く）', card: presentNowCard(base({
    live: 'idle', events: [], reason: 'limit', limit: { kind: 'five_hour', resetsAt: NOW + 8 * 60_000, auto: true, reset: false },
  }), ja) },
  { id: 'reset', title: 'リセット済み（自動で続かなかった）', card: presentNowCard(base({
    live: 'idle', events: [], reason: 'reset', limit: { kind: 'five_hour', resetsAt: NOW - 5 * 60_000, auto: false, reset: true },
  }), ja) },
  { id: 'long', title: '意図が長い（切らずに折り返して全文を出す）', card: presentNowCard(base({
    events: busyEvents(), turnFrom: 0,
    digest: { sessionId: 's1', turnStartSeq: 0, intent: { ...intent, text: '決済フォームの入力の検証をサーバ側にも足すため、まずクライアント側の検証の一覧と既存のテストを読み、どの検証を共通の関数へ揃えられるかを確かめる。' }, agents: [] },
  }), ja) },
];

const session = (p: Partial<SessionDto> = {}): SessionDto => ({
  id: 's7', provider: 'claude-code', providerSessionId: 'u7', projectId: 'p1', name: '画像の遅延読み込み', cwd: '/code/web-shop', firstPrompt: null, aiTitle: null, startedAt: NOW - 3 * DAY - 3 * 3_600_000, lastActivityAt: NOW - 3 * DAY, lastTurnAt: null, 
  hasTranscript: true, live: null,
  summary: { title: 't', oneLiner: 'o', body: '商品一覧の画像を IntersectionObserver で遅延読み込みにし、LCP を 3.1 秒から 1.8 秒に縮めて PR #88 をマージした。先頭の 4 枚は即時に読む。枠の高さは固定にすると決めた（ターン 6）。', state: 'done', nextSteps: ['詳細のページの画像にも同じ部品を使う'], source: 'post_hoc', sourceId: 'lmstudio', sourceModel: 'qwen3-8b', basedOnTurns: 11, updatedAt: NOW - 2 * DAY - 6 * 3_600_000 },
  stats: { turns: 11, model: 'claude-sonnet-4-5', effort: null, filesChanged: 5, prUrl: 'https://example.invalid/o/r/pull/88', inputTokens: 12_000, outputTokens: 8_000, contextPercent: null, costUsd: 0.42 },
  fromScratch: false, lock: null, remoteOnly: false, transcriptMtime: null, activity: null,
  state: { status: 'done', note: null, returnOn: null, returnTime: null, setBy: 'user', setAt: NOW - 3 * DAY, candidate: null }, parked: false, stoppedByStatus: false, woke: false, liveAside: null, liveNoTurn: false, waitingFor: null, permission: null, limit: null, interrupted: null, overlap: null, newerElsewhere: false, takenOver: null, fromPhone: null, pinnedAt: null, mutedAt: null, snoozedAt: null, hiddenAt: null, unread: null, spawnedBy: null, spawnPeer: null, lastDevice: null, ...p,
});
const leadInput = (p: Partial<Parameters<typeof presentLeadCard>[0]> = {}) => ({
  session: session(), now: NOW, gone: false, summaryPending: false, summaryError: null, artifacts: [artifact('a1', '計測の結果', '3 日前')],
  files: [{ path: '/code/web-shop/src/components/ProductImage.tsx', edits: 5, agentId: null }, { path: '/code/web-shop/src/pages/products.tsx', edits: 2, agentId: null }, { path: '/code/web-shop/src/components/ProductImage.test.tsx', edits: 1, agentId: null }, { path: '/code/web-shop/src/lib/observer.ts', edits: 1, agentId: 'a1' }, { path: '/code/web-shop/README.md', edits: 1, agentId: 'a1' }],
  windowFiles: [
    { path: '/code/web-shop/src/components/ProductImage.tsx', dir: '', base: '', added: 52, removed: 18, created: false },
    { path: '/code/web-shop/src/pages/products.tsx', dir: '', base: '', added: 6, removed: 2, created: false },
    { path: '/code/web-shop/src/components/ProductImage.test.tsx', dir: '', base: '', added: 40, removed: 0, created: true },
  ],
  ...p,
});
export const LEAD_CASES: { id: string; title: string; lead: LeadCardProps }[] = [
  { id: 'done', title: 'Done（試作 C の終わった後）', lead: presentLeadCard(leadInput(), ja) },
  { id: 'stopped', title: 'Paused にしたので止めた。ノートは空。要約は作成中', lead: presentLeadCard(leadInput({
    session: session({ stoppedByStatus: true, woke: false, state: { status: 'paused', note: null, returnOn: '2026-10-12', returnTime: null, setBy: 'user', setAt: NOW - DAY, candidate: null }, stats: { ...session().stats, prUrl: null } }), summaryPending: true, artifacts: [], files: [], windowFiles: [],
  }), ja) },
  { id: 'gone', title: '本文が消えた会話（要約のみ）', lead: presentLeadCard(leadInput({ gone: true, session: session({ hasTranscript: false }), files: null, windowFiles: [] }), ja) },
];

const turnList: [string, string, number, string][] = [
  ['08:52', '決済フォームの構成を読んで要点をまとめて', 3, 'rrr'], ['08:58', 'クライアント側の検証の一覧を出して', 2, 'rr'], ['09:06', '金額の上限の検証を足して', 4, 'rrew'],
  ['09:14', 'form.ts を読んで要点を', 1, 'r'], ['09:21', 'バリデーションの順を直して', 5, 'rewwe'], ['09:33', 'エラー文を i18n の鍵にして', 6, 'rrwwwe'],
  ['09:41', 'テストを通して', 7, 'eeefeee'], ['09:52', 'カード番号の検証を Luhn に', 4, 'rwwe'], ['10:01', '決済フォームの入力の検証を、サーバ側にも足して', 3, 'rr'],
];
const CELL: Record<string, StepCell> = { r: 'read', w: 'write', e: 'run', g: 'git', f: 'fail' };
const turnRows: TurnRowProps[] = turnList.map(([when, text, tools, band], n) => ({ seq: n + 1, when, text, head: text.slice(0, 20), tools, open: false, band: [...band].map((k) => CELL[k]!) }));

const frame: CSSProperties = { width: 1032, padding: 16, borderRadius: 12, background: 'var(--bg)', boxShadow: '0 0 0 1px rgba(30, 40, 90, 0.14)' };
const termStyle: CSSProperties = { flex: 1, minHeight: 0, borderRadius: 'var(--r-lg)', background: 'var(--term-bg)', color: 'var(--term-fg)', padding: '14px 16px', font: '12px/1.6 var(--font-mono)', whiteSpace: 'pre', overflow: 'hidden', boxShadow: 'var(--term-lift)' };
const tab: CSSProperties = { display: 'inline-flex', alignItems: 'center', height: 28, padding: '0 12px', borderRadius: 'var(--r) var(--r) 0 0', background: 'var(--term-bg)', color: 'var(--term-fg)' };

/** 見出しの行。ロックのラベル、要約の 1 文、主の操作、(i)。 */
function Heading(props: { badges: ReturnType<typeof presentSessionBadges>; live: 'waiting' | null; name: string; oneLiner: string; primary: string }) {
  return (
    <PageHeading title={props.name} parent={{ label: 'web-shop', route: { name: 'projects' } }} lead={<StatusDot status={props.live} />} titleClassName="session-name" rowClassName="session-hero">
      <SessionBadges badges={props.badges} />
      <span className="session-oneliner">{props.oneLiner}</span>
      <button type="button" className="btn btn-primary"><Icon name="openEditor" /><span className="btn-label">{props.primary}</span></button>
      <InfoPopover rows={[{ name: 'モデル', value: 'opus', mono: true }, { name: '権限モード', value: 'Accept edits', mono: true }, { name: '開始', value: '今日 08:52', mono: true }]} />
    </PageHeading>
  );
}

const TERM = ['> 決済フォームの入力の検証を、サーバ側にも足して', '● サーバ側の検証を追加します。既存のフォームのテストが前提を変えるので、先に確認します。', '● Read(src/checkout/form.ts)', '  ⎿  Read 142 lines', '● AskUserQuestion', '  既存のテストを書き換えてよいですか？', '  ❯ 1. はい、書き換える', '    2. 新しいテストを足す'].join('\n');

/** 実行中の画面に近い並び：見出し、タブ、ターミナル、右の列（現在のカードと目次）。 */
function LiveMock(props: { card: NowCardProps }) {
  return (
    <div style={frame} id="mock-live">
      <Heading badges={[]} live="waiting" name="決済フォームの検証を直す" oneLiner="入力の検証をサーバ側へ寄せ、フォームのテストを更新中" primary="VS Code で開く" />
      {/* 実物と同じく、タブの列を本体の 1 行目に入れ、右の列はその行から始める（頭の行の右端に折りたたむボタン）。 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 240px', gridTemplateRows: '28px minmax(0, 1fr)', columnGap: 8, height: 548, marginTop: 8 }}>
        <div style={{ display: 'flex', alignItems: 'flex-end', gridColumn: 1, gridRow: 1 }}><span style={tab}>Claude</span></div>
        <div style={{ ...termStyle, gridColumn: 1, gridRow: 2 }}>{TERM}</div>
        <div className="toc-slot" style={{ gridColumn: 2, gridRow: '1 / -1' }}><div className="toc-slot-inner">
          <div className="toc-slot-head"><kbd className="mono">⌘J</kbd><TocToggle open /></div>
          <NowCard sessionId="s1" {...props.card} />
          <TocPane>
            <TurnIndex sessionId="s1" runId={null} rows={turnRows} complete openItems={[]} turnJump={null} hasMore={false} loading={false} count={{ n: turnRows.length, plus: false }} agentId={null} />
          </TocPane>
        </div></div>
      </div>
    </div>
  );
}

/** 終わった後の画面に近い並び：見出しと事実の 1 行、本文、右の要約のカードと目次。 */
function EndedMock(props: { lead: LeadCardProps }) {
  const s = session();
  return (
    <div style={frame} id="mock-ended">
      <Heading badges={presentSessionBadges(s, NOW, ja)} live={null} name={s.name ?? ''} oneLiner="IntersectionObserver で置き換え、PR #88 をマージ" primary="再開" />
      <EndedFacts sessionId="s7" {...props.lead} />
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 240px', gap: 8, height: 560, marginTop: 12 }}>
        <section className="tr-sheet" style={{ minWidth: 0, padding: '8px 12px', borderRadius: 'var(--r-lg)', background: 'var(--surface)', boxShadow: 'var(--surface-shadow)', overflow: 'hidden' }} />
        <div className="toc-slot-inner">
        <SummaryCard sessionId="s7" {...props.lead} />
        <TocPane>
          <TurnIndex sessionId="s7" runId={null} rows={turnRows.map((r) => ({ ...r, open: r.seq === 6 }))} complete openItems={[]} turnJump={null} hasMore={false} loading={false} count={{ n: turnRows.length, plus: false }} agentId={null} trail={<TocToggle open />} />
        </TocPane>
        </div>
      </div>
    </div>
  );
}

const lockedSession = (p: Partial<SessionDto>) => presentSessionBadges(session(p), NOW, ja);

/** ?only=session で出すページ。 */
export function SessionCases() {
  const box: CSSProperties = { padding: '16px 20px', borderRadius: 14, background: 'var(--surface)', boxShadow: 'var(--surface-shadow)' };
  const h2: CSSProperties = { margin: '0 0 8px', fontSize: 'var(--fs)' };
  return (
    <div style={{ width: 1100, margin: '0 auto', padding: 24, display: 'flex', flexDirection: 'column', gap: 20 }}>
      <h1 style={{ margin: 0, fontSize: 'var(--fs-lg)' }}>セッション画面の部品</h1>
      <section style={box}><h2 style={h2}>実行中の並び（見出し、タブ、ターミナル、右の列の現在のカードと目次）</h2><LiveMock card={CARD_CASES[0]!.card} /></section>
      <section style={box}>
        <h2 style={h2}>現在のカード（右の列の 240px）</h2>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'flex-start' }}>
          {CARD_CASES.map((c) => (
            <div key={c.id} id={`card-${c.id}`} style={{ width: 240 }}><p style={{ margin: '0 0 6px', fontSize: 'var(--fs-xs)', color: 'var(--ink-3)' }}>{c.title}</p><NowCard sessionId="s1" {...c.card} /></div>
          ))}
        </div>
      </section>
      <section style={box}><h2 style={h2}>終わった後の並び（見出しと事実の 1 行、要約のカード、目次）</h2><EndedMock lead={LEAD_CASES[0]!.lead} /></section>
      {LEAD_CASES.map((c) => (
        <section key={c.id} style={box}><h2 style={h2}>事実の 1 行と要約のカード：{c.title}</h2><div id={`lead-${c.id}`} style={{ width: 760, background: 'var(--surface)' }}><EndedFacts sessionId="s7" {...c.lead} /><div style={{ width: 240, marginTop: 12 }}><SummaryCard sessionId="s7" {...c.lead} /></div></div></section>
      ))}
      <section style={box}>
        <h2 style={h2}>見出しの名前の横のラベル</h2>
        <div id="badges" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <SessionBadges badges={lockedSession({ lock: { deviceId: 'd2', deviceName: 'office-pc', runId: 'r9', heartbeatAt: NOW - 5 * 60_000, stale: false } })} />
          <SessionBadges badges={lockedSession({ lock: { deviceId: 'd2', deviceName: 'office-pc', runId: 'r9', heartbeatAt: NOW - 3_600_000, stale: true } })} />
          <SessionBadges badges={lockedSession({ remoteOnly: true })} />
        </div>
      </section>
    </div>
  );
}
