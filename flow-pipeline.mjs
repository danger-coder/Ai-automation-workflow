/**
 * flow-pipeline.mjs
 * ─────────────────────────────────────────────────────────────
 * Automated pipeline: ChatGPT prompt generation → Google Flow injection
 * Uses Microsoft Playwright with a COPIED Chrome profile so your
 * real Chrome can stay open and running without conflicts.
 * ─────────────────────────────────────────────────────────────
 */

import { chromium } from "playwright";
import { cpSync, rmSync, mkdirSync, existsSync, writeFileSync, readFileSync, statSync, readdirSync } from "fs";
import { join, resolve } from "path";
import { tmpdir, homedir } from "os";
import { fileURLToPath } from "url";
import {
  IS_LINUX, PLATFORM_NAME, defaultChromeUserDataDir, downloadDirs,
  resolveChromeBinary, chromeInstallHint,
} from "./fb/platform.mjs";

// Loads .env and applies CLI flags to process.env. Imported for that side
// effect ALONE, and it must come before the FLOW_* constants below read
// process.env — ESM evaluates imports first, so that ordering is guaranteed.
//
// Without this the pipeline ignored .env entirely: FLOW_MODEL, FLOW_STEPS and
// friends only worked as shell variables, which is why a FLOW_MODEL set in
// .env had no effect and the run kept trying to switch to a stale model name.
import "./fb/config.mjs";
import { looksLikeMp4 } from "./fb/video.mjs";
import { pickPlan, buildMasterPrompt, rememberTopic, readPlanMeta, HISTORY_SIZE, FORMATS } from "./fb/hooks.mjs";
import { researchTrends, rememberTrend, trendConfig, formatViews } from "./fb/trends.mjs";
import { fitScript, fitAudio } from "./fb/audio.mjs";
import { askChatGPT, composer as chatgptComposer } from "./fb/chatgpt.mjs";

// ─── DISPLAY / X11 FIX (Linux only) ──────────────────────────────────────────
// On a Wayland GNOME session Chrome aborts trying to load a Qt platform plugin
// it does not ship. Forcing X11 avoids that. Meaningless on macOS/Windows, and
// setting GDK/QT variables there would be noise, so it is guarded.
if (IS_LINUX) {
  process.env.DISPLAY = process.env.DISPLAY || ":0";
  process.env.XDG_SESSION_TYPE = "x11";
  process.env.GDK_BACKEND = "x11";
  process.env.QT_QPA_PLATFORM = process.env.QT_QPA_PLATFORM || "xcb";
}

// ─── CONFIG ──────────────────────────────────────────────────────────────────

// Where the user's REAL Chrome keeps profiles. Only the legacy "clone" mode
// reads it; resolved per-platform rather than hardcoded to one home directory.
const CHROME_USER_DATA_DIR = process.env.FLOW_CHROME_USER_DATA_DIR || defaultChromeUserDataDir();
// Which profile inside the REAL Chrome dir clone mode copies. Only clone mode
// reads this; `npm run profiles` lists the names available on this machine.
const CHROME_PROFILE_NAME  = process.env.FLOW_CLONE_PROFILE || "Profile 4";

// How to get a browser, in order of preference:
//   "auto"       – attach over CDP if the debug port is live, else dedicated profile
//   "cdp"        – attach to an already-running Chrome only (never launches)
//   "dedicated"  – Playwright-owned persistent profile (log in once, persists)
//   "clone"      – legacy: throwaway copy of your real profile (loses cookies)
const BROWSER_MODE = process.env.FLOW_MODE || "auto";

const CDP_PORT = Number(process.env.FLOW_CDP_PORT || 9222);
const CDP_URL  = `http://127.0.0.1:${CDP_PORT}`;

// Persistent profile that Playwright owns. Chrome creates it, so its cookies
// are encrypted with a key this machine's keyring can actually unwrap — the
// reason a copied profile reads as logged out.
const AUTOMATION_PROFILE_DIR =
  process.env.FLOW_PROFILE_DIR || join(homedir(), ".config", "chrome-flow-automation");

// Which profile directory inside AUTOMATION_PROFILE_DIR to drive. Default keeps
// every existing login exactly where it is; any other name is a separate
// identity with its own cookies. Must match fb/session.mjs, or the managed and
// dedicated paths would sign in to different profiles.
const CHROME_PROFILE = process.env.FLOW_CHROME_PROFILE || "Default";

// ─── GOOGLE FLOW TARGET & GENERATION SETTINGS ────────────────────────────────

// FB_FLOW_PROJECT_URL first: that is the name .env uses, and reading only
// FLOW_PROJECT_URL meant the pipeline silently fell back to the old
// labs.google address while every other module used the configured one.
// labs.google now serves Flow's MARKETING page instead of redirecting, so the
// stale default is not a harmless alias any more.
const FLOW_PROJECT_URL =
  process.env.FB_FLOW_PROJECT_URL ||
  process.env.FLOW_PROJECT_URL ||
  "https://flow.google.com/project/80649bf5-4b8e-4905-b340-b07c94e04e30";

// Vertical for Shorts. Flow's tabs read "16:9", "4:3", "1:1", "3:4", "9:16".
const FLOW_ASPECT   = process.env.FLOW_ASPECT   || "9:16";
// Model choice is mostly a CREDIT choice. Measured 2026-12-14 on the free tier
// (balance refreshes daily, ~50): Omni 1.2 Flash at 720p costs 3 credits per
// second — 30 per 10 s clip, 90 per Reel — so one run could afford ONE clip
// and padded the Reel with old clips from other topics. Veo 3.1 - Lite costs
// 10 credits per 720p clip (fixed 8 s), 30 per Reel.
const FLOW_MODEL    = process.env.FLOW_MODEL    || "Veo 3.1 - Lite";
// Veo 3.1 - Lite has no Length slider and always renders 8 s.
const FLOW_DURATION = process.env.FLOW_DURATION || (/veo/i.test(FLOW_MODEL) ? "8s" : "10s");
const FLOW_COUNT    = process.env.FLOW_COUNT    || "x1";
// Flow's 2026-09 redesign added a resolution row and defaults it to 360p.
// 360p is BELOW Meta's 540x960 Reels minimum, so leaving it would produce
// clips that fail validation before they ever reach Facebook.
const FLOW_RESOLUTION = process.env.FLOW_RESOLUTION || "720p";

// Set FLOW_DRY_RUN=1 to walk the whole pipeline without submitting (no credits).
const DRY_RUN = process.env.FLOW_DRY_RUN === "1";

// Downloaded clips land here.
const CLIPS_DIR = process.env.FLOW_CLIPS_DIR || "./clips";

// How long to wait for Flow to finish rendering the submitted clips.
const CLIP_RENDER_TIMEOUT_MS = Number(process.env.FLOW_RENDER_TIMEOUT_MS || 600_000);

// ─── ELEVENLABS ──────────────────────────────────────────────────────────────
const VOICEOVER_FILE = process.env.FLOW_VOICEOVER_FILE || "./voiceover.mp3";
// Blank = keep whatever the ElevenLabs account already has selected.
const TTS_VOICE   = process.env.FLOW_VOICE || "";
const TTS_MODEL   = process.env.FLOW_TTS_MODEL || "";
const TTS_TIMEOUT_MS = Number(process.env.FLOW_TTS_TIMEOUT_MS || 180_000);
// Reuse the newest history item instead of synthesising again — avoids paying
// twice for the same script when re-running downstream stages.
const TTS_REUSE_LATEST = process.env.FLOW_TTS_REUSE_LATEST === "1";

// The voiceover must end before the video does: CapCut stretches the timeline
// to the longest track, so an overrunning MP3 made the Reel longer than 30 s
// and pushed the narration out of step with the clips. Half a second of slack
// lets the last word land before the loop restarts.
const CLIP_SECONDS = parseFloat(FLOW_DURATION) || 10;
// How many clips make one Reel. Veo 3.1 - Lite is a fixed 8 s, so it takes
// four (32 s, 40 credits) to reach ~30 s; 10 s models need three.
const SEGMENTS = Math.max(
  2,
  Math.round(Number(process.env.FLOW_SEGMENTS) || (CLIP_SECONDS <= 8 ? 4 : 3))
);
const voBudgetSeconds = (clipCount) =>
  Number(process.env.FLOW_VO_MAX_SECONDS) || clipCount * CLIP_SECONDS - 0.5;
// Script word budget for the whole Reel, at ~2.3 spoken words/s (fb/audio.mjs).
// 3 × 10 s → 66 words (the old fixed default), 4 × 8 s → 70.
const VO_WORDS =
  Number(process.env.FLOW_VO_MAX_WORDS) || Math.round((SEGMENTS * CLIP_SECONDS - 0.5) * 2.3) - 2;

// Refuse to start a Reel the Flow balance cannot finish. Set to 0 to skip.
const FLOW_CREDIT_CHECK = process.env.FLOW_CREDIT_CHECK !== "0";
// Old behaviour: when Flow could not make all clips, fill the Reel with the
// newest clips already in the project. Those are usually from OTHER topics,
// so the Reel's video no longer matches its voiceover. Off by default.
const FLOW_REUSE_OLD_CLIPS = process.env.FLOW_REUSE_OLD_CLIPS === "1";

// Sites render compact layouts on narrow windows and drop controls entirely
// (ElevenLabs hides its download button below ~1400px), so pin the size.
const WINDOW_WIDTH  = Number(process.env.FLOW_WINDOW_WIDTH || 1920);
const WINDOW_HEIGHT = Number(process.env.FLOW_WINDOW_HEIGHT || 1080);

// ─── CAPCUT ──────────────────────────────────────────────────────────────────
const FINAL_VIDEO_FILE = process.env.FLOW_FINAL_FILE || "./final.mp4";
const CAPCUT_EXPORT_SHOT = process.env.FLOW_CAPCUT_EXPORT_SHOT || "./capcut-export.png";
const CAPCUT_SCREENSHOT = process.env.FLOW_CAPCUT_SHOT || "./capcut-timeline.png";
const CAPCUT_LOAD_WAIT_MS      = Number(process.env.FLOW_CAPCUT_LOAD_MS || 22_000);
const CAPCUT_UPLOAD_TIMEOUT_MS = Number(process.env.FLOW_CAPCUT_UPLOAD_MS || 240_000);
const CAPCUT_EXPORT_TIMEOUT_MS = Number(process.env.FLOW_CAPCUT_EXPORT_MS || 600_000);
// Export resolution picked in CapCut's "Export settings". Flow renders 720p,
// which Facebook flags as below its recommended 1080×1920 and encodes on a
// lower-quality ladder. Empty keeps whatever CapCut defaults to.
const CAPCUT_RESOLUTION = process.env.FLOW_CAPCUT_RESOLUTION ?? "1080p";

// Which stages to run, comma separated. Downstream stages are fragile by
// nature, so this lets you re-run just one of them.
const STEPS = (process.env.FLOW_STEPS || "chatgpt,generate,download,voiceover,capcut,facebook,youtube")
  .split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
const runStep = (name) => STEPS.includes(name);

// Where the TITLE / VOICEOVER / DESCRIPTION / TAGS block gets saved.
const META_OUTPUT_FILE = process.env.FLOW_META_FILE || "./flow-metadata.txt";

// STEP 1's three prompts, cached to disk. Downstream stages fail often enough
// (Flow signed out, CapCut UI drift) that re-asking ChatGPT for the same three
// prompts on every retry is pure waste — and it changes the video mid-debug.
const PROMPTS_CACHE_FILE = process.env.FLOW_PROMPTS_FILE || "./flow-prompts.json";

// Where browser downloads are steered when we are ATTACHED to an external
// Chrome. Over CDP, Playwright does not own the download — the browser saves
// it wherever Chrome is configured to (normally ~/Downloads), so
// download.saveAs() fails with ENOENT against Playwright's empty artifacts
// directory. Pointing Chrome at a known folder makes the file findable.
const DOWNLOAD_DIR = resolve(process.env.FLOW_DOWNLOAD_DIR || "./output/downloads");

const MANUAL_LOGIN_TIMEOUT_MS = Number(process.env.FLOW_LOGIN_TIMEOUT_MS || 120_000);

const DELIMITER = "|||";

// ─── HOOK + TOPIC + FORMAT ───────────────────────────────────────────────────
// The Reel is planned hook-first — see fb/hooks.mjs for the bank, the
// formats and why. The plan is built inside STEP 1 by planReel(), because
// trend mode first researches what Shorts are performing (fb/trends.mjs) and
// that needs the network. In "trend" and "generated" modes ChatGPT picks the
// topic itself and STEP 1 fills VIDEO_TOPIC in from the reply.
let PLAN = null;
// Seeded from the overrides so STEP 6/7 still get a forced topic when STEP 1
// is skipped (e.g. FLOW_TOPIC=x FLOW_STEPS=capcut,facebook,youtube).
let VIDEO_HOOK = process.env.FLOW_HOOK?.trim() || null;
let VIDEO_TOPIC = process.env.FLOW_TOPIC?.trim() || null;

async function planReel() {
  const mode = (process.env.FLOW_HOOK_MODE || "trend").toLowerCase();
  let trends = [];
  if (mode === "trend" && !process.env.FLOW_HOOK && !process.env.FLOW_TOPIC) {
    const cfg = trendConfig();
    log(`STEP 0 ▶ Researching trending Shorts (${cfg.queries.length} queries, ${cfg.channels.length} channels) …`);
    const r = await researchTrends();
    trends = r.trends;
    if (r.fromCache) log("STEP 0 ▶ (research reused from cache)");
    trends.slice(0, 5).forEach((t) => log(`STEP 0 ▶ ${formatViews(t.views).padStart(6)}  ${t.title}`));
    r.errors.forEach((e) => log(`STEP 0 ⚠ ${e}`));
    if (trends.length === 0) {
      if (process.env.FLOW_TREND_REQUIRED === "1") {
        throw new Error(
          "STEP 0 ✖ No trending Shorts found and FLOW_TREND_REQUIRED=1 — stopping before any credits are spent."
        );
      }
      log("STEP 0 ⚠ No trend data — falling back to the hook bank / generated topics.");
    } else {
      log(`STEP 0 ✔ ${trends.length} trending Short(s) handed to ChatGPT.`);
    }
  }
  PLAN = pickPlan({ trends });
  VIDEO_HOOK = PLAN.hook;
  VIDEO_TOPIC = PLAN.topic;
  return buildMasterPrompt({ ...PLAN, aspect: FLOW_ASPECT, delimiter: DELIMITER, clipSeconds: CLIP_SECONDS, segmentCount: SEGMENTS });
}

const CHATGPT_GENERATION_TIMEOUT_MS = 60_000;
// Gap between Flow submissions. 45 s came from the first version of the
// script and was never tuned; Flow queues all three without complaint, so
// most of it was dead time. Raise it if Flow starts rejecting submissions.
const FLOW_INTER_GENERATION_WAIT_MS = Number(process.env.FLOW_SEGMENT_GAP_MS || 20_000);
// FLOW_PARALLEL_VO=0 makes STEP 4 wait for Flow again, as it used to.
const PARALLEL_VOICEOVER = process.env.FLOW_PARALLEL_VO !== "0";
const FLOW_LOAD_TIMEOUT_MS          = 30_000;
const CONFIG_NAV_MS                 = Number(process.env.FLOW_NAV_TIMEOUT_MS || 60_000);

// ─── HELPERS ─────────────────────────────────────────────────────────────────

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Points the attached Chrome's downloads at DOWNLOAD_DIR over raw CDP.
 * Harmless when Playwright already manages downloads.
 */
async function steerDownloads(page) {
  mkdirSync(DOWNLOAD_DIR, { recursive: true });
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: DOWNLOAD_DIR,
      eventsEnabled: true,
    });
    log(`Downloads steered to ${DOWNLOAD_DIR}`);
    return true;
  } catch (e) {
    log(`\u26a0 Could not steer downloads (${e.message.split("\n")[0]}) — will search the usual folders.`);
    return false;
  }
}

/**
 * Opens a page in a NEW WINDOW of the attached Chrome, for work that runs
 * alongside the main page. A background tab is no good for that: Chrome
 * pauses requestAnimationFrame in hidden tabs, and Playwright's click
 * checks wait on it. Returns null when no window could be opened.
 */
async function openSideWindow(handle) {
  if (!handle.browser) return null;
  try {
    const cdp = await handle.browser.newBrowserCDPSession();
    const [p] = await Promise.all([
      handle.context.waitForEvent("page", { timeout: 15_000 }),
      cdp.send("Target.createTarget", { url: "about:blank", newWindow: true }),
    ]);
    await cdp.detach().catch(() => {});
    return p;
  } catch (e) {
    log(`\u26a0 Could not open a side window (${e.message.split("\n")[0]}).`);
    return null;
  }
}

