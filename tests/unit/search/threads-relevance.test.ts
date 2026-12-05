import { expect, it } from 'vitest';
import type { DocumentRecord, IndexedFieldValue, StoredDocument } from '../../../src/domain/models';
import {
  groupMatches,
  orderThreadMembers,
  planThreadContext,
  readThreadHeaders,
  subjectThreadKey,
} from '../../../src/search/threads';
import { prepareRelevance } from '../../../src/search/relevance';
import { HtmlTextExtractor } from '../../../src/extraction/html-text-extractor';
import { normalizeForIndex } from '../../../src/search/text-normalizer';

const document: DocumentRecord = {
  docId: 'id',
  docNo: 1,
  headerMessageId: null,
  subject: '案内',
  sentAtMs: null,
  version: 1,
  isRead: false,
  isFlagged: false,
  hasAttachments: false,
  headerFingerprint: 'f',
  folderKey: 'folder',
  fromValues: [],
  toValues: [],
  sizeBytes: null,
};
it('chooses the MIME root and splits legacy subject matches separated by more than 30 days', () => {
  const ref = readThreadHeaders(
    {
      contentType: 'message/rfc822',
      headers: {
        References: ['<root@example.invalid>\r\n <parent@example.invalid>'],
        'In-Reply-To': ['<parent@example.invalid>'],
      },
    },
    document,
  );
  expect(ref).toEqual({
    threadKey: 'ref:root@example.invalid',
    references: ['root@example.invalid', 'parent@example.invalid'],
    inReplyTo: 'parent@example.invalid',
  });
  expect(
    readThreadHeaders(
      { contentType: 'message/rfc822', headers: { 'in-reply-to': ['<parent@example.invalid>'] } },
      document,
    ).threadKey,
  ).toBe('ref:parent@example.invalid');
  const key = subjectThreadKey(' Re: Fwd: 【通知】案内', 'id');
  expect(key).toBe(subjectThreadKey(document.subject, 'other'));
  const rows = [1, 30, 61, null].map((day, i) => ({
    docId: String(i),
    docNo: i,
    sentAtMs: day === null ? null : day * 86400000,
    threadKey: key,
  }));
  expect(groupMatches(rows, 'desc').map((g) => g.map((r) => r.docId))).toEqual([
    ['2'],
    ['1', '0'],
    ['3'],
  ]);
});
it('distinguishes subject, sender, filenames, body repetitions, and plain or HTML quotations', () => {
  const score = prepareRelevance(
    { terms: [{ field: null, text: '会議' }], fromInclusiveMs: null, toExclusiveMs: null },
    'normalized',
    [],
  );
  function run(field: IndexedFieldValue['field'], text: string, quotes?: readonly number[]) {
    const row: StoredDocument = {
      document: { ...document, subject: field === 'subject' ? text : '' },
      content: {
        generation: 1,
        docNo: 1,
        normalizationVersion: 4,
        extractionVersion: 2,
        bodyState: { kind: 'ready', indexedAtMs: 0 },
        bodyFingerprint: null,
        values: [
          {
            field,
            valueId: 'v',
            literalText: text,
            normalizedText: normalizeForIndex(text),
            ...(quotes ? { quoteBodyRanges: quotes } : {}),
          },
        ],
      },
    };
    return score(row);
  }
  expect(run('subject', '会議 提案')).toBe(13);
  expect(run('from', '会議 事務局')).toBe(8);
  expect(run('attachment', '会議.pdf')).toBe(6);
  expect(run('file', '議事録：会議')).toBe(3);
  expect(run('body', '会議')).toBe(3);
  expect(run('body', '会議'.repeat(20))).toBe(6);
  expect(run('body', '返信\n> 会議')).toBe(1);
  const extracted = new HtmlTextExtractor().extractBody('<p>返信</p><blockquote>会議</blockquote>');
  expect(run('body', extracted.text, extracted.quoteBodyRanges)).toBe(1);
});

it('walks reply branches by chronology, prefers immediate replies and breaks cycles', () => {
  const row = (docNo: number, inReplyTo?: string, references?: readonly string[]) => ({
    docNo,
    docId: String(docNo),
    headerId: String(docNo),
    sentAtMs: docNo,
    ...(inReplyTo ? { inReplyTo } : {}),
    ...(references ? { references } : {}),
  });
  const rows = [
    row(4, 'unmatched', ['1', '2', 'missing']),
    row(3, '1', ['2']),
    row(2, '1'),
    row(1),
    row(6, '5'),
    row(5, '6'),
  ];
  expect(orderThreadMembers(rows).map(({ ref, depth }) => [ref.docNo, depth])).toEqual([
    [1, 0],
    [2, 1],
    [4, 2],
    [3, 1],
    [5, 0],
    [6, 1],
  ]);
});

it('keeps a distant ancestor and immediate neighbors within the conversation display limit', () => {
  const rows = Array.from({ length: 155 }, (_, i) => ({
    ...document,
    docId: String(i),
    docNo: i,
    sentAtMs: i,
    threadKey: 'ref:root',
    headerMessageId: i === 0 ? '<root>' : '<id' + i + '>',
  }));
  const match = {
    docId: '120',
    docNo: 120,
    sentAtMs: 120,
    threadKey: 'ref:root',
    headerId: 'id120',
    inReplyTo: 'id85',
  };
  const plan = planThreadContext([[match]]);
  expect(plan.requests).toHaveLength(1);
  const selected = plan.select(rows, new Set(['120', '121']))[0]?.map((row) => row.docNo);
  expect(selected).toHaveLength(99);
  expect(selected).toEqual(expect.arrayContaining([0, 85, 119, 122]));
  expect(selected).not.toContain(120);
  expect(selected).not.toContain(121);
  expect(selected).not.toContain(1);
});
