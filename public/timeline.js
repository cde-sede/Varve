// Canvas timeline. Data comes in tiles: level z covers 2^(22 - z) days in 128 bins, with
// either every entry ("complete") or only the most important ones. While tiles load, the
// view draws from whatever coarser or finer level is already cached.

import { formatDate, formatRange, parts, makeDays, daysInMonth, yearLabel, MONTHS, DAY_MS } from './time.js';

export const PALETTE = ['#B7802A', '#3A5FC4', '#2E8A66', '#C0473B', '#7B57B5', '#24879A', '#8C5B3B', '#BF5389', '#77862B', '#556270', '#3F8FCB', '#9A4C6A'];
export const OTHER_COLOR = '#A3AAA4';
export const colorFor = (index) => PALETTE[((index % PALETTE.length) + PALETTE.length) % PALETTE.length];

const C = {
  ground: '#E4E8E3',
  stripe: 'rgba(31, 42, 51, 0.028)',
  ink: '#1F2A33',
  muted: '#5F6C74',
  faint: '#8A958F',
  accent: '#2F55C8',
  now: '#C0473B',
};
const SANS = '"IBM Plex Sans Condensed", "Arial Narrow", system-ui, sans-serif';
const SERIF = '"Newsreader", Georgia, serif';
const SUB_FONT = `400 12px ${SANS}`;
const TIP_FONT = `500 15px ${SERIF}`;

const BASE_EXP = 22;
const NB = 128;
const MIN_SPAN = 1 / 48;
const MAX_SPAN = 2 ** 23;
const T_LIMIT = 2 ** 22;
const TOP_PAD = 46;
const AXIS_H = 30;
const PERIOD_LANES = 4;
const PERIOD_LANE_H = 20;
const MAX_CONCURRENT = 6;
const MAX_TILES = 900;
const RETRY_MS = 3000;
const MAX_LABEL_ATTEMPTS = 600;
const LEADER_HEAD = 16;
const SHARED_LEADER_PX = 4;
const PLATE = 44;

const STEPS = [
  ['minute', 5], ['minute', 15], ['minute', 30], ['hour', 1], ['hour', 3], ['hour', 6], ['hour', 12],
  ['day', 1], ['day', 5], ['day', 10], ['month', 1], ['month', 3], ['month', 6],
  ['year', 1], ['year', 5], ['year', 10], ['year', 50], ['year', 100], ['year', 500], ['year', 1000],
];
const UNIT_DAYS = { year: 365.2425, month: 30.44, day: 1, hour: 1 / 24, minute: 1 / 1440 };
const COMFORTABLE_SPAN = { year: 365 * 14, month: 365 * 3, day: 120, minute: 2 };

const LANE = { compact: 24, rich: 54 };

export class TimelineView {
  constructor({ canvas, mini, slug, api, onSelect, onCreateAt, onViewChange }) {
    this.canvas = canvas;
    this.mini = mini;
    this.ctx = canvas.getContext('2d');
    this.mctx = mini.getContext('2d');
    this.slug = slug;
    this.api = api;
    this.onSelect = onSelect || (() => {});
    this.onCreateAt = onCreateAt || (() => {});
    this.onViewChange = onViewChange || (() => {});

    this.view = { c: makeDays(2000), s: 365 * 30 };
    this.target = { c: this.view.c, s: this.view.s, anchor: null };
    this.tiles = new Map();
    this.queue = [];
    this.inflight = 0;
    this.gen = 0;
    this.meta = null;
    this.catIndex = new Map();
    this.catColor = new Map();
    this.hidden = new Set();
    this.selected = null;
    this.hoverHit = null;
    this.anim = new Map();
    this.hits = [];
    this.flash = new Map();
    this.others = [];
    this.overview = null;
    this.scale = 'linear';
    this.layout = 'stacked';
    this.densMax = 0;
    this.densAlpha = 1;
    this.strata = null;
    this.floor = -Infinity;
    this.rich = false;
    this.interacted = false;
    this.mouse = null;
    this.vel = 0;
    this.lastT = 0;
    this.pointers = new Map();
    this.drag = null;
    this.pinch = null;
    this.miniDrag = null;
    this.textCache = new Map();
    this.sprites = new Map();
    this.frameNo = 0;
    this.images = new Map();
    this.raf = 0;
    this.lastNotified = '';
    this.W = 1; this.H = 1; this.mw = 1; this.mh = 1;
    this.insetRight = 0; // width hidden behind the side panel

    this.#bind();
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(canvas.parentElement);
    this.ro.observe(mini);
    this.resize();
    document.fonts?.ready.then(() => {
      this.textCache.clear();
      this.sprites.clear();
      this.requestRender();
    });
  }

  destroy() {
    this.ro.disconnect();
    cancelAnimationFrame(this.raf);
    clearTimeout(this.fallback);
    this.destroyed = true;
    for (const [type, fn, el] of this.listeners) el.removeEventListener(type, fn);
  }

  // ------------------------------------------------------------------ public API

  setMeta(meta) {
    this.meta = meta;
    this.catIndex = new Map(meta.categories.map((c, i) => [c.name, i]));
    this.catColor = new Map(meta.categories.map((c) => [c.name, colorFor(c.color)]));
    if (this.strata) this.strata.sig = '';
    this.requestRender();
  }

  setOverview(ov) { this.overview = ov; this.requestRender(); }
  setHidden(set) { this.hidden = new Set(set); this.requestRender(); }
  setOthers(list) { this.others = list; this.requestRender(); }
  setScale(mode) { this.scale = mode; this.requestRender(); }

  // 'stacked': names above an axis at the foot. 'centered': axis across the middle, names on both sides.
  setLayout(mode) {
    this.layout = mode;
    if (this.strata) this.strata.sig = '';
    this.requestRender();
  }

  invalidate() {
    this.gen++;
    for (const t of this.tiles.values()) t.stale = true;
    this.requestRender();
  }

  select(item) {
    this.selected = item;
    this.requestRender();
  }

  flashItem(id) {
    this.flash.set(id, performance.now());
    this.requestRender();
  }

  range(v = this.view) {
    return { t0: v.c - v.s / 2, t1: v.c + v.s / 2 };
  }

  flyTo(c, s = this.target.s, immediate = false) {
    s = clamp(s, MIN_SPAN, MAX_SPAN);
    c = clamp(c, -T_LIMIT, T_LIMIT);
    this.target = { c, s, anchor: null };
    this.vel = 0;
    if (immediate) this.view = { c, s };
    this.requestRender();
  }

  fit(immediate = false) {
    const ext = this.meta?.extent;
    if (!ext) return this.flyTo(Date.now() / DAY_MS, 365 * 10, immediate);
    const [a, b] = ext;
    this.flyTo((a + b) / 2, Math.max(b - a, 30) * 1.12, immediate);
  }

  focus(item) {
    this.select(item);
    const comfortable = COMFORTABLE_SPAN[item.p] || 365;
    if (this.#readable(item, comfortable)) return this.requestRender();

    let s = Math.min(this.target.s, comfortable);
    if (item.e != null) s = Math.max(s, (item.e - item.t) * 1.6);
    const middle = item.e != null ? (item.t + item.e) / 2 : item.t;
    const panelShift = (this.insetRight / 2 / this.W) * s;
    this.flyTo(middle + panelShift, s);
  }

  #readable(item, comfortable) {
    const { t0, t1 } = this.range(this.target);
    const margin = (t1 - t0) * 0.1;
    if (item.t <= t0 + margin) return false;
    if ((item.e ?? item.t) >= t1 - margin) return false;
    if (this.target.s > comfortable * 1.5) return false;
    return this.#x(item.t) < this.W - this.insetRight - 40;
  }

  zoomBy(factor, fx = 0.5) {
    const t = this.#tAt(fx * this.W);
    this.target.s = clamp(this.target.s * factor, MIN_SPAN, MAX_SPAN);
    this.target.anchor = { t, fx };
    this.requestRender();
  }

  panBy(fraction) {
    this.target.c += fraction * this.target.s;
    this.target.anchor = null;
    this.requestRender();
  }

  requestRender() {
    if (this.raf || this.destroyed) return;
    // rAF does not fire in hidden windows; the timer keeps tiles loading there.
    const run = (now) => {
      if (!this.raf) return;
      cancelAnimationFrame(this.raf);
      clearTimeout(this.fallback);
      this.#frame(now);
    };
    this.raf = requestAnimationFrame(run);
    this.fallback = setTimeout(() => run(performance.now()), 250);
  }

  // ------------------------------------------------------------------ sizing

  resize() {
    const dpr = window.devicePixelRatio || 1;
    const host = this.canvas.parentElement.getBoundingClientRect();
    this.W = Math.max(1, host.width);
    this.H = Math.max(1, host.height);
    this.canvas.width = Math.round(this.W * dpr);
    this.canvas.height = Math.round(this.H * dpr);
    this.canvas.style.width = `${this.W}px`;
    this.canvas.style.height = `${this.H}px`;
    const m = this.mini.getBoundingClientRect();
    this.mw = Math.max(1, m.width);
    this.mh = Math.max(1, m.height);
    this.mini.width = Math.round(this.mw * dpr);
    this.mini.height = Math.round(this.mh * dpr);
    this.dpr = dpr;
    this.requestRender();
  }

