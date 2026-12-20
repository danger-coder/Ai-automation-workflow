/**
 * fb/caption.mjs
 * ─────────────────────────────────────────────────────────────
 * Builds the Reel caption from the SAME metadata the video was made from.
 *
 * The video stage already writes flow-metadata.txt with TITLE / VOICEOVER /
 * DESCRIPTION / TAGS, and its DESCRIPTION field is already specified as a
 * Facebook caption — a relatable opening line, ⚡ bullets, an engagement
 * prompt, then hashtags. So the primary path here is to USE it rather than
 * invent a second, competing caption that says something slightly different
 * from the video the viewer just watched.
 *
 * The builder only steps in when that field is missing or malformed.
 * ─────────────────────────────────────────────────────────────
 */

import { existsSync, readFileSync } from "fs";

// End-of-INPUT is (?![\s\S]), not $: under the "m" flag $ matches at every
// line end, which cut multi-line fields (DESCRIPTION's bullets and hashtags)
// off after their first line.
const FIELD = (name) => new RegExp(`^${name}:\\s*([\\s\\S]*?)(?=^[A-Z]{3,}:|(?![\\s\\S]))`, "mi");

/** Parses the TITLE / VOICEOVER / DESCRIPTION / TAGS block written by STEP 1. */
export function readVideoMeta(metaFile) {
  if (!metaFile || !existsSync(metaFile)) {
    return { ok: false, why: `${metaFile || "(no path)"} not found`, title: null, description: null, tags: [] };
  }

  const raw = readFileSync(metaFile, "utf8");
  const grab = (name) => {
    const m = raw.match(FIELD(name));
    return m ? m[1].trim() : null;
  };

  const tagsRaw = grab("TAGS");

  return {
    ok: true,
    title: grab("TITLE"),
    voiceover: grab("VOICEOVER"),
    description: grab("DESCRIPTION"),
    tags: tagsRaw
      ? tagsRaw.split(",").map((t) => t.trim()).filter(Boolean)
      : [],
  };
}

/** "React hooks" → "#ReactHooks" */
const toHashtag = (tag) =>
  "#" + tag.split(/\s+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join("").replace(/[^A-Za-z0-9]/g, "");

const FALLBACK_HASHTAGS = ["#Frontend", "#WebDevelopment", "#CodingTips"];

/**
 * Picks a small, non-spammy hashtag set. Deliberately capped: Facebook's own
 * guidance and every engagement study point the same way, and a wall of tags
 * reads as spam to the audience this Page is for.
 */
function hashtagsFrom(tags, limit = 6) {
  const picked = [];
  for (const tag of tags) {
    // Multi-word long-tail tags ("React useEffect dependencies") make terrible
    // hashtags; keep the short, recognisable ones.
    if (tag.split(/\s+/).length > 2) continue;
    const h = toHashtag(tag);
    if (h.length > 2 && !picked.includes(h)) picked.push(h);
    if (picked.length >= limit) break;
  }
  while (picked.length < 3 && FALLBACK_HASHTAGS.length) {
    const next = FALLBACK_HASHTAGS.find((h) => !picked.includes(h));
    if (!next) break;
    picked.push(next);
  }
  return picked.slice(0, limit);
}

const MAX_CAPTION = 1_800; // Facebook allows more; long captions get collapsed.

/**
 * Returns { caption, source } where source explains which path produced it —
 * worth logging, because "the caption came from the metadata file" and "the
 * caption was synthesised because the metadata was missing" are very different
 * situations when you are reviewing what went out.
 */
export function buildReelCaption({ meta, topic, title = null }) {
  const description = meta?.description?.trim();

  // ── primary: the caption the video stage already wrote ──
  if (description && description.length > 40) {
    let caption = reflowDescription(description);

    // Guarantee at least a few hashtags without duplicating existing ones.
    if (!/#\w/.test(caption)) {
      const tags = hashtagsFrom(meta.tags || []);
      if (tags.length) caption += `\n\n${tags.join(" ")}`;
    }

    return { caption: trim(caption), source: "flow-metadata DESCRIPTION" };
  }

  // ── fallback: build one from whatever else survived ──
  const hook = (title || meta?.title || "").trim() || hookFromTopic(topic);
  const subject = (topic || "").trim();

  const lines = [];
  if (hook) lines.push(hook, "");

  if (subject) {
    lines.push(`This one is about ${subject}.`, "");
  } else {
    lines.push("A short frontend fix worth knowing.", "");
  }

  lines.push("Follow the page for more useful frontend and web-development content.");

  const tags = hashtagsFrom(meta?.tags || []);
  if (tags.length) lines.push("", tags.join(" "));

  return {
    caption: trim(lines.join("\n")),
    source: description ? "synthesised (DESCRIPTION too short)" : "synthesised (no DESCRIPTION in metadata)",
  };
}

/**
 * Puts the DESCRIPTION field back into shape for a Facebook caption.
 *
 * ChatGPT's reply is read out of the DOM with innerText, which collapses the
 * whole field onto one line — so the \u26a1 bullets the prompt asked for arrive
 * inline and the hashtags are glued to the last sentence. Posted as-is it is
 * one dense paragraph. This restores the structure the prompt intended:
 * hook, bullets on their own lines, engagement prompt, hashtags last.
 */
function reflowDescription(description) {
  let text = description.replace(/\s+/g, " ").trim();

  // Pull the trailing hashtag run onto its own line.
  let hashtagLine = "";
  const tagMatch = text.match(/((?:#[A-Za-z0-9_]+\s*)+)$/);
  if (tagMatch) {
    hashtagLine = tagMatch[1].trim().replace(/\s+/g, " ");
    text = text.slice(0, tagMatch.index).trim();
  }

  const parts = text.split(/\s*\u26a1\s*/).map((p) => p.trim()).filter(Boolean);
  const hook = parts.shift() || "";

  // The engagement prompt ends up welded to the final bullet; split it off so
  // it reads as the call to action it is.
  let cta = "";
  if (parts.length > 0) {
    const last = parts[parts.length - 1];
    const ctaMatch = last.match(
      /\s*((?:Save this|Tag a dev[^.?!]*|Follow[^.?!]*|Comment[^.?!]*|Which[^?]*\?|Try it[^.?!]*)[.!?]?)\s*$/i
    );
    if (ctaMatch) {
      cta = ctaMatch[1].trim();
      const remainder = last.slice(0, ctaMatch.index).trim();
      if (remainder) parts[parts.length - 1] = remainder;
      else parts.pop();
    }
  }

  const lines = [];
  if (hook) lines.push(hook);
  if (parts.length) lines.push("", ...parts.map((p) => `\u26a1 ${p}`));
  if (cta) lines.push("", cta);
  if (hashtagLine) lines.push("", hashtagLine);

  return lines.join("\n");
}

function hookFromTopic(topic) {
  if (!topic) return "A frontend fix worth knowing ⚡";
  const cleaned = String(topic).replace(/^(an?|the)\s+/i, "");
  return `${cleaned.charAt(0).toUpperCase()}${cleaned.slice(1)} ⚡`;
}

function trim(caption) {
  const collapsed = caption.replace(/\n{4,}/g, "\n\n\n").trim();
  if (collapsed.length <= MAX_CAPTION) return collapsed;
  return collapsed.slice(0, MAX_CAPTION - 1).replace(/\s+\S*$/, "") + "…";
}
