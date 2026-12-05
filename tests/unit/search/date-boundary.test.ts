import { describe, expect, it } from 'vitest';
import { parseDateBoundary, periodBounds } from '../../../src/search/date-boundary';

describe('parseDateBoundary', () => {
  it('returns local midnight for a strict calendar date', () => {
    expect(parseDateBoundary('2026-09-01')).toBe(new Date(2026, 8, 1).getTime());
    expect(parseDateBoundary('2026-10-01')).toBe(new Date(2026, 9, 1).getTime());
  });

  it.each(['2026-02-30', '2026-2-03', '2026/02/03', ''])('rejects %j', (value) => {
    expect(parseDateBoundary(value)).toBeNull();
  });
});

it('resolves relative local dates across years and supports whole leap months', () => {
  const now = new Date(2025, 0, 3, 19);
  expect(periodBounds('先月', now)).toEqual([+new Date(2024, 11, 1), +new Date(2025, 0, 1)]);
  expect(periodBounds('過去30日', now)).toEqual([+new Date(2024, 11, 5), +new Date(2025, 0, 4)]);
  expect(periodBounds('過去7日', now)).toEqual([+new Date(2024, 11, 28), +new Date(2025, 0, 4)]);
  expect(periodBounds('２０２４年２月', now)).toEqual([
    +new Date(2024, 1, 1),
    +new Date(2024, 2, 1),
  ]);
  expect(periodBounds('2026-13', now)).toBeNull();
});
