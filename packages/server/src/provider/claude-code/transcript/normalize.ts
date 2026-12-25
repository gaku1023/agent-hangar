import { stripPasted, type Attachment, type TranscriptEvent } from '@agent-hangar/shared';

// Claude Code の jsonl の形を知っているのはこのファイルだけである。
// ここで TranscriptEvent に正規化し、UI や索引には元の形を渡さない。

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number => (typeof v === 'number' ? v : 0);

/**
 * 中身を読まず、イベントも作らずに捨てる行の種類。
 * api-request 系は 2.1.300 で現れた、API に送った要求の記録である。1 行が 10〜90KB あり、会話の本文は別の行にあるので、meta として持ち回さない。
 * call-started は 2.1.358 で現れた、ツールの呼び出しの開始の記録である。名前と入力は assistant の行の tool_use と同じなので、二重に持たない。
 */
export const DROPPED_LINE_TYPES: ReadonlySet<string> = new Set(['api-request', 'api-request-blob', 'api-request-shape', 'call-started']);

// RecordFacts は agent/types.ts にある（どのエージェントの束も同じ形で渡す）。ここからも引けるようにしておく。
export type { RecordFacts } from '../../../agent/types.ts';
import type { RecordFacts } from '../../../agent/types.ts';

function parseTs(raw: Rec): number | undefined {
  const t = raw.timestamp;
  if (typeof t === 'number') return t;
  if (typeof t === 'string') { const n = Date.parse(t); return Number.isNaN(n) ? undefined : n; }
  return undefined;
}

/**
 * thinking の塊が、利用者に向けた返答（narration）か。
 * 2.1.314 ごろから、ツールを呼ぶ前に書いた返答の文が text ではなく thinking の塊に入ることがある。
 * 見分けは署名（base64 の protobuf）の中の種別の欄だけで、本物の思考は「thinking」、返答は「narration」と入っている。
 * 本物の思考は本文が空（伏せられている）なので、本文のある narration だけを返答に数える。
 */
const NARRATION_MARK = Buffer.from([0x42, 0x09, ...Buffer.from('narration')]);
function isNarration(sig: unknown): boolean {
  if (typeof sig !== 'string' || sig === '') return false;
  return Buffer.from(sig.slice(0, 96), 'base64').includes(NARRATION_MARK);
}

/** tool_result などの content（文字列か text ブロックの配列）を本文にする。 */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(isRec).map((b) => (b.type === 'text' ? str(b.text) ?? '' : '')).filter(Boolean).join('\n');
}

/**
 * スラッシュコマンドやローカルコマンドの記録は、Claude Code が user として書くが利用者の発言ではない。
 * ! で打ったシェルの入出力と、バックグラウンドのタスクの知らせも同じである。
 * 本文がこれらのタグで始まるものを見分け、system として扱う。
 */
const LOCAL_COMMAND_TAGS = ['<command-name>', '<command-message>', '<command-args>', '<local-command-caveat>', '<local-command-stdout>', '<system-reminder>', '<bash-input>', '<bash-stdout>', '<bash-stderr>', '<task-notification>'];

export function isLocalCommandText(text: string): boolean {
  const head = text.trimStart();
  return LOCAL_COMMAND_TAGS.some((tag) => head.startsWith(tag));
}

export function pickFilePath(input: unknown): string | undefined {
  if (!isRec(input)) return undefined;
  return str(input.file_path) ?? str(input.path) ?? str(input.notebook_path);
}

export function toolSummary(name: string, input: unknown): string {
  const fp = pickFilePath(input);
  if (fp) return `${name} ${fp}`;
  if (!isRec(input)) return name;
  const command = str(input.command);
  if (command) return `${name} ${(command.split('\n')[0] ?? '').slice(0, 120)}`;
  const tail = str(input.pattern) ?? str(input.query) ?? str(input.skill) ?? str(input.url) ?? str(input.description);
  return tail ? `${name} ${tail.slice(0, 120)}` : name;
}

/**
 * Claude が作業している間に打った指示の本文。それ以外は null。
 * この指示は user の行ではなく queued_command の添付として残るので、読まないと会話から抜け落ちる。
 * タスクの知らせとサブエージェントの報告も同じ形で来るので、人の指示だけを読み取る。
 */
