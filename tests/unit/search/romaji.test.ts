import { describe, it, expect } from 'vitest';
import { prepareSqliteSeed } from '../../../src/storage/sqlite/sqlite-grams';
import { romajiPattern } from '../../../src/search/romaji';
import { matchingReadingSurfaces, setReadingDictionary } from '../../../src/search/readings';

describe('incremental romaji', () => {
  it.each([
    ['me-ru', 'めーる'],
    ['sa-ba-', 'さーばー'],
    ['thi', 'てぃ'],
    ['dhi', 'でぃ'],
    ['tsa', 'つぁ'],
    ['tsi', 'つぃ'],
    ['tse', 'つぇ'],
    ['tso', 'つぉ'],
    ['simekiri', 'しめきり'],
    ['shimekiri', 'しめきり'],
    ['tizu', 'ちず'],
    ['chizu', 'ちず'],
    ['mitumo', 'みつもり'],
    ['mitsumo', 'みつもり'],
    ['fune', 'ふね'],
    ['hune', 'ふね'],
    ['sanka', 'さんか'],
    ['sannka', 'さんか'],
    ['annai', 'あんない'],
    ['gakkai', 'がっかい'],
    ['mitum', 'みつもり'],
    ['mitum', 'みつまめ'],
    ['kanzi', 'かんじ'],
    ['kanji', 'かんじ'],
  ])('accepts %s for %s', (input, expected) =>
    expect(romajiPattern(input)?.test(expected)).toBe(true),
  );
  it.each([
    '',
    'ma',
    'mit',
    'PDF',
    'TAN',
    'SIM',
    'RAM',
    'JPS',
    'Ab1',
    'S-01',
    'a@b',
    '1.2',
    'tanaka.org',
  ])('does not expand %s', (input) => expect(romajiPattern(input)).toBeNull());
  it.each(
    'mail email e-mail file model value index fax member number summer match on-site in-house a-- a-b -me-ru me--ru S-01 this thin think'.split(
      ' ',
    ),
  )('keeps the SQLite text seed for %s', (text) => {
    expect(romajiPattern(text)).toBeNull();
    const query = { terms: [{ field: null, text }], fromInclusiveMs: null, toExclusiveMs: null };
    expect(
      prepareSqliteSeed(query, 'normalized', undefined, [], true).terms.length,
    ).toBeGreaterThan(0);
  });
  it.each([
    ['ten', 'すべての'],
    ['men', 'そのために'],
    ['min', 'みなさま'],
  ])('keeps a short final n literal in %s', (word, reading) => {
    expect(romajiPattern(word)?.test(reading)).toBe(false);
  });
  it('maps a partial reading back to the original normalized and dictionary spellings', () => {
    setReadingDictionary('見積\tミツモリ\n');
    expect(matchingReadingSurfaces('新：見積・ﾐﾂﾓﾘ', /みつも/)).toEqual(['見積', 'ﾐﾂﾓ']);
  });
});
