import { makeApi } from './api.js';
import { TimelineView, colorFor, OTHER_COLOR, PALETTE } from './timeline.js';
import { parseDate, formatDate, formatRange, toInput, precisionForSpan, DAY_MS } from './time.js';

const LEGEND_LIMIT = 12;
const PEOPLE_LIMIT = 3;
const TOAST_LIMIT = 4;
const USER_KEY = 'varve.user';
const OLD_USER_KEY = 'strata.user';
const LAYOUT_KEY = 'varve.layout';

// ------------------------------------------------------------------ identity

const user = loadUser();
const api = makeApi(user);

function loadUser() {
  try {
    const u = JSON.parse(localStorage.getItem(USER_KEY) ?? localStorage.getItem(OLD_USER_KEY));
    if (u?.uid && u?.name) return u;
  } catch {}
  return { uid: crypto.randomUUID(), name: '', color: PALETTE[Math.floor(Math.random() * PALETTE.length)] };
}

function saveUser() { localStorage.setItem(USER_KEY, JSON.stringify(user)); }

function askName() {
  if (user.name) return Promise.resolve();
  return new Promise((resolve) => {
    const dlg = $('#who');
    const input = $('#who-name');
    input.value = '';
    dlg.showModal();
    $('#who-form').onsubmit = (e) => {
      e.preventDefault();
      user.name = input.value.trim().slice(0, 40) || `Guest ${Math.floor(Math.random() * 900 + 100)}`;
      saveUser();
      dlg.close();
      resolve();
    };
  });
}

// ------------------------------------------------------------------ dom helpers

const $ = (sel, root = document) => root.querySelector(sel);

function setAttr(el, k, v) {
  if (v == null || v === false) return;
  if (k.startsWith('on')) return el.addEventListener(k.slice(2), v);
  if (k === 'class') return void (el.className = v);
  if (k === 'style') return void (el.style.cssText = v);
  if (k in el && k !== 'list') return void (el[k] = v);
  el.setAttribute(k, v === true ? '' : v);
}

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) setAttr(el, k, v);
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : String(kid));
  }
  return el;
}

const plural = (n, one, many) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;

function ago(ms) {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString('en', { day: 'numeric', month: 'short', year: 'numeric' });
}

function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

function throttle(fn, ms) {
  let last = 0, timer = null, pending;
  return (...args) => {
    pending = args;
    const now = Date.now();
    if (now - last >= ms) {
      last = now;
      fn(...args);
      return;
    }
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      last = Date.now();
      fn(...pending);
    }, ms - (now - last));
  };
}

// ------------------------------------------------------------------ routing

let current = null;

function route() {
  const m = /^#\/t\/([\w-]+)(?:\?(.*))?$/.exec(location.hash || '#/');
  if (!m) {
    closeTimeline();
    showHome();
    return;
  }
  const [, slug, query] = m;
  if (current?.slug === slug) return;
  openTimeline(slug, new URLSearchParams(query || ''));
}
window.addEventListener('hashchange', route);

// ------------------------------------------------------------------ home

let homeResize = null;

async function showHome() {
  $('#tl').hidden = true;
  $('#home').hidden = false;
  document.title = 'Varve';
  const list = $('#home-list');

  let timelines;
  try {
    timelines = await api.timelines();
  } catch (err) {
    list.replaceChildren(h('p', { class: 'error' }, err.message));
    return;
  }
  if (!timelines.length) {
    list.replaceChildren(h('p', { class: 'empty' }, 'No timelines yet. Start the first one below.'));
    return;
  }

  const overviews = await Promise.all(timelines.map((tl) => api.overview(tl.slug, 160).catch(() => null)));
  const domain = homeDomain(overviews);
  const axis = h('canvas', { class: 'home-axis', 'aria-hidden': 'true' });
  const charts = timelines.map(() => h('canvas', { class: 'home-chart', 'aria-hidden': 'true' }));
  const rows = timelines.map((tl, k) => homeRow(tl, charts[k]));
  list.replaceChildren(h('div', { class: 'tl-row axis-row' }, h('div'), axis), ...rows);

  const draw = () => {
    drawHomeAxis(axis, domain);
    charts.forEach((c, k) => drawHomeRow(c, overviews[k], domain));
  };
  draw();
  homeResize?.disconnect();
  homeResize = new ResizeObserver(draw);
  homeResize.observe(list);
}

