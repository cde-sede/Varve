// Seeds two demo timelines:
//  - "Landmark video games": a small hand-curated set (the sparse case).
//  - "Storefront catalogue (synthetic)": a generated, storefront-shaped catalogue with
//    a release curve that explodes after 2014 (the dense case). Size: SEED_N (default 200k).
// Existing timelines with the same slug are left alone. Use --reset to start from scratch.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { normalizeEntry } from './entries.js';
import { makeDays } from '../public/time.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = process.env.DB || path.join(ROOT, 'data', 'varve.db');
if (process.argv.includes('--reset')) for (const f of [file, `${file}-wal`, `${file}-shm`]) fs.rmSync(f, { force: true });
const db = openDb(file);

function seed(title, description, slug, rows) {
  if (db.timelineBySlug(slug)) {
    console.log(`skip "${slug}" (already there)`);
    return;
  }
  const tl = db.createTimeline({ title, description, by: 'seed' });
  if (tl.slug !== slug) db.raw.prepare('UPDATE timelines SET slug = ? WHERE id = ?').run(slug, tl.id);
  const t0 = performance.now();
  db.insertMany(tl.id, rows, 'seed');
  db.logActivity(tl.id, 'seed', `imported ${rows.length.toLocaleString('en')} entries`);
  console.log(`seeded "${slug}": ${rows.length} entries in ${(performance.now() - t0).toFixed(0)} ms`);
}

// ------------------------------------------------------------------ curated

const G = (date, title, category, score, description = '') => ({ date, title, category, score, description });
const P = (date, end, title, score, description = '') => ({ date, end, title, category: 'Platform', score, description });