  get periodH() { return this.meta?.spanCount ? PERIOD_LANES * PERIOD_LANE_H + 12 : 0; }
  get floorY() { return this.H - this.periodH; }
  get axisY() {
    if (this.layout !== 'centered') return this.floorY - AXIS_H;
    return Math.round((TOP_PAD + this.floorY - AXIS_H) / 2);
  }
  get belowY() { return this.axisY + AXIS_H; }
  get centered() { return this.layout === 'centered'; }

  #x(t) { return ((t - this.view.c) / this.view.s + 0.5) * this.W; }
  #tAt(x) { return this.view.c + (x / this.W - 0.5) * this.view.s; }

  // ------------------------------------------------------------------ frame loop

  #frame(now) {
    this.raf = 0;
    this.frameNo++;
    const stepping = this.#step(now);
    this.#ensureTiles();
    const drawing = this.#draw(now);
    this.#drawMini();
    this.#notifyView();
    if (stepping || drawing) this.requestRender();
    else this.lastT = 0;
  }

  #notifyView() {
    const key = `${this.view.c.toFixed(4)}:${this.view.s.toFixed(5)}`;
    if (key === this.lastNotified) return;
    this.lastNotified = key;
    const { t0, t1 } = this.range();
    this.onViewChange({ t0, t1, c: this.view.c, s: this.view.s });
  }

  #step(now) {
    const dt = this.lastT ? Math.min(50, now - this.lastT) : 16;
    this.lastT = now;
    const coasting = this.#coast(dt);
    const easing = this.#ease(dt);
    this.view.s = clamp(this.view.s, MIN_SPAN, MAX_SPAN);
    this.view.c = clamp(this.view.c, -T_LIMIT, T_LIMIT);
    return coasting || easing;
  }

  #coast(dt) {
    if (this.drag || Math.abs(this.vel) <= 0.01) {
      this.vel = 0;
      return false;
    }
    const v = this.view, tg = this.target;
    const dd = (this.vel * dt * v.s) / this.W;
    v.c -= dd;
    tg.c -= dd;
    if (tg.anchor) tg.anchor.t -= dd;
    this.vel *= Math.exp(-dt / 260);
    return true;
  }

  #ease(dt) {
    const v = this.view, tg = this.target;
    const ls = Math.log(v.s), lt = Math.log(tg.s);
    const goal = tg.anchor ? tg.anchor.t - (tg.anchor.fx - 0.5) * tg.s : tg.c;
    const settled = Math.abs(lt - ls) <= 2e-4 && Math.abs(goal - v.c) <= v.s * 2e-4;
    if (settled) {
      v.s = tg.s;
      v.c = goal;
      tg.c = goal;
      tg.anchor = null;
      return false;
    }
    const k = 1 - Math.exp(-dt / 105);
    v.s = Math.exp(ls + (lt - ls) * k);
    if (tg.anchor) v.c = tg.anchor.t - (tg.anchor.fx - 0.5) * v.s;
    else v.c += (tg.c - v.c) * k;
    return true;
  }

  // ------------------------------------------------------------------ tiles

  #level() { return Math.ceil(BASE_EXP + 1 - Math.log2(this.view.s)); }
  #tileWidth(z) { return 2 ** (BASE_EXP - z); }
  #loadMargin() { return (340 * this.view.s) / this.W; }

  #ensureTiles() {
    const now = performance.now();
    this.queue = [];
    for (const [z, i] of this.#wantedTiles()) {
      const tile = this.#tileRecord(z, i);
      tile.used = now;
      if (this.#needsFetch(tile, now)) this.queue.push(tile);
    }
    this.#pump();
    this.#evictTiles(now);
  }

  #wantedTiles() {
    const z = this.#level();
    const { t0, t1 } = this.range();
    const margin = this.#loadMargin();
    const want = [];
    for (const lz of [z, z - 1]) {
      const w = this.#tileWidth(lz);
      const i0 = Math.floor((t0 - margin) / w), i1 = Math.floor((t1 + margin * 0.2) / w);
      for (let i = i0; i <= i1; i++) want.push([lz, i]);
    }
    return want;
  }

  #tileRecord(z, i) {
    const key = `${z}:${i}`;
    let tile = this.tiles.get(key);
    if (!tile) this.tiles.set(key, (tile = { z, i, data: null, loading: false, stale: false, failedAt: -Infinity, used: 0 }));
    return tile;
  }

  #needsFetch(tile, now) {
    if (tile.loading) return false;
    if (tile.data && !tile.stale) return false;
    return now - tile.failedAt > RETRY_MS;
  }

  #evictTiles(now) {
    if (this.tiles.size <= MAX_TILES) return;
    const old = [...this.tiles.values()]
      .filter((t) => !t.loading && t.used < now - 2000)
      .sort((a, b) => a.used - b.used);
    for (const t of old.slice(0, 300)) this.tiles.delete(`${t.z}:${t.i}`);
  }

  #pump() {
    while (this.inflight < MAX_CONCURRENT && this.queue.length) this.#fetch(this.queue.shift());
  }

  #fetch(tile) {
    const gen = this.gen;
    tile.loading = true;
    tile.stale = false;
    this.inflight++;
    this.api.tile(this.slug, tile.z, tile.i)
      .then((data) => {
        tile.data = data;
        if (gen !== this.gen) tile.stale = true;
      })
      .catch(() => {
        tile.failedAt = performance.now();
        setTimeout(() => this.requestRender(), RETRY_MS + 100);
      })
      .finally(() => {
        tile.loading = false;
        this.inflight--;
        this.requestRender();
      });
  }

  // Segments {data, a, b} covering the view: use each data only within [a, b).
  #cover() {
    const z = this.#level();
    const w = this.#tileWidth(z);
    const { t0, t1 } = this.range();
    const i0 = Math.floor((t0 - this.#loadMargin()) / w), i1 = Math.floor(t1 / w);
    const segs = [];
    let complete = true, missing = false;
    for (let i = i0; i <= i1; i++) {
      const slot = this.#coverSlot(z, i, i * w, i * w + w);
      if (!slot) {
        missing = true;
        complete = false;
        continue;
      }
      segs.push(...slot);
      complete &&= slot.every((s) => s.data.complete);
    }
    return { segs, complete, missing };
  }

  // The tile itself, else both of its children, else the nearest loaded ancestor.
  #coverSlot(z, i, a, b) {
    const get = (lz, li) => this.tiles.get(`${lz}:${li}`)?.data;
    const own = get(z, i);
    if (own) return [{ data: own, a, b }];

    const left = get(z + 1, 2 * i), right = get(z + 1, 2 * i + 1);
    const mid = (a + b) / 2;
    if (left && right) return [{ data: left, a, b: mid }, { data: right, a: mid, b }];

    for (let dz = 1; dz <= 10; dz++) {
      const coarse = get(z - dz, Math.floor(i / 2 ** dz));
      if (coarse) return [{ data: coarse, a, b }];
    }
    return null;
  }

  // ------------------------------------------------------------------ drawing

  #draw(now) {
    const ctx = this.ctx, axisY = this.axisY;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = C.ground;
    ctx.fillRect(0, 0, this.W, this.H);
    this.hits = [];

    const { t0, t1 } = this.range();
    const { segs, complete, missing } = this.#cover();
    const ticks = this.#ticks(t0, t1, this.W, 72);
    this.#drawGrid(ticks, axisY);

    this.floor = importanceFloor(segs, t0, t1);
    const { points, spans } = this.#collect(segs);
    const dens = this.#density(segs, t0, t1);
    const inView = complete ? this.#countExact(segs, t0, t1) : Math.round(dens.visibleCount);
    this.#updateRich(points, t0, t1, complete);

    const fading = this.#easeDensity(dens, inView, complete);
    if (dens.max > 0) this.#drawDensity(dens, axisY);
    this.#drawToday(axisY);
    const labelling = this.#drawPoints(points, axisY, now);
    this.#drawAxis(ticks, axisY);
    this.#drawPeriods(spans, axisY);
    this.#drawRangeLabel(t0, t1, inView, complete, missing);
    this.#drawCursor(dens, axisY);
    this.#drawTooltip();
    return fading || labelling;
  }

  #drawGrid(ticks, axisY) {
    const ctx = this.ctx;
    const list = ticks.list;
    ctx.fillStyle = C.stripe;
    list.forEach((tk, k) => {
      if (tk.index % 2 !== 0) return;
      const x0 = this.#x(tk.t);
      const x1 = this.#x(list[k + 1]?.t ?? tk.t + ticks.approx);
      ctx.fillRect(x0, 0, x1 - x0, axisY);
      if (this.centered) ctx.fillRect(x0, this.belowY, x1 - x0, this.floorY - this.belowY);
    });
    for (const tk of list) {
      const x = Math.round(this.#x(tk.t)) + 0.5;
      ctx.fillStyle = tk.major ? 'rgba(31,42,51,0.10)' : 'rgba(31,42,51,0.05)';
      ctx.fillRect(x - 0.5, TOP_PAD - 18, 1, axisY - TOP_PAD + 18);
      if (this.centered) ctx.fillRect(x - 0.5, this.belowY, 1, this.floorY - this.belowY);
    }
  }

  #collect(segs) {
    const points = new Map(), spans = new Map();
    for (const { data, a, b } of segs) {
      for (const it of data.items) {
        if (this.hidden.has(it.cat)) continue;
        if (it.e != null) spans.set(it.id, it);
        else if (it.t >= a && it.t < b) points.set(it.id, it);
      }
    }
    const sel = this.selected;
    if (sel && !this.hidden.has(sel.cat)) (sel.e != null ? spans : points).set(sel.id, sel);
    return { points, spans };
  }

  #countExact(segs, t0, t1) {
    let n = 0;
    for (const { data, a, b } of segs) {
      const lo = Math.max(a, t0), hi = Math.min(b, t1);
      for (const it of data.items) {
        if (it.t < lo || it.t >= hi) continue;
        if (this.hidden.has(it.cat)) continue;
        n++;
      }
    }
    return n;
  }

  // Switches between compact and rich labels, with a gap so it does not flicker.
  #updateRich(points, t0, t1, complete) {
    let n = 0;
    for (const it of points.values()) if (it.t >= t0 && it.t <= t1) n++;
    if (complete && n <= 36) this.rich = true;
    else if (!complete || n > 52) this.rich = false;
  }

  #easeDensity(dens, inView, complete) {
    const target = densityTarget(inView, complete);
    this.densAlpha += (target - this.densAlpha) * 0.18;
    const fading = Math.abs(target - this.densAlpha) > 0.01;
    if (dens.max <= 0) return fading;

    this.densMax ||= dens.max;
    this.densMax += (dens.max - this.densMax) * 0.2;
    return fading || Math.abs(dens.max - this.densMax) / dens.max > 0.01;
  }

  #drawToday(axisY) {
    const xNow = this.#x(Date.now() / DAY_MS);
    if (xNow <= 0 || xNow >= this.W) return;
    const ctx = this.ctx;
    const x = Math.round(xNow) + 0.5;

    ctx.save();
    ctx.strokeStyle = C.now;
    ctx.globalAlpha = 0.55;
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(x, 8);
    ctx.lineTo(x, this.centered ? this.floorY : axisY);
    ctx.stroke();
    ctx.restore();

    ctx.save();
    ctx.translate(Math.round(xNow) - 3, 10);
    ctx.rotate(Math.PI / 2);
    ctx.fillStyle = C.now;
    ctx.font = `italic 400 12px ${SERIF}`;
    ctx.fillText('today', 0, 0);
    ctx.restore();
  }

  #density(segs, t0, t1) {
    const nc = (this.meta?.categories.length || 0) + 1; // last slot is "other"
    const pad = (this.view.s / this.W) * 4;
    const bins = [];
    let visibleCount = 0;
    for (const { data, a, b } of segs) {
      const bw = (data.t1 - data.t0) / NB;
      const lo = Math.max(0, Math.floor((Math.max(a, t0 - pad) - data.t0) / bw));
      const hi = Math.min(NB, Math.ceil((Math.min(b, t1 + pad) - data.t0) / bw));
      if (hi <= lo) continue;

      const rows = data.bins
        .filter(([cat]) => !this.hidden.has(cat))
        .map(([cat, counts]) => [this.catIndex.get(cat) ?? nc - 1, counts]);
      for (let k = lo; k < hi; k++) {
        const bt = data.t0 + k * bw;
        const mid = bt + bw / 2;
        if (mid < a || mid >= b) continue;
        const v = new Float64Array(nc);
        let total = 0;
        for (const [j, counts] of rows) {
          v[j] += counts[k];
          total += counts[k];
        }
        if (mid >= t0 && mid < t1) visibleCount += total;
        for (let j = 0; j < nc; j++) v[j] /= bw;
        bins.push({ t: bt, w: bw, v, d: total / bw });
      }
    }
    bins.sort((p, q) => p.t - q.t);
    return this.#resample(bins, nc, t0, t1, visibleCount);
  }

  // Re-bin onto even buckets at least 4 px and, at day zoom, one day wide, so
  // day-precision data does not turn into a comb and mixed tile levels blend.
  #resample(src, nc, t0, t1, visibleCount) {
    const pxPerDay = this.W / this.view.s;
    const bwd = Math.max(4 / pxPerDay, this.view.s > 3 ? 1 : 0);
    const origin = Math.floor(t0 / bwd) * bwd;
    const buckets = new Map();
    for (const b of src) {
      const k0 = Math.floor((b.t - origin) / bwd);
      const k1 = Math.floor((b.t + b.w - origin - 1e-9) / bwd);
      for (let k = k0; k <= k1; k++) {
        const bs = origin + k * bwd;
        const overlap = Math.min(bs + bwd, b.t + b.w) - Math.max(bs, b.t);
        if (overlap <= 0) continue;
        let out = buckets.get(k);
        if (!out) buckets.set(k, (out = { t: bs, w: bwd, v: new Float64Array(nc), d: 0 }));
        for (let j = 0; j < nc; j++) out.v[j] += b.v[j] * overlap; // density * days = count
      }
    }
    const bins = [...buckets.values()].sort((p, q) => p.t - q.t);
    let max = 0;
    for (const b of bins) {
      let total = 0;
      for (let j = 0; j < nc; j++) {
        total += b.v[j];
        b.v[j] /= bwd;
      }
      b.d = total / bwd;
      const mid = b.t + bwd / 2;
      if (mid >= t0 && mid < t1) max = Math.max(max, b.d);
    }
    return { bins, max, nc, visibleCount };
  }

  // Rasterised column by column rather than drawn as paths: at day zoom each band has
  // hundreds of vertices and path fills cost 20 to 40 ms a frame. The buffer is kept
  // while nothing that shapes it changes.
  #drawDensity(dens, axisY) {
    if (this.densAlpha < 0.01) return;
    const ctx = this.ctx, dpr = this.dpr;
    const hMax = (axisY - TOP_PAD) * 0.6;
    const f = this.scale === 'sqrt' ? Math.sqrt : (x) => x;
    const fm = f(this.densMax) || 1;
    const top = Math.max(0, Math.floor((axisY - hMax * 1.15 - 2) * dpr));
    const rows = Math.max(1, Math.ceil(axisY * dpr) - top);
    const cols = Math.max(1, Math.round(this.W * dpr));
    const yOf = (v) => (axisY - Math.min(hMax * 1.15, (hMax * f(v)) / fm)) * dpr - top;

    const buf = this.#strataBuffer(cols, rows);
    const sig = this.#strataSignature(dens, cols, rows, top);
    if (buf.sig !== sig) {
      buf.sig = sig;
      this.#paintStrata(buf, dens, yOf);
    }

    ctx.save();
    ctx.globalAlpha = this.densAlpha;
    ctx.imageSmoothingEnabled = false;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(buf.canvas, 0, top);
    ctx.restore();
  }

  #strataBuffer(cols, rows) {
    const r = this.strata;
    if (r && r.cols === cols && r.rows === rows) return r;
    const canvas = makeCanvas(cols, rows);
    const image = new ImageData(cols, rows);
    this.strata = { cols, rows, canvas, cctx: canvas.getContext('2d'), image, px: new Uint32Array(image.data.buffer), sig: '' };
    return this.strata;
  }

  #strataSignature(dens, cols, rows, top) {
    let sig = `${cols}:${rows}:${top}:${this.view.c}:${this.view.s}:${this.densMax}:${this.scale}:${dens.nc}:${dens.bins.length}`;
    for (const b of dens.bins) sig += `:${b.t}:${b.d}`;
    return sig;
  }

  #paintStrata(buf, dens, yOf) {
    buf.px.fill(0);
    const cats = this.meta.categories;
    const colors = [];
    for (let j = 0; j < dens.nc; j++) {
      const base = j < cats.length ? this.catColor.get(cats[j].name) : OTHER_COLOR;
      colors.push(rgbOf(mix(base, C.ground, 0.52)));
    }
    const raster = new StrataRaster(buf.px, buf.image.data, buf.rows, buf.cols, this.dpr);
    for (const run of runsOf(dens.bins)) this.#rasterRun(raster, run, dens.nc, colors, yOf);
    buf.cctx.putImageData(buf.image, 0, 0);
  }

  #rasterRun(raster, run, nc, colors, yOf) {
    const n = run.length;
    // Vertices: left edge, every bucket centre, right edge.
    const X = new Float64Array(n + 2);
    X[0] = this.#x(run[0].t);
    for (let k = 0; k < n; k++) X[k + 1] = this.#x(run[k].t + run[k].w / 2);
    X[n + 1] = this.#x(run[n - 1].t + run[n - 1].w);

    const cum = new Float64Array(n);
    const curve = () => {
      const Y = new Float64Array(n + 2);
      for (let k = 0; k < n; k++) Y[k + 1] = yOf(cum[k]);
      Y[0] = Y[1];
      Y[n + 1] = Y[n];
      return Y;
    };
    const base = curve();
    const curves = []; // upper edge of each band, bottom to top
    for (let j = 0; j < nc; j++) {
      if (!run.some((b) => b.v[j] > 0)) continue;
      for (let k = 0; k < n; k++) cum[k] += run[k].v[j];
      curves.push({ Y: curve(), color: colors[j] });
    }
    if (!curves.length) return;
    raster.run(X, base, curves, rgbOf(C.ground), rgbOf(C.ink));
  }

  #labelFont(it) {
    const k = Math.pow(clamp((it.s - 35) / 65, 0, 1), 1.4);
    if (this.rich) return `${it.s >= 80 ? 500 : 400} ${Math.round(15 + k * 6)}px ${SERIF}`;
    return `${it.s >= 85 ? 500 : 400} ${(12.5 + k * 5.5).toFixed(1)}px ${SERIF}`;
  }

  #titleMax() { return this.rich ? 280 : 220; }

  #labelWidth(it) {
    const tw = Math.min(this.#titleMax(), this.#measure(it.title, this.#labelFont(it)));
    if (!this.rich) return 5 + tw + 6;
    const sw = this.#measure(this.#subline(it), SUB_FONT);
    return 7 + (it.img ? 52 : 0) + Math.max(tw, sw) + 8;
  }

  #subline(it) {
    const d = formatDate(it.t, it.p);
    return it.cat ? `${d}, ${it.cat}` : d;
  }

  #drawPoints(points, axisY, now) {
    const laneH = this.rich ? LANE.rich : LANE.compact;
    const belowY = this.belowY;
    const lanes = {
      up: Math.max(0, Math.floor((axisY - 12 - TOP_PAD) / laneH)),
      down: this.centered ? Math.max(0, Math.floor((this.floorY - belowY - 12) / laneH)) : 0,
    };
    const laneTop = (half, L) => (half === 'down' ? belowY + 12 + L * laneH : axisY - 12 - (L + 1) * laneH);

    const { placed, unplaced } = this.#placeLabels(this.#labelCandidates(points), lanes);
    this.#drawTicksFor(unplaced, axisY);
    const moving = this.#animateLabels(placed, laneTop);
    this.#drawLabels(axisY, belowY);
    const flashing = this.#drawFlashes(points, axisY, now);
    return moving || flashing;
  }

  // Selected first, then entries above the floor, then by score and date.
  #labelCandidates(points) {
    const selId = this.selected?.id;
    const floor = this.floor;
    const cands = [];
    for (const it of points.values()) {
      const x = this.#x(it.t);
      if (x < -300 || x > this.W + 10) continue;
      cands.push({ it, x, w: this.#labelWidth(it) });
    }
    return cands.sort((a, b) =>
      (b.it.id === selId) - (a.it.id === selId) ||
      (b.it.s >= floor) - (a.it.s >= floor) ||
      b.it.s - a.it.s ||
      a.it.t - b.it.t);
  }

  #labelBudget(maxLanes) {
    if (this.rich) return Infinity;
    const pxPerLabel = this.floor > -Infinity ? 20 : 15;
    return Math.max(12, Math.round((this.W / pxPerLabel) * Math.min(1, maxLanes / 12)));
  }

  #placeLabels(cands, lanes) {
    const layouts = { up: new LabelLayout(lanes.up), down: new LabelLayout(lanes.down) };
    const budget = this.#labelBudget(lanes.up + lanes.down);
    const selId = this.selected?.id;
    const placed = new Map();
    const unplaced = [];
    cands.forEach((cd, k) => {
      const belowFloor = cd.it.s < this.floor && cd.it.id !== selId;
      if (k >= MAX_LABEL_ATTEMPTS || placed.size >= budget || belowFloor) return unplaced.push(cd);

      const prev = this.anim.get(cd.it.id);
      const prevSpot = prev?.lane != null && prev.rich === this.rich && prev.lane < lanes[prev.half] ? prev : null;
      const spot = spotFor(layouts, cd, prevSpot);
      if (!spot) return unplaced.push(cd);

      layouts[spot.half].add(cd.x, cd.w, spot);
      placed.set(cd.it.id, { ...cd, ...spot });
    });
    return { placed, unplaced };
  }

  #drawTicksFor(entries, axisY) {
    const ctx = this.ctx;
    for (const { it, x } of entries) {
      if (x < 0 || x > this.W) continue;
      ctx.fillStyle = withAlpha(this.#color(it.cat), 0.8);
      ctx.fillRect(Math.round(x), axisY - 6, 1, 6);
    }
  }

  #animateLabels(placed, laneTop) {
    const k = 0.22;
    for (const [id, p] of placed) {
      const ty = laneTop(p.half, p.lane);
      let a = this.anim.get(id);
      if (!a) this.anim.set(id, (a = { a: 0, y: ty }));
      if (a.half && a.half !== p.half) Object.assign(a, { a: 0, y: ty }); // fade in across the axis, don't slide through it
      Object.assign(a, { it: p.it, ta: 1, ty, lane: p.lane, side: p.side, half: p.half, rich: this.rich, w: p.w });
    }
    let moving = false;
    for (const [id, a] of this.anim) {
      if (!placed.has(id)) {
        a.ta = 0;
        a.lane = null;
      }
      a.a += (a.ta - a.a) * k;
      a.y += (a.ty - a.y) * k;
      if (Math.abs(a.ta - a.a) > 0.01 || Math.abs(a.ty - a.y) > 0.3) moving = true;
      if (a.ta === 0 && a.a < 0.03) this.anim.delete(id);
    }
    return moving;
  }

  // Leaders first, far lanes to near, then the type on top.
  #drawLabels(axisY, belowY) {
    const ctx = this.ctx;
    const reach = (a) => (a.half === 'down' ? a.y - belowY : axisY - a.y);
    const visible = [...this.anim.values()].filter((a) => a.a > 0.02).sort((p, q) => reach(q) - reach(p));
    for (const a of visible) {
      const x = Math.round(this.#x(a.it.t)) + 0.5;
      const color = this.#color(a.it.cat);
      const active = this.#isActive(a.it);
      const down = a.half === 'down';
      const root = down ? belowY : axisY;
      ctx.globalAlpha = a.a;
      ctx.strokeStyle = active ? C.accent : withAlpha(color, 0.8);
      ctx.lineWidth = active ? 1.5 : 1;
      ctx.beginPath();
      ctx.moveTo(x, down ? a.y + LANE[a.rich ? 'rich' : 'compact'] - 3 : a.y + 3);
      ctx.lineTo(x, root);
      ctx.stroke();
      ctx.fillStyle = active ? C.accent : color;
      ctx.fillRect(x - 2, root - 2, 4, 4);
    }
    for (const a of visible) {
      ctx.globalAlpha = a.a;
      this.#label(a.it, this.#x(a.it.t), a.y, a.side || 1);
    }
    ctx.globalAlpha = 1;
  }

  // Rings on entries other people just changed.
  #drawFlashes(points, axisY, now) {
    const ctx = this.ctx;
    let flashing = false;
    for (const [id, start] of this.flash) {
      const age = (now - start) / 2400;
      if (age >= 1) {
        this.flash.delete(id);
        continue;
      }
      flashing = true;
      const a = this.anim.get(id);
      const it = a?.it || points.get(id);
      if (!it) continue;
      ctx.strokeStyle = withAlpha(C.accent, 1 - age);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(this.#x(it.t), a?.half === 'down' ? this.belowY : axisY, 4 + age * 22, 0, Math.PI * 2);
      ctx.stroke();
    }
    return flashing;
  }

  #isActive(it) {
    return this.selected?.id === it.id || this.hoverHit?.it.id === it.id;
  }

  // Draws text with a paper halo. Stroking the halo every frame is slow, so each name
  // is rendered once into a sprite and copied. Copies land on whole device pixels, so
  // the sprite carries the sub-pixel remainder in quarter pixels to avoid judder.
  #haloText(text, x, y, color) {
    const ctx = this.ctx, dpr = this.dpr;
    ctx.fillStyle = color; // callers underline with it
    const font = ctx.font, align = ctx.textAlign;
    const width = this.#measure(text, font);
    const left = align === 'right' ? x - width : align === 'center' ? x - width / 2 : x;
    const pad = 3;
    const fx = (left - pad) * dpr;
    let col = Math.floor(fx), phase = Math.round((fx - col) * 4);
    if (phase === 4) {
      col++;
      phase = 0;
    }
    const sp = this.#sprite(text, font, color, phase, pad);
    sp.used = this.frameNo;
    const dy = Math.round((y - sp.asc) * dpr) / dpr;
    ctx.drawImage(sp.canvas, col / dpr, dy, sp.canvas.width / dpr, sp.canvas.height / dpr);
  }

  #sprite(text, font, color, phase, pad) {
    const dpr = this.dpr;
    const key = `${font}\u0001${color}\u0001${phase}\u0001${text}`;
    const cached = this.sprites.get(key);
    if (cached && cached.dpr === dpr) return cached;

    const m = this.ctx.measureText(text);
    const asc = Math.ceil(Math.max(m.fontBoundingBoxAscent || 0, m.actualBoundingBoxAscent)) + pad;
    const desc = Math.ceil(Math.max(m.fontBoundingBoxDescent || 0, m.actualBoundingBoxDescent)) + pad;
    const w = Math.ceil(m.width) + 2 * pad + 1;
    const canvas = makeCanvas(Math.max(1, Math.ceil(w * dpr)), Math.max(1, Math.ceil((asc + desc) * dpr)));
    const sc = canvas.getContext('2d');
    sc.scale(dpr, dpr);
    sc.font = font;
    sc.lineJoin = 'round';
    sc.lineWidth = 4;
    sc.strokeStyle = C.ground;
    const tx = pad + phase / 4 / dpr;
    sc.strokeText(text, tx, asc);
    sc.fillStyle = color;
    sc.fillText(text, tx, asc);

    const sp = { canvas, asc, dpr, used: this.frameNo };
    this.sprites.set(key, sp);
    this.#evictSprites();
    return sp;
  }

  #evictSprites() {
    if (this.sprites.size <= 1200) return;
    const oldest = [...this.sprites].sort((p, q) => p[1].used - q[1].used).slice(0, 300);
    for (const [k] of oldest) this.sprites.delete(k);
  }

  // side 1: the name reads rightwards from its leader; side -1: it ends at the leader.
  #label(it, x, y, side = 1) {
    const font = this.#labelFont(it);
    const title = this.#fit(it.title, font, this.#titleMax());
    const label = {
      it, x, y, font, title,
      tw: this.#measure(title, font),
      right: side > 0,
      selected: this.selected?.id === it.id,
      ink: this.#isActive(it) ? C.accent : C.ink,
    };
    this.ctx.textAlign = label.right ? 'left' : 'right';
    if (this.rich) this.#richLabel(label);
    else this.#compactLabel(label);
    this.ctx.textAlign = 'left';
  }

  #compactLabel({ it, x, y, font, title, tw, right, selected, ink }) {
    const ctx = this.ctx;
    const base = y + 17;
    const tx = right ? x + 5 : x - 5;
    const left = right ? tx : tx - tw;
    ctx.font = font;
    this.#haloText(title, tx, base, ink);
    if (selected) ctx.fillRect(left, base + 3, tw, 1.5);
    this.hits.push({ x0: right ? x - 3 : left, y0: y, x1: right ? left + tw : x + 3, y1: y + LANE.compact - 2, it });
  }

  // Optional image plate by the leader, then title over date, reading away from it.
  #richLabel({ it, x, y, font, title, tw, right, selected, ink }) {
    const ctx = this.ctx;
    let tx = right ? x + 5 : x - 5;
    if (it.img) {
      const px = right ? x + 7 : x - 7 - PLATE;
      this.#drawPlate(it.img, px, y + 2);
      tx = right ? px + PLATE + 8 : px - 8;
    }
    ctx.font = font;
    this.#haloText(title, tx, y + 21, ink);
    if (selected) ctx.fillRect(right ? tx : tx - tw, y + 25, tw, 1.5);

    const sub = this.#subline(it);
    ctx.font = SUB_FONT;
    this.#haloText(sub, tx, y + 40, C.muted);
    const textW = Math.max(tw, this.#measure(sub, SUB_FONT));
    const far = right ? tx + textW : tx - textW;
    this.hits.push({ x0: Math.min(x - 3, far), y0: y, x1: Math.max(x + 3, far), y1: y + 46, it });
  }

  #drawPlate(url, px, py) {
    const img = this.#image(url);
    if (!img) return;
    const ctx = this.ctx;
    const r = Math.max(PLATE / img.naturalWidth, PLATE / img.naturalHeight);
    const w = img.naturalWidth * r, h = img.naturalHeight * r;
    ctx.save();
    ctx.beginPath();
    ctx.rect(px, py, PLATE, PLATE);
    ctx.clip();
    ctx.drawImage(img, px + (PLATE - w) / 2, py + (PLATE - h) / 2, w, h);
    ctx.restore();
    ctx.strokeStyle = withAlpha(C.ink, 0.35);
    ctx.lineWidth = 1;
    ctx.strokeRect(px + 0.5, py + 0.5, PLATE - 1, PLATE - 1);
  }

  #drawAxis(ticks, axisY) {
    const ctx = this.ctx;
    ctx.fillStyle = C.ground;
    ctx.fillRect(0, axisY, this.W, AXIS_H);
    ctx.fillRect(0, this.floorY, this.W, this.H - this.floorY);
    ctx.fillStyle = C.ink;
    ctx.fillRect(0, axisY, this.W, 1);
    if (this.centered) ctx.fillRect(0, this.belowY - 1, this.W, 1);
    ctx.textAlign = 'center';
    for (const tk of ticks.list) {
      const x = Math.round(this.#x(tk.t)) + 0.5;
      ctx.fillStyle = tk.major ? C.ink : C.faint;
      ctx.fillRect(x - 0.5, axisY, 1, tk.major ? 7 : 4);
      if (this.centered) ctx.fillRect(x - 0.5, this.belowY - (tk.major ? 7 : 4), 1, tk.major ? 7 : 4);
      ctx.font = tk.major ? `600 12px ${SANS}` : `400 12px ${SANS}`;
      ctx.fillStyle = tk.major ? C.ink : C.muted;
      ctx.fillText(tk.label, x, axisY + 20);
    }
    ctx.textAlign = 'left';
  }

  // Periods as lifelines: a rule with end ticks and the name in italic above it.
  #drawPeriods(spans, axisY) {
    if (!this.periodH) return;
    const ctx = this.ctx, W = this.W;
    const top = this.floorY + 2;
    const font = `italic 400 13px ${SERIF}`;
    const selId = this.selected?.id;
    const list = [...spans.values()]
      .map((it) => ({ it, x0: this.#x(it.t), x1: Math.max(this.#x(it.e), this.#x(it.t) + 2) }))
      .filter((p) => p.x1 > 0 && p.x0 < W)
      .sort((a, b) => (b.it.id === selId) - (a.it.id === selId) || b.it.s - a.it.s);
    const lanes = Array.from({ length: PERIOD_LANES }, () => []);

    for (const p of list) {
      const lx = Math.max(p.x0, 0) + 2;
      const tw = this.#measure(p.it.title, font);
      const a = p.x0 - 4, b = Math.max(p.x1, lx + tw) + 10;
      const lane = lanes.findIndex((taken) => !overlaps(taken, a, b));
      if (lane < 0) continue;
      lanes[lane].push([a, b]);

      const y = top + lane * PERIOD_LANE_H + 15;
      const active = this.#isActive(p.it);
      const bx0 = Math.max(p.x0, -4), bx1 = Math.min(p.x1, W + 4);
      ctx.fillStyle = active ? C.accent : this.#color(p.it.cat);
      ctx.fillRect(bx0, y - 1, bx1 - bx0, active ? 3 : 2);
      if (p.x0 >= -1) ctx.fillRect(Math.round(p.x0), y - 4, 1.5, 8);
      if (p.x1 <= W + 1) ctx.fillRect(Math.round(p.x1) - 1, y - 4, 1.5, 8);
      ctx.font = font;
      this.#haloText(p.it.title, lx, y - 5, active ? C.accent : C.ink);
      this.hits.push({ x0: Math.min(bx0, lx), y0: y - 18, x1: Math.max(bx1, lx + tw), y1: y + 4, it: p.it });
    }
  }

  #drawRangeLabel(t0, t1, inView, complete, missing) {
    let text = rangeSummary(t0, t1, inView, complete, missing);
    if (!this.interacted) text = text.replace(/\.?$/, '. Scroll to zoom, drag to pan, double-click to add an entry.');
    this.ctx.font = `400 13px ${SANS}`;
    this.#haloText(text, 20, 24, C.muted);
  }

  #drawCursor(dens, axisY) {
    const m = this.mouse;
    if (!m || this.drag || this.hoverHit) return;
    if (m.y > Math.max(this.belowY, this.floorY) || m.y < TOP_PAD - 20) return;

    const ctx = this.ctx;
    const x = Math.round(m.x) + 0.5;
    ctx.fillStyle = 'rgba(31,42,51,0.35)';
    ctx.fillRect(x - 0.5, TOP_PAD - 8, 1, axisY - TOP_PAD + 8);
    if (this.centered) ctx.fillRect(x - 0.5, this.belowY, 1, this.floorY - this.belowY);

    const label = this.#cursorLabel(dens, this.#tAt(m.x));
    ctx.font = `500 12px ${SANS}`;
    const w = ctx.measureText(label).width + 12;
    const bx = clamp(m.x - w / 2, 4, this.W - w - 4), by = axisY + 6;
    ctx.fillStyle = C.ink;
    ctx.fillRect(bx, by, w, 19);
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(label, bx + 6, by + 13.5);
  }

  #cursorLabel(dens, t) {
    const date = formatDate(t, cursorPrecision(this.view.s));
    if (this.densAlpha < 0.5) return date;
    const bin = dens.bins.find((b) => t >= b.t && t < b.t + b.w);
    if (!bin || bin.d * bin.w < 1) return date;
    const n = Math.round(bin.d * bin.w);
    return `${date}, ${n.toLocaleString('en')} ${n === 1 ? 'entry' : 'entries'} around here`;
  }

  #drawTooltip() {
    const h = this.hoverHit;
    if (!h || this.drag) return;
    const it = h.it;
    const shownInFull = this.rich && it.e == null && this.#fit(it.title, this.#labelFont(it), 280) === it.title;
    if (shownInFull) return;

    const ctx = this.ctx;
    const title = this.#fit(it.title, TIP_FONT, 440);
    const sub = it.e != null ? formatRange(it.t, it.p, it.e, it.ep) + (it.cat ? `, ${it.cat}` : '') : this.#subline(it);
    const w = Math.max(this.#measure(title, TIP_FONT), this.#measure(sub, SUB_FONT)) + 20;
    const x = clamp(h.x0, 6, this.W - w - 6);
    const y = h.y0 - 50 < 4 ? h.y1 + 6 : h.y0 - 48;
    ctx.fillStyle = C.ink;
    ctx.fillRect(x, y, w, 42);
    ctx.fillStyle = '#FFFFFF';
    ctx.font = TIP_FONT;
    ctx.fillText(title, x + 10, y + 18);
    ctx.fillStyle = 'rgba(255,255,255,0.72)';
    ctx.font = SUB_FONT;
    ctx.fillText(sub, x + 10, y + 34);
  }

  // ------------------------------------------------------------------ minimap

  #miniDomain() {
    const ov = this.overview;
    if (ov && ov.t0 != null) return [ov.t0, ov.t1];
    const { t0, t1 } = this.range();
    return [t0, t1];
  }

  #drawMini() {
    const ctx = this.mctx, W = this.mw, H = this.mh;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = '#D8DDD7';
    ctx.fillRect(0, 0, W, H);
    const [d0, d1] = this.#miniDomain();
    const mx = (t) => ((t - d0) / (d1 - d0)) * W;
    const base = H - 16;

    this.#drawMiniProfile(base);
    this.#drawMiniTicks(d0, d1, mx, base);
    this.#drawMiniOthers(mx, base);
    this.#drawMiniWindow(mx, base);
  }

  #drawMiniProfile(base) {
    const ov = this.overview;
    if (!ov?.bins?.length) return;
    const ctx = this.mctx;
    const max = Math.max(1, ...ov.bins);
    const f = this.scale === 'sqrt' ? Math.sqrt : (x) => x;
    const bw = this.mw / ov.bins.length;
    ctx.beginPath();
    ctx.moveTo(0, base);
    ov.bins.forEach((v, k) => ctx.lineTo((k + 0.5) * bw, base - ((base - 6) * f(v)) / f(max)));
    ctx.lineTo(this.mw, base);
    ctx.closePath();
    ctx.fillStyle = 'rgba(31,42,51,0.22)';
    ctx.fill();
  }

  #drawMiniTicks(d0, d1, mx, base) {
    const ctx = this.mctx;
    ctx.font = `400 11px ${SANS}`;
    ctx.fillStyle = C.muted;
    ctx.textAlign = 'center';
    for (const tk of this.#ticks(d0, d1, this.mw, 90, true).list) {
      const x = mx(tk.t);
      ctx.fillRect(Math.round(x), base, 1, 3);
      ctx.fillText(tk.label, x, this.mh - 3);
    }
    ctx.textAlign = 'left';
  }

  #drawMiniOthers(mx, base) {
    const ctx = this.mctx, W = this.mw;
    this.others.forEach((o, n) => {
      if (!o.vp) return;
      const a = clamp(mx(o.vp[0]), 0, W), b = clamp(mx(o.vp[1]), 0, W);
      const w = Math.max(2, b - a);
      ctx.fillStyle = withAlpha(o.color, 0.18);
      ctx.fillRect(a, 0, w, base);
      ctx.fillStyle = o.color;
      ctx.fillRect(a, 2 + (n % 3) * 3, w, 2);
    });
  }

  #drawMiniWindow(mx, base) {
    const ctx = this.mctx, W = this.mw;
    const { t0, t1 } = this.range();
    const a = clamp(mx(t0), -2, W + 2), b = clamp(mx(t1), -2, W + 2);
    ctx.fillStyle = 'rgba(31,42,51,0.13)';
    ctx.fillRect(0, 0, Math.max(0, a), this.mh);
    ctx.fillRect(b, 0, Math.max(0, W - b), this.mh);
    ctx.strokeStyle = C.ink;
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(a) + 0.5, 0.5, Math.max(3, Math.round(b - a)) - 1, base - 1);
  }

  // ------------------------------------------------------------------ ticks

  #ticks(t0, t1, W, minPx, coarse = false) {
    const [unit, n] = chooseStep(t1 - t0, W, minPx, coarse);
    const list = [];
    const from = t0 - UNIT_DAYS[unit] * n;
    const push = (t, label, major, index) => {
      if (t < from || t > t1) return;
      list.push({ t, label, major, index });
    };
    TICKERS[unit](t0, t1, n, push, unit);
    return { list, approx: UNIT_DAYS[unit] * n };
  }

  // ------------------------------------------------------------------ helpers

  #color(cat) { return this.catColor.get(cat) || OTHER_COLOR; }

  #measure(text, font) {
    const key = font + '\u0001' + text;
    const cached = this.textCache.get(key);
    if (cached !== undefined) return cached;
    this.ctx.font = font;
    const w = this.ctx.measureText(text).width;
    if (this.textCache.size > 20000) this.textCache.clear();
    this.textCache.set(key, w);
    return w;
  }

  #fit(text, font, maxW) {
    if (this.#measure(text, font) <= maxW) return text;
    const key = `fit\u0001${font}\u0001${maxW}\u0001${text}`;
    const cached = this.textCache.get(key);
    if (cached !== undefined) return cached;

    const cut = (n) => text.slice(0, n).trimEnd() + '…';
    let lo = 0, hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.#measure(cut(mid), font) <= maxW) lo = mid;
      else hi = mid - 1;
    }
    const out = cut(lo);
    this.textCache.set(key, out);
    return out;
  }

  #image(url) {
    const known = this.images.get(url);
    if (known) return known.ok ? known.img : null;
    const rec = { img: new Image(), ok: false };
    rec.img.referrerPolicy = 'no-referrer';
    rec.img.onload = () => { rec.ok = true; this.requestRender(); };
    rec.img.src = url;
    this.images.set(url, rec);
    return null;
  }

  #hitAt(x, y) {
    for (let k = this.hits.length - 1; k >= 0; k--) {
      const h = this.hits[k];
      if (x >= h.x0 && x <= h.x1 && y >= h.y0 && y <= h.y1) return h;
    }
    return null;
  }

  // ------------------------------------------------------------------ input

  #bind() {
    this.listeners = [];
    const on = (el, type, fn, opts) => {
      el.addEventListener(type, fn, opts);
      this.listeners.push([type, fn, el]);
    };
    this.#bindCanvas(on);
    this.#bindMini(on);
  }

  #pos(e) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  #bindCanvas(on) {
    const cv = this.canvas;
    on(cv, 'pointerdown', (e) => this.#pointerDown(e));
    on(cv, 'pointermove', (e) => this.#pointerMove(e));
    on(cv, 'pointerup', (e) => this.#pointerUp(e));
    on(cv, 'pointercancel', (e) => this.#pointerUp(e));
    on(cv, 'pointerleave', () => {
      this.mouse = null;
      this.hoverHit = null;
      this.requestRender();
    });
    on(cv, 'dblclick', (e) => {
      const p = this.#pos(e);
      if (this.#hitAt(p.x, p.y)) return;
      this.onCreateAt(this.#tAt(p.x), this.view.s);
    });
    on(cv, 'wheel', (e) => this.#wheel(e), { passive: false });
  }

  #pointerDown(e) {
    this.interacted = true;
    this.canvas.setPointerCapture(e.pointerId);
    const p = this.#pos(e);
    this.pointers.set(e.pointerId, p);
    this.vel = 0;
    if (this.pointers.size === 1) {
      this.drag = { x: p.x, y: p.y, last: p.x, moved: 0, samples: [[performance.now(), p.x]] };
      return;
    }
    if (this.pointers.size !== 2) return;
    const [a, b] = [...this.pointers.values()];
    this.pinch = { d: Math.abs(a.x - b.x) || 1, s: this.view.s, t: this.#tAt((a.x + b.x) / 2) };
    this.drag = null;
  }

  #pointerMove(e) {
    const p = this.#pos(e);
    this.mouse = p;
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, p);
    if (this.pinch && this.pointers.size === 2) this.#pinchMove();
    else if (this.drag) this.#dragMove(p);
    else this.#hover(p);
    this.requestRender();
  }

  #pinchMove() {
    const [a, b] = [...this.pointers.values()];
    const d = Math.abs(a.x - b.x) || 1, mid = (a.x + b.x) / 2;
    const s = clamp((this.pinch.s * this.pinch.d) / d, MIN_SPAN, MAX_SPAN);
    const c = this.pinch.t - (mid / this.W - 0.5) * s;
    this.view = { c, s };
    this.target = { c, s, anchor: null };
  }

  #dragMove(p) {
    const dx = p.x - this.drag.last;
    this.drag.last = p.x;
    this.drag.moved += Math.abs(dx);
    this.view.c -= (dx * this.view.s) / this.W;
    this.target.c = this.view.c;
    this.target.s = this.view.s;
    this.target.anchor = null;
    this.drag.samples.push([performance.now(), p.x]);
    if (this.drag.samples.length > 6) this.drag.samples.shift();
  }

  #hover(p) {
    const h = this.#hitAt(p.x, p.y);
    if (h?.it.id !== this.hoverHit?.it.id) this.hoverHit = h;
    this.canvas.style.cursor = h ? 'pointer' : 'grab';
  }

  #pointerUp(e) {
    this.pointers.delete(e.pointerId);
    if (this.pinch) {
      if (this.pointers.size < 2) this.pinch = null;
      this.drag = null;
      return;
    }
    const d = this.drag;
    this.drag = null;
    if (!d) return;

    if (d.moved < 5) {
      const p = this.#pos(e);
      this.onSelect(this.#hitAt(p.x, p.y)?.it ?? null);
    } else {
      this.vel = flingVelocity(d.samples);
    }
    this.requestRender();
  }

  #wheel(e) {
    e.preventDefault();
    this.interacted = true;
    const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1;
    const dx = e.deltaX * unit, dy = e.deltaY * unit;
    if (e.ctrlKey || Math.abs(dy) >= Math.abs(dx)) this.#wheelZoom(e, dy);
    else this.#wheelPan(dx);
    this.requestRender();
  }

  #wheelZoom(e, dy) {
    const factor = Math.exp(dy * (e.ctrlKey ? 0.012 : 0.0022));
    const p = this.#pos(e);
    this.target.anchor = { t: this.#tAt(p.x), fx: p.x / this.W };
    this.target.s = clamp(this.target.s * factor, MIN_SPAN, MAX_SPAN);
  }

  #wheelPan(dx) {
    const dd = (dx * this.view.s) / this.W;
    this.view.c += dd;
    this.target.c = this.view.c;
    if (this.target.anchor) this.target.anchor.t += dd;
  }

  // Drag the window, click to jump, wheel to zoom.
  #bindMini(on) {
    const mini = this.mini;
    const timeAt = (e) => {
      const r = mini.getBoundingClientRect();
      const [d0, d1] = this.#miniDomain();
      return d0 + ((e.clientX - r.left) / r.width) * (d1 - d0);
    };
    on(mini, 'pointerdown', (e) => {
      mini.setPointerCapture(e.pointerId);
      const t = timeAt(e);
      const { t0, t1 } = this.range();
      if (t >= t0 && t <= t1) {
        this.miniDrag = { offset: t - this.view.c };
        return;
      }
      this.miniDrag = { offset: 0 };
      this.flyTo(t, this.target.s);
    });
    on(mini, 'pointermove', (e) => {
      if (!this.miniDrag) return;
      const c = timeAt(e) - this.miniDrag.offset;
      this.view.c = c;
      this.target = { c, s: this.target.s, anchor: null };
      this.requestRender();
    });
    on(mini, 'pointerup', () => { this.miniDrag = null; });
    on(mini, 'wheel', (e) => {
      e.preventDefault();
      this.target.s = clamp(this.target.s * Math.exp(e.deltaY * 0.0022), MIN_SPAN, MAX_SPAN);
      this.requestRender();
    }, { passive: false });
  }
}

