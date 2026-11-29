import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isSafeRelPath, type RetentionPreviewLine, type ConfigApplyOrderItemDto, type ConfigExecMark, type ConfigInboxOp, type ConfigItemKind } from '@agent-hangar/shared';
import type { Db } from '../../db/open.ts';
import { diffLines } from '../../config/jsonTextEdit.ts';
import { readApplyOrder } from './applyOrder.ts';
import { GENERATION_META, STAMP_RE, stampLabel } from './backups.ts';
import { ConfigBase } from './base.ts';
import { otherRefLabelTarget, parseItemId, type ItemRef } from './ids.ts';
import { readInbox, readInboxBlob, readMergedBlob } from './inbox.ts';
import { applyOrderPath, configBackupsDir } from './paths.ts';
import { isAbsolutePathRule, valueFits } from './settingsSort.ts';
import type { HostOs } from './targets/hookCommands.ts';
import { planApplyAll, planApplyAllFiles, runApplyAll } from './applyAll.ts';
import { targetNameOfId } from './targets/index.ts';

/**
 * 設定の同期の「適用」と「世代へ戻す」。`~/.claude` に書く唯一の場所である（全体計画の D9）。
 * 呼ぶのは、CLI の hangar config apply と hangar config restore、および Rust 側の命令（どちらも同じこの処理を走らせる）だけで、サーバは呼ばない。
 *
 * 適用の流れ：
 * 1. 指示書（sync/config/applyOrder.ts）を読み、inbox（他の PC の束を開いたコピー）と突き合わせて、全項目が書ける状態かを先に確かめる。
 *    1 つでも合わなければ何も書かずに断る（束が更新されて指示書が古くなったとき、書き込み先が id と合わないとき、リンクや通常でないファイルが途中にあるとき）。
 * 2. 書き込む先の元の中身を、世代（`<hangar のディレクトリ>/backups/claude-config/<時刻>/`）に控える。新しく作る先の印も世代の記録に残す。
 * 3. 書く（一時ファイルに書いて rename）。途中で失敗したら、世代から元へ戻し、世代は消し、指示書は残す。
 * 4. 基準（config_base）を更新する。ここで失敗しても、書いたファイルを元へ戻す。
 * 5. 指示書を消す。古い世代は 20 個までに保つ。
 *
 * 運ばれてきた項目に実行の許可は付けない（旧実装は降りたスクリプトに付けていたが、他の PC からの実行経路になる）。
 * ローカルの絶対パスの権限の規則は、受信した規則で消さずに残す（その規則は他の PC に運ばれないので、受信した側には元から無い）。
 */

export type ApplyErrorCode =
  | 'no-order' | 'broken-order' | 'stale' | 'unsafe' | 'bad-content' | 'settings-unreadable' | 'write-failed'
  | 'bad-name' | 'no-generation' | 'changed' | 'unknown-target'
  | 'unsupported' | 'no-history' | 'not-in-history' | 'already-undone' | 'not-in-generation';

/** 利用者に見せる失敗。message は日本語の 1 文で、そのまま端末や Rust 側のダイアログに出す。 */
export class ApplyError extends Error {
  constructor(readonly code: ApplyErrorCode, message: string) {
    super(message);
    this.name = 'ApplyError';
  }
}

const KEEP_GENERATIONS = 20;
const INSTRUCTION_KINDS = new Set<ConfigItemKind>(['skills', 'commands', 'agents']);
const PERMISSION_LISTS = new Set(['allow', 'ask', 'deny']);

export type ApplyAct = 'write' | 'remove' | 'keep';

export type ApplyPlanItem = {
  id: string;
  kind: ConfigItemKind;
  op: ConfigInboxOp;
  take: 'remote' | 'mine';
  /** 画面に出す名前。ファイルは設定の入れ物からの相対パス、settings は鍵、メモリは memory/ の下のパス。 */
  label: string;
  marks: ConfigExecMark[];
  /** write は中身を書く、remove は消す、keep はローカル側を残す（競合で自分を採る）。 */
  act: ApplyAct;
};

export type ApplyPlan = {
  createdAt: number;
  items: ApplyPlanItem[];
  counts: { create: number; overwrite: number; delete: number; conflictRemote: number; conflictMine: number };
  byKind: Partial<Record<ConfigItemKind, number>>;
  /** 書き込む skills、commands、agents の数。Claude が読んで実行する指示なので、確認で他と分けて見せる。 */
  instructions: number;
  /** 書き込む項目のうち、フック、コマンド実行、スクリプトの印のあるもの。 */
  exec: ApplyPlanItem[];
};

