import type { ORCHESTRATOR_TOOL_NAMES } from './orchestratorTools.ts';
import type { TOOL_NAMES } from './tools.ts';

/**
 * MCP のツールの棚卸し（#547）。hangar の外のエージェントにも、プロンプトインジェクションされたエージェントにも到達する口なので、ツールごとに何ができるかと、外に出してよい理由を残す。
 * ツールを足したら、ここにも足す。足し忘れは型と toolClasses.test.ts が止める。
 *
 * - irreversible：取り消せない、または利用者の手で戻す必要がある。利用者の承認を挟む。
 * - stop：動いているものを止める。止めても会話は残り、再開できる。
 * - launch：会話を起動する、再開する。増えるだけで、何も失わない。
 * - drive：別の会話へ入力を渡す。
 * - outward：hangar の外へ出す。
 * - write：hangar の中の記録を書く。
 * - read：読むだけ。
 */
export type ToolKind = 'irreversible' | 'stop' | 'launch' | 'drive' | 'outward' | 'write' | 'read';
export type ToolClass = { kind: ToolKind; why: string };

export const TOOL_CLASSES: Record<(typeof TOOL_NAMES)[number] | (typeof ORCHESTRATOR_TOOL_NAMES)[number], ToolClass> = {
  list_projects: { kind: 'read', why: "Reads a list only. A per-session URL narrows it to that project." },
  get_project: { kind: 'read', why: "Reads one project only." },
  list_sessions: { kind: 'read', why: "Reads session briefs only." },
  search_sessions: { kind: 'read', why: "Reads past sessions, which is what this surface is for." },
  get_transcript: { kind: 'read', why: "Reads only, and never passes thinking." },
  list_devices: { kind: 'read', why: "Reads the other computers' names, accounts and online state only. Nothing secret is included." },
  get_usage: { kind: 'read', why: "Reads usage only, with no credentials." },
  open_in_hangar: { kind: 'read', why: "Returns a link and does not move the screen." },
  read_session_screen: { kind: 'read', why: "Reads another session's screen only." },
  wait_for_session: { kind: 'read', why: "Waits for a session's turn to end and reads the result. It changes nothing." },
  list_schedules: { kind: 'read', why: "Reads schedules only. A per-session URL narrows it to that project." },
  create_schedule: { kind: 'drive', why: "Runs a prompt later within the permissions of the receiving session. The screen can stop or delete it. The count is not capped, as with create_session." },
  update_schedule: { kind: 'drive', why: "Changes or stops a schedule, which can be changed back. Deleting one is left to the screen." },
  update_project: { kind: 'write', why: "TODOs stay proposals. Only the user marks them done." },
  set_session_summary: { kind: 'write', why: "Writes the summary of the session itself." },
  set_turn_intent: { kind: 'write', why: "Writes the intent of the session itself." },
  propose_session_status: { kind: 'write', why: "Sets a status tag. Nothing is lost and the screen can change it." },
  mute_session: { kind: 'write', why: "Marks a session as muted, or clears the mark. A muted session raises no unread count or notification and leaves the sidebar, but it keeps running and stays in lists and search. The mark syncs across devices and the screen can clear it." },
  snooze_until_done: { kind: 'write', why: "Hides a session from the sidebar and quiets its notifications until its work ends. The session keeps running, the mark clears itself, and the screen can clear it too." },
  notify_user: { kind: 'write', why: "Only notifies, through the targets the user chose." },
  set_notify_preference: { kind: 'write', why: "Writes how to notify, which the settings screen can change." },
  create_session: { kind: 'launch', why: "Adds a session and loses nothing. It works in any project, or as a quick session, and omitting project_id uses the caller's own project. On another computer it is sent as a launch request without an approval." },
  resume_session: { kind: 'launch', why: "Continues a stopped session." },
  send_to_session: { kind: 'drive', why: "Needed to orchestrate sessions. The input runs within the permissions of the receiving session." },
  stop_session: { kind: 'stop', why: "The session stays and can be resumed. The user decided no approval is needed." },
  claim_pr: { kind: 'write', why: "Files a draft that this session owns a PR. Nothing is used as a destination until the user approves it on the screen." },
  draft_event_binding: { kind: 'write', why: "Files a draft only. Nothing runs, no inbox or webhook exists, and no URL is returned until the user approves it on the screen. A wake setting cannot be drafted." },
  draft_issue_report: { kind: 'write', why: "Writes a draft and sends nothing." },
  submit_issue_report: { kind: 'outward', why: "Posts a public issue. The full text is shown to the user first, and private data is masked by machine." },
  get_settings: { kind: 'read', why: "Reads the settings and the tier of each key. The API key itself is never returned." },
  update_settings: { kind: 'write', why: "Writes through the same checks as the settings screen. Keys that run commands, send conversations out or hold secrets are refused. Other keys beyond appearance and notifications need confirmed: true, which the agent sets after asking the user in the chat; hangar cannot verify that, so it only guards against accidental changes (settingsTools.ts)." },
  create_project: { kind: 'write', why: "Registers an existing folder or creates an empty one under the workspace root, through the same checks as the screen. Nothing is deleted. It runs only with confirmed: true, which the agent sets after asking the user in the chat; hangar cannot verify that, so it only guards against accidental changes (projectTools.ts)." },
  promote_session: { kind: 'write', why: "Promotes a quick session through the same steps as the screen. Files are moved only when no run is alive, a failed move is rolled back, and nothing is deleted. It runs only with confirmed: true, which the agent sets after asking the user in the chat (projectTools.ts)." },
  // 統括だけのツール（orchestratorTools.ts）。統括のセッション別 URL のほかには出さない。
  list_pending_asks: { kind: 'read', why: "Reads the pending permission and question prompts of other sessions on this computer. Only the orchestrator's own URL has it, and its own prompts are left out." },
  answer_ask: { kind: 'drive', why: "Presses a row of another session's prompt after matching the screen. With by policy, hangar only lets it press the one-time allow row for a tool in the user's policy (read and search by default), records it first, and caps it at 20 a minute. Questions and its own prompts are refused. Only the orchestrator's own URL has it." },
  set_permission_policy: { kind: 'write', why: "Saves the user's own words about what the orchestrator may allow. It is refused in a turn that hangar started, every change is shown on the screen, and only the orchestrator's own URL has it." },
  write_handoff: { kind: 'write', why: "Writes a handoff note that hangar asked for while switching the orchestrator to a new conversation. It is refused at any other time, and only the orchestrator's own URL has it." },
  list_auto_approvals: { kind: 'read', why: "Reads the record of what the orchestrator allowed by itself. Only the orchestrator's own URL has it." },
  delete_session: { kind: 'irreversible', why: "Deletes a session. The tool only files a request. hangar deletes after the user approves on the screen (sessions/deleteApprovals.ts)." },
};

/** 利用者の承認を挟むツール。 */
export function toolsNeedingApproval(): string[] {
  return Object.entries(TOOL_CLASSES).filter(([, c]) => c.kind === 'irreversible').map(([n]) => n);
}