// -------------------------------------------------------------------- label layout

// Names sit left or right of their leader, in the lowest lane where they fit. A name
// may cross another leader, but not near its own head (the end touching its leader),
// and a leader may not run through the head of a lower name. Leaders a few pixels
// apart count as shared, so entries days apart can both be named.
class LabelLayout {
  constructor(maxLanes) {
    this.maxLanes = maxLanes;
    this.lanes = Array.from({ length: maxLanes }, () => []);
    this.heads = Array.from({ length: maxLanes }, () => []);
    this.stems = [];
  }

  static span(x, w, side) { return side > 0 ? [x - 3, x + w + 6] : [x - w - 6, x + 3]; }
  static head(x, side) { return side > 0 ? [x - 3, x + LEADER_HEAD] : [x - LEADER_HEAD, x + 3]; }

  fits(lane, x, w, side, strict = true) {
    const [a, b] = LabelLayout.span(x, w, side);
    if (side < 0 && a < 0) return false;
    if (overlaps(this.lanes[lane], a, b)) return false;
    if (!strict) return true;
    return !this.#leaderThroughHead(lane, x, side) && !this.#crossesLowerHead(lane, x);
  }

  #leaderThroughHead(lane, x, side) {
    const [h0, h1] = LabelLayout.head(x, side);
    return this.stems.some((st) => st.lane > lane && st.x > h0 && st.x < h1 && Math.abs(st.x - x) > SHARED_LEADER_PX);
  }

  #crossesLowerHead(lane, x) {
    for (let l = 0; l < lane; l++) {
      for (const [p, q, hx] of this.heads[l]) {
        if (x > p && x < q && Math.abs(hx - x) > SHARED_LEADER_PX) return true;
      }
    }
    return false;
  }

  // A clean spot if there is one; failing that, any spot where the text itself fits.
  find(x, w, firstSide) {
    for (const strict of [true, false]) {
      for (let lane = 0; lane < this.maxLanes; lane++) {
        for (const side of [firstSide, -firstSide]) {
          if (this.fits(lane, x, w, side, strict)) return { lane, side, strict };
        }
      }
    }
    return null;
  }

  add(x, w, { lane, side }) {
    this.lanes[lane].push(LabelLayout.span(x, w, side));
    this.heads[lane].push([...LabelLayout.head(x, side), x]);
    this.stems.push({ x, lane });
  }
}