const landmark = [
  G('1958-10', 'Tennis for Two', 'Lab & mainframe', 70, 'An oscilloscope tennis game built for a Brookhaven open house.'),
  G('1962', 'Spacewar!', 'Lab & mainframe', 80, 'Two ships duel around a star on the PDP-1.'),
  G('1972-11', 'Pong', 'Arcade', 92, 'Atari’s table-tennis cabinet makes arcade video games a business.'),
  G('1978-06', 'Space Invaders', 'Arcade', 90),
  G('1979-11', 'Asteroids', 'Arcade', 72),
  G('1980-05-22', 'Pac-Man', 'Arcade', 93),
  G('1980', 'Rogue', 'Computer', 74, 'Procedurally generated dungeons; gives a genre its name.'),
  G('1981-07', 'Donkey Kong', 'Arcade', 82, 'The debut of the character later called Mario.'),
  G('1984-06-06', 'Tetris', 'Computer', 95, 'Written by Alexey Pajitnov on an Electronika 60.'),
  G('1984-09', 'Elite', 'Computer', 70, 'Open-ended space trading in wireframe 3D.'),
  G('1985-09-13', 'Super Mario Bros.', 'Console', 97),
  G('1986-02-21', 'The Legend of Zelda', 'Console', 90),
  G('1986-05-27', 'Dragon Quest', 'Console', 74),
  G('1986-08-06', 'Metroid', 'Console', 72),
  G('1987-12-18', 'Final Fantasy', 'Console', 78),
  G('1989', 'SimCity', 'Computer', 80),
  G('1989', 'Prince of Persia', 'Computer', 66),
  G('1991', 'Street Fighter II', 'Arcade', 85),
  G('1991-06-23', 'Sonic the Hedgehog', 'Console', 80),
  G('1992-05-05', 'Wolfenstein 3D', 'Computer', 70),
  G('1993-09-24', 'Myst', 'Computer', 76),
  G('1993-12-10', 'Doom', 'Computer', 94),
  G('1994-11', 'Warcraft: Orcs & Humans', 'Computer', 64),
  G('1996-02-27', 'Pokémon Red and Green', 'Handheld & mobile', 90),
  G('1996-06-22', 'Quake', 'Computer', 74),
  G('1996-06-23', 'Super Mario 64', 'Console', 92),
  G('1996', 'Tomb Raider', 'Console', 72),
  G('1997-01-31', 'Final Fantasy VII', 'Console', 85),
  G('1997-08', 'GoldenEye 007', 'Console', 74),
  G('1997-09', 'Ultima Online', 'Online', 70),
  G('1998-03-31', 'StarCraft', 'Computer', 84),
  G('1998-09-03', 'Metal Gear Solid', 'Console', 78),
  G('1998-11-19', 'Half-Life', 'Computer', 88),
  G('1998-11-21', 'The Legend of Zelda: Ocarina of Time', 'Console', 93),
  G('1999', 'Counter-Strike', 'Online', 80, 'Began as a Half-Life mod.'),
  G('2000-02-04', 'The Sims', 'Computer', 84),
  G('2000-06', 'Deus Ex', 'Computer', 70),
  G('2001-10-22', 'Grand Theft Auto III', 'Console', 84),
  G('2001-11-15', 'Halo: Combat Evolved', 'Console', 80),
  G('2004-11-16', 'Half-Life 2', 'Computer', 82),
  G('2004-11-23', 'World of Warcraft', 'Online', 90),
  G('2005-10', 'Shadow of the Colossus', 'Console', 70),
  G('2006-11-19', 'Wii Sports', 'Console', 82),
  G('2007-08-21', 'BioShock', 'Console', 72),
  G('2007-10-10', 'Portal', 'Computer', 82),
  G('2008-08-06', 'Braid', 'Computer', 70, 'A turning point for independently made games.'),
  G('2009-05-17', 'Minecraft', 'Computer', 98, 'First public build; the full release followed in November 2011.'),
  G('2009-10-27', 'League of Legends', 'Online', 84),
  G('2011-09-22', 'Dark Souls', 'Console', 84),
  G('2011-11-11', 'The Elder Scrolls V: Skyrim', 'Computer', 80),
  G('2012-03-13', 'Journey', 'Console', 70),
  G('2013-09-17', 'Grand Theft Auto V', 'Console', 88),
  G('2015-05-19', 'The Witcher 3: Wild Hunt', 'Computer', 82),
  G('2015-09-15', 'Undertale', 'Computer', 76),
  G('2016-05-24', 'Overwatch', 'Online', 70),
  G('2016-07-06', 'Pokémon Go', 'Handheld & mobile', 80),
  G('2017-03-03', 'The Legend of Zelda: Breath of the Wild', 'Console', 92),
  G('2017-07-25', 'Fortnite', 'Online', 86),
  G('2018-06-15', 'Among Us', 'Online', 72),
  G('2020-09-17', 'Hades', 'Computer', 74),
  G('2022-02-25', 'Elden Ring', 'Console', 86),
  G('2023-08-03', "Baldur's Gate 3", 'Computer', 80),
  P('1983-07-15', '2003', 'Famicom / NES', 80, 'Approximate lifespan, launch to end of production in Japan.'),
  P('1990-11-21', '2003', 'Super Famicom / SNES', 70, 'Approximate lifespan.'),
  P('1994-12-03', '2006', 'PlayStation', 76, 'Approximate lifespan.'),
  P('2000-03-04', '2013', 'PlayStation 2', 80, 'Approximate lifespan.'),
  P('2003-09-12', '2026', 'Steam', 84, 'Valve’s store and launcher, still running.'),
  P('2006-11-19', '2013', 'Wii', 68, 'Approximate lifespan.'),
  P('2017-03-03', '2025-06-05', 'Nintendo Switch', 72, 'Until its successor launched.'),
];

seed('Landmark video games', 'Games that changed what games could be. Add the ones we missed.', 'landmark-video-games',
  landmark.map(normalizeEntry));

// ------------------------------------------------------------------ synthetic catalogue

function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const N = Number(process.env.SEED_N) || 200_000;
const rand = mulberry32(1998);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];

