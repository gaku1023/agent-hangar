import type { LaunchPrepChoice } from '@agent-hangar/shared';
import type { InjectionEntry, LaunchPlan, LaunchSpec, MaterializeMode } from '../../agent/types.ts';
import type { LaunchPrep } from '../../runs/launchPrep.ts';
import { OpencodeClient, type OpencodeModelRef, type OpencodeProviderRow } from './client.ts';
import { ORCHESTRATOR_OPENCODE_RULES, type OpencodePermissionRule } from './permissionPreset.ts';
import type { ServeEnsureOptions, ServeInfo } from './serve/manager.ts';
import { msg, MessageError } from '../../i18n/message.ts';
import type { LocalModelListing } from './localModels/available.ts';
import type { LmServerStarter } from './localModels/serverStart.ts';
import { prepareLocalModels, runLater, type LaterLoads, type LocalModelsDeps, type LocalModelUse } from './localModels/prepare.ts';
import type { ProviderPreps } from './providerPrep.ts';
import type { OpencodeShareConfig } from '../../share/opencode.ts';
import { modelOf } from './transcript/convert.ts';

/**
 * opencode の会話を hangar から起動する面（docs/design.md「opencode の起動」）。
 * hangar の会話 1 つに serve を 1 本起動し（serve/manager.ts）、API で会話を作ってから、TUI を tmux の中でその serve につなぐ。
 */

/** hangar の MCP の名前。opencode の設定の `mcp.servers` の鍵で、モデルは Code Mode の中から `tools.hangar.…` で呼ぶ。 */
export const HANGAR_MCP_NAME = 'hangar';
/** 追記を差し込む鍵。opencode は `<context key="hangar">…</context>` の形で system prompt の末尾近くに入れる。 */
export const HANGAR_INSTRUCTION_KEY = 'hangar';

/** serve の管理のうち、起動の面が使う口（serve/manager.ts の ServeManager）。鍵は hangar の会話の ID である。 */
export type OpencodeServes = {
  ensure(sessionId: string, config?: ServeEnsureOptions): Promise<ServeInfo>;
  get(sessionId: string): ServeInfo | null;
  stop(sessionId: string): Promise<void>;
};

/**
 * serve にだけ足す設定。hangar の MCP を remote で、この run の秘密を Authorization の header で渡す。
 * permissions は許可のひな形（permissionPreset.ts）で、渡されたときだけ 2.x の `permissions` に並びのまま入れる。
 * extra は起動前の準備が重ねる設定（1 モデルに集約するときの agent と small_model の上書き）。
 * 利用者の opencode.json は書き換えない（opencode はこれを利用者の設定に重ねて読む）。
 */
export function hangarServeConfig(mcp: { url: string; secret: string }, permissions: readonly OpencodePermissionRule[] | null = null, extra: Record<string, unknown> = {}, share: OpencodeShareConfig | null = null): string {
  return JSON.stringify({
    ...extra,
    // Claude Code から渡す指示と MCP（share/opencode.ts）。hangar の MCP は後に置いて、同じ名前でも消されないようにする。
    ...(share?.instructions ? { instructions: share.instructions } : {}),
    mcp: { servers: { ...share?.mcp?.servers, [HANGAR_MCP_NAME]: { type: 'remote', url: mcp.url, headers: { Authorization: `Bearer ${mcp.secret}` } } } },
    ...(permissions ? { permissions } : {}),
  });
}

/** `provider/model` の形のモデルの指定を、最初の / で割る。割れないものは渡さない（opencode の既定のモデルで始まる）。 */
export function modelRefOf(model: string | undefined): OpencodeModelRef | undefined {
  const i = model?.indexOf('/') ?? -1;
  if (!model || i <= 0 || i === model.length - 1) return undefined;
  return { providerID: model.slice(0, i), id: model.slice(i + 1) };
}

/** 段を区切りを足さずにつないだ 1 つの追記。段が無ければ null（PUT しない）。 */
export function instructionValue(entries: readonly InjectionEntry[]): string | null {
  return entries.length ? entries.map((e) => e.text).join('') : null;
}