function keepsPreviousSpot(layouts, cd, prev, best) {
  if (!prev) return false;
  if (prev.lane > best.lane + 1) return false;
  return layouts[prev.half].fits(prev.lane, cd.x, cd.w, prev.side);
}

// The clean spot nearest the axis on either side, leaning towards the side the name was
// on, then above. Last frame's spot wins if it is at most one lane further out, so names
// do not hop while panning.
function spotFor(layouts, cd, prev) {
  const home = prev?.half ?? 'up';
  let best = null, bestCost = Infinity;
  for (const half of ['up', 'down']) {
    const found = layouts[half].find(cd.x, cd.w, prev?.side ?? 1);
    if (!found) continue;
    const cost = (found.strict ? 0 : 1000) + found.lane + (half === home ? 0 : 0.5);
    if (cost >= bestCost) continue;
    best = { lane: found.lane, side: found.side, half };
    bestCost = cost;
  }
  if (!best) return null;
  if (keepsPreviousSpot(layouts, cd, prev, best)) return { lane: prev.lane, side: prev.side, half: prev.half };
  return best;
}

// -------------------------------------------------------------------- ticks

function chooseStep(span, W, minPx, coarse) {
  const wide = (unit, n) => (UNIT_DAYS[unit] * n * W) / span >= minPx;
  let step = STEPS.find(([unit, n]) => wide(unit, n));
  if (!step) {
    let n = 1000;
    while (!wide('year', n)) n *= 2;
    step = ['year', n];
  }
  if (coarse && step[0] !== 'year' && span > 365 * 2) return ['year', 1];
  return step;
}

