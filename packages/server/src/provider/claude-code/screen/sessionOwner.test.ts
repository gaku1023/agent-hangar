import { describe, expect, it } from 'vitest';
import { parseSessionOwner } from './sessionOwner.ts';

// Claude Code 2.1.340 の実物の画面（会社のアカウントで始めた会話を、別のアカウントのディレクトリで再開した）。
const BAR = '▔'.repeat(60);
const OWNER = [
  '❯ ok とだけ返して',
  '⏺ ok',
  BAR,
  '  This session belongs to another account',
  '',
  '  Started as    another account',
  '  Logged in as  someone@example.com',
  '',
  '  ❯ Exit Claude Code',
  '    Change login',
  '    Copy to someone@example.com and continue',
  '',
  '  Enter to confirm · Esc to exit',
].join('\n');

const COPY_CONFIRM = [
  '⏺ ok',
  BAR,
  '  Copy this session to someone@example.com?',
  '',
  '  Continuing this conversation in a new account shares its history, including the files that Claude read, with that account.',
  '',
  '    Continue',
  '  ❯ Go Back',
  '',
  '  Enter to confirm · Esc to cancel',
].join('\n');

describe('parseSessionOwner', () => {
  it('reads the owner question and points at the copy option', () => {
    expect(parseSessionOwner(OWNER)).toEqual({ stage: 'owner', cursor: 0, target: 2, copies: true });
  });

  it('prefers continuing in place when Claude Code offers it, and never picks "don\'t ask again"', () => {
    const screen = OWNER.replace('    Change login', '    Continue this session as someone@example.com\n    Continue, and don\'t ask again for sessions started as another account\n    Change login');
    expect(parseSessionOwner(screen)).toEqual({ stage: 'owner', cursor: 0, target: 1, copies: false });
  });

  it('reads the copy confirmation and points at Continue', () => {
    expect(parseSessionOwner(COPY_CONFIRM)).toEqual({ stage: 'confirm', cursor: 1, target: 0, copies: true });
  });

  // Claude Code 2.1.345 の実物の画面。足もとの行が小文字（enter to confirm · esc to exit）に変わった。
  it('reads both questions when the footer is lowercase (2.1.345)', () => {
    const lower = (screen: string): string => screen.replace('Enter to confirm · Esc to', 'enter to confirm · esc to');
    expect(parseSessionOwner(lower(OWNER))).toEqual({ stage: 'owner', cursor: 0, target: 2, copies: true });
    expect(parseSessionOwner(lower(COPY_CONFIRM))).toEqual({ stage: 'confirm', cursor: 1, target: 0, copies: true });
  });

  it('follows the cursor wherever it is', () => {
    const moved = OWNER.replace('  ❯ Exit Claude Code', '    Exit Claude Code').replace('    Change login', '  ❯ Change login');
    expect(parseSessionOwner(moved)).toMatchObject({ cursor: 1, target: 2 });
  });

  it('returns null without a way to continue', () => {
    const noCopy = OWNER.replace('    Copy to someone@example.com and continue\n', '');
    expect(parseSessionOwner(noCopy)).toBeNull();
  });

  it('returns null for other screens and for the question scrolled up in the history', () => {
    expect(parseSessionOwner('❯ hello\n⏺ hi\n')).toBeNull();
    expect(parseSessionOwner(`${OWNER}\n${'⏺ later output\n'.repeat(30)}`)).toBeNull();
  });
});