/**
 * tmux の中で起動する TUI。返った ID の会話を、その会話の serve につなぐ。
 * パスワードは環境（`OPENCODE_PASSWORD`）で渡し、argv に載せない（URL に入れても通るが、argv は `ps` で誰からも読める）。
 * tmux の `-e` で渡すと tmux クライアントの argv とセッションの環境に残るので、秘密の環境（`secretEnv`）として 0600 のファイルから包みに読ませる。
 * `--auto` は自動承認がオンのときだけ、初期プロンプトは `--prompt=<本文>` で渡す（2.1.4 では `-s` の会話にそのまま送られる）。
 * 別の要素にすると、「-」で始まる本文がフラグと解釈されて起動しない（2.2.0 で確認）。
 * Claude だけの指定（effort、追加ディレクトリ、worktree、Remote Control）は捨てる。RunManager が入口で断る。
 * 起動するものへは CLAUDE 系と HANGAR_* を持ち込まない。アカウントのディレクトリ（CLAUDE_CONFIG_DIR）も opencode には効かせない（決定 9）。
 */
export function planOpencode(bin: string, providerSessionId: string, spec: LaunchSpec, serve: Pick<ServeInfo, 'url' | 'password'>, droppedEnv: readonly string[]): LaunchPlan {
  const argv = [bin, spec.cwd, '--server', serve.url, '-s', providerSessionId];
  if (spec.autoApprove) argv.push('--auto');
  if (spec.prompt) argv.push(`--prompt=${spec.prompt}`);
  return { argv, env: {}, secretEnv: { OPENCODE_PASSWORD: serve.password }, unset: [...new Set([...droppedEnv, 'CLAUDE_CONFIG_DIR'])] };
}

export type MaterializeDeps = {
  serves: OpencodeServes;
  /** 会話のフォルダで重ねる許可のひな形（permissionPreset.ts の permissionPresetFor）。null か省けば重ねない。 */
  permissions?: (cwd: string) => readonly OpencodePermissionRule[] | null;
  /** Claude Code の指示と MCP を重ねる設定（share/opencode.ts の opencodeShareFor）。null か省けば重ねない。 */
  share?: (spec: LaunchSpec) => OpencodeShareConfig | null;
  /** 設定の「Claude Code のスキルを共有」（#1010）。false なら serve に OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1 を渡す。省けば入として扱う。 */
  claudeSkills?: () => boolean;
  /** 知らせ。指示を差し込めなかった（instructions）、MCP がつながらなかった（mcp）。どちらも起動は止めない。 */
  report: (what: 'instructions' | 'mcp', e: unknown) => void;
  /** MCP の接続を待つ上限と間隔。 */
  mcpWaitMs?: number;
  mcpPollMs?: number;
  requestTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** 起動前にローカルのモデルを整える口（localModels/prepare.ts）。無ければ整えない。 */
  localModels?: LocalModelsDeps;
  /** 起動前に接続先の準備のコマンドを走らせる口（providerPrep.ts）。無ければ走らせない。 */
  providerPreps?: ProviderPreps;
  /** 起動前に、会話のモデルがこの PC のローカルのサーバーにあるかを聞く口（localModels/available.ts）。無ければ確かめない。 */
  localListing?: LocalModelListing;
  /** ローカル LM Studio のサーバーを必要なときだけ起動する。 */
  localServers?: Pick<LmServerStarter, 'ensure'>;
  /** この PC の hangar の名前。起動前に断る文に入れる（#698）。無ければ「この PC」と言う。 */
  deviceName?: () => string;
};

/**
 * serve の設定に重ねる規則。統括（spec.handsOff）は、ひな形の設定や利用者の規則の有無にかかわらず統括の規則にする。
 * ほかの会話は許可のひな形（deps.permissions）で、null なら重ねない。
 */
function serveRulesOf(deps: Pick<MaterializeDeps, 'permissions'>, spec: LaunchSpec): readonly OpencodePermissionRule[] | null {
  if (spec.handsOff) return ORCHESTRATOR_OPENCODE_RULES;
  return deps.permissions?.(spec.cwd) ?? null;
}

/** 断る文に並べる、使えるモデルの数。残りは件数だけ言う。 */
const AVAILABLE_SHOWN = 5;

