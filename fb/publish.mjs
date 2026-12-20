/**
 * fb/publish.mjs
 * ─────────────────────────────────────────────────────────────
 * STEP 6 — the Facebook stage. Orchestrates the two workflows and owns the
 * job record, the duplicate checks and the final summary.
 *
 *   WORKFLOW A  final.mp4  → validate → publish as a Page Reel
 *   WORKFLOW B  pick tip   → Flow image → publish as a Page image post
 *
 * The workflows are INDEPENDENT on purpose: each runs in its own try/catch and
 * writes its own state, so a failed Reel upload does not stop the tip post and
 * a Flow outage does not stop the Reel. Neither can affect the video pipeline
 * that produced final.mp4 — by the time this runs, that work is already done
 * and saved.
 *
 * Runs two ways:
 *   - imported by flow-pipeline.mjs as STEP 6 (reuses the pipeline's browser)
 *   - standalone: `node fb/publish.mjs` (acquires its own browser)
 * ─────────────────────────────────────────────────────────────
 */

import { existsSync, statSync } from "fs";
import { resolve } from "path";
import { fileURLToPath } from "url";

import { CONFIG, PATHS, ensureDirs, describeConfig, envFileLoaded } from "./config.mjs";
import { log, warn, ok, fail, block, sleep, openLogFile, closeLogFile, withRetry } from "./log.mjs";
import { validateForReel, describeProbe, validateImage } from "./video.mjs";
import {
  newJobId, createJob, saveJob, setState, finishJob, hashFile, shortHash,
  findPublishedVideo, recordPublishedVideo, findTipPost, recordTipPost,
  dailyLimitReached, videoIsFresh, writeReelRecord, REEL_STATE, POST_STATE,
} from "./jobs.mjs";
import { readVideoMeta, buildReelCaption } from "./caption.mjs";
import { pickTip, buildTipPayload, rememberTip } from "./tips.mjs";
import { generateTipImage } from "./image.mjs";
import { publishReel, previewReel } from "./reel.mjs";
import { publishTipPost, previewTipPost } from "./post.mjs";

const T_VIDEO = "VIDEO";
const T_FB = "FACEBOOK";
const T_TIP = "TIP";
const T_JOB = "JOB";

// ─── WORKFLOW A ──────────────────────────────────────────────────────────────

