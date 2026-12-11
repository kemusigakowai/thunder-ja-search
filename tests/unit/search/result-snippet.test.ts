import { prepareRelevance } from '../../../src/search/relevance';
import { parseSearchQuery } from '../../../src/search/query-parser';
import { prepareHeaderMatches } from '../../../src/search/header-matches';
import { createDocumentPreview } from '../../../src/search/document-preview';
import { describe, expect, it } from 'vitest';
import { createResultPresentation, findHighlightRanges } from '../../../src/search/result-snippet';
import { normalizeText } from '../../../src/search/text-normalizer';
import type { StoredDocument } from '../../../src/domain/models';

function stored(parts: readonly string[]): StoredDocument {
  return {
    document: {
      docId: 'snippet',
      docNo: 1,
      version: 1,
      folderKey: 'a',
      subject: '<img> ＡＢＣ',
      sentAtMs: null,
      fromValues: [],
      toValues: [],
      sizeBytes: null,
      isRead: false,
      isFlagged: false,
      hasAttachments: false,
      headerMessageId: null,
      headerFingerprint: 'a',
    },
    content: {
      generation: 1,
      docNo: 1,
      normalizationVersion: 3,
      extractionVersion: 1,
      bodyState: { kind: 'ready', indexedAtMs: 1 },
      bodyFingerprint: null,
      values: parts.map((text, index) => ({
        field: 'body',
        valueId: String(index),
        literalText: text,
        normalizedText: normalizeText(text),
      })),
    },
  };
}
describe('matching snippets and source highlights', () => {
  it('uses the exact registered person for ranking and reading details', () => {
    const row = stored(['tanaka']);
    const other = { headerText: '田中', displayName: '田中', address: 'other@example.test' };
    const target = 'chosen@example.test';
    const aliases = [{ kind: 'address' as const, target, reading: 'たなか' }];
    const mail = {
      ...row,
      document: {
        ...row.document,
        subject: '',
        fromValues: [other],
        headerReadings: [{ original: '田中', kana: 'たなか', spans: [] }],
      },
    };
    const withTarget = {
      ...mail,
      document: {
        ...mail.document,
        toValues: [{ headerText: target, displayName: null, address: target }],
      },
    };
    const roman = parseSearchQuery('tanaka');
    const kana = parseSearchQuery('読み：たなか');
    if (!roman.ok || !kana.ok) throw Error('invalid_fixture_query');
    const score = prepareRelevance(roman.value, 'normalized', [], undefined, true, 0, aliases);
    expect(score(mail)).toBe(3);
    expect(score(withTarget)).toBe(11);
    const result = createResultPresentation(
      withTarget,
      kana.value,
      'kana',
      other.headerText,
      [],
      undefined,
      true,
      true,
      aliases,
    );
    expect(result.matchDetails).toEqual(['登録した別名（' + target + '）：たなか']);
    expect(result.fromHighlights).toEqual([]);
    expect(result.toHighlights.length).toBeGreaterThan(0);
  });

  it('scores body matches crossing adjacent regions or a normalization boundary', () => {
    for (const [body, queryText, range, excludeQuotes] of [
      ['会議', '本文：会議', [1, 2], false],
      ['ｶﾞ', '本文：カ', [1, 2], true],
    ] as const) {
      const row = stored([body]);
      const mail = {
        ...row,
        content: {
          ...row.content,
          values: row.content.values.map((v) => ({ ...v, quoteBodyRanges: range })),
        },
      };
      const query = parseSearchQuery(queryText);
      if (!query.ok) throw Error('invalid_fixture_query');
      expect(
        prepareRelevance(query.value, 'normalized', [], undefined, false, 0, [], undefined, {
          excludeQuotes,
        })(mail),
      ).toBe(3);
    }
  });

  it('highlights an older normalized body using the current search mode in the list and preview', () => {
    const old = stored(['ｶﾞｲﾄﾞ']);
    const mail = {
      ...old,
      content: {
        ...old.content,
        values: old.content.values.map((v) => ({ ...v, normalizedText: v.literalText })),
      },
    };
    const query = parseSearchQuery('本文：がいど');
    if (!query.ok) throw Error('invalid_fixture_query');
    const range = [{ startUtf16: 0, endUtf16: 5 }];
    expect(createResultPresentation(mail, query.value, 'kana', '').snippetHighlights).toEqual(
      range,
    );
    expect(createDocumentPreview(mail, query.value, 'kana').ranges).toEqual(range);
  });

  it('does not read the body for list presentation', () => {
    const mail = stored(['本文']);
    const body = mail.content.values[0];
    if (!body) throw new Error('missing_fixture');
    Object.defineProperty(body, 'literalText', {
      get() {
        throw new Error('unexpected body access');
      },
    });
    const result = createResultPresentation(
      mail,
      { terms: [{ field: null, text: 'abc' }], fromInclusiveMs: null, toExclusiveMs: null },
      'normalized',
      '',
      [],
      undefined,
      false,
      false,
    );
    expect(result).toMatchObject({
      snippet: '',
      snippetHighlights: [],
      subjectHighlights: [{ startUtf16: 6, endUtf16: 9 }],
    });
  });

  it('highlights the original voiced kana across scripts and half-width graphemes', () => {
    const text = '😀ｶﾞいド かいと';
    const result = createResultPresentation(
      stored([text]),
      { terms: [{ field: 'body', text: 'がいど' }], fromInclusiveMs: null, toExclusiveMs: null },
      'kana',
      '',
    );
    expect(
      result.snippetHighlights.map((r) => result.snippet.slice(r.startUtf16, r.endUtf16)),
    ).toEqual(['ｶﾞいド']);
  });

  it('shows a late match from a later MIME part instead of the start of the first part', () => {
    const query = {
      terms: [{ field: null, text: '高崎' }],
      fromInclusiveMs: null,
      toExclusiveMs: null,
    } as const;
    const result = createResultPresentation(
      stored(['first body', '前'.repeat(500) + '髙﨑の資料']),
      query,
      'normalized',
      '',
    );
    expect(result.snippet).toContain('髙﨑');
    expect(result.snippet.length).toBeLessThanOrEqual(240);
    expect(
      result.snippetHighlights.map((range) =>
        result.snippet.slice(range.startUtf16, range.endUtf16),
      ),
    ).toEqual(['髙﨑']);
  });
  it('fits long matches to the excerpt and caps the visible part of oversized phrases', () => {
    for (const length of [200, 300]) {
      const phrase = 'a'.repeat(length);
      const result = createResultPresentation(
        stored(['先'.repeat(100) + phrase + '後'.repeat(30)]),
        { terms: [{ field: 'body', text: phrase }], fromInclusiveMs: null, toExclusiveMs: null },
        'literal',
        '',
      );
      expect(result.snippet.length).toBeLessThanOrEqual(240);
      expect(
        result.snippetHighlights.map((r) => result.snippet.slice(r.startUtf16, r.endUtf16)),
      ).toEqual([phrase.slice(0, 240)]);
    }
  });

  it('maps contractions, expansions, combining marks and ideographic selectors to original graphemes', () => {
    expect(findHighlightRanges('ｶﾞ ① 辻\u{E0100}', ['ガ', '1', '辻'], 'normalized')).toEqual([
      { startUtf16: 0, endUtf16: 2 },
      { startUtf16: 3, endUtf16: 4 },
      { startUtf16: 5, endUtf16: 8 },
    ]);
    expect(findHighlightRanges('ＡＢＣ', ['abc'], 'literal')).toEqual([]);
    expect(findHighlightRanges('ΟΣ', ['ος'], 'normalized')).toEqual([]);
  });
  it('merges overlapping ranges and keeps emoji selectors and original text', () => {
    expect(findHighlightRanges('abc', ['ab', 'bc'], 'literal')).toEqual([
      { startUtf16: 0, endUtf16: 3 },
    ]);
    expect(normalizeText('☀\uFE0F')).toBe('☀\uFE0F');
    const result = createResultPresentation(
      stored(['😀'.repeat(120) + 'needle']),
      { terms: [{ field: 'body', text: 'needle' }], fromInclusiveMs: null, toExclusiveMs: null },
      'literal',
      '',
    );
    expect(result.snippet).toContain('needle');
    expect(result.snippet.charCodeAt(0)).not.toBeGreaterThanOrEqual(0xdc00);
  });
});

