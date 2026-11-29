import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadSettings, type Settings } from './paths.ts';
import { applySettingsPatch } from './settingsUpdate.ts';

describe('設定の書き替えを部品へ行き渡らせる', () => {
  let home: string;
  let box: { current: Settings };
  let calls: string[];
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-home-'));
    box = { current: loadSettings(home) };
    calls = [];
  });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  const patch = (p: Parameters<typeof applySettingsPatch>[1]): Settings => applySettingsPatch({
    home, box,
    applyTmux: (s) => { calls.push(`tmux ${s.tmuxPath}`); },
    onTmuxPath: () => { calls.push('shell'); },
    onClaudePath: (s) => { calls.push(`claude ${s.claudePath}`); },
    onSummaryCap: () => { calls.push('cap'); },
    publishConfigSync: (s) => { calls.push(`publish ${s.configBundleSync}`); },
    onOpencodeEnabled: () => { calls.push('opencode'); },
    onOrchestrator: () => { calls.push('orchestrator'); },
  }, p);

  it('書き替えた値を返し、保存先と settings.json の両方に残す', () => {
    const s = patch({ summaryClaudeModel: 'm1' });
    expect(s.summaryClaudeModel).toBe('m1');
    expect(box.current).toBe(s);
    expect(loadSettings(home).summaryClaudeModel).toBe('m1');
  });

  it('orchestrator の欄が来たときだけ、統括の keeperに知らせる', () => {
    patch({ summaryClaudeModel: 'm1' });
    expect(calls).not.toContain('orchestrator');
    patch({ orchestrator: { enabled: true, sessionId: null, agent: 'claude-code', model: 'sonnet', effort: 'medium', account: null, history: [] } });
    expect(calls.filter((c) => c === 'orchestrator')).toHaveLength(1);
    expect(loadSettings(home).orchestrator).toEqual({ enabled: true, sessionId: null, agent: 'claude-code', model: 'sonnet', effort: 'medium', account: null, history: [] });
  });

  it('tmux の口は毎回渡し直し、包みの本体は tmuxPath の欄が来たときだけ書き直す', () => {
    patch({ summaryClaudeModel: 'm1' });
    expect(calls.filter((c) => c.startsWith('tmux ')).length).toBe(1);
    expect(calls).not.toContain('shell');
    patch({ tmuxPath: '/opt/tmux' });
    expect(calls).toContain('tmux /opt/tmux');
    expect(calls).toContain('shell');
  });

  it('opencode の入り切りとコマンドの横取りの欄が来たら、包みの本体を書き直す', () => {
    patch({ opencodeInjection: 'none' });
    expect(calls).not.toContain('shell');
    patch({ opencodeEnabled: true });
    expect(calls.filter((c) => c === 'shell')).toHaveLength(1);
    patch({ opencodeIntercept: true });
    expect(calls.filter((c) => c === 'shell')).toHaveLength(2);
  });

  it('claudePath の欄が来たら claude の読み直しを、上限の欄が来たら要約器の作り直しを頼む', () => {
    patch({ summaryClaudeModel: 'm1' });
    expect(calls.some((c) => c.startsWith('claude ') || c === 'cap')).toBe(false);
    patch({ claudePath: '/opt/claude' });
    expect(calls).toContain('claude /opt/claude');
    patch({ summaryHourlyCap: 5 });
    expect(calls).toContain('cap');
  });

  it('設定の同期の入り切りは、どの書き替えの後にも表示へ載せ直す。順は、部品、表示である', () => {
    patch({ configBundleSync: true });
    calls.length = 0;
    patch({ configBundleSync: false, tmuxPath: '/t', claudePath: '/c', summaryHourlyCap: 1 });
    expect(calls).toEqual(['tmux /t', 'shell', 'claude /c', 'cap', 'publish false']);
  });

  it('phoneChatAccept の欄が来たら、スマホの一覧（caps.chat の input）を作り直させる', () => {
    patch({ summaryClaudeModel: 'm1' });
    expect(calls).not.toContain('opencode');
    patch({ phoneChatAccept: false });
    expect(calls.filter((c) => c === 'opencode')).toHaveLength(1);
    expect(loadSettings(home).phoneChatAccept).toBe(false);
  });

  it('opencodeEnabled の欄が来たときだけ、opencode の入り切りの口を呼ぶ（スマホの一覧を作り直す）', () => {
    patch({ summaryClaudeModel: 'm1' });
    patch({ opencodeIntercept: true });
    expect(calls).not.toContain('opencode');
    patch({ opencodeEnabled: true });
    expect(calls.filter((c) => c === 'opencode')).toHaveLength(1);
  });
});
