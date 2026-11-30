import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hookSettingsJson, writeHookSettings } from './hookSettings.ts';
import { pruneMcpConfigs, removeMcpConfig, runSettingsPath, writeMcpConfig } from './mcpConfig.ts';
import { expectMode } from '../../../../test/platform.ts';

let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-hookset-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

const o = { node: '/opt/node/bin/node', script: '/h/bin/hangar-hook.mjs', mcpConfigPath: '/h/mcp/s1.json' };

describe('hookSettingsJson', () => {
  it('AskUserQuestion の前と後は同期で（出力を claude が使う）、失敗は裏で、許可の確認（PermissionRequest）は同期で答えを待つ形で、スクリプトを shell を通さずに起動する', () => {
    // 前と後は同期。「あとで決める」の選択肢と、選ばれたときの添え書きを、スクリプトの出力で返すため（async だと出力が捨てられる）。
    const sync = { type: 'command', command: o.node, args: [o.script, o.mcpConfigPath], timeout: 10 };
    const bg = { ...sync, async: true };
    const entry = [{ matcher: 'AskUserQuestion', hooks: [sync] }];
    // 同期（async なし）。上限は 3600 秒で、切れても確認は画面に残る。
    const waiting = { type: 'command', command: o.node, args: [o.script, o.mcpConfigPath], timeout: 3600 };
    expect(JSON.parse(hookSettingsJson(o))).toEqual({ hooks: { PreToolUse: entry, PostToolUse: entry, PostToolUseFailure: [{ matcher: 'AskUserQuestion', hooks: [bg] }], PermissionRequest: [{ matcher: '*', hooks: [waiting] }] } });
  });

  it('additionalDirectories を渡すと permissions に書き、permissions の allow と deny とも並べる。空なら書かない', () => {
    expect(JSON.parse(hookSettingsJson({ ...o, additionalDirectories: ['/h/drops'] })).permissions).toEqual({ additionalDirectories: ['/h/drops'] });
    const permissions = { allow: ['mcp__hangar'], deny: ['Bash'] };
    expect(JSON.parse(hookSettingsJson({ ...o, permissions, additionalDirectories: ['/h/drops'] })).permissions).toEqual({ ...permissions, additionalDirectories: ['/h/drops'] });
    expect(JSON.parse(hookSettingsJson({ ...o, additionalDirectories: [] }))).not.toHaveProperty('permissions');
  });

  it('permissions を渡さなければ、鍵ごと足さない（統括でない会話の設定は変わらない）', () => {
    expect(hookSettingsJson(o)).toBe(hookSettingsJson({ ...o, permissions: undefined }));
    expect(JSON.parse(hookSettingsJson(o))).not.toHaveProperty('permissions');
  });

  it('permissions を渡すと、hook に加えて allow と deny を同じファイルに書く', () => {
    const permissions = { allow: ['mcp__hangar'], deny: ['Bash', 'Edit'] };
    const json = JSON.parse(hookSettingsJson({ ...o, permissions })) as { hooks: unknown; permissions: unknown };
    expect(json.permissions).toEqual(permissions);
    expect(json.hooks).toEqual((JSON.parse(hookSettingsJson(o)) as { hooks: unknown }).hooks);
  });

  it('鍵を書かない（鍵は MCP の設定ファイルにだけある）', () => {
    expect(hookSettingsJson(o)).not.toMatch(/Bearer|Authorization/);
  });
});

describe('writeHookSettings', () => {
  it('MCP の設定の隣に 0600 で書き、run の後始末で一緒に消える', () => {
    writeMcpConfig(home, 's1', 'http://x', 'tok');
    const file = writeHookSettings(home, 's1', o);
    expect(file).toBe(runSettingsPath(home, 's1'));
    expectMode(file, 0o600);
    expect(fs.readFileSync(file, 'utf8')).toBe(hookSettingsJson(o));
    removeMcpConfig(home, 's1');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('掃除は、生きている run の設定を hook の設定ごと残す', () => {
    for (const id of ['s1', 's2']) {
      writeMcpConfig(home, id, 'http://x', 'tok');
      writeHookSettings(home, id, o);
    }
    expect(pruneMcpConfigs(home, ['s2']).sort()).toEqual(['s1.json', 's1.settings.json']);
    expect(fs.existsSync(runSettingsPath(home, 's2'))).toBe(true);
  });

  it('ファイル名に使えない id は拒む', () => {
    expect(() => writeHookSettings(home, '../x', o)).toThrow();
  });
});
