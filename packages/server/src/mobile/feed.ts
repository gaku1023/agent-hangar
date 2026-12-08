import { AGENT_KINDS, addDays, PEER_CHAT_AGENT_PROVIDERS, clampText, isQuietStatus, isRemoteControlUrl, localDate, PRIMARY_ACCOUNT_ID, type Language, type LiveSessionDto, type MobileAccount, type MobileApproval, type MobileLaunchApproval, type MobileAgent, type MobileCaps, type MobileDoneItem, type MobileFeed, type MobileLiveItem, type MobileProject, type MobileReturnItem, type MobileUsage, type UsageDto } from '@agent-hangar/shared';
import type { AgentKind } from '../agent/types.ts';
import { waitingOf } from '../agent/waiting.ts';
import type { Account } from '../config/accounts.ts';
import { accountOfSession, displayName } from '../db/queries.ts';
import type { Db } from '../db/open.ts';
import { turnStart } from '../live/digest.ts';
import { latestIntent } from '../live/intents.ts';
import { getSessionState, isSessionSilenced } from '../sessions/states.ts';

/** 今のターンで書かれた意図（live/digest.ts の inThisTurn と同じ決め方）。無ければ null。 */
function currentIntent(db: Db, sessionId: string): string | null {
  const it = latestIntent(db, sessionId);
  if (!it) return null;
  const start = turnStart(db, sessionId);
  return start?.ts == null || it.at >= start.ts ? it.text : null;
}

/** Done を受信箱に残す長さ。「今日」の絞り込みはスマホが自分の日付でするので、PC は少し広めに入れる。 */
export const DONE_WINDOW_MS = 36 * 3_600_000;

export type FeedSources = {
  db: Db;
  deviceId: string;
  deviceName: string;
  live: LiveSessionDto[];
  accounts: Account[];
  usageOf: (accountId: string) => UsageDto | null;
  now: number;
  /** 待ちの文の言語。省略は既定（日本語）。 */
  language?: Language;
  /** 「明日」を決める暦のタイムゾーン（IANA 名）。省略すると、この PC の暦。 */
  tz?: string;
  /** 設定の「opencode を有効にする」。真のときだけ caps.agents に opencode を載せる。省略は切。 */
  opencodeEnabled?: boolean;
  /** 設定の「Codex を有効にする」。真のときだけ caps.agents に codex を載せる。省略は切。 */
  codexEnabled?: boolean;
  /**
   * スマホの会話のページに答えられるか（互換の版 13）。null や省略は答えない（caps.chat を載せない）。
   * input は設定 phoneChatAccept。
   */
  chat?: { input: boolean; images?: boolean } | null;
  /** 設定 phoneLaunchAccept。偽のときだけ caps.launch: false を載せる。省略は受ける。 */
  acceptsLaunch?: boolean;
  /** 利用者の答えを待っている削除の依頼（sessions/deleteApprovals.ts）。無ければ載せない。 */
  approvals?: MobileApproval[];
  /** 利用者の答えを待っている MCP の起動（sessions/launchApprovals.ts、mobile/launchApprovals.ts で作る）。無ければ載せない。 */
  launchApprovals?: MobileLaunchApproval[];
};

type SessionRow = {
  id: string;
  provider: AgentKind;
  project_id: string | null;
  project_name: string | null;
  custom_title: string | null;
  note_name: string | null;
  ai_title: string | null;
  first_prompt: string | null;
};
type LastRun = { id: string; device_id: string; started_at: number; ended_at: number | null };

// session_notes と projects は主キーで引く。sessions は (provider, provider_session_id) の一意索引か主キーで引く。
const SESSION_COLS = `s.id, s.provider, s.project_id, p.name project_name, s.custom_title, n.name note_name, s.ai_title, s.first_prompt
  from sessions s
  left join projects p on p.id = s.project_id and p.deleted_at is null
  left join session_notes n on n.session_id = s.id and n.deleted_at is null`;

/** 会話の最後の run。runs_session_started（session_id, started_at）の索引で 1 行だけ引く。 */
function lastRunOf(db: Db, sessionId: string): LastRun | null {
  return (db.prepare('select id, device_id, started_at, ended_at from runs where session_id = ? and deleted_at is null order by started_at desc, id desc limit 1').get(sessionId) as LastRun | undefined) ?? null;
}

