import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseViews, extractShorts, isOnNiche, scoreSearch, scoreChannel, rankTrends,
  researchTrends, rememberTrend,
} from "../fb/trends.mjs";

// ─── fixtures ────────────────────────────────────────────────────────────────
const lockup = (id, title, views, { noEndpoint = false } = {}) => ({
  entityId: `shorts-shelf-item-${id}`,
  ...(noEndpoint ? {} : { onTap: { innertubeCommand: { reelWatchEndpoint: { videoId: id } } } }),
  overlayMetadata: { primaryText: { content: title }, secondaryText: { content: views } },
});
const page = (lockups) =>
  `<script>var ytInitialData = ${JSON.stringify({
    contents: { a: lockups.map((l) => ({ shortsLockupViewModel: l })) },
  })};</script>`;

// ─── Task 1: pure functions ──────────────────────────────────────────────────
test("parseViews", () => {
  assert.equal(parseViews("1 view"), 1);
  assert.equal(parseViews("No views"), 0);
  assert.equal(parseViews("1,234 views"), 1234);
  assert.equal(parseViews("36K views"), 36000);
  assert.equal(parseViews("2.5K views"), 2500);
  assert.equal(parseViews("1.2M views"), 1200000);
  assert.equal(parseViews("1B views"), 1e9);
  assert.equal(parseViews(""), 0);
});

test("extractShorts returns [] without ytInitialData", () => {
  assert.deepEqual(extractShorts("<html>consent</html>"), []);
  assert.deepEqual(extractShorts("var ytInitialData = {broken;</script>"), []);
});

test("extractShorts reads nested lockups", () => {
  const html = `<script>var ytInitialData = ${JSON.stringify({
    a: { b: [{ shortsLockupViewModel: lockup("id1", "CSS grid trick", "45K views") }] },
    c: { d: { e: { shortsLockupViewModel: lockup("id2", "React tip", "1.2M views", { noEndpoint: true }) } } },
  })};</script>`;
  assert.deepEqual(extractShorts(html), [
    { id: "id1", title: "CSS grid trick", views: 45000 },
    { id: "id2", title: "React tip", views: 1200000 },
  ]);
});

test("isOnNiche", () => {
  for (const t of ["Positioning in CSS is too easy now", "React useRef vs useState", "JavaScript array trick", "Tailwind tip"])
    assert.equal(isOnNiche(t), true, t);
  for (const t of ["Front-end fast money with Adam Argyle", "My morning routine"])
    assert.equal(isOnNiche(t), false, t);
});

test("scoreSearch keeps proven on-niche Shorts", () => {
  const out = scoreSearch(
    [
      { id: "a", title: "CSS centering trick", views: 50000 },
      { id: "b", title: "CSS tiny", views: 500 },
      { id: "c", title: "My vlog", views: 900000 },
    ],
    { query: "css tricks", minViews: 20000 },
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].id, "a");
  assert.equal(out[0].source, "search");
  assert.equal(out[0].query, "css tricks");
  assert.equal(out[0].score, Math.log10(50000));
  assert.equal(out[0].url, "https://www.youtube.com/shorts/a");
});

test("scoreChannel keeps breakouts over the channel median", () => {
  const items = [1, 2, 3, 4].map((i) => ({ id: `n${i}`, title: `CSS tip ${i}`, views: 10000 }));
  items.push({ id: "hit", title: "CSS anchor positioning", views: 50000 });
  const out = scoreChannel(items, { channel: "@KevinPowell", minRatio: 3 });
  assert.equal(out.length, 1);
  assert.equal(out[0].id, "hit");
  assert.equal(out[0].ratio, 5);
  assert.equal(out[0].source, "channel");
  assert.equal(out[0].channel, "@KevinPowell");
  assert.equal(out[0].score, Math.log10(50000) + Math.log2(5));
  assert.deepEqual(scoreChannel(items.slice(0, 4), { channel: "@x", minRatio: 3 }), []);
});

test("rankTrends dedupes, drops used, sorts and limits", () => {
  const t = (id, score) => ({ id, title: id, views: 1, source: "search", score, url: "" });
  const out = rankTrends([t("a", 1), t("b", 5), t("a", 3), t("used", 9), t("c", 2)], { used: ["used"], limit: 2 });
  assert.deepEqual(out.map((x) => [x.id, x.score]), [["b", 5], ["a", 3]]);
});

