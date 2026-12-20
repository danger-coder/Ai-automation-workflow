/**
 * fb/youtube.mjs
 * ─────────────────────────────────────────────────────────────
 * STEP 7 — re-publishes the SAME final.mp4 the Facebook stage just posted as a
 * YouTube Short, through YouTube Studio's upload dialog in the account's own
 * Chrome profile (no API keys, no OAuth app — same approach as every other
 * stage).
 *
 *   final.mp4 → Shorts check → duplicate check → Studio upload dialog
 *             → title / description / tags / not-made-for-kids
 *             → Next ×3 → visibility → wait for upload → Done
 *
 * Which channel: YT_CHANNEL_ID, set per account in fb/accounts.json. Studio is
 * opened at /channel/<id>/… so a Google login that manages several channels
 * still lands on the right one, and a login that manages none of them gets
 * Studio's "Oops, you don't have permission" page — detected and reported,
 * never uploaded to the wrong channel.
 *
 * Shorts: YouTube classifies any upload that is vertical/square and at most
 * 3 minutes as a Short automatically. "#Shorts" is added to the title and
 * description as well, which is what YouTube recommends for discovery.
 *
 * Runs two ways:
 *   - imported by flow-pipeline.mjs as STEP 7 (reuses the pipeline's browser)
 *   - standalone: `npm run youtube -- --account=chy`
 * ─────────────────────────────────────────────────────────────
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { resolve, join } from "path";
import { fileURLToPath } from "url";

import { CONFIG, PATHS } from "./config.mjs";
import { log, warn, ok, fail, block, sleep } from "./log.mjs";
import { probeVideo, describeProbe } from "./video.mjs";
import { hashFile, shortHash, videoIsFresh } from "./jobs.mjs";
import { readVideoMeta } from "./caption.mjs";

const TAG = "YOUTUBE";
const YT = CONFIG.youtube;

// ─── METADATA ────────────────────────────────────────────────────────────────
// Studio rejects "<" and ">" anywhere in the title or description (the Next
// button just stays disabled with "Invalid characters"), and code topics like
// <dialog> are exactly where they turn up.

const clean = (s) => String(s || "").replace(/[<>]/g, "").replace(/\r/g, "").trim();

const TITLE_MAX = 100;
const DESC_MAX_BYTES = 4_900; // limit is 5000 bytes; emoji are multi-byte
const TAGS_MAX_CHARS = 450; // limit is 500, counted with separators

function cutAtWord(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return (space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.:;—-]+$/, "");
}

export function buildShortMeta({ meta, topic }) {
  const base = clean(meta?.title || topic || "Frontend tip").replace(/\s+/g, " ");
  const suffix = " #Shorts";
  const title = /#shorts\b/i.test(base)
    ? cutAtWord(base, TITLE_MAX)
    : cutAtWord(base, TITLE_MAX - suffix.length) + suffix;

  let description = clean(meta?.description || topic || base);
  if (!/#shorts\b/i.test(description)) {
    // Join an existing trailing hashtag line rather than start a new one.
    description += /\n#\S+(?:\s+#\S+)*\s*$/.test(description) ? " #Shorts" : "\n\n#Shorts";
  }
  while (Buffer.byteLength(description, "utf8") > DESC_MAX_BYTES) {
    description = description.slice(0, Math.floor(description.length * 0.95));
  }

  // The metadata was written for Facebook ("Facebook Reels" is a tag); swap
  // platform-specific tags for YouTube's own.
  const tags = [];
  let used = 0;
  for (const raw of [...(meta?.tags || []), "Shorts", "YouTube Shorts"]) {
    const t = clean(raw).replace(/,/g, " ").trim();
    if (!t || /facebook|\breels?\b/i.test(t)) continue;
    if (tags.some((x) => x.toLowerCase() === t.toLowerCase())) continue;
    const cost = t.length + (t.includes(" ") ? 2 : 0) + 1; // quotes + comma
    if (used + cost > TAGS_MAX_CHARS) continue;
    tags.push(t);
    used += cost;
  }

  return { title, description, tags };
}

// ─── DUPLICATE INDEX ─────────────────────────────────────────────────────────

function readIndex() {
  try {
    return JSON.parse(readFileSync(PATHS.youtubeIndex, "utf8"));
  } catch {
    return {};
  }
}

function recordUpload(hash, entry) {
  mkdirSync(PATHS.youtube, { recursive: true });
  const index = readIndex();
  index[hash] = { ...entry, at: new Date().toISOString() };
  writeFileSync(PATHS.youtubeIndex, JSON.stringify(index, null, 2));
}

async function shot(page, name) {
  try {
    mkdirSync(PATHS.youtube, { recursive: true });
    const file = join(PATHS.youtube, `${name}.png`);
    await page.screenshot({ path: file });
    return file;
  } catch {
    return null;
  }
}

// ─── STUDIO HELPERS ──────────────────────────────────────────────────────────
// Studio is built from Polymer web components; Playwright's CSS engine pierces
// their open shadow roots, so these selectors reach inside the dialog.

const SEL = {
  dialog: "ytcp-uploads-dialog",
  fileInput: 'ytcp-uploads-dialog input[type="file"], input[type="file"][name="Filedata"]',
  selectFiles: '#select-files-button, ytcp-button:has-text("Select files"), button:has-text("Select files")',
  title: "#title-textarea #textbox",
  description: "#description-textarea #textbox",
  notForKids: '[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]',
  showMore: "ytcp-uploads-dialog #toggle-button",
  // aria-label first: a bare "chip-bar input" also matches hidden inputs
  // elsewhere in the dialog, and .first() then waits on an invisible one.
  tags: 'input[aria-label="Tags"], #tags-container input#text-input',
  next: "ytcp-uploads-dialog #next-button",
  done: "ytcp-uploads-dialog #done-button",
  link: 'ytcp-uploads-dialog a[href*="youtu.be/"], ytcp-uploads-dialog a[href*="/shorts/"], ytcp-uploads-dialog .video-url-fadeable a',
  progress: "ytcp-uploads-dialog .progress-label, ytcp-uploads-dialog ytcp-video-upload-progress",
};

const VISIBILITY_NAME = { public: "PUBLIC", unlisted: "UNLISTED", private: "PRIVATE" };

async function studioState(page) {
  return page.evaluate(() => {
    const text = (document.body?.innerText || "").slice(0, 3_000);
    return {
      url: location.href,
      noPermission: /don't have permission|do not have permission/i.test(text),
      signedOut: /accounts\.google\.com/.test(location.host) || /^\s*Sign in\b/m.test(text.slice(0, 400)),
      text: text.slice(0, 300),
    };
  }).catch(() => ({ url: page.url(), noPermission: false, signedOut: false, text: "" }));
}

/** Studio's textboxes are contenteditable divs pre-filled with the filename. */
async function fillTextbox(page, selector, text, label) {
  const box = page.locator(selector).first();
  await box.waitFor({ state: "visible", timeout: 60_000 });
  await box.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Backspace");
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]) await page.keyboard.insertText(lines[i]);
    if (i < lines.length - 1) await page.keyboard.press("Enter");
  }
  await sleep(600);
  const got = (await box.innerText().catch(() => "")).trim();
  if (got.replace(/\s+/g, "").length < text.replace(/\s+/g, "").length * 0.9) {
    warn(TAG, `${label} may not have been typed fully (${got.length}/${text.length} chars visible).`);
  } else {
    log(TAG, `${label} set (${text.length} chars).`);
  }
}

