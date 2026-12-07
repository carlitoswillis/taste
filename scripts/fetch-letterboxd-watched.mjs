#!/usr/bin/env node
// Pull the public watched history (letterboxd.com/<user>/films/, paged) of each extra profile in
// config.watchedProfiles into data/letterboxd-watched-<user>.json. The TV feed counts these films as seen, so they leave
// the "Your list" row. Pages carry no dates; `firstSeen` is the first sync date that saw the film and is never changed.
// A failed or challenged fetch, or a partial run, leaves that profile's last good file in place.
// Run: node scripts/fetch-letterboxd-watched.mjs

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeJsonAtomic } from "./lib/atomic-json.mjs";
import { parseFilmsGrid, lastFilmsPage, isChallenge, laDate } from "./lib/letterboxd.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const config = JSON.parse(await readFile(path.join(root, "config.json"), "utf8"));
const profiles = (Array.isArray(config.watchedProfiles) ? config.watchedProfiles : [])
  .filter((u) => typeof u === "string" && /^[A-Za-z0-9_]+$/.test(u) && u !== config.letterboxd);
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 taste-profile-site";
const MAX_PAGES = 60;

async function fetchProfile(user) {
  const file = `data/letterboxd-watched-${user}.json`;
  const base = `https://letterboxd.com/${user}/films/`;
  const films = [];
  let last = 1;
  for (let n = 1; n <= Math.min(last, MAX_PAGES); n++) {
    if (n > 1) await new Promise((r) => setTimeout(r, 800));
    const res = await fetch(n === 1 ? base : `${base}page/${n}/`, { headers: { "user-agent": UA, accept: "text/html" } });
    const html = await res.text();
    if (!res.ok || isChallenge(res.status, html)) throw new Error(`${base} page ${n}: ${res.status} (challenge or private); keeping the last file.`);
    if (n === 1) last = lastFilmsPage(html);
    const page = parseFilmsGrid(html);
    if (n > 1 && !page.length) throw new Error(`page ${n} parsed no films; refusing to write a partial history.`);
    films.push(...page);
  }
  let prev = new Map();
  try { prev = new Map((JSON.parse(await readFile(path.join(root, file), "utf8")).items ?? []).map((f) => [f.link, f.firstSeen])); } catch {}
  const today = laDate();
  const seen = new Set();
  const items = films.filter((f) => f.link && !seen.has(f.link) && seen.add(f.link)).map((f) => ({
    title: f.title, year: f.year, link: f.link, ...(f.rating != null ? { rating: f.rating } : {}), ...(f.liked ? { liked: true } : {}),
    firstSeen: prev.get(f.link) ?? today,
  }));
  if (!items.length) throw new Error(`${base} parsed no films; keeping the last file.`);
  await writeJsonAtomic(path.join(root, file), { fetched: Date.now(), user, items });
  console.log(`Fetched ${items.length} watched films over ${last} page(s) for ${user} -> ${file}`);
}

let failed = 0;
for (const [i, u] of profiles.entries()) {
  if (i) await new Promise((r) => setTimeout(r, 800));
  try { await fetchProfile(u); } catch (e) { console.error(`${u}: ${e.message}`); failed++; }
}
if (failed) process.exit(1);