async function runReelWorkflow({ page, job, videoPath, topic, meta }) {
  const result = {
    attempted: true, published: false, confirmed: false, skipped: false,
    reelId: null, reelUrl: null, error: null, caption: null,
  };

  // ── 1-7. the file, then the Reels spec ──
  log(T_VIDEO, `${videoPath} detected.`);
  const validation = validateForReel(videoPath);

  for (const w of validation.warnings) warn(T_VIDEO, w);

  if (!validation.ok) {
    for (const e of validation.errors) fail(T_VIDEO, e);
    result.error = `video failed Reels validation: ${validation.errors.join("; ")}`;
    setState(job, REEL_STATE.REEL_FAILED, { detail: result.error });
    return result;
  }

  const probeSummary = describeProbe(validation.probe);
  ok(T_VIDEO, `Validation successful — ${probeSummary}`);
  job.VIDEO_PROBE = probeSummary;
  setState(job, REEL_STATE.VIDEO_VALIDATED, { detail: probeSummary });

  // ── duplicate prevention ──
  const videoHash = await hashFile(videoPath);
  job.VIDEO_HASH = videoHash;
  saveJob(job);
  log(T_VIDEO, `Video hash ${shortHash(videoHash)}…`);

  const already = findPublishedVideo(videoHash);
  if (already) {
    ok(T_FB, `This exact video was already published on ${already.at} (${already.state}).`);
    log(T_FB, `Existing Reel: ${already.reelId || "id unknown"}${already.reelUrl ? ` — ${already.reelUrl}` : ""}`);
    log(T_FB, "SKIPPING duplicate publish.");
    setState(job, REEL_STATE.REEL_SKIPPED_DUPLICATE, {
      detail: `already published as ${already.reelId || "unknown id"}`,
      fields: { REEL_ID: already.reelId || null, REEL_URL: already.reelUrl || null },
    });
    return { ...result, skipped: true, published: true, confirmed: Boolean(already.reelId), reelId: already.reelId || null, reelUrl: already.reelUrl || null };
  }

  // ── caption, from the same metadata the video was built from ──
  const { caption, source } = buildReelCaption({ meta, topic });
  job.VIDEO_CAPTION = caption;
  result.caption = caption;
  saveJob(job);
  log(T_FB, `Caption ready (${caption.length} chars, from ${source}).`);

  if (CONFIG.dryRun) {
    previewReel({ videoPath, caption, probeSummary });
    if (!CONFIG.dryRunOpenComposer) {
      log(T_FB, "DRY RUN — Facebook not contacted at all (set FB_DRY_RUN_OPEN_COMPOSER=1 to exercise the composer).");
      return { ...result, published: false, dryRun: true };
    }
  }

  // ── daily ceiling ──
  const limit = dailyLimitReached();
  if (limit.reached && !CONFIG.dryRun) {
    result.error = `daily publish limit reached (${limit.used}/${limit.limit}) — refusing to publish`;
    warn(T_FB, result.error);
    setState(job, REEL_STATE.REEL_FAILED, { detail: result.error });
    return result;
  }

  // ── publish ──
  try {
    const outcome = await publishReel({ page, job, videoPath, caption, probeSummary, probe: validation.probe });

    if (outcome.dryRun) return { ...result, published: false, dryRun: true };

    result.published = outcome.published;
    result.confirmed = outcome.confirmed;
    result.reelId = outcome.reelId;
    result.reelUrl = outcome.reelUrl;

    if (outcome.confirmed) {
      ok(T_FB, "Reel published.");
      log(T_FB, `Reel ID: ${outcome.reelId}`);
      if (outcome.reelUrl) log(T_FB, `Reel URL: ${outcome.reelUrl}`);
      setState(job, REEL_STATE.REEL_PUBLISHED, {
        detail: outcome.reelId,
        fields: { REEL_ID: outcome.reelId, REEL_URL: outcome.reelUrl },
      });
      recordPublishedVideo(videoHash, {
        state: REEL_STATE.REEL_PUBLISHED,
        jobId: job.JOB_ID, reelId: outcome.reelId, reelUrl: outcome.reelUrl, videoPath,
      });
    } else {
      warn(T_FB, `Reel publish could not be confirmed: ${outcome.why || "no confirmation signal"}`);
      warn(T_FB, "Treating it as PUBLISHED-UNCONFIRMED. It will NOT be retried automatically —");
      warn(T_FB, "check the Page, and if nothing was posted, re-run with FB_FORCE_RETRY=1.");
      setState(job, REEL_STATE.REEL_PUBLISH_UNCONFIRMED, { detail: outcome.why });
      // Recorded in the index precisely so a restart does not publish again.
      recordPublishedVideo(videoHash, {
        state: REEL_STATE.REEL_PUBLISH_UNCONFIRMED,
        jobId: job.JOB_ID, reelId: null, reelUrl: null, videoPath, why: outcome.why,
      });
    }
  } catch (err) {
    result.error = err.message;
    fail(T_FB, `Reel workflow failed: ${err.message}`);
    setState(job, REEL_STATE.REEL_FAILED, { detail: err.message });
  }

  return result;
}

// ─── WORKFLOW B ──────────────────────────────────────────────────────────────