it('does not highlight a phrase across separate sender values', () => {
  const base = stored(['甲, 乙']);
  const row = {
    ...base,
    document: {
      ...base.document,
      fromValues: [
        { headerText: '甲', displayName: null, address: null },
        { headerText: '乙', displayName: null, address: null },
      ],
    },
  };
  const presentation = createResultPresentation(
    row,
    { terms: [{ field: null, text: '甲, 乙' }], fromInclusiveMs: null, toExclusiveMs: null },
    'literal',
    '甲, 乙',
  );
  expect(presentation.fromHighlights).toEqual([]);
  expect(presentation.snippetHighlights).toEqual([{ startUtf16: 0, endUtf16: 4 }]);
});

it('previews all body matches, prioritizes original text across MIME parts and preserves UTF-16 spans', () => {
  const mail = stored(['> ｶﾞｲﾄﾞ\n' + 'ｶﾞｲﾄﾞ'.repeat(10), '<img> ガイド']);
  const parsed = {
    terms: [{ field: 'body' as const, text: 'がいど' }],
    fromInclusiveMs: null,
    toExclusiveMs: null,
  };
  const result = createDocumentPreview(mail, parsed, 'kana');
  expect(result.ranges).toHaveLength(12);
  expect(result.firstMatch).toBe(1);
  expect(result.onlyQuoted).toBe(false);
  expect(result.ranges.map((r) => result.text.slice(r.startUtf16, r.endUtf16))).toEqual([
    ...Array<string>(11).fill('ｶﾞｲﾄﾞ'),
    'ガイド',
  ]);
  const quoted = createDocumentPreview(stored(['> ガイド']), parsed, 'kana');
  expect(quoted).toMatchObject({ firstMatch: 0, onlyQuoted: true });
});