function homeDomain(overviews) {
  const known = overviews.filter((o) => o && o.t0 != null);
  if (!known.length) return [Date.now() / DAY_MS - 3650, Date.now() / DAY_MS];
  return [Math.min(...known.map((o) => o.t0)), Math.max(...known.map((o) => o.t1))];
}

function homeRow(tl, chart) {
  return h('a', { class: 'tl-row', href: `#/t/${tl.slug}` },
    h('div', { class: 'tl-row-text' },
      h('h2', {}, tl.title),
      h('p', { class: 'tl-row-meta' },
        plural(tl.count, 'entry', 'entries'),
        tl.live ? h('span', { class: 'live' }, `${tl.live} here now`) : null),
      tl.description ? h('p', { class: 'tl-row-desc' }, tl.description) : null),
    chart);
}

function sizeCanvas(canvas) {
  const dpr = devicePixelRatio || 1;
  const w = canvas.clientWidth, hgt = canvas.clientHeight;
  canvas.width = w * dpr;
  canvas.height = hgt * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  return { ctx, w, hgt };
}

function drawHomeAxis(canvas, [d0, d1]) {
  const { ctx, w, hgt } = sizeCanvas(canvas);
  const y0 = new Date(d0 * DAY_MS).getUTCFullYear(), y1 = new Date(d1 * DAY_MS).getUTCFullYear();
  const step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 500, 1000].find((n) => (y1 - y0) / n <= w / 70) || 1000;
  ctx.font = '400 12px "IBM Plex Sans Condensed", "Arial Narrow", sans-serif';
  ctx.fillStyle = '#5F6C74';
  ctx.textAlign = 'center';
  for (let y = Math.ceil(y0 / step) * step; y <= y1; y += step) {
    const x = ((Date.UTC(y, 0, 1) / DAY_MS - d0) / (d1 - d0)) * w;
    if (x < 14 || x > w - 14) continue;
    ctx.fillRect(Math.round(x), hgt - 5, 1, 5);
    ctx.fillText(String(y), x, hgt - 10);
  }
}

function drawHomeRow(canvas, ov, [d0, d1]) {
  const { ctx, w, hgt } = sizeCanvas(canvas);
  if (!ov || ov.t0 == null || !ov.bins.length) return;

  const X = (t) => ((t - d0) / (d1 - d0)) * w;
  const base = hgt - 10;
  const a = X(ov.t0), b = X(ov.t1);
  const max = Math.max(...ov.bins, 1);
  const bw = (b - a) / ov.bins.length;

  ctx.beginPath();
  ctx.moveTo(a, base);
  ov.bins.forEach((v, k) => ctx.lineTo(a + (k + 0.5) * bw, base - ((base - 8) * Math.sqrt(v)) / Math.sqrt(max)));
  ctx.lineTo(b, base);
  ctx.closePath();
  ctx.fillStyle = '#B9C2BB';
  ctx.fill();
  ctx.strokeStyle = 'rgba(31,42,51,0.7)';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = '#1F2A33';
  ctx.fillRect(a, base, b - a, 2);
  ctx.fillRect(Math.round(a), base - 4, 1.5, 10);
  ctx.fillRect(Math.round(b) - 1, base - 4, 1.5, 10);
}

$('#new-timeline').addEventListener('submit', async (e) => {
  e.preventDefault();
  await askName();
  const form = e.currentTarget;
  try {
    const tl = await api.createTimeline({ title: form.title.value, description: form.description.value });
    form.reset();
    location.hash = `#/t/${tl.slug}`;
  } catch (err) {
    $('.form-msg', form).textContent = err.message;
  }
});

// ------------------------------------------------------------------ timeline session

