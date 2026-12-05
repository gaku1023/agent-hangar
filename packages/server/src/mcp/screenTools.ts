import { getSession } from '../db/queries.ts';
import { msg } from '../i18n/message.ts';
import { noteSessionSend } from '../orchestrator/involved.ts';
import { aliveRunForSession } from '../runs/queries.ts';
import { peerReadScreenTool } from './peerScreenTools.ts';
import { peerSendTool, peerTargetOf } from './peerSessionTools.ts';
import { remoteControlTool, remoteSpawnOf } from './peerTools.ts';
import { ToolError, type ToolContext, type ToolDeps } from './tools.ts';
import { noteTurnStart, type WaitClock } from './waitTool.ts';

/**
 * send_to_session の text の上限（文字数）。
 * 貼り付けは tmux の set-buffer に text を引数として渡す。Windows の psmux は CreateProcess の上限（コマンドライン全体で 32,767 文字）に当たる。
 * 8,000 字なら、日本語でもほかの引数と合わせて上限の内に収まる。
 * 指示として送る量としても十分で、長い内容は「ファイルに書いてパスを送る」ほうが受け手にとっても確かである。
 */
export const MAX_SEND_CHARS = 8000;

/** read_session_screen の lines の既定。ふつうの端末の高さ（40 行ほど）の 1 画面分。 */
export const DEFAULT_SCREEN_LINES = 40;

/**
 * read_session_screen の lines の上限。
 * 読めるのは画面にいま見えている範囲だけ（スクロールバックは含まない）で、hangar の画面の高さは 100 行に届かない。
 * 上限を越えた指定は、断らずに上限に丸める。
 */
export const MAX_SCREEN_LINES = 200;


const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

/**
 * 貼り付けに入れてよい文字だけにする。
 * 貼り付けは ESC[200~ と ESC[201~ で囲んで到着する。text の中に ESC[201~ があると、そこで貼り付けが終わり、後ろが素のキー入力として解釈される。
 * なので ESC を含む制御文字は落とす。改行（LF）とタブは残し、CRLF と CR は LF にそろえる。
 */
export function sanitizeInput(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
}

/**
 * このセッションの、この PC の hangar が動かしている画面（tmux の名前）。
 * 画面に触れない理由は、断りの文を分けて返す。
 */
function paneOf(deps: ToolDeps, id: string): string {
  const run = aliveRunForSession(deps.db, id, deps.deviceId);
  if (run) {
    if (run.deviceId !== deps.deviceId) {
      const d = deps.db.prepare('select name from devices where id = ?').get(run.deviceId) as { name: string | null } | undefined;
      throw new ToolError(msg('mcp.screen.otherDevice', { device: d?.name ?? run.deviceId }));
    }
    return run.tmuxName;
  }
  // run が無くても live に載っていれば、hangar の外の端末で動いている。
  const s = getSession(deps.db, deps.live(), id, { deviceId: deps.deviceId });
  if (s?.live) throw new ToolError(msg('mcp.screen.outside'));
  throw new ToolError(msg('mcp.screen.notRunning'));
}

function requireTarget(deps: ToolDeps, id: string): void {
  if (!getSession(deps.db, deps.live(), id, { deviceId: deps.deviceId })) throw new ToolError(msg('mcp.error.sessionNotFound', { id }));
}

/** 宛先の入力欄に入力途中の文字があるとき、空くのを待つ上限と見る間隔（#954）。 */
export const INPUT_WAIT_MS = 30_000;
const INPUT_POLL_MS = 500;
const REAL_CLOCK: WaitClock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

