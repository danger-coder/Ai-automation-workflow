/**
 * fb/tipgen.mjs
 * ─────────────────────────────────────────────────────────────
 * Generates a FRESH frontend tip through the ChatGPT session the pipeline
 * already holds, so the page never runs out of material.
 *
 * The curated bank in tips.mjs is 46 entries — about six weeks at one a day —
 * after which it starts repeating. This removes that ceiling.
 *
 * Two things are guarded carefully:
 *
 *  1. HALLUCINATED APIs. A made-up method posted as a "tip" to 4.5K developers
 *     is worse than posting nothing, so the prompt demands a real, shipped API
 *     and the result is checked against a deny-list of things models invent,
 *     plus a shape check. Anything suspicious falls back to the bank.
 *
 *  2. CARD LEGIBILITY. The card renders at 1080x1080; long lines shrink to
 *     unreadable. Snippets over ~52 characters or 6 lines are rejected.
 *
 * ChatGPT's reply is read via innerText, which COLLAPSES newlines — the same
 * problem that flattened the DESCRIPTION field — so code lines are requested
 * as a literal "\\n" sequence and expanded here.
 * ─────────────────────────────────────────────────────────────
 */

import { log, warn, ok, sleep } from "./log.mjs";
import { askChatGPT } from "./chatgpt.mjs";

const TAG = "TIP";

const AREAS = [
  "JavaScript", "CSS", "HTML", "React", "Next.js", "Performance",
  "Accessibility", "Browser APIs", "DOM", "Git", "Debugging", "TypeScript",
];

// Things language models reliably invent. Not exhaustive — a shape check and
// the human review of the first few runs matter more — but it catches the
// common fabrications.
const SUSPICIOUS = [
  /Array\.prototype\.(unique|shuffle|sum|last)\b/i,
  /Object\.(mapValues|filter|deepMerge)\b/i,
  /String\.prototype\.(reverse|titleCase)\b/i,
  /document\.(getElementsByClass|querySelectorAllDeep)\b/i,
  /\bCSS\.(when|unless)\b/i,
  /use(Fetch|Debounce|LocalStorage)\s*\(/i,   // React hooks that are libraries, not built-ins
];

const MAX_LINE = 52;
const MAX_LINES = 6;

function buildPrompt(avoid) {
  return (
    "You write one short, genuinely useful frontend development tip for a Facebook page " +
    "followed by 4,500 working frontend developers.\n\n" +
    "HARD RULES:\n" +
    "- The API, syntax or technique MUST be real and shipped in browsers or the named framework. " +
    "Never invent a method. If unsure, pick something more basic that you are certain about.\n" +
    "- It must be a practical fix a developer hits in real work, not trivia.\n" +
    `- Each code line must be UNDER ${MAX_LINE} characters and there must be at most ${MAX_LINES} lines per snippet.\n` +
    "- Separate code lines with the two characters \\n (backslash then n), never a real line break.\n" +
    "- LABEL must be at most 16 characters — a token like ?. or clamp() or :has() or AbortController.\n" +
    (avoid.length
      ? `\nDO NOT repeat or closely resemble any of these recent topics:\n${avoid.map((t) => `- ${t}`).join("\n")}\n`
      : "") +
    `\nPick AREA from exactly this list: ${AREAS.join(", ")}\n\n` +
    "Reply with EXACTLY this block and nothing else:\n\n" +
    "<TIP>\n" +
    "AREA: one of the listed areas\n" +
    "TITLE: <Area> Tip: Short Name (max 6 words)\n" +
    "LABEL: tiny token, max 12 chars\n" +
    "BEFORE: the wrong or verbose code, lines joined with \\n (omit if the tip has no 'before')\n" +
    "AFTER: the better code, lines joined with \\n\n" +
    "WHY: one sentence on the payoff, max 22 words, plain prose\n" +
    "TAGS: 3 short comma-separated tags, no # symbols\n" +
    "</TIP>"
  );
}

const slug = (s) =>
  String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);

