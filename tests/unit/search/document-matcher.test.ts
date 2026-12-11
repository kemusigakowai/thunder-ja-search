import { describe, expect, it, vi } from 'vitest';
import {
  EMPTY_FILTERS,
  type DocumentRecord,
  type ParsedQuery,
  type StoredDocument,
} from '../../../src/domain/models';
import { NORMALIZATION_VERSION } from '../../../src/search/text-normalizer';
import {
  matchDocument,
  prepareContentMatcher,
  RankedDocumentValues,
} from '../../../src/search/document-matcher';
import { prepareRelevance } from '../../../src/search/relevance';
import { createDocumentPreview } from '../../../src/search/document-preview';
import { LinearSearchEngine } from '../../../src/search/linear-search-engine';
import { NgramSearchEngine } from '../../../src/search/ngram-search-engine';
import { parseSearchQuery } from '../../../src/search/query-parser';

function storedDocument(
  overrides: Partial<DocumentRecord> = {},
  bodyTexts: readonly string[] = [],
): StoredDocument {
  const document: DocumentRecord = {
    docId: 'doc-1',
    docNo: 1,
    folderKey: 'folder-1',
    version: 1,
    headerMessageId: null,
    sentAtMs: 1,
    subject: '',
    fromValues: [],
    toValues: [],
    sizeBytes: null,
    isRead: false,
    isFlagged: false,
    hasAttachments: false,
    headerFingerprint: 'fingerprint-1',
    ...overrides,
  };
  return {
    document,
    content: {
      generation: 1,
      docNo: document.docNo,
      normalizationVersion: 1,
      extractionVersion: 1,
      values: bodyTexts.map((text, index) => ({
        field: 'body',
        valueId: `body:${index}`,
        literalText: text,
        normalizedText: text.normalize('NFKC').toLowerCase(),
      })),
      bodyState: { kind: 'ready', indexedAtMs: 1 },
      bodyFingerprint: null,
    },
  };
}

function parsed(text: string): ParsedQuery {
  const result = parseSearchQuery(text);
  if (!result.ok) throw new Error(`Unexpected invalid test query: ${text}`);
  return result.value;
}