export async function sendToSessionTool(deps: ToolDeps, ctx: ToolContext, args: Record<string, unknown>, clock: WaitClock = REAL_CLOCK) {
  const id = str(args.session_id);
  if (!id) throw new ToolError(msg('mcp.args.sessionIdRequired'));
  // 自分が起動した別の PC の会話は、sessions の行が同期で到着する前でも、結び付きの行で引く。
  const spawn = remoteSpawnOf(deps, ctx, id);
  // 統括は、同期している別の PC で動いている会話にも送れる（mcp/peerSessionTools.ts）。
  const peerLock = spawn ? null : peerTargetOf(deps, ctx, id);
  if (!spawn) requireTarget(deps, id);
  // 送るのはどのセッションにも許すが、自分自身には送らない。自分に送った入力は、自分の次の入力として返ってくる。
  if (ctx.sessionId === id) throw new ToolError(msg('mcp.screen.self'));
  const raw = typeof args.text === 'string' ? args.text : '';
  if (!raw.trim()) throw new ToolError(msg('mcp.sendToSession.textRequired'));
  if (raw.length > MAX_SEND_CHARS) throw new ToolError(msg('mcp.sendToSession.textTooLong', { max: MAX_SEND_CHARS }));
  const text = sanitizeInput(raw);
  const submit = typeof args.submit === 'boolean' ? args.submit : true;
  // 自分が起動した別の PC の会話には、頼みを置いて渡す（D16）。そうでない別の PC の会話は、paneOf が断る。
  if (spawn) return remoteControlTool(deps, ctx, 'send', spawn, text);
  if (peerLock) return peerSendTool(deps, id, peerLock, text, submit);
  const name = paneOf(deps, id);
  if (!deps.runs.sendInput) throw new ToolError(msg('mcp.screen.noPanes'));
  // 許可の確認か質問が出ている会話に貼ると、文が確認の自由入力の欄に入って確定し、確認の問いに答えてしまう。
  // 確認には answer_ask で答えさせる（hangar が画面の確認を確かめてから選ぶ）。
  const target = getSession(deps.db, deps.live(), id, { deviceId: deps.deviceId });
  if (target?.live === 'waiting' && (target.waitingFor === 'permission' || target.waitingFor === 'question')) throw new ToolError(msg('mcp.sendToSession.askOpen'));
  // 入力欄に入力途中の文字があるまま貼ると、その文字と本文が 1 つの入力になって送信される（#954）。空くまで待ち、待ちきれなければ送らずに断る。
  if (deps.runs.inputEmpty) {
    const agent = (deps.db.prepare('select provider from sessions where id = ?').get(id) as { provider: string } | undefined)?.provider ?? 'claude-code';
    const until = clock.now() + INPUT_WAIT_MS;
    while (!(await deps.runs.inputEmpty(name, agent))) {
      if (clock.now() >= until) throw new ToolError(msg('mcp.sendToSession.inputBusy', { seconds: INPUT_WAIT_MS / 1000 }));
      await clock.sleep(INPUT_POLL_MS);
    }
  }
  // 送信する前に残す。到着した直後に待ち始めた wait_for_session が、前のターンの idle を終わりと読まないためである。
  if (submit) noteTurnStart(deps.db, id, { at: Date.now() });
  // 統括が送った会話は、その終わりを統括へ出来事として伝える（orchestrator/involved.ts）。
  if (ctx.sessionId) noteSessionSend(deps.db, ctx.sessionId, id, Date.now());
  try {
    await deps.runs.sendInput(name, text, submit);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    throw new ToolError(msg(process.platform === 'win32' ? 'mcp.sendToSession.failedWindows' : 'mcp.sendToSession.failed', { reason }));
  }
  return { session_id: id, sent_chars: text.length, submitted: submit };
}

export function readSessionScreenTool(deps: ToolDeps, ctx: ToolContext, args: Record<string, unknown>) {
  const id = str(args.session_id) ?? ctx.sessionId;
  if (!id) throw new ToolError(msg('mcp.args.sessionIdRequired'));
  requireTarget(deps, id);
  const asked = typeof args.lines === 'number' && Number.isFinite(args.lines) ? Math.floor(args.lines) : DEFAULT_SCREEN_LINES;
  const n = Math.min(Math.max(asked, 1), MAX_SCREEN_LINES);
  // 統括は、別の PC で動いている会話の最近の項目を、peer chat の見る側で読める（mcp/peerScreenTools.ts）。
  const peerLock = peerTargetOf(deps, ctx, id);
  if (peerLock) return peerReadScreenTool(deps, id, peerLock, n);
  const name = paneOf(deps, id);
  if (!deps.runs.readScreen) throw new ToolError(msg('mcp.screen.noPanes'));
  const raw = deps.runs.readScreen(name);
  if (raw === null) throw new ToolError(msg('mcp.screen.notRunning'));
  // 画面の下の空行は、画面の高さの余りなので落とす。
  const lines = raw.replace(/\s+$/, '').split('\n');
  const s = getSession(deps.db, deps.live(), id, { deviceId: deps.deviceId });
  return { session_id: id, status: s?.live ?? null, waiting_for: s?.waitingFor ?? null, screen: lines.slice(-n).join('\n') };
}
