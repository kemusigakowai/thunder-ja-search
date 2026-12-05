import { describe, it, expect } from 'vitest';
import { romajiPattern } from '../../../src/search/romaji';
import { matchingReadingSurfaces, setReadingDictionary } from '../../../src/search/readings';

describe('incremental romaji', () => {
  it.each([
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
  it('maps a partial reading back to the original normalized and dictionary spellings', () => {
    setReadingDictionary('見積\tミツモリ\n');
    expect(matchingReadingSurfaces('新：見積・ﾐﾂﾓﾘ', /みつも/)).toEqual(['見積', 'ﾐﾂﾓ']);
  });
});