/**
 * 新しい会話を起動する前の下ごしらえ。返すのは opencode が振った会話の ID である。
 * 1. serve を会話のフォルダで起動する（hangar の MCP の設定と、許可のひな形を足して）。
 * 2. ID を付けずに `POST /api/session` で会話を作る。hangar が決めた ID の会話は、OpenCode Zen の無料枠のモデルが FreeTierError（403）で断るからである。
 * 3. 追記を `PUT …/instructions/entries/hangar` で差し込む。API が無い版でも起動は続け、知らせだけ出す。
 * 4. hangar の MCP が connected になるのを待つ。待たずに最初のプロンプトを送ると、1 歩目の Code Mode の一覧に hangar のツールが載らない。
 *    上限を過ぎても、failed でも、起動は続ける（2 歩目から呼べるようになる）。
 * 会話を作れなければ、起動した serve を止めて投げる。
 *
 * 再開（resume）は、終わった画面の「再開」から来る。既にある会話（mode.id）に、新しい serve でつなぎ直す。
 * serve が残っていれば先に止める。起きている serve には新しい run の MCP の秘密を当て直せない（ensure の config は起動するときにだけ効く）からである。
 * 会話は作らず、追記を PUT し直し（serve を再起動すると追記は消える）、MCP を待つ。
 * 起動前の準備は、会話が最後に使ったモデル（lastSessionModel）について走らせる。
 * フォークは受けない（caps.fork が偽で、RunManager が入口で断る）。
 */
export async function materializeOpencode(deps: MaterializeDeps, mode: MaterializeMode, spec: LaunchSpec): Promise<{ providerSessionId: string; serve: ServeInfo }> {
  if (mode.kind !== 'start' && mode.kind !== 'resume') throw new Error(`opencode cannot ${mode.kind} a session`);
  if (mode.kind === 'resume') await deps.serves.stop(spec.hangarSessionId);
  let serve = await deps.serves.ensure(spec.hangarSessionId, { configContent: hangarServeConfig(spec.mcp, serveRulesOf(deps, spec), {}, deps.share?.(spec) ?? null), directory: spec.cwd, claudeSkills: deps.claudeSkills?.() ?? true });
  let providerSessionId: string;
  let later: (() => Promise<void>) | null = null;
  try {
    // 再開には起動の指定のモデルが無い。準備は設定の既定ではなく、会話が最後に使ったモデル（途中の /models の切り替えも含む）について走らせる。
    // 本文を読めなければ、これまでどおり設定の既定のモデルで準備する。
    if (mode.kind === 'resume' && spec.prep && !spec.model) spec = { ...spec, model: (await lastSessionModel(new OpencodeClient(serve, { timeoutMs: deps.requestTimeoutMs }), mode.id).catch(() => null)) ?? undefined };
    let model = spec.model;
    if (spec.prep && deps.providerPreps?.any() && !spec.prep.choice.skip) await prepareProviders(deps, deps.providerPreps, serve, spec);
    if (spec.prep && deps.localServers) await prepareServers(deps, deps.localServers, serve, spec);
    // モデルの有無は、接続先の準備（サーバーを起動するコマンド）の後、モデルを載せる前に確かめる。準備を飛ばす答えでも確かめる（無いモデルでは最初の発言で必ず落ちる）。
    // 外のターミナルからの起動（prep が無い）は確かめない。選び直す画面が無く、TUI の /models で替えられるからである。
    if (spec.prep && deps.localListing && mode.kind === 'start') await checkSessionModel(deps, deps.localListing, serve, spec);
    // LM Studio の段は新しい会話だけ（問いに答える画面が新しいセッションのダイアログにしか無い）。再開は接続先の準備だけを走らせる。
    if (spec.prep && deps.localModels && !spec.prep.choice.skip && mode.kind === 'start') ({ serve, model, later } = await prepareModels(deps, deps.localModels, serve, spec));
    // 統括の規則は会話の permissions にも載せる。opencode は会話の規則を agent の規則（利用者の agent ごとの規則を含む）より後に照らすので、利用者の規則に勝つ。
    // 再開では当て直す（前の版の hangar が作った会話や、途中で書き換えられた会話でも、統括の規則にそろえる）。当て直せなければ起動しない。
    const lock = spec.handsOff ? [...ORCHESTRATOR_OPENCODE_RULES] : undefined;
    if (mode.kind === 'resume') {
      providerSessionId = mode.id;
      if (lock) await new OpencodeClient(serve, { timeoutMs: deps.requestTimeoutMs }).setSessionPermissions(providerSessionId, lock);
    } else {
      providerSessionId = await new OpencodeClient(serve, { timeoutMs: deps.requestTimeoutMs }).createSession({ directory: spec.cwd, title: spec.name, agent: spec.mode, model: modelRefOf(model), ...(lock ? { permissions: lock } : {}) });
    }
  } catch (e) {
    await deps.serves.stop(spec.hangarSessionId).catch(() => undefined);
    throw e;
  }
  // 呼ばれたときに使う agent のモデルは、会話を待たせずに裏で載せる。LM Studio の読み込みに任せると短い長さで載るため、載せ込み自体はやめない。
  if (later) void later();
  const client = new OpencodeClient(serve, { timeoutMs: deps.requestTimeoutMs });
  await putInstructions(client, providerSessionId, spec.instructions, deps.report);
  await waitForMcp(client, spec.cwd, deps);
  return { providerSessionId, serve };
}

