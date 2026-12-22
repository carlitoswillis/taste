import test from "node:test";
import assert from "node:assert/strict";
import { parseRss, parseFilmsGrid, isChallenge, chooseEntries, mergeEntries, lastFilmsPage, addFirstSeen, mergeExportWatched, fetchFilmsGrid, reconcileRatings, reconcileWatched } from "./letterboxd.mjs";

const rss = `<rss><channel><item><title>x</title><link>https://letterboxd.com/u/film/a/</link>
<letterboxd:watchedDate>2026-10-01</letterboxd:watchedDate><letterboxd:rewatch>Yes</letterboxd:rewatch>
<letterboxd:filmTitle>Heat</letterboxd:filmTitle><letterboxd:filmYear>1995</letterboxd:filmYear>
<letterboxd:memberRating>4.5</letterboxd:memberRating></item>
<item><title>a list</title></item></channel></rss>`;

test("parseRss reads film items and skips non-film items", () => {
  const [e, ...rest] = parseRss(rss);
  assert.equal(rest.length, 0);
  assert.deepEqual(e, { title: "Heat", year: 1995, rating: 4.5, rewatch: true, watched: "2026-10-01", link: "https://letterboxd.com/u/film/a/" });
});

test("parseRss on a valid empty feed returns []", () => {
  assert.deepEqual(parseRss("<rss><channel><title>t</title></channel></rss>"), []);
});

const grid = `<ul><li class="griditem"><div data-item-name="Lee Cronin&#039;s The Mummy (2026)" data-item-slug="lee-x"></div>
<p class="poster-viewingdata"><span class="rating -micro -darker rated-7">★★★½</span> <span class="like liked-micro has-icon icon-liked"></span></p></li>
<li class="griditem"><div data-item-name="Primetime (2026)" data-item-slug="primetime-2026"></div><p class="poster-viewingdata"></p></li>
<li class="griditem"><div data-item-name="Heat (1995)" data-item-slug="heat"></div><p class="poster-viewingdata"><span class="rating -micro rated-10"></span></p></li></ul>
<a href="/u/films/page/2/">2</a><a href="/u/films/page/5/">5</a>`;

test("parseFilmsGrid: rating, like, undated flag, entity decoding", () => {
  const f = parseFilmsGrid(grid);
  assert.equal(f.length, 3);
  assert.deepEqual([f[0].title, f[0].year, f[0].rating, f[0].liked, f[0].undated, f[0].watched], ["Lee Cronin's The Mummy", 2026, 3.5, true, true, null]);
  assert.deepEqual([f[1].rating, f[1].liked], [null, false]);
  assert.deepEqual([f[2].rating, f[2].liked], [5, false]);
  assert.equal(lastFilmsPage(grid), 5);
});

test("isChallenge recognises Cloudflare interstitials", () => {
  assert.ok(isChallenge(403, ""));
  assert.ok(isChallenge(200, "<title>Just a moment...</title>"));
  assert.ok(!isChallenge(200, "<title>films</title>"));
});

test("never overwrite existing data with an empty result", () => {
  const prev = [{ title: "Heat", year: 1995 }];
  assert.deepEqual(chooseEntries(prev, []), { entries: prev, kept: true });
  assert.deepEqual(chooseEntries([], []), { entries: [], kept: false });
  const next = [{ title: "Ran", year: 1985 }];
  assert.deepEqual(chooseEntries(prev, next), { entries: next, kept: false });
});

test("mergeEntries dedupes, upgrades undated to dated, keeps likes", () => {
  const prev = [{ title: "Heat", year: 1995, watched: "2026-10-01", rating: 4 }, { title: "Ran", year: 1985, watched: null, undated: true }];
  const next = [
    { title: "Heat", year: 1995, watched: null, undated: true, liked: true },
    { title: "Heat", year: 1995, watched: "2026-10-01", rating: 4.5 },
    { title: "Ran", year: 1985, watched: "2026-10-05" },
  ];
  const m = mergeEntries(prev, next);
  assert.equal(m.length, 2);
  assert.equal(m.find((e) => e.title === "Heat").rating, 4.5);
  assert.equal(m.find((e) => e.title === "Ran").watched, "2026-10-05");
  assert.equal(mergeEntries(m, next).length, 2); // idempotent
});

const gridFilm = (t, y, slug) => ({ title: t, year: y, rating: null, watched: null, undated: true, link: `https://letterboxd.com/film/${slug}/` });

