import { describe, expect, it } from 'vitest';
import { generateGrams, lookupGrams } from '../../../src/search/gram-generator';

describe('generateGrams', () => {
  it('generates unique unigrams and adjacent bigrams by code point', () => {
    expect(new Set(generateGrams('東京東京'))).toEqual(new Set(['東', '京', '東京', '京東']));
  });

  it('does not split supplementary characters into surrogate halves', () => {
    const smile = '😀';
    expect(new Set(generateGrams(`${smile}東京`))).toEqual(
      new Set([smile, '東', '京', `${smile}東`, '東京']),
    );
  });

  it('handles one-code-point and empty values', () => {
    expect(generateGrams('京')).toEqual(['京']);
    expect(generateGrams('')).toEqual([]);
  });
});

it('probes distinctive pairs before common pairs without dropping keys or splitting code points', () => {
  expect(lookupGrams('https://A7量子'.toLowerCase()).slice(0, 2)).toEqual(['a7', '量子']);
  expect(lookupGrams('お知らせ量子')[0]).toBe('量子');
  expect(lookupGrams('thx')).toEqual(['hx', 'th']);
  expect(lookupGrams('𠮷')).toEqual(['𠮷']);
  expect(new Set(lookupGrams('お知らせ量子'))).toEqual(
    new Set(['お知', '知ら', 'らせ', 'せ量', '量子']),
  );
});
