/**
 * fb/verify.mjs
 * ─────────────────────────────────────────────────────────────
 * Confirms that something actually got published, and recovers its permalink.
 *
 * With the Graph API a publish returns {"id": …} and you are done. Driving the
 * browser there is no such receipt, so this does the next best thing: snapshot
 * the Page's most recent item ids BEFORE publishing, then poll afterwards for
 * an id that was not there before. A new id at the top is proof; anything less
 * is reported honestly as unconfirmed rather than dressed up as success.
 * ─────────────────────────────────────────────────────────────
 */

import { CONFIG, pageTab } from "./config.mjs";
import { log, warn, sleep } from "./log.mjs";

const TAG = "FACEBOOK";

// Reel and post permalinks both come in several shapes depending on which
// surface rendered the link, so every known shape is matched.
const ID_PATTERNS = {
  reel: [
    /\/reel\/(\d{6,})/,
    /\/videos\/(\d{6,})/,
    /video_id=(\d{6,})/,
  ],
  post: [
    /\/posts\/([A-Za-z0-9._-]{6,})/,
    /story_fbid=(\d{6,})/,
    /\/photos?\/(?:a\.\d+\/)?(\d{6,})/,
    /fbid=(\d{6,})/,
    /\/permalink\/(\d{6,})/,
  ],
};

/**
 * A clean permalink for `href`. Dropping the whole query string is right for
 * /reel/<id>/ but turned photo.php?fbid=<id> into a bare
 * https://www.facebook.com/photo.php that opens nothing — the id lives in the
 * query there, so it is kept and only the tracking parameters go.
 */
function permalink(href, id) {
  try {
    const u = new URL(href);
    if (/\/(photo|permalink|story)\.php$/.test(u.pathname)) {
      const keep = new URLSearchParams();
      for (const k of ["fbid", "story_fbid", "id", "set"]) {
        if (u.searchParams.has(k)) keep.set(k, u.searchParams.get(k));
      }
      if (!keep.has("fbid") && !keep.has("story_fbid")) keep.set("fbid", id);
      return `${u.origin}${u.pathname}?${keep}`;
    }
    return `${u.origin}${u.pathname}`;
  } catch {
    return href.split("?")[0];
  }
}

/**
 * All hrefs on the current page that look like items of `kind`.
 *
 * Scoped to the Page's own content region where one can be identified. A Page
 * timeline also renders suggested and friends' reels, and treating any
 * /reel/<id> on the document as "ours" is how a stranger's reel got recorded
 * as a successful publish.
 */
async function collectItems(page, kind) {
  const hrefs = await page
    .evaluate(() => {
      // Prefer the main content column; fall back to the document.
      const scope =
        document.querySelector('[role="main"]') ||
        document.querySelector("#content") ||
        document;
      return [...scope.querySelectorAll("a[href]")].map((a) => a.href).slice(0, 600);
    })
    .catch(() => []);

  const found = new Map();
  for (const href of hrefs) {
    for (const pattern of ID_PATTERNS[kind]) {
      const m = pattern.exec(href);
      if (m) {
        // First sighting wins: the DOM lists newest first.
        if (!found.has(m[1])) found.set(m[1], permalink(href, m[1]));
        break;
      }
    }
  }
  return found;
}

/** Where to look for recently published items of each kind. */
function surfacesFor(kind) {
  const base = CONFIG.pageUrl;
  if (!base) return [];
  // Order matters: the first surface that yields ANY item wins, so the most
  // reliably scrapeable one must come first. For posts that is the PHOTOS tab —
  // tip posts are photo posts, and Facebook renders the Page timeline and the
  // /posts/ listing as near-empty shells to a scripted session (measured: 249
  // characters of body text, no post links). Leading with `base` therefore
  // latched onto a surface where a freshly published post can never be seen,
  // and tip posts were reported UNCONFIRMED despite publishing correctly.
  return kind === "reel"
    ? [pageTab(base, "reels", "reels_tab"), pageTab(base, "videos", "videos"), base]
    : [pageTab(base, "photos", "photos"), base, pageTab(base, "posts", "grid")];
}

/**
 * Records what is already on the Page, so a later poll can tell new from old.
 * Best-effort by design: failing to snapshot must not stop a publish, it only
 * downgrades the confidence of the confirmation afterwards.
 */
