import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { TLIndex, OTHER } from './tlindex.js';
import { normalizeEntry, parseImport } from './entries.js';
import { toInput } from '../public/time.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 5173;
const HOST = process.env.HOST || '127.0.0.1';
const db = openDb(process.env.DB || path.join(ROOT, 'data', 'varve.db'));

const TILE_BASE_EXP = 22;
const DEFAULT_PERSON_COLOR = '#5b6470';
const HEARTBEAT_MS = 25000;

// ---------------------------------------------------------------- timelines in memory

const rooms = new Map(); // slug -> { tl, idx, colors: Map(category -> palette index) }

function room(slug) {
  const open = rooms.get(slug);
  if (open) return open;

  const tl = db.timelineBySlug(slug);
  if (!tl) return null;

  const started = performance.now();
  const r = {
    tl,
    idx: new TLIndex(db.entriesFor(tl.id)),
    colors: new Map(db.categories(tl.id).map((c) => [c.name, c.color])),
  };
  assignColors(r);
  rooms.set(slug, r);
  console.log(`loaded "${slug}": ${r.idx.size} entries in ${(performance.now() - started).toFixed(0)} ms`);
  return r;
}

function assignColors(r) {
  for (const { name } of r.idx.categoryList()) ensureColor(r, name);
}

function ensureColor(r, name) {
  if (r.colors.has(name)) return;
  const next = Math.max(-1, ...r.colors.values()) + 1;
  r.colors.set(name, next);
  db.insertCategory(r.tl.id, name, next);
}

function meta(r) {
  return {
    timeline: publicTimeline(r.tl),
    count: r.idx.size,
    spanCount: r.idx.spans.size,
    extent: r.idx.extent(),
    version: r.idx.version,
    categories: r.idx.categoryList().map((c) => ({ ...c, color: r.colors.get(c.name) ?? 0 })),
    other: OTHER,
  };
}

const publicTimeline = (tl) => ({ slug: tl.slug, title: tl.title, description: tl.description, created_by: tl.created_by, created_at: tl.created_at });

function fullEntry(row) {
  return {
    id: row.id, title: row.title, description: row.description, cat: row.category, s: row.score,
    url: row.url, image: row.image, rev: row.rev,
    t: row.t, p: row.precision, e: row.t_end, ep: row.precision_end,
    date: toInput(row.t, row.precision),
    end: row.t_end == null ? '' : toInput(row.t_end, row.precision_end),
    created_by: row.created_by, updated_by: row.updated_by, created_at: row.created_at, updated_at: row.updated_at,
  };
}

// ---------------------------------------------------------------- live channel (SSE)

const channels = new Map(); // slug -> Map(clientId -> client)

function clientsOf(slug) {
  let clients = channels.get(slug);
  if (!clients) channels.set(slug, (clients = new Map()));
  return clients;
}

function send(client, msg) {
  client.res.write(`data: ${JSON.stringify(msg)}\n\n`);
}

function broadcast(slug, msg, except = null) {
  for (const c of clientsOf(slug).values()) {
    if (c !== except) send(c, msg);
  }
}

function presence(slug) {
  const byUid = new Map();
  for (const c of clientsOf(slug).values()) byUid.set(c.uid, { uid: c.uid, name: c.name, color: c.color, vp: c.vp });
  return [...byUid.values()];
}

function openEvents(req, res, slug, url) {
  const param = (name) => url.searchParams.get(name) || '';
  const color = param('color');
  const client = {
    id: crypto.randomUUID(),
    res,
    uid: param('uid').slice(0, 64) || crypto.randomUUID(),
    name: (param('name') || 'Someone').slice(0, 40),
    color: /^#[0-9a-f]{6}$/i.test(color) ? color : DEFAULT_PERSON_COLOR,
    vp: null,
  };

  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 2000\n\n');

  const clients = clientsOf(slug);
  clients.set(client.id, client);
  send(client, { type: 'hello', users: presence(slug) });
  broadcast(slug, { type: 'presence', users: presence(slug) }, client);

  const heartbeat = setInterval(() => res.write(': hb\n\n'), HEARTBEAT_MS);
  req.on('close', () => {
    clearInterval(heartbeat);
    clients.delete(client.id);
    broadcast(slug, { type: 'presence', users: presence(slug) });
  });
}

