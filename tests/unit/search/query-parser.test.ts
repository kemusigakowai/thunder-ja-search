import { describe, expect, it } from 'vitest';
import { parseSearchQuery } from '../../../src/search/query-parser';

describe('parseSearchQuery', () => {
  it('recognizes Japanese field names and keeps the original text and token positions', () => {
    const input =
      '😀 件名："Ａ Ｂ"　送信者:山田 宛先：班 本文：会議 添付ファイル名：資料 未知：全文';
    const chips: string[] = [];
    const result = parseSearchQuery(input, (start, end, prefix) => {
      if (prefix) chips.push(input.slice(start, end));
    });
    expect(result.ok && result.value.terms).toEqual([
      { field: null, text: '😀' },
      { field: 'subject', text: 'Ａ Ｂ' },
      { field: 'from', text: '山田' },
      { field: 'to', text: '班' },
      { field: 'body', text: '会議' },
      { field: 'attachment', text: '資料' },
      { field: null, text: '未知：全文' },
    ]);
    expect(chips[0]).toBe('件名："Ａ Ｂ"');
    expect(parseSearchQuery('"件名：資料"')).toMatchObject({
      value: { terms: [{ field: null, text: '件名：資料' }] },
    });
  });

  it('intersects a Japanese local calendar day with other bounds', () => {
    expect(parseSearchQuery('日付：２０２４年２月２９日 開始日：2024年1月1日')).toMatchObject({
      value: {
        terms: [],
        fromInclusiveMs: new Date(2024, 1, 29).getTime(),
        toExclusiveMs: new Date(2024, 2, 1).getTime(),
      },
    });
    expect(parseSearchQuery('on:2026-12-31')).toMatchObject({
      value: {
        fromInclusiveMs: new Date(2026, 11, 31).getTime(),
        toExclusiveMs: new Date(2027, 0, 1).getTime(),
      },
    });
    for (const invalid of ['日付：２０２６年２月２９日', '日付：2026-12/11', '開始日：2026/2/29'])
      expect(parseSearchQuery(invalid)).toMatchObject({
        ok: false,
        error: { code: 'invalid_date' },
      });
  });

  it('splits on half-width and full-width whitespace outside quotes', () => {
    const result = parseSearchQuery('会議　資料 subject:"第1回 会議"');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.terms).toEqual([
      { field: null, text: '会議' },
      { field: null, text: '資料' },
      { field: 'subject', text: '第1回 会議' },
    ]);
  });

  it('keeps an unrecognized URL scheme colon inside an ordinary term', () => {
    const result = parseSearchQuery('https://example.com');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.terms).toEqual([{ field: null, text: 'https://example.com' }]);
  });

  it('unescapes quote and backslash only inside the search token', () => {
    const result = parseSearchQuery('subject:"A \\"quoted\\" \\\\ path"');

    expect(result.ok).toBe(true);
    if (result.ok)
      expect(result.value.terms).toEqual([{ field: 'subject', text: 'A "quoted" \\ path' }]);
    expect(parseSearchQuery('body:"bad\\q"')).toMatchObject({
      ok: false,
      error: { reason: 'escape' },
    });
    expect(parseSearchQuery('C:\\Users\\田中 \\\\server\\share 本文：bad\\q')).toMatchObject({
      value: {
        terms: [
          { field: null, text: 'C:\\Users\\田中' },
          { field: null, text: '\\\\server\\share' },
          { field: 'body', text: 'bad\\q' },
        ],
      },
    });
  });

  it('rejects an unclosed quote with a UTF-16 source range', () => {
    const input = '😀 subject:"会議';
    const result = parseSearchQuery(input);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('invalid_query');
    expect(result.error.startUtf16).toBeGreaterThanOrEqual(0);
    expect(result.error.endUtf16).toBe(input.length);
  });

  it('rejects a recognized field with no search term', () => {
    const result = parseSearchQuery('subject:');

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('invalid_query');
  });

  it('treats after and before as an inclusive start and exclusive end', () => {
    const result = parseSearchQuery('after:2026-09-01 before:2026-10-01');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.fromInclusiveMs).toBe(new Date(2026, 8, 1).getTime());
    expect(result.value.toExclusiveMs).toBe(new Date(2026, 9, 1).getTime());
  });

  it('rejects impossible dates and retains contradictory boundaries for an empty search', () => {
    expect(parseSearchQuery('after:2026-02-30').ok).toBe(false);
    const emptyRange = parseSearchQuery('after:2026-10-01 before:2026-09-01');
    expect(emptyRange.ok).toBe(true);
    if (emptyRange.ok) {
      expect(emptyRange.value.fromInclusiveMs).toBe(new Date(2026, 9, 1).getTime());
      expect(emptyRange.value.toExclusiveMs).toBe(new Date(2026, 8, 1).getTime());
    }
  });

  it('uses the strongest repeated date bounds and limits hostile query sizes', () => {
    const bounds = parseSearchQuery(
      'after:2026-09-01 after:2026-10-01 before:2026-11-01 before:2026-10-15',
    );
    expect(bounds.ok).toBe(true);
    if (bounds.ok) {
      expect(bounds.value.fromInclusiveMs).toBe(new Date(2026, 9, 1).getTime());
      expect(bounds.value.toExclusiveMs).toBe(new Date(2026, 9, 15).getTime());
    }
    const tooLong = parseSearchQuery('x'.repeat(8193));
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.error.code).toBe('query_too_long');
  });
});

it('includes the end date for until and Japanese aliases and preserves exclusive legacy bounds', () => {
  for (const alias of ['終了日', 'まで', 'until']) {
    expect(parseSearchQuery(alias + '：2024-02-29')).toMatchObject({
      value: { fromInclusiveMs: null, toExclusiveMs: new Date(2024, 2, 1).getTime() },
    });
  }
  for (const alias of ['before', '終了日より前']) {
    expect(parseSearchQuery('終了日：2026-12-31 ' + alias + ':2026-03-31')).toMatchObject({
      value: { fromInclusiveMs: null, toExclusiveMs: new Date(2026, 2, 31).getTime() },
    });
  }
  expect(parseSearchQuery('開始日：2026-12-01 終了日：2026-12-31')).toMatchObject({
    value: {
      fromInclusiveMs: new Date(2026, 11, 1).getTime(),
      toExclusiveMs: new Date(2027, 0, 1).getTime(),
    },
  });
});