async function runTipWorkflow({ page, context, job, topic, flowProjectUrl = null }) {
  const result = {
    attempted: true, published: false, confirmed: false, skipped: false,
    tipId: null, tipTitle: null, imagePath: null, imageSource: null,
    postId: null, postUrl: null, error: null,
  };

  // ── tip: generated fresh where possible, otherwise from the bank ──
  log(T_TIP, "Generating frontend tip …");

  let tip = null;
  let reason = null;
  let rejected = [];

  if ((CONFIG.tipSource === "generate" || CONFIG.tipSource === "auto") && page && !process.env.FB_TIP_ID) {
    try {
      const { generateTipWithChatGPT } = await import("./tipgen.mjs");
      const { readTipHistoryPublic } = await import("./tips.mjs");
      // Hand over recent topics so the model does not repeat the page's output.
      const avoid = readTipHistoryPublic().slice(0, 12).map((h) => h.topic || h.title).filter(Boolean);
      if (topic) avoid.unshift(topic);

      const gen = await generateTipWithChatGPT(page, { avoid });
      if (gen.ok) {
        tip = gen.tip;
        reason = "generated fresh by ChatGPT";
      } else if (CONFIG.tipSource === "generate") {
        result.error = `tip generation failed: ${gen.why}`;
        fail(T_TIP, result.error);
        setState(job, POST_STATE.FACEBOOK_POST_FAILED, { detail: result.error });
        return result;
      } else {
        warn(T_TIP, `Falling back to the curated bank: ${gen.why}`);
      }
    } catch (err) {
      warn(T_TIP, `Tip generation threw (${err.message}) — falling back to the curated bank.`);
    }
  }

  if (!tip) {
    const picked = pickTip({ videoTopic: topic });
    tip = picked.tip;
    reason = picked.reason;
    rejected = picked.rejected || [];
  }

  log(T_TIP, `Topic: ${tip.area} — ${tip.topic}`);
  log(T_TIP, `Selection: ${reason}.`);
  const nearDupes = rejected.filter((r) => /similar|overlaps/.test(r.why));
  if (nearDupes.length) {
    log(T_TIP, `Rejected ${nearDupes.length} near-duplicate(s), e.g. ${nearDupes[0].id} (${nearDupes[0].why}).`);
  }

  const payload = buildTipPayload(tip, CONFIG.flowImageAspect);

  result.tipId = tip.id;
  result.tipTitle = tip.title;
  Object.assign(job, {
    TIP_ID: tip.id,
    TIP_TITLE: tip.title,
    TIP_CONTENT: payload.caption,
    TIP_IMAGE_PROMPT: payload.imagePrompt,
  });
  setState(job, POST_STATE.TIP_GENERATED, { detail: tip.id });
  setState(job, POST_STATE.IMAGE_PROMPT_GENERATED, { detail: `${payload.imagePrompt.length} chars` });
  log(T_TIP, "Image prompt generated.");

  // ── duplicate prevention ──
  const alreadyPosted = findTipPost(tip.id);
  if (alreadyPosted) {
    ok(T_FB, `Tip "${tip.id}" was already posted on ${alreadyPosted.at} (${alreadyPosted.state}).`);
    log(T_FB, "SKIPPING duplicate tip post.");
    setState(job, POST_STATE.FACEBOOK_POST_SKIPPED_DUPLICATE, { detail: tip.id });
    return {
      ...result, skipped: true, published: true,
      confirmed: Boolean(alreadyPosted.postId),
      postId: alreadyPosted.postId || null, postUrl: alreadyPosted.postUrl || null,
    };
  }

  // ── image ──
  log(T_TIP, `Generating the visual (source policy: ${CONFIG.tipImageSource}) …`);
  const image = await generateTipImage({ tip, payload, jobId: job.JOB_ID, page, context, flowProjectUrl });

  if (!image.ok) {
    result.error = `image generation failed: ${image.reason}`;
    fail(T_TIP, result.error);
    setState(job, POST_STATE.FACEBOOK_POST_FAILED, { detail: result.error });
    return result;
  }

  result.imagePath = image.path;
  result.imageSource = image.source;
  job.IMAGE_PATH = image.path;
  job.IMAGE_SOURCE = image.source;
  setState(job, POST_STATE.IMAGE_GENERATED, { detail: `${image.source} → ${image.path}` });
  ok(T_TIP, `Image generated via ${image.source}: ${image.path}`);

  const imageCheck = validateImage(image.path);
  if (!imageCheck.ok) {
    result.error = `image failed validation: ${imageCheck.error}`;
    fail(T_TIP, result.error);
    setState(job, POST_STATE.FACEBOOK_POST_FAILED, { detail: result.error });
    return result;
  }
  if (imageCheck.warning) warn(T_TIP, imageCheck.warning);
  setState(job, POST_STATE.IMAGE_VALIDATED, {
    detail: `${imageCheck.format}, ${(imageCheck.sizeBytes / 1024).toFixed(0)} KB`,
  });
  ok(T_TIP, `Image validated (${imageCheck.format}, ${(imageCheck.sizeBytes / 1024).toFixed(0)} KB).`);

  if (CONFIG.dryRun) {
    previewTipPost({ tip, payload, imagePath: image.path, imageSource: image.source });
    if (!CONFIG.dryRunOpenComposer) {
      log(T_FB, "DRY RUN — Facebook not contacted for the tip post.");
      // Remembered even in a dry run, so repeated dry runs show varied tips.
      rememberTip(tip);
      return { ...result, published: false, dryRun: true };
    }
  }

  const limit = dailyLimitReached();
  if (limit.reached && !CONFIG.dryRun) {
    result.error = `daily publish limit reached (${limit.used}/${limit.limit}) — refusing to publish`;
    warn(T_FB, result.error);
    setState(job, POST_STATE.FACEBOOK_POST_FAILED, { detail: result.error });
    return result;
  }

  // ── publish ──
  try {
    const outcome = await publishTipPost({ page, job, imagePath: image.path, caption: payload.caption });

    if (outcome.dryRun) {
      rememberTip(tip);
      return { ...result, published: false, dryRun: true };
    }

    result.published = outcome.published;
    result.confirmed = outcome.confirmed;
    result.postId = outcome.postId;
    result.postUrl = outcome.postUrl;

    if (outcome.confirmed) {
      ok(T_FB, "Image post published.");
      log(T_FB, `Post ID: ${outcome.postId}`);
      if (outcome.postUrl) log(T_FB, `Post URL: ${outcome.postUrl}`);
      setState(job, POST_STATE.FACEBOOK_POST_PUBLISHED, {
        detail: outcome.postId,
        fields: { FACEBOOK_POST_ID: outcome.postId, FACEBOOK_POST_URL: outcome.postUrl },
      });
      recordTipPost(tip.id, {
        state: POST_STATE.FACEBOOK_POST_PUBLISHED,
        jobId: job.JOB_ID, postId: outcome.postId, postUrl: outcome.postUrl,
        title: tip.title, imageSource: image.source,
      });
    } else {
      warn(T_FB, `Post publish could not be confirmed: ${outcome.why || "no confirmation signal"}`);
      setState(job, POST_STATE.FACEBOOK_POST_UNCONFIRMED, { detail: outcome.why });
      recordTipPost(tip.id, {
        state: POST_STATE.FACEBOOK_POST_UNCONFIRMED,
        jobId: job.JOB_ID, postId: null, postUrl: null, title: tip.title, why: outcome.why,
      });
    }

    rememberTip(tip);
  } catch (err) {
    result.error = err.message;
    fail(T_FB, `Tip workflow failed: ${err.message}`);
    setState(job, POST_STATE.FACEBOOK_POST_FAILED, { detail: err.message });
  }

  return result;
}