// Relative release volume per year, shaped like a big PC storefront.
const volume = {
  2004: 4, 2005: 8, 2006: 40, 2007: 80, 2008: 150, 2009: 260, 2010: 300, 2011: 330, 2012: 400, 2013: 560,
  2014: 1800, 2015: 2900, 2016: 5000, 2017: 7600, 2018: 9000, 2019: 8200, 2020: 10200, 2021: 11800,
  2022: 12900, 2023: 14500, 2024: 18900, 2025: 19800, 2026: 20500,
};
const totalVol = Object.values(volume).reduce((a, b) => a + b, 0);

const genres = [['Action', 22], ['Adventure', 16], ['Casual', 14], ['Simulation', 11], ['Strategy', 9], ['RPG', 9], ['Puzzle', 7], ['Horror', 5], ['Sports', 4], ['Racing', 3]];
const genreTotal = genres.reduce((s, g) => s + g[1], 0);
const pickGenre = () => {
  let r = rand() * genreTotal;
  for (const [g, w] of genres) if ((r -= w) < 0) return g;
  return genres[0][0];
};

const A = ['Crimson', 'Hollow', 'Neon', 'Silent', 'Iron', 'Lost', 'Star', 'Pixel', 'Eternal', 'Tiny', 'Feral', 'Quiet', 'Solar', 'Arcane', 'Rogue', 'Glass', 'Velvet', 'Frozen', 'Wild', 'Broken', 'Electric', 'Paper', 'Lunar', 'Gilded', 'Sunken', 'Hidden', 'Last', 'Little', 'Ashen', 'Bright', 'Copper', 'Distant', 'Emerald', 'Forgotten', 'Grim', 'Hyper', 'Infinite', 'Jade', 'Kinetic', 'Molten'];
const B = ['Harbor', 'Kingdom', 'Signal', 'Garden', 'Frontier', 'Dungeon', 'Odyssey', 'Machine', 'Orchard', 'Citadel', 'Drift', 'Expedition', 'Tactics', 'Legacy', 'Hollow', 'Station', 'Voyage', 'Workshop', 'Arena', 'Saga', 'Protocol', 'Lantern', 'Covenant', 'Engine', 'Tides', 'Spire', 'Echoes', 'Outpost', 'Bloom', 'Rift', 'Colony', 'Depths', 'Empire', 'Fables', 'Gambit', 'Heist', 'Island', 'Junction', 'Labyrinth', 'Meridian'];
const C = ['', '', '', '', '', '', ' II', ' III', ' Remastered', ': Origins', ' Deluxe', ' Simulator', ' Online', ' Zero', ' DX', ' Chronicles', ' Tycoon', ' Survivors', ' Party', ' VR'];

const synthetic = [];
const years = Object.keys(volume).map(Number);
const today = makeDays(2026, 12, 18);
for (const y of years) {
  const n = Math.round((volume[y] / totalVol) * N);
  const start = makeDays(y, 1, 1);
  const end = Math.min(makeDays(y + 1, 1, 1), today);
  for (let k = 0; k < n; k++) {
    // Slight autumn bump.
    let u = rand();
    if (rand() < 0.15) u = 0.75 + rand() * 0.2;
    const t = Math.floor(start + u * (end - start));
    // Heavy-tailed popularity -> score 0..100 (log of a review count).
    const reviews = Math.min(3e6, Math.floor(Math.pow(1 / (1 - rand() * 0.999999), 1.25)) - 1);
    const score = Math.round(Math.min(100, Math.log10(reviews + 1) * 15.5) * 10) / 10;
    synthetic.push({
      title: `${pick(A)} ${pick(B)}${pick(C)}`,
      t, p: 'day', e: null, ep: null,
      category: pickGenre(),
      score,
      url: '', image: '', description: '',
    });
  }
}

seed('Storefront catalogue (synthetic)',
  `${synthetic.length.toLocaleString('en')} generated releases shaped like a big PC storefront. Titles and popularity are random; use it to try the dense end of the scale, or import a real catalogue.`,
  'storefront-catalogue', synthetic);
