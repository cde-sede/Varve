# Varve

A collaborative timeline playground. Several people can build the same timeline at once. The same view works for a hand-curated list of 60 landmark games and for a catalogue of a few hundred thousand releases.

No dependencies: Node 22.13+ (uses the built-in `node:sqlite`) and a browser.

```sh
npm run seed     # creates data/varve.db with two demo timelines (SEED_N=500000 for a bigger one)
npm start        # http://127.0.0.1:5173   (PORT, HOST and DB env vars are honoured)
npm run reset    # wipe the database and seed again
```

Demo timelines:
- **Landmark video games**: 69 curated entries, including a few platform lifespans shown as periods.
- **Storefront catalogue (synthetic)**: 200k generated releases. Their volume curve explodes after 2014, like a large PC store. Titles and scores are random. Import a real catalogue to replace it.

## Using it

- Scroll or pinch to zoom, drag to pan (it has inertia), and use the overview strip at the bottom to jump.
- Double-click empty space to add an entry at that date, or press `N`.
- Click an entry to open it, edit it, or delete it.
- `/` searches, `F` fits all entries, the arrow keys pan and zoom, and `Esc` closes the panel.
- Category chips toggle a category. Alt-click shows only that category.
- Dates can be `1998`, `1998-11`, `1998-11-19`, `1998-11-19T14:05` or `450 BC`. The precision you type is kept and shown back to you.
- An end date turns an entry into a period. Periods are drawn in the band under the axis.
- **Importance (0–100)** decides which entries get labels first when the view is crowded.
- **Import** takes CSV or JSON. Required columns: `title`, `date`. Optional: `end`, `category`, `score`, `url`, `image`, `description`. Common aliases such as `name`, `release_date` and `genre` also work.

### Collaboration

- A live channel (Server-Sent Events) carries other people's changes. You see a toast with a "Show" link, the changed entry flashes, and counts and density update.
- The avatars in the header show who is on the timeline right now. The overview strip shows the stretch of time each of them is looking at.
- Edits are versioned. If someone saved since you opened the form, your save is refused with their name. You can then edit their version or save yours over it on purpose.
- "Recent changes" shows the activity log.
- The URL keeps the current view and the selected entry, so a link drops a colleague exactly where you are.

There is no authentication. You pick a display name on first visit, and it is stored in localStorage. Put this behind your own auth before exposing it beyond a trusted network.

## How it scales

**Server.** Each timeline is held in memory as an array sorted by date, with ranged entries kept aside. Loading 200k rows takes about a second.

Time is cut into tiles. Level `z` covers 2^(22−z) days per tile, split into 128 bins. Each tile returns:
- a per-category histogram,
- every entry in the tile if there are at most 300 ("complete"), or only the 64 most important,
- any periods that overlap the tile.

A tile is one linear pass over its entries, about 30 ms for a tile holding all 200k and under 1 ms for typical ones. Results are cached until the next edit.

**Client.** Rendering is Canvas 2D, and the client asks for whichever tile level gives about 3–5 tiles across the screen.
- While tiles load, it draws from coarser or finer cached tiles, so zooming never goes blank. On an edit, tiles are marked stale and refetched; the old ones stay on screen meanwhile.
- **Density strata**: stacked per-category areas, re-binned to at least 4 px and one day. They are full strength when the data is dense, and fade out once every entry in view fits as a label.
- **Strata rendering**: the bands are rasterised column by column into a pixel buffer, not drawn as canvas paths. Zoomed to days in a dense timeline, each band is a jagged line of hundreds of points; filling and stroking a dozen of those cost 40 to 100 ms a frame. The pixel buffer costs a few milliseconds whatever the shape, and is reused while only the cursor moves.
- **Name sprites**: each name, halo included, is rendered once into a small offscreen canvas and copied on later frames. Stroking the halo every frame was the main cost at 2x pixel density.
- **Look**: it is drawn like a printed chronological chart rather than an app. Names are set like map labels, with no boxes, a paper halo, and type size growing with importance. Periods are Priestley-style lifelines. The strata are flat tints separated by thin gaps of paper.
- **Labels**:
  - Entries are packed into lanes above the axis by importance, under a per-screen budget.
  - An entry is only named when nothing hidden outranks it (a global importance floor), so a sparse stretch can't claim as many labels as a dense one.
  - Entries that don't get a label become ticks on the axis.
  - Below about 36 entries in view, labels grow a second line with the date and category, plus a small plate when the entry has an image.

## Layout

```
server/main.js      HTTP routes, live channel, static files
server/tlindex.js   in-memory index: tiles, overview, search
server/db.js        SQLite schema and queries
server/entries.js   validation, CSV/JSON import
server/seed.js      demo data
public/timeline.js  canvas renderer and interaction
public/app.js       pages, side panel, search, live updates
public/time.js      date parsing and formatting (shared with the server)
```

## Known limits

- Search is a substring scan over titles: fine at 200k, but it wants an FTS index past a few million.
- Each open tab holds one SSE connection. Browsers allow about six HTTP/1.1 connections per host, so many tabs on one machine can starve tile requests. HTTP/2 behind a proxy avoids this.
- Periods are scanned linearly per tile. That's fine for thousands, not for hundreds of thousands.
- Category filters hide entries in the browser, so at dense zoom levels a filtered view shows fewer labels than it could.