function yearTicks(t0, t1, n, push) {
  const y0 = Math.floor(parts(Math.max(t0, -T_LIMIT * 1.5)).y / n) * n;
  for (let y = y0, guard = 0; guard < 400; y += n, guard++) {
    const t = makeDays(y);
    if (t > t1) return;
    push(t, yearLabel(y), y % (n * 10) === 0, Math.floor(y / n));
  }
}

function monthTicks(t0, t1, n, push) {
  const p = parts(t0);
  let m = Math.floor((p.y * 12 + p.mo - 1) / n) * n;
  for (let guard = 0; guard < 400; m += n, guard++) {
    const y = Math.floor(m / 12), mo = (((m % 12) + 12) % 12) + 1;
    const t = makeDays(y, mo);
    if (t > t1) return;
    push(t, mo === 1 ? yearLabel(y) : MONTHS[mo - 1], mo === 1, m / n);
  }
}

// Every n days from the 1st, skipping a stub too close to the next month.
function dayTicks(t0, t1, n, push) {
  for (let d = Math.floor(t0) - n, guard = 0; d <= t1 && guard < 800; d++, guard++) {
    const p = parts(d);
    const first = p.d === 1;
    const onStep = n === 1 || ((p.d - 1) % n === 0 && daysInMonth(p.y, p.mo) - p.d >= n * 0.6);
    if (!first && !onStep) continue;
    push(d, first ? `${MONTHS[p.mo - 1]} ${yearLabel(p.y)}` : String(p.d), first, d);
  }
}