/**
 * 起動前に、会話と agent が使う接続先の準備のコマンドを走らせる（docs/design.md「接続先の準備」）。LM Studio のモデルを整えるより先に走らせる。
 * 使う接続先は起きた serve の設定の層から読む。答えが「1 モデルに集約する」なら、そのモデルの接続先だけを使う。
 * 準備のある接続先が無ければ何もしない。失敗は ProviderPrepFailed で投げる（起動の口が serve を止めて断る）。
 */
export async function prepareProviders(deps: MaterializeDeps, preps: ProviderPreps, serve: ServeInfo, spec: LaunchSpec): Promise<void> {
  const prep = spec.prep!;
  const client = new OpencodeClient(serve, { timeoutMs: deps.requestTimeoutMs });
  const conf = prep.choice.singleModel ? null : await client.modelUses(spec.cwd);
  const refs = conf ? usesOf(conf, spec.model ?? conf.model ?? undefined).map((u) => u.ref) : [prep.choice.singleModel!];
  const ids = preps.configured(refs.flatMap((r) => (r.indexOf('/') > 0 ? [r.slice(0, r.indexOf('/'))] : [])));
  if (!ids.length) return;
  prep.run.throwIfCancelled();
  const names = new Map((await client.providerRows(spec.cwd).catch(() => [])).map((r) => [r.id, r.name]));
  for (const id of ids) await preps.prepare(id, names.get(id) ?? id, spec.hangarSessionId, prep.run);
}

/** 利用者の準備コマンドを優先し、その後で必要な LM Studio サーバーを補う。再開にも使う。 */
export async function prepareServers(deps: MaterializeDeps, servers: Pick<LmServerStarter, 'ensure'>, serve: ServeInfo, spec: LaunchSpec): Promise<void> {
  const prep = spec.prep!;
  const client = new OpencodeClient(serve, { timeoutMs: deps.requestTimeoutMs });
  const conf = prep.choice.singleModel ? null : await client.modelUses(spec.cwd);
  const uses = conf ? usesOf(conf, spec.model ?? conf.model ?? undefined) : [{ ref: prep.choice.singleModel!, uses: ['$session'] }];
  const [rows, configured] = await Promise.all([client.providerRows(spec.cwd), client.configuredBaseURLs(spec.cwd)]);
  prep.run.throwIfCancelled();
  const providers = await providerURLs(client, { cwd: spec.cwd, uses, prep: prep.run, sleep: deps.sleep }, rows, configured);
  const ids = new Set(uses.map((u) => u.ref.slice(0, u.ref.indexOf('/'))));
  for (const provider of providers) {
    prep.run.throwIfCancelled();
    if (ids.has(provider.id)) await servers.ensure(provider, prep.run);
  }
}

/**
 * 起動前に、会話のモデルがこの PC のローカルのサーバー（LM Studio など）にあるかを確かめる（docs/design.md「起動前の準備」の「モデルの有無」）。
 * opencode.json のモデルは PC の間で共有されるので、ほかの PC にだけあるモデルも候補に出る。無いモデルで起動すると、最初の発言でサーバーが 400 を返して会話が止まる。
 * 確かめるのは会話のモデル（1 モデルに集約する答え、指定、設定の既定の順）だけで、この PC でない接続先は聞かない。
 * 無ければ使えるモデルを添えて、サーバーにつながらなければそう言って、MessageError で断る（起動の口が serve を止めて断る）。
 */
