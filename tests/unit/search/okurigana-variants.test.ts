import { expect, it } from 'vitest';
import { MAX_VARIANT_EXPANSIONS } from '../../../src/domain/limits';
import { prepareSqliteSeed, sqliteMatchExpression } from '../../../src/storage/sqlite/sqlite-grams';
import type { SearchField, ParsedQuery, StoredDocument } from '../../../src/domain/models';
import { expandOkuriganaVariants, OKURIGANA_GROUPS } from '../../../src/search/okurigana-variants';
import { prepareContentMatcher } from '../../../src/search/document-matcher';
import { createDocumentPreview } from '../../../src/search/document-preview';
import { createResultPresentation } from '../../../src/search/result-snippet';
import { prepareRelevance } from '../../../src/search/relevance';
import { termNeedles } from '../../../src/search/prepared-query';
import {
  normalizeText,
  normalizeForIndex,
  NORMALIZATION_VERSION,
} from '../../../src/search/text-normalizer';

function mail(value: string, field: SearchField = 'body'): StoredDocument {
  return {
    document: {
      docId: 'test',
      docNo: 1,
      version: 1,
      folderKey: 'f',
      subject: field === 'subject' ? value : '',
      fromValues: [],
      toValues: [],
      sizeBytes: null,
      isRead: false,
      isFlagged: false,
      hasAttachments: false,
      headerMessageId: null,
      sentAtMs: null,
      headerFingerprint: 'h',
    },
    content: {
      generation: 1,
      docNo: 1,
      normalizationVersion: NORMALIZATION_VERSION,
      extractionVersion: 2,
      bodyState: { kind: 'ready', indexedAtMs: 0 },
      bodyFingerprint: null,
      values: [
        { field, valueId: 'v', literalText: value, normalizedText: normalizeForIndex(value) },
      ],
    },
  };
}
const query: ParsedQuery = {
  terms: [{ field: 'body', text: '申し込み' }],
  fromInclusiveMs: null,
  toExclusiveMs: null,
};

it('keeps exact queries first and expands approved spellings in normalized modes', () => {
  for (const group of OKURIGANA_GROUPS) {
    for (const spelling of group) {
      const result = expandOkuriganaVariants(spelling, 'normalized');
      expect(result[0]).toBe(spelling);
      expect(new Set(result)).toEqual(new Set(group));
      expect(result.length).toBeLessThanOrEqual(8);
    }
  }
  expect(expandOkuriganaVariants('打合せ資料', 'kana')).toContain('打ち合わせ資料');
  expect(expandOkuriganaVariants('締め切り日', 'normalized')).toContain('締切日');
  expect(expandOkuriganaVariants('受付と申し込み', 'normalized')).toContain('受付と申込');
  expect(expandOkuriganaVariants('受付と申し込み', 'normalized')).not.toContain('受け付けと申込');
  for (const word of ['精算', '見直', '仕上', 'し込'])
    expect(expandOkuriganaVariants(word, 'normalized')).toEqual([word]);
  expect(termNeedles({ field: 'reading', text: '受付' }, 'kana')).toEqual(['受付']);
  expect(termNeedles({ field: 'person', text: '受付@test.invalid' }, 'normalized')).toEqual([
    '受付@test.invalid',
  ]);
});
it('applies variants to inclusions, exclusions, compounds, attachment details, and original offsets', () => {
  const row = mail('原文😀申込を受理');
  expect(prepareContentMatcher(query, 'normalized', [])(row)).toBe(true);
  expect(prepareContentMatcher(query, 'literal', [])(row)).toBe(false);
  expect(
    prepareContentMatcher(
      { ...query, terms: [{ field: 'body', text: '申し込み', excluded: true }] },
      'kana',
      [],
    )(row),
  ).toBe(false);
  expect(
    prepareContentMatcher(
      { ...query, terms: [{ field: 'body', text: 'し込' }] },
      'normalized',
      [],
    )(mail('申し込み')),
  ).toBe(true);
  const presentation = createResultPresentation(row, query, 'normalized', '');
  const preview = createDocumentPreview(row, query, 'normalized');
  expect(
    presentation.snippetHighlights.map((r) => presentation.snippet.slice(r.startUtf16, r.endUtf16)),
  ).toEqual(['申込']);
  expect(preview.ranges.map((r) => preview.text.slice(r.startUtf16, r.endUtf16))).toEqual(['申込']);
  const file = createResultPresentation(
    mail('申込書.pdf', 'attachment'),
    { ...query, terms: [{ field: 'attachment', text: '申し込み書' }] },
    'normalized',
    '',
  );
  expect(
    file.matchDetailHighlights[0]?.map((r) =>
      file.matchDetails[0]?.slice(r.startUtf16, r.endUtf16),
    ),
  ).toEqual(['申込書']);
  const score = prepareRelevance(query, 'normalized', []);
  expect(score(mail('申込み'))).toBe(score(mail('申し込み')));
  expect(score(mail('申込み・申込'))).toBeGreaterThan(score(mail('申し込み')));
});
it('scores an independent subject match above an ambiguous compound without changing inclusion', () => {
  const subjectQuery = { ...query, terms: [{ field: 'subject', text: '会議' }] } as const;
  const score = prepareRelevance(subjectQuery, 'normalized', []);
  expect(score(mail('定例会議のお知らせ', 'subject'))).toBeGreaterThan(
    score(mail('協議会議事録', 'subject')),
  );
});