test("addFirstSeen: new film gets sync date + dateSource; existing dated film untouched; none removed", () => {
  const cur = [{ title: "Heat", year: 1995, watched: "2024-01-02", uri: "https://boxd.it/abc" }, { title: "Old", year: 1990, watched: "2020-01-01" }];
  const { watched, added } = addFirstSeen(cur, [gridFilm("Heat", 1995, "heat"), gridFilm("Ran", 1985, "ran")], "2026-10-25");
  assert.equal(added.length, 1);
  assert.deepEqual(watched.find((w) => w.title === "Ran"), { title: "Ran", year: 1985, watched: "2026-10-25", dateSource: "first-seen", link: "https://letterboxd.com/film/ran/" });
  assert.equal(watched.find((w) => w.title === "Heat").watched, "2024-01-02");
  assert.ok(watched.some((w) => w.title === "Old")); // fell off page 1, kept
  assert.equal(addFirstSeen(watched, [gridFilm("Ran", 1985, "ran")], "2026-10-26").added.length, 0);
});

test("addFirstSeen: matches by normalised title+year", () => {
  const cur = [{ title: "Amélie", year: 2001, watched: "2022-02-02" }];
  assert.equal(addFirstSeen(cur, [gridFilm("Amelie", 2001, "amelie")], "2026-10-25").added.length, 0);
});

test("mergeExportWatched: export date beats first-seen; unknown first-seen kept", () => {
  const cur = [{ title: "Ran", year: 1985, watched: "2026-10-25", dateSource: "first-seen" }, { title: "New", year: 2026, watched: "2026-10-25", dateSource: "first-seen" }];
  const out = mergeExportWatched(cur, [{ title: "Ran", year: 1985, watched: "2026-09-30", uri: "https://boxd.it/x" }]);
  assert.deepEqual(out.map((w) => [w.title, w.watched, w.dateSource]), [["Ran", "2026-09-30", undefined], ["New", "2026-10-25", "first-seen"]]);
});

// ---- reconcile + full-grid fetch -------------------------------------------

const gf = (title, year, rating = null, liked = false) => ({ title, year, rating, liked, watched: null, undated: true, link: `https://letterboxd.com/film/${title.toLowerCase().replace(/\W+/g, "-")}/` });

test("reconcileRatings: adds, updates, likes and removes from a complete grid; keeps notes", () => {
  const cur = [
    { title: "Heat", year: 1995, director: "Michael Mann", score: 4 },
    { title: "Ran", year: 1985, director: "Kurosawa", score: 5, note: "mine" },
    { title: "Alien", year: 1979, director: "Scott", score: 4.5, liked: true },
    { title: "Old", year: 1950, director: "X", score: 3 },
  ];
  const grid = [gf("Heat", 1996, 4.5), gf("Ran", 1985), gf("Alien", 1979, 4.5, false), gf("Old", 1950), gf("New", 2026, 3.5, true)];
  const { ratings, log } = reconcileRatings(cur, [], grid);
  const by = Object.fromEntries(ratings.map((r) => [r.title, r]));
  assert.equal(by.Heat.score, 4.5); // +-1 year near-miss is the same film, not a duplicate
  assert.equal(ratings.filter((r) => r.title === "Heat").length, 1);
  assert.equal(by.Heat.director, "Michael Mann");
  assert.ok(by.Ran && by.Ran.note === "mine", "unrated on Letterboxd but hand-noted: kept");
  assert.equal(by.Alien.liked, undefined);
  assert.equal(by.Old, undefined, "unrated, no note: removed");
  assert.deepEqual(by.New, { title: "New", year: 2026, director: null, score: 3.5, liked: true });
  assert.ok(log.length >= 5);
});

test("reconcileRatings: no grid means no removals; RSS still adds and updates; second run is a no-op", () => {
  const cur = [{ title: "Old", year: 1950, director: "X", score: 3 }];
  const rss = [{ title: "Heat", year: 1995, rating: 4, watched: "2026-12-01" }, { title: "Old", year: 1950, rating: null, watched: "2026-12-02" }];
  const a = reconcileRatings(cur, rss, null);
  assert.equal(a.ratings.length, 2);
  assert.ok(a.ratings.some((r) => r.title === "Old"));
  const b = reconcileRatings(a.ratings, rss, null);
  assert.deepEqual(b.ratings, a.ratings);
  assert.deepEqual(b.log, []);
});

test("reconcileRatings: the grid wins over older RSS entries and the newest RSS entry wins among rewatches", () => {
  const rss = [{ title: "Heat", year: 1995, rating: 5, watched: "2026-12-02" }, { title: "Heat", year: 1995, rating: 3, watched: "2026-01-02" }];
  assert.equal(reconcileRatings([], rss, null).ratings[0].score, 5);
  assert.equal(reconcileRatings([], rss, [gf("Heat", 1995, 4)]).ratings[0].score, 4);
});

