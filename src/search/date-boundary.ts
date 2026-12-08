export const queryPeriods = {
  today: '今日',
  pastWeek: '過去7日',
  past30Days: '過去30日',
  thisMonth: '今月',
  lastMonth: '先月',
  lastYear: '昨年',
  thisFiscalYear: '今年度',
  lastFiscalYear: '昨年度',
} as const;

const ERAS: Record<string, { readonly offset: number; readonly max: number }> = {
  令和: { offset: 2018, max: 999 },
  R: { offset: 2018, max: 999 },
  平成: { offset: 1988, max: 31 },
  H: { offset: 1988, max: 31 },
  昭和: { offset: 1925, max: 64 },
  S: { offset: 1925, max: 64 },
  大正: { offset: 1911, max: 15 },
  T: { offset: 1911, max: 15 },
};

function eraToGregorianYear(era: string, rawYear: string): number | null {
  const info = ERAS[era.toUpperCase()];
  if (!info) return null;
  const n = rawYear === '元' ? 1 : Number(rawYear);
  // 平成31年度のように改元をまたぐ表記も受け付けるため、元号は年の範囲だけを検査する。
  if (!Number.isInteger(n) || n < 1 || n > info.max) return null;
  return info.offset + n;
}

function localMidnightMs(year: number, month: number, day: number): number {
  // new Date(year, ...) は 0〜99 年に 1900 を足す。夏時間で一日の長さが変わるので境界は現地時刻で求める。
  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** ISO形式・西暦・和暦の年月日を現地の暦日（00:00）へ変換する。 */
export function parseDateBoundary(text: string): number | null {
  const normalized = text.normalize('NFKC');
  let year: number;
  let month: number;
  let day: number;

  const isoOrJp =
    /^(\d{4})-(\d{2})-(\d{2})$/u.exec(normalized) ??
    /^(\d{4})年(\d{1,2})月(\d{1,2})日$/u.exec(normalized);
  if (isoOrJp) {
    year = Number(isoOrJp[1]);
    month = Number(isoOrJp[2]);
    day = Number(isoOrJp[3]);
  } else {
    const eraJp = /^(令和|平成|昭和|大正|[RHSTrhst])(元|\d{1,2})年(\d{1,2})月(\d{1,2})日$/u.exec(
      normalized,
    );
    const eraShort = /^([RHSTrhst])(\d{1,2})[-.](\d{1,2})[-.](\d{1,2})$/u.exec(normalized);
    const match = eraJp ?? eraShort;
    if (!match) return null;
    const resolved = eraToGregorianYear(match[1] ?? '', match[2] ?? '');
    if (resolved === null) return null;
    year = resolved;
    month = Number(match[3]);
    day = Number(match[4]);
  }

  const date = new Date(localMidnightMs(year, month, day));
  if (date.getFullYear() !== year || date.getMonth() + 1 !== month || date.getDate() !== day) {
    return null;
  }
  return date.getTime();
}

/** 隣接する日・月・年度の境界を一度だけ数えるため、終了日時を含まない半開区間を返す。 */
export function periodBounds(value: string, now: Date): readonly [number, number] | null {
  const text = value.normalize('NFKC');
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const day = now.getDate();
  const currentFiscalYear = month >= 4 ? year : year - 1;
  switch (text) {
    case queryPeriods.today:
      return [localMidnightMs(year, month, day), localMidnightMs(year, month, day + 1)];
    case queryPeriods.pastWeek:
      return [localMidnightMs(year, month, day - 6), localMidnightMs(year, month, day + 1)];
    case queryPeriods.past30Days:
      return [localMidnightMs(year, month, day - 29), localMidnightMs(year, month, day + 1)];
    case queryPeriods.thisMonth:
      return [localMidnightMs(year, month, 1), localMidnightMs(year, month + 1, 1)];
    case queryPeriods.lastMonth:
      return [localMidnightMs(year, month - 1, 1), localMidnightMs(year, month, 1)];
    case queryPeriods.lastYear:
      return [localMidnightMs(year - 1, 1, 1), localMidnightMs(year, 1, 1)];
    case queryPeriods.thisFiscalYear:
      return [
        localMidnightMs(currentFiscalYear, 4, 1),
        localMidnightMs(currentFiscalYear + 1, 4, 1),
      ];
    case queryPeriods.lastFiscalYear:
      return [
        localMidnightMs(currentFiscalYear - 1, 4, 1),
        localMidnightMs(currentFiscalYear, 4, 1),
      ];
  }

  const ym = /^(\d{4})-(\d{2})$/u.exec(text) ?? /^(\d{4})年(\d{1,2})月$/u.exec(text);
  if (ym) {
    const y = Number(ym[1]);
    const m = Number(ym[2]);
    return m >= 1 && m <= 12 ? [localMidnightMs(y, m, 1), localMidnightMs(y, m + 1, 1)] : null;
  }
  const eraYm =
    /^(令和|平成|昭和|大正|[RHSTrhst])(元|\d{1,2})年(\d{1,2})月$/u.exec(text) ??
    /^([RHSTrhst])(\d{1,2})[-.](\d{1,2})$/u.exec(text);
  if (eraYm) {
    const y = eraToGregorianYear(eraYm[1] ?? '', eraYm[2] ?? '');
    const m = Number(eraYm[3]);
    return y !== null && m >= 1 && m <= 12
      ? [localMidnightMs(y, m, 1), localMidnightMs(y, m + 1, 1)]
      : null;
  }

  const fy = /^(\d{4})年度$/u.exec(text);
  if (fy) {
    const y = Number(fy[1]);
    return [localMidnightMs(y, 4, 1), localMidnightMs(y + 1, 4, 1)];
  }
  const eraFy = /^(令和|平成|昭和|大正|[RHSTrhst])(元|\d{1,2})年度$/u.exec(text);
  if (eraFy) {
    const y = eraToGregorianYear(eraFy[1] ?? '', eraFy[2] ?? '');
    return y !== null ? [localMidnightMs(y, 4, 1), localMidnightMs(y + 1, 4, 1)] : null;
  }

  const fullYear = /^(\d{4})年$/u.exec(text);
  if (fullYear) {
    const y = Number(fullYear[1]);
    return [localMidnightMs(y, 1, 1), localMidnightMs(y + 1, 1, 1)];
  }
  const eraYear =
    /^(令和|平成|昭和|大正|[RHSTrhst])(元|\d{1,2})年$/u.exec(text) ??
    /^([RHSTrhst])(\d{1,2})$/u.exec(text);
  if (eraYear) {
    const y = eraToGregorianYear(eraYear[1] ?? '', eraYear[2] ?? '');
    return y !== null ? [localMidnightMs(y, 1, 1), localMidnightMs(y + 1, 1, 1)] : null;
  }

  return null;
}