// ─── SUMMARY ─────────────────────────────────────────────────────────────────

function printSummary({ job, videoPath, reel, tip }) {
  const state = (r) => {
    if (!r?.attempted) return "NOT RUN";
    if (r.dryRun) return "DRY RUN (nothing published)";
    if (r.skipped) return "SKIPPED (already published)";
    if (r.confirmed) return "YES";
    if (r.published) return "UNCONFIRMED — check the Page";
    return "NO";
  };

  const lines = [
    "",
    "══════════════════════════════════════════════",
    "  FACEBOOK AUTOMATION SUMMARY",
    "══════════════════════════════════════════════",
    "",
    "VIDEO:",
    `  ${videoPath || "(none)"}`,
    `  ${job.VIDEO_PROBE || "not probed"}`,
    `  hash: ${job.VIDEO_HASH ? shortHash(job.VIDEO_HASH) + "…" : "n/a"}`,
    "",
    "FACEBOOK REEL:",
    `  Published: ${state(reel)}`,
    `  Reel ID  : ${reel?.reelId || "—"}`,
    `  URL      : ${reel?.reelUrl || "—"}`,
    ...(reel?.error ? [`  Error    : ${reel.error}`] : []),
    "",
    "FRONTEND TIP:",
    `  Tip ID   : ${tip?.tipId || "—"}`,
    `  Topic    : ${tip?.tipTitle || "—"}`,
    `  Image    : ${tip?.imagePath || "—"}${tip?.imageSource ? ` [${tip.imageSource}]` : ""}`,
    "",
    "FACEBOOK IMAGE POST:",
    `  Published: ${state(tip)}`,
    `  Post ID  : ${tip?.postId || "—"}`,
    `  URL      : ${tip?.postUrl || "—"}`,
    ...(tip?.error ? [`  Error    : ${tip.error}`] : []),
    "",
    "JOB:",
    `  ${job.JOB_ID}`,
    `  status : ${job.STATUS}`,
    `  record : ${PATHS.jobs}/${job.JOB_ID}.json`,
    `  log    : ${PATHS.logs}/${job.JOB_ID}.log`,
    "══════════════════════════════════════════════",
    "",
  ];

  block(lines);
}