test("reconcileWatched: adds first-seen, keeps dated rows, removes only first-seen rows missing from a complete grid", () => {
  const cur = [
    { title: "Heat", year: 1995, watched: "2020-01-01", uri: "https://boxd.it/a" },
    { title: "Gone", year: 2001, watched: "2026-11-01", dateSource: "first-seen", link: "https://letterboxd.com/film/gone/" },
    { title: "Stays", year: 2002, watched: "2026-11-02", dateSource: "first-seen", link: "https://letterboxd.com/film/stays/" },
  ];
  const grid = [gf("Stays", 2002), gf("Brand New", 2026)]; // Heat missing from grid: dated, so kept
  const r = reconcileWatched(cur, [], grid, "2026-12-21");
  assert.deepEqual(r.watched.map((w) => w.title), ["Heat", "Stays", "Brand New"]);
  assert.deepEqual(r.removed.map((w) => w.title), ["Gone"]);
  assert.deepEqual(r.added.map((w) => [w.title, w.watched, w.dateSource]), [["Brand New", "2026-12-21", "first-seen"]]);
  const again = reconcileWatched(r.watched, [], grid, "2026-12-22");
  assert.deepEqual(again.watched, r.watched);
  assert.equal(again.added.length + again.removed.length, 0);
});

test("reconcileWatched: without a grid, or with a suspiciously small one, nothing is removed", () => {
  const cur = Array.from({ length: 10 }, (_, i) => ({ title: `F${i}`, year: 2000, watched: "2026-11-01", dateSource: "first-seen", link: `https://letterboxd.com/film/f${i}/` }));
  assert.equal(reconcileWatched(cur, [], null, "2026-12-21").watched.length, 10);
  assert.equal(reconcileWatched(cur, [], [gf("F1", 2000)], "2026-12-21").watched.length, 10);
});

test("reconcileWatched: a dated RSS entry is added with its own date, undated stays first-seen", () => {
  const r = reconcileWatched([], [{ title: "Heat", year: 1995, watched: "2026-12-01", link: "https://letterboxd.com/u/film/heat/" }], [gf("Ran", 1985)], "2026-12-21");
  assert.equal(r.added.find((w) => w.title === "Heat").dateSource, undefined);
  assert.equal(r.added.find((w) => w.title === "Heat").watched, "2026-12-01");
  assert.equal(r.added.find((w) => w.title === "Ran").dateSource, "first-seen");
});

const pageHtml = (films, lastPage) =>
  films.map((f) => `<li class="griditem"><div data-item-name="${f} (2000)" data-item-slug="${f.toLowerCase()}"></div></li>`).join("") +
  (lastPage > 1 ? Array.from({ length: lastPage }, (_, i) => `<a href="/u/films/page/${i + 1}/">`).join("") : "");
const resp = (status, body) => ({ status, ok: status < 400, text: async () => body });

test("fetchFilmsGrid: reads every page", async () => {
  const get = async (u) => (/page\/2\//.test(u) ? resp(200, pageHtml(["C"], 2)) : resp(200, pageHtml(["A", "B"], 2)));
  const g = await fetchFilmsGrid({ user: "u", get, delayMs: 0 });
  assert.equal(g.pages, 2);
  assert.deepEqual(g.films.map((f) => f.title), ["A", "B", "C"]);
});

test("fetchFilmsGrid: a challenge on any page throws instead of returning a partial list", async () => {
  const get = async (u) => (/page\/2\//.test(u) ? resp(403, "<title>Just a moment...</title>") : resp(200, pageHtml(["A"], 3)));
  await assert.rejects(fetchFilmsGrid({ user: "u", get, delayMs: 0 }), /challenge/);
});

test("fetchFilmsGrid: retries a 500 then succeeds; an empty later page throws; page cap refuses", async () => {
  let n = 0;
  const flaky = async () => (n++ === 0 ? resp(500, "oops") : resp(200, pageHtml(["A"], 1)));
  assert.equal((await fetchFilmsGrid({ user: "u", get: flaky, delayMs: 0, backoffMs: 0 })).films.length, 1);
  const empty = async (u) => (/page\/2\//.test(u) ? resp(200, "<html></html>") : resp(200, pageHtml(["A"], 2)));
  await assert.rejects(fetchFilmsGrid({ user: "u", get: empty, delayMs: 0 }), /no films parsed/);
  await assert.rejects(fetchFilmsGrid({ user: "u", get: async () => resp(200, pageHtml(["A"], 9)), delayMs: 0, maxPages: 3 }), /cap/);
});