type Prepared = { item: ConfigApplyOrderItemDto; plan: ApplyPlanItem; ref: ItemRef; content: Buffer | null; value: unknown };

// ---- 指示書と inbox の突き合わせ ----

export function loadOrder(home: string) {
  const order = readApplyOrder(home);
  if (order && order.items.length > 0) return order;
  if (order || !fs.existsSync(applyOrderPath(home))) throw new ApplyError('no-order', '適用内容がありません。Hangar の設定で、適用する項目を選んでください。');
  throw new ApplyError('broken-order', '適用内容が壊れているか、読み取れない形式です。Hangar の設定で、適用する項目を選び直してください。');
}

/** 指示書の書き込み先が、id から決まる場所と同じか。違えば、指示書は信用しない。 */
function targetMatches(ref: ItemRef, target: string): boolean {
  if (ref.type === 'file') return target === ref.rel;
  if (ref.type === 'settings') return target === `settings.json#${ref.key}`;
  if (ref.type !== 'memory') return false; // Claude 以外の対象（Codex、opencode）の項目は Claude の適用では書かない（各対象の write が書く）
  const m = /^projects\/[A-Za-z0-9-]+\/memory\/(.+)$/.exec(target);
  return !!m && isSafeRelPath(target) && m[1] === ref.rel;
}

const labelOf = (ref: ItemRef): string => (ref.type === 'file' ? ref.rel : ref.type === 'settings' ? ref.key : ref.type === 'memory' ? `memory/${ref.rel}` : otherRefLabelTarget(ref).label);

function contentFits(key: string, v: unknown): boolean {
  if (key.startsWith('permissions.')) {
    const sub = key.slice('permissions.'.length);
    if (PERMISSION_LISTS.has(sub)) return Array.isArray(v) && v.every((r) => typeof r === 'string');
    return typeof v === 'string';
  }
  return valueFits(key, v);
}

/** apply.ts の書き方（`~/.claude` のファイル、settings の鍵、メモリ）で書く対象。ほかの対象の項目は、ここでは見ない（各対象の write が書く）。 */
const CLAUDE_WRITERS = new Set(['claude', 'claude-keys2']);

function prepare(home: string): { createdAt: number; items: Prepared[] } {
  const order = loadOrder(home);
  const inbox = readInbox(home);
  const stale = (id: string): ApplyError => new ApplyError('stale', `適用内容の項目が、現在の受信内容と一致しません（${id}）。他の PC の設定が更新された可能性があります。Hangar の設定で、適用する項目を選び直してください。`);
  const seen = new Set<string>();
  const items: Prepared[] = [];
  for (const item of order.items) {
    // 所有者の無い id は、対象が Claude だけだった頃と同じに claude として数え、下の parseItemId で断る。
    if (!CLAUDE_WRITERS.has(targetNameOfId(item.id))) continue;
    const parsed = parseItemId(item.id);
    if (!parsed || seen.has(item.id)) throw new ApplyError('broken-order', '適用内容が壊れています（項目が重なっています）。Hangar の設定で、適用する項目を選び直してください。');
    seen.add(item.id);
    if (!targetMatches(parsed.ref, item.target)) throw new ApplyError('unsafe', `適用内容の書き込み先が項目と一致しません（${item.id}）。書き込みません。`);
    const remoteGone = item.sha256 === '';
    if (item.take === 'mine' && item.op !== 'conflict') throw new ApplyError('broken-order', '適用内容が壊れています（競合でない項目でこの PC の内容を採用する指定があります）。');
    if (item.take === 'remote' && (item.op === 'delete') !== remoteGone && item.op !== 'conflict') throw new ApplyError('broken-order', '適用内容が壊れています（操作と指紋が合いません）。');
    // 合わせた中身を書くのは、メモリの索引の競合で他の PC 側を採る形のときだけ（サーバの自動の統合が書く）。
    if (item.merged !== undefined && (item.take !== 'remote' || item.op !== 'conflict' || remoteGone || parsed.ref.type !== 'memory' || parsed.ref.rel !== 'MEMORY.md')) {
      throw new ApplyError('broken-order', '適用内容が壊れています（統合した中身を書けない項目です）。');
    }
    const act: ApplyAct = item.take === 'mine' ? 'keep' : remoteGone ? 'remove' : 'write';
    let marks: ConfigExecMark[] = [];
    let content: Buffer | null = null;
    let value: unknown;
    if (remoteGone) {
      if (inbox.some((e) => e.items.some((i) => i.id === item.id))) throw stale(item.id);
    } else {
      const holder = inbox.find((e) => e.deviceId === item.fromDeviceId);
      const mi = holder?.items.find((i) => i.id === item.id && i.sha256 === item.sha256);
      if (!mi) throw stale(item.id);
      marks = mi.marks;
      if (act === 'write') {
        const want = item.merged ?? item.sha256;
        const blob = item.merged ? readMergedBlob(home, item.merged) : readInboxBlob(home, item.fromDeviceId, item.sha256);
        if (!blob || crypto.createHash('sha256').update(blob).digest('hex') !== want) throw stale(item.id);
        content = blob;
        if (parsed.ref.type === 'settings') {
          try { value = JSON.parse(blob.toString('utf8')); } catch { throw new ApplyError('bad-content', `受信した設定の値を読み込めません（${item.id}）。`); }
          if (!contentFits(parsed.ref.key, value)) throw new ApplyError('bad-content', `受信した設定の値が、キーの型に合いません（${item.id}）。`);
        }
      }
    }
    const plan: ApplyPlanItem = { id: item.id, kind: parsed.kind, op: item.op, take: item.take, label: labelOf(parsed.ref), marks, act };
    items.push({ item, plan, ref: parsed.ref, content, value });
  }
  return { createdAt: order.createdAt, items };
}