export async function snapshotRecent(page, kind) {
  const seen = new Set();
  let surfaceUsed = null;

  for (const url of surfacesFor(kind)) {
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: CONFIG.navTimeoutMs });
      // The photos grid lazy-renders; 4 s was short enough to read as empty.
      await sleep(9_000);
      const items = await collectItems(page, kind);
      if (items.size > 0) {
        for (const id of items.keys()) seen.add(id);
        surfaceUsed = url;
        break;
      }
      // An empty Page is legitimate — record the surface and stop looking.
      if (!surfaceUsed) surfaceUsed = url;
    } catch {
      /* try the next surface */
    }
  }

  log(TAG, `Baseline: ${seen.size} existing ${kind}(s)${surfaceUsed ? ` via ${surfaceUsed}` : " (no surface reachable)"}.`);
  return { ids: seen, surface: surfaceUsed };
}

/**
 * Polls for an item that was not in the baseline.
 * Reels in particular are not instantly queryable — Facebook transcodes first —
 * so this keeps looking for a while before giving up.
 */
export async function waitForNewItem(page, kind, baseline, { timeoutMs = 180_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const surfaces = baseline.surface ? [baseline.surface, ...surfacesFor(kind)] : surfacesFor(kind);

  if (surfaces.length === 0) {
    return { found: false, why: "FB_PAGE_URL is not set, so there is nowhere to look" };
  }

  let round = 0;
  while (Date.now() < deadline) {
    round++;
    for (const url of [...new Set(surfaces)]) {
      try {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: CONFIG.navTimeoutMs });
        await sleep(4_000);

        const items = await collectItems(page, kind);
        for (const [id, href] of items) {
          if (!baseline.ids.has(id)) {
            log(TAG, `New ${kind} detected: ${id}`);
            return { found: true, id, url: href, surface: url };
          }
        }
      } catch {
        /* next surface */
      }
    }

    const left = Math.round((deadline - Date.now()) / 1000);
    if (left <= 0) break;
    log(TAG, `No new ${kind} visible yet (round ${round}) — ${left}s left. Facebook may still be processing.`);
    await sleep(Math.min(20_000, Math.max(5_000, left * 1_000)));
  }

  return {
    found: false,
    why: `no new ${kind} appeared on the Page within ${Math.round(timeoutMs / 1000)}s`,
  };
}

/**
 * Opens a candidate permalink and confirms the Page actually authored it.
 *
 * This is the check that turns "an id appeared somewhere on screen" into
 * proof. Without it a suggested reel from another account reads as a
 * successful publish — which is worse than reporting nothing at all.
 */
export async function confirmAuthorship(page, url, { pageName, pageId } = {}) {
  if (!pageName && !pageId) return { confirmed: false, why: "no Page name or id to match against" };

  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: CONFIG.navTimeoutMs });
    await sleep(6_000);

    const norm = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const evidence = await page.evaluate(() => ({
      text: (document.body.innerText || "").slice(0, 4_000),
      html: document.documentElement.innerHTML.slice(0, 200_000),
    }));

    if (pageId && evidence.html.includes(String(pageId))) {
      return { confirmed: true, why: `Page id ${pageId} appears on the permalink` };
    }
    if (pageName && norm(evidence.text).includes(norm(pageName))) {
      return { confirmed: true, why: `"${pageName}" is named as the author` };
    }
    return { confirmed: false, why: `"${pageName || pageId}" does not appear on ${url}` };
  } catch (err) {
    return { confirmed: false, why: `could not open ${url}: ${err.message.split("\n")[0]}` };
  }
}

/**
 * Reads the composer's own success signals immediately after a publish click.
 * Weaker evidence than a new permalink, but it arrives instantly and it is
 * what distinguishes "clicked and something happened" from "clicked into a
 * validation error".
 */
export async function readPublishFeedback(page) {
  const feedback = await page.evaluate(() => {
    const text = document.body.innerText || "";
    const window_ = text.slice(0, 8_000);

    const success = /(your\s+(reel|post|video)\s+(is|has|was)[^.\n]{0,60}(publish|post|shar|process|live))|(published successfully)|(post published)|(reel published)|(shared to)/i.exec(window_);
    const error = /(something went wrong)|(couldn't (publish|post|upload))|(could not (publish|post|upload))|(try again later)|(video (is )?too (long|short))|(unsupported format)|(action blocked)|(you're temporarily blocked)|(this video (does not|doesn't) meet)/i.exec(window_);

    return {
      success: success ? success[0].slice(0, 140) : null,
      error: error ? error[0].slice(0, 140) : null,
      composerStillOpen:
        document.querySelector('input[type="file"]') !== null ||
        document.querySelector('div[role="textbox"][contenteditable="true"]') !== null,
    };
  }).catch(() => ({ success: null, error: null, composerStillOpen: null }));

  if (feedback.error) warn(TAG, `Composer reported: "${feedback.error}"`);
  if (feedback.success) log(TAG, `Composer reported: "${feedback.success}"`);
  return feedback;
}