function titleOf(s: SessionRow, live?: LiveSessionDto): string {
  return displayName({ custom_title: s.custom_title, name: s.note_name, ai_title: s.ai_title, first_prompt: s.first_prompt }, live) ?? '';
}

/** tz の暦の日付（YYYY-MM-DD）。tz が無ければこの PC の暦。 */
function dateIn(now: number, tz: string | undefined): string {
  if (!tz) return localDate(now);
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/**
 * Remote Control の URL（mobile/remoteUrl.ts が画面から読み取ったもの）。今の run の起動より後に読み取ったものだけを使う。
 * 前の run の URL は、その claude が終わった今はつながらない。claude.ai のものでなければ出さない。
 */
function rcUrlOf(db: Db, sessionId: string, runStartedAt: number): string | null {
  const row = db.prepare('select url from run_remote_urls where session_id = ? and at >= ?').get(sessionId, runStartedAt) as { url: string } | undefined;
  return row && isRemoteControlUrl(row.url) ? row.url : null;
}

/**
 * この PC に場所のあるプロジェクトごとの、最後の run の開始時刻。1 回の集計で引く。
 * project_roots（小さい表）から、sessions_project（project_id）と runs_session_started（session_id, started_at）の索引で辿る。
 * cross join で辿る順を固定する。並べ替えのために sessions を索引ごと全部なめる計画を選ばせない。
 */
export const LAST_USED_SQL = `select s.project_id id, max(r.started_at) at
  from project_roots pr
  cross join sessions s on s.project_id = pr.project_id and s.deleted_at is null
  cross join runs r on r.session_id = s.id and r.deleted_at is null
  where pr.device_id = ? and pr.deleted_at is null and pr.resolved = 1
  group by s.project_id`;

/** この版の hangar ができること。スマホは、これの無い（rc.1 の）PC に画像、effort、候補を出さない。 */
export const FEED_CAPS: MobileCaps = { asks: true, images: true, effort: true, launchExtras: true };

/**
 * この PC のできること。設定で opencode か Codex を有効にしているときだけ agents を載せる（どちらも切なら今までと同じ形）。
 * agents は Claude Code と有効なエージェントを AGENT_KINDS の並びで入れる。
 * 古い PC は依頼の agent を断らずに Claude を起動してしまうので、スマホは agents にそのエージェントのある PC にだけ、そのエージェントの依頼を出す。
 */
export function feedCaps(opencodeEnabled: boolean, codexEnabled = false, chat: { input: boolean; images?: boolean } | null = null): MobileCaps {
  // 会話のページで受ける provider も添える（スマホは、ここに無い provider の行をページに入れない）。stop は停止の頼みを読む版の印。
  // images は、会話の送信に添えた画像を受ける印（Worker が版 14 のときだけ）。
  const base: MobileCaps = chat ? { ...FEED_CAPS, chat: { input: chat.input, agents: [...PEER_CHAT_AGENT_PROVIDERS], stop: true, ...(chat.images ? { images: true } : {}) } } : FEED_CAPS;
  if (!opencodeEnabled && !codexEnabled) return base;
  return { ...base, agents: AGENT_KINDS.filter((k) => k === 'claude-code' || (k === 'opencode' && opencodeEnabled) || (k === 'codex' && codexEnabled)) };
}

/** 行に付けるエージェントの印。Claude の行には付けない（欄ごと省く）。 */
const agentOf = (provider: AgentKind): { agent?: MobileAgent } => (provider === 'claude-code' ? {} : { agent: provider });

/** 使用量に載せるモデルの ID の上限（字数）。 */
const USAGE_MODEL_MAX = 60;

/**
 * 実行中の opencode と Codex の行の使用量。session_live_stats（主キーで引く）の使ったコンテキストが無ければ付けない。
 * ctx はモデルの上限（context_size）に対する割合を 0 から 100 の整数に丸めたもの。上限が分からなければ null。
 */
function usageOf(db: Db, providerSessionId: string): MobileUsage | null {
  const r = db.prepare('select model, context_used, context_size, cost_usd from session_live_stats where provider_session_id = ?').get(providerSessionId) as
    { model: string | null; context_used: number | null; context_size: number | null; cost_usd: number | null } | undefined;
  if (!r || r.context_used === null || r.context_used < 0) return null;
  const ctx = r.context_size !== null && r.context_size > 0 ? Math.min(100, Math.max(0, Math.round((r.context_used / r.context_size) * 100))) : null;
  return { ctx, tokens: r.context_used, cost: r.cost_usd, model: clampText(r.model, USAGE_MODEL_MAX) ?? '' };
}

/** 会話の名前（受信箱の題と同じ決め方）。会話が無い、消してあるときは null。未読の通知の題に使う。 */
export function sessionTitleOf(db: Db, sessionId: string): string | null {
  return sessionNoticeOf(db, sessionId)?.title ?? null;
}

/** 会話の名前とプロジェクトの名前。スマホの通知の題と本文の 2 行目に使う。会話が無い、消してあるときは null。 */
export function sessionNoticeOf(db: Db, sessionId: string): { title: string; project: string } | null {
  const s = db.prepare(`select ${SESSION_COLS} where s.id = ? and s.deleted_at is null`).get(sessionId) as SessionRow | undefined;
  return s ? { title: titleOf(s) || s.project_name || '', project: s.project_name ?? '' } : null;
}

/**
 * 受信箱の素を、この PC の DB と実行中の状態から組む。純粋な関数で、同じ入力からは同じ JSON になる。
 * 引くのは索引のある列だけで、events のような大きい表は読まない。本文は、許可でない待ちの会話の末尾の数件だけを読む（agent/waiting.ts の answered）。
 * session_states には status の索引が無いが、行は状態を付けた会話だけで小さい。
 * 実行中の一覧は、どのエージェントの行も同じ形で受ける（opencode の行は agent が付く）。会話は provider と provider_session_id の組で引く。
 */
export function buildMobileFeed(src: FeedSources): MobileFeed {
  const { db, deviceId, now } = src;
  // アカウントは Claude Code だけのもの。ほかのエージェントの行は空にし、スマホにアカウントのチップを出させない。
  const accountOf = (s: SessionRow): string => (s.provider === 'claude-code' ? (accountOfSession(db, s.id, deviceId) ?? PRIMARY_ACCOUNT_ID) : '');

  // live: 登録の会話から、sessions と最後の run を索引で引いて、この PC で終わっていない run のものだけ残す。
  const liveItems: MobileLiveItem[] = [];
  const liveIds = new Set<string>();
  for (const l of src.live) {
    const s = db.prepare(`select ${SESSION_COLS} where s.provider = ? and s.provider_session_id = ? and s.deleted_at is null`).get(l.agent ?? 'claude-code', l.sessionId) as SessionRow | undefined;
    if (!s || liveIds.has(s.id)) continue;
    const r = lastRunOf(db, s.id);
    if (!r || r.device_id !== deviceId || r.ended_at !== null) continue;
    // 本体が入力を受け付けていて裏だけが動いているもの（aside）は、作業中ではなくアイドルとして送る（デスクトップのホームの working と同じ）。
    const resting = l.status === 'idle' || (l.status === 'busy' && !!l.aside);
    // Done・Archived・Paused を付けて休んでいる会話は、実行中に出さない（デスクトップの sessionPhaseOf で paused・done になるもの）。
    // liveIds に入れないので、Paused は戻りの日が来ていれば returns、Done は done の側に載る。
    if (resting && isQuietStatus(getSessionState(db, s.id)?.status)) continue;
    liveIds.add(s.id);
    const usage = s.provider === 'opencode' || s.provider === 'codex' ? usageOf(db, l.sessionId) : null;
    // ミュートした会話（静かな会話）は要対応に入れない。スマホへの通知は要対応に新しく入った会話から出るためである（publisher.ts）。
    const status = (l.status === 'waiting' && isSessionSilenced(db, s.id)) || resting ? 'idle' : l.status;
    liveItems.push({
      sessionId: s.id,
      projectId: s.project_id,
      projectName: s.project_name ?? '',
      title: titleOf(s, l),
      accountId: accountOf(s),
      status,
      statusAt: l.statusAt ?? r.started_at,
      startedAt: r.started_at,
      waiting: waitingOf(db, s.id, l, src.language),
      // 意図は作業中の間の、今のターンのものだけを送る。前のターンの意図は、いまの作業を言っていない（デスクトップのホームと同じ）。
      intent: status === 'busy' ? clampText(currentIntent(db, s.id)) : null,
      // Remote Control は Claude だけのもの。ほかのエージェントの行は claude.ai へつながない。
      rcUrl: s.provider === 'claude-code' ? rcUrlOf(db, s.id, r.started_at) : null,
      ...agentOf(s.provider),
      ...(usage ? { usage } : {}),
    });
  }
  liveItems.sort((a, b) => b.statusAt - a.statusAt || a.sessionId.localeCompare(b.sessionId));

  // returns と done: 状態を付けた会話を引き、最後の run がこの PC のものだけ残す。
  const tomorrow = addDays(dateIn(now, src.tz), 1);
  const pausedRows = db
    .prepare("select session_id, return_on, return_time from session_states where deleted_at is null and status = 'paused' and return_on is not null and return_on <= ?")
    .all(tomorrow) as { session_id: string; return_on: string; return_time: string | null }[];
  const doneRows = db
    .prepare("select session_id, set_at from session_states where deleted_at is null and status = 'done' and set_at >= ?")
    .all(now - DONE_WINDOW_MS) as { session_id: string; set_at: number }[];

  const mine = (sessionId: string): SessionRow | null => {
    if (liveIds.has(sessionId)) return null;
    const s = db.prepare(`select ${SESSION_COLS} where s.id = ? and s.deleted_at is null`).get(sessionId) as SessionRow | undefined;
    if (!s) return null;
    return lastRunOf(db, s.id)?.device_id === deviceId ? s : null;
  };

  const returns: MobileReturnItem[] = [];
  for (const r of pausedRows) {
    const s = mine(r.session_id);
    if (s) returns.push({ sessionId: s.id, projectName: s.project_name ?? '', title: titleOf(s), accountId: accountOf(s), returnOn: r.return_on, returnTime: r.return_time, ...agentOf(s.provider) });
  }
  const key = (r: MobileReturnItem): string => `${r.returnOn} ${r.returnTime ?? ''}`;
  returns.sort((a, b) => key(b).localeCompare(key(a)) || a.sessionId.localeCompare(b.sessionId));

  const done: MobileDoneItem[] = [];
  for (const r of doneRows) {
    const s = mine(r.session_id);
    if (!s) continue;
    const sum = db.prepare('select one_liner from session_summaries where session_id = ? and deleted_at is null').get(s.id) as { one_liner: string } | undefined;
    done.push({ sessionId: s.id, projectName: s.project_name ?? '', title: titleOf(s), oneLiner: clampText(sum?.one_liner), doneAt: r.set_at, ...agentOf(s.provider) });
  }
  done.sort((a, b) => b.doneAt - a.doneAt || a.sessionId.localeCompare(b.sessionId));

  // projects: この PC に場所のある（未解決でない）プロジェクト。project_roots は小さい表で、device_id の索引は無い。
  const projectRows = db
    .prepare('select p.id, p.name from project_roots r join projects p on p.id = r.project_id where r.device_id = ? and r.deleted_at is null and r.resolved = 1 and p.deleted_at is null and p.is_scratch = 0')
    .all(deviceId) as { id: string; name: string }[];
  const lastUsed = new Map((db.prepare(LAST_USED_SQL).all(deviceId) as { id: string; at: number }[]).map((r) => [r.id, r.at]));
  const projects: MobileProject[] = projectRows.map((p) => ({ id: p.id, name: p.name, lastUsedAt: lastUsed.get(p.id) ?? null }));
  projects.sort((a, b) => (b.lastUsedAt ?? -Infinity) - (a.lastUsedAt ?? -Infinity) || a.id.localeCompare(b.id));

  const accounts: MobileAccount[] = src.accounts.map((a) => {
    const u = src.usageOf(a.id);
    return { id: a.id, name: a.name, color: a.color, fiveHour: u?.fiveHour?.usedPercent ?? null, sevenDay: u?.sevenDay?.usedPercent ?? null };
  });

  return { v: 1, deviceId, deviceName: src.deviceName, caps: { ...feedCaps(src.opencodeEnabled === true, src.codexEnabled === true, src.chat ?? null), ...(src.acceptsLaunch === false ? { launch: false as const } : {}) }, accounts, projects, live: liveItems, returns, done, ...(src.approvals && src.approvals.length > 0 ? { approvals: src.approvals } : {}), ...(src.launchApprovals && src.launchApprovals.length > 0 ? { launchApprovals: src.launchApprovals } : {}) };
}