/**
 * What the whole stage should report as, given the two independent outcomes.
 *
 * Failures are ranked ahead of the dry-run verdict on purpose: a dry run where
 * one workflow blew up is not a clean dry run, and reporting it as
 * DRY_RUN_COMPLETE would hide exactly the thing a dry run exists to surface.
 */
function overallStatus(reel, tip) {
  const scored = [reel, tip].filter((r) => r?.attempted);
  if (scored.length === 0) return "NOTHING_TO_DO";

  const failed = scored.filter((r) => r.error);
  if (failed.length === scored.length) return "FAILED";
  if (failed.length > 0) return "PARTIAL";

  if (scored.some((r) => r.dryRun)) return "DRY_RUN_COMPLETE";

  const good = scored.filter((r) => r.published).length;
  if (good === scored.length) return "COMPLETE";
  if (good === 0) return "FAILED";
  return "PARTIAL";
}

// ─── STAGE ENTRY POINT ───────────────────────────────────────────────────────

/**
 * Called by flow-pipeline.mjs as STEP 6.
 *
 * Never throws: the video pipeline has already succeeded by the time this
 * runs, and no Facebook problem is worth turning a good video into a failed
 * pipeline run. Everything is reported through the summary instead.
 */
export async function runFacebookStage({
  page = null,
  finalVideo = null,
  metaFile = null,
  topic = null,
  flowProjectUrl = null,
  // Narrows FB_WORKFLOWS for this call; the pipeline passes ["tip"] on a run
  // that produced no Reel, so a stale final.mp4 is never re-published.
  workflows = null,
} = {}) {
  const WORKFLOWS = Array.isArray(workflows)
    ? CONFIG.workflows.filter((w) => workflows.includes(w))
    : CONFIG.workflows;
  if (!CONFIG.enabled) {
    log(T_FB, "FB_ENABLED is false — Facebook stage skipped.");
    return { status: "DISABLED" };
  }

  ensureDirs();
  const jobId = newJobId();
  openLogFile(jobId);

  log(T_JOB, `Job ${jobId} started.`);
  log(T_JOB, `Config: ${describeConfig()}`);
  if (!envFileLoaded) warn(T_JOB, "No .env file loaded — configuration is coming from the shell environment only.");
  if (CONFIG.dryRun) log(T_JOB, "DRY RUN is ON. Nothing will be published.");

  // ── resolve the video ──
  let videoPath = finalVideo || CONFIG.finalVideo;
  let videoUsable = true;

  if (videoPath && existsSync(videoPath)) {
    videoPath = resolve(videoPath);
  } else {
    warn(T_VIDEO, `${videoPath} does not exist — the Reel workflow cannot run.`);
    videoUsable = false;
  }

  // A path handed over by the CapCut stage is fresh by definition. One merely
  // found on disk might be days old, and publishing a stale render silently
  // would be worse than skipping.
  if (videoUsable && !finalVideo) {
    const freshness = videoIsFresh(videoPath);
    if (!freshness.fresh) {
      warn(T_VIDEO, `${videoPath} is ${Math.round(freshness.ageMin)} min old (limit ${CONFIG.maxVideoAgeMin}).`);
      warn(T_VIDEO, "The CapCut stage did not produce it this run, so it is treated as stale.");
      warn(T_VIDEO, "Raise FB_MAX_VIDEO_AGE_MIN to publish it anyway.");
      videoUsable = false;
    }
  }

  const job = createJob({ jobId, videoPath: videoUsable ? videoPath : null, videoTopic: topic });
  saveJob(job);
  if (videoUsable) setState(job, REEL_STATE.VIDEO_GENERATED, { detail: videoPath });

  const meta = readVideoMeta(metaFile || CONFIG.metaFile);
  if (!meta.ok) warn(T_FB, `${metaFile || CONFIG.metaFile} not readable — the caption will be synthesised.`);
  if (!job.VIDEO_TOPIC && meta.title) job.VIDEO_TOPIC = meta.title;

  const context = page?.context?.() || null;
  let workPage = page;
  let ownedPage = null;

  // A dedicated tab keeps this stage away from whatever the video pipeline left
  // on screen (a CapCut export dialog, mid-render), and lets it be closed
  // cleanly afterwards without touching the user's other tabs.
  if (context) {
    try {
      ownedPage = await context.newPage();
      workPage = ownedPage;
      log(T_FB, "Opened a dedicated tab for the Facebook stage.");
    } catch {
      warn(T_FB, "Could not open a new tab — reusing the pipeline's page.");
    }
  }

  // Navigating away from a composer that holds an unsaved draft raises a
  // "Leave site?" dialog. Playwright auto-dismisses those, but the auto-handler
  // races the dialog closing itself and throws Page.handleJavaScriptDialog
  // out of band — an unhandled rejection that killed the process AFTER a
  // successful publish click, which is the worst possible moment to die.
  if (workPage) {
    // Any click that summons a file picker (the home feed's "Photo/video"
    // button now opens one DIRECTLY, not the composer) would otherwise leave
    // a native OS "Open Files" window over the page for good. A registered
    // filechooser listener makes Playwright intercept the picker, so no OS
    // window ever appears; attachFile() still gets the chooser via its own
    // waitForEvent when it actually wants to upload.
    workPage.on("filechooser", () => {});
    workPage.on("dialog", (dialog) => {
      // "Leave site?" (beforeunload) must be ACCEPTED: dismissing it means
      // "stay", which cancelled every navigation the post verifier made, so
      // it sat on the composer reporting "No new post visible yet" forever.
      if (dialog.type() === "beforeunload") {
        log(T_FB, "Accepting the \"Leave site?\" prompt so navigation can continue.");
        dialog.accept().catch(() => {});
        return;
      }
      log(T_FB, `Dismissing browser dialog: "${(dialog.message() || "").slice(0, 60)}"`);
      dialog.dismiss().catch(() => {});
    });
  }

  let reel = { attempted: false };
  let tip = { attempted: false };

  // A dry run that is not driving the composer never touches Facebook, so it
  // can validate, caption, pick a tip and render an image with no page at all.
  const pageRequired = !CONFIG.dryRun || CONFIG.dryRunOpenComposer;

  try {
    // ── WORKFLOW A ──
    if (WORKFLOWS.includes("reel")) {
      if (!videoUsable) {
        warn(T_FB, "Workflow A skipped — no usable final.mp4.");
      } else if (!workPage && pageRequired) {
        warn(T_FB, "Workflow A skipped — no browser page available.");
      } else {
        reel = await runReelWorkflow({ page: workPage, job, videoPath, topic, meta });
        writeReelRecord(job.JOB_ID, {
          videoPath,
          videoHash: job.VIDEO_HASH,
          videoProbe: job.VIDEO_PROBE,
          videoTopic: job.VIDEO_TOPIC,
          caption: reel.caption || job.VIDEO_CAPTION,
          reelId: reel.reelId,
          reelUrl: reel.reelUrl,
          state: job.REEL_STATE,
          dryRun: Boolean(reel.dryRun),
          error: reel.error || null,
        });
      }
    } else {
      log(T_FB, "Workflow A (Reel) not in FB_WORKFLOWS — skipped.");
    }

    // ── WORKFLOW B ── independent of whatever happened above
    // Workflow A may have left the tab dead; give B a live one.
    if (workPage?.isClosed?.() && context) {
      warn(T_FB, "The stage tab closed during Workflow A — opening a fresh one for Workflow B.");
      try {
        ownedPage = await context.newPage();
        workPage = ownedPage;
        workPage.on("dialog", (d) => d.dismiss().catch(() => {}));
      } catch (e) {
        warn(T_FB, `Could not open a replacement tab: ${e.message}`);
      }
    }

    if (WORKFLOWS.includes("tip")) {
      if (!workPage && pageRequired) {
        warn(T_FB, "Workflow B skipped — no browser page available.");
      } else {
        // Watchdog. A run sat silent forever right after "Trying Page post
        // composer" — some page call never returned — and blocked STEP 7.
        // Each navigation step now has its own limit (gotoFirst); this is the
        // backstop so the pipeline always moves on.
        const limitMs = Number(process.env.FB_TIP_TIMEOUT_MS || 600_000);
        let timer;
        tip = await Promise.race([
          runTipWorkflow({ page: workPage, context, job, topic, flowProjectUrl }),
          new Promise((resolveTimeout) => {
            timer = setTimeout(() => {
              fail(T_FB, `Tip post did not finish within ${Math.round(limitMs / 60_000)} min — abandoning it.`);
              resolveTimeout({ attempted: true, published: false, error: `tip workflow timed out after ${Math.round(limitMs / 1000)} s` });
            }, limitMs);
          }),
        ]);
        clearTimeout(timer);
      }
    } else {
      log(T_FB, "Workflow B (tip post) not in FB_WORKFLOWS — skipped.");
    }
  } catch (err) {
    // Belt and braces: each workflow already catches its own failures.
    fail(T_FB, `Unexpected failure in the Facebook stage: ${err.message}`);
    job.ERROR = err.message;
  } finally {
    if (ownedPage) await ownedPage.close().catch(() => {});
  }

  const status = overallStatus(reel, tip);
  const errors = [reel.error, tip.error].filter(Boolean);
  finishJob(job, { status, error: errors.length ? errors.join(" | ") : null });

  printSummary({ job, videoPath: videoUsable ? videoPath : null, reel, tip });

  if (status === "PARTIAL" || status === "FAILED") {
    block([
      "WHAT FAILED:",
      ...(reel.error ? [`  Reel      : ${reel.error}`] : []),
      ...(tip.error ? [`  Tip post  : ${tip.error}`] : []),
      `  Video file     : ${videoUsable ? `${videoPath} is present and untouched by this stage` : "no usable final video this run"}`,
      `  Reel published : ${reel.published ? (reel.confirmed ? "yes" : "unconfirmed") : "no"}`,
      `  Tip published  : ${tip.published ? (tip.confirmed ? "yes" : "unconfirmed") : "no"}`,
      "  Retries        : network/navigation steps were retried with exponential backoff;",
      "                   publish clicks are never retried automatically.",
      "",
    ]);
  }

  log(T_JOB, `Job ${jobId} finished — ${status}.`);
  closeLogFile();

  return { status, jobId, job, reel, tip };
}