async function openTimeline(slug, params) {
  closeTimeline();
  $('#home').hidden = true;
  $('#tl').hidden = false;
  await askName();

  let meta;
  try {
    meta = await api.meta(slug);
  } catch (err) {
    $('#tl').hidden = true;
    $('#home').hidden = false;
    toast(err.message);
    location.hash = '#/';
    return;
  }

  const s = { slug, meta, hidden: new Set(), selected: null, people: [], scale: 'linear' };
  current = s;

  const saveViewToUrl = throttle((v) => {
    if (current !== s) return;
    const q = new URLSearchParams({ c: v.c.toFixed(3), s: v.s.toPrecision(5) });
    if (s.selected) q.set('e', s.selected.id);
    history.replaceState(null, '', `#/t/${slug}?${q}`);
  }, 400);
  const sendViewport = throttle((v) => {
    if (current !== s) return;
    api.viewport(slug, v.t0, v.t1).catch(() => {});
  }, 500);

  s.view = new TimelineView({
    canvas: $('#cv'),
    mini: $('#mini'),
    slug,
    api,
    onSelect: (it) => (it ? selectEntry(it) : closePanel()),
    onCreateAt: (t, span) => openForm(null, { date: toInput(t, precisionForSpan(span)) }),
    onViewChange: (v) => { saveViewToUrl(v); sendViewport(v); },
  });
  s.saveViewToUrl = () => saveViewToUrl({ ...s.view.view });
  s.view.setMeta(meta);
  s.view.setLayout(layout);

  const c = Number(params.get('c')), span = Number(params.get('s'));
  if (Number.isFinite(c) && span > 0) s.view.flyTo(c, span, true);
  else s.view.fit(true);

  renderHeader();
  renderLegend();
  refreshOverview();

  const eid = Number(params.get('e'));
  if (eid) api.entry(slug, eid).then((full) => selectEntry(summaryOf(full), false)).catch(() => {});

  s.events = api.events(slug);
  s.events.onmessage = (e) => onLive(JSON.parse(e.data));
  s.events.onerror = () => setConnection(false);
  s.events.onopen = () => setConnection(true);
}

function closeTimeline() {
  if (!current) return;
  current.events?.close();
  current.view?.destroy();
  current = null;
  closePanel();
  $('#results').hidden = true;
  $('#search').value = '';
}

function summaryOf(full) {
  return { id: full.id, t: full.t, p: full.p, e: full.e, ep: full.ep, title: full.title, cat: full.cat, s: full.s, img: full.image || null };
}

const refreshMeta = debounce(async () => {
  const s = current;
  if (!s) return;
  const meta = await api.meta(s.slug).catch(() => null);
  if (!meta || current !== s) return;
  s.meta = meta;
  s.view.setMeta(meta);
  renderHeader();
  renderLegend();
}, 500);

const refreshOverview = debounce(async () => {
  const s = current;
  if (!s) return;
  const ov = await api.overview(s.slug, 400).catch(() => null);
  if (!ov || current !== s) return;
  s.view.setOverview(ov);
}, 300);

const invalidateTiles = debounce(() => current?.view.invalidate(), 150);

function refreshAll() {
  refreshMeta();
  refreshOverview();
}

// ------------------------------------------------------------------ header & legend

function renderHeader() {
  const { meta } = current;
  document.title = `${meta.timeline.title} | Varve`;
  $('#tl-title').textContent = meta.timeline.title;
  $('#tl-desc').textContent = meta.timeline.description || '';
  $('#tl-count').textContent = plural(meta.count, 'entry', 'entries');
  renderPeople();
}

function renderPeople() {
  const s = current;
  if (!s) return;
  const others = s.people.filter((p) => p.uid !== user.uid);
  const everyone = [{ ...user, me: true }, ...others];
  const hiddenPeople = everyone.slice(PEOPLE_LIMIT);
  const badge = (p) => h('span', { class: 'person', style: `--c:${p.color}` }, p.me ? `${p.name} (you)` : p.name);
  const more = hiddenPeople.length
    ? h('span', { class: 'person more', title: hiddenPeople.map((p) => p.name).join(', ') }, `${hiddenPeople.length} more`)
    : null;

  $('#people').replaceChildren(...everyone.slice(0, PEOPLE_LIMIT).map(badge), ...(more ? [more] : []));
  $('#people').setAttribute('aria-label', `${everyone.length} ${everyone.length === 1 ? 'person' : 'people'} here`);
  s.view.setOthers(others);
}

