/**
 * fb/post.mjs
 * ─────────────────────────────────────────────────────────────
 * WORKFLOW B — publishes the frontend tip as a normal Facebook Page post:
 * one image plus the caption. Explicitly NOT a Reel, and not a link post.
 *
 * Same safety posture as reel.mjs: identity confirmed before anything is
 * attached, the publish click fired exactly once, ambiguity reported honestly.
 * ─────────────────────────────────────────────────────────────
 */

import { basename } from "path";
import { CONFIG } from "./config.mjs";
import { log, warn, ok, sleep, pace, withRetry, block } from "./log.mjs";
import {
  firstVisible, dumpControls, shot, gotoFirst, verifyPageVoice, switchToPageVoice, clickControl, dismissOverlays, captionState, composerCaptionBox,
  attachFile, findComposerTextbox, typeCaption, waitForUploadReady, findPublishControl,
} from "./browser.mjs";
import { snapshotRecent, waitForNewItem, readPublishFeedback } from "./verify.mjs";
import { POST_STATE, setState } from "./jobs.mjs";
import { pngDimensions } from "./video.mjs";

const TAG = "FACEBOOK";

function postComposerCandidates() {
  const asset = CONFIG.pageAssetId || CONFIG.pageId;
  const assetQ = asset ? `?asset_id=${encodeURIComponent(asset)}` : "";

  // HOME FEED FIRST, for the same reason the Reel route uses it: the
  // facebook.com composer is one screen and its Page voice is verifiable from
  // the placeholder. business.facebook.com/latest/composer hung for two
  // minutes and then killed the tab outright, which surfaced as the
  // misleading "no post composer found".
  return [
    "https://www.facebook.com/",
    `https://business.facebook.com/latest/composer${assetQ}`,
    CONFIG.pageUrl || null,
  ].filter(Boolean);
}

