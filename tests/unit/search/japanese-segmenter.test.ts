import { expect, it, vi } from 'vitest';
import { snapToWordBoundary, subjectBoundaryBonus } from '../../../src/search/japanese-segmenter';

it('uses Japanese word boundaries for interior subject matches and excerpt cuts', () => {
  expect(subjectBoundaryBonus('次回開催予定の定例会議資料', '会議')).toBeGreaterThan(0);
  expect(subjectBoundaryBonus('次回開催予定の定例会議資料', '例会')).toBe(0);
  expect(snapToWordBoundary('本年度の定例会議資料を共有します', 7, 'start')).toBe(6);
  expect(snapToWordBoundary('本年度の定例会議資料を共有します', 7, 'end')).toBe(8);
  expect(snapToWordBoundary('abcdefg', 4, 'start')).toBe(4);
});
it('retains original window edges and existing subject bonuses without a word segmenter', async () => {
  vi.resetModules();
  vi.stubGlobal('Intl', { ...Intl, Segmenter: undefined });
  try {
    const fallback = await import('../../../src/search/japanese-segmenter');
    expect(fallback.snapToWordBoundary('定例会議のお知らせ', 3, 'start')).toBe(3);
    expect(fallback.subjectBoundaryBonus('次回開催予定の定例会議資料', '会議')).toBe(0);
    expect(fallback.subjectBoundaryBonus('会議のお知らせ', '会議')).toBe(3);
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});