function queuedPrompt(raw: Record<string, unknown>): string | null {
  if (raw.type !== 'attachment' || !isRec(raw.attachment)) return null;
  const a = raw.attachment;
  const human = isRec(a.origin) ? a.origin.kind === 'human' : a.humanTurn === true;
  if (a.type !== 'queued_command' || a.commandMode !== 'prompt' || !human) return null;
  const text = contentText(a.prompt);
  return text || null;
}

/** Agent の結果の記録が持つ、起動したサブエージェントの id。記録の最上位の toolUseResult にある。 */
function agentLaunchOf(raw: Rec): { agentId: string; async: boolean } | undefined {
  const r = raw.toolUseResult;
  if (!isRec(r)) return undefined;
  const agentId = str(r.agentId);
  return agentId ? { agentId, async: r.status === 'async_launched' } : undefined;
}

/** サブエージェントの報告の前置き（モデル向けの注意書き）の終わり。この後ろに、各行を 2 字下げた報告が続く。 */
const HAND_BACK_HEAD = 'The report follows:\n';

/**
 * ほかのエージェント（サブエージェント、チームの仲間、別の Claude のセッション）から受信した文。
 * Claude Code は isMeta の user として書き、origin に送り手の名前と本文を持たせる。
 * 本文の前置きの注意書きと字下げは、モデル向けの枠なので外す。
 */
function agentMessageOf(origin: unknown): { text: string; from?: string } | null {
  if (!isRec(origin) || origin.kind !== 'peer' || typeof origin.body !== 'string') return null;
  let text = origin.body;
  const at = text.indexOf(HAND_BACK_HEAD);
  if (text.startsWith('[Subagent hand-back]') && at >= 0) text = text.slice(at + HAND_BACK_HEAD.length).split('\n').map((l) => (l.startsWith('  ') ? l.slice(2) : l.trimEnd())).join('\n');
  const from = str(origin.name);
  return from ? { text: text.trim(), from } : { text: text.trim() };
}

const PEER_HEAD = /^Another Claude session sent a message:\s*<(teammate-message|agent-message)\b([^>]*)>\n?([\s\S]*?)<\/\1>/;

/**
 * origin も isMeta も持たずに、user の本文として届いたほかのエージェントの文（チームの仲間の teammate-message など）。
 * 本文は `Another Claude session sent a message:` とタグで包まれ、後ろにモデル向けの注意書きが続く。
 * 利用者の発言として扱うと目次に並ぶので、タグの中身と送り手を取り出す。それ以外は null。
 * 待機の知らせは JSON で来るので、result があればそれを本文にする。
 */
function plainPeerMessage(content: unknown): { text: string; from?: string } | null {
  if (typeof content !== 'string') return null;
  const m = PEER_HEAD.exec(content.trimStart());
  if (!m) return null;
  const from = /(?:teammate_id|from)="([^"]*)"/.exec(m[2]!)?.[1];
  let text = m[3]!.trim();
  if (text.startsWith('{')) {
    try { const v: unknown = JSON.parse(text); if (isRec(v) && typeof v.result === 'string') text = v.result.trim(); } catch { /* JSON でなければそのまま */ }
  }
  return from ? { text, from } : { text };
}

