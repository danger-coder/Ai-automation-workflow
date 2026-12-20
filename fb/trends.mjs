/**
 * fb/trends.mjs
 * ─────────────────────────────────────────────────────────────
 * Research which frontend Shorts are performing BEFORE a Reel is planned, so
 * the pipeline builds on topics viewers already watch instead of random ones.
 *
 * Two signals, both read from the `ytInitialData` JSON that YouTube embeds in
 * its pages (plain fetch — no browser, no API key):
 *
 *   search   – an unfiltered Shorts search per niche query, keeping Shorts with
 *              at least FLOW_TREND_MIN_VIEWS views: PROVEN topics.
 *   channel  – a competitor's Shorts tab (newest first), keeping Shorts with at
 *              least FLOW_TREND_MIN_RATIO× that channel's median views among
 *              its latest uploads: RECENT BREAKOUTS.
 *
 * WHY NOT "VIEWS PER DAY": Shorts lockups carry a title and a view count but
 * no upload date, and YouTube's date filters ("this month", "this year") return
 * mostly 1–200-view uploads — search is freshness-biased. Proven + breakout is
 * the honest signal the pages actually give.
 *
 * Run `npm run trends` to see what the pipeline would be fed.
 * ─────────────────────────────────────────────────────────────
 */

import { readFileSync, writeFileSync } from "fs";
import { fileURLToPath } from "url";
import { resolve } from "path";

const list = (v, dflt) =>
  (v ? v.split(",") : dflt).map((x) => x.trim()).filter(Boolean);

export function trendConfig() {
  return {
    queries: list(process.env.FLOW_TREND_QUERIES, ["css tricks", "javascript tips", "react tips", "html css", "frontend tips"]),
    channels: list(process.env.FLOW_TREND_CHANNELS, ["@Fireship", "@WebDevSimplified", "@KevinPowell", "@coding2go", "@Hyperplexed"])
      .map((h) => (h.startsWith("@") ? h : `@${h}`)),
    minViews: Number(process.env.FLOW_TREND_MIN_VIEWS || 20000),
    minRatio: Number(process.env.FLOW_TREND_MIN_RATIO || 3),
    limit: Number(process.env.FLOW_TREND_LIMIT || 10),
  };
}

const cacheFileDefault = () => process.env.FLOW_TREND_CACHE || "./.trend-cache.json";
const usedFileDefault = () => process.env.FLOW_TREND_USED || "./.trend-used.json";
const cacheHoursDefault = () => Number(process.env.FLOW_TREND_CACHE_HOURS || 12);

// ─── parsing ─────────────────────────────────────────────────────────────────

/** "36K views" → 36000, "1,234 views" → 1234, "No views" → 0. */
export function parseViews(text) {
  const m = String(text || "").replace(/,/g, "").match(/([\d.]+)\s*([KMB])?/i);
  if (!m) return 0;
  const mult = { K: 1e3, M: 1e6, B: 1e9 }[(m[2] || "").toUpperCase()] || 1;
  return Math.round(parseFloat(m[1]) * mult);
}

/** Every Short lockup on a search or channel-Shorts page, in document order. */
export function extractShorts(html) {
  const m = String(html || "").match(/var ytInitialData = (\{.*?\});<\/script>/s);
  if (!m) return [];
  let data;
  try {
    data = JSON.parse(m[1]);
  } catch {
    return [];
  }
  const out = [];
  (function walk(o) {
    if (Array.isArray(o)) return o.forEach(walk);
    if (!o || typeof o !== "object") return;
    for (const [k, v] of Object.entries(o)) {
      if (k === "shortsLockupViewModel" && v) {
        const id =
          v.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId ||
          String(v.entityId || "").replace(/^shorts-shelf-item-/, "");
        const title = v.overlayMetadata?.primaryText?.content?.trim();
        if (id && title) out.push({ id, title, views: parseViews(v.overlayMetadata?.secondaryText?.content) });
      } else {
        walk(v);
      }
    }
  })(data);
  return out;
}

// Bare "front-end" is NOT enough: channel shorts like "Front-end fast money"
// are entertainment, not a teachable fix.
const NICHE = new RegExp(
  "\\b(css|html|javascript|js|typescript|react|next\\.?js|vue|svelte|tailwind|frontend|front-end dev\\w*|" +
    "web ?dev\\w*|flexbox|grid|dom|browser|usestate|useeffect|useref|hooks?|array|promise|async|api|" +
    "selector|animation)\\b",
  "i",
);
export const isOnNiche = (title) => NICHE.test(title || "");

// ─── scoring ─────────────────────────────────────────────────────────────────
const url = (id) => `https://www.youtube.com/shorts/${id}`;

export function scoreSearch(items, { query, minViews }) {
  return items
    .filter((i) => i.views >= minViews && isOnNiche(i.title))
    .map((i) => ({ ...i, source: "search", query, score: Math.log10(i.views), url: url(i.id) }));
}

export function scoreChannel(items, { channel, minRatio }) {
  if (items.length < 5) return []; // a median of a handful of uploads means nothing
  const sorted = items.map((i) => i.views).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  if (median <= 0) return [];
  return items
    .map((i) => ({ ...i, ratio: i.views / median }))
    .filter((i) => i.ratio >= minRatio && isOnNiche(i.title))
    .map((i) => ({ ...i, source: "channel", channel, score: Math.log10(i.views) + Math.log2(i.ratio), url: url(i.id) }));
}