/**
 * Saves a Playwright download to `dest`, whatever the browser actually did
 * with it. Tries, in order:
 *   1. download.saveAs()          – works when Playwright owns the download
 *   2. download.path()            – same, different accessor
 *   3. DOWNLOAD_DIR / ~/Downloads – where an ATTACHED Chrome really puts it
 *
 * Over CDP the browser is not Playwright's, so saveAs() throws ENOENT against
 * an empty artifacts directory while the real file sits in Chrome's download
 * folder. The folder search waits for the file to finish writing (no
 * .crdownload, size stable) — a half-written file is worse than none.
 */
async function saveDownload(download, dest, { since, pattern = /.*/, tag = "STEP" } = {}) {
  const started = since || Date.now() - 120_000;

  try {
    await download.saveAs(dest);
    return { ok: true, via: "saveAs" };
  } catch (e) {
    // Expected when attached over CDP (see above) — not a problem by itself.
    log(`${tag} \u25b6 Download not held by Playwright (${e.message.split(":")[0]}) — collecting it from disk …`);
  }

  try {
    const p = await download.path();
    if (p && existsSync(p)) {
      cpSync(p, dest);
      return { ok: true, via: "download.path" };
    }
  } catch {
    /* not available over CDP */
  }

  const suggested = (() => {
    try { return download.suggestedFilename(); } catch { return null; }
  })();

  // downloadDirs() consults xdg-user-dir on Linux, so a localised folder
  // (~/Descargas, ~/Téléchargements) is searched too.
  const folders = [DOWNLOAD_DIR, ...downloadDirs()];
  const deadline = Date.now() + 90_000;

  while (Date.now() < deadline) {
    for (const dir of folders) {
      if (!existsSync(dir)) continue;

      let best = null;
      for (const name of readdirSync(dir)) {
        if (name.endsWith(".crdownload")) continue;
        if (suggested ? name !== suggested : !pattern.test(name)) continue;
        const full = join(dir, name);
        let st;
        try { st = statSync(full); } catch { continue; }
        if (!st.isFile() || st.size === 0) continue;
        if (st.mtimeMs < started - 5_000) continue;
        if (!best || st.mtimeMs > best.mtimeMs) best = { full, name, mtimeMs: st.mtimeMs, size: st.size };
      }

      if (best) {
        let prev = -1;
        for (let i = 0; i < 20 && prev !== best.size; i++) {
          prev = best.size;
          await sleep(1_000);
          try { best.size = statSync(best.full).size; } catch { break; }
        }
        cpSync(best.full, dest);
        log(`${tag} \u25b6 Recovered the download from ${dir}/${best.name}`);

        // Remove the browser's copy now that the file lives where it belongs.
        // Every run otherwise leaves ~8 MB behind (an ElevenLabs MP3 plus a
        // CapCut MP4) in the user's real Downloads folder — roughly 3 GB a
        // year of litter. Nothing is lost: it has already been copied.
        // FLOW_KEEP_DOWNLOADS=1 keeps the originals if they are wanted.
        if (process.env.FLOW_KEEP_DOWNLOADS !== "1") {
          try {
            rmSync(best.full, { force: true });
            log(`${tag} \u25b6 Cleaned up ${dir}/${best.name}`);
          } catch (e) {
            log(`${tag} \u26a0 Could not remove ${best.name}: ${e.message}`);
          }
        }

        return { ok: true, via: `folder:${dir}` };
      }
    }
    await sleep(2_000);
  }

  return {
    ok: false,
    why:
      `the browser reported a download but no matching file appeared in ${folders.join(" or ")}` +
      (suggested ? ` (expected "${suggested}")` : ""),
  };
}

// ─── COPY PROFILE INTO TEMP FOLDER ───────────────────────────────────────────
// This lets your real Chrome stay open — Playwright uses the copy instead.

function cloneProfile() {
  const src  = join(CHROME_USER_DATA_DIR, CHROME_PROFILE_NAME);
  const tmp  = join(tmpdir(), `pw-flow-profile-${Date.now()}`);
  const dest = join(tmp, CHROME_PROFILE_NAME);

  log(`Cloning Chrome profile to temp folder …`);
  log(`  Source : ${src}`);
  log(`  Dest   : ${dest}`);

  mkdirSync(tmp, { recursive: true });

  // Copy only the essential files — skipping heavy cache/GPU folders
const skip = new Set([
  "Cache", "Code Cache", "GPUCache", "ShaderCache",
  "DawnCache", "GraphiteDawnCache", "GPUPersistentCache",
]);

  cpSync(src, dest, {
    recursive: true,
    filter: (srcPath) => {
      const part = srcPath.replace(src, "").split("/")[1];
      return !skip.has(part);
    },
  });

  // Copy "Local State" from the user-data-dir root — it holds the os_crypt
  // key that decrypts the profile's cookies. Without it Chrome mints a new
  // key and every saved session (ChatGPT included) reads as logged out.
  const localState = join(CHROME_USER_DATA_DIR, "Local State");
  if (existsSync(localState)) {
    cpSync(localState, join(tmp, "Local State"));
    log("  Copied \"Local State\" (cookie encryption key).");
  } else {
    log("  ⚠ \"Local State\" not found — cookies may fail to decrypt.");
  }

  // Remove lock files from the copy so Chrome starts cleanly
  for (const lock of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    const f = join(tmp, lock);
    if (existsSync(f)) rmSync(f);
  }

  log(`Profile cloned successfully.\n`);
  return tmp;
}

function cleanupTemp(tmpDir) {
  try {
    rmSync(tmpDir, { recursive: true, force: true });
    log(`Temp profile folder cleaned up.`);
  } catch {
    // Non-fatal — OS will clean it eventually
  }
}

// ─── STEP 1 – ChatGPT prompt extraction ──────────────────────────────────────

async function extractPromptsFromChatGPT(page) {
  const MASTER_PROMPT = await planReel();
  log(`STEP 1 ▶ Hook  : ${VIDEO_HOOK || "(ChatGPT invents one)"}`);
  log(`STEP 1 ▶ Topic : ${VIDEO_TOPIC || "(ChatGPT picks one)"}`);
  log(`STEP 1 ▶ Format: ${FORMATS[PLAN.format]?.name ?? "ChatGPT picks"} [${PLAN.source}]`);
  if (PLAN.source === "trend") {
    log("STEP 1 ▶ ChatGPT picks the strongest trending Short and builds an original Reel on it.");
  } else if (PLAN.source !== "forced") {
    log(`STEP 1 ▶ Picked at random, avoiding the last ${HISTORY_SIZE} topic(s).`);
  }
  log("STEP 1 ▶ Navigating to ChatGPT …");
  // Composer, send, completion and reply reading all live in fb/chatgpt.mjs.
  let rawText = "";
  try {
    rawText = await askChatGPT(page, MASTER_PROMPT, {
      startTimeoutMs: CHATGPT_GENERATION_TIMEOUT_MS,
      onLog: (m) => log(`STEP 1 ▶ ${m}`),
    });
  } catch (e) {
    throw new Error(`STEP 1 ✖ ${e.message.split("\n")[0]}`);
  }

  if (!rawText) {
    throw new Error("STEP 1 ✖ Could not extract any text from ChatGPT response.");
  }

  log(`STEP 1 ▶ Raw response received (${rawText.length} chars). Parsing …`);

  // ── Save the metadata block (title / voiceover / description / tags) ──
  const metaMatch = rawText.match(/<META>([\s\S]*?)<\/META>/i);
  if (metaMatch) {
    // ChatGPT's innerText collapses the block onto one line — put each
    // field back on its own line so the file is readable and greppable.
    // FORMAT / INSPIRED_BY are plan bookkeeping, not publishing metadata:
    // read and remove them first (readPlanMeta strips only their own short
    // values), so they never reach flow-metadata.txt or cut a caption.
    const planMeta = readPlanMeta(metaMatch[1], PLAN.format, (PLAN.trends || []).map((t) => t.id));
    let meta = planMeta.meta
      .trim()
      .replace(/\s*(TITLE|VOICEOVER|DESCRIPTION|TAGS|TOPIC):\s*/gi, (m, key) => `\n${key.toUpperCase()}: `)
      .trim();
    if (!PLAN.format) log(`STEP 1 ▶ ChatGPT chose format: ${FORMATS[planMeta.format].name}`);
    PLAN.format = planMeta.format;
    PLAN.inspiredBy = planMeta.inspiredBy;
    if (PLAN.inspiredBy) log(`STEP 1 ▶ Inspired by: https://www.youtube.com/shorts/${PLAN.inspiredBy}`);
    else if (PLAN.source === "trend") log("STEP 1 ⚠ ChatGPT did not say which trending Short it built on.");
    // ChatGPT has echoed the template's instruction as the title
    // ('exactly "Hook", no emoji, nothing added'). A known hook IS the title;
    // otherwise keep only the quoted part and drop any trailing instruction.
    meta = meta.replace(/^TITLE:\s*(.+)$/mi, (m, raw) => {
      if (VIDEO_HOOK) return `TITLE: ${VIDEO_HOOK}`;
      const quoted = raw.match(/["“]([^"”]{3,})["”]/);
      const t = (quoted ? quoted[1] : raw)
        .replace(/^exactly\s+/i, "")
        .replace(/,?\s*no emoji.*$/i, "")
        .replace(/^<|>$/g, "")
        .trim();
      return `TITLE: ${t}`;
    });
    try {
      writeFileSync(META_OUTPUT_FILE, meta + "\n", "utf8");
      log(`STEP 1 ▶ Metadata saved to ${META_OUTPUT_FILE}`);
    } catch (e) {
      log(`STEP 1 ⚠ Could not write metadata file: ${e.message}`);
    }
    const title = meta.match(/^TITLE:\s*(.+)$/mi);
    if (title) log(`STEP 1 ▶ Title: ${title[1].trim()}`);
    // Generated mode: the hook is the title, and ChatGPT reports its topic.
    if (!VIDEO_HOOK && title) VIDEO_HOOK = title[1].trim().replace(/^["“]|["”]$/g, "");
    const topic = meta.match(/^TOPIC:\s*(.+)$/mi);
    if (!VIDEO_TOPIC) {
      VIDEO_TOPIC = topic ? topic[1].trim() : VIDEO_HOOK;
      log(`STEP 1 ▶ ChatGPT picked topic: ${VIDEO_TOPIC}`);
    }
  } else {
    log("STEP 1 ⚠ No <META> block found in the response.");
  }

  // ── Isolate the prompts block, falling back to the whole reply ──
  const promptsMatch = rawText.match(/<PROMPTS>([\s\S]*?)<\/PROMPTS>/i);
  if (!promptsMatch) {
    log("STEP 1 ⚠ No <PROMPTS> block found — falling back to splitting the whole reply.");
  }
  const promptsBlock = promptsMatch ? promptsMatch[1] : rawText;

  // ChatGPT's UI chrome leaks into innerText; strip it and any stray markers.
  const UI_NOISE = /^(Edit|Copy|Copy code|Retry|Regenerate|Share|Good response|Bad response|\d+\/\d+)$/i;
  const clean = (s) =>
    s
      .split("\n")
      .filter((line) => !UI_NOISE.test(line.trim()))
      .join("\n")
      .replace(/<\/?(PROMPTS|META)>/gi, "")
      // Leaked slot names and labels: "<segment 1 prompt>", "Segment 2:",
      // "first segment prompt:", "1." — Flow would otherwise receive them.
      .replace(/^\s*<\s*segment\s*\d\s*prompt\s*>\s*/i, "")
      .replace(
        /^\s*(?:(?:first|second|third|1st|2nd|3rd)\s+segment(?:\s+prompt)?|segment\s*\d+(?:\s+prompt)?)\s*[:.\-–—]\s*/i,
        ""
      )
      .replace(/^\s*\d+[.)]\s*/, "")
      .trim();

  let prompts = promptsBlock
    .split(DELIMITER)
    .map(clean)
    .filter((s) => s.length > 0);

  // ChatGPT periodically ignores the ||| delimiter and separates the three
  // prompts with blank lines instead. The reply is otherwise perfect — only
  // the separator differs — so paragraph-splitting recovers it rather than
  // discarding a good generation and burning another round trip.
  // Segment prompts run to several hundred characters, so the length floor
  // drops stray labels and fragments without touching real prompts.
  if (prompts.length < SEGMENTS) {
    const paragraphs = promptsBlock
      .split(/\n\s*\n+/)
      .map(clean)
      .filter((s) => s.length > 80);

    if (paragraphs.length >= SEGMENTS) {
      log(
        `STEP 1 \u26a0 Reply had no "${DELIMITER}" delimiter \u2014 recovered ` +
        `${paragraphs.length} prompt(s) by splitting on blank lines.`
      );
      prompts = paragraphs;
    }
  }

  if (prompts.length < SEGMENTS) {
    throw new Error(
      `STEP 1 ✖ Parsing yielded only ${prompts.length} prompt(s) (expected ${SEGMENTS}).\n` +
      `Raw text:\n${rawText}`
    );
  }

  const final = prompts.slice(0, SEGMENTS);
  final.forEach((p, i) =>
    log(`STEP 1 ▶ Prompt ${i + 1} (${p.length} chars): "${p.substring(0, 90).replace(/\n/g, " ")}…"`)
  );
  // Record it only now — a failed parse should not burn the topic.
  if (PLAN.source !== "forced" && VIDEO_TOPIC) rememberTopic(VIDEO_TOPIC);
  if (PLAN.inspiredBy) rememberTrend(PLAN.inspiredBy);

  try {
    writeFileSync(
      PROMPTS_CACHE_FILE,
      JSON.stringify(
        { topic: VIDEO_TOPIC, hook: VIDEO_HOOK, format: PLAN.format, source: PLAN.source, inspiredBy: PLAN.inspiredBy || null, at: new Date().toISOString(), prompts: final },
        null, 2
      ) + "\n",
      "utf8"
    );
    log(`STEP 1 \u25b6 Prompts cached to ${PROMPTS_CACHE_FILE} (reusable if a later stage fails).`);
  } catch (e) {
    log(`STEP 1 \u26a0 Could not cache prompts: ${e.message}`);
  }

  log(`STEP 1 ✔ Successfully extracted ${final.length} prompts.`);
  return final;
}

/**
 * Selects a tab in Flow's generation-settings popover.
 * Tabs expose role="tab" + aria-selected, so we can skip clicks that are no-ops.
 */
async function selectFlowTab(page, label, { exact = false } = {}) {
  const tab = exact
    ? page.getByRole("tab", { name: label, exact: true }).first()
    : page.locator(`[role="tab"]:has-text("${label}")`).first();

  if (!(await tab.isVisible().catch(() => false))) {
    log(`STEP 2 \u26a0 Tab "${label}" not visible — skipping.`);
    return false;
  }
  if ((await tab.getAttribute("aria-selected").catch(() => null)) === "true") {
    log(`STEP 2 \u25b6 "${label}" already selected.`);
    return true;
  }
  await tab.click();
  await sleep(1_200);
  log(`STEP 2 \u25b6 Selected "${label}".`);
  return true;
}

/**
 * Clicks one option in Flow's settings popover by its exact visible label.
 *
 * The 2026-09 redesign renders these as plain buttons, not role="tab" with
 * aria-selected, so there is no reliable "already selected" signal to read.
 * Clicking an option that is already active is harmless, so this just clicks
 * and the caller verifies the outcome from the settings chip afterwards.
 */
async function pickFlowOption(page, label) {
  const exact = new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i");

  for (const locator of [
    page.getByRole("button", { name: exact }),
    page.getByRole("radio", { name: exact }),
    page.getByRole("tab", { name: exact }),
    page.locator('button, [role="button"]').filter({ hasText: exact }),
  ]) {
    const el = await firstVisibleIn(locator);
    if (!el) continue;
    await el.click({ timeout: 8_000 }).catch(() => {});
    await sleep(900);
    return true;
  }

  log(`STEP 2 \u26a0 Setting "${label}" not found in the popover.`);
  return false;
}

/** First genuinely visible match of a locator, or null. */
async function firstVisibleIn(locator) {
  const n = await locator.count().catch(() => 0);
  for (let i = 0; i < n; i++) {
    const el = locator.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    const box = await el.boundingBox().catch(() => null);
    if (box && box.width > 0 && box.height > 0) return el;
  }
  return null;
}

/**
 * Forces Flow's generation settings to Video / 9:16 / 720p / 10s / x1.
 *
 * Rewritten for Flow's 2026-09 redesign (labs.google/fx/tools/flow moved to
 * flow.google.com). What changed:
 *   - the chip is now button[aria-label="Settings trigger"]
 *   - options are plain buttons, not role="tab" with aria-selected
 *   - a RESOLUTION row appeared, defaulting to 360p
 *   - defaults are 16:9 / 360p / 8s / x2 — every one of them wrong for a Reel
 * The chip's own text is read back afterwards as the post-condition, because
 * silently generating 360p landscape clips wastes credits and 15 minutes.
 */
