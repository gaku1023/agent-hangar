import { describe, expect, it } from 'vitest';
import { translator } from '@agent-hangar/shared';
import { ramRefusalTranslate } from './ramRefusal.ts';

const GB = 1024 ** 3;
const refusal = { code: 'ram-limit' as const, limitBytes: 16 * GB, totalBytes: 14 * GB, needBytes: 4 * GB };

describe('翻訳の RAM の上限による断り', () => {
  it('上限の入った文と、設定を開く操作を作る', () => {
    expect(ramRefusalTranslate(refusal, translator('ja'))).toEqual({
      text: 'RAM の上限（16.0 GB）を超えるため、翻訳のサーバーを起動しませんでした。',
      action: { label: '設定を開く', send: { type: 'nav.go', to: { name: 'settings', at: 'ram' } } },
    });
  });
  it('英語でも作る', () => {
    expect(ramRefusalTranslate(refusal, translator('en')).text).toBe('Not starting the translation server: it would exceed the RAM limit (16.0 GB).');
  });
});
