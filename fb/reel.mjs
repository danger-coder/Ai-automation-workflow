/**
 * fb/reel.mjs
 * ─────────────────────────────────────────────────────────────
 * WORKFLOW A — publishes final.mp4 to the Page as a Facebook REEL.
 *
 * Deliberately a Reel, not a plain video upload: the Reels composer is a
 * distinct surface, and a 9:16 clip pushed through the normal video composer
 * lands in the Videos tab rather than the Reels feed, which is where the reach
 * actually is.
 *
 * The publish click is treated as a one-shot, irreversible action:
 *   - it is never retried automatically
 *   - anything that could publish to the wrong identity hard-fails first
 *   - an ambiguous outcome is recorded as UNCONFIRMED, never as success
 * ─────────────────────────────────────────────────────────────
 */

import { basename } from "path";
import { CONFIG } from "./config.mjs";
import { log, warn, ok, fail, sleep, pace, withRetry, block } from "./log.mjs";
import {
  firstVisible, dumpControls, shot, gotoFirst, verifyPageVoice, switchToPageVoice, clickControl, dismissOverlays,
  attachFile, findComposerTextbox, typeCaption, waitForUploadReady, findPublishControl,
} from "./browser.mjs";
import { snapshotRecent, waitForNewItem, readPublishFeedback, confirmAuthorship } from "./verify.mjs";
import { REEL_STATE, setState } from "./jobs.mjs";

const TAG = "FACEBOOK";

// ─── COMPOSER ENTRY POINTS ───────────────────────────────────────────────────
// Ordered most-reliable-first. Business Suite comes before facebook.com because
// its composer is a plain page with real file inputs, while the consumer UI
// wraps everything in a dialog stack that shifts between rollouts.

function reelComposerCandidates() {
  const asset = CONFIG.pageId ? `?asset_id=${encodeURIComponent(CONFIG.pageId)}` : "";

  // HOME FEED FIRST. This is the route Karan publishes by hand, and it is a
  // single-screen composer rather than Business Suite's Create/Edit/Share
  // wizard — fewer steps, fewer places to misfire. Business Suite stays as a
  // fallback because its upload half is proven to work.
  // HOME FEED FIRST, and this order matters for more than convenience: the
  // reel upload screen renders no Page name at all, so identity can only be
  // confirmed on the home feed before the composer is opened. Putting
  // /reels/create first makes the identity gate fail and blocks every publish.
  return [
    "https://www.facebook.com/",
    "https://www.facebook.com/reels/create",
    `https://business.facebook.com/latest/reels_composer${asset}`,
    CONFIG.pageId ? "https://business.facebook.com/latest/reels_composer" : null,
    CONFIG.pageUrl || null,
  ].filter(Boolean);
}

/**
 * The home feed shows a composer row, not a reel composer — the "Reel" button
 * has to be clicked to get there. Landing on facebook.com/ and finding no file
 * input is therefore expected, not a failure.
 */
// Identity proven on the home feed carries into the composer it opens: the
// reel upload screen shows no Page name, so checking there alone would either
// block every publish or force the check to be dropped entirely.
let voiceConfirmedVia = null;

async function openHomeReelComposer(page) {
  // Attempt the switch first; verifyPageVoice still decides whether to publish.
  let voice = await verifyPageVoice(page);
  if (!voice.ok) voice = await switchToPageVoice(page, { tag: TAG });

  if (voice.ok) {
    voiceConfirmedVia = `${voice.why} (confirmed on the home feed before opening the composer)`;
    log(TAG, `Page voice confirmed on the home feed — ${voice.why}.`);
  } else {
    warn(TAG, `Home feed is not in Page voice: ${voice.why}`);
    return false;
  }

  // Target the composer's Reel button ONLY. The site nav also contains a
  // "Reels" link, and matching that navigates to the reels WATCH feed — where
  // a stray file input then looks like a composer and the video gets attached
  // to a stranger's reel page.
  const reelButton = await firstVisible(
    page.locator(
      'div[role="main"] [aria-label="Reel"], ' +
      'div[role="main"] a[href*="/reels/create"]'
    ).filter({ hasNot: page.locator('[role="navigation"]') })
  );
  if (!reelButton) {
    warn(TAG, "No Reel button inside the home composer.");
    return false;
  }

  const box = await reelButton.boundingBox().catch(() => null);
  if (!box || box.y < 60) {
    warn(TAG, "Candidate Reel control looks like site navigation — refusing to click it.");
    return false;
  }

  log(TAG, 'Home feed detected — clicking the "Reel" composer button …');
  await reelButton.click({ timeout: 15_000 }).catch(() => {});
  await sleep(7_000);
  return true;
}