async function configureFlowSettings(page) {
  log("STEP 2 \u25b6 Opening generation settings …");

  const chip =
    (await firstVisibleIn(page.locator('[aria-label="Settings trigger"]'))) ||
    (await firstVisibleIn(
      page.locator("button").filter({ hasText: /crop_(16_9|9_16|square|portrait|landscape)/ })
    ));

  if (!chip) {
    log("STEP 2 \u26a0 Settings chip not found — leaving current settings as they are.");
    return;
  }

  const before = ((await chip.innerText().catch(() => "")) || "").replace(/\n/g, " \u00b7 ");
  log(`STEP 2 \u25b6 Current settings: ${before}`);

  await chip.click();
  await sleep(2_500);

  // Video first: the resolution, duration and model rows only exist in Video mode.
  await pickFlowOption(page, "Video");
  await sleep(1_200);

  await pickFlowOption(page, FLOW_ASPECT);

  // Model lives in a dropdown labelled "Select model family".
  const modelBtn =
    (await firstVisibleIn(page.locator('[aria-label="Select model family"]'))) ||
    (await firstVisibleIn(page.locator('button:has-text("arrow_drop_down")')));

  if (modelBtn) {
    const current = ((await modelBtn.innerText().catch(() => "")) || "")
      .replace(/arrow_drop_down/g, "").replace(/\n/g, " ").trim();
    if (sameModel(current, FLOW_MODEL)) {
      log(`STEP 2 \u25b6 Model already "${current}".`);
    } else {
      log(`STEP 2 \u25b6 Model is "${current}" — switching to "${FLOW_MODEL}" …`);
      await modelBtn.click();
      await sleep(2_000);
      // The menu lists bare names ("Omni 1.2 Flash", "Veo 3.1 - Lite").
      // Compare on letters and digits only, so "Veo 3.1 Lite" still finds
      // "Veo 3.1 - Lite", and skip the dropdown button itself, whose text
      // carries the arrow_drop_down ligature.
      const options = page.locator('[role="option"], [role="menuitem"], [role="menuitemradio"], li, button');
      const n = await options.count().catch(() => 0);
      const offered = [];
      let opt = null;
      for (let k = 0; k < n; k++) {
        const el = options.nth(k);
        const text = ((await el.innerText().catch(() => "")) || "").trim();
        if (!text || /arrow_drop_down/.test(text) || !(await el.isVisible().catch(() => false))) continue;
        if (/^(omni|veo)\b/i.test(text)) offered.push(text);
        if (!opt && sameModel(text, FLOW_MODEL)) opt = el;
      }
      if (opt) {
        await opt.click();
        await sleep(1_500);
        log(`STEP 2 \u25b6 Model set to "${FLOW_MODEL}".`);
      } else {
        log(
          `STEP 2 \u26a0 Model "${FLOW_MODEL}" not in the list — keeping "${current}".` +
          (offered.length ? ` Flow offers: ${[...new Set(offered)].join(", ")} (set FLOW_MODEL in .env).` : "")
        );
        await page.keyboard.press("Escape").catch(() => {});
        await sleep(800);
      }
    }
  } else {
    log("STEP 2 \u26a0 Model dropdown not found.");
  }

  // Veo 3.1 - Lite labels its resolution buttons differently; the chip is
  // the truth, so only click when it does not already read the target.
  const chipNow = ((await chip.innerText().catch(() => "")) || "").toLowerCase();
  if (!chipNow.includes(FLOW_RESOLUTION.toLowerCase())) await pickFlowOption(page, FLOW_RESOLUTION);
  await setFlowLength(page, CLIP_SECONDS);
  await pickFlowOption(page, FLOW_COUNT);

  // The popover prints the price of ONE generation with these settings.
  const costPerClip = await page
    .evaluate(() => {
      const m = (document.body.innerText || "").match(/Generating will use\s+([\d,]+)\s+credits?/i);
      return m ? Number(m[1].replace(/,/g, "")) : null;
    })
    .catch(() => null);

  await page.keyboard.press("Escape").catch(() => {});
  await sleep(1_200);

  // ── post-condition: the chip must reflect what we asked for ──
  const after = ((await chip.innerText().catch(() => "")) || "").replace(/\n/g, " \u00b7 ");
  log(`STEP 2 \u25b6 Settings now: ${after}`);

  const wanted = [
    [FLOW_RESOLUTION, "resolution"],
    [FLOW_DURATION, "duration"],
    [FLOW_COUNT, "clip count"],
    [FLOW_ASPECT.replace(":", "_"), "aspect"],
  ];
  const missing = wanted.filter(([v]) => !after.toLowerCase().includes(v.toLowerCase()));

  if (missing.length > 0) {
    throw new Error(
      "STEP 2 \u2716 Could not set Flow to the required settings.\n" +
      `   Chip reads: ${after}\n` +
      `   Not applied: ${missing.map(([v, n]) => `${n} (${v})`).join(", ")}\n` +
      "   Generating now would spend credits on clips that cannot be used as a Reel.\n" +
      "   Flow's UI has probably changed again — re-probe the settings popover."
    );
  }
  return { costPerClip };
}

/** Model names compared on letters and digits only: "Veo 3.1 Lite" == "Veo 3.1 - Lite". */
function sameModel(a, b) {
  const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9.]/g, "");
  const x = norm(a);
  const y = norm(b);
  return Boolean(x && y) && (x === y || x.includes(y));
}

/**
 * Sets the clip length. Since 2026-12 this is a Length SLIDER (Omni: 3–10 s,
 * read back as "Length 10 Sec") rather than "8s"/"10s" buttons, which is why
 * "Setting 10s not found" was logged on every run. Models with a fixed length
 * (Veo 3.1 - Lite = 8 s) show no slider; the chip post-condition then checks
 * that the fixed length is the one the voiceover was budgeted for.
 */
async function setFlowLength(page, seconds) {
  const slider = await firstVisibleIn(page.locator('[role="slider"][aria-label="Length"], [role="slider"]'));
  if (!slider) {
    // Older UI: plain "8s"/"10s" buttons.
    if (await firstVisibleIn(page.getByRole("button", { name: new RegExp(`^\\s*${seconds}s\\s*$`) }))) {
      await pickFlowOption(page, `${seconds}s`);
    }
    return;
  }
  const read = () =>
    page
      .evaluate(() => {
        const m = (document.body.innerText || "").match(/Length\s*(\d+)\s*Sec/i);
        return m ? Number(m[1]) : null;
      })
      .catch(() => null);

  await slider.focus().catch(() => {});
  for (let i = 0; i < 15; i++) {
    const now = await read();
    if (now == null || now === seconds) break;
    await page.keyboard.press(now < seconds ? "ArrowRight" : "ArrowLeft");
    await sleep(400);
  }
  const final = await read();
  if (final !== seconds) log(`STEP 2 \u26a0 Length slider reads ${final ?? "?"} s, wanted ${seconds} s.`);
}

/**
 * The account's Flow credit balance, from the avatar menu
 * ("20 Google Flow credits · Credits refresh daily at 5:58 PM").
 * Returns null when it cannot be read — the caller then proceeds as before.
 */
async function readFlowCredits(page) {
  const before = page.url();
  // Flow's own "Account details" button sits on top of Google's avatar link
  // (which points at SignOutOptions) and is what opens the credits card.
  const avatar =
    (await firstVisibleIn(page.locator('[role="button"][aria-label="Account details"]'))) ||
    (await firstVisibleIn(page.locator('[aria-label="Account details"]')));
  if (!avatar) return null;
  await avatar.click({ timeout: 8_000 }).catch(() => {});

  let found = null;
  for (let waited = 0; waited < 6_000 && !found; waited += 500) {
    await sleep(500);
    found = await page
      .evaluate(() => {
        const text = document.body.innerText || "";
        const m = text.match(/([\d,]+)\s+Google Flow credits?/i);
        if (!m) return null;
        const r = text.match(/Credits refresh[^\n]*/i);
        return { balance: Number(m[1].replace(/,/g, "")), refresh: r ? r[0].trim() : "" };
      })
      .catch(() => null);
  }

  // Close the menu without touching anything in it.
  await page.keyboard.press("Escape").catch(() => {});
  await sleep(600);
  const close =
    (await firstVisibleIn(page.locator('[aria-label="Close account panel"]'))) ||
    (await firstVisibleIn(page.getByRole("button", { name: /^\s*Close\s*$/ })));
  if (close) await close.click({ timeout: 5_000 }).catch(() => {});
  if (page.url() !== before) {
    await page.goto(before, { waitUntil: "domcontentloaded" }).catch(() => {});
    await sleep(6_000);
  }
  return found;
}

// ─── STEP 2 – Google Flow injection ──────────────────────────────────────────

async function injectPromptsIntoFlow(page, prompts, { onGo } = {}) {
  log(`STEP 2 ▶ Opening Flow project …`);
  log(`STEP 2 ▶ ${FLOW_PROJECT_URL}`);
  await page.goto(FLOW_PROJECT_URL, { waitUntil: "domcontentloaded" });
  await sleep(9_000);

  if (!page.url().includes("/project/")) {
    throw new Error(
      `STEP 2 ✖ Did not land on the project page (now at ${page.url()}).\n` +
      "Check that FLOW_PROJECT_URL is correct and the profile is signed in to Flow."
    );
  }

  // First visit shows an onboarding card over the composer.
  for (const label of ["Got it", "Close", "Dismiss"]) {
    const b = page.locator(`button:has-text("${label}")`).first();
    if (await b.isVisible().catch(() => false)) {
      log(`STEP 2 ▶ Dismissing onboarding overlay ("${label}").`);
      await b.click().catch(() => {});
      await sleep(2_000);
      break;
    }
  }

  // Flow answers a project URL with its PUBLIC MARKETING PAGE when the profile
  // is not signed in — same URL, same /project/ path, no app. Without this
  // check that presents as a bare 30s "textbox not visible" timeout, which
  // says nothing about the actual cause.
  const surface = await page.evaluate(() => {
    const text = (document.body.innerText || "");
    return {
      // The redesign dropped role="textbox" from the composer, so counting it
      // returned 0 on a perfectly good project page and every run died claiming
      // Flow had served its marketing page. Judge on what the app actually
      // renders now — same signals preflight uses.
      composer:
        document.querySelectorAll('[contenteditable="true"]').length +
        (document.querySelector('[aria-label="Settings trigger"]') ? 1 : 0),
      landing: /Create with Google Flow|Explore Google AI|Our Models|See FAQ/i.test(text),
      signIn: /\bSign in\b|\bSign In\b/.test(text),
      title: document.title,
    };
  }).catch(() => ({ composer: 0, landing: false, signIn: false, title: "" }));

  if (surface.composer === 0 && (surface.landing || surface.signIn)) {
    try {
      await page.screenshot({ path: "./flow-signed-out.png" });
    } catch { /* non-fatal */ }
    throw new Error(
      "STEP 2 \u2716 Google Flow served its marketing page instead of the project.\n" +
      `   Page title: "${surface.title}"\n` +
      "   This browser profile is NOT signed in to Google Flow.\n" +
      "   Fix: open this URL in the SAME browser window, sign in, then re-run:\n" +
      `     ${FLOW_PROJECT_URL}\n` +
      "   Screenshot saved to ./flow-signed-out.png\n" +
      "   Your prompts are cached, so the retry skips ChatGPT:\n" +
      "     FLOW_STEPS=generate,download,voiceover,capcut,facebook npm run pipeline"
    );
  }

  // The composer is a contenteditable, NOT a textarea. Flow's 2026-09 redesign
  // dropped role="textbox" from it, so match on contenteditable and keep the
  // old selector as a fallback.
  const promptInput =
    (await firstVisibleIn(page.locator('div[role="textbox"][contenteditable="true"]'))) ||
    (await firstVisibleIn(page.locator('[contenteditable="true"]'))) ||
    (await firstVisibleIn(page.locator('div[role="textbox"]')));

  if (!promptInput) {
    try {
      await page.screenshot({ path: "./flow-no-composer.png" });
    } catch { /* non-fatal */ }
    throw new Error(
      "STEP 2 \u2716 Flow's prompt composer was not found.\n" +
      `   Page: ${page.url()}\n` +
      "   Flow's UI has changed. Screenshot: ./flow-no-composer.png"
    );
  }
  log("STEP 2 \u25b6 Composer found.");

  // Remember how many clips existed before we add any, so STEP 3 knows what
  // "new" means.
  const baselineClips = await countFlowVideos(page);
  // Informational only — the grid is virtualised, so this is a render-window
  // size, not a total. The labels are what STEP 3 actually compares against.
  const baselineLabels = await topClipLabels(page);
  log(`STEP 2 ▶ Project currently shows ${baselineClips} clip tile(s).`);
  let submitted = 0;

  // Balance first (avatar menu), then the settings popover, which states
  // what one generation with those settings costs.
  const credits = FLOW_CREDIT_CHECK ? await readFlowCredits(page).catch(() => null) : null;
  const { costPerClip } = (await configureFlowSettings(page)) || {};
  const need = costPerClip ? costPerClip * prompts.length : null;

  if (credits) log(`STEP 2 \u25b6 Flow balance: ${credits.balance} credits${credits.refresh ? ` (${credits.refresh})` : ""}.`);
  if (need) log(`STEP 2 \u25b6 This Reel costs ${costPerClip} credits per clip \u00d7 ${prompts.length} = ${need}.`);

  // A Reel needs ALL its clips. Starting one the balance cannot finish spent
  // 30 credits on a single clip, and the Reel was then padded with old clips
  // about other topics. Spend nothing instead and keep the credits.
  if (DRY_RUN && credits && need && credits.balance < need) {
    log(`STEP 2 \u25b6 DRY RUN — a real run would stop here: have ${credits.balance}, need ${need}.`);
  }
  if (!DRY_RUN && credits && need && credits.balance < need) {
    log(
      `STEP 2 \u26a0 Not enough Flow credits for a full Reel: have ${credits.balance}, need ${need}.\n` +
      "         Nothing submitted, so no credits were spent.\n" +
      `         ${credits.refresh || "Credits refresh daily"} — re-run after that.\n` +
      "         (A cheaper model lowers the cost: FLOW_MODEL in .env.)"
    );
    await page.keyboard.press("Escape").catch(() => {});
    return { baselineClips, baselineLabels, submitted: 0, creditShort: { ...credits, need } };
  }

  // The settings panel stays open and covers the composer and submit button.
  await page.keyboard.press("Escape").catch(() => {});
  await sleep(1_500);

  // Submit carries aria-label="Start generation" since the redesign; the
  // arrow_forward ligature still works as a fallback. A bare has-text("Create")
  // would also match the attachment button, so it is not used.
  //
  // This MUST be resolved after the prompt is typed, not before: Flow only
  // renders the button once the composer holds text, so looking it up on an
  // empty composer failed the whole run with "the UI has changed".
  const findSubmit = async () =>
    (await firstVisibleIn(page.locator('[aria-label="Start generation"]'))) ||
    (await firstVisibleIn(page.locator('button:has-text("arrow_forward")')));

  // When the account runs out of credits Flow REPLACES the submit button with
  // an info icon reading "Not enough credits to perform this action." There is
  // then no way to generate, and treating that as a missing selector reported
  // "the UI has changed" — which sent a whole debugging session down the wrong
  // path. Detect it explicitly and let STEP 3 fall back to the clips the
  // project already holds, so the daily Reel still publishes.
  const outOfCredits = async () =>
    Boolean(await firstVisibleIn(page.locator('[aria-label="Insufficient credits warning"]')));

  // Credits are sufficient (or unknown): the voiceover can start alongside.
  try { onGo?.(); } catch { /* the voiceover falls back to STEP 4 */ }

  for (let i = 0; i < prompts.length; i++) {
    const prompt = prompts[i];
    log(`\nSTEP 2 ▶ ── Segment ${i + 1} / ${prompts.length} ──`);
    log(`STEP 2 ▶ "${prompt.substring(0, 90).replace(/\n/g, " ")}…"`);

    await promptInput.waitFor({ state: "visible", timeout: 15_000 });
    await promptInput.click();
    await promptInput.fill("");
    await promptInput.fill(prompt);
    await sleep(1_000);

    const typed = (await promptInput.innerText().catch(() => "")).trim();
    if (!typed) {
      log("STEP 2 ⚠ Composer looks empty after fill — retyping with keyboard …");
      await promptInput.click();
      await page.keyboard.insertText(prompt);
      await sleep(1_000);
    }
    log(`STEP 2 ▶ Prompt entered (${typed.length || prompt.length} chars).`);

    if (await outOfCredits()) {
      log(
        "STEP 2 \u26a0 Google Flow is OUT OF CREDITS — cannot generate new video.\n" +
        "         Flow says: \"Not enough credits to perform this action.\"\n" +
        `         ${submitted} of ${prompts.length} clip(s) were submitted before it ran out.`
      );
      await promptInput.fill("").catch(() => {});
      break;
    }

    const submitButton = await findSubmit();

    if (DRY_RUN) {
      log("STEP 2 ▶ DRY RUN — not submitting, no credits spent.");
      log(`STEP 2 ▶ Submit button found: ${Boolean(submitButton)}`);
      await promptInput.fill("");
      if (!submitButton) {
        throw new Error(
          "STEP 2 \u2716 Flow's submit button was not found with a prompt typed — the UI has changed."
        );
      }
      continue;
    }

    if (!submitButton) {
      throw new Error(
        "STEP 2 \u2716 Flow's submit button was not found with a prompt typed — the UI has changed."
      );
    }

    await submitButton.click();
    submitted += 1;
    log("STEP 2 ▶ Submitted.");

    if (i < prompts.length - 1) {
      log(`STEP 2 ▶ Waiting ${FLOW_INTER_GENERATION_WAIT_MS / 1000} s before the next segment …`);
      await sleep(FLOW_INTER_GENERATION_WAIT_MS);
    }
  }

  // Base this on what was actually submitted, not on re-reading the credits
  // warning: the icon can be showing again simply because this run just spent
  // the last of the credits, which made a fully successful STEP 2 announce
  // "nothing submitted".
  if (submitted === 0 && !DRY_RUN) {
    log("\nSTEP 2 \u26a0 Nothing submitted — Flow is out of credits.");
  } else {
    log(
      DRY_RUN
        ? "\nSTEP 2 ✔ Dry run complete — selectors verified, nothing generated."
        : "\nSTEP 2 ✔ All segments submitted to Google Flow."
    );
  }

  return { baselineClips, baselineLabels, submitted };
}