export function normalizeRecord(raw: unknown, seqStart: number, _agentId: string | null): TranscriptEvent[] {
  if (!isRec(raw)) return [];
  const type = str(raw.type) ?? 'unknown';
  const ts = parseTs(raw);
  const msg = isRec(raw.message) ? raw.message : null;
  let seq = seqStart;

  if (type === 'user' && msg) {
    const content = msg.content;
    if (raw.isCompactSummary === true) return [{ kind: 'system', seq, ts, text: contentText(content), subtype: 'compact_summary' }];
    const peer = (raw.isMeta === true ? agentMessageOf(raw.origin) : null) ?? plainPeerMessage(content);
    if (peer) return [{ kind: 'system', seq, ts, text: peer.text, subtype: 'agent_message', ...(peer.from ? { from: peer.from } : {}) }];
    if (raw.isMeta === true ||isLocalCommandText(contentText(content))) return [{ kind: 'system', seq, ts, text: contentText(content) }];
    if (typeof content === 'string') return [{ kind: 'user', seq, ts, text: content }];
    if (!Array.isArray(content)) return [];
    const texts: string[] = [];
    const attachments: Attachment[] = [];
    const results: Omit<Extract<TranscriptEvent, { kind: 'tool_result' }>, 'seq'>[] = [];
    for (const b of content.filter(isRec)) {
      if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text);
      else if (b.type === 'image') attachments.push({ kind: 'image' });
      else if (b.type === 'document') attachments.push({ kind: 'file', name: str(b.title) ?? str(b.name) });
      else if (b.type === 'tool_result') {
        const r: Omit<Extract<TranscriptEvent, { kind: 'tool_result' }>, 'seq'> = { kind: 'tool_result', ts, toolId: str(b.tool_use_id) ?? '', text: contentText(b.content), isError: b.is_error === true };
        const launch = agentLaunchOf(raw);
        if (launch) r.agentLaunch = launch;
        results.push(r);
      }
    }
    // user を先に置き、tool_result はその後ろに並べて seq を振る。
    const out: TranscriptEvent[] = [];
    if (texts.length > 0 || attachments.length > 0) {
      const ev: Extract<TranscriptEvent, { kind: 'user' }> = { kind: 'user', seq: seq++, ts, text: texts.join('\n') };
      if (attachments.length > 0) ev.attachments = attachments;
      out.push(ev);
    }
    for (const r of results) out.push({ ...r, seq: seq++ });
    return out;
  }

  if (type === 'assistant' && msg && Array.isArray(msg.content)) {
    const model = str(msg.model);
    const out: TranscriptEvent[] = [];
    for (const b of msg.content.filter(isRec)) {
      if (b.type === 'text') { const ev: Extract<TranscriptEvent, { kind: 'assistant' }> = { kind: 'assistant', seq: seq++, ts, text: str(b.text) ?? '' }; if (model) ev.model = model; out.push(ev); }
      else if (b.type === 'thinking') {
        const text = str(b.thinking) ?? '';
        if (text !== '' && isNarration(b.signature)) { const ev: Extract<TranscriptEvent, { kind: 'assistant' }> = { kind: 'assistant', seq: seq++, ts, text }; if (model) ev.model = model; out.push(ev); }
        else out.push({ kind: 'thinking', seq: seq++, ts, text });
      }
      else if (b.type === 'tool_use') {
        const name = str(b.name) ?? 'tool';
        const ev: Extract<TranscriptEvent, { kind: 'tool_call' }> = { kind: 'tool_call', seq: seq++, ts, toolId: str(b.id) ?? '', name, input: b.input, summary: toolSummary(name, b.input) };
        const fp = pickFilePath(b.input); if (fp) ev.filePath = fp;
        out.push(ev);
      }
    }
    return out;
  }

  const queued = queuedPrompt(raw);
  if (queued !== null) return [{ kind: 'user', seq, ts, text: queued }];

  if (type === 'system') {
    // away_summary や compact_boundary は content に読める本文を持つ。turn_duration などは種類の名前しか無い。
    const subtype = str(raw.subtype) ?? 'system';
    return [{ kind: 'system', seq, ts, text: str(raw.content) || subtype, subtype }];
  }

  if (DROPPED_LINE_TYPES.has(type)) return [];
  // 知らない type は捨てずに meta として残す。
  const { type: _t, sessionId: _s, ...rest } = raw;
  return [{ kind: 'meta', seq, ts, name: type, value: rest }];
}

