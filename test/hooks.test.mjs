import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Keep the real topic history untouched.
process.env.FLOW_TOPIC_HISTORY = join(tmpdir(), `hooks-test-history-${process.pid}.json`);
const { pickPlan, buildMasterPrompt, readPlanMeta } = await import("../fb/hooks.mjs");

const t = {
  id: "abc123", title: "Positioning in CSS is too easy now", views: 45000,
  source: "channel", channel: "@KevinPowell", ratio: 4.2, score: 7, url: "https://www.youtube.com/shorts/abc123",
};
const s = { id: "zz9", title: "CSS grid trick", views: 1200000, source: "search", query: "css tricks", score: 6, url: "" };

beforeEach(() => {
  for (const k of ["FLOW_HOOK_MODE", "FLOW_HOOK", "FLOW_TOPIC", "FLOW_FORMAT"]) delete process.env[k];
});

test("trend mode picks trends", () => {
  const plan = pickPlan({ trends: [t] });
  assert.equal(plan.source, "trend");
  assert.equal(plan.format, null);
  assert.equal(plan.hook, null);
  assert.equal(plan.topic, null);
  assert.deepEqual(plan.trends, [t]);
});

test("trend mode falls back when empty", () => {
  const plan = pickPlan({ trends: [] });
  assert.ok(["bank", "generated"].includes(plan.source), plan.source);
  assert.equal(plan.fallback, true);
  const plan2 = pickPlan();
  assert.equal(plan2.fallback, true);
});

test("explicit bank mode ignores trends", () => {
  process.env.FLOW_HOOK_MODE = "bank";
  const plan = pickPlan({ trends: [t] });
  assert.equal(plan.source, "bank");
  assert.ok(!plan.fallback);
});

test("FLOW_TOPIC still wins", () => {
  process.env.FLOW_TOPIC = "x";
  const plan = pickPlan({ trends: [t] });
  assert.equal(plan.source, "forced");
  assert.equal(plan.topic, "x");
});

test("prompt carries trends", () => {
  const p = buildMasterPrompt({ ...pickPlan({ trends: [t, s] }), aspect: "9:16", delimiter: "|||" });
  assert.match(p, /PROVEN SHORTS IN THIS NICHE RIGHT NOW/);
  assert.ok(p.includes(t.title) && p.includes(s.title));
  assert.ok(p.includes("45K") && p.includes("1.2M"));
  assert.ok(p.includes("abc123") && p.includes("zz9"));
  assert.ok(p.includes("breakout: 4.2× @KevinPowell's median"));
  assert.ok(p.includes('search: "css tricks"'));
  assert.ok(p.includes("FORMAT: <one of: stop-doing, before-after, spot-the-bug, x-vs-y, hidden-gem, three-things>"));
  assert.ok(p.includes("INSPIRED_BY: <the video id of the Short you built on>"));
  assert.match(p, /^TOPIC:/m);
  // all six formats' roles are offered
  assert.ok(p.includes("Spot the bug") && p.includes("Three things") && p.includes("THE CHALLENGE"));
});

test("trend prompt with a forced format uses it", () => {
  process.env.FLOW_FORMAT = "x-vs-y";
  const plan = pickPlan({ trends: [t] });
  assert.equal(plan.format, "x-vs-y");
  const p = buildMasterPrompt({ ...plan, aspect: "9:16", delimiter: "|||" });
  assert.ok(p.includes("FORMAT: X vs Y"));
  assert.ok(!p.includes("FORMAT: <one of"));
});

test("prompt without trends is unchanged", () => {
  process.env.FLOW_HOOK_MODE = "bank";
  const p = buildMasterPrompt({ ...pickPlan(), aspect: "9:16", delimiter: "|||" });
  assert.ok(!p.includes("PROVEN SHORTS"));
  assert.ok(!p.includes("INSPIRED_BY"));
});

test("readPlanMeta tolerates bad FORMAT", () => {
  const pick = ({ topic, format, inspiredBy }) => ({ topic, format, inspiredBy });
  assert.deepEqual(pick(readPlanMeta("TOPIC: a\nFORMAT: banana\n", null)), { topic: "a", format: "stop-doing", inspiredBy: null });
  assert.deepEqual(pick(readPlanMeta("FORMAT: x-vs-y\nINSPIRED_BY: abc123", null)), { topic: null, format: "x-vs-y", inspiredBy: "abc123" });
  assert.equal(readPlanMeta("FORMAT: banana", "hidden-gem").format, "hidden-gem");
  assert.equal(readPlanMeta("INSPIRED_BY: https://www.youtube.com/shorts/abc123", null).inspiredBy, "abc123");
});

