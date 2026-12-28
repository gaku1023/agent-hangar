import { expect, it } from 'vitest';
import { isBranchTitle } from './transcript.ts';

it('写しに自動で付く名前を、番号の付いたものも含めて見分ける', () => {
  expect(isBranchTitle('依頼の文 (Branch)')).toBe(true);
  expect(isBranchTitle('依頼の文 (Branch 2)')).toBe(true);
  expect(isBranchTitle('依頼の文 (Branch 12)')).toBe(true);
  expect(isBranchTitle('Branch の整理')).toBe(false);
  expect(isBranchTitle('依頼 (Branch) の続き')).toBe(false);
});
