import { parseDate } from '../public/time.js';

const MAX_TITLE = 200;
const MAX_DESC = 5000;
const MAX_CAT = 40;
const MAX_URL = 2000;
const DEFAULT_SCORE = 50;

function safeUrl(raw) {
  const u = String(raw ?? '').trim();
  if (u.length > MAX_URL) return '';
  if (!/^https?:\/\/\S+$/i.test(u)) return '';
  return u;
}

function parseScore(raw) {
  const score = Number(raw ?? DEFAULT_SCORE);
  if (!Number.isFinite(score)) return DEFAULT_SCORE;
  return Math.max(0, Math.min(100, score));
}

function parseEnd(raw, start) {
  if (!String(raw).trim()) return null;
  const end = parseDate(raw);
  if (!end) throw new Error(`Could not read the end date "${raw}".`);
  if (end.t < start.t) throw new Error('The end date is before the start date.');
  return end;
}

// Throws a user-facing message when the input cannot become an entry.
export function normalizeEntry(raw) {
  const title = String(raw.title ?? raw.name ?? '').trim().slice(0, MAX_TITLE);
  if (!title) throw new Error('Title is required');

  const start = parseDate(raw.date ?? raw.start ?? raw.release_date ?? raw.year);
  if (!start) throw new Error(`Could not read the date "${raw.date ?? raw.start ?? ''}". Use 1998, 1998-11 or 1998-11-19.`);

  const end = parseEnd(raw.end ?? raw.end_date ?? '', start);
  return {
    title,
    t: start.t,
    p: start.p,
    e: end?.t ?? null,
    ep: end?.p ?? null,
    category: String(raw.category ?? raw.genre ?? raw.cat ?? '').trim().slice(0, MAX_CAT),
    score: parseScore(raw.score ?? raw.importance),
    url: safeUrl(raw.url ?? raw.link),
    image: safeUrl(raw.image ?? raw.img),
    description: String(raw.description ?? '').slice(0, MAX_DESC),
  };
}

// A JSON array, {entries: [...]}, or CSV with a header row.
export function parseImport(text) {
  const rows = looksLikeJson(text) ? jsonRows(text) : csvRows(text);
  const entries = [];
  const errors = [];
  rows.forEach((row, i) => {
    try {
      entries.push(normalizeEntry(row));
    } catch (err) {
      errors.push(`Row ${i + 1}: ${err.message}`);
    }
  });
  return { entries, skipped: errors.length, errors: errors.slice(0, 10) };
}

const looksLikeJson = (text) => /^\s*[[{]/.test(text);

function jsonRows(text) {
  const data = JSON.parse(text);
  const rows = Array.isArray(data) ? data : data.entries;
  if (!Array.isArray(rows)) throw new Error('Expected a JSON array of entries.');
  return rows;
}

function csvRows(text) {
  const records = parseCsv(text);
  if (records.length < 2) throw new Error('CSV needs a header row and at least one entry.');
  const header = records[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
  return records.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

function parseCsv(text) {
  const records = [];
  let row = [], field = '', quoted = false;

  const endField = () => { row.push(field); field = ''; };
  const endRow = () => {
    endField();
    if (row.some((f) => f !== '')) records.push(row);
    row = [];
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') { field += c; continue; }
      if (text[i + 1] === '"') { field += '"'; i++; continue; }
      quoted = false;
      continue;
    }
    if (c === '"') { quoted = true; continue; }
    if (c === ',') { endField(); continue; }
    if (c !== '\n' && c !== '\r') { field += c; continue; }
    if (c === '\r' && text[i + 1] === '\n') i++;
    endRow();
  }
  endRow();
  return records;
}
