// Pure helpers for the Letterboxd fetch: RSS parser, public /films/ grid
// parser, challenge detection and the never-overwrite-with-empty rule.

const decode = (s) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");

const tag = (block, name) => {
  const m = block.match(new RegExp(`<${name}>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${name}>`));
  return m ? m[1].trim() : null;
};

export function parseRss(xml) {
  const entries = [];
  for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const title = tag(item, "letterboxd:filmTitle");
    if (!title) continue; // skip list items etc.
    const rating = tag(item, "letterboxd:memberRating");
    entries.push({
      title,
      year: Number(tag(item, "letterboxd:filmYear")) || null,
      rating: rating != null ? Number(rating) : null,
      rewatch: tag(item, "letterboxd:rewatch") === "Yes",
      watched: tag(item, "letterboxd:watchedDate"),
      link: tag(item, "link"),
    });
  }
  return entries;
}

// A Cloudflare interstitial ("Just a moment...") answers 403/503 with HTML.
export function isChallenge(status, body) {
  return status === 403 || status === 503 || /<title>\s*Just a moment/i.test(body ?? "");
}

// Parse one page of letterboxd.com/<user>/films/: one griditem per watched
// film, with the member's star rating (rated-N = N/2 stars) and like heart.
// These pages carry no dates, so every entry is flagged undated.
export function parseFilmsGrid(html) {
  const films = [];
  for (const block of html.split(/<li class="griditem">/).slice(1)) {
    const name = block.match(/data-item-name="([^"]*)"/)?.[1];
    if (!name) continue;
    const full = decode(name);
    const m = full.match(/^(.*)\s\((\d{4})\)$/);
    const rated = block.match(/class="rating[^"]*\brated-(\d+)"/)?.[1];
    const slug = block.match(/data-item-slug="([^"]*)"/)?.[1] ?? null;
    films.push({
      title: m ? m[1] : full,
      year: m ? Number(m[2]) : null,
      rating: rated ? Number(rated) / 2 : null,
      liked: /\bicon-liked\b/.test(block),
      rewatch: false,
      watched: null,
      undated: true,
      link: slug ? `https://letterboxd.com/film/${slug}/` : null,
    });
  }
  return films;
}