function renderLegend() {
  const s = current;
  const cats = s.meta.categories;
  const wrap = $('#legend-cats');
  if (!cats.length) {
    wrap.replaceChildren(h('span', { class: 'legend-empty' }, 'Double-click anywhere on the timeline to add the first entry.'));
    return;
  }

  const expanded = wrap.dataset.expanded === '1';
  const shown = expanded ? cats : cats.slice(0, LEGEND_LIMIT);
  const chip = (c) => h('button', {
    class: `chip${s.hidden.has(c.name) ? ' off' : ''}`,
    style: `--c:${colorFor(c.color)}`,
    title: 'Click to show or hide. Alt-click to show only this one.',
    'aria-pressed': String(!s.hidden.has(c.name)),
    onclick: (e) => toggleCategory(c.name, e.altKey || e.metaKey),
  }, h('span', { class: 'swatch' }), c.name || 'Uncategorized', h('span', { class: 'n' }, c.count.toLocaleString('en')));

  const toggle = () => { wrap.dataset.expanded = expanded ? '0' : '1'; renderLegend(); };
  const moreButton = cats.length > LEGEND_LIMIT
    ? h('button', { class: 'chip quiet', onclick: toggle }, expanded ? 'Show fewer' : `${cats.length - LEGEND_LIMIT} more`)
    : null;

  wrap.replaceChildren(...shown.map(chip), ...(moreButton ? [moreButton] : []));
}

function toggleCategory(name, solo) {
  const s = current;
  if (solo) s.hidden = soloed(s, name);
  else if (s.hidden.has(name)) s.hidden.delete(name);
  else s.hidden.add(name);
  s.view.setHidden(s.hidden);
  renderLegend();
}

// Solo a category, or show everything again if it is already the only one shown.
function soloed(s, name) {
  const all = s.meta.categories.map((c) => c.name);
  const alreadySolo = all.every((n) => (n === name) !== s.hidden.has(n));
  if (alreadySolo) return new Set();
  return new Set(all.filter((n) => n !== name));
}

$('#btn-fit').onclick = () => current?.view.fit();
$('#btn-scale').onclick = () => {
  const s = current;
  if (!s) return;
  s.scale = s.scale === 'linear' ? 'sqrt' : 'linear';
  s.view.setScale(s.scale);
  $('#btn-scale').textContent = s.scale === 'linear' ? 'Linear density' : 'Square-root density';
  $('#btn-scale').setAttribute('aria-pressed', String(s.scale === 'sqrt'));
};
let layout = localStorage.getItem(LAYOUT_KEY) === 'centered' ? 'centered' : 'stacked';
function showLayout() {
  $('#btn-layout').textContent = layout === 'centered' ? 'Names both sides' : 'Names above';
  $('#btn-layout').setAttribute('aria-pressed', String(layout === 'centered'));
}
showLayout();
$('#btn-layout').onclick = () => {
  layout = layout === 'centered' ? 'stacked' : 'centered';
  localStorage.setItem(LAYOUT_KEY, layout);
  showLayout();
  current?.view.setLayout(layout);
};
$('#btn-add').onclick = () => {
  if (!current) return;
  const { c, s } = current.view.view;
  openForm(null, { date: toInput(c, precisionForSpan(s)) });
};
$('#btn-import').onclick = () => openImport();
$('#btn-activity').onclick = () => openActivity();
$('#tl-title').onclick = () => openTimelineSettings();

function setConnection(ok) {
  $('#conn').hidden = ok;
}

// ------------------------------------------------------------------ live updates

const VERBS = { create: 'added', update: 'edited', delete: 'deleted' };

const liveHandlers = {
  hello: onPresence,
  presence: onPresence,
  viewport: onViewport,
  entry: onEntryChanged,
  bulk: onBulk,
  timeline: (s, msg) => { s.meta.timeline = msg.timeline; renderHeader(); },
};

function onLive(msg) {
  if (!current) return;
  liveHandlers[msg.type]?.(current, msg);
}

function onPresence(s, msg) {
  s.people = msg.users;
  renderPeople();
}

function onViewport(s, msg) {
  const p = s.people.find((x) => x.uid === msg.uid);
  if (!p) return;
  p.vp = msg.vp;
  s.view.setOthers(s.people.filter((x) => x.uid !== user.uid));
}

function onEntryChanged(s, msg) {
  invalidateTiles();
  refreshAll();
  const mine = msg.by.uid === user.uid;
  const it = msg.entry;
  if (s.selected?.id === it.id) onSelectedChanged(s, msg, mine);
  if (!mine) announce(s, msg);
  if (s.panelMode === 'activity') openActivity();
}