/** 確認に出す見立て。何も書かない。指示書が適用できる状態でなければ ApplyError。全部の対象の項目を数える（applyAll.ts）。 */
export function planApply(o: PlanPaths): ApplyPlan { return planApplyAll(o); }

/** Claude の書き方で書く項目だけの見立て（対象 claude と claude-keys2 の planWrite）。 */
export function planClaude(o: { home: string }): ApplyPlan {
  const { createdAt, items } = prepare(o.home);
  const counts = { create: 0, overwrite: 0, delete: 0, conflictRemote: 0, conflictMine: 0 };
  const byKind: Partial<Record<ConfigItemKind, number>> = {};
  const plans = items.map((p) => p.plan);
  for (const p of plans) {
    if (p.op === 'conflict') counts[p.take === 'mine' ? 'conflictMine' : 'conflictRemote']++;
    else counts[p.op]++;
    byKind[p.kind] = (byKind[p.kind] ?? 0) + 1;
  }
  const writes = plans.filter((p) => p.act === 'write');
  return {
    createdAt, items: plans, counts, byKind,
    instructions: writes.filter((p) => INSTRUCTION_KINDS.has(p.kind)).length,
    exec: writes.filter((p) => p.marks.length > 0),
  };
}

// ---- 書き込み先の安全 ----

/**
 * claudeDir の下の相対パスが、書いてよい場所か。途中にリンクがある、途中が通常のディレクトリでない、
 * 末尾が通常のファイルでない、のどれかなら ApplyError。まだ無い部分は、あってよい。
 * claudeDir 自体がリンクであることは構わない（会社と大学で入れ物を切り替える使い方がある）。
 */
export function assertSafeTarget(claudeDir: string, rel: string): void {
  if (!isSafeRelPath(rel)) throw new ApplyError('unsafe', `書き込み先の形が不正です（${rel}）。書きません。`);
  const segs = rel.split('/');
  let cur = claudeDir;
  for (let i = 0; i < segs.length; i++) {
    cur = path.join(cur, segs[i]!);
    let st: fs.Stats;
    try { st = fs.lstatSync(cur); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new ApplyError('unsafe', `書き込み先を調べられません（${rel}）。書きません。`);
    }
    if (st.isSymbolicLink()) throw new ApplyError('unsafe', `書き込み先の途中にシンボリックリンクがあります（${rel}）。リンクの先へは書きません。`);
    const last = i === segs.length - 1;
    if (last ? !st.isFile() : !st.isDirectory()) throw new ApplyError('unsafe', `書き込み先が通常のファイルまたはディレクトリではありません（${rel}）。書きません。`);
  }
}

// ---- 世代 ----

export type GenerationMeta = {
  version: 1;
  kind: 'apply' | 'restore';
  createdAt: number;
  /** この世代を取った時点で無かった先。戻すときに消す。 */
  created: string[];
  /** この世代を取った時点で無かったディレクトリ。戻すとき、空なら消す。 */
  createdDirs: string[];
  /** この世代を取った時点の基準（項目の id から指紋。行が無かったものは null）。 */
  base: Record<string, string | null>;
};

