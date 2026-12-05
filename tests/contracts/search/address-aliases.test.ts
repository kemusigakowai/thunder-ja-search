import { it, expect } from 'vitest';
import { prepareContentMatcher } from '../../../src/search/document-matcher';
import { normalizeText } from '../../../src/search/text-normalizer';
import { cleanAlias } from '../../../src/search/custom-alias';
import type { StoredDocument, SearchTerm } from '../../../src/domain/models';
const registered = cleanAlias('address', ' First@Example.invalid ', 'つのだ');
const society = cleanAlias('surface', '試験学会', 'jps');
function row(address: string): StoredDocument {
  const box = { headerText: '角田 <' + address + '>', address, displayName: '角田' };
  return {
    document: {
      docId: 'doc',
      docNo: 1,
      headerMessageId: null,
      headerFingerprint: 'h',
      subject: '試験学会',
      folderKey: 'f',
      fromValues: [box],
      toValues: [],
      sentAtMs: 1,
      isRead: false,
      isFlagged: false,
      sizeBytes: null,
      version: 1,
      hasAttachments: false,
      headerReadings: [
        { original: '試験学会', kana: 'しけんがっかい', spans: [] },
        { original: '角田', kana: 'つのだ', spans: [] },
      ],
    },
    content: {
      docNo: 1,
      generation: 1,
      normalizationVersion: 3,
      extractionVersion: 1,
      bodyFingerprint: null,
      bodyState: { kind: 'pending' },
      values: [],
    },
  };
}
it('keeps a registered reading tied to its address and organization aliases tied to their field', () => {
  const matches = (text: string, field: SearchTerm['field']) =>
    prepareContentMatcher(
      { terms: [{ field, text }], fromInclusiveMs: null, toExclusiveMs: null },
      'normalized',
      [],
      undefined,
      true,
      [registered, society],
    );
  const actual = row(registered.target);
  const other = row('other@example.invalid');
  expect(matches('tsunoda', 'from')(actual)).toBe(true);
  expect(matches('tsunoda', 'from')(other)).toBe(false);
  expect(matches('ツノダ', 'to')(actual)).toBe(false);
  expect(matches('つのだ', 'reading')(actual)).toBe(true);
  expect(matches('つのだ', 'reading')(other)).toBe(false);
  expect(matches('JPS', 'subject')(actual)).toBe(true);
  expect(matches('JPS', 'body')(actual)).toBe(false);
});
it('folds Latin accents, ligatures and punctuation while retaining Japanese voicing and original mode', () => {
  expect(normalizeText('CŒUR—Straße “CAFÉ”')).toBe('coeur-strasse "cafe"');
  expect(normalizeText('ガ')).not.toBe(normalizeText('カ'));
  expect(normalizeText('Café', 'literal')).toBe('Café');
});