// ─── STEP 3 – download the generated clips ───────────────────────────────────

/**
 * How many media tiles the project shows.
 *
 * Flow's 2026-09 redesign renders the grid as <img> thumbnails carrying
 * data-media-id, with a play overlay for videos — there are NO <video>
 * elements any more, so the old querySelectorAll("video") counted 0 forever
 * and STEP 3 waited out its whole timeout on a project that had rendered fine.
 */
async function countFlowVideos(page) {
  return countFlowVideoTiles(page);
}

/**
 * Flow renders asynchronously, so after submitting we wait for the media grid
 * to grow by the number of clips we asked for.
 */
/**
 * Titles of the newest tiles, read at the TOP of the grid.
 *
 * The grid is VIRTUALISED: it renders only the tiles near the viewport and
 * recycles the rest, so the tile COUNT moves with scroll position (54 unscrolled,
 * 44 after scrolling to the bottom) and is not a clip total. Waiting for
 * `baseline + expected` tiles therefore never finished — it chased a number that
 * changes on its own. Each tile carries the clip title in aria-label, which is a
 * stable identity, so new clips are detected by NEW TITLES instead.
 */
async function topClipLabels(page, n = 8) {
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await sleep(500);
  return page
    .evaluate(
      (k) =>
        [...document.querySelectorAll("flow-grid-tile-container:has(flow-video-tile)")]
          .slice(0, k)
          .map((e) => (e.getAttribute("aria-label") || "").trim())
          .filter(Boolean),
      n
    )
    .catch(() => []);
}

/**
 * The tiles added since `baseline` was read, i.e. those sitting ABOVE it.
 *
 * Titles are NOT unique: Flow auto-names clips, and a new "Typing code in
 * code editor" was dropped as "old" because an earlier clip had the same
 * name, so STEP 3 waited out its full timeout at 2/3. New clips push the old
 * grid down, so find where the baseline's leading run of titles now starts —
 * everything before that offset is new.
 */
function newestTiles(tiles, baseline) {
  if (baseline.length === 0) return tiles;
  const labels = tiles.map((t) => t.label);
  for (let k = 0; k < labels.length; k++) {
    const m = Math.min(3, baseline.length, labels.length - k);
    let match = true;
    for (let j = 0; j < m; j++) {
      if (labels[k + j] !== baseline[j]) { match = false; break; }
    }
    if (match) return tiles.slice(0, k);
  }
  return tiles;
}

async function waitForNewClips(page, baselineLabels, expected) {
  const deadline = Date.now() + CLIP_RENDER_TIMEOUT_MS;
  log(`STEP 3 \u25b6 Waiting for ${expected} new clip(s) — watching for new tiles …`);

  // A new tile appears the moment a generation is QUEUED, long before the clip
  // exists \u2014 segment 3 was reported "rendered" 17 s after submission, and the
  // downloader then sat on a still-rendering clip. So a new label only counts
  // once its tile stops showing progress (a % counter / generating text).
  const tileStates = () =>
    page
      .evaluate(() =>
        [...document.querySelectorAll("flow-grid-tile-container:has(flow-video-tile)")]
          .slice(0, 8)
          .map((e) => ({
            label: (e.getAttribute("aria-label") || "").trim(),
            busy: /\d{1,3}\s*%|generating|queued|rendering|processing/i.test(e.innerText || "") ||
              Boolean(e.querySelector('[role="progressbar"], mat-progress-spinner, mat-spinner, progress')),
          }))
          .filter((t) => t.label)
      )
      .catch(() => []);

  let seen = -1;
  let seenReady = -1;
  while (Date.now() < deadline) {
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    await sleep(500);
    const fresh = newestTiles(await tileStates(), baselineLabels || []);
    const ready = fresh.filter((t) => !t.busy);

    if (fresh.length !== seen || ready.length !== seenReady) {
      seen = fresh.length;
      seenReady = ready.length;
      log(`STEP 3 \u25b6 ${fresh.length}/${expected} new clip(s), ${ready.length} finished rendering.`);
    }
    if (ready.length >= expected) {
      log(`STEP 3 \u2714 All ${expected} clip(s) rendered.`);
      return true;
    }

    await sleep(10_000);
    await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
    await sleep(6_000);
  }

  log(
    `STEP 3 \u26a0 Timed out after ${CLIP_RENDER_TIMEOUT_MS / 1000} s — ` +
    `saw ${Math.max(seen, 0)} new clip(s), wanted ${expected}.`
  );
  log("STEP 3 \u26a0 Downloading whatever is present.");
  return false;
}

/**
 * How many VIDEO tiles the grid holds.
 *
 * Flow's redesign renders each tile as
 *   flow-grid-tile-container > flow-tile-container > flow-video-tile | flow-image-tile
 * and only IMAGE tiles carry a data-media-id. Counting [data-media-id] therefore
 * counted images only — which is why the downloader kept fetching .jpeg files
 * and why the grid "had 0 clips" while rendering fine.
 */
async function countFlowVideoTiles(page) {
  return page.evaluate(
    () => document.querySelectorAll("flow-grid-tile-container:has(flow-video-tile)").length
  );
}

/**
 * Positions of the video tiles, newest first.
 *
 * Ordering is geometric (top-to-bottom, left-to-right) because Flow lays the
 * newest media out first; sort order in the DOM is not dependable, and
 * exporting an item appears to bump its timestamp.
 */
async function videoTileOrder(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll("flow-grid-tile-container:has(flow-video-tile)")]
      .map((c, domIndex) => {
        const r = c.getBoundingClientRect();
        return { domIndex, y: Math.round(r.y), x: Math.round(r.x), w: r.width,
                 label: (c.getAttribute("aria-label") || "").slice(0, 60) };
      })
      .filter((t) => t.w > 0)
      .sort((a, b) => a.y - b.y || a.x - b.x)
  );
}

/**
 * Downloads the newest `count` clips.
 *
 * The redesign removed the direct media URLs the old version fetched. Each
 * item now has its own edit view at /project/<project>/edit/<mediaId>, with a
 * "Download media" button that opens a size submenu ("1K Original size") and
 * then fires a real browser download — so this drills through both levels and
 * hands the result to saveDownload(), which already knows how to find a file
 * that an attached Chrome saved to its own downloads folder.
 */
async function downloadFlowClips(page, count) {
  mkdirSync(CLIPS_DIR, { recursive: true });

  const project = FLOW_PROJECT_URL.replace(/\/+$/, "");
  const collected = [];
  let retries = 0;

  for (let index = 0; index < count; index++) {
    // Reload the grid each time: opening a clip navigates away from it, and a
    // video tile carries no id to navigate back to directly.
    await page.goto(project, { waitUntil: "domcontentloaded", timeout: CONFIG_NAV_MS }).catch(() => {});

    // Poll until the grid has rendered this clip's tile and stopped growing,
    // instead of a flat 9 s per clip.
    let order = [];
    for (let waited = 0, prev = -1; waited < 15_000; waited += 1_000) {
      await sleep(1_000);
      order = await videoTileOrder(page);
      if (order.length > index && order.length === prev) break;
      prev = order.length;
    }
    if (order.length === 0) {
      try {
        await page.screenshot({ path: "./flow-no-media.png" });
      } catch { /* non-fatal */ }
      throw new Error(
        "STEP 3 \u2716 No video tiles found on the project page.\n" +
        `   Page: ${page.url()}\n` +
        "   Flow's UI has changed. Screenshot: ./flow-no-media.png"
      );
    }

    if (index === 0) log(`STEP 3 \u25b6 ${order.length} video(s) in the grid; taking the newest ${count}.`);
    if (index >= order.length) {
      log(`STEP 3 \u26a0 Only ${order.length} video(s) available — wanted ${count}.`);
      break;
    }

    const tile = order[index];
    log(`STEP 3 \u25b6 Clip ${index + 1}/${count}: "${tile.label}"`);

    // ── capture the media URL the player fetches ──
    //
    // Flow's redesign removed the direct <video src> the old version read, and
    // its "Download scene" button starts an async export that never delivered
    // a file in testing ("Exporting your scene…" then nothing, 3 min per clip).
    // The edit view's PLAYER streams the clip, and that URL is fetchable
    // through the page's session.
    //
    // That host changed (verified live 2026-12-16): clips now come from
    // flow-content.google/video/<uuid>?Expires=…&Signature=… — neither
    // googlevideo.com/videoplayback nor a .mp4 suffix. Matching only the old
    // shapes left mediaUrl null forever, so every finished clip burned the
    // 8 s + 60 s waits and 4 retries below and was then skipped: STEP 3
    // looked hung for ~20 min after all renders had completed.
    //
    // The signed URL is also sitting on <video>.currentSrc once the player
    // loads, so poll the DOM as the primary source and the network response
    // (host or video/* content-type) as a backup.
    let mediaUrl = null;
    const onResponse = (res) => {
      if (mediaUrl) return;
      const u = res.url();
      let ct = "";
      try { ct = res.headers()["content-type"] || ""; } catch { /* headers gone */ }
      if (
        /videoplayback|\.mp4(\?|$)/.test(u) ||
        u.includes("flow-content.google/video/") ||
        ct.startsWith("video/")
      ) mediaUrl = u;
    };
    page.on("response", onResponse);

    const playerSrc = () =>
      page.evaluate(() => {
        const v = document.querySelector("video");
        if (!v) return "";
        const s = v.currentSrc || v.src || v.querySelector("source")?.src || "";
        return s.startsWith("http") ? s : "";
      }).catch(() => "");

    try {
      await page
        .locator("flow-grid-tile-container:has(flow-video-tile)")
        .nth(tile.domIndex)
        .click({ timeout: 15_000 })
        .catch((e) => log(`STEP 3 \u26a0 Could not open the tile: ${e.message.split("\n")[0]}`));

      // Poll DOM + network until the player sets a src. Press play once via
      // a JS click — a Playwright click stalls its full timeout on the
      // duplicate/hidden Play controls CapCut-style UIs park off-screen.
      let pressedPlay = false;
      for (let waited = 0; waited < 30_000 && !mediaUrl; waited += 500) {
        await sleep(500);
        mediaUrl = (await playerSrc()) || mediaUrl;
        if (!mediaUrl && !pressedPlay && waited >= 6_000) {
          pressedPlay = true;
          await page.evaluate(() => {
            const b = [...document.querySelectorAll("button")].find(
              (x) => x.getAttribute("aria-label") === "Play" || (x.innerText || "").includes("play_arrow")
            );
            if (b) b.click();
          }).catch(() => {});
        }
      }

      // The edit view intermittently never sets a src at all (black player,
      // empty src / readyState 0, observed live for 30 s on one clip).
      // One reload of the edit view recovers it far faster than the
      // outer retry loop, which re-navigates from the grid anyway.
      if (!mediaUrl) {
        await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
        for (let waited = 0; waited < 15_000 && !mediaUrl; waited += 500) {
          await sleep(500);
          mediaUrl = (await playerSrc()) || mediaUrl;
        }
      }
    } finally {
      page.off("response", onResponse);
    }

    if (!mediaUrl) {
      // Usually the clip is still rendering (its tile exists from the moment
      // it is queued). Give it time and retry the SAME clip rather than
      // dropping a segment from the Reel.
      if (retries < 4) {
        retries += 1;
        log(`STEP 3 \u26a0 Clip ${index + 1}: no media yet (still rendering?) — retry ${retries}/4 in 30 s …`);
        await sleep(30_000);
        index -= 1;
        continue;
      }
      log(`STEP 3 \u26a0 Clip ${index + 1}: no media URL seen — skipping.`);
      retries = 0;
      continue;
    }
    retries = 0;

    log(`STEP 3 \u25b6 Fetching ${mediaUrl.slice(0, 60)}…`);

    let buf;
    try {
      const res = await page.request.get(mediaUrl, { timeout: 180_000 });
      if (!res.ok()) {
        log(`STEP 3 \u26a0 Clip ${index + 1}: HTTP ${res.status()} fetching the media.`);
        continue;
      }
      buf = await res.body();
    } catch (e) {
      log(`STEP 3 \u26a0 Clip ${index + 1}: fetch failed — ${e.message.split("\n")[0]}`);
      continue;
    }

    // An MP4 carries an "ftyp" box near the start; anything else is an error
    // page dressed up as a 200.
    if (!buf.subarray(0, 64).includes(Buffer.from("ftyp"))) {
      log(`STEP 3 \u26a0 Clip ${index + 1}: ${buf.length} bytes but not an MP4 — skipping.`);
      continue;
    }

    // Stage first: writing straight to segment-N.mp4 would destroy the
    // previous good clip if this one turned out unusable.
    const staged = join(CLIPS_DIR, `.incoming-${index + 1}.mp4`);
    writeFileSync(staged, buf);

    collected.push(staged);
    log(`STEP 3 \u2714 Got clip ${collected.length}/${count} (${(buf.length / 1024 / 1024).toFixed(2)} MB).`);
  }

  if (collected.length === 0) {
    throw new Error("STEP 3 \u2716 No clips could be downloaded.");
  }

  // Flow lists newest first, so reverse into narrative order
  // (pain -> fix -> takeaway), and only now overwrite segment-N.mp4.
  collected.reverse();
  const files = [];
  for (let i = 0; i < collected.length; i++) {
    // ABSOLUTE: CapCut's file input is handed these paths directly, and the
    // stage that globs ./clips already yields absolute ones. Returning
    // relative paths here made STEP 5 upload nothing.
    const dest = resolve(CLIPS_DIR, `segment-${i + 1}.mp4`);
    cpSync(collected[i], dest);
    try { rmSync(collected[i], { force: true }); } catch { /* non-fatal */ }
    files.push(dest);
  }

  log(`STEP 3 \u2714 Downloaded ${files.length} clip(s) to ${CLIPS_DIR}`);
  return files;
}

// ─── STEP 4 – ElevenLabs voiceover ───────────────────────────────────────────

/** Pulls the VOICEOVER field out of the metadata file written by STEP 1. */
function readVoiceoverText() {
  if (!existsSync(META_OUTPUT_FILE)) {
    throw new Error(
      `STEP 4 ✖ ${META_OUTPUT_FILE} not found — run the chatgpt stage first, ` +
      "or point FLOW_META_FILE at an existing metadata file."
    );
  }
  const meta = readFileSync(META_OUTPUT_FILE, "utf8");
  const m = meta.match(/^VOICEOVER:\s*([\s\S]*?)(?=^[A-Z]+:|$)/mi);
  const text = (m ? m[1] : "").trim();
  if (!text) {
    throw new Error(`STEP 4 ✖ No VOICEOVER line found in ${META_OUTPUT_FILE}.`);
  }
  return text;
}