// ─── final-review fixes ──────────────────────────────────────────────────────
test("readPlanMeta strips only plan fields and never eats caption text", () => {
  const raw =
    "TITLE: Stop Hand-Formatting Dates VOICEOVER: Use Intl.DateTimeFormat: one line. " +
    "DESCRIPTION: Still writing date helpers? ⚡ Intl.DateTimeFormat: one line ⚡ Pick a date format: ISO or locale " +
    "Which format do you use? #css #js TAGS: a, b TOPIC: Intl dates FORMAT: before-after INSPIRED_BY: 4CYkhXIDxeQ";
  const r = readPlanMeta(raw, null, ["4CYkhXIDxeQ"]);
  assert.equal(r.format, "before-after");
  assert.equal(r.inspiredBy, "4CYkhXIDxeQ");
  assert.ok(r.meta.includes("Intl.DateTimeFormat: one line ⚡ Pick a date format: ISO or locale Which format do you use? #css #js"));
  assert.ok(r.meta.includes("Use Intl.DateTimeFormat: one line."));
  assert.ok(!/FORMAT: before-after|INSPIRED_BY/.test(r.meta));
});

test("readPlanMeta accepts a format display name", () => {
  assert.equal(readPlanMeta("TOPIC: a FORMAT: Before vs after", null).format, "before-after");
});

test("readPlanMeta matches INSPIRED_BY against known trend ids", () => {
  const ids = ["4CYkhXIDxeQ", "l-6D5v0k8jo"];
  assert.equal(readPlanMeta("INSPIRED_BY: 4CYkhXIDxeQ (CSS has())", null, ids).inspiredBy, "4CYkhXIDxeQ");
  assert.equal(readPlanMeta("INSPIRED_BY: unknown", null, ids).inspiredBy, null);
  assert.equal(readPlanMeta("INSPIRED_BY: https://www.youtube.com/shorts/l-6D5v0k8jo", null, ids).inspiredBy, "l-6D5v0k8jo");
});

test("readPlanMeta does not read past an empty field", () => {
  assert.equal(readPlanMeta("TOPIC:\nFORMAT: x-vs-y", null).topic, null);
});

test("prompt tolerates a channel trend without ratio", () => {
  const bad = { id: "q1", title: "CSS thing", views: 30000, source: "channel", channel: "@x", score: 5, url: "" };
  assert.doesNotThrow(() => buildMasterPrompt({ ...pickPlan({ trends: [bad] }), aspect: "9:16", delimiter: "|||" }));
});

test("prompt timing follows the clip length (Veo 3.1 Lite = 8 s)", () => {
  const p8 = buildMasterPrompt({ ...pickPlan(), aspect: "9:16", delimiter: "|||", clipSeconds: 8 });
  assert.match(p8, /24-second Facebook Reel as THREE consecutive 8-second segments \(0-8s, 8-16s, 16-24s\)/);
  assert.match(p8, /- Exactly 8 seconds/);
  assert.match(p8, /VOICEOVER: 45-51 words/);
  assert.doesNotMatch(p8, /10-second|Exactly 10 seconds/);

  // Default stays the 10 s / 30 s Reel with the original 58-64 word target.
  const p10 = buildMasterPrompt({ ...pickPlan(), aspect: "9:16", delimiter: "|||" });
  assert.match(p10, /30-second Facebook Reel as THREE consecutive 10-second segments/);
  assert.match(p10, /VOICEOVER: 58-64 words/);
});

test("4 × 8 s Reel: four segments, four slots, four roles, ~32 s voiceover", () => {
  process.env.FLOW_FORMAT = "three-things";
  const p = buildMasterPrompt({ ...pickPlan(), aspect: "9:16", delimiter: "|||", clipSeconds: 8, segmentCount: 4 });
  assert.match(p, /32-second Facebook Reel as FOUR consecutive 8-second segments \(0-8s, 8-16s, 16-24s, 24-32s\)/);
  assert.match(p, /<segment 1 prompt> \|\|\| <segment 2 prompt> \|\|\| <segment 3 prompt> \|\|\| <segment 4 prompt>/);
  assert.match(p, /- Segment 4 — THE PICK/);
  assert.match(p, /Segment 4 must end on a beat/);
  assert.match(p, /VOICEOVER: 63-69 words/);
});

test("every format has four roles for 4-clip Reels", async () => {
  const { FORMATS, segmentRoles } = await import("../fb/hooks.mjs");
  for (const [key, f] of Object.entries(FORMATS)) {
    assert.equal(segmentRoles(f, 4).length, 4, key);
    assert.equal(segmentRoles(f, 3).length, 3, key);
  }
});