function clockTicks(t0, t1, n, push, unit) {
  const stepD = UNIT_DAYS[unit] * n;
  for (let k = Math.floor(t0 / stepD), guard = 0; guard < 400; k++, guard++) {
    const t = k * stepD;
    if (t > t1) return;
    const p = parts(t);
    const midnight = p.h === 0 && p.mi === 0;
    const label = midnight ? `${p.d} ${MONTHS[p.mo - 1]}` : `${pad2(p.h)}:${pad2(p.mi)}`;
    push(t, label, midnight, k);
  }
}

const TICKERS = { year: yearTicks, month: monthTicks, day: dayTicks, hour: clockTicks, minute: clockTicks };

// -------------------------------------------------------------------- utilities

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

const pad2 = (n) => String(n).padStart(2, '0');

function makeCanvas(w, h) {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(w, h);
  return Object.assign(document.createElement('canvas'), { width: w, height: h });
}

function overlaps(ranges, a, b) {
  return ranges.some(([p, q]) => a < q && b > p);
}

function roundNice(n) {
  if (n < 100) return Math.round(n);
  const mag = 10 ** (Math.floor(Math.log10(n)) - 1);
  return Math.round(n / mag) * mag;
}

function densityTarget(inView, complete) {
  if (!complete) return 1;
  if (inView < 100) return 0;
  if (inView < 400) return 0.45;
  return 1;
}

