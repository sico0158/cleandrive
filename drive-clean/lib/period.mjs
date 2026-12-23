// period.mjs — the "안 쓴 기간" value: a whole number of months or of days, written as a token "12m" / "45d".
// The server keeps the token (settings.json "period", per PC); the finders get it as months (days / 30.44 for a day count).
export const DAY_MS = 86400000;
export const MONTH_DAYS = 30.44;
export const PERIOD_DEFAULT = '12m';
export const PERIOD_RANGE = { m: [1, 120], d: [1, 3650] };

const UNIT = { m: 'm', '개월': 'm', '달': 'm', d: 'd', '일': 'd' };

/**
 * A token from what was sent or saved, or null when it is not a period.
 * Accepts a whole number (months, the older form), or text: a whole number with an optional unit (m, 개월, d, 일).
 * Text without a unit takes `unit` (months unless given).
 */
export function parsePeriod(v, unit = 'm') {
  let n, u;
  unit = unit === 'd' ? 'd' : 'm';   // a missing or odd unit means months
  if (typeof v === 'number') { n = v; u = 'm'; }
  else if (typeof v === 'string') {
    const m = /^\s*(\d+)\s*([a-zA-Z가-힣]*)\s*$/.exec(v);
    if (!m) return null;
    n = Number(m[1]);
    u = m[2] ? (Object.hasOwn(UNIT, m[2].toLowerCase()) ? UNIT[m[2].toLowerCase()] : null) : unit;
  } else return null;
  if (u !== 'm' && u !== 'd') return null;
  if (!Number.isInteger(n)) return null;
  const [lo, hi] = PERIOD_RANGE[u];
  return n >= lo && n <= hi ? `${n}${u}` : null;
}

/** The period as months for the finders (a day count gives a fraction). */
export function periodMonths(token) {
  const t = parsePeriod(token) || PERIOD_DEFAULT;
  const n = Number(t.slice(0, -1));
  return t.endsWith('d') ? n / MONTH_DAYS : n;
}
