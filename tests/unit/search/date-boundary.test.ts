import { describe, expect, it } from 'vitest';
import { parseDateBoundary, periodBounds } from '../../../src/search/date-boundary';

describe('parseDateBoundary', () => {
  it('returns local midnight for strict Gregorian and Japanese era dates', () => {
    expect(parseDateBoundary('2026-09-01')).toBe(new Date(2026, 8, 1).getTime());
    expect(parseDateBoundary('2026-10-01')).toBe(new Date(2026, 9, 1).getTime());
    expect(parseDateBoundary('令和8年12月1日')).toBe(new Date(2026, 11, 1).getTime());
    expect(parseDateBoundary('令和元年5月1日')).toBe(new Date(2019, 4, 1).getTime());
    expect(parseDateBoundary('平成31年4月30日')).toBe(new Date(2019, 3, 30).getTime());
    for (const value of ['2026/12/1', '2026-12-1', 'R8/12/1'])
      expect(parseDateBoundary(value)).toBe(+new Date(2026, 11, 1));
    expect(parseDateBoundary('R8-12-01')).toBe(new Date(2026, 11, 1).getTime());
    expect(parseDateBoundary('Ｒ８．１２．１')).toBe(new Date(2026, 11, 1).getTime());
  });

  it('validates the last day of February in leap and common years', () => {
    expect(parseDateBoundary('2026-02-28')).toBe(+new Date(2026, 1, 28));
    expect(parseDateBoundary('2026-02-29')).toBeNull();
    expect(parseDateBoundary('2024-02-29')).toBe(+new Date(2024, 1, 29));
  });

  it('preserves years below 100', () => {
    expect(parseDateBoundary('0050-01-01')).toBe(+new Date('0050-01-01T00:00:00'));
  });

  it.each([
    '2026-02-30',
    '2026-12/11',
    '2026/2/29',
    'R8/3-1',
    '平成32年1月1日',
    '令和0年1月1日',
    '',
  ])('rejects %j', (value) => {
    expect(parseDateBoundary(value)).toBeNull();
  });
});

it('resolves relative local dates, Japanese eras, and fiscal years', () => {
  const now = new Date(2025, 0, 3, 19); // 2025-01-03 (FY2024)
  expect(periodBounds('今年', now)).toEqual([+new Date(2025, 0, 1), +new Date(2026, 0, 1)]);
  for (const value of ['2026/3', '2026/03', 'R8/3'])
    expect(periodBounds(value, now)).toEqual([+new Date(2026, 2, 1), +new Date(2026, 3, 1)]);
  expect(periodBounds('先月', now)).toEqual([+new Date(2024, 11, 1), +new Date(2025, 0, 1)]);
  expect(periodBounds('過去30日', now)).toEqual([+new Date(2024, 11, 5), +new Date(2025, 0, 4)]);
  expect(periodBounds('過去7日', now)).toEqual([+new Date(2024, 11, 28), +new Date(2025, 0, 4)]);
  expect(periodBounds('２０２４年２月', now)).toEqual([
    +new Date(2024, 1, 1),
    +new Date(2024, 2, 1),
  ]);
  expect(periodBounds('今年度', now)).toEqual([+new Date(2024, 3, 1), +new Date(2025, 3, 1)]);
  expect(periodBounds('昨年度', now)).toEqual([+new Date(2023, 3, 1), +new Date(2024, 3, 1)]);

  const mayNow = new Date(2025, 4, 10); // 2025-05-10 (FY2025)
  expect(periodBounds('今年度', mayNow)).toEqual([+new Date(2025, 3, 1), +new Date(2026, 3, 1)]);
  expect(periodBounds('2025年度', mayNow)).toEqual([+new Date(2025, 3, 1), +new Date(2026, 3, 1)]);
  expect(periodBounds('令和7年度', mayNow)).toEqual([+new Date(2025, 3, 1), +new Date(2026, 3, 1)]);
  expect(periodBounds('R7年度', mayNow)).toEqual([+new Date(2025, 3, 1), +new Date(2026, 3, 1)]);
  expect(periodBounds('令和7年10月', mayNow)).toEqual([
    +new Date(2025, 9, 1),
    +new Date(2025, 10, 1),
  ]);
  expect(periodBounds('R7-10', mayNow)).toEqual([+new Date(2025, 9, 1), +new Date(2025, 10, 1)]);
  expect(periodBounds('令和7年', mayNow)).toEqual([+new Date(2025, 0, 1), +new Date(2026, 0, 1)]);
  expect(periodBounds('R7', mayNow)).toEqual([+new Date(2025, 0, 1), +new Date(2026, 0, 1)]);
  expect(periodBounds('2025年', mayNow)).toEqual([+new Date(2025, 0, 1), +new Date(2026, 0, 1)]);
  expect(periodBounds('2026-13', now)).toBeNull();
  expect(periodBounds('平成32年度', now)).toBeNull();
});

describe('periodBounds calendar boundaries', () => {
  it('starts the new fiscal year at local midnight on April 1', () => {
    const boundary = new Date(2025, 3, 1);
    expect(periodBounds('今年度', new Date(2025, 2, 31, 23, 59))).toEqual([
      +new Date(2024, 3, 1),
      +boundary,
    ]);
    expect(periodBounds('今年度', boundary)).toEqual([+boundary, +new Date(2026, 3, 1)]);
  });

  it('rolls month boundaries across both ends of the year', () => {
    expect(periodBounds('今月', new Date(2025, 11, 15))).toEqual([
      +new Date(2025, 11, 1),
      +new Date(2026, 0, 1),
    ]);
    expect(periodBounds('先月', new Date(2025, 0, 15))).toEqual([
      +new Date(2024, 11, 1),
      +new Date(2025, 0, 1),
    ]);
  });

  it('accepts full-width relative periods and dot-delimited era months', () => {
    const now = new Date(2025, 5, 1);
    expect(periodBounds('過去７日', now)).toEqual(periodBounds('過去7日', now));
    expect(periodBounds('Ｒ７．１０', now)).toEqual([
      +new Date(2025, 9, 1),
      +new Date(2025, 10, 1),
    ]);
  });

  it('includes the full fiscal year of the last Heisei year', () => {
    expect(periodBounds('平成31年度', new Date(2025, 5, 1))).toEqual([
      +new Date(2019, 3, 1),
      +new Date(2020, 3, 1),
    ]);
  });
});