export async function checkSessionModel(deps: MaterializeDeps, listing: LocalModelListing, serve: ServeInfo, spec: LaunchSpec): Promise<void> {
  const client = new OpencodeClient(serve, { timeoutMs: deps.requestTimeoutMs });
  const model = spec.prep?.choice.singleModel ?? spec.model ?? (await client.modelUses(spec.cwd)).model;
  const slash = model ? model.indexOf('/') : -1;
  if (!model || slash <= 0) return;
  const provider = model.slice(0, slash);
  const [rows, configured] = await Promise.all([client.providerRows(spec.cwd), client.configuredBaseURLs(spec.cwd)]);
  // 接続先がこの PC の opencode に無い（つないでいない、opencode.json にも無い）なら、起動しても「Model unavailable」で止まる（#698）。
  // 起きたばかりの serve は接続先の行を空で答えることがあるので、行が空のときは決めない。
  if (rows.length > 0 && !rows.some((r) => r.id === provider) && !configured.has(provider)) {
    const device = deps.deviceName?.() || msg('launchPrep.device.thisPc');
    const ids = new Set(rows.map((r) => r.id));
    const usable = (await client.models(spec.cwd).catch(() => [])).filter((m) => ids.has(m.providerID) && m.enabled && m.tools).map((m) => `${m.providerID}/${m.id}`);
    if (!usable.length) throw new MessageError(msg('launchPrep.error.modelNotOnDeviceNone', { model, device }));
    const head = usable.slice(0, AVAILABLE_SHOWN);
    const available = usable.length > head.length ? msg('launchPrep.error.listMore', { list: head, n: usable.length - head.length }) : head;
    throw new MessageError(msg('launchPrep.error.modelNotOnDevice', { model, device, available }));
  }
  const urls = await providerURLs(client, { cwd: spec.cwd, uses: [{ ref: model, uses: ['$session'] }], prep: spec.prep?.run, sleep: deps.sleep }, rows, configured);
  const r = await listing.list(urls.find((p) => p.id === provider)?.baseURL ?? null);
  spec.prep?.run.throwIfCancelled();
  const name = rows.find((x) => x.id === provider)?.name || provider;
  if (r.kind === 'unreachable') throw new MessageError(msg('launchPrep.error.serverDown', { name, url: r.origin }));
  if (r.kind !== 'listed' || r.models.includes(model.slice(slash + 1))) return;
  if (!r.models.length) throw new MessageError(msg('launchPrep.error.modelMissingNone', { model, name }));
  throw new MessageError(msg('launchPrep.error.modelMissing', { model, available: r.models.map((m) => `${provider}/${m}`) }));
}

/**
 * 起動前に、会話と agent が使うローカルのモデルを整える（docs/design.md「起動前の準備」）。
 * 使うモデルは起きた serve の設定の層から読む（場所の opencode.json も重なるので、hangar が自分で読むより確か）。
 * 答えが「1 モデルに集約する」（choice.singleModel）なら、agent と small_model のモデルをそのモデルに上書きする設定で serve を再起動、会話もそのモデルで作る。
 * 返すのは、使う serve（再起動たらその serve）と会話のモデル。
 */
export async function prepareModels(deps: MaterializeDeps, local: LocalModelsDeps, serve: ServeInfo, spec: LaunchSpec): Promise<{ serve: ServeInfo; model: string | undefined; later: () => Promise<void> }> {
  const prep = spec.prep!;
  const client = new OpencodeClient(serve, { timeoutMs: deps.requestTimeoutMs });
  const conf = await client.modelUses(spec.cwd);
  prep.run.throwIfCancelled();
  const single = prep.choice.singleModel;
  if (!single) {
    const model = spec.model ?? conf.model ?? undefined;
    const pending = await prepareWith(local, client, { hangarSessionId: spec.hangarSessionId, cwd: spec.cwd, uses: usesOf(conf, model, { primary: spec.mode ?? DEFAULT_PRIMARY }), prep: prep.run, choice: prep.choice, sleep: deps.sleep });
    return { serve, model, later: () => runLater(local, spec.hangarSessionId, pending) };
  }
  const agent = Object.fromEntries(conf.agents.filter((a) => a.model !== single).map((a) => [a.id, { model: single }]));
  const override: Record<string, unknown> = { ...(Object.keys(agent).length ? { agent } : {}), ...(conf.small && conf.small !== single ? { small_model: single } : {}) };
  if (Object.keys(override).length) {
    await deps.serves.stop(spec.hangarSessionId);
    serve = await deps.serves.ensure(spec.hangarSessionId, { configContent: hangarServeConfig(spec.mcp, serveRulesOf(deps, spec), override, deps.share?.(spec) ?? null), directory: spec.cwd, claudeSkills: deps.claudeSkills?.() ?? true });
  }
  const uses = [{ ref: single, uses: ['$session', ...(conf.small ? ['$small'] : []), ...conf.agents.map((a) => a.id)] }];
  await prepareWith(local, new OpencodeClient(serve, { timeoutMs: deps.requestTimeoutMs }), { hangarSessionId: spec.hangarSessionId, cwd: spec.cwd, uses, prep: prep.run, choice: prep.choice, sleep: deps.sleep });
  return { serve, model: single, later: async () => undefined };
}

