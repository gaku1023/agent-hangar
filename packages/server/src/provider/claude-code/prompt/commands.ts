import fs from 'node:fs';
import path from 'node:path';
import type { PromptCommandDto, PromptCommandSource } from '@agent-hangar/shared';
import { parseFrontmatter } from './frontmatter.ts';
import { firstPromptUses } from './history.ts';
import { DEFAULT_LANGUAGE, translator, type Language, type MessageKey } from '@agent-hangar/shared';

/**
 * 組み込みのうち、最初の一言になるもの。ファイルから読めないので手で持つ。説明と引数の手がかりは辞書の鍵で持ち、返すときの言語で文にする。
 * 会話の途中でしか意味がないもの（compact、clear、copy など）、端末の設定のもの（login、mcp など）、
 * ダイアログの詳細に欄がある model と effort は入れない（docs/superpowers/specs/2026-10-06-prompt-composer-design.md）。
 */
const BUILTIN = [
  { name: 'init', description: 'prompt.builtin.init', argumentHint: null },
  { name: 'review', description: 'prompt.builtin.review', argumentHint: 'prompt.builtin.reviewHint' },
  { name: 'code-review', description: 'prompt.builtin.codeReview', argumentHint: '[low|medium|high]' },
  { name: 'security-review', description: 'prompt.builtin.securityReview', argumentHint: null },
  { name: 'loop', description: 'prompt.builtin.loop', argumentHint: 'prompt.builtin.loopHint' },
  { name: 'schedule', description: 'prompt.builtin.schedule', argumentHint: null },
] as const satisfies readonly { name: string; description: MessageKey; argumentHint: MessageKey | '[low|medium|high]' | null }[];

/** 候補の種類。スマホの `/` の候補（mobile/asks.ts）がスキルとコマンドを分けて見せるのに使う。組み込みは command。 */
export type PromptCommandKind = 'skill' | 'command';
type Found = Omit<PromptCommandDto, 'uses'> & { kind: PromptCommandKind };

const readText = (file: string): string | null => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
const readJson = (file: string): unknown => { const t = readText(file); if (t === null) return null; try { return JSON.parse(t); } catch { return null; } };
const entries = (dir: string): fs.Dirent[] => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
// リンクの先がフォルダかどうかは Dirent では分からないので、stat で見る（~/.claude/skills の下はリンクのことがある）。
const isDir = (p: string): boolean => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

/** 1 つの文書を候補にする。読めなければ null。説明は 1 行目だけにする。 */
function fromDoc(file: string, fallbackName: string, source: PromptCommandSource, prefix: string, nameFromFile: boolean): Found | null {
  const text = readText(file);
  if (text === null) return null;
  const fm = parseFrontmatter(text);
  if (fm['user-invocable'] === 'false') return null;
  const base = nameFromFile ? fallbackName : fm.name || fallbackName;
  // スキルは名前をファイルの中から取り、コマンドはファイルの名前から取る。
  return { name: prefix + base, description: (fm.description ?? '').split('\n')[0]!.trim(), argumentHint: fm['argument-hint'] || null, source, kind: nameFromFile ? 'command' : 'skill' };
}

function skillsIn(dir: string, source: PromptCommandSource, prefix = ''): Found[] {
  const out: Found[] = [];
  for (const e of entries(dir)) {
    const p = path.join(dir, e.name);
    if (!isDir(p)) continue;
    const c = fromDoc(path.join(p, 'SKILL.md'), e.name, source, prefix, false);
    if (c) out.push(c);
  }
  return out;
}

/** コマンドはファイルの名前がそのまま名前になる。フォルダに入ったものは、区切りをコロンにする。 */
function commandsIn(dir: string, source: PromptCommandSource, prefix = '', depth = 0): Found[] {
  const out: Found[] = [];
  if (depth > 4) return out;
  for (const e of entries(dir)) {
    const p = path.join(dir, e.name);
    if (isDir(p)) { out.push(...commandsIn(p, source, `${prefix}${e.name}:`, depth + 1)); continue; }
    if (!e.name.endsWith('.md')) continue;
    const c = fromDoc(p, e.name.slice(0, -3), source, prefix, true);
    if (c) out.push(c);
  }
  return out;
}

/** 有効なプラグインのディレクトリ。enabledPlugins があれば true のものだけ、無ければ入っているもの全部。 */
function pluginRoots(claudeDir: string): { plugin: string; root: string }[] {
  const installed = readJson(path.join(claudeDir, 'plugins', 'installed_plugins.json')) as { plugins?: Record<string, { installPath?: unknown }[]> } | null;
  const settings = readJson(path.join(claudeDir, 'settings.json')) as { enabledPlugins?: Record<string, unknown> } | null;
  const enabled = settings?.enabledPlugins && typeof settings.enabledPlugins === 'object' ? settings.enabledPlugins : null;
  const out: { plugin: string; root: string }[] = [];
  if (!installed?.plugins || typeof installed.plugins !== 'object') return out;
  for (const [key, list] of Object.entries(installed.plugins)) {
    if (enabled && enabled[key] !== true) continue;
    const last = Array.isArray(list) ? list[list.length - 1] : null;
    if (typeof last?.installPath === 'string') out.push({ plugin: key.split('@')[0]!, root: last.installPath });
  }
  return out;
}

/**
 * 初期プロンプト欄の `/` の候補。読むだけで、何も書かない。
 * 同じ名前は、プロジェクト、自分の、プラグイン、組み込みの順で先のものを残す。
 */
export function listPromptCommands(o: { claudeDir: string; projectPath: string | null; language?: Language }): PromptCommandDto[] {
  return listPromptCommandsWithKind(o).map(({ kind: _kind, ...c }) => c);
}

/** listPromptCommands と同じ候補に、スキルかコマンドかの印（kind）を添えたもの。スマホの `/` の候補が使う。 */
export function listPromptCommandsWithKind(o: { claudeDir: string; projectPath: string | null; language?: Language }): (PromptCommandDto & { kind: PromptCommandKind })[] {
  const tr = translator(o.language ?? DEFAULT_LANGUAGE);
  const hint = (h: (typeof BUILTIN)[number]['argumentHint']) => (h === null || h === '[low|medium|high]' ? h : tr(h));
  const found: Found[] = [];
  if (o.projectPath) {
    const root = path.join(o.projectPath, '.claude');
    found.push(...skillsIn(path.join(root, 'skills'), 'project'), ...commandsIn(path.join(root, 'commands'), 'project'));
  }
  found.push(...skillsIn(path.join(o.claudeDir, 'skills'), 'user'), ...commandsIn(path.join(o.claudeDir, 'commands'), 'user'));
  for (const { plugin, root } of pluginRoots(o.claudeDir)) {
    found.push(...skillsIn(path.join(root, 'skills'), 'plugin', `${plugin}:`), ...commandsIn(path.join(root, 'commands'), 'plugin', `${plugin}:`));
  }
  found.push(...BUILTIN.map((b) => ({ name: b.name, description: tr(b.description), argumentHint: hint(b.argumentHint), source: 'builtin' as const, kind: 'command' as const })));
  const uses = firstPromptUses(path.join(o.claudeDir, 'history.jsonl'));
  const seen = new Set<string>();
  const out: (PromptCommandDto & { kind: PromptCommandKind })[] = [];
  for (const c of found) {
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    out.push({ ...c, uses: uses.get(c.name) ?? 0 });
  }
  return out;
}