/** Is this surface something we can actually upload a Reel through? */
async function detectReelComposer(page) {
  // On the home feed the composer must be opened before it can be detected.
  if (/facebook\.com\/?(\?.*)?$/.test(page.url())) {
    await openHomeReelComposer(page);
  }

  // The reels WATCH feed also carries video elements and file inputs. Attaching
  // there uploads nothing and wastes a run, so it is rejected outright.
  const watchFeed = await page.evaluate(() => {
    const text = (document.body.innerText || "").slice(0, 3_000);
    return /see owner profile|original audio|unmute/i.test(text) && !/create reel|add video|upload/i.test(text);
  }).catch(() => false);

  if (watchFeed) return { ok: false, why: "this is the reels watch feed, not a composer" };

  const evidence = await page.evaluate(() => {
    const inputs = [...document.querySelectorAll('input[type="file"]')].map(
      (i) => i.getAttribute("accept") || ""
    );
    const text = (document.body.innerText || "").slice(0, 4_000);
    return {
      videoInput: inputs.some((a) => /video|mp4/i.test(a)),
      anyInput: inputs.length > 0,
      reelWords: /\breel\b/i.test(text),
      uploadWords: /(add video|upload video|select video|drag and drop|choose file)/i.test(text),
    };
  }).catch(() => ({}));

  if (evidence.videoInput) return { ok: true, why: "video file input present" };
  if (evidence.anyInput && evidence.reelWords) return { ok: true, why: "file input on a reel surface" };
  if (evidence.reelWords && evidence.uploadWords) return { ok: true, why: "reel upload prompt visible" };

  return {
    ok: false,
    why: `no reel upload affordance (input=${evidence.anyInput}, reelWords=${evidence.reelWords})`,
  };
}

// ─── PUBLISH CLICK-THROUGH ───────────────────────────────────────────────────

// Anything that could publish at the wrong time, to the wrong place, or cost
// money. Never clicked, even if it matches a wanted label.
const FORBIDDEN = ["schedule", "draft", "later", "boost", "promote", "delete", "discard", "cancel", "back"];

const NEXT_LABELS = ["Next", "Continue"];
// Ordered by how unambiguous they are. A bare "Share" is last because it is
// also the name of the composer's third wizard STEP; the step-indicator filter
// in findPublishControl is what keeps the two apart.
const PUBLISH_LABELS = ["Publish", "Publish now", "Share now", "Post", "Share"];

/**
 * Walks the composer's Next → … → Publish sequence.
 *
 * The Reels composer is a multi-step wizard whose step count varies (audio,
 * cover-image and thumbnail steps come and go), so rather than assuming a
 * shape, this advances while a Next exists and then publishes — the same
 * drill-down approach the CapCut export stage uses, with screenshots at each
 * level so a UI change is diagnosable from the logs alone.
 */
async function advanceToPublish(page, { jobId, dryRun }) {
  const visited = [];

  for (let step = 1; step <= 6; step++) {
    await pace(CONFIG.paceMs);

    // ORDER MATTERS: advance while a Next exists, and only treat a publish
    // label as terminal once there is no Next left. Checking publish first is
    // what made this click the "Share" STEP instead of walking the wizard —
    // the composer's third step is literally named after the action.
    const next = await findPublishControl(page, { labels: NEXT_LABELS, excludeLabels: FORBIDDEN });

    if (next && !next.disabled) {
      log(TAG, `Step ${step}: clicking "${next.label}" …`);
      visited.push(next.label);
      // clickControl, not a raw click: Facebook floats elements over the
      // wizard's footer, so the hit-test click times out on a button that is
      // perfectly clickable via the DOM. The publish click already used this.
      await clickControl(next.control, { tag: TAG, label: next.label });
      await sleep(4_000);
      await shot(page, `${jobId}-reel-step${step}`);

      if (dryRun) {
        log(TAG, "DRY RUN — stopping the wizard walk here.");
        return { publish: null, visited, stoppedForDryRun: true };
      }
      continue;
    }

    const publish = await findPublishControl(page, {
      labels: PUBLISH_LABELS,
      excludeLabels: FORBIDDEN,
    });

    if (publish && !publish.disabled) {
      log(TAG, `Step ${step}: publish control ready ("${publish.label}").`);
      return { publish, visited };
    }

    // Neither is actionable yet — the composer is usually still settling
    // after a step transition.
    if (next?.disabled || publish?.disabled) {
      const which = next?.disabled ? next.label : publish.label;
      log(TAG, `Step ${step}: "${which}" is present but disabled — waiting for the composer to settle …`);
      await sleep(6_000);
      continue;
    }

    const controls = await dumpControls(page, 26);
    await shot(page, `${jobId}-reel-step${step}`);
    throw new Error(
      `Stuck at step ${step}: no Next and no enabled Publish. Visible controls: ${JSON.stringify(controls)}`
    );
  }

  throw new Error("Ran out of wizard steps without finding an enabled Publish control");
}