// An incomplete tile shipped only its top entries, so anything scoring below its lowest
// shipped point is outranked by entries we cannot see. The highest such score across
// visible tiles is the bar for labelling first.
function importanceFloor(segs, t0, t1) {
  let floor = -Infinity;
  for (const { data } of segs) {
    if (data.complete || data.t1 < t0 || data.t0 > t1) continue;
    let lowest = Infinity;
    for (const it of data.items) if (it.e == null) lowest = Math.min(lowest, it.s);
    if (lowest !== Infinity) floor = Math.max(floor, lowest);
  }
  return floor;
}

function rangeSummary(t0, t1, inView, complete, missing) {
  const s = t1 - t0;
  const p = s > 365 * 4 ? 'year' : s > 90 ? 'month' : 'day';
  const a = formatDate(t0, p), b = formatDate(t1, p);
  const when = a === b ? `in ${a}` : `between ${a} and ${b}`;
  if (missing && !inView) return 'Loading entries';
  if (complete) return `${inView.toLocaleString('en')} ${inView === 1 ? 'entry' : 'entries'} ${when}`;
  return `About ${roundNice(inView).toLocaleString('en')} entries ${when}. The most important are named; zoom in for the rest.`;
}

function cursorPrecision(span) {
  if (span > 365 * 60) return 'year';
  if (span > 365 * 3) return 'month';
  if (span > 4) return 'day';
  return 'minute';
}