function onSelectedChanged(s, msg, mine) {
  const it = msg.entry;
  if (msg.op === 'delete') {
    if (!mine) toast(`${msg.by.name} deleted “${it.title}”.`);
    closePanel();
    return;
  }
  s.selected = it;
  s.view.select(it);
  if (mine) return;
  if (s.panelMode === 'view') showEntry(it.id);
  if (s.panelMode === 'edit') $('#panel .form-msg').textContent = `${msg.by.name} just changed this entry. Saving will ask you to review their version.`;
}

function announce(s, msg) {
  const it = msg.entry;
  const text = `${msg.by.name} ${VERBS[msg.op]} “${it.title}”`;
  if (msg.op === 'delete') return toast(text);
  s.view.flashItem(it.id);
  toast(text, { label: 'Show', run: () => selectEntry(it) });
}

function onBulk(s, msg) {
  s.view.invalidate();
  refreshAll();
  if (msg.by.uid === user.uid) return;
  toast(`${msg.by.name} imported ${msg.count.toLocaleString('en')} entries.`);
}

// ------------------------------------------------------------------ side panel

const panel = $('#panel');

function openPanel(mode, ...content) {
  const s = current;
  s.panelMode = mode;
  panel.replaceChildren(
    h('button', { class: 'panel-close', 'aria-label': 'Close panel', onclick: closePanel }, '×'),
    ...content.flat().filter((c) => c != null && c !== false),
  );
  panel.hidden = false;
  panel.scrollTop = 0;
  s.view.insetRight = panel.offsetWidth < s.view.W * 0.7 ? panel.offsetWidth : 0;
}

function closePanel() {
  panel.hidden = true;
  panel.replaceChildren();
  if (!current) return;
  current.view.insetRight = 0;
  current.panelMode = null;
  current.selected = null;
  current.view.select(null);
  current.saveViewToUrl?.();
}

function selectEntry(it, fly = true) {
  const s = current;
  if (!s) return;
  s.selected = it;
  // The panel is about to open; leave room for it before flying.
  s.view.insetRight = s.view.W > 760 ? Math.min(400, s.view.W) : 0;
  if (fly) s.view.focus(it);
  else s.view.select(it);
  s.saveViewToUrl?.();
  showEntry(it.id);
}

async function showEntry(id) {
  const s = current;
  let e;
  try {
    e = await api.entry(s.slug, id);
  } catch (err) {
    openPanel('view', h('p', { class: 'error' }, err.message));
    return;
  }
  if (current !== s || s.selected?.id !== id) return;

  const cat = s.meta.categories.find((c) => c.name === e.cat);
  const color = cat ? colorFor(cat.color) : OTHER_COLOR;
  const edited = e.updated_at !== e.created_at;
  openPanel('view',
    e.cat ? h('p', { class: 'entry-cat', style: `--c:${color}` }, h('span', { class: 'swatch' }), e.cat) : null,
    h('h2', { class: 'entry-title' }, e.title),
    h('p', { class: 'entry-date' }, formatRange(e.t, e.p, e.e, e.ep)),
    e.image ? h('img', { class: 'entry-img', src: e.image, alt: '', referrerPolicy: 'no-referrer' }) : null,
    e.description ? h('p', { class: 'entry-desc' }, e.description) : null,
    e.url ? h('p', {}, h('a', { href: e.url, target: '_blank', rel: 'noopener noreferrer' }, linkLabel(e.url))) : null,
    h('dl', { class: 'entry-meta' },
      h('dt', {}, 'Importance'), h('dd', {}, `${Math.round(e.s)} of 100`),
      h('dt', {}, 'Added'), h('dd', {}, `${e.created_by || 'Someone'}, ${ago(e.created_at)}`),
      edited ? [h('dt', {}, 'Last edit'), h('dd', {}, `${e.updated_by || 'Someone'}, ${ago(e.updated_at)}`)] : null),
    h('div', { class: 'panel-actions' },
      h('button', { class: 'primary', onclick: () => openForm(e) }, 'Edit'),
      deleteButton(s, e)),
  );
}