it('caps marks across MIME parts while reserving an unquoted match and keeping all text', () => {
  const query = {
    terms: [{ field: null, text: '会' }],
    fromInclusiveMs: null,
    toExclusiveMs: null,
  };
  const result = createDocumentPreview(
    stored(['> ' + '会'.repeat(370), '会！']),
    query,
    'normalized',
  );
  expect(result.ranges).toHaveLength(300);
  expect(result.text.endsWith('会！')).toBe(true);
  expect(result.highlightsTruncated).toBe(true);
  expect(result.firstMatch).toBe(299);
  expect(result.ranges[299]?.startUtf16).toBe(result.text.length - 2);
  expect(
    createDocumentPreview(stored(['会'.repeat(300)]), query, 'normalized').highlightsTruncated,
  ).toBeUndefined();
});

it('highlights To, Cc and Bcc including a third recipient or an address behind a name', () => {
  const source = stored(['> needle']);
  const mail = {
    ...source,
    document: {
      ...source.document,
      toValues: (['to', 'cc', 'bcc'] as const).map((recipientKind, index) => ({
        recipientKind,
        displayName: 'person' + index,
        address: 'user' + index + '@example.invalid',
        headerText: 'person' + index + ' <user' + index + '@example.invalid>',
      })),
    },
  };
  for (const field of ['to', 'person'] as const) {
    for (const [index, box] of mail.document.toValues.entries()) {
      const query = {
        terms: [{ field, text: box.address }],
        fromInclusiveMs: null,
        toExclusiveMs: null,
      };
      const row = createResultPresentation(mail, query, 'normalized', '');
      expect(row.toText.startsWith(box.headerText)).toBe(true);
      const marked = row.toHighlights.map((r) => row.toText.slice(r.startUtf16, r.endUtf16));
      expect(marked).toEqual([box.address]);
      const preview = createDocumentPreview(mail, query, 'normalized');
      const ranges = [preview.recipientsHighlights, preview.ccHighlights, preview.bccHighlights][
        index
      ];
      expect(ranges?.length).toBe(1);
    }
  }
});