export function rankTrends(trends, { used = [], limit = Infinity } = {}) {
  const best = new Map();
  for (const t of trends) if (!best.has(t.id) || best.get(t.id).score < t.score) best.set(t.id, t);
  const skip = new Set(used);
  return [...best.values()].filter((t) => !skip.has(t.id)).sort((a, b) => b.score - a.score).slice(0, limit);
}

// ─── used source videos ──────────────────────────────────────────────────────
function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

const readUsed = (file) => {
  const v = readJson(file, []);
  return Array.isArray(v) ? v : [];
};

/** Records the Short a Reel was built on, so it is never used twice. */
export function rememberTrend(id, usedFile = usedFileDefault()) {
  const next = [id, ...readUsed(usedFile).filter((x) => x !== id)].slice(0, 50);
  try {
    writeFileSync(usedFile, JSON.stringify(next, null, 2) + "\n", "utf8");
  } catch {
    /* non-fatal — worst case the same source Short is offered again */
  }
}

// ─── fetching ────────────────────────────────────────────────────────────────
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";

async function defaultFetchHtml(target) {
  const res = await fetch(target, {
    headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// A hand-edited or older-schema cache must not reach the prompt builder.
const finite = (n) => typeof n === "number" && Number.isFinite(n);
const validTrend = (t) =>
  t && typeof t.id === "string" && typeof t.title === "string" && finite(t.views) && finite(t.score) &&
  (t.source === "search" || (t.source === "channel" && finite(t.ratio)));

// sp=EgIQCQ== is YouTube's "Type: Shorts" search filter.
const searchUrl = (q) => `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}&sp=EgIQCQ%253D%253D`;
const channelUrl = (h) => `https://www.youtube.com/${h}/shorts`;

/**
 * Researches what is performing in the niche right now.
 * Never throws for a source failure — failures are collected in `errors` so a
 * single blocked channel cannot sink a run.
 */
export async function researchTrends(opts = {}) {
  const cfg = trendConfig();
  const {
    queries = cfg.queries,
    channels = cfg.channels,
    minViews = cfg.minViews,
    minRatio = cfg.minRatio,
    limit = cfg.limit,
    cacheFile = cacheFileDefault(),
    cacheHours = cacheHoursDefault(),
    usedFile = usedFileDefault(),
    fetchHtml = defaultFetchHtml,
    now = Date.now,
  } = opts;
  const used = readUsed(usedFile);

  // The cache stores the ranking BEFORE the used-ids filter, so a Short used
  // after the cache was written is still excluded on the next read.
  const cached = readJson(cacheFile, null);
  const age = cached && typeof cached.at === "number" ? now() - cached.at : -1;
  if (cached && Array.isArray(cached.trends) && cached.trends.every(validTrend) &&
      age >= 0 && age < cacheHours * 3600_000) {
    return { trends: rankTrends(cached.trends, { used, limit }), errors: [], fromCache: true };
  }

  const all = [];
  const errors = [];
  const sources = [
    ...queries.map((q) => ({ label: `search "${q}"`, target: searchUrl(q), score: (items) => scoreSearch(items, { query: q, minViews }) })),
    ...channels.map((h) => ({ label: h, target: channelUrl(h), score: (items) => scoreChannel(items, { channel: h, minRatio }) })),
  ];
  for (const s of sources) {
    try {
      const items = extractShorts(await fetchHtml(s.target));
      if (items.length === 0) errors.push(`${s.label}: no Shorts parsed (page changed or blocked?)`);
      else all.push(...s.score(items));
    } catch (e) {
      errors.push(`${s.label}: ${e.message}`);
    }
  }

  const ranked = rankTrends(all);
  if (ranked.length > 0) {
    try {
      writeFileSync(cacheFile, JSON.stringify({ at: now(), trends: ranked }, null, 2) + "\n", "utf8");
    } catch {
      /* non-fatal — next run just fetches again */
    }
  }
  return { trends: rankTrends(ranked, { used, limit }), errors, fromCache: false };
}

// ─── CLI: npm run trends ─────────────────────────────────────────────────────
const fmt = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n));
export { fmt as formatViews };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await import("./config.mjs"); // loads .env (FLOW_TREND_* overrides)
  const cfg = trendConfig();
  console.log(`Researching ${cfg.queries.length} queries + ${cfg.channels.length} channels …\n`);
  const { trends, errors, fromCache } = await researchTrends();
  if (fromCache) console.log("(from cache — delete .trend-cache.json to refetch)\n");
  for (const t of trends) {
    const why = t.source === "search" ? `search "${t.query}"` : `${t.channel} ${t.ratio.toFixed(1)}×`;
    console.log(`${t.score.toFixed(2).padStart(5)}  ${fmt(t.views).padStart(6)}  ${why.padEnd(26)}  ${t.title}  ${t.url}`);
  }
  for (const e of errors) console.log(`⚠ ${e}`);
  if (trends.length === 0) {
    console.log("\n✖ No trending Shorts found.");
    process.exit(1);
  }
}
