import { describe, expect, it } from 'vitest';
import { buildNormalizationMap } from '../../../src/search/normalization-map';

describe('buildNormalizationMap', () => {
  it('maps expanded normalized text back to the full source grapheme range', () => {
    const result = buildNormalizationMap('ｶﾞ');
    expect(result?.normalizedText).toBe('ガ');
    expect(result?.sourceRanges).toEqual([{ startUtf16: 0, endUtf16: 2 }]);
  });

  it('uses UTF-16 offsets for supplementary characters', () => {
    const result = buildNormalizationMap('😀Ａ');
    expect(result?.normalizedText).toBe('😀a');
    expect(result?.sourceRanges).toEqual([
      { startUtf16: 0, endUtf16: 2 },
      { startUtf16: 0, endUtf16: 2 },
      { startUtf16: 2, endUtf16: 3 },
    ]);
  });

  it('declines mappings when per-grapheme work cannot reproduce whole-string normalization', () => {
    expect(buildNormalizationMap('ΟΣ')).toBeNull();
  });
});

it('maps long text across bounded windows without splitting a grapheme', () => {
  const source = '前'.repeat(3000) + 'ｶﾞ' + '辻\u{E0100}';
  const map = buildNormalizationMap(source);
  expect(map?.normalizedText).toBe('前'.repeat(3000) + 'ガ辻');
  expect(map?.sourceRanges[3000]).toEqual({ startUtf16: 3000, endUtf16: 3002 });
  expect(map?.sourceRanges[3001]).toEqual({ startUtf16: 3002, endUtf16: 3005 });
  const partial = buildNormalizationMap(source, 3);
  expect(partial?.sourceRanges).toHaveLength(3);
  const combined = 'a' + '\u0301'.repeat(3000);
  expect(buildNormalizationMap(combined)?.sourceRanges[0]).toEqual({
    startUtf16: 0,
    endUtf16: 3001,
  });
});