async function generateVoiceover(page) {
  const fit = fitScript(readVoiceoverText(), VO_WORDS);
  const text = fit.text;
  if (fit.dropped.length) {
    log(`STEP 4 ▶ Script was ${fit.before} words — trimmed to ${fit.after} (budget ${VO_WORDS}) so it fits the Reel.`);
    fit.dropped.forEach((d) => log(`STEP 4 ▶   dropped: "${d}"`));
  } else if (fit.after < fit.before) {
    log(`STEP 4 ▶ Script was ${fit.before} words — hard-cut to ${fit.after} (budget ${VO_WORDS}).`);
  }
  log(`STEP 4 ▶ Voiceover script: ${text.length} chars, ${fit.after} words`);
  log(`STEP 4 ▶ "${text.slice(0, 90)}…"`);

  log("STEP 4 ▶ Opening ElevenLabs text-to-speech …");
  await page.goto("https://elevenlabs.io/app/speech-synthesis/text-to-speech", {
    waitUntil: "domcontentloaded",
  });

  // Wait for the editor itself rather than a flat 11 s; the settle pause
  // after it lets late promo popups land before they are dismissed below.
  const editor = page.locator('textarea[data-testid="tts-editor"]');
  await editor.waitFor({ state: "visible", timeout: 25_000 }).catch(() => {});
  await sleep(2_000);
  if (!(await editor.isVisible().catch(() => false))) {
    log("STEP 4 ⚠ TTS editor not visible — you may need to log in to ElevenLabs.");
    log(`STEP 4 ⚠ Waiting up to ${MANUAL_LOGIN_TIMEOUT_MS / 1000} s …`);
    await editor.waitFor({ state: "visible", timeout: MANUAL_LOGIN_TIMEOUT_MS });
  }

  // Promo popups sit over the controls on a fresh session.
  for (const label of ["Close popup", "Dismiss"]) {
    const b = page.locator(`[aria-label="${label}"]`).first();
    if (await b.isVisible().catch(() => false)) {
      await b.click().catch(() => {});
      await sleep(1_200);
    }
  }

  // Voice / model are left at the account defaults unless overridden.
  // ElevenLabs moved both controls behind the Settings tab and dropped the old
  // tts-voice-selector / tts-model-selector test ids. The reads below are kept
  // for the log line but are capped at 3 s — on the default 30 s timeout each
  // missing selector silently cost 30 s of every run.
  const voiceSel = page.locator('[data-testid="tts-voice-selector"]');
  log(`STEP 4 ▶ Voice: ${(await voiceSel.innerText({ timeout: 3_000 }).catch(() => "account default")).trim()}`);
  if (TTS_VOICE) {
    log(`STEP 4 ▶ Switching voice to "${TTS_VOICE}" …`);
    await voiceSel.click().catch(() => {});
    await sleep(2_500);
    const opt = page.locator(`[role="option"], li, button`).filter({ hasText: TTS_VOICE }).first();
    if (await opt.isVisible().catch(() => false)) {
      await opt.click();
      await sleep(1_500);
      log(`STEP 4 ▶ Voice set to "${TTS_VOICE}".`);
    } else {
      log(`STEP 4 ⚠ Voice "${TTS_VOICE}" not found — keeping the current one.`);
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(800);
    }
  }

  const modelSel = page.locator('[data-testid="tts-model-selector"]');
  log(`STEP 4 ▶ Model: ${(await modelSel.innerText({ timeout: 3_000 }).catch(() => "account default")).trim()}`);
  if (TTS_MODEL) {
    log(`STEP 4 ▶ Switching model to "${TTS_MODEL}" …`);
    await modelSel.click().catch(() => {});
    await sleep(2_500);
    const opt = page.locator(`[role="option"], li, button`).filter({ hasText: TTS_MODEL }).first();
    if (await opt.isVisible().catch(() => false)) {
      await opt.click();
      await sleep(1_500);
      log(`STEP 4 ▶ Model set to "${TTS_MODEL}".`);
    } else {
      log(`STEP 4 ⚠ Model "${TTS_MODEL}" not found — keeping the current one.`);
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(800);
    }
  }

  log("STEP 4 ▶ Entering the script …");
  await editor.click();
  await editor.fill("");
  await editor.fill(text);
  await sleep(2_000);

  const generateBtn = page.locator('[data-testid="tts-generate"]');

  if (DRY_RUN) {
    log("STEP 4 ▶ DRY RUN — not generating, no ElevenLabs characters spent.");
    log(`STEP 4 ▶ Generate button visible: ${await generateBtn.isVisible().catch(() => false)}`);
    return null;
  }

  if (TTS_REUSE_LATEST) {
    log("STEP 4 ▶ FLOW_TTS_REUSE_LATEST set — skipping generation, taking the newest history item.");
  } else {
    await generateBtn.waitFor({ state: "visible", timeout: 20_000 });
    await generateBtn.click();
    log("STEP 4 ▶ Generating speech …");
    await sleep(8_000);
  }

  // Download from the History panel rather than the "Download latest" button.
  // That button is session-scoped: it only enables right after a generation in
  // the same page state and reads as disabled otherwise. The per-item history
  // button works whenever the audio exists.
  log("STEP 4 ▶ Opening History …");
  const historyTab = page
    .locator('[data-testid="tts-history-tab"], [aria-label="History"]')
    .first();
  if (await historyTab.isVisible().catch(() => false)) {
    await historyTab.click().catch(() => {});
    await sleep(5_000);
  }

  // The per-row download button is hover-gated: its wrapper carries
  // `md:hidden md:group-hover/item:flex`, so above the md breakpoint it has no
  // layout at all until its row is hovered. Polling the button on its own never
  // succeeds — it stays 0x0 forever. Wait for the row, then hover to reveal it.
  // Identify OUR generation by its SCRIPT TEXT — each history row renders the
  // script it was made from. Taking `.first()` is NOT safe: the list is full of
  // earlier generations, so before the new item renders the top row is still the
  // PREVIOUS one. That silently downloaded yesterday's audio and came within one
  // stage of publishing it over today's Reel.
  const rowsLoc = page.locator("li.eleven-list-item");
  const needle = text.replace(/\s+/g, " ").trim().slice(0, 40).toLowerCase();
  const deadline = Date.now() + TTS_TIMEOUT_MS;
  let histRow = null;

  while (Date.now() < deadline) {
    const n = await rowsLoc.count().catch(() => 0);

    if (TTS_REUSE_LATEST) {
      // Explicitly asked for the newest existing item; no new item is coming.
      if (n > 0) { histRow = rowsLoc.first(); break; }
    } else {
      // Only the newest few can be ours; scanning all 20 costs a round trip each.
      for (let i = 0; i < Math.min(n, 5); i++) {
        const t = (await rowsLoc.nth(i).innerText().catch(() => ""))
          .replace(/\s+/g, " ").trim().toLowerCase();
        if (t.includes(needle)) { histRow = rowsLoc.nth(i); break; }
      }
      if (histRow) break;
    }
    await sleep(4_000);
  }

  if (!histRow) {
    throw new Error(
      `STEP 4 ✖ This run's generation never appeared in History within ` +
      `${TTS_TIMEOUT_MS / 1000} s. The script starts "${text.slice(0, 50)}…". ` +
      "Check the ElevenLabs window: a quota/character limit shows an error toast " +
      "and creates NO history item, which looks identical to a slow render."
    );
  }

  // The per-row download button is hover-gated: its wrapper carries
  // `md:hidden md:group-hover/item:flex`, so above the md breakpoint it has no
  // layout at all until its row is hovered. Polling the button alone never
  // succeeds — it stays 0x0 forever.
  const histDownload = histRow.locator('[data-testid="history-download-button"]').first();
  await histRow.hover().catch(() => {});
  await sleep(600);
  await histDownload.waitFor({ state: "visible", timeout: 15_000 });
  log("STEP 4 ✔ Found THIS run's history item.");

  log("STEP 4 ▶ Downloading MP3 …");
  const dlStart = Date.now();
  await histRow.hover().catch(() => {});

  // Older builds download straight from this button; current ones open a
  // format menu. Listen for a download from BEFORE the click so a direct one
  // isn't missed, but move on as soon as the menu shows instead of burning a
  // fixed timeout on a download that is never coming.
  let download = null;
  const direct = page
    .waitForEvent("download", { timeout: 6_000 })
    .then((d) => { download = d; }, () => {});
  await histDownload.click();
  await Promise.race([
    direct,
    page.locator('[role="menu"]').first()
      .waitFor({ state: "visible", timeout: 6_000 }).catch(() => {}),
  ]);
  if (!download) download = await pickMp3FromDownloadMenu(page);

  const res = await saveDownload(download, VOICEOVER_FILE, {
    since: dlStart, pattern: /\.mp3$/i, tag: "STEP 4",
  });
  if (!res.ok) throw new Error(`STEP 4 ✖ ${res.why}`);
  const saved = VOICEOVER_FILE;

  const bytes = statSync(saved).size;
  log(`STEP 4 ✔ Voiceover saved to ${saved} (${(bytes / 1024).toFixed(0)} KB).`);
  await fitAudio(saved, voBudgetSeconds(SEGMENTS), (m) => log(`STEP 4 ▶ ${m}`))
    .catch((e) => log(`STEP 4 ⚠ Could not fit the voiceover length: ${e.message.split("\n")[0]}`));
  return saved;
}

/**
 * Walks ElevenLabs' history download menu to an actual MP3 download.
 *
 * The menu is nested (Radix): top level is "MP3 ▸ / WAV ▸ / Advanced ▸ / Save
 * to assets", and "MP3" is only a SUBMENU TRIGGER (aria-haspopup="menu").
 * Clicking it downloads nothing — the files are the leaves underneath
 * ("MP3 · 44.1kHz / 128kbps", "… / 192kbps", "… / 256kbps"). Higher bitrates
 * can be plan-locked (data-disabled), so only enabled leaves are considered.
 * A flat menu whose "MP3" item is itself a leaf (older builds) also works.
 */
async function pickMp3FromDownloadMenu(page) {
  log("STEP 4 ▶ Download opened a format menu — picking MP3 …");
  const menu = page.locator('[role="menu"]');

  const mp3Sub = menu
    .locator('[role="menuitem"][aria-haspopup="menu"]')
    .filter({ hasText: /^\s*mp3\s*$/i })
    .first();
  if (await mp3Sub.isVisible().catch(() => false)) {
    await mp3Sub.hover().catch(() => {});
    await sleep(500);
    if ((await mp3Sub.getAttribute("aria-expanded").catch(() => null)) !== "true") {
      await mp3Sub.click().catch(() => {});
    }
  }

  const leaves = menu
    .locator('[role="menuitem"]:not([aria-haspopup]):not([data-disabled]):not([aria-disabled="true"])')
    .filter({ hasText: /mp3/i });
  try {
    await leaves.first().waitFor({ state: "visible", timeout: 8_000 });
  } catch {
    const shown = await menu.allInnerTexts().catch(() => []);
    throw new Error(
      "STEP 4 ✖ ElevenLabs' download menu has no enabled MP3 option. " +
      `Menu showed: ${JSON.stringify(shown.join(" | ").replace(/\s+/g, " ").slice(0, 200))}`
    );
  }

  // 128 kbps is available on every plan, and CapCut re-encodes the audio anyway.
  let leaf = leaves.filter({ hasText: /128\s*kbps/i }).first();
  if (!(await leaf.isVisible().catch(() => false))) leaf = leaves.first();
  log(`STEP 4 ▶ Format: ${(await leaf.innerText()).replace(/\s+/g, " ").trim()}`);

  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 45_000 }),
    leaf.click(),
  ]);
  return download;
}


// ─── STEP 5 – CapCut assembly ────────────────────────────────────────────────

/**
 * Uploads the clips + voiceover into a fresh CapCut project and exports.
 *
 * Two things discovered by probing, which this relies on:
 *  - setInputFiles on the hidden multi-file input auto-appends the media to the
 *    timeline in upload order, so the 3 clips concatenate with no timeline
 *    interaction. This matters because CapCut's timeline is <canvas> — there
 *    are no selectors to drag.
 *  - Class names are build-hashed (upload-section-zwpvfa etc.), so only
 *    text-based selectors are used below.
 */
/**
 * Returns the first genuinely visible match, or null.
 * CapCut keeps duplicate controls parked off-screen, so .first() is unsafe.
 */
async function firstVisible(locator) {
  const n = await locator.count();
  for (let i = 0; i < n; i++) {
    const el = locator.nth(i);
    if (await el.isVisible().catch(() => false)) return el;
  }
  return null;
}

/** What CapCut's Export UI is showing right now (see assembleInCapCut). */
async function capcutExportState(page) {
  return page.evaluate(() => {
    const txt = document.body.innerText || "";
    // The progress modal runs in two phases, "20.0 %\nSaving..." then
    // "60.4 %\nExporting...". Anchoring the percentage on those words keeps
    // the toolbar's "100%" zoom level out of it.
    const pct = txt.match(/(\d{1,3}(?:\.\d+)?)\s*%\s*(?:Saving|Exporting)/i);
    return {
      settings: /Export settings/i.test(txt),
      share: /Share on social|Share for review/i.test(txt),
      exporting:
        Boolean(pct) ||
        // Not a bare "Saving…": the project's autosave indicator says that too.
        /Exporting(\.\.\.|…)|Cancel export|will not stop the export|video is being saved/i.test(txt),
      percent: pct ? pct[1] : null,
      failed: /export failed|failed to export/i.test(txt),
      coach: /Ready to export video/i.test(txt),
    };
  }).catch(() => ({}));
}

/**
 * The visible control whose whole text matches `exact`, lowest on screen.
 * The toolbar (y ≤ 60) is skipped: CapCut has Export buttons up there too.
 */
async function capcutPanelButton(page, loose, exact) {
  const all = page.locator('button, [role="button"]').filter({ hasText: loose });
  const n = await all.count().catch(() => 0);
  let best = null;
  let bestY = -1;
  for (let i = 0; i < n; i++) {
    const el = all.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    if (!exact.test((await el.innerText().catch(() => "")).trim())) continue;
    const bb = await el.boundingBox().catch(() => null);
    if (bb && bb.y > 60 && bb.y > bestY) { best = el; bestY = bb.y; }
  }
  return best;
}

/**
 * Picks CAPCUT_RESOLUTION in the open "Export settings" panel. Best effort:
 * a missing or Pro-locked option leaves CapCut's default and logs why.
 */