function flingVelocity(samples) {
  const now = performance.now();
  const last = samples[samples.length - 1];
  const first = samples.find(([t]) => now - t < 90) || last;
  const dt = last[0] - first[0];
  if (dt <= 5 || now - last[0] >= 60) return 0;
  return (last[1] - first[1]) / dt;
}

// Split density buckets into contiguous runs so gaps in loaded data stay gaps.
function runsOf(bins) {
  const runs = [];
  let run = [];
  for (const b of bins) {
    const prev = run[run.length - 1];
    if (prev && b.t - (prev.t + prev.w) > prev.w * 0.5) {
      runs.push(run);
      run = [];
    }
    run.push(b);
  }
  if (run.length) runs.push(run);
  return runs;
}

// Paints stacked bands into an RGBA buffer one column at a time. X is in CSS px, Y in
// device px down from the top of the buffer. Each column fills the bands at its centre,
// then sweeps the paper gap and ink line over the whole range their edge crosses within
// the column, so steep edges keep a solid line as a stroked path would.
class StrataRaster {
  constructor(px, bytes, rows, cols, dpr) {
    Object.assign(this, { px, bytes, rows, cols, dpr });
  }

  run(X, base, curves, ground, ink) {
    const { dpr } = this;
    const n = X.length;
    const c0 = Math.max(0, Math.floor(X[0] * dpr)), c1 = Math.min(this.cols, Math.ceil(X[n - 1] * dpr));
    const gapW = 1.25 * dpr, inkW = 1 * dpr;
    const at = (Y, k, x) => Y[k] + ((Y[k + 1] - Y[k]) * (x - X[k])) / (X[k + 1] - X[k] || 1);
    let s = 0; // segment holding the column's left edge

    for (let c = c0; c < c1; c++) {
      const xa = Math.max(X[0], c / dpr), xb = Math.min(X[n - 1], (c + 1) / dpr), xm = (xa + xb) / 2;
      const cw = (xb - xa) * dpr;
      if (cw <= 0) continue;
      while (s < n - 2 && X[s + 1] <= xa) s++;
      let e = s; // segment holding the column's right edge
      while (e < n - 2 && X[e + 1] < xb) e++;
      let m = s;
      while (m < e && X[m + 1] <= xm) m++;

      let lower = at(base, m, xm);
      for (const { Y, color } of curves) {
        const upper = at(Y, m, xm);
        this.span(c, upper, lower, color, 1);
        lower = upper;
      }

      // Only the lower half of a centred stroke would show under the next band.
      let lo = 0, hi = 0, len = 0;
      for (const { Y } of curves) {
        let px = xa, py = at(Y, s, xa);
        lo = hi = py;
        len = 0;
        for (let k = s + 1; k <= e + 1; k++) {
          const qx = k <= e ? X[k] : xb, qy = k <= e ? Y[k] : at(Y, e, xb);
          len += Math.hypot((qx - px) * dpr, qy - py);
          if (qy < lo) lo = qy;
          else if (qy > hi) hi = qy;
          px = qx;
          py = qy;
        }
        const t = ((gapW / 2) * Math.max(len, cw)) / cw;
        this.span(c, lo, hi + t, ground, Math.min(1, ((gapW / 2) * len) / ((hi - lo + t) * cw)));
      }
      const t = (inkW * Math.max(len, cw)) / cw;
      this.span(c, lo - t / 2, hi + t / 2, ink, 0.55 * Math.min(1, (inkW * len) / ((hi - lo + t) * cw)));
    }
  }

  // Covers [y0, y1) of one column with an antialiased span.
  span(c, y0, y1, color, alpha) {
    y0 = Math.max(0, y0);
    y1 = Math.min(this.rows, y1);
    if (y1 <= y0) return;
    const W = this.cols;
    const r0 = Math.floor(y0), r1 = Math.ceil(y1) - 1;
    if (r0 === r1) return this.blend(r0 * W + c, color, alpha * (y1 - y0));

    this.blend(r0 * W + c, color, alpha * (r0 + 1 - y0));
    this.#fillInterior(c, r0 + 1, r1, color, alpha);
    this.blend(r1 * W + c, color, alpha * (y1 - r1));
  }

  #fillInterior(c, from, to, color, alpha) {
    const W = this.cols, px = this.px;
    const start = from * W + c, end = to * W + c;
    if (alpha >= 1) {
      for (let i = start; i < end; i += W) px[i] = color.u32;
      return;
    }
    if (!LITTLE_ENDIAN) {
      for (let i = start; i < end; i += W) this.blend(i, color, alpha);
      return;
    }
    // Interior pixels are usually over opaque tint: blend in integers on the packed pixel.
    const ai = Math.round(alpha * 256), k = 256 - ai;
    const cr = color.r * ai, cg = color.g * ai, cb = color.b * ai;
    for (let i = start; i < end; i += W) {
      const p = px[i];
      if (p >>> 24 !== 255) {
        this.blend(i, color, alpha);
        continue;
      }
      const r = (((p & 255) * k + cr) >> 8);
      const g = ((((p >>> 8) & 255) * k + cg) >> 8);
      const b = ((((p >>> 16) & 255) * k + cb) >> 8);
      px[i] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
    }
  }

  // Source-over onto an unpremultiplied pixel.
  blend(i, color, a) {
    if (a <= 0) return;
    if (a >= 1) {
      this.px[i] = color.u32;
      return;
    }
    const d = this.bytes, o = i * 4;
    if (d[o + 3] === 255) {
      const k = 1 - a;
      d[o] = color.r * a + d[o] * k;
      d[o + 1] = color.g * a + d[o + 1] * k;
      d[o + 2] = color.b * a + d[o + 2] * k;
      return;
    }
    const da = d[o + 3] / 255;
    const k = da * (1 - a), oa = a + k;
    d[o] = (color.r * a + d[o] * k) / oa;
    d[o + 1] = (color.g * a + d[o + 1] * k) / oa;
    d[o + 2] = (color.b * a + d[o + 2] * k) / oa;
    d[o + 3] = oa * 255;
  }
}

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

const rgbCache = new Map();
// '#rrggbb' or 'rgb(r, g, b)' to channels plus the opaque pixel as a Uint32.
function rgbOf(css) {
  const cached = rgbCache.get(css);
  if (cached) return cached;
  const [r, g, b] = css[0] === '#' ? hexChannels(css) : css.match(/\d+/g).map(Number);
  const u32 = LITTLE_ENDIAN ? ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0 : ((r << 24) | (g << 16) | (b << 8) | 255) >>> 0;
  const out = { r, g, b, u32 };
  rgbCache.set(css, out);
  return out;
}

function hexChannels(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mix(hex, base, k) {
  const p = hexChannels(hex), q = hexChannels(base);
  const [r, g, b] = p.map((v, i) => Math.round(v * k + q[i] * (1 - k)));
  return `rgb(${r}, ${g}, ${b})`;
}

const alphaCache = new Map();
export function withAlpha(hex, a) {
  const key = hex + a;
  const cached = alphaCache.get(key);
  if (cached) return cached;
  const [r, g, b] = hexChannels(hex);
  const out = `rgba(${r}, ${g}, ${b}, ${a})`;
  alphaCache.set(key, out);
  return out;
}