const isMeta = (v: unknown): v is GenerationMeta => {
  const m = v as Partial<GenerationMeta> | null;
  const strs = (a: unknown): boolean => Array.isArray(a) && a.every((x) => typeof x === 'string');
  return !!m && m.version === 1 && strs(m.created) && strs(m.createdDirs) && !!m.base && typeof m.base === 'object' && Object.values(m.base).every((x) => x === null || typeof x === 'string');
};

function readMeta(dir: string): GenerationMeta | null {
  try {
    const v: unknown = JSON.parse(fs.readFileSync(path.join(dir, GENERATION_META), 'utf8'));
    return isMeta(v) ? v : null;
  } catch { return null; }
}

export const fileOf = (root: string, rel: string): string => path.join(root, ...rel.split('/'));

export function writeAtomic(file: string, data: Buffer | string, mode: number): void {
  const tmp = `${file}.hangar-tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, data, { mode });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** 先の元の中身を新しい世代に控える。控えるものが無くても、作った印のために世代は作る。 */
export function takeGeneration(o: { home: string; claudeDir: string; rels: string[]; baseIds: string[]; base: ConfigBase | null; now: number; kind: GenerationMeta['kind']; backups?: string }): { name: string; dir: string } {
  const root = o.backups ?? configBackupsDir(o.home);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  let ts = o.now;
  let name = stampLabel(ts);
  for (let tries = 0; ; tries++) {
    try { fs.mkdirSync(path.join(root, name), { mode: 0o700 }); break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || tries > 3600) throw e;
      ts += 1000;
      name = stampLabel(ts);
    }
  }
  const dir = path.join(root, name);
  try {
    const created: string[] = [];
    const createdDirs = new Set<string>();
    for (const rel of o.rels) {
      const src = fileOf(o.claudeDir, rel);
      const segs = rel.split('/');
      for (let i = 1; i < segs.length; i++) {
        const d = segs.slice(0, i).join('/');
        if (!fs.existsSync(fileOf(o.claudeDir, d))) createdDirs.add(d);
      }
      if (fs.existsSync(src)) {
        fs.mkdirSync(path.dirname(fileOf(dir, rel)), { recursive: true });
        fs.copyFileSync(src, fileOf(dir, rel));
      } else created.push(rel);
    }
    const prev = o.base ? o.base.all() : new Map<string, string>();
    const meta: GenerationMeta = { version: 1, kind: o.kind, createdAt: o.now, created, createdDirs: [...createdDirs], base: Object.fromEntries(o.baseIds.map((id) => [id, prev.get(id) ?? null])) };
    fs.writeFileSync(path.join(dir, GENERATION_META), JSON.stringify(meta) + '\n', { mode: 0o600 });
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new ApplyError('write-failed', `バックアップの世代を作れませんでした（${errText(e)}）。何も書き込んでいません。`);
  }
  return { name, dir };
}

/** 世代の中のファイルの相対パス（記録は含まない）。リンクは読まない。 */
function generationFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, rel: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else if (!(rel === '' && e.name === GENERATION_META)) out.push(r);
    }
  };
  walk(dir, '');
  return out.sort();
}

/** 世代の中身を claudeDir へ戻し、世代の取った時点で無かった先と、そのときのディレクトリを消す。 */
function putBack(claudeDir: string, dir: string, files: string[], meta: GenerationMeta | null): void {
  for (const rel of files) {
    const dest = fileOf(claudeDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.hangar-tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try { fs.copyFileSync(fileOf(dir, rel), tmp); fs.renameSync(tmp, dest); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  }
  if (!meta) return;
  for (const rel of meta.created) fs.rmSync(fileOf(claudeDir, rel), { force: true });
  for (const d of [...meta.createdDirs].sort((a, b) => b.split('/').length - a.split('/').length)) {
    try { fs.rmdirSync(fileOf(claudeDir, d)); } catch { /* 空でなければ、利用者の物が入っているので残す */ }
  }
}

/** 古い世代を消して、新しい 20 個に保つ。時刻の名前でないもの（removed など）は触らない。 */
export function pruneGenerations(home: string, backups?: string): void {
  const root = backups ?? configBackupsDir(home);
  let names: string[];
  try { names = fs.readdirSync(root).filter((n) => STAMP_RE.test(n)).sort(); } catch { return; }
  for (const n of names.slice(0, Math.max(0, names.length - KEEP_GENERATIONS))) {
    try { fs.rmSync(path.join(root, n), { recursive: true, force: true }); } catch { /* 消せなくても控えは残る。次の機会に回す */ }
  }
}

export const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** 世代の中身を root へ戻し、世代を消す。基準は戻さない（呼び手が戻す）。複数の対象の適用の途中で失敗したとき、先に書いた対象を戻すのに使う。 */
export function undoGeneration(root: string, dir: string): void {
  putBack(root, dir, generationFiles(dir), readMeta(dir));
  fs.rmSync(dir, { recursive: true, force: true });
}

/** 世代へ戻す途中の失敗を、世代から元へ戻す。戻せなければ、世代を残して手で戻す手掛かりを返す。 */
export function rollback(claudeDir: string, gen: { name: string; dir: string }, cause: unknown, what: string): ApplyError {
  try {
    putBack(claudeDir, gen.dir, generationFiles(gen.dir), readMeta(gen.dir));
    fs.rmSync(gen.dir, { recursive: true, force: true });
    return new ApplyError('write-failed', `${what}に失敗したため、元の状態に戻しました（${errText(cause)}）。`);
  } catch (e2) {
    return new ApplyError('write-failed', `${what}に失敗し（${errText(cause)}）、元に戻す途中でも失敗しました（${errText(e2)}）。バックアップの世代 ${gen.name} から、hangar config restore ${gen.name} で戻してください。`);
  }
}

// ---- settings.json ----

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export type SettingsEdit = { key: string; value: unknown; remove: boolean };

/** settings.json の文字列に、鍵ごとの編集を当てる。並びと字下げと末尾の改行は保つ。 */
export function editSettings(text: string | null, edits: SettingsEdit[]): string {
  const unreadable = (why: string): ApplyError => new ApplyError('settings-unreadable', `settings.json を読み込めないため、設定のキーは書き込みません（${why}）。`);
  let obj: Record<string, unknown> = {};
  if (text !== null) {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw unreadable('JSON として読めません'); }
    if (!isObject(parsed)) throw unreadable('中身がオブジェクトではありません');
    obj = parsed;
  }
  for (const e of edits) {
    if (!e.key.startsWith('permissions.')) {
      if (e.remove) delete obj[e.key]; else obj[e.key] = e.value;
      continue;
    }
    const sub = e.key.slice('permissions.'.length);
    if (obj.permissions !== undefined && !isObject(obj.permissions)) throw unreadable('permissions がオブジェクトではありません');
    const perms = (obj.permissions as Record<string, unknown> | undefined) ?? {};
    if (PERMISSION_LISTS.has(sub)) {
      // ローカルの絶対パスの規則は、他の PC には運ばれていない。受信した規則で消さずに残す。
      const local = Array.isArray(perms[sub]) ? (perms[sub] as unknown[]).filter((r): r is string => typeof r === 'string' && isAbsolutePathRule(r)) : [];
      const incoming = e.remove ? [] : (e.value as string[]);
      const merged = [...incoming, ...local.filter((r) => !incoming.includes(r))];
      if (merged.length === 0 && e.remove) delete perms[sub]; else perms[sub] = merged;
    } else if (e.remove) delete perms[sub];
    else perms[sub] = e.value;
    obj.permissions = perms;
  }
  const indent = text === null ? '  ' : (/^[ \t]+(?=")/m.exec(text)?.[0] ?? '  ');
  const newline = text === null || text.endsWith('\n');
  return JSON.stringify(obj, null, indent) + (newline ? '\n' : '');
}

// ---- 適用 ----

type FileOp = { rel: string; remove: boolean; data: Buffer | string | null };

export type ApplyResult = {
  /** 控えた世代の名前。書くものが無かった（ローカル側を残すだけの）ときは null。 */
  generation: string | null;
  written: number;
  removed: number;
  keptMine: number;
  /** 書いた、または消した先（設定の入れ物からの相対パス）。 */
  files: string[];
  /** 対象ごとの控えの世代（複数の対象に書いたとき。applyAll.ts）。 */
  generations?: { target: string; name: string }[];
};

/**
 * 書く先の入れ物。対象ごとの入れ物は、Rust 側と CLI が渡す（省くと既定の場所。試験は必ず一時のディレクトリを渡す）。
 * 各対象の write と planWrite は、これを受けて自分の入れ物だけを見る。
 */
export type WritePaths = {
  home: string;
  claudeDir: string;
  /** `$CODEX_HOME`、既定 `~/.codex`。 */
  codexHome?: string;
  /** opencode の設定の保存先、既定 `~/.config/opencode`。 */
  opencodeDir?: string;
  /** 共通の skills の保存先、`~/.agents/skills`。 */
  agentsSkillsDir?: string;
  /** Claude の `~/.claude.json`（MCP の対象が書く）。 */
  claudeJsonPath?: string;
  /** 利用者のホーム（フックのコマンドの `~` を読み替える）。省くと os.homedir()。 */
  userHome?: string;
  /** ファイルがあるかの判定の差し替え口（MCP の起動コマンドの保留）。省くとこの PC の fs。 */
  exists?: (p: string) => boolean;
  /** この PC の OS（受信したフックの送り手の OS と比べる。送り手の OS は inbox の meta.os）。省くと process.platform。 */
  hostOs?: HostOs;
};

/** 見立て（planWrite）に渡す口。項目の数え方だけなので、入れ物は無くてもよい。 */
export type PlanPaths = Partial<WritePaths> & { home: string };

export type ApplyOptions = WritePaths & {
  db: Db;
  /** 試験が、書いた直後に別のプロセスが書き換えたことにする口（Codex の config.toml の読み直し）。 */
  afterWrite?: (rel: string) => void;
  now?: () => number;
  /** 試験が書き込みの途中の失敗を発生させるための口。ファイルへ触る前に、何番目の操作かを渡す。 */
  onWrite?: (rel: string, index: number) => void;
  /** 承認ダイアログで見せたときの、書く先の指紋（planApplyFiles の fingerprint）。違えば何も書かずに changed で断る。 */
  expect?: string;
};

/** 指示書の項目から、ファイルごとの書き込みを作る。settings.json の鍵はまとめて 1 つの書き込みにする。書き込み先の安全もここで確かめる。 */
function buildOps(claudeDir: string, items: Prepared[], read?: PlanReader): FileOp[] {
  const ops: FileOp[] = [];
  const settings: SettingsEdit[] = [];
  for (const p of items) {
    if (p.plan.act === 'keep') continue;
    if (p.ref.type === 'settings') { settings.push({ key: p.ref.key, value: p.value, remove: p.plan.act === 'remove' }); continue; }
    ops.push({ rel: p.item.target, remove: p.plan.act === 'remove', data: p.content });
  }
  for (const op of ops) assertSafeTarget(claudeDir, op.rel);
  if (settings.length > 0) {
    assertSafeTarget(claudeDir, 'settings.json');
    let text: string | null = null;
    if (read) text = read(fileOf(claudeDir, 'settings.json'))?.toString('utf8') ?? null;
    else try { text = fs.readFileSync(fileOf(claudeDir, 'settings.json'), 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new ApplyError('settings-unreadable', 'settings.json を読み込めないため、設定のキーは書き込みません。'); }
    ops.push({ rel: 'settings.json', remove: false, data: editSettings(text, settings) });
  }
  return ops;
}

// ---- 承認ダイアログに見せる中身と、書く直前の確かめ ----

/** 見立ての中で、前の対象が書くはずの中身を返す読み手（同じファイルを 2 つの対象が書くとき）。無いものは null。 */
export type PlanReader = (abs: string) => Buffer | null;
/** 対象ごとの見立ての 1 つの書く先。after は書いた後の中身で、null は消す。volatile は指紋に入れない（サーバが常に書き換えるもの）。 */
export type PlannedOp = { rel: string; path: string; after: Buffer | string | null; volatile?: true };

/** 承認ダイアログに見せる 1 つの書く先。op は、create（無いので作る）、modify（書き換える）、remove（消す）。binary は文字でないので差分を出さないもの。 */
export type PlannedFile = { rel: string; path: string; op: 'create' | 'modify' | 'remove'; lines: RetentionPreviewLine[]; binary: boolean; /** 書く先の対象（Claude だけのときは省く）。 */ target?: string };
/** fingerprint は、書く先の今の中身の指紋。書く直前に比べ、違えば書かない（hangar config apply と restore の --expect）。 */
export type PlannedFiles = { files: PlannedFile[]; fingerprint: string };

/** 差分に出す行の上限。 */
const MAX_PLAN_LINES = 200;

export function readBuf(file: string): Buffer | null {
  try { return fs.readFileSync(file); } catch { return null; }
}

/** 書く先の今の中身の指紋。無いものは null として数える。 */
export function localFingerprint(claudeDir: string, rels: string[]): string {
  const parts = [...new Set(rels)].sort().map((rel) => {
    const b = readBuf(fileOf(claudeDir, rel));
    return [rel, b === null ? null : crypto.createHash('sha256').update(b).digest('hex')];
  });
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export const changedError = () => new ApplyError('changed', '確認した後に、書く先のファイルが変わりました。何も書き込んでいません。もう一度、書く中身を確かめてください。');

/** 1 つの書く先の見せ方。before は今の中身（無ければ null）、after は書いた後の中身（消すなら null）。 */
export function plannedFile(claudeDir: string, rel: string, before: Buffer | null, after: Buffer | string | null): PlannedFile {
  const op = after === null ? 'remove' : before === null ? 'create' : 'modify';
  const a = after === null ? null : Buffer.isBuffer(after) ? after : Buffer.from(after);
  const binary = (before?.includes(0) ?? false) || (a?.includes(0) ?? false);
  const lines = binary ? [] : diffLines(before?.toString('utf8') ?? '', a?.toString('utf8') ?? '').slice(0, MAX_PLAN_LINES);
  return { rel, path: fileOf(claudeDir, rel), op, lines, binary };
}

/** 適用の見立てを、書く先のファイルごとに作る。何も書かない。指示書が適用できる状態でなければ ApplyError。全部の対象の書く先を並べる（applyAll.ts）。 */
export function planApplyFiles(o: WritePaths): PlannedFiles { return planApplyAllFiles(o); }

/** Claude の書き方で書く項目の書く先（対象 claude の planOps）。 */
export function planClaudeOps(o: WritePaths, read?: PlanReader): PlannedOp[] {
  const { items } = prepare(o.home);
  return buildOps(o.claudeDir, items, read).map((op) => ({ rel: op.rel, path: fileOf(o.claudeDir, op.rel), after: op.remove ? null : op.data }));
}


function updateBase(db: Db, items: Prepared[], now: number): void {
  const base = new ConfigBase(db);
  db.transaction(() => {
    for (const p of items) {
      // 書いた項目は、ローカルと他の PC が同じになった。消した項目と、競合で他の PC が消していたローカル側を残す項目は、行を消す（ローカルだけの項目になる）。
      // 競合でローカル側を採る項目は、基準を他の PC の指紋に合わせる。ローカル側が他の PC と前回の共通より新しいことになり、次の同期でローカル側が送られる。
      if (p.item.sha256 !== '' && p.plan.act !== 'remove') base.set(p.item.id, p.item.sha256, now);
      else base.remove(p.item.id);
    }
  })();
}

/**
 * 指示書のとおりに書く。項目を所有者の対象ごとに分けて、各対象の write を呼ぶ（applyAll.ts）。
 * 失敗したら元へ戻し、指示書は残して ApplyError を投げる。全部書けたら指示書を消す。
 */
export function runApply(o: ApplyOptions): ApplyResult { return runApplyAll(o); }

/** 指示書のうち Claude の書き方で書く項目を `~/.claude` へ書く（対象 claude と claude-keys2 の write）。失敗したら元へ戻す。指示書は消さない（呼び手が消す）。 */
export function writeClaude(o: ApplyOptions): ApplyResult {
  const now = o.now ? o.now() : Date.now();
  const { items } = prepare(o.home);
  const ops = buildOps(o.claudeDir, items);
  if (o.expect !== undefined && localFingerprint(o.claudeDir, ops.map((op) => op.rel)) !== o.expect) throw changedError();
  const keptMine = items.filter((p) => p.plan.act === 'keep').length;
  const done = (generation: string | null): ApplyResult => ({
    generation, keptMine,
    written: ops.filter((op) => !op.remove).length, removed: ops.filter((op) => op.remove).length,
    files: ops.map((op) => op.rel),
  });

  if (ops.length === 0) {
    try { updateBase(o.db, items, now); } catch (e) { throw new ApplyError('write-failed', `基準の更新に失敗しました（${errText(e)}）。適用内容は削除していません。`); }
    return done(null);
  }

  const gen = takeGeneration({ home: o.home, claudeDir: o.claudeDir, rels: ops.map((op) => op.rel), baseIds: items.map((p) => p.item.id), base: new ConfigBase(o.db), now, kind: 'apply' });
  try {
    ops.forEach((op, i) => {
      o.onWrite?.(op.rel, i);
      const dest = fileOf(o.claudeDir, op.rel);
      if (op.remove) { fs.rmSync(dest, { force: true }); return; }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      // 権限はローカルのものを保つ。新しいファイルは、settings.json だけ自分専用にする。実行の許可は付けない。
      let mode = op.rel === 'settings.json' ? 0o600 : 0o644;
      try { mode = fs.statSync(dest).mode & 0o777; } catch { /* 新しいファイル */ }
      writeAtomic(dest, op.data as Buffer | string, mode);
    });
    updateBase(o.db, items, now);
  } catch (e) {
    throw rollback(o.claudeDir, gen, e, '書き込み');
  }
  pruneGenerations(o.home);
  return done(gen.name);
}

// ---- 世代へ戻す ----

export type RestorePlan = {
  name: string;
  /** 世代の中身を書き戻す先。 */
  restore: string[];
  /** その世代の時点で無かった先。あれば消す。 */
  remove: string[];
};

/** 世代へ戻す口。claudeDir は戻す先の入れ物（対象ごとに違う）、backups は世代の保存先（省くと Claude の保存先）。 */
export type RestoreOptions = { home: string; claudeDir: string; name: string; backups?: string };

export function openGeneration(home: string, name: string, backups?: string): { dir: string; meta: GenerationMeta | null; files: string[] } {
  if (!STAMP_RE.test(name)) throw new ApplyError('bad-name', `世代の名前が正しくありません（${name}）。hangar config restore で一覧を確認してください。`);
  const dir = path.join(backups ?? configBackupsDir(home), name);
  let isDir = false;
  try { isDir = fs.lstatSync(dir).isDirectory(); } catch { /* 無い */ }
  if (!isDir) throw new ApplyError('no-generation', `その世代がありません（${name}）。hangar config restore で一覧を確認してください。`);
  return { dir, meta: readMeta(dir), files: generationFiles(dir) };
}

export function planRestore(o: RestoreOptions): RestorePlan {
  const g = openGeneration(o.home, o.name, o.backups);
  const remove = (g.meta?.created ?? []).filter((rel) => fs.existsSync(fileOf(o.claudeDir, rel)));
  for (const rel of [...g.files, ...remove]) assertSafeTarget(o.claudeDir, rel);
  return { name: o.name, restore: g.files, remove };
}

/** 世代へ戻す見立てを、書く先のファイルごとに作る。何も書かない。 */
export function planRestoreFiles(o: RestoreOptions): PlannedFiles {
  const plan = planRestore(o);
  const g = openGeneration(o.home, o.name, o.backups);
  const files = [
    ...plan.restore.map((rel) => plannedFile(o.claudeDir, rel, readBuf(fileOf(o.claudeDir, rel)), readBuf(fileOf(g.dir, rel)) ?? Buffer.alloc(0))),
    ...plan.remove.map((rel) => plannedFile(o.claudeDir, rel, readBuf(fileOf(o.claudeDir, rel)), null)),
  ];
  return { files, fingerprint: localFingerprint(o.claudeDir, [...plan.restore, ...plan.remove]) };
}

export type RestoreResult = {
  restored: string[];
  removed: string[];
  /** 戻す前の状態を控えた世代。これを戻せば、戻しを取り消せる。 */
  safety: string;
  /** 基準を、適用の前の値へ戻したか。DB を渡さなかったとき、記録の無い古い世代のときは false。 */
  baseReverted: boolean;
};

/** 世代の中身へ戻す。戻す前の状態を、新しい世代として控える。 */
export function runRestore(o: RestoreOptions & { db?: Db; now?: () => number; expect?: string }): RestoreResult {
  const now = o.now ? o.now() : Date.now();
  const plan = planRestore(o);
  if (o.expect !== undefined && localFingerprint(o.claudeDir, [...plan.restore, ...plan.remove]) !== o.expect) throw changedError();
  const g = openGeneration(o.home, o.name, o.backups);
  const baseIds = g.meta ? Object.keys(g.meta.base) : [];
  const safety = takeGeneration({ home: o.home, claudeDir: o.claudeDir, rels: [...plan.restore, ...(g.meta?.created ?? [])], baseIds, base: o.db ? new ConfigBase(o.db) : null, now, kind: 'restore', backups: o.backups });
  let baseReverted = false;
  try {
    putBack(o.claudeDir, g.dir, g.files, g.meta);
    if (o.db && g.meta) {
      const base = new ConfigBase(o.db);
      o.db.transaction(() => { for (const [id, sha] of Object.entries(g.meta!.base)) { if (sha === null) base.remove(id); else base.set(id, sha, now); } })();
      baseReverted = true;
    }
  } catch (e) {
    throw rollback(o.claudeDir, safety, e, '戻す操作');
  }
  pruneGenerations(o.home, o.backups);
  return { restored: plan.restore, removed: plan.remove, safety: safety.name, baseReverted };
}