describe('matchDocument and search engines', () => {
  it('reads wave dashes from a stored v4 body with and without the relevance cache', () => {
    const row = storedDocument({}, ['10時〜12時']);
    const stored = {
      ...row,
      content: { ...row.content, normalizationVersion: NORMALIZATION_VERSION },
    };
    for (const text of ['10時~12時', '10時～12時']) {
      const query = parsed(text);
      for (const mode of ['normalized', 'kana', 'literal'] as const)
        for (const ranked of [undefined, new RankedDocumentValues(mode)])
          expect(prepareContentMatcher(query, mode, [], ['body'], false, [], ranked)(stored)).toBe(
            mode !== 'literal',
          );
    }
  });

  it('matches all supported kanji variants in legacy body caches with both engines', () => {
    const names = ['斎藤', '齋藤', '斉藤', '齊藤'];
    const documents = names.map((name, index) =>
      storedDocument({ docId: `variant-${index}`, docNo: index + 1 }, [name]),
    );
    for (const name of names) {
      for (const engine of [new LinearSearchEngine(), new NgramSearchEngine()]) {
        expect(
          engine.search(documents, parsed(name), EMPTY_FILTERS).map((row) => row.document.docId),
        ).toEqual(['variant-0', 'variant-1', 'variant-2', 'variant-3']);
        expect(
          engine
            .search(documents, parsed(name), EMPTY_FILTERS, 'literal')
            .map((row) => row.document.docId),
        ).toEqual([`variant-${names.indexOf(name)}`]);
      }
    }
  });

  it('skips the body when an explicit header fails or the subject contains an exclusion', () => {
    const row = storedDocument({ subject: '通知' }, ['添付資料']);
    const body = row.content.values[0];
    if (!body) throw new Error('missing fixture');
    Object.defineProperty(body, 'literalText', {
      get() {
        throw new Error('unexpected body read');
      },
    });
    for (const text of ['資料 件名：案内', '資料 除外：通知']) {
      expect(matchDocument(row, parsed(text), EMPTY_FILTERS, 'normalized')).toBe(false);
    }
  });

  it('AND-matches terms across fields without joining field values', () => {
    const split = storedDocument({ subject: '会議' }, ['資料を送ります']);
    expect(matchDocument(split, parsed('会議 資料'), EMPTY_FILTERS, 'normalized')).toBe(true);

    const acrossBoundaryOnly = storedDocument({ subject: '会' }, ['議']);
    expect(matchDocument(acrossBoundaryOnly, parsed('会議'), EMPTY_FILTERS, 'normalized')).toBe(
      false,
    );
  });

  it('uses substring verification after gram candidates and preserves value boundaries', () => {
    const falseGramCandidate = storedDocument({}, ['会議の案内。議資料という語。資料を送付']);
    const query = parsed('会議資料');
    expect(matchDocument(falseGramCandidate, query, EMPTY_FILTERS, 'normalized')).toBe(false);
    expect(new NgramSearchEngine().search([falseGramCandidate], query, EMPTY_FILTERS)).toEqual([]);
  });

  it('does not match unknown attachment state as either true or false', () => {
    const unknown = storedDocument({ hasAttachments: null });
    expect(
      matchDocument(unknown, parsed(''), { ...EMPTY_FILTERS, hasAttachments: true }, 'normalized'),
    ).toBe(false);
    expect(
      matchDocument(unknown, parsed(''), { ...EMPTY_FILTERS, hasAttachments: false }, 'normalized'),
    ).toBe(false);
  });

  it('returns no matches for a valid but contradictory date interval', () => {
    const impossible = parseSearchQuery('after:2026-10-01 before:2026-09-01');
    expect(impossible.ok).toBe(true);
    if (impossible.ok) {
      expect(matchDocument(storedDocument(), impossible.value, EMPTY_FILTERS, 'normalized')).toBe(
        false,
      );
    }
  });

  it('keeps linear and n-gram result sets and ordering equal to independent expectations', () => {
    const documents = [
      storedDocument({ docId: 'older', docNo: 1, sentAtMs: 10, subject: 'ABC' }),
      storedDocument({ docId: 'newer', docNo: 2, sentAtMs: 20, subject: 'ＡＢＣ' }),
      storedDocument({ docId: 'no-hit', docNo: 3, sentAtMs: 30, subject: 'XYZ' }),
    ];
    const expected = ['newer', 'older'];
    const query = parsed('abc');
    const linear = new LinearSearchEngine().search(documents, query, EMPTY_FILTERS);
    const ngram = new NgramSearchEngine().search(documents, query, EMPTY_FILTERS);

    expect(linear.map(({ document }) => document.docId)).toEqual(expected);
    expect(ngram.map(({ document }) => document.docId)).toEqual(expected);
  });
});

it('filters quoted and signature body regions and ranks ordinary mentions first', () => {
  const query = parsed('needle');
  const score = prepareRelevance(query, 'normalized', []);
  const normal = storedDocument({}, ['ordinary needle']);
  for (const text of [
    'long introduction with regular content\n-- \nneedle',
    '案内です。\n──────\n株式会社 needle',
  ]) {
    const row = storedDocument({}, [text]);
    const filter = { ...EMPTY_FILTERS, excludeSignatures: true };
    expect(matchDocument(row, query, EMPTY_FILTERS, 'normalized')).toBe(true);
    expect(matchDocument(row, query, filter, 'normalized')).toBe(false);
    expect(matchDocument(row, query, filter, 'literal')).toBe(true);
    expect(score(row)).toBeLessThan(score(normal));
  }
  const row = storedDocument({}, ['> needle', 'needle']);
  const preview = createDocumentPreview(row, query, 'normalized');
  expect(preview.firstMatch).toBe(1);
  const quote = storedDocument({}, ['> needle']);
  expect(matchDocument(quote, query, { ...EMPTY_FILTERS, excludeQuotes: true }, 'normalized')).toBe(
    false,
  );
  expect(createDocumentPreview(quote, query, 'normalized').onlyQuoted).toBe(true);
  const html = storedDocument({}, ['needle']);
  const quotedHtml = {
    ...html,
    content: {
      ...html.content,
      values: html.content.values.map((v) => ({ ...v, quoteBodyRanges: [0, 6] })),
    },
  };
  expect(
    matchDocument(quotedHtml, query, { ...EMPTY_FILTERS, excludeQuotes: true }, 'normalized'),
  ).toBe(false);
});

