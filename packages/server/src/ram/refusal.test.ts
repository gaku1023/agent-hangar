import { describe, expect, it } from 'vitest';
import { RamLimitError } from './refusal.ts';

describe('RamLimitError', () => {
  it('断りの型をそのまま持つ', () => {
    const refusal = { code: 'ram-limit' as const, limitBytes: 1, totalBytes: 2, needBytes: 3 };
    const e = new RamLimitError(refusal);
    expect(e.refusal).toBe(refusal);
    expect(e).toBeInstanceOf(Error);
  });
});
