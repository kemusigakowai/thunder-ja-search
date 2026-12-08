import { KANJI_VARIANT_GROUPS } from '../../../src/search/kanji-variants';
import { describe, expect, it } from 'vitest';
import { normalizeText } from '../../../src/search/text-normalizer';

describe('normalizeText', () => {
  it('normalizes width and case over the whole string', () => {
    expect(normalizeText('ＡＢＣ')).toBe('abc');
    expect(normalizeText('ｶﾞｲﾄﾞ')).toBe('ガイド');
    expect(normalizeText('①')).toBe('1');
  });

  it('uses whole-string Unicode normalization for combining marks', () => {
    expect(normalizeText('カ\u3099')).toBe('ガ');
  });

  it('uses contextual lowercasing over the whole value', () => {
    expect(normalizeText('ΟΣ')).toBe('ος');
    expect(normalizeText('ΟΣΑ')).toBe('οσα');
  });

  it('preserves the original text in literal mode', () => {
    expect(normalizeText('ＡＢＣ ガイド', 'literal')).toBe('ＡＢＣ ガイド');
    expect(normalizeText('ABC', 'literal')).not.toBe(normalizeText('abc', 'literal'));
  });

  it('unifies wave dash and fullwidth tilde in normalized mode while preserving literal mode', () => {
    expect(normalizeText('10時\u301c12時')).toBe('10時~12時');
    expect(normalizeText('10時\uff5e12時')).toBe('10時~12時');
    expect(normalizeText('10時\u301c12時', 'literal')).not.toBe(
      normalizeText('10時\uff5e12時', 'literal'),
    );
  });
});

// 人名の同一性ではなく、明示した文字の対応だけを検証する。
describe('kanji variants', () => {
  it('folds the four supported forms and keeps literal distinctions', () => {
    for (const text of ['斎藤', '齋藤', '斉藤', '齊藤']) {
      expect(normalizeText(text)).toBe('斎藤');
      expect(normalizeText(text, 'literal')).toBe(text);
    }
    expect(normalizeText('佐藤')).toBe('佐藤');
  });
});

describe('extended explicit kanji variants', () => {
  it('keeps all six Sai forms distinct only in literal mode', () => {
    const forms = Array.from('斎齋斉齊䶒齐');
    expect(forms.map((ch) => normalizeText(ch))).toEqual(Array(6).fill('斎'));
    expect(forms.map((ch) => normalizeText(ch, 'literal'))).toEqual(forms);
  });
  it.each(KANJI_VARIANT_GROUPS)(
    'normalizes each form in %s and preserves the source in literal mode',
    (group) => {
      const canonical = Array.from(group)[0];
      for (const character of group) {
        expect(normalizeText(character)).toBe(canonical);
        expect(normalizeText(character, 'literal')).toBe(character);
      }
    },
  );
  it('ignores only Han variation selectors and is idempotent', () => {
    const source = '髙﨑 邊濵 辻\u{E0100} 葛\uFE00 ☀\uFE0F';
    expect(normalizeText(source)).toBe('高崎 辺浜 辻 葛 ☀\uFE0F');
    expect(normalizeText(normalizeText(source))).toBe(normalizeText(source));
    expect(normalizeText(source, 'literal')).toBe(source);
  });
});
