// Entries sorted by start time, with ranged entries ("spans") also kept aside so a tile
// can find spans that started before it.

export const TILE_BINS = 128;
export const COMPLETE_LIMIT = 300;
export const TOP_K = 64;
const MAX_TILE_CATS = 12;
const MAX_CARRIED_SPANS = 16;
export const OTHER = '\u0000other';

export function summary(row) {
  return {
    id: row.id,
    t: row.t,
    p: row.precision,
    e: row.t_end ?? null,
    ep: row.precision_end ?? null,
    title: row.title,
    cat: row.category || '',
    s: row.score,
    img: row.image || null,
  };
}

const byTime = (a, b) => a.t - b.t || a.id - b.id;
const byScoreDesc = (a, b) => b.s - a.s;

export class TLIndex {
  constructor(rows = []) {
    this.items = rows.map(summary).sort(byTime);
    this.byId = new Map();
    this.spans = new Map();
    this.cats = new Map();
    this.lowerTitles = new Map();
    for (const it of this.items) this.#track(it);
    this.version = 1;
    this.cache = new Map();
  }

  get size() { return this.items.length; }

  #track(it) {
    this.byId.set(it.id, it);
    this.lowerTitles.set(it.id, it.title.toLowerCase());
    if (it.e != null) this.spans.set(it.id, it);
    this.cats.set(it.cat, (this.cats.get(it.cat) || 0) + 1);
  }

  #untrack(it) {
    this.byId.delete(it.id);
    this.lowerTitles.delete(it.id);
    this.spans.delete(it.id);
    const left = (this.cats.get(it.cat) || 1) - 1;
    if (left > 0) this.cats.set(it.cat, left);
    else this.cats.delete(it.cat);
  }

  #changed() {
    this.version++;
    this.cache.clear();
  }

  // First index whose item satisfies !before(item).
  #search(before) {
    let lo = 0, hi = this.items.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (before(this.items[mid])) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  lowerBound(t) { return this.#search((it) => it.t < t); }
  #position(target) { return this.#search((it) => byTime(it, target) < 0); }

  add(row) {
    const it = summary(row);
    this.items.splice(this.#position(it), 0, it);
    this.#track(it);
    this.#changed();
    return it;
  }

  remove(id) {
    const it = this.byId.get(id);
    if (!it) return null;
    const i = this.#position(it);
    if (this.items[i]?.id === id) this.items.splice(i, 1);
    this.#untrack(it);
    this.#changed();
    return it;
  }

  replace(row) {
    const old = this.remove(row.id);
    const it = this.add(row);
    return { old, it };
  }

  extent() {
    if (!this.items.length) return null;
    let last = this.items[this.items.length - 1].t;
    for (const s of this.spans.values()) last = Math.max(last, s.e);
    return [this.items[0].t, last];
  }

  tile(t0, t1) {
    const key = `${t0}:${t1}`;
    const cached = this.cache.get(key);
    if (cached) return cached;

    const a = this.lowerBound(t0), b = this.lowerBound(t1);
    const count = b - a;
    const complete = count <= COMPLETE_LIMIT;
    const carried = [...this.spans.values()].filter((s) => s.t < t0 && s.e >= t0);
    const items = complete
      ? this.items.slice(a, b).concat(carried)
      : topK(this.items, a, b, TOP_K).concat(carried.sort(byScoreDesc).slice(0, MAX_CARRIED_SPANS));
    const bins = capCategories(this.#histogram(a, b, t0, t1));

    const out = { t0, t1, count, complete, bins, items };
    if (this.cache.size > 4000) this.cache.clear();
    this.cache.set(key, out);
    return out;
  }

  #histogram(a, b, t0, t1) {
    const w = (t1 - t0) / TILE_BINS;
    const byCat = new Map();
    for (let i = a; i < b; i++) {
      const it = this.items[i];
      let counts = byCat.get(it.cat);
      if (!counts) byCat.set(it.cat, (counts = new Array(TILE_BINS).fill(0)));
      counts[Math.min(TILE_BINS - 1, Math.floor((it.t - t0) / w))]++;
    }
    return byCat;
  }

  overview(nb = 400) {
    const ext = this.extent();
    if (!ext) return { t0: null, t1: null, count: 0, bins: [] };
    const pad = Math.max((ext[1] - ext[0]) * 0.04, 30);
    const t0 = ext[0] - pad, t1 = ext[1] + pad;
    const w = (t1 - t0) / nb;
    const bins = new Array(nb).fill(0);
    for (const it of this.items) bins[Math.min(nb - 1, Math.floor((it.t - t0) / w))]++;
    return { t0, t1, count: this.items.length, bins };
  }

  search(q, limit = 20) {
    q = q.trim().toLowerCase();
    if (!q) return [];
    const prefix = [], inner = [];
    for (const [id, title] of this.lowerTitles) {
      const pos = title.indexOf(q);
      if (pos < 0) continue;
      (pos === 0 ? prefix : inner).push(this.byId.get(id));
    }
    return prefix.sort(byScoreDesc).concat(inner.sort(byScoreDesc)).slice(0, limit);
  }

  categoryList() {
    return [...this.cats.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }
}

// Keeps the largest categories and folds the rest into OTHER.
function capCategories(byCat) {
  const sum = (counts) => counts.reduce((s, v) => s + v, 0);
  const sorted = [...byCat.entries()].sort((x, y) => sum(y[1]) - sum(x[1]));
  if (sorted.length <= MAX_TILE_CATS) return sorted;

  const kept = sorted.slice(0, MAX_TILE_CATS - 1);
  const rest = new Array(TILE_BINS).fill(0);
  for (const [, counts] of sorted.slice(MAX_TILE_CATS - 1)) {
    for (let k = 0; k < TILE_BINS; k++) rest[k] += counts[k];
  }
  return [...kept, [OTHER, rest]];
}

// Top k by score inside items[a, b), using a min-heap.
function topK(items, a, b, k) {
  const heap = [];
  const less = (x, y) => x.s < y.s || (x.s === y.s && x.id > y.id);
  const swap = (i, j) => { [heap[i], heap[j]] = [heap[j], heap[i]]; };

  const up = (i) => {
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!less(heap[i], heap[parent])) return;
      swap(i, parent);
      i = parent;
    }
  };
  const down = (i) => {
    for (;;) {
      const l = 2 * i + 1, r = l + 1;
      let m = i;
      if (l < heap.length && less(heap[l], heap[m])) m = l;
      if (r < heap.length && less(heap[r], heap[m])) m = r;
      if (m === i) return;
      swap(i, m);
      i = m;
    }
  };

  for (let i = a; i < b; i++) {
    const it = items[i];
    if (heap.length < k) {
      heap.push(it);
      up(heap.length - 1);
      continue;
    }
    if (!less(heap[0], it)) continue;
    heap[0] = it;
    down(0);
  }
  return heap;
}
