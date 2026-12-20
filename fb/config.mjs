/**
 * fb/config.mjs
 * ─────────────────────────────────────────────────────────────
 * Configuration for the Facebook publishing stage, plus the redaction
 * helper every log line and every persisted record passes through.
 *
 * Deliberately mirrors the parent pipeline's style: plain process.env reads
 * with inline defaults, no config framework. The one addition is .env loading,
 * via Node's built-in loader — no dotenv dependency.
 * ─────────────────────────────────────────────────────────────
 */

import { existsSync, mkdirSync, readFileSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";

// ─── CLI FLAGS ───────────────────────────────────────────────────────────────
// `DRY_RUN=true node fb/publish.mjs` is not valid syntax in cmd or PowerShell,
// so every setting also has a flag. Flags are written INTO process.env before
// .env loads, which means every existing process.env reader picks them up with
// no further changes, and the precedence falls out naturally:
//
//   shell environment  >  CLI flag  >  .env file
//
// (the shell keys are captured first, and loadEnvFile never overwrites an
// existing variable, so each layer only fills what the one above left unset)
const SHELL_ENV = new Set(Object.keys(process.env));

/** --dry-run | --no-dry-run | --workflows=tip | --tip-id=css-clamp-fluid-type */
function parseFlags(argv) {
  const out = {};
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const body = arg.slice(2);
    if (body.startsWith("no-")) {
      out[body.slice(3)] = "false";
      continue;
    }
    const eq = body.indexOf("=");
    if (eq === -1) out[body] = "true";
    else out[body.slice(0, eq)] = body.slice(eq + 1);
  }
  return out;
}

/** Flag name for each setting. Kept explicit so the CLI surface is documented. */
const FLAG_FOR = {
  DRY_RUN: "dry-run",
  FB_DRY_RUN_OPEN_COMPOSER: "open-composer",
  FB_ENABLED: "enabled",
  FB_WORKFLOWS: "workflows",
  FB_TIP_ID: "tip-id",
  FB_TIP_SOURCE: "tip-source",
  FB_TIP_IMAGE_SOURCE: "image-source",
  FB_MAX_POSTS_PER_DAY: "max-posts",
  FB_MAX_VIDEO_AGE_MIN: "max-video-age",
  FB_FORCE_RETRY: "force-retry",
  FB_PAGE_URL: "page-url",
  FB_PAGE_NAME: "page-name",
  FB_PAGE_ID: "page-id",
  FB_PAGE_ASSET_ID: "page-asset-id",
  FB_FINAL_VIDEO: "video",
  FLOW_STEPS: "steps",
  FLOW_TOPIC: "topic",
  FLOW_HOOK: "hook",
  FLOW_HOOK_MODE: "hook-mode",
  FLOW_FORMAT: "format",
  FLOW_KEEP_TABS: "keep-tabs",
  FLOW_CHROME_PATH: "chrome",
  // Which Chrome profile to drive. See .env.example for the difference between
  // these three — they are NOT interchangeable.
  FLOW_PROFILE_DIR: "profile-dir",
  FLOW_ACCOUNT: "account",
  FLOW_CDP_PORT: "port",
  FLOW_CHROME_PROFILE: "chrome-profile",
  FLOW_CLONE_PROFILE: "clone-profile",
};

export const CLI_FLAGS = parseFlags(process.argv.slice(2));

for (const [envName, flagName] of Object.entries(FLAG_FOR)) {
  const value = CLI_FLAGS[flagName];
  if (value === undefined) continue;
  if (SHELL_ENV.has(envName)) continue; // an explicit shell variable wins
  process.env[envName] = value;
}

// ─── .env LOADING ────────────────────────────────────────────────────────────
// process.loadEnvFile is built into Node 20.12+/21+. It does NOT overwrite
// variables that are already set, so shell values and CLI flags both survive.
const ENV_FILE = process.env.FB_ENV_FILE || ".env";

export let envFileLoaded = false;

if (existsSync(ENV_FILE)) {
  try {
    process.loadEnvFile(ENV_FILE);
    envFileLoaded = true;
  } catch {
    /* malformed .env — fall through to bare process.env */
  }
}

