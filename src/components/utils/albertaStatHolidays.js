/**
 * Alberta statutory holidays, computed so any year works (owner request Dec 9 2026:
 * stat holidays are shaded blue on the PDF daily cards and on the day charts).
 *
 * The nine general holidays Alberta observes:
 *   New Year's Day, Family Day (3rd Monday of February), Good Friday,
 *   Victoria Day (the Monday preceding May 25), Canada Day (July 1),
 *   Labour Day (1st Monday of September), Thanksgiving (2nd Monday of October),
 *   Remembrance Day (November 11), Christmas Day (December 25).
 *
 * Easter Monday and Boxing Day are optional in Alberta and are deliberately not
 * shaded, so the blue rows stay to days the stores actually close for.
 */

const pad = (n) => String(n).padStart(2, '0');
const keyOf = (year, month, day) => `${year}-${pad(month)}-${pad(day)}`;

// n-th weekday of a month. weekday: 0 = Sunday .. 6 = Saturday.
const nthWeekday = (year, month, weekday, n) => {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const offset = (weekday - first + 7) % 7;
  return 1 + offset + (n - 1) * 7;
};

// Easter Sunday (Meeus/Jones/Butcher), needed for Good Friday.
const easterSunday = (year) => {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day));
};

// Victoria Day is the Monday preceding May 25, so if the 25th is a Monday it is
// the 18th, not the 25th.
const victoriaDay = (year) => {
  const may25 = new Date(Date.UTC(year, 4, 25)).getUTCDay();
  const back = may25 === 1 ? 7 : (may25 + 6) % 7;
  return 25 - back;
};

const cache = new Map();

export const albertaStatHolidays = (year) => {
  const y = Number(year);
  if (!Number.isFinite(y)) return [];
  if (cache.has(y)) return cache.get(y);
  const goodFriday = new Date(easterSunday(y).getTime() - 2 * 86400000);
  const list = [
    { key: keyOf(y, 1, 1), name: "New Year's Day" },
    { key: keyOf(y, 2, nthWeekday(y, 2, 1, 3)), name: 'Family Day' },
    { key: keyOf(y, goodFriday.getUTCMonth() + 1, goodFriday.getUTCDate()), name: 'Good Friday' },
    { key: keyOf(y, 5, victoriaDay(y)), name: 'Victoria Day' },
    { key: keyOf(y, 7, 1), name: 'Canada Day' },
    { key: keyOf(y, 9, nthWeekday(y, 9, 1, 1)), name: 'Labour Day' },
    { key: keyOf(y, 10, nthWeekday(y, 10, 1, 2)), name: 'Thanksgiving' },
    { key: keyOf(y, 11, 11), name: 'Remembrance Day' },
    { key: keyOf(y, 12, 25), name: 'Christmas Day' },
  ];
  const map = new Map(list.map((h) => [h.key, h.name]));
  cache.set(y, map);
  return map;
};

// Returns the holiday name for a calendar day, or null. month is 1-12.
export const statHolidayName = (year, month, day) => {
  const d = Number(day);
  const m = Number(month);
  if (!d || !m) return null;
  return albertaStatHolidays(year).get(keyOf(Number(year), m, d)) || null;
};

export const isStatHoliday = (year, month, day) => Boolean(statHolidayName(year, month, day));

export default albertaStatHolidays;
