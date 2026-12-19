import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS timelines (
  id INTEGER PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY,
  timeline_id INTEGER NOT NULL REFERENCES timelines(id) ON DELETE CASCADE,
  t REAL NOT NULL,
  precision TEXT NOT NULL DEFAULT 'day',
  t_end REAL,
  precision_end TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  score REAL NOT NULL DEFAULT 50,
  url TEXT NOT NULL DEFAULT '',
  image TEXT NOT NULL DEFAULT '',
  rev INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS entries_tl_t ON entries(timeline_id, t);
CREATE TABLE IF NOT EXISTS categories (
  timeline_id INTEGER NOT NULL REFERENCES timelines(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color INTEGER NOT NULL,
  PRIMARY KEY (timeline_id, name)
);
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY,
  timeline_id INTEGER NOT NULL REFERENCES timelines(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  user TEXT NOT NULL,
  action TEXT NOT NULL,
  entry_id INTEGER,
  title TEXT NOT NULL DEFAULT '',
  t REAL
);
CREATE INDEX IF NOT EXISTS activity_tl ON activity(timeline_id, id);
`;

export function openDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);

  const q = {
    listTimelines: db.prepare(`SELECT t.*, (SELECT COUNT(*) FROM entries e WHERE e.timeline_id = t.id) AS count FROM timelines t ORDER BY t.created_at`),
    timelineBySlug: db.prepare(`SELECT * FROM timelines WHERE slug = ?`),
    insertTimeline: db.prepare(`INSERT INTO timelines (slug, title, description, created_by, created_at) VALUES (?, ?, ?, ?, ?)`),
    updateTimeline: db.prepare(`UPDATE timelines SET title = ?, description = ? WHERE id = ?`),
    entriesFor: db.prepare(`SELECT id, t, precision, t_end, precision_end, title, category, score, image FROM entries WHERE timeline_id = ?`),
    entry: db.prepare(`SELECT * FROM entries WHERE id = ? AND timeline_id = ?`),
    insertEntry: db.prepare(`INSERT INTO entries (timeline_id, t, precision, t_end, precision_end, title, description, category, score, url, image, created_by, updated_by, created_at, updated_at)
      VALUES ($tl, $t, $p, $e, $ep, $title, $description, $category, $score, $url, $image, $by, $by, $now, $now)`),
    updateEntry: db.prepare(`UPDATE entries SET t = $t, precision = $p, t_end = $e, precision_end = $ep, title = $title, description = $description,
      category = $category, score = $score, url = $url, image = $image, updated_by = $by, updated_at = $now, rev = rev + 1
      WHERE id = $id AND timeline_id = $tl AND rev = $rev`),
    deleteEntry: db.prepare(`DELETE FROM entries WHERE id = ? AND timeline_id = ?`),
    categories: db.prepare(`SELECT name, color FROM categories WHERE timeline_id = ?`),
    insertCategory: db.prepare(`INSERT OR IGNORE INTO categories (timeline_id, name, color) VALUES (?, ?, ?)`),
    logActivity: db.prepare(`INSERT INTO activity (timeline_id, at, user, action, entry_id, title, t) VALUES (?, ?, ?, ?, ?, ?, ?)`),
    activity: db.prepare(`SELECT * FROM activity WHERE timeline_id = ? ORDER BY id DESC LIMIT ?`),
  };

  return {
    raw: db,
    listTimelines: () => q.listTimelines.all(),
    timelineBySlug: (slug) => q.timelineBySlug.get(slug),
    createTimeline({ title, description = '', by = '' }) {
      const base = slugify(title) || 'timeline';
      let slug = base;
      for (let n = 2; q.timelineBySlug.get(slug); n++) slug = `${base}-${n}`;
      q.insertTimeline.run(slug, title, description, by, Date.now());
      return q.timelineBySlug.get(slug);
    },
    updateTimeline: (id, title, description) => q.updateTimeline.run(title, description, id),
    entriesFor: (tlId) => q.entriesFor.all(tlId),
    entry: (tlId, id) => q.entry.get(id, tlId),
    insertEntry: (tlId, e, by) => Number(q.insertEntry.run(params(tlId, e, by)).lastInsertRowid),
    updateEntry: (tlId, id, rev, e, by) => q.updateEntry.run({ ...params(tlId, e, by), $id: id, $rev: rev }).changes > 0,
    deleteEntry: (tlId, id) => q.deleteEntry.run(id, tlId).changes > 0,
    insertMany(tlId, list, by) {
      transaction(db, () => {
        for (const e of list) q.insertEntry.run(params(tlId, e, by));
      });
    },
    categories: (tlId) => q.categories.all(tlId),
    insertCategory: (tlId, name, color) => q.insertCategory.run(tlId, name, color),
    logActivity: (tlId, user, action, entryId = null, title = '', t = null) =>
      q.logActivity.run(tlId, Date.now(), user, action, entryId, title, t),
    activity: (tlId, limit = 60) => q.activity.all(tlId, limit),
  };
}

function transaction(db, fn) {
  db.exec('BEGIN');
  try {
    fn();
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function params(tlId, e, by) {
  return {
    $tl: tlId, $t: e.t, $p: e.p, $e: e.e ?? null, $ep: e.ep ?? null,
    $title: e.title, $description: e.description || '', $category: e.category || '',
    $score: e.score, $url: e.url || '', $image: e.image || '', $by: by || '', $now: Date.now(),
  };
}

export function slugify(s) {
  return String(s).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}