async function setCapCutResolution(page) {
  if (!CAPCUT_RESOLUTION) return;
  const want = CAPCUT_RESOLUTION.trim().toLowerCase();

  // The dropdown's current value is the resolution-looking leaf nearest the
  // "Resolution" label; CapCut renders it as a styled div, not a <select>.
  const readValue = () => page.evaluate(() => {
    const visible = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const label = [...document.querySelectorAll("body *")].find(
      (e) => e.children.length === 0 && e.textContent.trim() === "Resolution" && visible(e)
    );
    if (!label) return null;
    for (let box = label.parentElement, up = 0; box && up < 4; box = box.parentElement, up++) {
      const leaf = [...box.querySelectorAll("*")].find(
        (e) => e.children.length === 0 && /^(\d{3,4}p|[248]K)$/i.test(e.textContent.trim()) && visible(e)
      );
      if (leaf) {
        const r = leaf.getBoundingClientRect();
        return { value: leaf.textContent.trim(), x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }
    }
    return null;
  }).catch(() => null);

  const current = await readValue();
  if (!current) {
    log("STEP 5 ⚠ Resolution control not found — keeping CapCut's default.");
    return;
  }
  if (current.value.toLowerCase() === want) {
    log(`STEP 5 ▶ Export resolution already ${current.value}.`);
    return;
  }

  await page.mouse.click(current.x, current.y);
  await sleep(800);
  const option = await page.evaluate(({ want, fromY }) => {
    const opts = [...document.querySelectorAll("body *")]
      .filter((e) => e.children.length === 0 && e.textContent.trim().toLowerCase() === want)
      .map((e) => ({ e, r: e.getBoundingClientRect() }))
      .filter((o) => o.r.width > 0 && o.r.height > 0 && Math.abs(o.r.y - fromY) > 4);
    if (opts.length === 0) return null;
    const { e, r } = opts[0];
    const row = e.parentElement?.parentElement || e.parentElement;
    return {
      x: r.x + r.width / 2,
      y: r.y + r.height / 2,
      locked: /\bpro\b|upgrade/i.test(row?.innerText || ""),
    };
  }, { want, fromY: current.y }).catch(() => null);

  if (!option || option.locked) {
    log(`STEP 5 ⚠ ${CAPCUT_RESOLUTION} is ${option ? "locked behind CapCut Pro" : "not offered"} — keeping ${current.value}.`);
    await page.keyboard.press("Escape").catch(() => {});
    await sleep(500);
    return;
  }

  await page.mouse.click(option.x, option.y);
  await sleep(800);
  const after = await readValue();
  log(after?.value?.toLowerCase() === want
    ? `STEP 5 ▶ Export resolution set to ${after.value} (was ${current.value}).`
    : `STEP 5 ⚠ Resolution still reads ${after?.value || "?"} — exporting at that.`);
}

/**
 * Drives CapCut's known Export shape: share menu → Download → Export settings
 * → Export → progress modal → download. Returns { file } on success,
 * { exportStarted } when the render began but no file arrived, or { why }
 * when the UI did not match so the caller can fall back to probing.
 */
async function capcutGuidedExport(page) {
  // A listener rather than waitForEvent: no pending timer outlives this call,
  // and a download fired by any click below is caught.
  let download = null;
  const onDownload = (d) => { if (!download) download = d; };
  page.on("download", onDownload);

  try {
    let st = await capcutExportState(page);

    if (st.share && !st.settings && !st.exporting) {
      const row = await capcutPanelButton(page, /Download/, /^Download$/);
      if (!row) return { why: "share menu has no Download row" };
      log('STEP 5 ▶ Share menu → "Download" …');
      await row.click().catch(() => {});
      for (let i = 0; i < 20; i++) {
        await sleep(500);
        st = await capcutExportState(page);
        if (st.settings || st.exporting || download) break;
      }
    }

    const started = Date.now();
    if (st.settings && !st.exporting) {
      await setCapCutResolution(page);
      const go = await capcutPanelButton(page, /Export/, /^Export$/);
      if (!go) return { why: "Export settings has no Export button" };
      try {
        await page.screenshot({ path: CAPCUT_EXPORT_SHOT });
      } catch { /* non-fatal */ }
      log('STEP 5 ▶ Export settings → "Export" …');
      await go.click().catch(() => {});
      await sleep(2_000);
      st = await capcutExportState(page);
    }

    if (!st.exporting && !download) {
      return { why: `unrecognised state ${JSON.stringify(st)}` };
    }

    log(`STEP 5 ▶ CapCut is rendering — waiting up to ${CAPCUT_EXPORT_TIMEOUT_MS / 1000} s …`);
    let lastPct = null;
    let lastLog = 0;
    while (!download && Date.now() - started < CAPCUT_EXPORT_TIMEOUT_MS) {
      await sleep(2_000);
      st = await capcutExportState(page);
      if (st.failed) {
        log("STEP 5 ✖ CapCut reported the export failed.");
        return { exportStarted: true };
      }
      if (st.percent && st.percent !== lastPct && Date.now() - lastLog > 10_000) {
        log(`STEP 5 ▶ Rendering … ${st.percent} %`);
        lastPct = st.percent;
        lastLog = Date.now();
      }
    }
    if (!download) return { exportStarted: true };

    const saved = await saveDownload(download, FINAL_VIDEO_FILE, {
      since: started, pattern: /\.mp4$/i, tag: "STEP 5",
    });
    if (!saved.ok) throw new Error(`STEP 5 ✖ ${saved.why}`);
    const mb = (statSync(FINAL_VIDEO_FILE).size / 1024 / 1024).toFixed(2);
    log(`STEP 5 ✔ Final video saved to ${FINAL_VIDEO_FILE} (${mb} MB).`);
    return { file: FINAL_VIDEO_FILE };
  } finally {
    page.off("download", onDownload);
  }
}

/**
 * Completes Google's OAuth popup: "Choose an account" -> the account row ->
 * any "Continue" confirmation.
 *
 * This is not a security bypass. The browser is already authenticated with
 * Google; the popup is only asking WHICH signed-in account to hand to the app,
 * which is a plain UI choice. FLOW_GOOGLE_EMAIL pins it when the profile holds
 * more than one account.
 */
async function handleGoogleAccountChooser(popup) {
  const wanted = process.env.FLOW_GOOGLE_EMAIL || "";

  await popup.waitForLoadState("domcontentloaded").catch(() => {});
  await sleep(3_000);

  for (let round = 1; round <= 4; round++) {
    if (popup.isClosed()) {
      log("STEP 5 ▶ OAuth popup closed — sign-in handshake finished.");
      return true;
    }

    // Account rows carry the email; prefer the configured one when given.
    const rows = wanted
      ? popup.locator(`[data-identifier="${wanted}"], li:has-text("${wanted}"), div:has-text("${wanted}")`)
      : popup.locator('[data-identifier], li[class*="account"], div[role="link"]:has-text("@"), li:has-text("@")');

    const row = rows.first();
    if (await row.isVisible().catch(() => false)) {
      const label = ((await row.innerText().catch(() => "")) || "").split("\n")[0].slice(0, 44);
      log(`STEP 5 ▶ Selecting Google account "${label}" …`);
      await row.click({ timeout: 10_000 }).catch(() => {});
      await sleep(4_000);
      continue;
    }

    // Some flows end on a Continue / Allow confirmation.
    const confirm = popup
      .locator('button, [role="button"]')
      .filter({ hasText: /^\s*(Continue|Allow|Confirm|Next)\s*$/i })
      .first();

    if (await confirm.isVisible().catch(() => false)) {
      log("STEP 5 ▶ Confirming the OAuth consent screen …");
      await confirm.click({ timeout: 10_000 }).catch(() => {});
      await sleep(4_000);
      continue;
    }

    // Nothing actionable — give the popup a chance to close on its own.
    await popup.waitForEvent("close", { timeout: 20_000 }).catch(() => {});
    if (popup.isClosed()) return true;

    const head = await popup.evaluate(() => (document.body.innerText || "").replace(/\s+/g, " ").slice(0, 160)).catch(() => "");
    log(`STEP 5 ⚠ OAuth popup still open (round ${round}): "${head}"`);
  }

  return popup.isClosed();
}

/**
 * Signs CapCut in using the Google account this browser already holds.
 *
 * CapCut's "Welcome to CapCut" modal offers "Continue as @<account>" — an
 * ordinary OAuth continue button backed by the live Google session, not a
 * human-verification challenge, so driving it is legitimate. Google's one-tap
 * card ("Continue as <name>") is also handled, since it renders inside a
 * cross-origin accounts.google.com iframe and needs a frame locator.
 *
 * Returns true once the sign-in wall is gone.
 */
/**
 * Reads CapCut's sign-in state from the page text.
 *
 * Must NOT treat every .lv-modal-wrapper as a sign-in wall: CapCut reuses that
 * class for its "CapCut Pro $0.99" promo and other upsells, which show up on
 * signed-in sessions too. Keying on the modal alone failed signed-in accounts
 * with "CapCut is NOT signed in" whenever an ad happened to be open.
 */
async function capcutAuthState(page) {
  return page.evaluate(() => {
    const SIGN_IN = /Sign in to upload items|will not be saved permanently|Welcome to CapCut|Continue with Google|Continue as @/i;
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
    };
    const modals = [...document.querySelectorAll(".lv-modal-wrapper")].filter(visible);
    return {
      signInWall: /Sign in to upload items|will not be saved permanently|Welcome to CapCut/i.test(document.body.innerText || "") ||
        modals.some((m) => SIGN_IN.test(m.innerText || "")),
      promoModals: modals.filter((m) => !SIGN_IN.test(m.innerText || "")).length,
    };
  }).catch(() => ({ signInWall: false, promoModals: 0 }));
}

/**
 * Closes CapCut's non-auth popups (Pro promo modal, "Daily sign-in" credits
 * card) so they cannot intercept clicks later in the stage.
 */
async function dismissCapCutPromos(page) {
  for (let i = 0; i < 4; i++) {
    const { signInWall, promoModals } = await capcutAuthState(page);
    if (signInWall || promoModals === 0) break;
    log("STEP 5 ▶ Closing a CapCut promo popup …");
    const close = page
      .locator('.lv-modal-wrapper .lv-modal-close-icon, .lv-modal-wrapper [aria-label="Close"], .lv-modal-wrapper [class*="close"]')
      .first();
    if (await close.isVisible().catch(() => false)) {
      await close.click({ timeout: 5_000 }).catch(() => {});
    } else {
      await page.keyboard.press("Escape").catch(() => {});
    }
    await sleep(1_500);
  }
  // The "Daily sign-in" credits card is a popover, not a modal — Escape closes it.
  if (await page.getByText(/^\s*Daily sign-in\s*$/i).first().isVisible().catch(() => false)) {
    await page.keyboard.press("Escape").catch(() => {});
    await sleep(1_000);
  }
}

async function signInToCapCut(page) {
  const wallGone = async () => !(await capcutAuthState(page)).signInWall;

  // 1. CapCut's own "Continue as @user…" button (same origin).
  const inPage = page
    .locator('button, [role="button"], .lv-modal-wrapper *')
    .filter({ hasText: /^\s*Continue as @|^\s*Continue with Google\s*$/i })
    .first();

  if (await inPage.isVisible().catch(() => false)) {
    const label = ((await inPage.innerText().catch(() => "")) || "").trim().slice(0, 40);
    log(`STEP 5 ▶ Clicking CapCut's "${label}" …`);
    // The OAuth handshake may happen in a popup; tolerate either shape.
    const [popup] = await Promise.all([
      page.context().waitForEvent("page", { timeout: 12_000 }).catch(() => null),
      inPage.click({ timeout: 15_000 }).catch(() => {}),
    ]);
    if (popup) {
      log("STEP 5 ▶ Google OAuth popup opened — choosing the account …");
      await handleGoogleAccountChooser(popup);
    }

    // The editor keeps showing "Sign in to upload items" until it is reloaded,
    // even though the OAuth handshake has already written the session cookies.
    // Without this reload the sign-in looks like a failure when it succeeded.
    log("STEP 5 ▶ Reloading the editor to pick up the new session …");
    await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
    await sleep(CAPCUT_LOAD_WAIT_MS);

    for (let i = 0; i < 20; i++) {
      if (await wallGone()) {
        log("STEP 5 ✔ CapCut signed in.");
        return true;
      }
      await sleep(3_000);
    }
  }

  // 2. Google's one-tap card, which lives in a cross-origin iframe.
  const oneTap = page
    .frameLocator('iframe[src*="accounts.google.com"]')
    .locator('button, [role="button"], div')
    .filter({ hasText: /^\s*Continue as\s+\S+/i })
    .first();

  if (await oneTap.isVisible().catch(() => false)) {
    log("STEP 5 ▶ Using Google's one-tap sign-in card …");
    await oneTap.click({ timeout: 15_000 }).catch(() => {});
    for (let i = 0; i < 20; i++) {
      await sleep(3_000);
      if (await wallGone()) {
        log("STEP 5 ✔ CapCut signed in via Google one-tap.");
        return true;
      }
    }
  }

  return wallGone();
}

