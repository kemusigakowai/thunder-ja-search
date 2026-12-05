export const queryPeriods = {
  today: '今日',
  pastWeek: '過去7日',
  past30Days: '過去30日',
  thisMonth: '今月',
  lastMonth: '先月',
  lastYear: '昨年',
} as const;

/** ISO形式または西暦の年月日を現地の暦日へ変換する。 */
export function parseDateBoundary(text: string): number | null {
  const digits = text.replace(/[０-９]/gu, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  const parts =
    /^(\d{4})-(\d{2})-(\d{2})$/u.exec(digits) ?? /^(\d{4})年(\d{1,2})月(\d{1,2})日$/u.exec(digits);
  if (!parts) return null;
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(0, 0, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null;
  }
  return date.getTime();
}

/** Both ends are local midnight, including on daylight-saving transitions. */
export function periodBounds(value: string, now: Date): readonly [number, number] | null {
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  const midnight = (y: number, m: number, d: number) => {
    const date = new Date(0);
    date.setFullYear(y, m, d);
    date.setHours(0, 0, 0, 0);
    return date.getTime();
  };
  switch (value) {
    case queryPeriods.today:
      return [midnight(year, month, day), midnight(year, month, day + 1)];
    case queryPeriods.pastWeek:
      return [midnight(year, month, day - 6), midnight(year, month, day + 1)];
    case queryPeriods.past30Days:
      return [midnight(year, month, day - 29), midnight(year, month, day + 1)];
    case queryPeriods.thisMonth:
      return [midnight(year, month, 1), midnight(year, month + 1, 1)];
    case queryPeriods.lastMonth:
      return [midnight(year, month - 1, 1), midnight(year, month, 1)];
    case queryPeriods.lastYear:
      return [midnight(year - 1, 0, 1), midnight(year, 0, 1)];
  }
  const text = value.normalize('NFKC');
  const ym = /^(\d{4})-(\d{2})$/u.exec(text) ?? /^(\d{4})年(\d{1,2})月$/u.exec(text);
  if (!ym) return null;
  const y = Number(ym[1]),
    m = Number(ym[2]);
  return m >= 1 && m <= 12 ? [midnight(y, m - 1, 1), midnight(y, m, 1)] : null;
}