export function lastFilmsPage(html) {
  const pages = [...html.matchAll(/\/films\/page\/(\d+)\//g)].map((m) => Number(m[1]));
  return Math.max(1, ...pages);
}

// Never replace a non-empty previous result with an empty one.
export function chooseEntries(prev, next) {
  if (next.length) return { entries: next, kept: false };
  if (prev.length) return { entries: prev, kept: true };
  return { entries: [], kept: false };
}

const filmKey = (f) => `${f.title.toLowerCase()} (${f.year})`;

// Union by film+watched date (dated) or film (undated); newest data wins.
export function mergeEntries(prev, next) {
  const k = (e) => (e.watched ? `${filmKey(e)}|${e.watched}` : `${filmKey(e)}|undated`);
  const map = new Map(prev.map((e) => [k(e), e]));
  for (const e of next) {
    // a dated record supersedes an undated placeholder for the same film
    if (e.watched) map.delete(`${filmKey(e)}|undated`);
    if (!e.watched && [...map.keys()].some((x) => x.startsWith(`${filmKey(e)}|`) && !x.endsWith("|undated"))) {
      const dated = [...map.entries()].find(([x]) => x.startsWith(`${filmKey(e)}|`) && !x.endsWith("|undated"))[1];
      dated.liked ??= e.liked; // keep the like, drop the placeholder
      continue;
    }
    map.set(k(e), { ...map.get(k(e)), ...e });
  }
  return [...map.values()];
}

// ---- watched.json reconciliation (first-seen dating) ----------------------

export const normTitle = (s) =>
  String(s ?? "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/&/g, "and").replace(/[^a-z0-9]+/g, " ").trim();
const tyKey = (f) => `${normTitle(f.title)}|${f.year ?? ""}`;
const slugOf = (link) => String(link ?? "").match(/\/film\/([^/]+)\/?/)?.[1] ?? null;

// Today's date in America/Los_Angeles as YYYY-MM-DD.
export function laDate(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

// Add films that appear in the fetched entries but not in watched.json.
// Matching: Letterboxd URI/slug, else normalised title+year. A film that is
// already present is never touched (its date is kept); films missing from the
// fetch are never removed. Undated fetched entries are stamped with `today`
// and dateSource "first-seen"; dated entries (RSS) keep their own date.
// Returns { watched, added }.
export function addFirstSeen(watched, entries, today) {
  const out = [...watched];
  const uris = new Set(), slugs = new Set(), keys = new Set();
  for (const w of out) {
    if (w.uri) uris.add(w.uri);
    const s = slugOf(w.link ?? w.uri);
    if (s) slugs.add(s);
    keys.add(tyKey(w));
  }
  const added = [];
  for (const e of entries) {
    const s = slugOf(e.link);
    if ((e.link && uris.has(e.link)) || (s && slugs.has(s)) || keys.has(tyKey(e))) continue;
    const rec = e.watched
      ? { title: e.title, year: e.year, watched: e.watched }
      : { title: e.title, year: e.year, watched: today, dateSource: "first-seen" };
    if (s) rec.link = e.link;
    out.push(rec);
    if (s) slugs.add(s);
    keys.add(tyKey(e));
    added.push(rec);
  }
  return { watched: out, added };
}

// Combine an export's watched rows (real dates) with the current watched.json:
// export rows win; first-seen rows the export doesn't know yet are kept.
export function mergeExportWatched(current, exported) {
  const keys = new Set(exported.map(tyKey));
  const uris = new Set(exported.map((w) => w.uri).filter(Boolean));
  const keep = current.filter((w) => w.dateSource === "first-seen" && !keys.has(tyKey(w)) && !(w.uri && uris.has(w.uri)));
  return [...exported, ...keep];
}

// ---- full /films/ grid fetch + reconciliation ------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Read every page of letterboxd.com/<user>/films/. Throws (never returns a partial list) when any page is
// challenged, errors, or parses to nothing; a challenge is reported, not worked around. Transient failures
// (network error, 429, 5xx) are retried with backoff. `get(url)` returns a fetch Response.
export async function fetchFilmsGrid({ user, get, delayMs = 800, maxPages = 60, retries = 2, backoffMs = 3000 }) {
  const base = `https://letterboxd.com/${user}/films/`;
  const films = [];
  let last = 1;
  for (let n = 1; n <= Math.min(last, maxPages); n++) {
    if (n > 1) await sleep(delayMs);
    const url = n === 1 ? base : `${base}page/${n}/`;
    let res, html;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await get(url);
        html = await res.text();
        if ((res.status === 429 || res.status >= 500) && !isChallenge(res.status, html) && attempt < retries) { await sleep(backoffMs * 2 ** attempt); continue; }
        break;
      } catch (e) {
        if (attempt >= retries) throw new Error(`${url}: ${e.message}`);
        await sleep(backoffMs * 2 ** attempt);
      }
    }
    if (isChallenge(res.status, html)) throw new Error(`${url}: ${res.status} Cloudflare challenge (not bypassing)`);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    if (n === 1) last = lastFilmsPage(html);
    const page = parseFilmsGrid(html);
    if (!page.length) throw new Error(`${url}: no films parsed (empty profile or markup change)`);
    films.push(...page);
  }
  if (last > maxPages) throw new Error(`${base} has ${last} pages, over the cap of ${maxPages}; refusing a partial list`);
  return { films, pages: last };
}

// Bring ratings.json in line with what Letterboxd shows. `rss` is dated activity (newest first); `grid` is the
// complete /films/ list or null when it could not be read. Order: RSS oldest->newest, then the grid (the current
// state, so it wins). Existing rows keep every other field (director, note). A film rated on Letterboxd and
// absent here is appended; a changed score is updated; with a complete grid, a film now shown unrated is removed
// unless the row carries a hand-written note (then it is kept and reported); likes follow the grid.
// Near-miss (same title, +-1 year) counts as the same film. Returns { ratings, log }.
export function reconcileRatings(ratings, rss, grid) {
  const out = ratings.map((r) => ({ ...r }));
  const log = [];
  const key = (f) => `${f.title.toLowerCase()} (${f.year})`;
  const find = (e) => {
    const exact = out.find((r) => key(r) === key(e));
    if (exact) return exact;
    return out.find((r) => r.title.toLowerCase() === e.title.toLowerCase() && Math.abs(r.year - e.year) <= 1) ?? null;
  };
  const apply = (e, fromGrid) => {
    if (e.rating == null) return;
    const ex = find(e);
    if (!ex) {
      out.push({ title: e.title, year: e.year, director: null, score: e.rating, ...(e.liked ? { liked: true } : {}) });
      log.push(`added rating: ${e.title} (${e.year}) ${e.rating}`);
      return;
    }
    if (ex.score !== e.rating) { log.push(`updated score: ${e.title} (${e.year}) ${ex.score} -> ${e.rating}`); ex.score = e.rating; }
    if (fromGrid) {
      if (e.liked && !ex.liked) { ex.liked = true; log.push(`liked: ${e.title} (${e.year})`); }
      else if (!e.liked && ex.liked) { delete ex.liked; log.push(`unliked: ${e.title} (${e.year})`); }
    } else if (e.liked && !ex.liked) { ex.liked = true; log.push(`liked: ${e.title} (${e.year})`); }
  };
  for (const e of [...rss].reverse()) apply(e, false);
  let result = out;
  if (grid) {
    for (const e of grid) apply(e, true);
    const unrated = grid.filter((e) => e.rating == null);
    const drop = new Set();
    for (const e of unrated) {
      const ex = find(e);
      if (!ex || !out.includes(ex)) continue;
      if (ex.note) log.push(`kept (unrated on Letterboxd but has a note): ${ex.title} (${ex.year})`);
      else { drop.add(ex); log.push(`removed rating (unrated on Letterboxd): ${ex.title} (${ex.year})`); }
    }
    result = out.filter((r) => !drop.has(r));
  }
  return { ratings: result, log };
}

// Reconcile watched.json: add unseen films from RSS and the grid (first-seen dating as addFirstSeen), and, only
// with a complete grid, remove rows this sync created itself (dateSource "first-seen") that are no longer on it
// (unmarked on Letterboxd). Dated or imported rows are never removed. A grid far smaller than the stored list is
// treated as suspect and removes nothing. Returns { watched, added, removed }.
export function reconcileWatched(watched, rss, grid, today) {
  const { watched: withNew, added } = addFirstSeen(watched, [...rss, ...(grid ?? [])], today);
  if (!grid || grid.length < watched.length * 0.5) return { watched: withNew, added, removed: [] };
  const slugs = new Set(grid.map((f) => slugOf(f.link)).filter(Boolean));
  const keys = new Set(grid.map(tyKey));
  const removed = [];
  const kept = withNew.filter((w) => {
    if (w.dateSource !== "first-seen") return true;
    const s = slugOf(w.link ?? w.uri);
    if ((s && slugs.has(s)) || keys.has(tyKey(w))) return true;
    removed.push(w);
    return false;
  });
  return { watched: kept, added, removed };
}