it('keeps URL addresses searchable and suppresses incidental tracking matches', () => {
  const row = storedDocument({}, [
    'https://github.com/path/abc123abc123abc123abc123abc123?upn=needle#frag',
  ]);
  for (const text of ['abc123', 'needle', 'frag']) {
    expect(matchDocument(row, parsed(text), EMPTY_FILTERS, 'normalized')).toBe(false);
    expect(matchDocument(row, parsed(text), EMPTY_FILTERS, 'literal')).toBe(true);
  }
  for (const text of ['github.com', 'github.com/path', 'upn=needle'])
    expect(matchDocument(row, parsed(text), EMPTY_FILTERS, 'normalized')).toBe(true);
});

it('ends tracking noise at Japanese sentence punctuation without dropping the following prose', () => {
  for (const punctuation of ['。', '、', '！', '？', '）']) {
    const text =
      'ご参照：https://example.invalid/案内?x=追跡語' + punctuation + '締切は金曜日です。';
    const row = storedDocument({}, [text]);
    for (const word of ['締切', '案内']) {
      expect(matchDocument(row, parsed(word), EMPTY_FILTERS, 'normalized')).toBe(true);
    }
    expect(matchDocument(row, parsed('追跡語'), EMPTY_FILTERS, 'normalized')).toBe(false);
    expect(matchDocument(row, parsed('追跡語'), EMPTY_FILTERS, 'literal')).toBe(true);
    const preview = createDocumentPreview(row, parsed('締切'), 'normalized');
    expect(preview.ranges[preview.firstMatch]).toEqual({
      startUtf16: text.indexOf('締切'),
      endUtf16: text.indexOf('締切') + 2,
    });
  }
});

it('recognizes a signature in the reply below plain-text and HTML quotes', () => {
  for (const blockquote of [false, true]) {
    const quoted = blockquote ? '以前のお問い合わせ' : '> 以前のお問い合わせ';
    const text = quoted + '\nこちらがご回答です。\n-- \n丸山商会';
    const stored = storedDocument({}, [text]);
    const row = blockquote
      ? {
          ...stored,
          content: {
            ...stored.content,
            values: stored.content.values.map((v) => ({
              ...v,
              quoteBodyRanges: [0, quoted.length],
            })),
          },
        }
      : stored;
    const filter = { ...EMPTY_FILTERS, excludeSignatures: true };
    expect(matchDocument(row, parsed('丸山商会'), filter, 'normalized')).toBe(false);
    expect(matchDocument(row, parsed('丸山商会'), EMPTY_FILTERS, 'normalized')).toBe(true);
    expect(matchDocument(row, parsed('丸山商会'), filter, 'literal')).toBe(true);
    expect(matchDocument(row, parsed('ご回答'), filter, 'normalized')).toBe(true);
    expect(matchDocument(row, parsed('お問い合わせ'), filter, 'normalized')).toBe(true);
    const preview = createDocumentPreview(row, parsed('丸山商会'), 'normalized');
    expect(preview.onlySignature).toBe(true);
  }
});

it('bounds repeated bilingual signatures by their closing rules and preserves surrounding prose', () => {
  const rule = 'ー'.repeat(18);
  const signature = [
    rule,
    '例示 太郎 / Example Taro',
    '〒000-0000',
    '架空研究所',
    '研究室',
    '架空部門',
    '',
    'Ｔｅｌ．　０３－１２３４－５６７８',
    'E-mail: example@example.invalid',
    '',
    rule,
  ].join('\n');
  const ordinary = '打合せ内容の詳細は後日ご案内します。';
  const filler = Array(35).fill('以前の連絡').join('\n');
  for (const quotePrefix of ['', '> ', '> > ']) {
    const copy = signature
      .split('\n')
      .map((l) => quotePrefix + l)
      .join('\n');
    const row = storedDocument({}, [
      [
        signature,
        signature.slice(rule.length + 1),
        ordinary,
        filler,
        copy.replaceAll(rule, '‐'.repeat(30)),
        '本文追記',
      ].join('\n'),
    ]);
    const filters = { ...EMPTY_FILTERS, targetFields: ['body'] as const, excludeSignatures: true };
    for (const word of ['Example Taro', '例示', 'example@example.invalid']) {
      expect(matchDocument(row, parsed(word), filters, 'normalized')).toBe(false);
      expect(
        matchDocument(row, parsed(word), { ...filters, excludeQuotes: true }, 'normalized'),
      ).toBe(false);
      expect(
        matchDocument(row, parsed(word), { ...filters, excludeSignatures: false }, 'normalized'),
      ).toBe(true);
    }
    for (const word of ['打合せ', '本文追記'])
      expect(matchDocument(row, parsed(word), filters, 'normalized')).toBe(true);
  }
});