it('locates reading, romaji, spelling, contact and alias matches on the recipient label', () => {
  const source = stored(['> tanaka']);
  const mail = {
    ...source,
    document: {
      ...source.document,
      toValues: [
        {
          displayName: 'たなか 見積書',
          address: 'user@example.invalid',
          headerText: 'たなか 見積書 <user@example.invalid>',
        },
      ],
      headerReadings: [
        { original: 'たなか 見積書', kana: 'たなか みつもりしょ', spans: [] as const },
      ],
    },
  };
  for (const [text, field, romaji, expected] of [
    ['tanaka', 'to', true, 'たなか'],
    ['たなか', 'reading', false, 'たなか 見積書'],
    ['見積もり書', 'to', false, '見積書'],
    ['director', null, false, 'user@example.invalid'],
    ['staff', 'person', false, 'user@example.invalid'],
  ] as const) {
    const query = { terms: [{ text, field }], fromInclusiveMs: null, toExclusiveMs: null };
    const row = createResultPresentation(
      mail,
      query,
      'normalized',
      '',
      [{ contactId: 'key', names: ['staff'], addresses: ['user@example.invalid'] }],
      undefined,
      romaji,
      true,
      text === 'director'
        ? [{ kind: 'address', target: 'user@example.invalid', reading: 'director' }]
        : [],
    );
    expect(row.toHighlights.map((r) => row.toText.slice(r.startUtf16, r.endUtf16))).toContain(
      expected,
    );
    expect(row.bodyRegion).toBeUndefined();
    const headers = prepareHeaderMatches(
      query,
      'normalized',
      [{ contactId: 'key', names: ['staff'], addresses: ['user@example.invalid'] }],
      undefined,
      romaji,
      text === 'director'
        ? [{ kind: 'address', target: 'user@example.invalid', reading: 'director' }]
        : [],
    );
    const preview = createDocumentPreview(mail, query, 'normalized', undefined, {}, headers);
    expect(
      preview.recipientsHighlights?.map((range) =>
        preview.recipients.slice(range.startUtf16, range.endUtf16),
      ),
    ).toContain(expected);
  }
});

it('keeps complete person addresses and directory matches attached to the right mailbox', () => {
  const source = stored(['> directoryname']);
  const recipients = ['xxalice', 'zzalice', 'alice'].map((name) => ({
    address: name + '@example.invalid',
    displayName: 'Member',
    headerText: 'Member <' + name + '@example.invalid>',
  }));
  const mail = { ...source, document: { ...source.document, toValues: recipients } };
  const query = {
    terms: [{ text: 'alice@example.invalid', field: 'person' as const }],
    fromInclusiveMs: null,
    toExclusiveMs: null,
  };
  const row = createResultPresentation(mail, query, 'normalized', '');
  expect(row.toText.startsWith('Member <alice@example.invalid>')).toBe(true);
  const preview = createDocumentPreview(mail, query, 'normalized');
  expect(preview.recipientsHighlights?.map((r) => r.startUtf16)).toEqual([
    preview.recipients.lastIndexOf('alice@'),
  ]);
  const quoted = { ...source, document: { ...source.document, toValues: recipients.slice(0, 2) } };
  const contactQuery = { ...query, terms: [{ text: 'directoryname', field: null }] };
  const directory = [
    { contactId: 'c', names: ['directoryname'], addresses: ['alice@example.invalid'] },
  ];
  const result = createResultPresentation(quoted, contactQuery, 'normalized', '', directory);
  expect(result.toHighlights).toEqual([]);
  expect(result.bodyRegion).toBe('quote');
});

it('clips excerpts to the searchable side of a signature for body and header matches', () => {
  const body =
    '本文の会議です。\n---\n例示署名 / Example Taro\nTel: 03-1234-5678\n---\n次回案内をお送りします。';
  for (const [field, word, visible] of [
    ['body', '会議', '会議'],
    ['body', '次回', '次回'],
    ['subject', 'abc', '会議'],
  ] as const) {
    const query = { terms: [{ field, text: word }], fromInclusiveMs: null, toExclusiveMs: null };
    const result = createResultPresentation(
      stored([body]),
      query,
      'normalized',
      '',
      [],
      undefined,
      false,
      true,
      [],
      { excludeSignatures: true },
    );
    expect(result.snippet).toContain(visible);
    expect(result.snippet).not.toContain('例示署名');
    if (field === 'body')
      expect(
        result.snippetHighlights.map((range) =>
          result.snippet.slice(range.startUtf16, range.endUtf16),
        ),
      ).toContain(word);
  }
});
