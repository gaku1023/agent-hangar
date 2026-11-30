import { describe, expect, it } from 'vitest';
import { extOfPath, isOpenWithExt, isOpenWithTable, openWithFor, openWithOf, OPEN_WITH_TARGETS } from './openWith.ts';

describe('openWith', () => {
  it('開き先は browser だけで、OS の既定は表に無い', () => {
    expect(OPEN_WITH_TARGETS).toEqual(['browser']);
  });
  it('openWithOf は壊れた値・知らない値・形の悪い鍵を捨てる', () => {
    expect(openWithOf(undefined)).toEqual({});
    expect(openWithOf(null)).toEqual({});
    expect(openWithOf([])).toEqual({});
    expect(openWithOf('x')).toEqual({});
    expect(openWithOf({ '.pdf': 'browser', '.png': 'os', '.txt': 3, pdf: 'browser', '.PDF': 'browser', '.': 'browser', '.a/b': 'browser', [`.${'x'.repeat(20)}`]: 'browser' })).toEqual({ '.pdf': 'browser' });
  });
  it('isOpenWithTable は 1 つでも悪ければ偽', () => {
    expect(isOpenWithTable({})).toBe(true);
    expect(isOpenWithTable({ '.pdf': 'browser' })).toBe(true);
    expect(isOpenWithTable({ '.pdf': 'os' })).toBe(false);
    expect(isOpenWithTable({ pdf: 'browser' })).toBe(false);
    expect(isOpenWithTable(null)).toBe(false);
    expect(isOpenWithTable([])).toBe(false);
  });
  it('isOpenWithExt は小文字の拡張子の形だけを受ける', () => {
    expect(isOpenWithExt('.pdf')).toBe(true);
    expect(isOpenWithExt('.tar-gz')).toBe(true);
    expect(isOpenWithExt('.PDF')).toBe(false);
    expect(isOpenWithExt('pdf')).toBe(false);
    expect(isOpenWithExt('')).toBe(false);
  });
  it('extOfPath は最後の拡張子を小文字で返し、無ければ null', () => {
    expect(extOfPath('/a/b/Report.PDF')).toBe('.pdf');
    expect(extOfPath('/a/b/x.tar.gz')).toBe('.gz');
    expect(extOfPath('C:\\a\\b\\c.Html')).toBe('.html');
    expect(extOfPath('/a/b/Makefile')).toBeNull();
    expect(extOfPath('/a/.bashrc')).toBeNull();
    expect(extOfPath('/a.b/c')).toBeNull();
    expect(extOfPath('/a/b.pdf/')).toBe('.pdf');
    expect(extOfPath('/a/b.')).toBeNull();
  });
  it('openWithFor は表を引き、無ければ null', () => {
    expect(openWithFor({ '.pdf': 'browser' }, '/x/A.PDF')).toBe('browser');
    expect(openWithFor({ '.pdf': 'browser' }, '/x/a.txt')).toBeNull();
    expect(openWithFor({}, '/x/constructor')).toBeNull();
    expect(openWithFor({ '.pdf': 'browser' }, '/x/noext')).toBeNull();
  });
});