// Asks for a second click within a few seconds before deleting.
function deleteButton(s, e) {
  const btn = h('button', { class: 'danger' }, 'Delete');
  const disarm = () => { btn.dataset.armed = ''; btn.textContent = 'Delete'; };
  btn.onclick = async () => {
    if (btn.dataset.armed !== '1') {
      btn.dataset.armed = '1';
      btn.textContent = 'Click again to delete';
      setTimeout(disarm, 3500);
      return;
    }
    try {
      await api.deleteEntry(s.slug, e.id);
      toast(`Deleted “${e.title}”.`);
      closePanel();
    } catch (err) {
      toast(err.message);
    }
  };
  return btn;
}

function linkLabel(url) {
  try {
    return `Open ${new URL(url).hostname.replace(/^www\./, '')}`;
  } catch {
    return 'Open link';
  }
}

function field(label, input, hint) {
  return h('label', { class: 'field' },
    h('span', { class: 'label' }, label),
    input,
    hint ? h('span', { class: 'hint' }, hint) : null);
}

function dateHint(input, out, empty) {
  return () => {
    const value = input.value.trim();
    const parsed = parseDate(input.value);
    out.classList.toggle('bad', !!value && !parsed);
    if (!value) out.textContent = empty;
    else if (!parsed) out.textContent = 'Use 1998, 1998-11 or 1998-11-19';
    else out.textContent = `Reads as ${formatDate(parsed.t, parsed.p)}`;
  };
}

function openForm(entry, defaults = {}) {
  const s = current;
  if (!s) return;
  const isNew = !entry;
  const v = entry || { title: '', date: '', end: '', cat: '', s: 50, image: '', url: '', description: '', ...defaults };

  const title = h('input', { name: 'title', required: true, maxLength: 200, value: v.title, autocomplete: 'off' });
  const date = h('input', { name: 'date', required: true, value: v.date, placeholder: '1998-11-19', autocomplete: 'off' });
  const end = h('input', { name: 'end', value: v.end || '', placeholder: 'Only for periods', autocomplete: 'off' });
  const cat = h('input', { name: 'category', value: v.cat || '', list: 'cat-options', maxLength: 40, autocomplete: 'off' });
  const score = h('input', { name: 'score', type: 'range', min: 0, max: 100, step: 1, value: Math.round(v.s) });
  const scoreOut = h('output', {}, String(Math.round(v.s)));
  const image = h('input', { name: 'image', type: 'url', value: v.image || '', placeholder: 'https://' });
  const url = h('input', { name: 'url', type: 'url', value: v.url || '', placeholder: 'https://' });
  const desc = h('textarea', { name: 'description', rows: 5, maxLength: 5000 }, v.description || '');
  const dateOut = h('span', { class: 'hint' });
  const endOut = h('span', { class: 'hint' });
  const msg = h('p', { class: 'form-msg', role: 'status' });
  const submit = h('button', { class: 'primary', type: 'submit' }, isNew ? 'Add entry' : 'Save changes');
  const cancel = () => (isNew ? closePanel() : showEntry(entry.id));

  score.oninput = () => { scoreOut.textContent = score.value; };
  date.oninput = dateHint(date, dateOut, 'Year, month or day');
  end.oninput = dateHint(end, endOut, 'Leave empty for a single moment');
  date.oninput();
  end.oninput();

  const form = h('form', { class: 'entry-form', novalidate: true },
    field('Title', title),
    h('div', { class: 'row' }, field('Date', date), field('End', end)),
    h('div', { class: 'row hints' }, dateOut, endOut),
    field('Category', cat),
    field(['Importance ', scoreOut], score, 'Higher scores get labels first when the timeline is crowded.'),
    field('Image link', image),
    field('Web link', url),
    field('Notes', desc),
    h('datalist', { id: 'cat-options' }, ...s.meta.categories.map((c) => h('option', { value: c.name }))),
    msg,
    h('div', { class: 'panel-actions' }, submit, h('button', { type: 'button', onclick: cancel }, 'Cancel')),
  );

  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const body = {
      title: title.value, date: date.value, end: end.value, category: cat.value, score: Number(score.value),
      image: image.value, url: url.value, description: desc.value,
    };
    submit.disabled = true;
    msg.textContent = '';
    try {
      const saved = isNew
        ? await api.createEntry(s.slug, body)
        : await api.updateEntry(s.slug, entry.id, { ...body, rev: entry.rev });
      selectEntry(summaryOf(saved));
    } catch (err) {
      submit.disabled = false;
      msg.textContent = err.message;
      const theirs = err.status === 409 ? err.data?.entry : null;
      if (!theirs) return;
      msg.append(' ', h('button', { type: 'button', class: 'link', onclick: () => openForm(theirs) }, 'Edit their version instead'));
      entry.rev = theirs.rev; // so a second save overwrites knowingly
      submit.textContent = 'Save mine anyway';
    }
  };

  openPanel(isNew ? 'create' : 'edit', h('h2', { class: 'panel-title' }, isNew ? 'New entry' : 'Edit entry'), form);
  title.focus();
}