it('skips quoted mail header matches in the preview without shifting source offsets', () => {
  const text = '申込担当からの返信\n申込資料です。';
  const input = mail(text);
  const part = input.content.values[0];
  if (!part) throw Error('missing_fixture');
  const headerEnd = text.indexOf('\n') + 1;
  const row = {
    ...input,
    content: { ...input.content, values: [{ ...part, quoteHeaderRanges: [0, headerEnd] }] },
  };
  const preview = createDocumentPreview(row, query, 'normalized');
  expect(preview.text).toBe(text);
  expect(preview.ranges).toEqual([{ startUtf16: headerEnd, endUtf16: headerEnd + 2 }]);
  const literal = createDocumentPreview(
    row,
    { ...query, terms: [{ field: 'body', text: '申込' }] },
    'literal',
  );
  expect(literal.ranges).toHaveLength(2);
});

it('matches katakana prolonged-sound variants and corporate abbreviations in normalized and kana modes', () => {
  const serverMail = mail('メールサーバのメンテナンス通知');
  expect(
    prepareContentMatcher(
      { ...query, terms: [{ field: 'body', text: 'サーバー' }] },
      'normalized',
      [],
    )(serverMail),
  ).toBe(true);
  expect(
    prepareContentMatcher(
      { ...query, terms: [{ field: 'body', text: 'さーばー' }] },
      'kana',
      [],
    )(serverMail),
  ).toBe(true);
  expect(
    prepareContentMatcher(
      { ...query, terms: [{ field: 'body', text: 'サーバー' }] },
      'literal',
      [],
    )(serverMail),
  ).toBe(false);

  const corpMail = mail('㈱サンプル商事からのご案内');
  expect(
    prepareContentMatcher(
      { ...query, terms: [{ field: 'body', text: '株式会社サンプル' }] },
      'normalized',
      [],
    )(corpMail),
  ).toBe(true);
  expect(
    prepareContentMatcher(
      { ...query, terms: [{ field: 'body', text: '株式会社サンプル' }] },
      'literal',
      [],
    )(corpMail),
  ).toBe(false);
});

it('keeps ditto marks distinct from the full company designation', () => {
  const ditto = mail('前回の会場：（同）');
  const company = mail('合同会社サンプルからのご案内');
  for (const mode of ['normalized', 'kana'] as const) {
    const matchesCompany = prepareContentMatcher(
      { ...query, terms: [{ field: 'body', text: '合同会社' }] },
      mode,
      [],
    );
    expect(matchesCompany(ditto)).toBe(false);
    expect(matchesCompany(company)).toBe(true);
    const matchesDitto = prepareContentMatcher(
      { ...query, terms: [{ field: 'body', text: '（同）' }] },
      mode,
      [],
    );
    expect(matchesDitto(ditto)).toBe(true);
    expect(matchesDitto(company)).toBe(false);
  }
});

it('accepts eight spelling branches in SQLite and rejects a ninth', () => {
  const branches = Array.from({ length: MAX_VARIANT_EXPANSIONS }, (_, i) => [String(i)]);
  expect(MAX_VARIANT_EXPANSIONS).toBe(8);
  expect(sqliteMatchExpression([], [branches]).split(' OR ')).toHaveLength(MAX_VARIANT_EXPANSIONS);
  expect(() => sqliteMatchExpression([], [[...branches, ['x']]])).toThrow('invalid_search_tokens');
});

it.each(['normalized', 'kana'] as const)(
  'limits generic long vowels to katakana stems in %s mode',
  (mode) => {
    const variants = (text: string) => termNeedles({ field: null, text }, mode);
    for (const word of [
      'カラー',
      'エラー',
      'フリー',
      'スルー',
      'クルー',
      'コピー',
      'メニュー',
      'レビュー',
      'たなか',
      'おしらせ',
      'ました',
      'たなか様',
      'エンジニア',
      'セキュリティ',
    ]) {
      expect(variants(word)).toEqual([normalizeText(word, mode)]);
    }
    for (const [term, alternative] of [
      ['ｴﾝｼﾞﾆｱｰ', 'エンジニア'],
      ['プロバイダ契約', 'プロバイダー契約'],
      ['セキュリティー', 'セキュリティ'],
      ['マネージャ設定', 'マネージャー設定'],
      ['ユーザーデータ', 'ユーザデータ'],
      ['サーバー設定', 'サーバ設定'],
      ['コンピューターウイルス', 'コンピュータウィルス'],
      ['セキュリティホール', 'セキュリティーホール'],
    ] as const)
      expect(variants(term)).toContain(normalizeText(alternative, mode));
  },
);

it('selects complete spelling groups longest first within the SQLite branch budget', () => {
  const text = 'お問い合わせ申込書サーバー';
  const term = { text, field: null };
  const parsed = { ...query, terms: [term] };
  const variants = termNeedles(term, 'normalized');
  expect(variants[0]).toBe(text);
  expect(new Set(variants)).toEqual(
    new Set(
      ['お問い合わせ', 'お問合せ', 'お問い合せ'].flatMap((prefix) =>
        ['サーバー', 'サーバ'].map((suffix) => prefix + '申込書' + suffix),
      ),
    ),
  );
  const { terms, termGroups } = prepareSqliteSeed(parsed, 'normalized', undefined, []);
  expect(termGroups[0]).toHaveLength(variants.length);
  expect(sqliteMatchExpression(terms, termGroups)).toContain(' OR ');
});