// ─── WORKFLOW A ──────────────────────────────────────────────────────────────

/**
 * Publishes the Reel. Assumes the caller has already validated the video and
 * checked the duplicate index — this function owns the browser work only.
 */
export async function publishReel({ page, job, videoPath, caption, probeSummary, probe = null }) {
  const dryRun = CONFIG.dryRun;

  // ── baseline, so the publish can be verified afterwards ──
  let baseline = { ids: new Set(), surface: null };
  if (CONFIG.pageUrl && !dryRun) {
    baseline = await snapshotRecent(page, "reel").catch((err) => {
      warn(TAG, `Could not snapshot existing reels: ${err.message}`);
      return { ids: new Set(), surface: null };
    });
  }

  // ── reach a composer ──
  const composer = await withRetry(
    () => gotoFirst(page, reelComposerCandidates(), {
      detect: detectReelComposer,
      label: "Reel composer",
      tag: TAG,
    }),
    { attempts: 2, baseMs: CONFIG.retryBaseMs, label: "opening the Reel composer", tag: TAG }
  );

  // ── identity check: the one hard gate ──
  const voice = await verifyPageVoice(page);
  // voiceConfirmedVia is only ever set by the home-feed check, which now reads
  // the composer placeholder rather than page-level text.
  if (!voice.ok && !voiceConfirmedVia) {
    await shot(page, `${job.JOB_ID}-reel-voice-check`);
    throw new Error(
      `Refusing to publish — ${voice.why}. ` +
      "Set FB_PAGE_NAME to the Page's exact display name (and FB_PAGE_ID if you have it) and re-run."
    );
  }
  ok(TAG, `Page voice confirmed — ${voice.ok ? voice.why : voiceConfirmedVia}.`);

  // ── attach the video ──
  setState(job, REEL_STATE.REEL_UPLOAD_STARTED, { detail: `via ${composer.url}` });
  log(TAG, `Reel upload started — ${videoPath} (${probeSummary}).`);

  const attachMode = await withRetry(
    () => attachFile(page, videoPath, {
      kind: "video",
      triggerLabels: ["Add video", "Upload video", "Select video", "Add Reel", "Photo/video", "Choose file"],
      tag: TAG,
    }),
    { attempts: 2, baseMs: CONFIG.retryBaseMs, label: "attaching the video", tag: TAG }
  );
  log(TAG, `Video attached (${attachMode}).`);

  const upload = await waitForUploadReady(page, {
    kind: "video",
    tag: TAG,
    // Evidence the composer accepted THIS file, not just any media.
    fileName: basename(videoPath),
    dimensions: probe ? `${probe.width}\\s*[x\u00d7]\\s*${probe.height}` : null,
  });
  if (!upload.sawPreview) {
    await shot(page, `${job.JOB_ID}-reel-no-preview`);
    throw new Error("The composer never showed a video preview — the upload did not take");
  }
  setState(job, REEL_STATE.REEL_UPLOAD_COMPLETED, {
    detail: upload.ready ? "upload complete" : "upload indicators never cleared",
  });
  ok(TAG, "Reel uploaded.");

  // ── caption ──
  // The home-feed reel composer does not show a description field on the
  // upload screen — it appears a step later. So rather than demanding one
  // immediately, advance through the wizard until a caption box exists.
  let textbox = await findComposerTextbox(page);

  for (let attempt = 1; !textbox && attempt <= 3; attempt++) {
    const next = await findPublishControl(page, { labels: NEXT_LABELS, excludeLabels: FORBIDDEN });

    if (next && !next.disabled) {
      log(TAG, `No caption box yet — advancing with "${next.label}" (${attempt}/3) …`);
      await next.control.click({ timeout: 15_000 }).catch(() => {});
      await sleep(6_000);
    } else {
      log(TAG, `Waiting for the composer to reveal its caption box (${attempt}/3) …`);
      await sleep(6_000);
    }

    textbox = await findComposerTextbox(page);
  }

  if (!textbox) {
    await shot(page, `${job.JOB_ID}-reel-no-caption-box`);
    const controls = await dumpControls(page, 24);
    throw new Error(`No caption box found in the Reel composer. Controls: ${JSON.stringify(controls)}`);
  }

  await typeCaption(page, textbox, caption, { tag: TAG });

  await shot(page, `${job.JOB_ID}-reel-ready`);

  // ── dry run stops here ──
  if (dryRun) {
    log(TAG, "DRY RUN — everything is staged; not publishing.");
    if (CONFIG.dryRunOpenComposer) {
      await advanceToPublish(page, { jobId: job.JOB_ID, dryRun: true }).catch((err) =>
        warn(TAG, `Wizard walk stopped: ${err.message}`)
      );
    }
    return { published: false, dryRun: true, reelId: null, reelUrl: null, composerUrl: composer.url };
  }

  // ── publish ──
  const { publish, visited } = await advanceToPublish(page, { jobId: job.JOB_ID, dryRun: false });
  if (!publish) throw new Error("No publish control was reached");

  log(TAG, `Clicking "${publish.label}" (path: ${visited.join(" → ") || "direct"}) …`);
  // Everything before this point is repeatable. This click is not: it is
  // attempted exactly once, and whatever happens next is reported as it is.
  await clickControl(publish.control, { tag: TAG, label: publish.label });
  await sleep(8_000);
  await shot(page, `${job.JOB_ID}-reel-after-publish`);

  // Facebook throws an "Are there more posts you want to publish?" upsell over
  // the page right after publishing. It is modal, so it blocks the verification
  // scan behind it — and it is the reason a successful publish could read as
  // unconfirmed. Only the dismiss button is ever clicked, never "Schedule".
  await dismissOverlays(page);
  await sleep(2_000);

  const feedback = await readPublishFeedback(page);
  if (feedback.error) {
    throw new Error(`Facebook rejected the Reel: "${feedback.error}"`);
  }

  // ── verify ──
  if (!CONFIG.pageUrl) {
    warn(TAG, "FB_PAGE_URL is not set, so the publish cannot be verified against the Page.");
    return {
      published: true, confirmed: false, reelId: null, reelUrl: null,
      why: "no FB_PAGE_URL to verify against", composerUrl: composer.url,
    };
  }

  log(TAG, "Verifying the Reel appeared on the Page …");
  const found = await waitForNewItem(page, "reel", baseline, { timeoutMs: CONFIG.publishTimeoutMs });

  if (found.found) {
    // An id on screen is a candidate, not a receipt — confirm the Page wrote it.
    const authored = await confirmAuthorship(page, found.url, {
      pageName: CONFIG.pageName,
      pageId: CONFIG.pageId,
    });

    if (authored.confirmed) {
      ok(TAG, `Authorship confirmed — ${authored.why}.`);
      return {
        published: true, confirmed: true,
        reelId: found.id, reelUrl: found.url, composerUrl: composer.url,
      };
    }

    warn(TAG, `Found reel ${found.id} but could not confirm the Page authored it: ${authored.why}`);
    return {
      published: true, confirmed: false,
      reelId: null, reelUrl: null,
      why: `a reel id was seen but authorship could not be confirmed (${authored.why})`,
      composerUrl: composer.url,
    };
  }

  // Clicked, no error shown, but nothing visible yet. Reels transcode before
  // they appear, so this is genuinely ambiguous — say so rather than guess.
  return {
    published: true, confirmed: false,
    reelId: null, reelUrl: null,
    why: found.why + (feedback.success ? ` (composer said: "${feedback.success}")` : ""),
    composerUrl: composer.url,
  };
}

/** DRY_RUN preview block for Workflow A. */
export function previewReel({ videoPath, caption, probeSummary }) {
  block([
    "",
    "──────────────────────────────────────────────",
    " DRY RUN — Facebook Reel that WOULD be published",
    "──────────────────────────────────────────────",
    `VIDEO   : ${videoPath}`,
    `MEDIA   : ${probeSummary}`,
    `PAGE    : ${CONFIG.pageUrl || "(not set)"}${CONFIG.pageName ? ` (${CONFIG.pageName})` : ""}`,
    "CAPTION :",
    ...caption.split("\n").map((l) => `  ${l}`),
    "──────────────────────────────────────────────",
    "",
  ]);
}
