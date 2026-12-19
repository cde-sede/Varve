// Time is fractional days since 1970-01-01 UTC. Years are astronomical (1 BC = year 0).

export const DAY_MS = 864e5;
export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function makeDays(y, mo = 1, d = 1, h = 0, mi = 0) {
  const dt = new Date(0);
  dt.setUTCFullYear(y, mo - 1, d);
  dt.setUTCHours(h, mi, 0, 0);
  return dt.getTime() / DAY_MS;
}

export function parts(t) {
  const dt = new Date(Math.round(t * DAY_MS));
  return { y: dt.getUTCFullYear(), mo: dt.getUTCMonth() + 1, d: dt.getUTCDate(), h: dt.getUTCHours(), mi: dt.getUTCMinutes() };
}

export function daysInMonth(y, mo) {
  return makeDays(mo === 12 ? y + 1 : y, mo === 12 ? 1 : mo + 1, 1) - makeDays(y, mo, 1);
}

const pad = (n) => String(n).padStart(2, '0');

const BC = /^(\d{1,6})\s*(BC|BCE)$/i;
const ISO = /^(-?\d{1,6})(?:-(\d{1,2})(?:-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?)?)?$/;

// "1998", "1998-11", "1998-11-19", "1998-11-19T14:05", "-450", "450 BC",
// or anything Date.parse reads ("Nov 19, 1998").
export function parseDate(input) {
  if (input == null) return null;
  const s = String(input).trim();
  if (!s) return null;

  const bc = BC.exec(s);
  if (bc) return { t: makeDays(1 - Number(bc[1])), p: 'year' };

  const iso = ISO.exec(s);
  if (iso) return parseIso(iso);

  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return null;
  const dt = new Date(ms);
  return { t: makeDays(dt.getFullYear(), dt.getMonth() + 1, dt.getDate()), p: 'day' };
}

function parseIso([, year, month, day, hour, minute]) {
  const y = Number(year);
  const mo = month ? Number(month) : 1;
  const d = day ? Number(day) : 1;
  const h = hour ? Number(hour) : 0;
  const mi = minute ? Number(minute) : 0;
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  const p = hour ? 'minute' : day ? 'day' : month ? 'month' : 'year';
  return { t: makeDays(y, mo, d, h, mi), p };
}

export function yearLabel(y) {
  return y <= 0 ? `${1 - y} BC` : String(y);
}

export function formatDate(t, p = 'day') {
  if (t == null) return '';
  const { y, mo, d, h, mi } = parts(t);
  const ys = yearLabel(y);
  switch (p) {
    case 'year': return ys;
    case 'month': return `${MONTHS[mo - 1]} ${ys}`;
    case 'minute': return `${d} ${MONTHS[mo - 1]} ${ys}, ${pad(h)}:${pad(mi)}`;
    default: return `${d} ${MONTHS[mo - 1]} ${ys}`;
  }
}

export function formatRange(t, p, e, ep) {
  if (e == null) return formatDate(t, p);
  return `${formatDate(t, p)} – ${formatDate(e, ep || p)}`;
}

export function toInput(t, p = 'day') {
  if (t == null) return '';
  const { y, mo, d, h, mi } = parts(t);
  switch (p) {
    case 'year': return String(y);
    case 'month': return `${y}-${pad(mo)}`;
    case 'minute': return `${y}-${pad(mo)}-${pad(d)}T${pad(h)}:${pad(mi)}`;
    default: return `${y}-${pad(mo)}-${pad(d)}`;
  }
}

export function precisionForSpan(span) {
  if (span > 40 * 365) return 'year';
  if (span > 3 * 365) return 'month';
  if (span > 3) return 'day';
  return 'minute';
}