// ---------------------------------------------------------------- http plumbing

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, `Request body is over ${Math.round(limit / 1e6)} MB.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJson(req) {
  const text = await readBody(req, 1e6);
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Body is not valid JSON.');
  }
}

function who(req) {
  const name = decodeURIComponent(req.headers['x-user-name'] || '').slice(0, 40) || 'Someone';
  const uid = String(req.headers['x-user-id'] || '').slice(0, 64);
  return { name, uid };
}

function need(slug) {
  const r = room(slug);
  if (!r) throw new HttpError(404, `No timeline called "${slug}".`);
  return r;
}

function validate(body) {
  try {
    return normalizeEntry(body);
  } catch (err) {
    throw new HttpError(400, err.message);
  }
}

function parseImportOr400(text) {
  try {
    return parseImport(text);
  } catch (err) {
    throw new HttpError(400, err.message);
  }
}

// ---------------------------------------------------------------- routes

const routes = [];
const route = (method, pattern, fn) => routes.push({ method, pattern, fn });

route('GET', /^\/api\/timelines$/, (req, res) => {
  const list = db.listTimelines().map((tl) => ({ ...publicTimeline(tl), count: tl.count, live: presence(tl.slug).length }));
  json(res, 200, list);
});

route('POST', /^\/api\/timelines$/, async (req, res) => {
  const body = await readJson(req);
  const title = String(body.title || '').trim().slice(0, 120);
  if (!title) throw new HttpError(400, 'Give the timeline a title.');
  const tl = db.createTimeline({ title, description: String(body.description || '').slice(0, 1000), by: who(req).name });
  json(res, 201, publicTimeline(tl));
});

route('GET', /^\/api\/t\/([\w-]+)$/, (req, res, [slug]) => json(res, 200, meta(need(slug))));

route('PATCH', /^\/api\/t\/([\w-]+)$/, async (req, res, [slug]) => {
  const r = need(slug);
  const body = await readJson(req);
  const title = String(body.title ?? r.tl.title).trim().slice(0, 120) || r.tl.title;
  const description = String(body.description ?? r.tl.description).slice(0, 1000);
  db.updateTimeline(r.tl.id, title, description);
  r.tl = db.timelineBySlug(slug);
  broadcast(slug, { type: 'timeline', timeline: publicTimeline(r.tl), by: who(req) });
  json(res, 200, publicTimeline(r.tl));
});

route('GET', /^\/api\/t\/([\w-]+)\/tile$/, (req, res, [slug], url) => {
  const r = need(slug);
  const z = Number(url.searchParams.get('z'));
  const i = Number(url.searchParams.get('i'));
  if (!Number.isInteger(z) || !Number.isInteger(i)) throw new HttpError(400, 'Bad tile address.');
  if (z < -8 || z > 40) throw new HttpError(400, 'Bad tile address.');
  const w = 2 ** (TILE_BASE_EXP - z);
  json(res, 200, { z, i, v: r.idx.version, ...r.idx.tile(i * w, (i + 1) * w) });
});

route('GET', /^\/api\/t\/([\w-]+)\/overview$/, (req, res, [slug], url) => {
  const r = need(slug);
  const bins = Math.max(10, Math.min(2000, Number(url.searchParams.get('bins')) || 400));
  json(res, 200, r.idx.overview(bins));
});

route('GET', /^\/api\/t\/([\w-]+)\/search$/, (req, res, [slug], url) => {
  json(res, 200, need(slug).idx.search(url.searchParams.get('q') || '', 20));
});

route('GET', /^\/api\/t\/([\w-]+)\/activity$/, (req, res, [slug]) => {
  json(res, 200, db.activity(need(slug).tl.id, 80));
});

route('GET', /^\/api\/t\/([\w-]+)\/events$/, (req, res, [slug], url) => {
  need(slug);
  openEvents(req, res, slug, url);
});

route('POST', /^\/api\/t\/([\w-]+)\/viewport$/, async (req, res, [slug]) => {
  need(slug);
  const body = await readJson(req);
  const t0 = Number(body.t0), t1 = Number(body.t1);
  if (!Number.isFinite(t0) || !Number.isFinite(t1)) throw new HttpError(400, 'Bad viewport.');

  const { uid } = who(req);
  const mine = [...clientsOf(slug).values()].filter((c) => c.uid === uid);
  for (const c of mine) c.vp = [t0, t1];
  if (mine.length) broadcast(slug, { type: 'viewport', uid, vp: [t0, t1] }, mine.at(-1));
  res.writeHead(204).end();
});

route('GET', /^\/api\/t\/([\w-]+)\/entries\/(\d+)$/, (req, res, [slug, id]) => {
  const r = need(slug);
  const row = db.entry(r.tl.id, Number(id));
  if (!row) throw new HttpError(404, 'This entry was deleted.');
  json(res, 200, fullEntry(row));
});

route('POST', /^\/api\/t\/([\w-]+)\/entries$/, async (req, res, [slug]) => {
  const r = need(slug);
  const user = who(req);
  const e = validate(await readJson(req));
  const id = db.insertEntry(r.tl.id, e, user.name);
  const row = db.entry(r.tl.id, id);
  const it = r.idx.add(row);
  ensureColor(r, it.cat);
  db.logActivity(r.tl.id, user.name, 'added', id, e.title, e.t);
  broadcast(slug, { type: 'entry', op: 'create', entry: it, by: user });
  json(res, 201, fullEntry(row));
});

route('PUT', /^\/api\/t\/([\w-]+)\/entries\/(\d+)$/, async (req, res, [slug, idStr]) => {
  const r = need(slug);
  const user = who(req);
  const id = Number(idStr);
  const body = await readJson(req);
  const e = validate(body);

  const existing = db.entry(r.tl.id, id);
  if (!existing) throw new HttpError(404, 'This entry was deleted by someone else.');
  if (!db.updateEntry(r.tl.id, id, Number(body.rev), e, user.name)) {
    const error = `${existing.updated_by || 'Someone'} changed this entry while you were editing.`;
    return json(res, 409, { error, entry: fullEntry(existing) });
  }

  const row = db.entry(r.tl.id, id);
  const { old, it } = r.idx.replace(row);
  ensureColor(r, it.cat);
  db.logActivity(r.tl.id, user.name, 'edited', id, e.title, e.t);
  broadcast(slug, { type: 'entry', op: 'update', entry: it, prevT: old?.t, by: user });
  json(res, 200, fullEntry(row));
});

route('DELETE', /^\/api\/t\/([\w-]+)\/entries\/(\d+)$/, (req, res, [slug, idStr]) => {
  const r = need(slug);
  const user = who(req);
  const id = Number(idStr);
  const row = db.entry(r.tl.id, id);
  if (!row) throw new HttpError(404, 'This entry was already deleted.');

  db.deleteEntry(r.tl.id, id);
  const it = r.idx.remove(id);
  db.logActivity(r.tl.id, user.name, 'deleted', id, row.title, row.t);
  broadcast(slug, { type: 'entry', op: 'delete', entry: it, by: user });
  res.writeHead(204).end();
});

route('POST', /^\/api\/t\/([\w-]+)\/import$/, async (req, res, [slug]) => {
  const r = need(slug);
  const user = who(req);
  const parsed = parseImportOr400(await readBody(req, 80e6));
  const n = parsed.entries.length;
  if (!n) throw new HttpError(400, parsed.errors[0] || 'Nothing to import.');

  const started = performance.now();
  db.insertMany(r.tl.id, parsed.entries, user.name);
  r.idx = new TLIndex(db.entriesFor(r.tl.id)); // reload to pick up the new ids
  assignColors(r);
  db.logActivity(r.tl.id, user.name, `imported ${n.toLocaleString('en')} entries`);
  console.log(`import into "${slug}": ${n} rows in ${(performance.now() - started).toFixed(0)} ms`);
  broadcast(slug, { type: 'bulk', count: n, by: user });
  json(res, 200, { imported: n, skipped: parsed.skipped, errors: parsed.errors });
});

// ---------------------------------------------------------------- static files

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
};

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return json(res, 403, { error: 'Forbidden' });

  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return json(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });
}

// ---------------------------------------------------------------- server

async function dispatchApi(req, res, url) {
  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = r.pattern.exec(url.pathname);
    if (m) return r.fn(req, res, m.slice(1), url);
  }
  throw new HttpError(404, 'Unknown API route.');
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://local');
  if (url.pathname.startsWith('/api/')) return dispatchApi(req, res, url);
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
  serveStatic(req, res, url.pathname);
}

function fail(res, err) {
  if (!(err instanceof HttpError)) console.error(err);
  if (res.headersSent) return res.end();
  json(res, err.status || 500, { error: err.status ? err.message : 'Server error. See the server log.' });
}

const server = http.createServer((req, res) => handle(req, res).catch((err) => fail(res, err)));

server.listen(PORT, HOST, () => console.log(`Varve running at http://${HOST}:${PORT}`));