export function recordFacts(raw: unknown): RecordFacts {
  const facts: RecordFacts = { isUserTurn: false };
  if (!isRec(raw)) return facts;
  const cwd = str(raw.cwd); if (cwd) facts.cwd = cwd;
  const ts = parseTs(raw); if (ts !== undefined) facts.ts = ts;
  const entrypoint = str(raw.entrypoint); if (entrypoint) facts.entrypoint = entrypoint;
  const msg = isRec(raw.message) ? raw.message : null;
  switch (raw.type) {
    case 'assistant': {
      // <synthetic> は Claude が形だけの返事に付ける印で、モデルではない。読み取ると、問いを閉じた後のモデル名が <synthetic> になる。
      const model = str(msg?.model); if (model && model !== '<synthetic>') facts.model = model;
      const effort = str(raw.effort); if (effort) facts.effort = effort;
      const u = isRec(msg?.usage) ? msg.usage : null;
      if (u) facts.usage = { input: num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens), output: num(u.output_tokens) };
      // 会話の今の文脈の量。statusline のスクリプトと同じ 4 つの和（索引は主線の最後の値だけを使う）。
      if (u) facts.contextTokens = num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens) + num(u.output_tokens);
      break;
    }
    case 'user': {
      if (raw.isMeta === true || !msg) break;
      const c = msg.content;
      const hasText = typeof c === 'string' || (Array.isArray(c) && c.some((b) => isRec(b) && b.type === 'text'));
      facts.isUserTurn = hasText && !isLocalCommandText(contentText(c)) && plainPeerMessage(c) === null;
      break;
    }
    case 'attachment': facts.isUserTurn = queuedPrompt(raw) !== null; break;
    case 'ai-title': { const v = str(raw.aiTitle); if (v) facts.aiTitle = v; break; }
    case 'custom-title': { const v = str(raw.customTitle); if (v) facts.customTitle = v; break; }
    case 'agent-name': { const v = str(raw.agentName); if (v) facts.agentName = v; break; }
    case 'pr-link': { const v = str(raw.prUrl); if (v) facts.prUrl = v; break; }
    // 会話が裏のプロセスへ移った印（2.1.333 の ←）。元の本文の末尾に書かれ、以後の会話は移った先の ID の本文で続く。
    case 'continued-in': { const v = str(raw.continuedInSessionId); if (v && v !== str(raw.sessionId)) facts.continuedIn = v; break; }
  }
  return facts;
}

/** 中断の印。Esc で止めたとき、Claude Code が user の本文として書く（[Request interrupted by user] と [… for tool use]）。 */
const INTERRUPT_MARK = '[Request interrupted by user';

/**
 * 利用者がいま打った発言か。セッションの状態を外す合図に使う（sessions/states.ts の clearOnNewPrompt）。
 * isUserTurn より狭く、次の 2 つを外す。どちらも Claude Code が本文付きの user として書くが、利用者が打ったものではない。
 * - 要約で続けた会話の頭（isCompactSummary）。自動の要約は作業の途中でも起きる。
 * - 中断の印（[Request interrupted by user …]）。
 * - hangar が送った文（`[hangar]` で始まる）。統括への出来事と、使用制限のリセットの後の自動の続き（sessions/limitResume.ts）である。
 * ツールの結果（AskUserQuestion の答えを含む）は text を持たないので、isUserTurn の時点で外れている。
 * これを数え違えると、会話で Done を選んだ直後に状態が外れてしまう。
 */
export function isTypedPrompt(raw: unknown, facts: RecordFacts = recordFacts(raw)): boolean {
  if (!facts.isUserTurn || !isRec(raw)) return false;
  if (raw.isCompactSummary === true) return false;
  // 作業中に打って積まれた指示（queued_command）は本文を attachment に持つ。中断の印はそこには来ない。
  if (raw.type !== 'user') {
    const a = isRec(raw.attachment) ? raw.attachment : null;
    return !contentText(a?.prompt).trimStart().startsWith(HANGAR_MARK);
  }
  const msg = isRec(raw.message) ? raw.message : null;
  const head = contentText(msg?.content).trimStart();
  return !head.startsWith(INTERRUPT_MARK) && !head.startsWith(HANGAR_MARK);
}

/** hangar が送った文の頭（orchestrator/turnMark.ts の FEED_MARK と同じ。言語によらない）。 */
const HANGAR_MARK = '[hangar]';

export type IndexText = { seq: number; role: 'user' | 'assistant' | 'tool'; text: string };

export function indexTexts(events: TranscriptEvent[]): IndexText[] {
  const out: IndexText[] = [];
  for (const e of events) {
    if (e.kind === 'user' && e.text) out.push({ seq: e.seq, role: 'user', text: stripPasted(e.text) });
    else if (e.kind === 'assistant' && e.text) out.push({ seq: e.seq, role: 'assistant', text: e.text });
    else if (e.kind === 'tool_call') {
      const command = isRec(e.input) ? str(e.input.command) : undefined;
      out.push({ seq: e.seq, role: 'tool', text: command ? `${e.summary}\n${command}` : e.summary });
    }
  }
  return out;
}