it('leaves ordinary sections between horizontal rules searchable', () => {
  const row = storedDocument({}, [
    '会議の議題\n──────\nTELシステムの更新について\n次の資料は example@example.invalid に送付してください。\n──────\n照会先も後日共有します。',
  ]);
  for (const word of ['更新', '資料', '照会先'])
    expect(
      matchDocument(row, parsed(word), { ...EMPTY_FILTERS, excludeSignatures: true }, 'normalized'),
    ).toBe(true);
});

it('requires paired short ASCII rules with contact details before excluding a signature', () => {
  const match = (text: string, word: string) =>
    matchDocument(
      storedDocument({}, [text]),
      parsed(word),
      { ...EMPTY_FILTERS, excludeSignatures: true },
      'normalized',
    );
  const card = '例示 次郎 / Example Jiro\nTel: 03-1234-5678\nE-mail: example@example.invalid';
  for (const prefix of ['', '> ']) {
    const quoted = ['---', card, '---']
      .join('\n')
      .split('\n')
      .map((line) => prefix + line)
      .join('\n');
    expect(match('序文\n' + quoted + '\n本文追記', 'Example')).toBe(false);
    expect(match('序文\n' + quoted + '\n本文追記', '本文追記')).toBe(true);
  }
  expect(match('序文\n---\n' + card, 'Example')).toBe(true);
  expect(match('序文\n---\n経費報告\n次回予定\n---\n追記', '経費報告')).toBe(true);
});

it.each([
  ['sql', 'SQL', 'PostgreSQL'],
  ['sql', 'SQL', 'SQLite'],
  ['api', 'API', 'FastAPI'],
  ['api', 'API', 'API仕様'],
  ['ai', 'AI', '生成AI'],
  ['s01', 'S01', 'S01-A'],
])('preserves %s substrings in %s with the original literal casing', (query, exact, body) => {
  const row = storedDocument({}, [body]);
  for (const mode of ['normalized', 'kana'] as const)
    expect(matchDocument(row, parsed(query), EMPTY_FILTERS, mode)).toBe(true);
  expect(matchDocument(row, parsed(exact), EMPTY_FILTERS, 'literal')).toBe(true);
  expect(matchDocument(row, parsed(query), EMPTY_FILTERS, 'literal')).toBe(false);
});
it('rejects split grams from cached whole text without opening body regions', () => {
  for (const ranked of [undefined, new RankedDocumentValues('normalized')]) {
    const row = storedDocument({}, ['ap ... pi']);
    const value = row.content.values[0];
    if (!value) throw Error('missing_body');
    const normalized = vi.fn(() => 'ap ... pi');
    Object.defineProperties(value, {
      literalText: {
        get() {
          throw Error('unexpected body regions');
        },
      },
      normalizedText: { get: normalized },
    });
    const matches = prepareContentMatcher(
      parsed('除外：sql api'),
      'normalized',
      [],
      ['body'],
      false,
      [],
      ranked,
    );
    expect(
      matches({ ...row, content: { ...row.content, normalizationVersion: NORMALIZATION_VERSION } }),
    ).toBe(false);
    expect(normalized).toHaveBeenCalledTimes(1);
  }
});

it.each(['normalized', 'kana'] as const)(
  'retains quote, signature and tracking exclusions for api in %s',
  (mode) => {
    for (const [body, filters] of [
      ['> API仕様', { excludeQuotes: true }],
      ['long introduction before the signature\n-- \nFastAPI', { excludeSignatures: true }],
      ['https://example.com/path?tracking=api', {}],
    ] as const) {
      expect(
        matchDocument(
          storedDocument({}, [body]),
          parsed('api'),
          { ...EMPTY_FILTERS, ...filters },
          mode,
        ),
      ).toBe(false);
    }
  },
);

it('preserves a match when an HTML quote boundary separates a halfwidth voicing mark', () => {
  const row = storedDocument({}, ['ｶﾞ']);
  const stored = {
    ...row,
    content: {
      ...row.content,
      values: row.content.values.map((v) => ({ ...v, quoteBodyRanges: [1, 2] })),
    },
  };
  for (const mode of ['normalized', 'kana'] as const) {
    expect(
      matchDocument(stored, parsed('カ'), { ...EMPTY_FILTERS, excludeQuotes: true }, mode),
    ).toBe(true);
    expect(matchDocument(stored, parsed('カ'), EMPTY_FILTERS, mode)).toBe(false);
  }
});