/** Is this a Page post composer we can attach an image to? */
async function detectPostComposer(page) {
  // The home feed shows a composer ROW; the real composer (and its file
  // input) only exists once it is opened.
  if (/facebook\.com\/?(\?.*)?$/.test(page.url())) {
    const voice = await verifyPageVoice(page);
    if (!voice.ok) {
      const switched = await switchToPageVoice(page, { tag: TAG });
      if (!switched.ok) return { ok: false, why: switched.why };
    }
    await openInlineComposer(page);
    await sleep(3_000);
  }

  const evidence = await page.evaluate(() => {
    const inputs = [...document.querySelectorAll('input[type="file"]')].map(
      (i) => i.getAttribute("accept") || ""
    );
    const text = (document.body.innerText || "").slice(0, 4_000);
    return {
      imageInput: inputs.some((a) => /image|png|jpe?g/i.test(a)),
      anyInput: inputs.length > 0,
      textbox: document.querySelector('div[role="textbox"][contenteditable="true"]') !== null,
      postWords: /(create post|photo\/video|add photo|what's on your mind|write something)/i.test(text),
    };
  }).catch(() => ({}));

  if (evidence.imageInput && (evidence.textbox || evidence.postWords)) {
    return { ok: true, why: "image input plus a post composer" };
  }
  if (evidence.textbox && evidence.postWords) return { ok: true, why: "post composer detected" };
  if (evidence.postWords) return { ok: true, why: "post composer affordance visible" };

  return {
    ok: false,
    why: `no post composer (imageInput=${evidence.imageInput}, textbox=${evidence.textbox}, words=${evidence.postWords})`,
  };
}

const FORBIDDEN = ["schedule", "draft", "later", "boost", "promote", "delete", "discard", "cancel", "back", "reel"];
const NEXT_LABELS = ["Next", "Continue"];
const PUBLISH_LABELS = ["Publish", "Post", "Share now", "Publish now", "Share"];

/**
 * The Page post composer sometimes needs its "Create post" / "Photo/video"
 * affordance clicked before the real composer (and its file input) exists.
 * Clicking these is safe — they only open UI.
 */
async function openInlineComposer(page) {
  // Exact-text matching does not work here: the composer box reads
  // "What's on your mind, Frontend Developers?" — the Page name is part of the
  // label — so a /^What's on your mind$/ matcher finds nothing and the dialog
  // never opens. Scope to the main column and match by substring/aria-label.
  const main = page.locator('div[role="main"]');

  const openers = [
    { label: "composer box", locator: main.locator('[role="button"], div[role="textbox"], span')
        .filter({ hasText: /what'?s on your mind/i }) },
    { label: "Create post", locator: main.locator('[role="button"], button')
        .filter({ hasText: /^\s*Create post\s*$/i }) },
    // LAST: on the home feed this button now opens the OS file picker directly
    // instead of the composer (the stage's filechooser guard swallows it).
    { label: "Photo/video button", locator: main.locator('[aria-label="Photo/video"], [aria-label="Photo/Video"]') },
  ];

  for (const { label, locator } of openers) {
    const el = await firstVisible(locator);
    if (!el) continue;

    log(TAG, `Opening the composer via the ${label} …`);
    await el.click({ timeout: 10_000 }).catch(() => {});

    // A VISIBLE dialog with a caption box is the proof it actually opened.
    // Checking only the first role="dialog" read a stale one left behind by
    // the Reel composer, so a composer that had opened was reported as not
    // opened and two more affordances (≈18 s) were tried for nothing.
    let opened = false;
    for (let waited = 0; waited < 6_000 && !opened; waited += 500) {
      await sleep(500);
      opened = await page.evaluate(() =>
        [...document.querySelectorAll('div[role="dialog"]')].some((d) => {
          const r = d.getBoundingClientRect();
          return r.width > 0 && r.height > 0 &&
            d.querySelector('div[role="textbox"][contenteditable="true"], [contenteditable="true"]') !== null;
        })
      ).catch(() => false);
    }

    if (opened) {
      ok(TAG, "Composer dialog open.");
      return true;
    }
    log(TAG, `The ${label} did not open a composer dialog — trying the next affordance.`);
  }

  return false;
}

// ─── WORKFLOW B ──────────────────────────────────────────────────────────────

export async function publishTipPost({ page, job, imagePath, caption }) {
  const dryRun = CONFIG.dryRun;

  let baseline = { ids: new Set(), surface: null };
  if (CONFIG.pageUrl && !dryRun) {
    baseline = await snapshotRecent(page, "post").catch((err) => {
      warn(TAG, `Could not snapshot existing posts: ${err.message}`);
      return { ids: new Set(), surface: null };
    });
  }

  const composer = await withRetry(
    () => gotoFirst(page, postComposerCandidates(), {
      detect: detectPostComposer,
      label: "Page post composer",
      tag: TAG,
    }),
    { attempts: 2, baseMs: CONFIG.retryBaseMs, label: "opening the post composer", tag: TAG }
  );

  const voice = await verifyPageVoice(page);
  if (!voice.ok) {
    await shot(page, `${job.JOB_ID}-post-voice-check`);
    throw new Error(
      `Refusing to publish — ${voice.why}. ` +
      "Set FB_PAGE_NAME to the Page's exact display name (and FB_PAGE_ID if you have it) and re-run."
    );
  }
  ok(TAG, `Page voice confirmed — ${voice.why}.`);

  // The caption goes in first: on the inline Page composer the textbox exists
  // before the image picker does, and typing after an upload sometimes lands
  // in the alt-text field instead.
  // ORDER MATTERS: attach the image FIRST, then type the caption.
  //
  // Typing first looked fine — typeCaption verified 372 chars — and then the
  // image attach re-rendered the dialog and wiped it, publishing a caption-less
  // post. The composer rebuilds its caption node when media lands, so the
  // caption has to go in afterwards, into the node that survives.
  // Always the LIVE dialog's box — a stale dialog with an identical caption
  // box survives in the DOM after media is attached.
  const dialogBox = async () => {
    const box = composerCaptionBox(page);
    if ((await box.count().catch(() => 0)) > 0) return box;
    return findComposerTextbox(page);
  };

  // Make sure the dialog is actually open before touching anything.
  let opened = await dialogBox();
  for (let attempt = 1; !opened && attempt <= 5; attempt++) {
    log(TAG, `Composer not ready — opening it (${attempt}/5) …`);
    await openInlineComposer(page);
    await sleep(3_000);
    opened = await dialogBox();
  }
  if (!opened) {
    await shot(page, `${job.JOB_ID}-post-no-textbox`);
    const controls = await dumpControls(page, 24);
    throw new Error(`No caption box in the post composer. Controls: ${JSON.stringify(controls)}`);
  }

  setState(job, POST_STATE.FACEBOOK_IMAGE_UPLOAD_STARTED, { detail: `via ${composer.url}` });
  log(TAG, `Image upload started — ${imagePath}`);

  const attachMode = await withRetry(
    () => attachFile(page, imagePath, {
      kind: "image",
      triggerLabels: ["Photo/video", "Add photo", "Add Photo", "Upload photo", "Add image", "Choose file"],
      tag: TAG,
    }),
    { attempts: 2, baseMs: CONFIG.retryBaseMs, label: "attaching the image", tag: TAG }
  );
  log(TAG, `Image attached (${attachMode}).`);

  const dims = pngDimensions(imagePath);
  const upload = await waitForUploadReady(page, {
    kind: "image",
    tag: TAG,
    timeoutMs: 120_000,
    fileName: basename(imagePath),
    dimensions: dims ? `${dims.width}\\s*[x\u00d7]\\s*${dims.height}` : null,
  });
  // No preview in the live dialog means the image never reached this
  // composer. Publishing anyway is exactly how a tip went out as text only.
  if (!upload.sawPreview) {
    await shot(page, `${job.JOB_ID}-post-image-missing`);
    throw new Error("The image never appeared in the post composer — refusing to publish a text-only tip");
  }
  setState(job, POST_STATE.FACEBOOK_IMAGE_UPLOAD_COMPLETED, { detail: "preview shown" });
  ok(TAG, "Image uploaded.");

  // Now the caption, into the post-upload DOM, and verified for real.
  await sleep(2_000);
  const textbox = await dialogBox();
  if (!textbox) {
    await shot(page, `${job.JOB_ID}-post-no-textbox-after-upload`);
    throw new Error("The caption box disappeared after the image upload");
  }

  await typeCaption(page, textbox, caption, { tag: TAG });

  const landed = ((await textbox.innerText().catch(() => "")) || "").trim();
  if (landed.length < caption.length * 0.5) {
    warn(TAG, `Caption only ${landed.length}/${caption.length} chars — retyping once more.`);
    const again = (await dialogBox()) || textbox;
    await typeCaption(page, again, caption, { tag: TAG });
  }

  await shot(page, `${job.JOB_ID}-post-ready`);

  if (dryRun) {
    log(TAG, "DRY RUN — image attached and caption typed; not publishing.");
    return { published: false, dryRun: true, postId: null, postUrl: null, composerUrl: composer.url };
  }

  await pace(CONFIG.paceMs);

  // LAST-MOMENT CAPTION CHECK.
  // The composer re-renders after media processing and quietly drops the
  // caption — a post went out with the image and no text while the log said
  // "Caption entered (353 chars)". innerText alone believed that; the
  // placeholder does not lie.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const state = await captionState(page);
    if (state.found && !state.empty) {
      log(TAG, `Caption verified in the composer (${state.chars} chars).`);
      break;
    }

    warn(TAG, `Caption is EMPTY just before publishing (attempt ${attempt}/3) — typing it again.`);
    const box = await dialogBox();
    if (!box) {
      await shot(page, `${job.JOB_ID}-post-caption-lost`);
      throw new Error("The caption box vanished before publishing — refusing to post a caption-less tip");
    }
    await typeCaption(page, box, caption, { tag: TAG });
    await sleep(2_000);

    if (attempt === 3) {
      const final = await captionState(page);
      if (final.empty) {
        await shot(page, `${job.JOB_ID}-post-caption-lost`);
        throw new Error("Could not get the caption to stick after 3 attempts — refusing to post without it");
      }
    }
  }

  // The home-feed post composer is a wizard: the first screen's primary button
  // is "Next", and only the last screen offers Post/Publish. Advance while a
  // Next exists, exactly as the Reel route does.
  let publish = null;

  for (let step = 1; step <= 4; step++) {
    const next = await findPublishControl(page, { labels: NEXT_LABELS, excludeLabels: FORBIDDEN });

    if (next && !next.disabled) {
      log(TAG, `Step ${step}: clicking "${next.label}" …`);
      await clickControl(next.control, { tag: TAG, label: next.label });
      await sleep(4_000);
      continue;
    }

    const candidate = await findPublishControl(page, { labels: PUBLISH_LABELS, excludeLabels: FORBIDDEN });
    if (candidate && !candidate.disabled) {
      log(TAG, `Step ${step}: publish control ready ("${candidate.label}").`);
      publish = candidate;
      break;
    }

    if (next?.disabled || candidate?.disabled) {
      log(TAG, `Step ${step}: control present but disabled — waiting …`);
      await sleep(6_000);
      continue;
    }

    break;
  }

  if (!publish) {
    const controls = await dumpControls(page, 26);
    await shot(page, `${job.JOB_ID}-post-no-publish`);
    throw new Error(`No publish control in the post composer. Controls: ${JSON.stringify(controls)}`);
  }

  log(TAG, `Clicking "${publish.label}" …`);
  await clickControl(publish.control, { tag: TAG, label: publish.label });
  await sleep(8_000);
  await shot(page, `${job.JOB_ID}-post-after-publish`);

  // Facebook throws an "Are there more posts you want to publish?" upsell over
  // the page right after publishing. It is modal, so it blocks the verification
  // scan behind it — and it is the reason a successful publish could read as
  // unconfirmed. Only the dismiss button is ever clicked, never "Schedule".
  await dismissOverlays(page);
  await sleep(2_000);

  const feedback = await readPublishFeedback(page);
  if (feedback.error) {
    throw new Error(`Facebook rejected the post: "${feedback.error}"`);
  }

  if (!CONFIG.pageUrl) {
    warn(TAG, "FB_PAGE_URL is not set, so the publish cannot be verified against the Page.");
    return {
      published: true, confirmed: false, postId: null, postUrl: null,
      why: "no FB_PAGE_URL to verify against", composerUrl: composer.url,
    };
  }

  log(TAG, "Verifying the post appeared on the Page …");
  const found = await waitForNewItem(page, "post", baseline, { timeoutMs: Math.min(CONFIG.publishTimeoutMs, 120_000) });

  if (found.found) {
    return { published: true, confirmed: true, postId: found.id, postUrl: found.url, composerUrl: composer.url };
  }

  return {
    published: true, confirmed: false, postId: null, postUrl: null,
    why: found.why + (feedback.success ? ` (composer said: "${feedback.success}")` : ""),
    composerUrl: composer.url,
  };
}

/** DRY_RUN preview block for Workflow B. */
export function previewTipPost({ tip, payload, imagePath, imageSource }) {
  block([
    "",
    "──────────────────────────────────────────────",
    " DRY RUN — Facebook tip post that WOULD be published",
    "──────────────────────────────────────────────",
    `TIP ID  : ${tip.id}`,
    `AREA    : ${tip.area}`,
    `TITLE   : ${tip.title}`,
    `IMAGE   : ${imagePath || "(none generated)"}${imageSource ? ` [${imageSource}]` : ""}`,
    `PAGE    : ${CONFIG.pageUrl || "(not set)"}${CONFIG.pageName ? ` (${CONFIG.pageName})` : ""}`,
    "IMAGE PROMPT :",
    ...wrap(payload.imagePrompt, 92).map((l) => `  ${l}`),
    "CAPTION :",
    ...payload.caption.split("\n").map((l) => `  ${l}`),
    "──────────────────────────────────────────────",
    "",
  ]);
}

function wrap(text, width) {
  const words = String(text).split(/\s+/);
  const lines = [];
  let line = "";
  for (const word of words) {
    if ((line + " " + word).trim().length > width) {
      lines.push(line.trim());
      line = word;
    } else {
      line += ` ${word}`;
    }
  }
  if (line.trim()) lines.push(line.trim());
  return lines;
}
