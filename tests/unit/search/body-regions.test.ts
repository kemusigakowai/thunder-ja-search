import { describe, expect, it } from 'vitest';
import type { IndexedFieldValue } from '../../../src/domain/models';
import { bodyRegions, eligibleBody } from '../../../src/search/body-regions';

function bodyValue(literalText: string): IndexedFieldValue {
  return {
    field: 'body',
    valueId: 'body-0',
    literalText,
    normalizedText: literalText.toLowerCase(),
  };
}

function joinSpans(text: string, spans: readonly { start: number; end: number }[]): string {
  return spans.map((span) => text.slice(span.start, span.end)).join('');
}

describe('body-regions fast paths and filtering', () => {
  it('returns no regions or eligible spans for an empty body', () => {
    const value = bodyValue('');
    expect(bodyRegions(value)).toEqual([]);
    expect(eligibleBody(value, '検索', 'normalized', {})).toEqual([]);
  });

  it.each([
    ['a'.repeat(22) + '1', true],
    ['a'.repeat(23) + '1', false],
    ['a'.repeat(24), true],
  ] as const)('filters URL path token %s according to length and content', (token, searchable) => {
    const url = 'https://example.invalid/' + token;
    const value = bodyValue(url);
    const textFor = (term: string) => joinSpans(url, eligibleBody(value, term, 'normalized', {}));
    expect(textFor(token).includes(token)).toBe(searchable);
    expect(textFor(url)).toBe(url);
  });

  it('keeps both sides of a stored quote header when quote exclusion is off', () => {
    const before = '本文です。\n';
    const header = '転送元の見出し\n';
    const after = '転送本文です。';
    const value = {
      ...bodyValue(before + header + after),
      quoteHeaderRanges: [before.length, before.length + header.length],
    };
    for (const mode of ['normalized', 'kana'] as const) {
      expect(
        eligibleBody(value, '見出し', mode, { excludeQuotes: false, excludeSignatures: false }),
      ).toEqual([
        { start: 0, end: before.length },
        { start: before.length + header.length, end: value.literalText.length },
      ]);
    }
  });

  it('returns a single full-text span when no exclusions, headers, or URLs are present', () => {
    const value = bodyValue('明日の会議は10時からです。\nよろしくお願いします。');
    const spans = eligibleBody(value, '会議', 'normalized', {});
    expect(spans).toEqual([{ start: 0, end: value.literalText.length }]);
  });

  it('strips URL noise tokens for normal terms but preserves URLs for URL terms', () => {
    const token = 'abc123def456ghi789jkl012';
    const value = bodyValue(`資料は https://example.com/files/${token}?token=xyz987 にあります`);
    const normal = joinSpans(value.literalText, eligibleBody(value, '資料', 'normalized', {}));
    expect(normal).toContain('資料');
    expect(normal).not.toContain(token);
    expect(normal).not.toContain('token=xyz987');

    const urlResult = joinSpans(
      value.literalText,
      eligibleBody(value, 'https://example.com', 'normalized', {}),
    );
    expect(urlResult).toContain(`https://example.com/files/${token}?token=xyz987`);
  });

  it('excludes quotes without running signature exclusion when excludeSignatures is false', () => {
    const text = [
      '> 引用された行です。',
      '本文の挨拶です。明日の会議についてご連絡いたします。資料をご確認のうえ、ご参加ください。',
      '-- ',
      '山田太郎',
      '営業部',
    ].join('\n');
    const value = bodyValue(text);

    const quotesOnly = joinSpans(
      text,
      eligibleBody(value, '山田', 'normalized', {
        excludeQuotes: true,
        excludeSignatures: false,
      }),
    );
    expect(quotesOnly).toContain('本文の挨拶');
    expect(quotesOnly).not.toContain('引用された行');
    expect(quotesOnly).toContain('山田太郎');

    const quotesAndSig = joinSpans(
      text,
      eligibleBody(value, '山田', 'normalized', {
        excludeQuotes: true,
        excludeSignatures: true,
      }),
    );
    expect(quotesAndSig).toContain('本文の挨拶');
    expect(quotesAndSig).not.toContain('引用された行');
    expect(quotesAndSig).not.toContain('山田太郎');
  });

  it('produces consistent regions with and without > characters', () => {
    const plain = bodyValue('引用記号のない本文です。\n--\n署名太郎');
    const pieces = bodyRegions(plain);
    expect(pieces.some((p) => p.kind === 'quote')).toBe(false);
    expect(pieces.some((p) => p.kind === 'signature')).toBe(true);
  });
});

it.each([
  'サンプル株式会社',
  '〇〇合同会社',
  '㈱サンプル',
  'サンプル（有）',
  '（一社）サンプル',
  'サンプル公益財団法人',
])('recognizes a trailing corporate signature for %s', (company) => {
  const text = 'この件を確認しました。\n━━━━━━\n' + company + '\n山田';
  expect(
    joinSpans(
      text,
      eligibleBody(bodyValue(text), company, 'normalized', { excludeSignatures: true }),
    ),
  ).toBe('この件を確認しました。\n');
});

it('keeps Japanese prose after a URL query searchable on cold and cached paths', () => {
  const text = 'https://example.com/path_(資料)?id=123をご確認ください。';
  const value = bodyValue(text);
  for (const filters of [{}, { excludeSignatures: true }, {}]) {
    const visible = joinSpans(text, eligibleBody(value, '確認', 'normalized', filters));
    expect(visible).toContain('をご確認ください');
    expect(visible).not.toContain('123');
  }
  expect(joinSpans(text, eligibleBody(value, '?id=123', 'normalized', {}))).toBe(text);
  const international = bodyValue('https://例え.test/path?tracking=abc');
  expect(
    joinSpans(international.literalText, eligibleBody(international, 'tracking', 'normalized', {})),
  ).not.toContain('tracking');
});

it.each(['', '> ', '> > '])(
  'excludes a ruled company signature at quote depth %j and keeps the following paragraph',
  (prefix) => {
    const card = ['━━━━━━', 'サンプル（株）', '営業部', '━━━━━━']
      .map((line) => prefix + line)
      .join('\n');
    const text = 'ご案内です。\n' + card + '\n次の議題です。';
    const visible = joinSpans(
      text,
      eligibleBody(bodyValue(text), '営業部', 'normalized', { excludeSignatures: true }),
    );
    expect(visible).not.toContain('営業部');
    expect(visible).toContain('次の議題です。');
  },
);