/** 会話の主の agent の既定（opencode の build）。モードの指定が無い起動はこれで始まる。 */
const DEFAULT_PRIMARY = 'build';

/**
 * 動いている会話のモデルを整え直す（起動後に長さが足りずに落ちた通知カードの「整えて再開」）。serve は起動し直さない。
 * 利用者が頼んだので、使うモデルが短く載っていれば、手で載せたものでも載せ直す（reloadShort）。ほかのモデルは外さない。
 * model は会話のモデル（分からなければ設定の既定）。
 */
export async function prepareRunning(local: LocalModelsDeps, serve: ServeInfo, o: { hangarSessionId: string; cwd: string; model: string | null; prep: LaunchPrep; requestTimeoutMs?: number }): Promise<void> {
  const client = new OpencodeClient(serve, { timeoutMs: o.requestTimeoutMs });
  const conf = await client.modelUses(o.cwd);
  await prepareWith(local, client, { hangarSessionId: o.hangarSessionId, cwd: o.cwd, uses: usesOf(conf, o.model ?? conf.model ?? undefined), prep: o.prep, choice: {}, reloadShort: true });
}

/** 会話の最後のモデルを探すときに読む本文のページの数と大きさ。 */
const LAST_MODEL_PAGES = 5;
const LAST_MODEL_PAGE_SIZE = 100;

/**
 * 会話が最後に使ったモデル（`provider/model`）。本文を新しい順にたどり、最初に見つかった assistant か model-switched のモデルを返す。
 * model-switched は TUI の /models の後の最初の送信で入るので、切り替えた後の会話はその先のモデルになる。
 * 前の run の起動の指定（launch_params）は使わない。/models の切り替えが載らず、再開の run には指定が無いからである。
 * 見つからなければ（まだ何も送っていない会話）null で、呼び手は設定の既定のモデルを使う。
 */
export async function lastSessionModel(client: OpencodeClient, sessionId: string): Promise<string | null> {
  let cursor: string | null = null;
  for (let i = 0; i < LAST_MODEL_PAGES; i++) {
    const page = await client.messages(sessionId, { limit: LAST_MODEL_PAGE_SIZE, cursor });
    for (const m of page.data) {
      const { type, model } = (m ?? {}) as { type?: unknown; model?: unknown };
      const ref = type === 'assistant' || type === 'model-switched' ? modelOf(model) : undefined;
      if (ref?.includes('/')) return ref;
    }
    if (!page.next) return null;
    cursor = page.next;
  }
  return null;
}

/**
 * 会話のモデル、small_model、agent ごとのモデルを、モデルごとの使い手にまとめる。
 * later を渡すと、会話の始まりに要らないモデルに later を立てる（起動の後に載せる）。始まりに要るのは、会話のモデルと small_model（題名づけ）。
 * 会話のモデルが決まっていれば、hangar はそれで会話を作り、選んだ主の agent（later.primary）の model より優先される（2026-11-21 に実物で確かめた）。
 * なので、その agent のモデルは数えない。会話のモデルが無ければ、その agent のモデルが会話のモデルになるので、始まりに要るものとして数える。
 */
function usesOf(conf: { small: string | null; agents: { id: string; model: string }[] }, model: string | undefined, later?: { primary: string }): LocalModelUse[] {
  const byRef = new Map<string, { uses: string[]; now: boolean }>();
  const add = (ref: string | null | undefined, use: string, now: boolean) => {
    if (!ref) return;
    const cur = byRef.get(ref);
    byRef.set(ref, { uses: [...(cur?.uses ?? []), use], now: (cur?.now ?? false) || now });
  };
  add(model, '$session', true);
  add(conf.small, '$small', true);
  for (const a of conf.agents) {
    if (later && a.id === later.primary && model) continue;
    add(a.model, a.id, !later || a.id === later.primary);
  }
  return [...byRef].map(([ref, u]) => ({ ref, uses: u.uses, ...(u.now ? {} : { later: true }) }));
}