// ─── STANDALONE ──────────────────────────────────────────────────────────────

async function standalone() {
  // Nothing from the browser transport is allowed to take the process down
  // before the job record and summary are written.
  process.on("unhandledRejection", (err) => {
    warn(T_FB, `Ignored unhandled rejection from the browser transport: ${err?.message || err}`);
  });

  block([
    "══════════════════════════════════════════════",
    " Facebook publishing stage (standalone)       ",
    "══════════════════════════════════════════════",
  ]);

  // Imported lazily so this module stays importable from flow-pipeline.mjs
  // with no circular-evaluation risk.
  const pipeline = await import("../flow-pipeline.mjs");

  const wantsTip = CONFIG.workflows.includes("tip");
  const needsBrowser =
    !CONFIG.dryRun ||
    CONFIG.dryRunOpenComposer ||
    (wantsTip && CONFIG.tipImageSource !== "card") ||
    // Generating a tip goes through the ChatGPT session, so even a dry run
    // with the local card renderer needs the browser.
    (wantsTip && CONFIG.tipSource !== "bank" && !process.env.FB_TIP_ID);

  let handle = null;
  try {
    if (needsBrowser) {
      // Start a debuggable Chrome if none is up, so running this command on
      // its own does not silently fall back to a fresh, logged-out profile.
      const { ensureDebugChrome, ensureFacebookSession } = await import("./session.mjs");

      const chrome = await ensureDebugChrome();
      if (!chrome.ok) {
        fail(T_FB, chrome.why);
        process.exitCode = 1;
        return;
      }
      if (chrome.started) log(T_FB, `Started ${chrome.version} on the automation profile.`);

      handle = await pipeline.acquireBrowser();

      // Check the login BEFORE generating anything. Discovering it deep in the
      // composer wastes a tip, an image and several minutes.
      const waitMs = Number(process.env.FB_LOGIN_WAIT_MS || (chrome.started ? 300_000 : 0));
      const session = await ensureFacebookSession(handle.context, { waitMs });

      if (!session.ok) {
        fail(T_FB, session.why);
        block([
          "",
          "  Fix it with:",
          "    npm run facebook:login      # opens Chrome, waits for you to sign in",
          "  then re-run this command, leaving that Chrome window OPEN.",
          "",
        ]);
        process.exitCode = 1;
        return;
      }
    } else {
      log(T_FB, "Dry run with a local card image — no browser needed.");
    }

    const result = await runFacebookStage({
      page: handle?.page || null,
      finalVideo: null, // resolved from config, with the staleness guard applied
      metaFile: CONFIG.metaFile,
      topic: null,
    });

    if (handle && handle.mode !== "cdp") {
      log(T_FB, "Closing the browser context …");
      await handle.context.close().catch(() => {});
    } else if (handle) {
      // Close the tabs this stage opened (Facebook, Flow), keep the user's.
      await pipeline.cleanupTabs(handle).catch(() => {});
      log(T_FB, "Attached over CDP — your own tabs are untouched, browser left open.");
      // Detach the client so the process can exit; the browser stays running.
      await handle.browser?.close().catch(() => {});
    }

    process.exitCode = /COMPLETE|DRY_RUN_COMPLETE|NOTHING_TO_DO|DISABLED/.test(result.status) ? 0 : 1;
  } catch (err) {
    fail(T_FB, `Standalone run failed: ${err.message}`);
    console.error(err.stack);
    if (handle && handle.mode !== "cdp" && handle.context) {
      await handle.context.close().catch(() => {});
    }
    process.exitCode = 1;
  }
}

// Only run when invoked directly, never on import.
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  standalone();
}