async function assembleInCapCut(page, clipFiles, voiceFile) {
  const uploads = [...clipFiles];
  if (voiceFile && existsSync(voiceFile)) {
    uploads.push(resolve(voiceFile));
  } else {
    log("STEP 5 ⚠ No voiceover file — assembling video only.");
  }

  if (uploads.length === 0) {
    throw new Error("STEP 5 ✖ Nothing to upload. Run the download stage first.");
  }

  log("STEP 5 ▶ Opening CapCut editor …");
  await page.goto("https://www.capcut.com/editor", { waitUntil: "domcontentloaded" });
  await sleep(CAPCUT_LOAD_WAIT_MS);

  // CapCut opens a "Welcome to CapCut" sign-in modal when the profile has no
  // session, and that modal intercepts pointer events for the whole page. The
  // symptom is a click that retries for 30s against
  // <div class="lv-modal-wrapper …> — which says nothing about the real cause.
  // Worse, an unsigned session warns "projects will not be saved permanently",
  // so even a dismissed modal would give an export that cannot be relied on.
  await dismissCapCutPromos(page);
  const capcutAuth = await capcutAuthState(page);

  if (capcutAuth.signInWall) {
    log("STEP 5 ⚠ CapCut is not signed in — trying the Google sign-in on the modal …");

    if (await signInToCapCut(page)) {
      // Give the editor a moment to re-render as a signed-in session.
      await sleep(6_000);
      await dismissCapCutPromos(page);
    } else {
    try {
      await page.screenshot({ path: "./capcut-signed-out.png" });
    } catch { /* non-fatal */ }
    throw new Error(
      "STEP 5 \u2716 CapCut is NOT signed in.\n" +
      "   Its sign-in modal blocks every click, and an unsigned session will not\n" +
      "   save the project or produce a reliable export.\n" +
      "   Fix: in the SAME browser window, open https://www.capcut.com/editor,\n" +
      "   sign in (Continue with Google), then re-run:\n" +
      "     FLOW_STEPS=capcut,facebook npm run pipeline\n" +
      "   Screenshot saved to ./capcut-signed-out.png"
    );
    }
  }

  // Workspace confirmation dialog on a fresh project.
  const ok = page.locator('button:has-text("OK")').first();
  if (await ok.isVisible().catch(() => false)) {
    log("STEP 5 ▶ Dismissing workspace dialog.");
    await ok.click().catch(() => {});
    await sleep(3_000);
  }

  // MUST require accept="…video…". CapCut's Seedance AI panel added its own
  // input[type=file][multiple] that accepts image/* ONLY, and it sits earlier
  // in the DOM — so .first() handed our MP4s to the image picker, which
  // discarded them silently and STEP 5 died with "no media was added".
  const fileInput = page
    .locator('input[type="file"][multiple][accept*="video"]')
    .first();

  if ((await fileInput.count()) === 0) {
    throw new Error(
      "STEP 5 ✖ CapCut's video upload input not found — you may need to log in, " +
      "or the editor did not finish loading."
    );
  }

  log(`STEP 5 ▶ Uploading ${uploads.length} file(s) …`);
  uploads.forEach((u, i) => log(`STEP 5 ▶   ${i + 1}. ${u}`));
  await fileInput.setInputFiles(uploads);

  // Uploads go to CapCut's cloud, then get transcoded. Watch for both.
  log("STEP 5 ▶ Waiting for uploads to process …");
  const deadline = Date.now() + CAPCUT_UPLOAD_TIMEOUT_MS;
  let added = 0;
  let failed = 0;

  while (Date.now() < deadline) {
    await sleep(10_000);
    const st = await page.evaluate(() => {
      const txt = document.body.innerText;
      return {
        added: (txt.match(/Added/g) || []).length,
        failed: (txt.match(/Couldn't transcode|Upload failed/gi) || []).length,
        duration: (txt.match(/00:\d\d:\d\d/g) || []).slice(-1)[0] || null,
      };
    });
    if (st.added !== added || st.failed !== failed) {
      log(`STEP 5 ▶ added=${st.added} failed=${st.failed} timeline=${st.duration || "?"}`);
      added = st.added;
      failed = st.failed;
    }
    // uploads = clips + voiceover, and the mp3 goes last. Waiting only for
    // clipFiles.length used to break while the audio was still transcoding,
    // which exported a silent video.
    if (added >= uploads.length) break;
  }

  // Only an incomplete upload is a problem. The failed-text match is
  // over the whole page body and fires transiently (seen live: failed=1
  // at the first poll, then added=5/5 with a correct 32s timeline and
  // audio) — warning "export may be incomplete" after every item was
  // added sends debugging in the wrong direction.
  if (failed > 0 && added < uploads.length) {
    log(`STEP 5 ⚠ ${failed} item(s) reported a transcode/upload problem.`);
    log("STEP 5 ⚠ The export may be incomplete — check the project afterwards.");
  }
  if (added === 0) {
    throw new Error("STEP 5 ✖ No media was added to the timeline.");
  }

  const timeline = await page.evaluate(() => {
    const m = document.body.innerText.match(/00:\d\d:\d\d/g) || [];
    return m.slice(-1)[0] || null;
  });
  log(`STEP 5 ▶ Timeline duration reads ${timeline || "unknown"}.`);

  // Snapshot the assembled project so the timeline can be eyeballed.
  try {
    await page.screenshot({ path: CAPCUT_SCREENSHOT });
    log(`STEP 5 ▶ Screenshot saved to ${CAPCUT_SCREENSHOT}`);
  } catch {
    /* non-fatal */
  }

  // CapCut renders TWO button.export-video-btn at y≈12 (one at x≈1770 in the
  // toolbar, a duplicate at x≈74 under the left panel), so .first() in DOM
  // order can land on the wrong one. Take the right-most visible one.
  const findToolbarExport = async () => {
    const all = page.locator('button.export-video-btn, button:has-text("Export")');
    const n = await all.count().catch(() => 0);
    let best = null;
    let bestX = -1;
    for (let i = 0; i < n; i++) {
      const el = all.nth(i);
      if (!(await el.isVisible().catch(() => false))) continue;
      const bb = await el.boundingBox().catch(() => null);
      if (bb && bb.y <= 60 && bb.x > bestX) { best = el; bestX = bb.x; }
    }
    return best;
  };
  const exportBtn = await findToolbarExport();

  if (DRY_RUN) {
    log("STEP 5 ▶ DRY RUN — stopping before Export, no render credits spent.");
    log(`STEP 5 ▶ Export button found: ${exportBtn !== null}`);
    return null;
  }

  if (!exportBtn) throw new Error("STEP 5 ✖ No visible Export button found.");
  log("STEP 5 ▶ Clicking Export …");
  await exportBtn.click();

  // Since 2026-09 the first click does NOT always open the Export UI straight
  // away: the toolbar button spins while CapCut finishes syncing uploads, and
  // a yellow "Ready to export video" coach mark with an OK button appears.
  //
  // CapCut has also shipped TWO shapes of Export UI:
  //   share    — a menu titled "Export" (Share for review / Share on social /
  //              Download ›). Its "Download" row only opens the settings.
  //   settings — "Export settings" (Resolution / Quality / Frame rate /
  //              Format) with its own Export button.
  // The old loop only recognised "settings", so it read the share menu as
  // "no panel" and re-clicked the toolbar Export every 3 s for 120 s — each
  // click toggling the menu shut and open again.
  const panelDeadline = Date.now() + 120_000;
  let panelOpen = false;
  let lastClick = Date.now();
  while (Date.now() < panelDeadline) {
    await sleep(1_500);
    const st = await capcutExportState(page);
    if (st.settings || st.share || st.exporting) { panelOpen = true; break; }
    if (st.coach) {
      const okBtn = await firstVisible(page.locator('button:has-text("OK")'));
      if (okBtn) {
        log('STEP 5 ▶ Dismissing CapCut\'s "Ready to export video" tip …');
        await okBtn.click().catch(() => {});
        await sleep(1_500);
      }
    }
    // Re-click only when the button has stopped loading AND the last click has
    // had time to open something; clicking an open menu closes it.
    if (Date.now() - lastClick < 8_000) continue;
    const again = await findToolbarExport();
    const loading = again
      ? await again.evaluate((b) => b.disabled || /loading/.test(b.className)).catch(() => true)
      : true;
    if (again && !loading) {
      log("STEP 5 ▶ Export button ready again — clicking it …");
      await again.click().catch(() => {});
      lastClick = Date.now();
    }
  }
  log(panelOpen
    ? "STEP 5 ▶ Export panel open."
    : "STEP 5 ⚠ Export panel never appeared (120 s) — trying anyway.");

  // ── Guided path: share menu → Download → Export settings → Export ──
  // Each menu level used to be probed with a 25 s wait for a download that a
  // menu click can never produce. Following the known shape is instant, and
  // the settings panel is where the resolution can be raised.
  const guided = await capcutGuidedExport(page);
  if (guided.file) return guided.file;
  if (guided.exportStarted) {
    log("STEP 5 ⚠ CapCut started exporting but no download arrived.");
    log("STEP 5 ⚠ The video is saved in your CapCut space — download it from there this once.");
    return null;
  }
  log(`STEP 5 ▶ Guided export did not apply (${guided.why}) — probing the dialog instead.`);

  // Capture the export dialog: its contents vary by plan and CapCut parks
  // duplicate controls off-screen, so log what is actually there.
  try {
    await page.screenshot({ path: CAPCUT_EXPORT_SHOT });
    log(`STEP 5 ▶ Export dialog screenshot: ${CAPCUT_EXPORT_SHOT}`);
  } catch {
    /* non-fatal */
  }

  const dialogButtons = await page.evaluate(() =>
    [...document.querySelectorAll('button,[role="button"]')]
      .map((b) => {
        const r = b.getBoundingClientRect();
        return {
          t: (b.innerText || "").trim().replace(/\n/g, "/").slice(0, 34) || null,
          vis: r.width > 0 && r.height > 0 && r.x > -100,
          x: Math.round(r.x),
          y: Math.round(r.y),
        };
      })
      .filter((b) => b.vis && b.t)
  );
  log(`STEP 5 ▶ Dialog buttons: ${JSON.stringify(dialogButtons.slice(0, 22))}`);

  // Confirm control: prefer an explicit Download/Export inside the dialog,
  // always resolving to a genuinely visible element.
  let confirm = await firstVisible(
    page.locator('button:has-text("Download"), button:has-text("Export now")')
  );
  if (!confirm) {
    // Fall back to the last visible "Export" that is not the toolbar one.
    const all = page.locator('button:has-text("Export")');
    const n = await all.count();
    for (let i = n - 1; i >= 0; i--) {
      const el = all.nth(i);
      if (await el.isVisible().catch(() => false)) {
        const boxEl = await el.boundingBox().catch(() => null);
        if (boxEl && boxEl.y > 60) {
          confirm = el;
          break;
        }
      }
    }
  }

  if (!confirm) {
    log("STEP 5 ⚠ No confirm control found in the export dialog.");
    log("STEP 5 ⚠ See the screenshot above; finish the export by hand this once.");
    return null;
  }

  // CapCut's Export panel is a share menu: "Download" carries a chevron and
  // only opens a submenu with resolution/format options. So drill down,
  // clicking the next Download/Export each time, until a download actually
  // fires. Each level is logged and screenshotted for when the UI shifts.
  const clicked = [];
  for (let level = 1; level <= 3; level++) {
    const levelStart = Date.now();
    const label = (await confirm.innerText().catch(() => "?")).trim().replace(/\n/g, "/");
    const boxNow = await confirm.boundingBox().catch(() => null);
    log(`STEP 5 ▶ Level ${level}: clicking "${label}" …`);
    clicked.push(`${label}@${boxNow ? Math.round(boxNow.x) + "," + Math.round(boxNow.y) : "?"}`);

    const [download] = await Promise.all([
      page
        .waitForEvent("download", {
          timeout: level === 3 ? CAPCUT_EXPORT_TIMEOUT_MS : 25_000,
        })
        .catch(() => null),
      confirm.click().catch(() => {}),
    ]);

    if (download) {
      const savedVid = await saveDownload(download, FINAL_VIDEO_FILE, {
        since: levelStart, pattern: /\.mp4$/i, tag: "STEP 5",
      });
      if (!savedVid.ok) throw new Error(`STEP 5 \u2716 ${savedVid.why}`);
      const mb = (statSync(FINAL_VIDEO_FILE).size / 1024 / 1024).toFixed(2);
      log(`STEP 5 ✔ Final video saved to ${FINAL_VIDEO_FILE} (${mb} MB).`);
      return FINAL_VIDEO_FILE;
    }

    await sleep(3_000);
    try {
      await page.screenshot({ path: CAPCUT_EXPORT_SHOT.replace(/\.png$/, `-${level}.png`) });
    } catch {
      /* non-fatal */
    }

    const panel = await page.evaluate(() =>
      [...document.querySelectorAll('button,[role="button"]')]
        .map((b) => {
          const r = b.getBoundingClientRect();
          return {
            t: (b.innerText || "").trim().replace(/\n/g, "/").slice(0, 30) || null,
            x: Math.round(r.x),
            y: Math.round(r.y),
            vis: r.width > 0 && r.height > 0 && r.x > -100,
          };
        })
        .filter((b) => b.vis && b.t)
    );
    log(`STEP 5 ▶ Level ${level} panel: ${JSON.stringify(panel.slice(0, 20))}`);

    // Next candidate: a Download/Export that is not one we already clicked.
    let picked = null;
    const cands = page.locator(
      'button:has-text("Download"), button:has-text("Export"), button:has-text("Save")'
    );
    const cn = await cands.count();
    for (let i = cn - 1; i >= 0; i--) {
      const el = cands.nth(i);
      if (!(await el.isVisible().catch(() => false))) continue;
      const bb = await el.boundingBox().catch(() => null);
      if (!bb || bb.y <= 60) continue; // skip the toolbar Export
      const tag = `${(await el.innerText().catch(() => "?")).trim().replace(/\n/g, "/")}@${Math.round(bb.x)},${Math.round(bb.y)}`;
      if (clicked.includes(tag)) continue;
      picked = el;
      break;
    }
    // Nothing left to drill into: this click was the real export, so give
    // CapCut the full render window instead of the 25 s drill-down probe.
    if (!picked) {
      log("STEP 5 ▶ No further control to click — that was the final export step.");
      log(`STEP 5 ▶ Waiting up to ${CAPCUT_EXPORT_TIMEOUT_MS / 1000} s for the cloud render …`);
      const late = await page
        .waitForEvent("download", { timeout: CAPCUT_EXPORT_TIMEOUT_MS })
        .catch(() => null);
      if (late) {
        const savedLate = await saveDownload(late, FINAL_VIDEO_FILE, {
          since: levelStart, pattern: /\.mp4$/i, tag: "STEP 5",
        });
        if (!savedLate.ok) throw new Error(`STEP 5 \u2716 ${savedLate.why}`);
        const mb = (statSync(FINAL_VIDEO_FILE).size / 1024 / 1024).toFixed(2);
        log(`STEP 5 ✔ Final video saved to ${FINAL_VIDEO_FILE} (${mb} MB).`);
        return FINAL_VIDEO_FILE;
      }
      log("STEP 5 ⚠ No further Download/Export control appeared.");
      break;
    }
    confirm = picked;
  }

  log("STEP 5 ⚠ No download captured.");
  log("STEP 5 ⚠ CapCut renders in the cloud — the export may still be running.");
  log(`STEP 5 ⚠ Controls clicked: ${JSON.stringify(clicked)}`);
  log("STEP 5 ⚠ Check the browser window; the file may need saving by hand.");
  return null;
}

// ─── BROWSER ACQUISITION ─────────────────────────────────────────────────────

async function isCdpAvailable() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 2_000);
    const res = await fetch(`${CDP_URL}/json/version`, { signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) return null;
    const info = await res.json();
    return info.Browser || "unknown";
  } catch {
    return null;
  }
}

/**
 * Attach to a Chrome that was started with --remote-debugging-port.
 * Nothing is launched and nothing is closed — it is the user's own browser.
 */
async function acquireViaCdp() {
  const version = await isCdpAvailable();
  if (!version) return null;

  log(`Found a debuggable Chrome at ${CDP_URL} (${version}).`);
  log("Attaching over CDP — using your live, already-logged-in session.");

  const browser = await chromium.connectOverCDP(CDP_URL);
  const context = browser.contexts()[0] || (await browser.newContext());

  // Snapshot the user's own tabs BEFORE we add any, so cleanup can tell ours
  // from theirs and never close something they were reading.
  const preExisting = new Set(context.pages());
  log(`Your browser already has ${preExisting.size} tab(s) — those are left alone.`);

  // Open a fresh tab rather than hijacking whatever the user is looking at.
  const page = await context.newPage();

  await steerDownloads(page);

  log("Attached. Your existing tabs are untouched.\n");
  return { mode: "cdp", browser, context, page, tmpDir: null, preExisting };
}

/**
 * Launch a Playwright-owned persistent profile. First run needs one manual
 * login; every run after that is already authenticated.
 */
async function acquireDedicated() {
  const firstRun = !existsSync(AUTOMATION_PROFILE_DIR);
  mkdirSync(AUTOMATION_PROFILE_DIR, { recursive: true });

  log(`Using dedicated automation profile: ${AUTOMATION_PROFILE_DIR}`);
  if (firstRun) {
    log("This profile is brand new — you will need to log in to ChatGPT once.");
    log("After that the session persists and no further login is needed.");
  }

  const context = await chromium.launchPersistentContext(AUTOMATION_PROFILE_DIR, {
    channel: "chrome",
    headless: false,
    args: [
      `--profile-directory=${CHROME_PROFILE}`,
      "--disable-blink-features=AutomationControlled",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-infobars",
      "--disable-gpu",
      `--window-size=${WINDOW_WIDTH},${WINDOW_HEIGHT}`,
    ],
    ignoreDefaultArgs: ["--enable-automation"],
    viewport: null,
    locale: "en-US",
  });

  const pages = context.pages();
  const page  = pages.length > 0 ? pages[0] : await context.newPage();

  log("Browser launched successfully.\n");
  return { mode: "dedicated", browser: null, context, page, tmpDir: null };
}

/**
 * Legacy path: throwaway copy of the real profile. Kept for completeness, but
 * on Linux the copied cookies are encrypted with a keyring-held key, so this
 * usually presents as logged out.
 */
async function acquireClone() {
  const tmpDir = cloneProfile();

  log("Launching isolated Chrome context from temp profile …");
  const context = await chromium.launchPersistentContext(tmpDir, {
    channel: "chrome",
    headless: false,
    args: [
      `--profile-directory=${CHROME_PROFILE_NAME}`,
      "--disable-blink-features=AutomationControlled",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-infobars",
      "--disable-gpu",
      `--window-size=${WINDOW_WIDTH},${WINDOW_HEIGHT}`,
    ],
    ignoreDefaultArgs: ["--enable-automation"],
    viewport: null,
    locale: "en-US",
  });

  const pages = context.pages();
  const page  = pages.length > 0 ? pages[0] : await context.newPage();

  log("Browser launched successfully.\n");
  return { mode: "clone", browser: null, context, page, tmpDir };
}

/**
 * Starts a REAL Chrome with a debug port and attaches to it.
 *
 * WHY THIS IS PREFERRED OVER acquireDedicated(): Playwright's
 * launchPersistentContext resets this profile. Measured on 2026-09-02, the
 * cookie store went from 89 cookies to 10 the moment a Playwright-owned launch
 * touched it — ElevenLabs (38), CapCut (7) and labs.google (5) wiped outright,
 * Facebook's c_user gone. That is why every run kept asking for logins again.
 *
 * Launching Chrome the way a person does, and merely attaching over CDP,
 * leaves the cookie jar under Chrome's own management — so logins persist.
 */
async function acquireManagedChrome() {
  const { ensureDebugChrome } = await import("./fb/session.mjs");

  const started = await ensureDebugChrome();
  if (!started.ok) {
    log(`Could not start a managed Chrome: ${started.why}`);
    return null;
  }
  if (started.started) {
    log("Started a managed Chrome on the automation profile (cookies persist here).");
  }

  return acquireViaCdp();
}

async function acquireBrowser() {
  if (BROWSER_MODE === "cdp") {
    const viaCdp = await acquireViaCdp();
    if (!viaCdp) {
      throw new Error(
        `No debuggable Chrome found at ${CDP_URL}.\n` +
        "Start one with:\n" +
        `  "${resolveChromeBinary() || "google-chrome"}" --remote-debugging-port=${CDP_PORT} --user-data-dir=${AUTOMATION_PROFILE_DIR}\n` +
        "Note: Chrome 136+ refuses remote debugging on the DEFAULT profile directory,\n" +
        "so --user-data-dir must point somewhere other than ~/.config/google-chrome."
      );
    }
    return viaCdp;
  }

  if (BROWSER_MODE === "clone")     return acquireClone();
  if (BROWSER_MODE === "dedicated") return acquireDedicated();

  if (BROWSER_MODE === "managed") {
    const managed = await acquireManagedChrome();
    if (managed) return managed;
    throw new Error("FLOW_MODE=managed but a managed Chrome could not be started.");
  }

  // "auto": attach to a live Chrome; otherwise START one and attach to that.
  // Only if both fail does it fall back to the Playwright-owned profile, which
  // works but does not keep logins.
  const viaCdp = await acquireViaCdp();
  if (viaCdp) return viaCdp;

  log(`No debuggable Chrome on port ${CDP_PORT} — starting one so logins persist …`);
  const managed = await acquireManagedChrome();
  if (managed) return managed;

  log("Falling back to the Playwright-owned profile (NOTE: this profile does not retain logins).");
  return acquireDedicated();
}

/**
 * Closes the tabs this run opened, leaving the user's own tabs alone.
 *
 * A full pipeline visits ChatGPT, Flow, ElevenLabs, CapCut and Facebook and
 * leaves a tab behind at each, which piles up across runs and (with CapCut and
 * Flow both live) makes Chrome heavy enough to drop tabs mid-run.
 *
 * One tab is always left open: closing the last one quits Chrome, which would
 * take the CDP endpoint and the whole logged-in session down with it.
 */
async function cleanupTabs(handle) {
  if (!handle?.context) return;
  if (process.env.FLOW_KEEP_TABS === "1") {
    log("Leaving all tabs open (FLOW_KEEP_TABS=1).");
    return;
  }

  const keep = handle.preExisting || new Set();
  let closed = 0;

  for (const p of handle.context.pages()) {
    if (keep.has(p) || p.isClosed()) continue;

    // Never close the last remaining tab — that shuts the browser.
    const open = handle.context.pages().filter((x) => !x.isClosed());
    if (open.length <= 1) break;

    const where = (() => {
      try { return new URL(p.url()).host || p.url(); } catch { return p.url(); }
    })();

    await p.close().catch(() => {});
    if (p.isClosed()) {
      closed++;
      log(`Closed tab: ${where}`);
    }
  }

  // If everything we opened is gone and nothing of the user's remains, park a
  // blank tab so Chrome (and the session in it) stays alive.
  const stillOpen = handle.context.pages().filter((p) => !p.isClosed());
  if (stillOpen.length === 0) {
    await handle.context.newPage().then((p) =>
      p.goto("about:blank").catch(() => {})
    ).catch(() => {});
    log("Parked a blank tab to keep the browser and its sessions alive.");
  }

  log(closed > 0 ? `Tab cleanup: closed ${closed} tab(s) this run opened.\n` : "Tab cleanup: nothing to close.\n");
}

// ─── MAIN ────────────────────────────────────────────────────────────────────