// ─── Task 2: research, cache, used ids ───────────────────────────────────────
function harness(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "trends-"));
  const calls = [];
  const fetchHtml = async (url) => {
    calls.push(url);
    if (overrides.fail && url.includes(overrides.fail)) throw new Error("HTTP 404");
    if (overrides.empty) return "<html></html>";
    if (url.includes("/results")) return page([lockup("s1", "CSS grid trick", "300K views"), lockup("s2", "CSS low", "50 views")]);
    return page([
      ...[1, 2, 3, 4].map((i) => lockup(`${url.length}-${i}`, `React tip ${i}`, "10K views")),
      lockup(`hit-${url.split("@")[1]?.split("/")[0]}`, "React useEffect trap", "90K views"),
    ]);
  };
  const opts = {
    queries: ["css tricks"],
    channels: ["@KevinPowell", "@Fireship"],
    minViews: 20000,
    minRatio: 3,
    limit: 10,
    cacheFile: join(dir, "cache.json"),
    cacheHours: 12,
    usedFile: join(dir, "used.json"),
    fetchHtml,
    now: () => 1_000_000,
  };
  return { dir, calls, opts };
}

test("aggregates search and channel sources", async () => {
  const { opts } = harness();
  const r = await researchTrends(opts);
  assert.equal(r.fromCache, false);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(new Set(r.trends.map((t) => t.source)), new Set(["search", "channel"]));
  assert.ok(r.trends.some((t) => t.id === "s1"));
  assert.ok(!r.trends.some((t) => t.id === "s2"));
  for (let i = 1; i < r.trends.length; i++) assert.ok(r.trends[i - 1].score >= r.trends[i].score);
});

test("one failing source does not sink the run", async () => {
  const { opts } = harness({ fail: "@KevinPowell" });
  const r = await researchTrends(opts);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /KevinPowell/);
  assert.ok(r.trends.some((t) => t.id === "s1"));
  assert.ok(r.trends.some((t) => t.id === "hit-Fireship"));
});

test("fresh cache is reused", async () => {
  const { opts, calls } = harness();
  await researchTrends(opts);
  const n = calls.length;
  const r = await researchTrends(opts);
  assert.equal(calls.length, n);
  assert.equal(r.fromCache, true);
  assert.ok(r.trends.length > 0);
});

test("stale cache refetches", async () => {
  const { opts, calls } = harness();
  await researchTrends(opts);
  const n = calls.length;
  const r = await researchTrends({ ...opts, now: () => 1_000_000 + 13 * 3600_000 });
  assert.ok(calls.length > n);
  assert.equal(r.fromCache, false);
});

test("corrupt cache is ignored", async () => {
  const { opts, calls } = harness();
  writeFileSync(opts.cacheFile, "{not json");
  const r = await researchTrends(opts);
  assert.ok(calls.length > 0);
  assert.ok(r.trends.length > 0);
});

test("used ids are excluded, even from cache", async () => {
  const { opts } = harness();
  await researchTrends(opts); // fills cache
  rememberTrend("s1", opts.usedFile);
  const r = await researchTrends(opts);
  assert.equal(r.fromCache, true);
  assert.ok(!r.trends.some((t) => t.id === "s1"));
});

test("empty everywhere", async () => {
  const { opts } = harness({ empty: true });
  const r = await researchTrends(opts);
  assert.deepEqual(r.trends, []);
  assert.ok(r.errors.length > 0);
  assert.match(r.errors[0], /no Shorts parsed/);
});

// ─── final-review fixes ──────────────────────────────────────────────────────
test("malformed cache entries force a refetch", async () => {
  const { opts, calls } = harness();
  writeFileSync(opts.cacheFile, JSON.stringify({ at: 1_000_000, trends: [{}] }));
  const r = await researchTrends(opts);
  assert.ok(calls.length > 0);
  assert.equal(r.fromCache, false);
  assert.ok(r.trends.every((t) => typeof t.id === "string"));
});

test("cache from the future forces a refetch", async () => {
  const { opts, calls } = harness();
  await researchTrends({ ...opts, now: () => 9_000_000_000 });
  const n = calls.length;
  await researchTrends(opts); // now=1_000_000, cache.at is far in the future
  assert.ok(calls.length > n);
});