// ─── ACCOUNT RESOLUTION ──────────────────────────────────────────────────────
// --account=<name> expands to a user-data-dir AND a debug port from
// fb/accounts.json. Both must move together: ensureDebugChrome() attaches to
// whatever answers on the port WITHOUT checking which profile it belongs to, so
// two accounts sharing a port would silently drive whichever Chrome started
// first. An explicit FLOW_PROFILE_DIR / FLOW_CDP_PORT still wins.
export let account = null;

const ACCOUNT_NAME = (process.env.FLOW_ACCOUNT || "").trim();

if (ACCOUNT_NAME) {
  let registry = {};
  try {
    registry =
      JSON.parse(readFileSync(new URL("./accounts.json", import.meta.url), "utf8"))
        ?.accounts || {};
  } catch {
    /* missing or malformed registry — fall through to the error below */
  }

  const key =
    Object.keys(registry).find((k) => k.toLowerCase() === ACCOUNT_NAME.toLowerCase()) ||
    Object.keys(registry).find(
      (k) => (registry[k].email || "").toLowerCase() === ACCOUNT_NAME.toLowerCase()
    );

  if (!key) {
    const known = Object.keys(registry).join(", ") || "none";
    throw new Error(
      `Unknown --account "${ACCOUNT_NAME}". Known accounts: ${known}. ` +
      "Run `npm run profiles` to see them, or add one to fb/accounts.json."
    );
  }

  account = { name: key, ...registry[key] };
  const dir = String(account.dir || "").replace(/^~(?=$|\/)/, homedir());

  if (!SHELL_ENV.has("FLOW_PROFILE_DIR") && CLI_FLAGS["profile-dir"] === undefined) {
    process.env.FLOW_PROFILE_DIR = dir;
  }
  if (!SHELL_ENV.has("FLOW_CDP_PORT") && CLI_FLAGS["port"] === undefined) {
    process.env.FLOW_CDP_PORT = String(account.port);
  }

  // Resources belong to the ACCOUNT, not to .env. A Flow project id is owned by
  // one Google account: running a different account against it lands on
  // flow.google.com/404?reason=project, which reads like a broken selector.
  if (account.flowProject && !SHELL_ENV.has("FB_FLOW_PROJECT_URL")) {
    process.env.FB_FLOW_PROJECT_URL = account.flowProject;
  }

  // Same rule for the YouTube channel: Studio only opens a channel for the
  // Google login that manages it (chy owns @frontendtutorialhub; dev and
  // tharu get "you don't have permission"). An account without one simply
  // skips the YouTube stage instead of failing on someone else's channel.
  if (!SHELL_ENV.has("YT_CHANNEL_ID")) {
    process.env.YT_CHANNEL_ID = account.youtubeChannel || "";
  }
  if (account.youtubeHandle && !SHELL_ENV.has("YT_CHANNEL_HANDLE")) {
    process.env.YT_CHANNEL_HANDLE = account.youtubeHandle;
  }
}

// ─── PARSERS ─────────────────────────────────────────────────────────────────

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v ?? "").trim());
const falsy  = (v) => /^(0|false|no|off)$/i.test(String(v ?? "").trim());

/** Reads the first env var that is set to anything non-empty. */
function firstSet(...names) {
  for (const n of names) {
    const v = process.env[n];
    if (v !== undefined && String(v).trim() !== "") return String(v).trim();
  }
  return "";
}

