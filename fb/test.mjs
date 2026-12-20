/**
 * fb/test.mjs — `npm run facebook:test`
 * ─────────────────────────────────────────────────────────────
 * Read-only connection test. Verifies that the pieces needed to publish are
 * actually in place, and PUBLISHES NOTHING.
 *
 * With browser automation the checklist is different from the API version:
 * there is no token to introspect and no permission scopes to enumerate.
 * What matters instead is whether this browser profile has a live Facebook
 * session, whether the Page is reachable, whether Page voice can be confirmed,
 * and whether a composer with a real file input can be opened.
 * ─────────────────────────────────────────────────────────────
 */

import { existsSync } from "fs";
import { CONFIG, describeConfig, envFileLoaded } from "./config.mjs";
import { log, warn, ok, fail, block, sleep } from "./log.mjs";
import { dismissOverlays, verifyPageVoice, firstVisible, shot, dumpControls, waitForSecurityCheck } from "./browser.mjs";
import { validateForReel, describeProbe } from "./video.mjs";
import { dailyLimitReached, countPublishedToday } from "./jobs.mjs";
import { pickTip } from "./tips.mjs";
import { readVideoMeta, buildReelCaption } from "./caption.mjs";

const TAG = "TEST";
const results = [];

function record(name, state, detail = "") {
  results.push({ name, state, detail });
  const mark = state === "pass" ? "✔" : state === "warn" ? "⚠" : "✖";
  log(TAG, `${mark} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function main() {
  block([
    "══════════════════════════════════════════════",
    " Facebook connection test (nothing is posted) ",
    "══════════════════════════════════════════════",
  ]);
  log(TAG, `Config: ${describeConfig()}`);

  // ── 1. configuration ──
  record(".env loaded", envFileLoaded ? "pass" : "warn",
    envFileLoaded ? ".env found" : "no .env — using shell environment only");

  if (CONFIG.pageUrl) record("FB_PAGE_URL", "pass", CONFIG.pageUrl);
  else record("FB_PAGE_URL", "fail", "not set — publishing cannot be verified and the Page cannot be found");

  if (CONFIG.pageName) record("Page name for voice check", "pass", CONFIG.pageName);
  else record("Page name for voice check", "fail", "set FB_PAGE_NAME — publishing hard-fails without it");

  record("FB_PAGE_ID", CONFIG.pageId ? "pass" : "warn",
    CONFIG.pageId || "not set (optional; it makes Business Suite URLs exact)");

  record("DRY_RUN", CONFIG.dryRun ? "warn" : "pass",
    CONFIG.dryRun ? "true — the pipeline will NOT publish" : "false — the pipeline WILL publish for real");

  const limit = dailyLimitReached();
  record("Daily publish budget", limit.reached ? "warn" : "pass",
    `${countPublishedToday()}/${limit.limit} used today`);

  // ── 2. local inputs ──
  if (existsSync(CONFIG.finalVideo)) {
    const v = validateForReel(CONFIG.finalVideo);
    record("final.mp4 Reels validation", v.ok ? "pass" : "fail",
      v.ok ? describeProbe(v.probe) : v.errors.join("; "));
    for (const w of v.warnings) log(TAG, `  note: ${w}`);
  } else {
    record("final.mp4", "warn", `${CONFIG.finalVideo} not present yet (run the video pipeline first)`);
  }

  const meta = readVideoMeta(CONFIG.metaFile);
  if (meta.ok) {
    const cap = buildReelCaption({ meta, topic: null });
    record("Reel caption", "pass", `${cap.caption.length} chars from ${cap.source}`);
  } else {
    record("Reel caption", "warn", `${CONFIG.metaFile} not readable — caption would be synthesised`);
  }

  try {
    const { tip, reason } = pickTip({});
    record("Tip generation", "pass", `${tip.id} (${reason})`);
  } catch (err) {
    record("Tip generation", "fail", err.message);
  }

  // ── 3. the browser session ──
  const pipeline = await import("../flow-pipeline.mjs");
  let handle = null;

  try {
    handle = await pipeline.acquireBrowser();
    const page = await handle.context.newPage();

    try {
      log(TAG, "Checking the Facebook session …");
      await page.goto("https://www.facebook.com/", { waitUntil: "domcontentloaded", timeout: CONFIG.navTimeoutMs });
      await sleep(4_000);
      await waitForSecurityCheck(page, { tag: TAG });
      await dismissOverlays(page);

      const session = await page.evaluate(() => {
        const text = (document.body.innerText || "").slice(0, 3_000);
        return {
          url: location.href,
          loginForm: document.querySelector('input[name="pass"], #pass') !== null,
          loggedInHints: /(create post|what's on your mind|home|marketplace|notifications)/i.test(text),
        };
      });

      if (session.loginForm || /\/login/.test(session.url)) {
        record("Facebook session", "fail",
          "this browser profile is NOT logged in to Facebook — log in in this window, then re-run");
      } else if (session.loggedInHints) {
        record("Facebook session", "pass", "logged in");
      } else {
        record("Facebook session", "warn", `could not tell (at ${session.url})`);
      }

      // ── 4. the Page itself ──
      if (CONFIG.pageUrl) {
        log(TAG, `Opening ${CONFIG.pageUrl} …`);
        await page.goto(CONFIG.pageUrl, { waitUntil: "domcontentloaded", timeout: CONFIG.navTimeoutMs });
        await sleep(4_000);
        await waitForSecurityCheck(page, { tag: TAG });
        await dismissOverlays(page);

        const pageInfo = await page.evaluate(() => ({
          title: document.title,
          url: location.href,
          notFound: /(page isn't available|content isn't available|page not found)/i.test(
            (document.body.innerText || "").slice(0, 2_000)
          ),
          // "Manage"/"Edit"/"Professional dashboard" only render for someone
          // who actually has a role on the Page.
          manageHints: /(professional dashboard|manage|edit page|switch now|insights)/i.test(
            (document.body.innerText || "").slice(0, 5_000)
          ),
        }));

        if (pageInfo.notFound) {
          record("Page reachable", "fail", "Facebook says this Page is not available");
        } else {
          record("Page reachable", "pass", pageInfo.title.slice(0, 70));
          record("Page role signals", pageInfo.manageHints ? "pass" : "warn",
            pageInfo.manageHints
              ? "management controls visible — this account has a role on the Page"
              : "no management controls seen; you may only have viewer access");
        }

        const voice = await verifyPageVoice(page);
        record("Page voice check", voice.ok ? "pass" : "warn", voice.why);
      }

      // ── 5. composers, opened but never used ──
      for (const [label, url] of [
        ["Reel composer", `https://business.facebook.com/latest/reels_composer${CONFIG.pageId ? `?asset_id=${CONFIG.pageId}` : ""}`],
        ["Post composer", `https://business.facebook.com/latest/composer${CONFIG.pageId ? `?asset_id=${CONFIG.pageId}` : ""}`],
      ]) {
        try {
          log(TAG, `Probing the ${label} …`);
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: CONFIG.navTimeoutMs });
          await sleep(4_000);
          await waitForSecurityCheck(page, { tag: TAG });
          await dismissOverlays(page);

          const surface = await page.evaluate(() => {
            const inputs = [...document.querySelectorAll('input[type="file"]')].map(
              (i) => i.getAttribute("accept") || "(any)"
            );
            return {
              url: location.href,
              inputs,
              textbox: document.querySelector('div[role="textbox"][contenteditable="true"]') !== null,
            };
          });

          const usable = surface.inputs.length > 0 || surface.textbox;
          record(label, usable ? "pass" : "warn",
            usable
              ? `file inputs: ${JSON.stringify(surface.inputs.slice(0, 3))}, caption box: ${surface.textbox}`
              : `no file input or caption box found at ${surface.url}`);

          if (!usable) {
            const controls = await dumpControls(page, 16);
            log(TAG, `  visible controls: ${JSON.stringify(controls)}`);
            await shot(page, `test-${label.replace(/\s+/g, "-").toLowerCase()}`);
          }
        } catch (err) {
          record(label, "warn", err.message.split("\n")[0]);
        }
      }
    } finally {
      await page.close().catch(() => {});
    }
  } catch (err) {
    record("Browser", "fail", err.message.split("\n")[0]);
  } finally {
    if (handle && handle.mode !== "cdp" && handle.context) {
      await handle.context.close().catch(() => {});
    }
  }

  // ── verdict ──
  const failed = results.filter((r) => r.state === "fail");
  const warned = results.filter((r) => r.state === "warn");

  block([
    "",
    "══════════════════════════════════════════════",
    `  ${results.length - failed.length - warned.length} passed · ${warned.length} warnings · ${failed.length} failed`,
    "══════════════════════════════════════════════",
    ...failed.map((r) => `  ✖ ${r.name}: ${r.detail}`),
    ...warned.map((r) => `  ⚠ ${r.name}: ${r.detail}`),
    "",
    failed.length === 0
      ? "  Ready. Next: DRY_RUN=true npm run facebook:publish"
      : "  Fix the ✖ items above before publishing.",
    "  NOTE: nothing was published by this test.",
    "",
  ]);

  process.exitCode = failed.length === 0 ? 0 : 1;
}

main();