function openImport() {
  const s = current;
  if (!s) return;
  const text = h('textarea', { rows: 10, placeholder: 'title,date,category,score\nHalf-Life,1998-11-19,Computer,88' });
  const file = h('input', { type: 'file', accept: '.csv,.json,text/csv,application/json' });
  const msg = h('p', { class: 'form-msg', role: 'status' });
  const go = h('button', { class: 'primary', type: 'submit' }, 'Import entries');
  let fileText = null;

  file.onchange = async () => {
    const f = file.files[0];
    if (!f) return;
    fileText = await f.text();
    text.value = '';
    text.placeholder = `${f.name}, ${(f.size / 1e6).toFixed(1)} MB, ready to import`;
  };

  const form = h('form', { class: 'entry-form' },
    h('p', { class: 'panel-lede' }, 'Paste CSV or JSON, or pick a file. Columns: title and date are required; end, category, score (0 to 100), url, image and description are optional.'),
    field('Paste', text),
    field('Or choose a file', file),
    msg,
    h('div', { class: 'panel-actions' }, go));

  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const body = fileText ?? text.value;
    if (!body.trim()) {
      msg.textContent = 'Paste some rows or choose a file first.';
      return;
    }
    const type = /^\s*[[{]/.test(body) ? 'application/json' : 'text/csv';
    go.disabled = true;
    msg.textContent = 'Importing…';
    try {
      const r = await api.importEntries(s.slug, body, type);
      const skipped = r.skipped ? ` Skipped ${r.skipped}: ${r.errors.join(' ')}` : '';
      msg.textContent = `Imported ${r.imported.toLocaleString('en')} entries.${skipped}`;
      fileText = null;
      text.value = '';
      s.view.invalidate();
      refreshAll();
      setTimeout(() => s.view.fit(), 400);
    } catch (err) {
      msg.textContent = err.message;
    } finally {
      go.disabled = false;
    }
  };

  openPanel('import', h('h2', { class: 'panel-title' }, 'Import entries'), form);
}

async function openActivity() {
  const s = current;
  if (!s) return;
  let rows;
  try {
    rows = await api.activity(s.slug);
  } catch (err) {
    toast(err.message);
    return;
  }
  if (current !== s) return;

  const body = rows.length
    ? h('ol', { class: 'activity' }, ...rows.map((r) => activityItem(s, r)))
    : h('p', { class: 'empty' }, 'Nothing has changed yet.');
  openPanel('activity', h('h2', { class: 'panel-title' }, 'Recent changes'), body);
}

function activityItem(s, r) {
  return h('li', {},
    h('span', { class: 'who' }, r.user), ` ${r.action} `,
    activitySubject(s, r),
    h('span', { class: 'when' }, ago(r.at)));
}

function activitySubject(s, r) {
  if (!r.title) return null;
  if (!r.entry_id || r.action === 'deleted') return h('span', { class: 'gone' }, r.title);
  const open = () => api.entry(s.slug, r.entry_id).then((e) => selectEntry(summaryOf(e))).catch((err) => toast(err.message));
  return h('button', { class: 'link', onclick: open }, r.title);
}

function openTimelineSettings() {
  const s = current;
  if (!s) return;
  const title = h('input', { value: s.meta.timeline.title, maxLength: 120, required: true });
  const desc = h('textarea', { rows: 3, maxLength: 1000 }, s.meta.timeline.description || '');
  const msg = h('p', { class: 'form-msg', role: 'status' });
  const form = h('form', { class: 'entry-form' },
    field('Title', title),
    field('Description', desc),
    msg,
    h('div', { class: 'panel-actions' }, h('button', { class: 'primary', type: 'submit' }, 'Save timeline')));

  form.onsubmit = async (ev) => {
    ev.preventDefault();
    try {
      s.meta.timeline = await api.patchTimeline(s.slug, { title: title.value, description: desc.value });
      renderHeader();
      closePanel();
    } catch (err) {
      msg.textContent = err.message;
    }
  };

  openPanel('settings', h('h2', { class: 'panel-title' }, 'About this timeline'), form);
}

// ------------------------------------------------------------------ search

const searchInput = $('#search');
const results = $('#results');
let found = [], cursor = -1;

const runSearch = debounce(async () => {
  const s = current;
  const q = searchInput.value.trim();
  if (!s || !q) {
    results.hidden = true;
    return;
  }
  try {
    found = await api.search(s.slug, q);
  } catch {
    return;
  }
  cursor = found.length ? 0 : -1;
  renderResults();
}, 120);

function resultItem(s, it, k) {
  const cat = s.meta.categories.find((c) => c.name === it.cat);
  return h('li', {
    class: k === cursor ? 'on' : '',
    role: 'option',
    'aria-selected': String(k === cursor),
    onmousedown: (e) => { e.preventDefault(); choose(k); },
  },
  h('span', { class: 'swatch', style: `--c:${cat ? colorFor(cat.color) : OTHER_COLOR}` }),
  h('span', { class: 'r-title' }, it.title),
  h('span', { class: 'r-date' }, formatRange(it.t, it.p, it.e, it.ep)));
}

function renderResults() {
  const s = current;
  if (!s) return;
  const items = found.length
    ? found.map((it, k) => resultItem(s, it, k))
    : [h('li', { class: 'none' }, 'No entries match.')];
  results.replaceChildren(...items);
  results.hidden = false;
}

function choose(k) {
  const it = found[k];
  if (!it) return;
  results.hidden = true;
  searchInput.blur();
  selectEntry(it);
}

function moveCursor(delta) {
  cursor = Math.max(0, Math.min(found.length - 1, cursor + delta));
  renderResults();
}

const searchKeys = {
  ArrowDown: () => moveCursor(1),
  ArrowUp: () => moveCursor(-1),
  Enter: () => choose(cursor),
};

searchInput.addEventListener('input', runSearch);
searchInput.addEventListener('focus', () => { if (searchInput.value.trim()) runSearch(); });
searchInput.addEventListener('blur', () => setTimeout(() => { results.hidden = true; }, 100));
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    searchInput.value = '';
    results.hidden = true;
    searchInput.blur();
    return;
  }
  const fn = searchKeys[e.key];
  if (!fn) return;
  e.preventDefault();
  fn();
});