function parseTip(raw) {
  const block = raw.match(/<TIP>([\s\S]*?)<\/TIP>/i);
  const body = block ? block[1] : raw;

  // innerText collapses the block onto one line, so put each field back first.
  const normalised = body
    .replace(/\s*(AREA|TITLE|LABEL|BEFORE|AFTER|WHY|TAGS):\s*/gi, (m, k) => `\n${k.toUpperCase()}: `)
    .trim();

  const field = (name) => {
    const m = normalised.match(new RegExp(`^${name}:\\s*([\\s\\S]*?)(?=^[A-Z]{3,}:|$)`, "mi"));
    return m ? m[1].trim() : null;
  };

  const expand = (v) => (v ? v.replace(/\\n/g, "\n").trim() : null);

  return {
    area: field("AREA"),
    title: field("TITLE"),
    label: field("LABEL"),
    bad: expand(field("BEFORE")),
    good: expand(field("AFTER")),
    why: field("WHY"),
    tags: (field("TAGS") || "").split(",").map((t) => t.trim().replace(/^#/, "")).filter(Boolean),
  };
}

/** Rejects anything that would render badly or read as invented. */
function validateTip(t) {
  const problems = [];

  if (!t.title || t.title.length > 70) problems.push("title missing or too long");
  if (!t.good) problems.push("no AFTER snippet");
  if (!t.why || t.why.split(/\s+/).length > 30) problems.push("why missing or too long");
  // 18 is what the card's label chip can render without crowding the area tag
  // beside it; the prompt asks for 16 so there is headroom.
  if (!t.label || t.label.length > 18) problems.push(`label missing or too long ("${t.label}")`);
  if (!t.area || !AREAS.some((a) => a.toLowerCase() === t.area.toLowerCase())) {
    problems.push(`area "${t.area}" not in the allowed list`);
  }

  for (const [name, code] of [["BEFORE", t.bad], ["AFTER", t.good]]) {
    if (!code) continue;
    const lines = code.split("\n");
    if (lines.length > MAX_LINES) problems.push(`${name} has ${lines.length} lines (max ${MAX_LINES})`);
    const longest = Math.max(...lines.map((l) => l.length));
    if (longest > MAX_LINE + 12) problems.push(`${name} has a ${longest}-char line (max ~${MAX_LINE})`);
  }

  const allCode = `${t.bad || ""}\n${t.good || ""}`;
  for (const re of SUSPICIOUS) {
    if (re.test(allCode)) problems.push(`code matches a known-invented pattern (${re})`);
  }

  return problems;
}

/**
 * Asks ChatGPT for a fresh tip. Returns a tip object shaped exactly like the
 * bank's entries, so tips.mjs, the card renderer and the caption builder all
 * work on it unchanged.
 */
export async function generateTipWithChatGPT(page, { avoid = [], timeoutMs = 120_000 } = {}) {
  log(TAG, "Asking ChatGPT for a fresh frontend tip …");

  let raw = "";
  try {
    raw = await askChatGPT(page, buildPrompt(avoid), { startTimeoutMs: 30_000, finishTimeoutMs: timeoutMs });
  } catch (err) {
    const why = err.message.split("\n")[0];
    return { ok: false, why: /waiting for locator/i.test(why) ? "ChatGPT composer not available (signed out?)" : why };
  }

  if (!raw) return { ok: false, why: "could not read ChatGPT's reply" };

  const parsed = parseTip(raw);
  const problems = validateTip(parsed);

  if (problems.length > 0) {
    warn(TAG, `Generated tip rejected: ${problems.join("; ")}`);
    return { ok: false, why: problems.join("; "), parsed };
  }

  const tip = {
    id: `gen-${slug(parsed.title.replace(/^[^:]*Tip:\s*/i, "") || parsed.label)}`,
    area: AREAS.find((a) => a.toLowerCase() === parsed.area.toLowerCase()),
    title: parsed.title,
    topic: parsed.title.replace(/^[^:]*Tip:\s*/i, "").trim(),
    label: parsed.label,
    bad: parsed.bad || null,
    good: parsed.good,
    why: parsed.why,
    visual: parsed.topic || parsed.title,
    tags: parsed.tags.length ? parsed.tags : ["Frontend", "WebDev", "CodingTips"],
    generated: true,
  };

  ok(TAG, `Generated: ${tip.area} — ${tip.title}`);
  return { ok: true, tip };
}