/** Waits until the dialog's footer no longer reports an upload in progress. */
async function waitForUploadComplete(page) {
  const deadline = Date.now() + YT.uploadTimeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    const status = (await page.locator(SEL.progress).first().innerText({ timeout: 3_000 }).catch(() => ""))
      .replace(/\s+/g, " ").trim();
    if (status && status !== last) {
      log(TAG, `Upload status: ${status.slice(0, 120)}`);
      last = status;
    }
    if (/daily upload limit|upload failed|couldn't upload|processing abandoned|rejected/i.test(status)) {
      throw new Error(`YouTube refused the upload: ${status.slice(0, 160)}`);
    }
    // "Uploading 45% …" means bytes are still going up; closing the tab now
    // would cancel the upload. Anything after that (processing, checks, SD/HD)
    // is server side and survives the tab closing.
    if (status && !/uploading|\d+\s*%.*(left|remaining)/i.test(status)) return status;
    await sleep(3_000);
  }
  throw new Error(`upload did not finish within ${Math.round(YT.uploadTimeoutMs / 1000)}s (last: ${last || "no status"})`);
}

// ─── THE UPLOAD ──────────────────────────────────────────────────────────────

async function uploadShort(page, { videoPath, title, description, tags, stamp }) {
  const url = `https://studio.youtube.com/channel/${YT.channelId}/videos/upload?d=ud`;
  log(TAG, `Opening YouTube Studio for channel ${YT.handle || YT.channelId} …`);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await sleep(6_000);

  const state = await studioState(page);
  if (state.noPermission) {
    throw new Error(
      `this browser's Google login cannot manage channel ${YT.channelId} (Studio says "you don't have permission"). ` +
      "Run with the account that owns it (e.g. --account=chy)."
    );
  }
  if (state.signedOut) throw new Error("not signed in to YouTube in this Chrome profile — sign in once, then re-run.");

  // The ?d=ud deep link opens the upload dialog; if Studio ignored it, open
  // it the way a person would: Create → Upload videos.
  const input = page.locator(SEL.fileInput).first();
  let haveInput = await input.waitFor({ state: "attached", timeout: 20_000 }).then(() => true, () => false);
  if (!haveInput) {
    log(TAG, "Upload dialog not open — using Create → Upload videos …");
    await page.locator("#create-icon, ytcp-button#create-icon, button[aria-label='Create']").first().click({ timeout: 15_000 }).catch(() => {});
    await sleep(1_500);
    await page.locator('tp-yt-paper-item:has-text("Upload videos"), #text-item-0').first().click({ timeout: 10_000 }).catch(() => {});
    haveInput = await input.waitFor({ state: "attached", timeout: 20_000 }).then(() => true, () => false);
  }

  if (YT.dryRun) {
    await shot(page, `${stamp}-dry-run`);
    log(TAG, `DRY RUN — upload dialog ${haveInput ? "ready" : "NOT found"}; nothing uploaded.`);
    return { dryRun: true, dialogReady: haveInput };
  }

  // ── attach ──
  if (haveInput) {
    await input.setInputFiles(videoPath);
  } else {
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 20_000 }),
      page.locator(SEL.selectFiles).first().click({ timeout: 15_000 }),
    ]);
    await chooser.setFiles(videoPath);
  }
  log(TAG, "Video attached — waiting for the details form …");

  // ── details ──
  const titleBox = page.locator(SEL.title).first();
  const formUp = await titleBox.waitFor({ state: "visible", timeout: 90_000 }).then(() => true, () => false);
  if (!formUp) {
    const why = (await page.locator(SEL.dialog).first().innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
    await shot(page, `${stamp}-no-details`);
    throw new Error(`the details form never appeared after attaching the video. Dialog: ${why || "(empty)"}`);
  }
  await sleep(2_000); // Studio re-renders the form once the upload registers

  await fillTextbox(page, SEL.title, title, "Title");
  await fillTextbox(page, SEL.description, description, "Description");

  const kids = page.locator(SEL.notForKids).first();
  await kids.scrollIntoViewIfNeeded().catch(() => {});
  await kids.click({ timeout: 15_000 });
  log(TAG, 'Audience: "No, it\'s not made for kids".');

  if (tags.length) {
    try {
      const tagInput = page.locator(SEL.tags).filter({ visible: true }).first();
      // #toggle-button is a toggle: clicking it when the extra fields
      // are already expanded COLLAPSES them, after which the tags
      // input is hidden and scrollIntoView times out ("tags not set"
      // on an otherwise complete upload). Expand only if needed.
      if (!(await tagInput.isVisible().catch(() => false))) {
        await page.locator(SEL.showMore).first().click({ timeout: 8_000 }).catch(() => {});
        await sleep(1_000);
      }
      await tagInput.waitFor({ state: "visible", timeout: 10_000 });
      // Best effort only — Playwright's click scrolls into view itself.
      await tagInput.scrollIntoViewIfNeeded({ timeout: 8_000 }).catch(() => {});
      await tagInput.click({ timeout: 8_000 });
      await page.keyboard.insertText(tags.join(", ") + ",");
      await page.keyboard.press("Enter");
      log(TAG, `Tags set (${tags.length}).`);
    } catch (err) {
      warn(TAG, `Could not set tags (${err.message.split("\n")[0]}) — continuing without them.`);
    }
  }

  // The link is shown as soon as the upload is registered.
  let videoUrl = await page.locator(SEL.link).first().getAttribute("href", { timeout: 10_000 }).catch(() => null);
  await shot(page, `${stamp}-details`);

  // ── Details → Video elements → Checks → Visibility ──
  const visRadio = page.locator(`[name="${VISIBILITY_NAME[YT.visibility] || "PUBLIC"}"]`).first();
  for (let i = 1; i <= 4; i++) {
    if (await visRadio.isVisible().catch(() => false)) break;
    const next = page.locator(SEL.next).first();
    await next.waitFor({ state: "visible", timeout: 20_000 });
    if (await next.getAttribute("aria-disabled").catch(() => null) === "true") {
      await sleep(3_000);
    }
    await next.click({ timeout: 20_000 });
    log(TAG, `Next (${i}) …`);
    await sleep(2_500);
  }
  await visRadio.waitFor({ state: "visible", timeout: 30_000 });
  await visRadio.click();
  log(TAG, `Visibility: ${YT.visibility}.`);

  videoUrl = videoUrl || (await page.locator(SEL.link).first().getAttribute("href", { timeout: 5_000 }).catch(() => null));

  // ── let the bytes finish going up, then publish ──
  await waitForUploadComplete(page);
  await shot(page, `${stamp}-visibility`);

  const done = page.locator(SEL.done).first();
  for (let i = 0; i < 20 && (await done.getAttribute("aria-disabled").catch(() => null)) === "true"; i++) {
    await sleep(3_000);
  }
  await done.click({ timeout: 20_000 });
  log(TAG, `Clicked "${YT.visibility === "public" ? "Publish" : "Save"}" …`);

  // Studio confirms with a "Video published" share dialog, or a "still
  // processing" notice; either one means the upload dialog closed cleanly.
  const confirmed = await page
    .locator('ytcp-video-share-dialog, ytcp-uploads-still-processing-dialog, ytcp-prechecks-warning-dialog')
    .first()
    .waitFor({ state: "visible", timeout: 60_000 })
    .then(() => true, () => false);

  // A "publish anyway?" style pre-check prompt — the copyright/checks step
  // already ran, so accept it.
  const precheck = page.locator('ytcp-prechecks-warning-dialog #primary-action-button, ytcp-prechecks-warning-dialog ytcp-button:has-text("Publish")');
  if (await precheck.first().isVisible().catch(() => false)) {
    await precheck.first().click().catch(() => {});
    await sleep(4_000);
  }

  const shareLink = await page
    .locator('ytcp-video-share-dialog a[href*="youtu"], ytcp-video-share-dialog #share-url')
    .first()
    .evaluate((el) => el.href || el.innerText)
    .catch(() => null);
  videoUrl = shareLink || videoUrl;
  await shot(page, `${stamp}-published`);

  await page.locator('ytcp-video-share-dialog #close-button, ytcp-uploads-still-processing-dialog #close-button, ytcp-button:has-text("Close")')
    .first().click({ timeout: 5_000 }).catch(() => {});

  const videoId = (videoUrl || "").match(/(?:youtu\.be\/|\/shorts\/|[?&]v=)([\w-]{11})/)?.[1] || null;
  return {
    confirmed: confirmed || Boolean(videoId),
    videoId,
    url: videoId ? `https://youtube.com/shorts/${videoId}` : videoUrl,
  };
}

