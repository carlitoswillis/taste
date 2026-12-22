#!/usr/bin/env node
// Pull recent activity from Letterboxd's public RSS feed into data/letterboxd.json.
// Letterboxd has no open API, but every account exposes ~50 recent entries at
// letterboxd.com/<user>/rss/ including star ratings and rewatch flags.
// Run: node scripts/fetch-letterboxd.mjs
//
// Every run reads BOTH sources: the RSS (dated diary entries, ~50 newest) and the full public /films/ grid
// (every film marked watched, including eye-icon marks and ratings changed on older films). The grid is
// read page by page; if any page fails or is challenged the grid is dropped for this run, the step exits 1
// (loud) and no stored file is made worse: RSS data still merges, nothing is removed.
// Dating: the grid carries no dates. A film in the grid that is not yet in data/watched.json is recorded with
// watched = the sync date (America/Los_Angeles) and dateSource "first-seen". Existing dates are never changed.
// Rows marked "first-seen" that vanish from a complete grid (unmarked on Letterboxd) are removed; dated or
// imported rows never are. Exact dates come from logging a film via Letterboxd's "Log" (diary), or an export
// via scripts/import-letterboxd.mjs.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { clearRatedFromQueue } from "./lib/queue.mjs";
import { writeJsonAtomic } from "./lib/atomic-json.mjs";
import { parseRss, fetchFilmsGrid, mergeEntries, reconcileRatings, reconcileWatched, laDate } from "./lib/letterboxd.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const config = JSON.parse(await readFile(path.join(root, "config.json"), "utf8"));

const url = `https://letterboxd.com/${config.letterboxd}/rss/`;
const outPath = path.join(root, "data/letterboxd.json");
// Same honest, identifying agent the watchlist fetch uses. If Cloudflare
// answers a challenge we report it and stop; we do not try to get around it.
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 taste-profile-site";
const get = (u, accept) => fetch(u, { headers: { "user-agent": UA, accept } });

let prev = { entries: [] };
try { prev = JSON.parse(await readFile(outPath, "utf8")); } catch {}
prev.entries ??= [];

let rssEntries = [];
const res = await get(url, "application/rss+xml,application/xml,text/xml");
const xml = res.ok ? await res.text() : "";
if (!res.ok) console.error(`Letterboxd RSS fetch failed: ${res.status} ${res.statusText}`);
else rssEntries = parseRss(xml);
if (res.ok && !rssEntries.length) {
  // The 2026-07 failure: a valid feed with zero items (status 200, ~500 bytes).
  console.error(`RSS ${url} parsed 0 film entries (${xml.length} bytes, <item> blocks: ${[...xml.matchAll(/<item>/g)].length}).`);
}

// The full watched grid, every run. null = could not be read completely.
let grid = null, gridError = null;
try {
  const g = await fetchFilmsGrid({ user: config.letterboxd, get: (u) => get(u, "text/html") });
  grid = g.films;
  console.log(`Read ${grid.length} watched films from /films/ (${g.pages} page(s))`);
} catch (e) {
  gridError = e.message;
  console.error(`\nWATCHED GRID NOT READ: ${gridError}\n  -> eye-icon marks and rating changes on older films cannot arrive until this works. Stored files left as they were.`);
}
if (!rssEntries.length && !grid) {
  console.error(`\nNo Letterboxd data from RSS or /films/ — keeping the ${prev.entries.length} entries in data/letterboxd.json untouched.`);
  process.exit(1);
}

// data/letterboxd.json is the dated diary (RSS) history, plus undated placeholders from earlier runs. Only RSS
// entries are merged into it; the grid feeds ratings.json and watched.json below. An empty RSS leaves it alone,
// and nothing is rewritten when nothing changed (so a second run produces no diff).
if (rssEntries.length) {
  const stored = mergeEntries(prev.entries, rssEntries);
  if (JSON.stringify(stored) !== JSON.stringify(prev.entries) || prev.user !== config.letterboxd) {
    writeJsonAtomic(outPath, { user: config.letterboxd, fetched: new Date().toISOString(), source: "rss", entries: stored });
  }
  console.log(`RSS: ${rssEntries.length} entries, ${stored.length} stored in data/letterboxd.json`);
}

// Reconcile into the canonical files (see lib/letterboxd.mjs: reconcileRatings / reconcileWatched).
// Matching is by lowercased title + year (ratings, +-1 year tolerated) or Letterboxd slug (watched); new films
// are appended, nothing hand-written is touched. Idempotent: a second run with no Letterboxd changes writes nothing.
const ratingsPath = path.join(root, "data/ratings.json");
const ratings = JSON.parse(await readFile(ratingsPath, "utf8"));
const { ratings: ratingsNext, log: ratingsLog } = reconcileRatings(ratings, rssEntries, grid);
for (const l of ratingsLog) console.log(`  ${l}`);
if (ratingsLog.some((l) => !l.startsWith("kept"))) {
  writeJsonAtomic(ratingsPath, ratingsNext);
  console.log(`Reconciled ratings -> data/ratings.json (${ratings.length} -> ${ratingsNext.length})`);
}
// Rating a title removes it from the watch queue (idempotent; also heals rows rated earlier).
for (const w of clearRatedFromQueue(path.join(root, "data"))) console.log(`  left the queue (rated): ${w.title} (${w.year})`);

const watchedPath = path.join(root, "data/watched.json");
const watched = JSON.parse(await readFile(watchedPath, "utf8"));
const { watched: watchedNext, added, removed } = reconcileWatched(watched, rssEntries, grid, laDate());
for (const w of added) console.log(`  merged watch: ${w.title} (${w.year}) — ${w.watched}${w.dateSource ? " (first-seen)" : ""}`);
for (const w of removed) console.log(`  removed watch (unmarked on Letterboxd): ${w.title} (${w.year})`);
if (added.length || removed.length) {
  writeJsonAtomic(watchedPath, watchedNext);
  console.log(`Watched: +${added.length} -${removed.length} -> data/watched.json (${watchedNext.length})`);
}
if (gridError) process.exit(1);