async function prepareWith(local: LocalModelsDeps, client: OpencodeClient, o: { hangarSessionId: string; cwd: string; uses: LocalModelUse[]; prep: LaunchPrep; choice: LaunchPrepChoice; reloadShort?: boolean; sleep?: (ms: number) => Promise<void> }): Promise<LaterLoads> {
  const [rows, configured, models] = await Promise.all([client.providerRows(o.cwd), client.configuredBaseURLs(o.cwd), client.models(o.cwd)]);
  o.prep.throwIfCancelled();
  const providers = await providerURLs(client, o, rows, configured);
  const limits = new Map(models.flatMap((m) => (m.context ? [[`${m.providerID}/${m.id}`, m.context] as const] : [])));
  return prepareLocalModels(local, { hangarSessionId: o.hangarSessionId, uses: o.uses, providers, limits, choice: o.choice, prep: o.prep, reloadShort: o.reloadShort });
}

/** 宛先の見えない接続先を聞き直す回数と間隔。行は起きてから数百 ms で出る（2.1.4 で確かめた）。 */
const PROVIDER_ROW_RETRIES = 10;
const PROVIDER_ROW_POLL_MS = 200;

/**
 * 使う接続先の baseURL。`/api/provider` の行の baseURL を先に使い、無ければ設定の層の baseURL を使う。
 * 起きたばかりの serve は `/api/provider` をしばらく空で答えるので、設定の層を先に頼る（待ちの長さに頼らない）。
 * 設定に baseURL の無い接続先（opencode に組み込みの宛先）だけは、行が出るまで短く聞き直す。出なければ諦める。
 */
async function providerURLs(client: OpencodeClient, o: { cwd: string; uses: LocalModelUse[]; prep?: Pick<LaunchPrep, 'throwIfCancelled'>; sleep?: (ms: number) => Promise<void> }, rows: OpencodeProviderRow[], configured: ReadonlyMap<string, string>): Promise<{ id: string; baseURL: string | null }[]> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms); }));
  const ids = [...new Set(o.uses.flatMap((u) => (u.ref.indexOf('/') > 0 ? [u.ref.slice(0, u.ref.indexOf('/'))] : [])))];
  const unseen = () => ids.filter((id) => !configured.has(id) && !rows.some((r) => r.id === id));
  for (let i = 0; i < PROVIDER_ROW_RETRIES && unseen().length; i++) {
    await sleep(PROVIDER_ROW_POLL_MS);
    o.prep?.throwIfCancelled();
    rows = await client.providerRows(o.cwd);
  }
  const byRow = new Map(rows.map((r) => [r.id, r.baseURL]));
  return [...new Set([...byRow.keys(), ...configured.keys()])].map((id) => ({ id, baseURL: byRow.get(id) ?? configured.get(id) ?? null }));
}

/** 追記を差し込む。段が無ければ何もしない。失敗は知らせるだけで投げない。 */
export async function putInstructions(client: OpencodeClient, providerSessionId: string, entries: readonly InjectionEntry[], report: MaterializeDeps['report']): Promise<void> {
  const value = instructionValue(entries);
  if (value === null) return;
  try {
    await client.putInstruction(providerSessionId, HANGAR_INSTRUCTION_KEY, value);
  } catch (e) {
    report('instructions', e);
  }
}

/** hangar の MCP が connected になるまで待つ。failed なら待つのをやめ、上限を過ぎてもやめる。どちらも知らせるだけで投げない。 */
async function waitForMcp(client: OpencodeClient, directory: string, deps: MaterializeDeps): Promise<void> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms); }));
  const deadline = Date.now() + (deps.mcpWaitMs ?? 15_000);
  let last = 'unknown';
  for (;;) {
    try {
      last = (await client.mcpStatus(directory)).find((x) => x.name === HANGAR_MCP_NAME)?.status ?? 'missing';
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
    if (last === 'connected') return;
    if (last === 'failed') break;
    if (Date.now() >= deadline) break;
    await sleep(deps.mcpPollMs ?? 250);
  }
  deps.report('mcp', new Error(`the hangar MCP server is not connected (${last})`));
}
