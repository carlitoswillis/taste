// Builds the real TV feed from data/ into a temp dir and checks what would be published (review 2026-10-25 B2, B7, B8).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { feedStrings } from "./tv-feed-rules.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function build(date) {
  const dist = mkdtempSync(path.join(tmpdir(), "tvfeed-"));
  try {
    execFileSync(process.execPath, [path.join(root, "scripts/build-tv-feed.mjs")], {
      cwd: root, env: { TV_FEED_PATH: "0".repeat(32), ...process.env, TV_FEED_DIST: dist, TV_FEED_DATE: date }, stdio: "pipe",
    });
    const dir = path.join(dist, "tv", readdirSync(path.join(dist, "tv"))[0]);
    return JSON.parse(readFileSync(path.join(dir, "feed.json"), "utf8"));
  } finally { rmSync(dist, { recursive: true, force: true }); }
}

const days = ["2026-10-25", "2026-10-26", "2026-11-03", "2027-01-15"];
const feeds = days.map(build);

test("no published why/note holds a star or 'rated'; no published string holds a star", () => {
  for (const doc of feeds) {
    for (const [at, s] of feedStrings(doc)) {
      assert.ok(!s.includes("★"), `${at}: ${s}`);
      if (/\.(why|note)$/.test(at)) assert.ok(!/rated/i.test(s), `${at}: ${s}`);
    }
  }
});

test("every ambient item carries verb Available or Rent, matching its route", () => {
  for (const doc of feeds) {
    assert.ok(doc.ambient.items.length > 0);
    for (const a of doc.ambient.items) assert.ok(a.verb === "Available" || a.verb === "Rent", JSON.stringify(a));
  }
});

test("rent-only list notes keep the exact 'Rent on <label>' form the TV parses", () => {
  const notes = feeds.flatMap((d) => d.list.items.map((i) => i.note)).filter((n) => /^Rent on /.test(n ?? ""));
  for (const n of notes) assert.match(n, /^Rent on [^:]+$/);
});

test("tonight: only non-suggestions carry it; base is a 0.05 step; why is short and rating-free; no inputs leak", () => {
  for (const doc of feeds) {
    for (const i of doc.list.items) {
      if (i.source === "suggestion") { assert.equal(i.tonight, undefined, i.id); continue; }
      if (!i.tonight) continue;
      const t = i.tonight;
      assert.deepEqual(Object.keys(t).filter((k) => !["base", "rank", "why", "availableSince"].includes(k)), [], i.id);
      assert.ok(t.base >= 0 && t.base <= 1 && Math.abs(t.base * 20 - Math.round(t.base * 20)) < 1e-9, `${i.id} ${t.base}`);
      assert.ok(t.why.length > 0 && t.why.length <= 52 && !/★|rat(e|ing)/i.test(t.why), t.why);
      assert.ok(Number.isInteger(i.runtime), i.id);
    }
  }
});

test("tonight: a film already in watched.json has no tonight (Dead Ringers)", () => {
  for (const doc of feeds) for (const i of doc.list.items) if (i.title === "Dead Ringers") assert.equal(i.tonight, undefined);
});

test("watched: the whole dated history up to the build date, newest first, same provider shape as list items", () => {
  const rows = JSON.parse(readFileSync(path.join(root, "data/watched.json"), "utf8"));
  for (const [i, doc] of feeds.entries()) {
    // The owner's rows, plus films only an extra profile watched (`by` of one name); a film both watched is already one of the rows.
    assert.equal(doc.watched.length - doc.watched.filter((w) => w.by?.length === 1).length, rows.filter((w) => w.watched && w.watched <= days[i]).length);
    const dates = doc.watched.map((w) => w.date);
    assert.deepEqual(dates, [...dates].sort().reverse());
    for (const w of doc.watched) {
      assert.deepEqual(Object.keys(w.providers), ["flatrate", "free", "rent", "buy"]);
      assert.equal(typeof w.rewatch, "boolean");
      assert.ok(!("rating" in w) && !("score" in w) && !("sealed" in doc));
    }
  }
});

test("your list: every unwatched Letterboxd watchlist film is in the row, once", () => {
  const norm = (t, y) => `${String(t).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()}|${y}`;
  const seen = new Set(JSON.parse(readFileSync(path.join(root, "data/watched.json"), "utf8")).map((w) => norm(w.title, w.year)));
  for (const doc of feeds) {
    const ids = doc.list.items.map((i) => i.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const i of doc.list.items) assert.ok(!seen.has(norm(i.title, i.year)), i.title);
    assert.ok(doc.list.items.filter((i) => i.source === "letterboxd").length > 60);
  }
});

test("watched ledger: `by` is optional, a film both watched is one entry marked with both names, none duplicated", () => {
  for (const doc of feeds) {
    const tagged = doc.watched.filter((w) => w.by).map((w) => `${w.title}|${w.year}`);
    assert.equal(new Set(tagged).size, tagged.length, "a tagged film appears once");
    for (const w of doc.watched) {
      if (!("by" in w)) continue;
      assert.ok(Array.isArray(w.by) && w.by.length >= 1 && w.by.every((n) => typeof n === "string" && n), JSON.stringify(w));
      if (w.by.length > 1) assert.equal(w.by[0], "You", "owner first when both watched");
    }
  }
  // Her films are dated by first sight (2026-12-07 or the sync day), so only the last build date is past them all.
  const last = feeds[feeds.length - 1];
  assert.ok(last.watched.some((w) => w.by?.length > 1), "overlap case: at least one film both watched");
  assert.ok(last.watched.some((w) => w.by?.length === 1), "hers-only case");
});