// ------------------------------------------------------------------ keyboard

const ZOOM_IN = 0.6;

const viewKeys = {
  '/': () => searchInput.focus(),
  n: () => $('#btn-add').click(),
  f: (v) => v.fit(),
  v: () => $('#btn-layout').click(),
  '=': (v) => v.zoomBy(ZOOM_IN),
  '+': (v) => v.zoomBy(ZOOM_IN),
  '-': (v) => v.zoomBy(1 / ZOOM_IN),
  ArrowUp: (v) => v.zoomBy(ZOOM_IN),
  ArrowDown: (v) => v.zoomBy(1 / ZOOM_IN),
  ArrowLeft: (v) => v.panBy(-0.25),
  ArrowRight: (v) => v.panBy(0.25),
  Escape: () => closePanel(),
};

window.addEventListener('keydown', (e) => {
  if (!current) return;
  if (e.metaKey || e.ctrlKey) return;
  if (e.target.closest('input, textarea, select, dialog')) return;
  const fn = viewKeys[e.key];
  if (!fn) return;
  e.preventDefault();
  fn(current.view);
});

// ------------------------------------------------------------------ toasts

function toast(text, action = null) {
  const el = h('div', { class: 'toast', role: 'status' }, h('span', {}, text));
  if (action) el.append(h('button', { class: 'link', onclick: () => { action.run(); el.remove(); } }, action.label));
  $('#toasts').append(el);
  setTimeout(() => el.classList.add('out'), 5200);
  setTimeout(() => el.remove(), 5600);
  const all = $('#toasts').children;
  while (all.length > TOAST_LIMIT) all[0].remove();
}

window.__varve = () => current;
route();
