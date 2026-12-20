/**
 * fb/probe.mjs — `npm run facebook:probe`
 * ─────────────────────────────────────────────────────────────
 * Selector discovery. Opens each candidate Facebook surface in the logged-in
 * profile and records what is actually there: every visible control, every
 * file input, every contenteditable, plus a screenshot.
 *
 * This exists because Facebook's composer DOM is undocumented and varies by
 * account, locale and rollout — the drivers in reel.mjs / post.mjs are written
 * against layered fallbacks precisely because no single selector can be
 * trusted. When a publish stops working, run this first: the report says which
 * candidate still matches and what the buttons are called now.
 *
 * Publishes nothing. Attaches nothing. Clicks only known-safe dismiss buttons.
 * ─────────────────────────────────────────────────────────────
 */

import { writeFileSync } from "fs";
import { join } from "path";
import { CONFIG, PATHS, ensureDirs, redact, pageTab } from "./config.mjs";
import { log, warn, ok, block, sleep } from "./log.mjs";
import { dismissOverlays, dumpControls, shot, verifyPageVoice, waitForSecurityCheck } from "./browser.mjs";

const TAG = "PROBE";

function surfaces() {
  const asset = CONFIG.pageId ? `?asset_id=${encodeURIComponent(CONFIG.pageId)}` : "";
  return [
    ["business-reels-composer", `https://business.facebook.com/latest/reels_composer${asset}`],
    ["business-composer", `https://business.facebook.com/latest/composer${asset}`],
    ["business-published-posts", `https://business.facebook.com/latest/posts/published_posts${asset}`],
    ["facebook-reels-create", "https://www.facebook.com/reels/create"],
    ...(CONFIG.pageUrl ? [["page-timeline", CONFIG.pageUrl]] : []),
    ...(CONFIG.pageUrl ? [["page-reels-tab", pageTab(CONFIG.pageUrl, "reels", "reels_tab")]] : []),
  ];
}

async function inspect(page) {
  return page.evaluate(() => {
    const fileInputs = [...document.querySelectorAll('input[type="file"]')].map((i) => ({
      accept: i.getAttribute("accept") || "(none)",
      multiple: i.multiple,
      hidden: i.offsetParent === null,
    }));

    const editables = [...document.querySelectorAll('[contenteditable="true"]')].map((el) => {
      const r = el.getBoundingClientRect();
      return {
        role: el.getAttribute("role") || el.tagName.toLowerCase(),
        label: (el.getAttribute("aria-label") || el.getAttribute("data-placeholder") || "").slice(0, 50),
        visible: r.width > 0 && r.height > 0,
      };
    });

    const tabs = [...document.querySelectorAll('[role="tab"]')].map((t) =>
      (t.innerText || t.getAttribute("aria-label") || "").trim().slice(0, 30)
    );

    // Anchors that look like reel/post permalinks — this is what verify.mjs
    // scrapes, so the probe should show whether they are present.
    const permalinks = [...document.querySelectorAll("a[href]")]
      .map((a) => a.href)
      .filter((h) => /\/reel\/\d|\/posts\/|story_fbid=|fbid=/.test(h))
      .slice(0, 8)
      .map((h) => h.split("?")[0]);

    return {
      url: location.href,
      title: document.title,
      fileInputs,
      editables,
      tabs: tabs.slice(0, 14),
      permalinks,
      bodyTextHead: (document.body.innerText || "").replace(/\s+/g, " ").slice(0, 600),
    };
  }).catch((err) => ({ error: err.message }));
}

async function main() {
  ensureDirs();
  block([
    "══════════════════════════════════════════════",
    " Facebook selector probe (read-only)          ",
    "══════════════════════════════════════════════",
  ]);

  if (!CONFIG.pageUrl) warn(TAG, "FB_PAGE_URL is not set — Page surfaces will be skipped.");

  const pipeline = await import("../flow-pipeline.mjs");
  const handle = await pipeline.acquireBrowser();
  const page = await handle.context.newPage();
  const report = { at: new Date().toISOString(), config: { pageUrl: CONFIG.pageUrl, pageId: CONFIG.pageId }, surfaces: [] };

  try {
    for (const [name, url] of surfaces()) {
      log(TAG, `── ${name} ──`);
      log(TAG, url);

      const entry = { name, requested: url };
      try {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: CONFIG.navTimeoutMs });
        await sleep(4_000);

        const security = await waitForSecurityCheck(page, { tag: TAG });
        if (!security.cleared) warn(TAG, `security check: ${security.why}`);

        await dismissOverlays(page);
        await sleep(2_500);

        entry.details = await inspect(page);
        entry.controls = await dumpControls(page, 45);
        entry.voice = await verifyPageVoice(page).catch((e) => ({ ok: false, why: e.message }));
        entry.screenshot = await shot(page, `probe-${name}`);

        log(TAG, `landed on : ${entry.details.url}`);
        log(TAG, `file inputs: ${JSON.stringify(entry.details.fileInputs)}`);
        log(TAG, `editables  : ${JSON.stringify(entry.details.editables)}`);
        if (entry.details.tabs?.length) log(TAG, `tabs       : ${JSON.stringify(entry.details.tabs)}`);
        if (entry.details.permalinks?.length) log(TAG, `permalinks : ${entry.details.permalinks.length} found`);
        log(TAG, `voice      : ${entry.voice.ok ? "✔" : "✖"} ${entry.voice.why}`);
        log(TAG, `controls   : ${JSON.stringify(entry.controls.slice(0, 14))}`);
        log(TAG, `screenshot : ${entry.screenshot || "(failed)"}`);
      } catch (err) {
        entry.error = err.message.split("\n")[0];
        warn(TAG, `failed: ${entry.error}`);
      }

      report.surfaces.push(entry);
      log(TAG, "");
    }
  } finally {
    await page.close().catch(() => {});
    if (handle.mode !== "cdp" && handle.context) await handle.context.close().catch(() => {});
  }

  const file = join(PATHS.probe, `probe-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify(redact(report), null, 2) + "\n", "utf8");
  ok(TAG, `Report written to ${file}`);

  block([
    "",
    "Surfaces that look usable:",
    ...report.surfaces
      .filter((s) => s.details?.fileInputs?.length || s.details?.editables?.some((e) => e.visible))
      .map((s) => `  ✔ ${s.name} — ${s.details.fileInputs.length} file input(s), ${s.details.editables.length} editable(s)`),
    "",
    "Screenshots and the JSON report are in output/facebook/ — send those over if a selector needs fixing.",
    "",
  ]);
}

main().catch((err) => {
  console.error(`[PROBE] fatal: ${err.message}`);
  process.exitCode = 1;
});