async function main() {
  log("══════════════════════════════════════════════");
  log(" ChatGPT → Google Flow Automation Pipeline    ");
  log("══════════════════════════════════════════════");
  log(`Mode requested : ${BROWSER_MODE}\n`);

  let handle;

  try {
    handle = await acquireBrowser();
    const { page } = handle;

    // ─── LOGIN DETECTION ────────────────────────────────────────────────
    // Only when STEP 1 will actually use ChatGPT. Previously this ran
    // unconditionally, so `FLOW_STEPS=capcut` — a stage that never touches
    // ChatGPT — still hard-failed after a 120s wait for a login prompt.
    if (!runStep("chatgpt")) {
      log("ChatGPT stage not selected — skipping its login check.\n");
    } else {
    log("Checking ChatGPT login state …");
    await page.goto("https://chatgpt.com", { waitUntil: "domcontentloaded" }).catch(() => {});
    // Wait for the composer rather than a flat 4 s: a freshly started Chrome
    // is often still loading ChatGPT at 4 s, which read as "NOT logged in".
    const loginProbe = chatgptComposer(page);
    const loggedIn = await loginProbe
      .waitFor({ state: "visible", timeout: 20_000 })
      .then(() => true, () => false);

    if (!loggedIn) {
      log("⚠ NOT logged in to ChatGPT.");
      log("⚠ Please log in manually in the browser window that just opened.");
      log(`⚠ Waiting up to ${MANUAL_LOGIN_TIMEOUT_MS / 1000} s for the compose area …`);
      await loginProbe.waitFor({ state: "visible", timeout: MANUAL_LOGIN_TIMEOUT_MS });
      log("✔ Login detected. Continuing.");
      if (handle.mode === "dedicated") {
        log("✔ This login is saved in the automation profile — future runs skip it.");
      }
      log("");
    } else {
      log("✔ ChatGPT login confirmed.\n");
    }
    }

    log(`Stages to run : ${STEPS.join(" → ")}\n`);

    // ─── PREFLIGHT ──────────────────────────────────────────────────────
    // STEP 2 spends Flow credits and STEP 3 waits ~15 minutes for renders, so
    // a session that is missing at STEP 5 costs the whole run. Check only the
    // services the selected stages actually need, repair what can be repaired
    // through the live Google session, and stop early otherwise.
    if (process.env.FLOW_PREFLIGHT !== "0") {
      const NEEDS = {
        chatgpt: "ChatGPT",
        generate: "Google Flow",
        download: "Google Flow",
        voiceover: "ElevenLabs",
        capcut: "CapCut",
        facebook: "Facebook",
        // Only accounts that own a channel (fb/accounts.json youtubeChannel)
        // run STEP 7, so only they are checked.
        ...(process.env.YT_CHANNEL_ID ? { youtube: "YouTube" } : {}),
      };
      const services = [...new Set(STEPS.map((st) => NEEDS[st]).filter(Boolean))];

      if (services.length > 0) {
        log(`Preflight : checking ${services.join(", ")} …`);
        try {
          const { runPreflight } = await import("./fb/preflight.mjs");
          const pf = await runPreflight({ only: services, quiet: true });

          for (const r of pf.results) {
            log(`Preflight ${r.state === "ok" ? "✔" : r.state === "repaired" ? "✚" : "✖"} ${r.name}: ${r.detail}`);
          }

          if (!pf.ok) {
            throw new Error(
              "Preflight failed — these need attention before the pipeline can run:\n" +
              pf.blocked.map((b) => `   ✖ ${b.name}: ${b.detail}`).join("\n") +
              "\n   Sign in to them in the open Chrome window, then re-run.\n" +
              "   Skip this check with FLOW_PREFLIGHT=0 (not recommended)."
            );
          }
          log("Preflight ✔ all required services ready.\n");
        } catch (err) {
          if (/^Preflight failed/.test(err.message)) throw err;
          log(`Preflight ⚠ could not complete (${err.message}) — continuing anyway.\n`);
        }
      }
    }

    // ─── STEP 1 – ChatGPT ───────────────────────────────────────────────
    let prompts = [];
    if (runStep("chatgpt")) {
      prompts = await extractPromptsFromChatGPT(page);
    } else {
      log("STEP 1 ▶ skipped (not in FLOW_STEPS).");
    }

    // ─── STEP 4, early – voiceover alongside Flow ───────────────────────
    // The voiceover needs only STEP 1's metadata, yet it used to wait for
    // all of STEP 2–3 (several minutes of Flow rendering). Run it in its own
    // window meanwhile; STEP 4 below collects the result, or does the work
    // itself if this could not start or failed.
    let voicePromise = null;
    // Started by STEP 2 only once Flow's credit check has passed, so a run
    // that cannot make its clips does not also pay ElevenLabs for audio.
    const startVoiceover = () => {
      if (voicePromise) return;
      if (!(
        runStep("voiceover") && PARALLEL_VOICEOVER && handle.mode === "cdp" &&
        (runStep("generate") || runStep("download"))
      )) return;
      voicePromise = (async () => {
        const voPage = await openSideWindow(handle);
        if (!voPage) return { deferred: true };
        await page.bringToFront().catch(() => {});
        log("STEP 4 ▶ Starting the voiceover in its own window, alongside Flow …");
        try {
          const file = await generateVoiceover(voPage);
          return { file };
        } catch (error) {
          return { error };
        } finally {
          await voPage.close().catch(() => {});
        }
      })();
    };
    if (!runStep("generate")) startVoiceover();

    // ─── STEP 2 – Flow generation ───────────────────────────────────────
    let baseline = []; // tile titles before generating; see waitForNewClips
    let generated = 0;
    // Set when Flow could not make every clip this run. The Reel is then
    // skipped: filling it with the project's newest OLD clips put CSS :has()
    // footage under an "array fixes" voiceover.
    let reelSkipped = null;
    if (runStep("generate")) {
      // Fall back to the cache so a Flow failure can be retried without
      // paying for another ChatGPT generation.
      if (prompts.length === 0 && existsSync(PROMPTS_CACHE_FILE)) {
        try {
          const cached = JSON.parse(readFileSync(PROMPTS_CACHE_FILE, "utf8"));
          if (Array.isArray(cached.prompts) && cached.prompts.length >= SEGMENTS) {
            prompts = cached.prompts.slice(0, SEGMENTS);
            log(`STEP 2 ▶ Reusing ${prompts.length} cached prompt(s) from ${PROMPTS_CACHE_FILE}`);
            log(`STEP 2 ▶ Cached topic: ${cached.topic} (${cached.at})`);
            // The fresh random pick means nothing for a reused video — hand
            // the Facebook stage the topic these clips were actually made from.
            if (cached.topic) VIDEO_TOPIC = cached.topic;
            if (cached.hook) VIDEO_HOOK = cached.hook;
          }
        } catch (e) {
          log(`STEP 2 ⚠ Could not read ${PROMPTS_CACHE_FILE}: ${e.message}`);
        }
      }

      if (prompts.length === 0) {
        throw new Error(
          "STEP 2 ✖ No prompts to inject — run the chatgpt stage too, " +
          `or make sure ${PROMPTS_CACHE_FILE} exists.`
        );
      }
      const step2 = await injectPromptsIntoFlow(page, prompts, { onGo: startVoiceover });
      baseline = step2.baselineLabels;
      generated = step2.submitted;

      if (!DRY_RUN && generated < prompts.length && !FLOW_REUSE_OLD_CLIPS) {
        reelSkipped = step2.creditShort
          ? `not enough Flow credits (have ${step2.creditShort.balance}, need ${step2.creditShort.need})`
          : `Flow made only ${generated} of ${prompts.length} clip(s) (out of credits)`;
        log(`\nSTEP 2 \u26a0 Skipping this run's Reel — ${reelSkipped}.`);
        log("STEP 2 \u26a0 The project's other clips are about other topics, so they are NOT used.");
        log("STEP 2 \u26a0 The Facebook tip post still runs. Set FLOW_REUSE_OLD_CLIPS=1 for the old behaviour.");
      }
    } else {
      log("STEP 2 ▶ skipped (not in FLOW_STEPS).");
    }

    // ─── STEP 3 – download the clips ────────────────────────────────────
    let clipFiles = [];
    if (reelSkipped) {
      log("STEP 3 ▶ skipped (no Reel this run).");
    } else if (runStep("download")) {
      if (runStep("generate") && !DRY_RUN && generated > 0) {
        await waitForNewClips(page, baseline, generated);
      } else {
        log("STEP 3 ▶ Nothing was generated this run — downloading the newest clips already present.");
        await page.goto(FLOW_PROJECT_URL, { waitUntil: "domcontentloaded" });
        await sleep(9_000);
      }
      clipFiles = await downloadFlowClips(page, prompts.length || SEGMENTS);
    } else {
      log("STEP 3 ▶ skipped (not in FLOW_STEPS).");
    }

    // ─── STEP 4 – ElevenLabs voiceover ──────────────────────────────────
    let voiceFile = null;
    if (reelSkipped) {
      // Let the side window finish and close; its MP3 is not used this run.
      if (voicePromise) await voicePromise.catch(() => {});
      log("STEP 4 ▶ skipped (no Reel this run).");
    } else if (runStep("voiceover")) {
      const early = voicePromise ? await voicePromise : null;
      if (early && "file" in early) {
        voiceFile = early.file;
      } else {
        if (early?.error) {
          log(`STEP 4 ⚠ Parallel voiceover failed (${early.error.message.split("\n")[0]}) — retrying here …`);
        }
        voiceFile = await generateVoiceover(page);
      }
    } else {
      log("STEP 4 ▶ skipped (not in FLOW_STEPS).");
    }

    // ─── STEP 5 – CapCut assembly ───────────────────────────────────────
    // Declared out here so STEP 6 can see whether a final video was actually
    // produced this run. assembleInCapCut() already returns the path (or null
    // when the export could not be captured) — previously it was discarded.
    let finalVideo = null;
    if (reelSkipped) {
      log("STEP 5 ▶ skipped (no Reel this run).");
    } else if (runStep("capcut")) {
      // Fall back to whatever is already on disk when earlier stages were skipped.
      if (clipFiles.length === 0) {
        clipFiles = Array.from({ length: SEGMENTS }, (_, i) => i + 1)
          .map((n) => join(CLIPS_DIR, `segment-${n}.mp4`))
          .filter((p) => existsSync(p))
          .map((p) => resolve(p));
        log(`STEP 5 ▶ Using ${clipFiles.length} clip(s) already in ${CLIPS_DIR}.`);
      }
      if (!voiceFile && existsSync(VOICEOVER_FILE)) {
        voiceFile = VOICEOVER_FILE;
        log(`STEP 5 ▶ Using existing ${VOICEOVER_FILE}.`);
      }
      // Re-checked here against the clips actually being used — also covers a
      // voiceover.mp3 left over from a run that skipped STEP 4.
      if (voiceFile && clipFiles.length > 0) {
        await fitAudio(voiceFile, voBudgetSeconds(clipFiles.length), (m) => log(`STEP 5 ▶ ${m}`))
          .catch((e) => log(`STEP 5 ⚠ Could not fit the voiceover length: ${e.message.split("\n")[0]}`));
      }
      finalVideo = await assembleInCapCut(page, clipFiles, voiceFile);
    } else {
      log("STEP 5 ▶ skipped (not in FLOW_STEPS).");
    }

    // ─── STEP 6 – Facebook publishing ───────────────────────────────────
    // Attached to the SUCCESSFUL video-generation event, and deliberately
    // isolated from it: the module is imported dynamically inside a try/catch,
    // so a syntax error, a missing file, a Facebook UI change or an outright
    // crash in the publishing code cannot reach the pipeline above. By this
    // point final.mp4 is already written to disk and safe.
    if (runStep("facebook")) {
      try {
        // A browser-dialog race inside the publishing stage must not take the
        // whole pipeline down after final.mp4 is already safely on disk.
        const onUnhandled = (err) =>
          log(`STEP 6 \u26a0 Ignored unhandled rejection: ${err?.message || err}`);
        process.on("unhandledRejection", onUnhandled);

        const { runFacebookStage } = await import("./fb/publish.mjs");
        await runFacebookStage({
          page,
          finalVideo,
          metaFile: META_OUTPUT_FILE,
          topic: VIDEO_TOPIC,
          // The tip image reuses this same Flow project. It is a const here,
          // not an env var, so without passing it the Facebook stage has no
          // way to know where Flow lives and silently skips to the fallback.
          flowProjectUrl: FLOW_PROJECT_URL,
          // No Reel this run: post only the tip. Without this the stage would
          // pick up the previous run's final.mp4 (still "fresh" for 3 hours)
          // and publish it a second time.
          ...(reelSkipped ? { workflows: ["tip"] } : {}),
        });
        process.off("unhandledRejection", onUnhandled);
      } catch (err) {
        log(`STEP 6 \u26a0 Facebook stage failed: ${err.message}`);
        log("STEP 6 \u26a0 The video pipeline is unaffected \u2014 final.mp4 is intact.");
        log("STEP 6 \u26a0 Publish it later with: node fb/publish.mjs");
      }
    } else {
      log("STEP 6 \u25b6 skipped (not in FLOW_STEPS).");
    }

    // ─── STEP 7 – YouTube Shorts ────────────────────────────────────────
    // The same final.mp4, re-published as a Short on the account's channel
    // right after Facebook. Isolated exactly like STEP 6: nothing in here can
    // undo the video or the Facebook posts above.
    if (reelSkipped) {
      log("STEP 7 ▶ skipped (no Reel this run).");
    } else if (runStep("youtube")) {
      const onUnhandled = (err) =>
        log(`STEP 7 \u26a0 Ignored unhandled rejection: ${err?.message || err}`);
      process.on("unhandledRejection", onUnhandled);
      try {
        const { runYouTubeStage } = await import("./fb/youtube.mjs");
        const yt = await runYouTubeStage({
          page,
          finalVideo,
          metaFile: META_OUTPUT_FILE,
          topic: VIDEO_TOPIC,
        });
        log(`STEP 7 \u25b6 YouTube: ${yt.status}${yt.url ? ` \u2014 ${yt.url}` : ""}`);
        if (yt.status === "FAILED") {
          log("STEP 7 \u26a0 Retry just this stage with: npm run youtube -- --account=<name>");
        }
      } catch (err) {
        log(`STEP 7 \u26a0 YouTube stage failed: ${err.message}`);
        log("STEP 7 \u26a0 final.mp4 is intact \u2014 retry with: npm run youtube -- --account=<name>");
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    } else {
      log("STEP 7 \u25b6 skipped (not in FLOW_STEPS).");
    }

    log("\n══════════════════════════════════════════════");
    log(reelSkipped ? " ⚠ Pipeline finished WITHOUT a Reel." : " ✔ Pipeline complete! Check Google Flow.      ");
    if (reelSkipped) log(`   Reason: ${reelSkipped}`);
    log("══════════════════════════════════════════════");

    if (handle.mode === "cdp") {
      await cleanupTabs(handle);
      log("Attached over CDP — your own tabs are untouched and the browser stays open.");
      log("Detaching now.\n");

      // DETACH the Playwright client. For a connectOverCDP connection this
      // closes the WebSocket only — the real Chrome keeps running, because
      // Playwright did not launch it.
      //
      // Without this the process never exits: the open socket keeps Node's
      // event loop alive after main() returns. Under cron that matters a lot,
      // because a hung run holds the flock and every later slot is skipped.
      await handle.browser?.close().catch(() => {});
      return;
    }

    log("Browser left open. Close it manually when done.\n");
    await handle.context.waitForEvent("close").catch(() => {});
    if (handle.tmpDir) cleanupTemp(handle.tmpDir);

  } catch (err) {
    console.error(`\n[FATAL ERROR] ${err.message}`);
    console.error(err.stack);

    // Tidy our own tabs even on the failure path, so a broken run does not
    // leave five services open in the browser.
    if (handle && handle.mode === "cdp") {
      await cleanupTabs(handle).catch(() => {});
    }

    // Never tear down a browser we merely attached to.
    if (handle && handle.mode !== "cdp" && handle.context) {
      log("Closing browser context due to error …");
      await handle.context.close().catch(() => {});
    }
    if (handle && handle.tmpDir) cleanupTemp(handle.tmpDir);
    process.exit(1);
  }
}

// ─── EXPORTS ─────────────────────────────────────────────────────────────────
// The Facebook stage reuses this file's browser acquisition when it runs
// standalone (node fb/publish.mjs), so it does not need a second, divergent
// copy of the CDP/dedicated-profile logic. Importing this module is side-effect
// free apart from the env defaults at the top: no browser is launched and
// nothing is written until main() is called.
export { acquireBrowser, log, sleep, firstVisible, cleanupTemp, cleanupTabs };
export { FLOW_PROJECT_URL, FINAL_VIDEO_FILE, META_OUTPUT_FILE, VIDEO_TOPIC, CLIPS_DIR };

// Run the pipeline only when this file IS the program — not when it is
// imported for the exports above.
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