// ─── STAGE ───────────────────────────────────────────────────────────────────

export async function runYouTubeStage({ page = null, finalVideo = null, metaFile = null, topic = null } = {}) {
  if (!YT.enabled) {
    log(TAG, "YT_ENABLED is false — YouTube stage skipped.");
    return { status: "DISABLED" };
  }
  if (!YT.channelId) {
    log(TAG, "No YouTube channel configured for this account (youtubeChannel in fb/accounts.json) — skipped.");
    return { status: "NO_CHANNEL" };
  }

  // ── the video ──
  let videoPath = finalVideo || CONFIG.finalVideo;
  if (!videoPath || !existsSync(videoPath)) {
    warn(TAG, `${videoPath} does not exist — nothing to upload.`);
    return { status: "NO_VIDEO" };
  }
  videoPath = resolve(videoPath);

  if (!finalVideo) {
    const fresh = videoIsFresh(videoPath);
    if (!fresh.fresh) {
      warn(TAG, `${videoPath} is ${Math.round(fresh.ageMin)} min old and was not produced this run — treated as stale, skipped.`);
      warn(TAG, "Raise FB_MAX_VIDEO_AGE_MIN to upload it anyway.");
      return { status: "STALE_VIDEO" };
    }
  }

  const probe = probeVideo(videoPath);
  if (probe?.ok) {
    log(TAG, `${videoPath} — ${describeProbe(probe)}`);
    const portrait = probe.width && probe.height ? probe.height >= probe.width : true;
    if (!portrait || (probe.durationSec || 0) > YT.maxDurationSec) {
      fail(TAG, `Not Shorts-shaped (needs vertical/square and ≤ ${YT.maxDurationSec}s) — it would post as a regular video. Skipped.`);
      return { status: "FAILED", error: "video is not Shorts-shaped" };
    }
  } else {
    warn(TAG, "Could not read the video's dimensions — uploading anyway.");
  }

  // ── duplicates ──
  const hash = await hashFile(videoPath);
  const previous = readIndex()[hash];
  if (previous && !YT.forceRetry && previous.visibility === YT.visibility) {
    ok(TAG, `Already uploaded on ${previous.at}: ${previous.url || previous.videoId || "url unknown"} — skipping duplicate.`);
    return { status: "SKIPPED_DUPLICATE", url: previous.url || null };
  }

  // ── text ──
  const meta = readVideoMeta(metaFile || CONFIG.metaFile);
  if (!meta.ok) warn(TAG, `${metaFile || CONFIG.metaFile} not readable — title/description fall back to the topic.`);
  const text = buildShortMeta({ meta, topic });
  log(TAG, `Title: ${text.title}`);
  log(TAG, `Tags : ${text.tags.join(", ")}`);

  // ── browser ──
  const context = page?.context?.() || null;
  if (!context) {
    warn(TAG, "No browser available — YouTube stage skipped.");
    return { status: "NO_BROWSER" };
  }
  const tab = await context.newPage();
  tab.on("filechooser", () => {});
  tab.on("dialog", (d) => (d.type() === "beforeunload" ? d.accept() : d.dismiss()).catch(() => {}));
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");

  try {
    const outcome = await uploadShort(tab, { videoPath, ...text, stamp });
    if (outcome.dryRun) {
      return { status: outcome.dialogReady ? "DRY_RUN_COMPLETE" : "FAILED", dryRun: true };
    }

    recordUpload(hash, {
      videoId: outcome.videoId,
      url: outcome.url,
      visibility: YT.visibility,
      channel: YT.channelId,
      title: text.title,
      videoPath,
    });

    if (outcome.confirmed) {
      ok(TAG, `Short published (${YT.visibility}): ${outcome.url || "link not captured"}`);
      return { status: "COMPLETE", ...outcome };
    }
    warn(TAG, `Upload submitted but not confirmed — check Studio. ${outcome.url || ""}`);
    warn(TAG, "Recorded as uploaded so it is not posted twice; re-run with YT_FORCE_RETRY=1 if nothing appeared.");
    return { status: "UNCONFIRMED", ...outcome };
  } catch (err) {
    await shot(tab, `${stamp}-error`);
    fail(TAG, `YouTube upload failed: ${err.message.split("\n")[0]}`);
    log(TAG, `Screenshots: ${PATHS.youtube}`);
    return { status: "FAILED", error: err.message };
  } finally {
    await tab.close().catch(() => {});
  }
}

// ─── STANDALONE ──────────────────────────────────────────────────────────────

async function standalone() {
  process.on("unhandledRejection", (err) => warn(TAG, `Ignored unhandled rejection: ${err?.message || err}`));
  block([
    "══════════════════════════════════════════════",
    " YouTube Shorts stage (standalone)            ",
    "══════════════════════════════════════════════",
  ]);

  const pipeline = await import("../flow-pipeline.mjs");
  const { ensureDebugChrome } = await import("./session.mjs");
  const chrome = await ensureDebugChrome();
  if (!chrome.ok) {
    fail(TAG, chrome.why);
    process.exitCode = 1;
    return;
  }

  const handle = await pipeline.acquireBrowser();
  try {
    const result = await runYouTubeStage({ page: handle.page, metaFile: CONFIG.metaFile });
    process.exitCode = /COMPLETE|SKIPPED_DUPLICATE|NO_CHANNEL|DISABLED/.test(result.status) ? 0 : 1;
  } finally {
    if (handle.mode === "cdp") {
      await pipeline.cleanupTabs(handle).catch(() => {});
      await handle.browser?.close().catch(() => {});
    } else {
      await handle.context?.close().catch(() => {});
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  standalone();
}