const num = (name, fallback) => {
  const v = Number(firstSet(name));
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

// ─── DRY RUN ─────────────────────────────────────────────────────────────────
// Three spellings are honoured, in priority order:
//   DRY_RUN        – the switch documented in .env.example
//   FB_DRY_RUN     – scoped to this stage only
//   FLOW_DRY_RUN=1 – the parent pipeline's existing flag, so a dry run of the
//                    video pipeline never publishes anything either
function resolveDryRun() {
  for (const name of ["DRY_RUN", "FB_DRY_RUN"]) {
    const v = process.env[name];
    if (v === undefined || String(v).trim() === "") continue;
    if (truthy(v)) return true;
    if (falsy(v)) return false;
  }
  return process.env.FLOW_DRY_RUN === "1";
}

// ─── PAGE IDENTITY ───────────────────────────────────────────────────────────

// FACEBOOK_* aliases are accepted because those are the names in the original
// spec; FB_* wins when both are set.
const PAGE_URL_RAW = firstSet("FB_PAGE_URL", "FACEBOOK_PAGE_URL");

/**
 * Normalises a Page URL: drops the hash and tracking params, trims the trailing
 * slash — but KEEPS ?id= for Pages that have no vanity username and live at
 * /profile.php?id=…, where the query string is the whole address.
 */
function cleanPageUrl(u) {
  if (!u) return "";
  try {
    const parsed = new URL(u.includes("://") ? u : `https://www.facebook.com/${u}`);
    const id = parsed.searchParams.get("id");
    parsed.hash = "";

    if (/\/profile\.php$/i.test(parsed.pathname) && id) {
      parsed.search = `?id=${id}`;
      return parsed.toString();
    }

    parsed.search = "";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return u.replace(/\/+$/, "");
  }
}

/** Pulls the numeric Page id out of the URL when it is there to be had. */
function idFromPageUrl(u) {
  if (!u) return "";
  const byQuery = /[?&]id=(\d{6,})/.exec(u);
  if (byQuery) return byQuery[1];
  const byPath = /facebook\.com\/(?:pages\/[^/]+\/)?(\d{9,})(?:\/|$)/.exec(u);
  return byPath ? byPath[1] : "";
}

/** True for /profile.php?id=… Pages, whose tab URLs use &sk= not /path. */
export const isQueryStylePage = (u) => /\/profile\.php\?id=\d+/i.test(u || "");

/**
 * Builds a Page tab URL. Pages with a vanity name take a path segment
 * (/YourPage/reels). Pages at /profile.php?id=… cannot — appending a path to a
 * query string yields /profile.php?id=123/reels, which Facebook bounces — so
 * those take &sk= instead.
 */
export function pageTab(base, pathName, skName) {
  if (!base) return "";
  return isQueryStylePage(base) ? `${base}&sk=${skName}` : `${base}/${pathName}`;
}

/** Best-effort human name from the URL slug, used to confirm Page voice. */
function nameFromPageUrl(u) {
  const m = cleanPageUrl(u).match(/facebook\.com\/([^/?#]+)/i);
  if (!m) return "";
  const slug = decodeURIComponent(m[1]);
  if (/^(profile\.php|pages|people|reel|watch|groups)$/i.test(slug)) return "";
  return slug.replace(/[-_.]+/g, " ").trim();
}

// ─── CONFIG ──────────────────────────────────────────────────────────────────

export const CONFIG = {
  enabled: !falsy(firstSet("FB_ENABLED") || "true"),
  dryRun: resolveDryRun(),
  // In a dry run, whether to drive the composer up to (but never including)
  // the Publish click. The only way to exercise selectors without posting.
  dryRunOpenComposer: truthy(firstSet("FB_DRY_RUN_OPEN_COMPOSER")),

  pageUrl: cleanPageUrl(PAGE_URL_RAW),
  pageName: firstSet("FB_PAGE_NAME", "FACEBOOK_PAGE_NAME") || nameFromPageUrl(PAGE_URL_RAW),
  // Falls back to the id embedded in a /profile.php?id=… URL.
  pageId: firstSet("FB_PAGE_ID", "FACEBOOK_PAGE_ID") || idFromPageUrl(PAGE_URL_RAW),
  // Business Suite addresses the Page by its own asset id, which is NOT the
  // public Page id — composer URLs read ?asset_id=<this>. Without it the
  // identity gate cannot confirm a Business Suite composer.
  pageAssetId: firstSet("FB_PAGE_ASSET_ID"),

  workflows: (firstSet("FB_WORKFLOWS") || "reel,tip")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),

  maxPostsPerDay: num("FB_MAX_POSTS_PER_DAY", 4),
  maxVideoAgeMin: num("FB_MAX_VIDEO_AGE_MIN", 180),
  forceRetry: truthy(firstSet("FB_FORCE_RETRY")),

  // Inputs — defaults deliberately identical to the parent pipeline's.
  finalVideo: firstSet("FB_FINAL_VIDEO", "FLOW_FINAL_FILE") || "./final.mp4",
  metaFile: firstSet("FB_META_FILE", "FLOW_META_FILE") || "./flow-metadata.txt",

  // Tip image.
  // Default to the locally rendered card, not Flow.
  //
  // Flow was asked for minimal text (image models garble code) and it obliges
  // — producing abstract art with a single token like "<dialog>", and ignoring
  // the 1:1 request (it returned 768x1376 portrait from the video settings).
  // As a feed post that reads as generic art. The card renders the real title,
  // the before/after code and the page's branding at a true 1080x1080, every
  // time. Set FB_TIP_IMAGE_SOURCE=flow to go back to generated art.
  tipImageSource: (firstSet("FB_TIP_IMAGE_SOURCE") || "card").toLowerCase(),

  // Where tips come from:
  //   generate → always ask ChatGPT (unlimited, never repeats)
  //   auto     → ask ChatGPT, fall back to the curated bank on failure
  //   bank     → the 46 curated tips only
  // Default "auto": unlimited in practice, but a ChatGPT outage or a rejected
  // (hallucinated / unrenderable) generation still yields a good post.
  tipSource: (firstSet("FB_TIP_SOURCE") || "auto").toLowerCase(),
  flowProjectUrl: firstSet("FB_FLOW_PROJECT_URL", "FLOW_PROJECT_URL"),
  flowImageAspect: firstSet("FB_FLOW_IMAGE_ASPECT") || "1:1",
  flowImageTimeoutMs: num("FB_FLOW_IMAGE_TIMEOUT_MS", 240_000),

  // Retry / pacing.
  retries: num("FB_RETRIES", 3),
  retryBaseMs: num("FB_RETRY_BASE_MS", 2_000),
  paceMs: num("FB_PACE_MS", 1_400),
  uploadTimeoutMs: num("FB_UPLOAD_TIMEOUT_MS", 300_000),
  publishTimeoutMs: num("FB_PUBLISH_TIMEOUT_MS", 180_000),
  navTimeoutMs: num("FB_NAV_TIMEOUT_MS", 60_000),

  // Reel specification limits, per Meta's published Reels requirements.
  reel: {
    minDurationSec: num("FB_REEL_MIN_SEC", 3),
    maxDurationSec: num("FB_REEL_MAX_SEC", 90),
    minWidth: num("FB_REEL_MIN_WIDTH", 540),
    minHeight: num("FB_REEL_MIN_HEIGHT", 960),
    // 9:16 is 0.5625. Anything wider than square reads badly as a Reel.
    minAspect: Number(firstSet("FB_REEL_MIN_ASPECT") || 0.5),
    maxAspect: Number(firstSet("FB_REEL_MAX_ASPECT") || 1.05),
    maxBytes: num("FB_REEL_MAX_BYTES", 1024 * 1024 * 1024),
  },

  // STEP 7 — the same final.mp4 re-published as a YouTube Short.
  youtube: {
    enabled: !falsy(firstSet("YT_ENABLED") || "true"),
    // UC… id. Set per account in fb/accounts.json (youtubeChannel); empty
    // means "this account has no channel" and the stage skips itself.
    channelId: firstSet("YT_CHANNEL_ID"),
    handle: firstSet("YT_CHANNEL_HANDLE"),
    // public | unlisted | private
    visibility: (firstSet("YT_VISIBILITY") || "public").toLowerCase(),
    // YT_DRY_RUN wins either way; otherwise follow the global DRY_RUN.
    dryRun: firstSet("YT_DRY_RUN") ? truthy(firstSet("YT_DRY_RUN")) : resolveDryRun(),
    forceRetry: truthy(firstSet("YT_FORCE_RETRY")),
    // Shorts are vertical/square and at most 3 minutes.
    maxDurationSec: num("YT_SHORTS_MAX_SEC", 180),
    uploadTimeoutMs: num("YT_UPLOAD_TIMEOUT_MS", 600_000),
  },
};

// ─── PATHS ───────────────────────────────────────────────────────────────────
// Sits under output/facebook/ so nothing in the existing flat layout moves.
// final.mp4, clips/, voiceover.mp3 and flow-metadata.txt stay exactly where
// the video pipeline already puts them.

const OUT_ROOT = firstSet("FB_OUTPUT_DIR") || "./output/facebook";

export const PATHS = {
  root: resolve(OUT_ROOT),
  reels: resolve(join(OUT_ROOT, "reels")),
  tips: resolve(join(OUT_ROOT, "tips")),
  logs: resolve(join(OUT_ROOT, "logs")),
  state: resolve(join(OUT_ROOT, "state")),
  jobs: resolve(join(OUT_ROOT, "state", "jobs")),
  probe: resolve(join(OUT_ROOT, "probe")),
  publishedIndex: resolve(join(OUT_ROOT, "state", "published.json")),
  tipPostsIndex: resolve(join(OUT_ROOT, "state", "tip-posts.json")),
  tipHistory: resolve(firstSet("FB_TIP_HISTORY") || "./.tip-history.json"),
  youtube: resolve(firstSet("YT_OUTPUT_DIR") || "./output/youtube"),
  youtubeIndex: resolve(join(firstSet("YT_OUTPUT_DIR") || "./output/youtube", "published.json")),
};

export function ensureDirs() {
  for (const key of ["root", "reels", "tips", "logs", "state", "jobs", "probe"]) {
    mkdirSync(PATHS[key], { recursive: true });
  }
}

// ─── REDACTION ───────────────────────────────────────────────────────────────
// Browser automation means no page tokens exist to leak — but session cookies,
// Business Suite asset tokens and Graph tokens can all surface in URLs, error
// text and DOM dumps. Everything printed or persisted goes through this.

const REDACTIONS = [
  // Graph / OAuth style tokens, however they arrive.
  [/\b(EAA[A-Za-z0-9_-]{12,})\b/g, "[REDACTED_TOKEN]"],
  [/((?:access_token|input_token|app_secret|client_secret|fb_dtsg|jazoest|lsd)\s*[=:]\s*)["']?[^"'&,;\s)]+/gi, "$1[REDACTED]"],
  [/(Authorization\s*:\s*)\S+/gi, "$1[REDACTED]"],
  // Facebook session cookies.
  [/\b(c_user|xs|sb|datr|fr|presence|wd|spin)\s*=\s*[^;,\s"']+/gi, "$1=[REDACTED]"],
  [/(Cookie\s*:\s*)[^\n]+/gi, "$1[REDACTED]"],
];

/** Strips anything credential-shaped from a string, deeply for objects. */
export function redact(value) {
  if (value == null) return value;

  if (typeof value === "string") {
    let out = value;
    for (const [pattern, replacement] of REDACTIONS) out = out.replace(pattern, replacement);
    return out;
  }

  if (Array.isArray(value)) return value.map(redact);

  if (value instanceof Error) {
    const e = new Error(redact(value.message));
    e.stack = redact(value.stack || "");
    return e;
  }

  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = /token|secret|cookie|password|session/i.test(k) ? "[REDACTED]" : redact(v);
    }
    return out;
  }

  return value;
}

/** Human summary of the effective config — safe to print, no secrets in it. */
export function describeConfig() {
  return [
    `enabled=${CONFIG.enabled}`,
    `dryRun=${CONFIG.dryRun}${CONFIG.dryRun && CONFIG.dryRunOpenComposer ? " (composer driven, publish blocked)" : ""}`,
    `workflows=${CONFIG.workflows.join("+") || "none"}`,
    `page=${CONFIG.pageUrl || "(auto-detect)"}`,
    `tipImage=${CONFIG.tipImageSource}`,
    `maxPostsPerDay=${CONFIG.maxPostsPerDay}`,
  ].join("  ");
}
