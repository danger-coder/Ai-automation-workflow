/**
 * fb/image.mjs
 * ─────────────────────────────────────────────────────────────
 * Produces the visual for the frontend-tip post.
 *
 * PRIMARY PATH — Google Flow, reusing the composer the video stage already
 * drives: same project URL, same contenteditable, same settings popover, with
 * the mode switched to image and the aspect to 1:1.
 *
 * FALLBACK PATH — a locally rendered code card, screenshotted with Playwright
 * at 1080×1080. Flow is a browser UI behind a login and a credit balance; it
 * will occasionally be unavailable, mid-redesign, or out of quota, and a tip
 * post with no image is a worse outcome than a tip post with a clean card. The
 * fallback also renders the code *perfectly*, which no image model can promise.
 *
 * FB_TIP_IMAGE_SOURCE=auto|flow|card selects the policy.
 * ─────────────────────────────────────────────────────────────
 */

import { writeFileSync } from "fs";
import { join } from "path";
import { CONFIG, PATHS, ensureDirs } from "./config.mjs";
import { log, warn, ok, sleep, pace } from "./log.mjs";
import { imageExtensionFor, validateImage } from "./video.mjs";
import { firstVisible, dumpControls, shot } from "./browser.mjs";

const TAG_FLOW = "FLOW";

// ─── GOOGLE FLOW ─────────────────────────────────────────────────────────────

/** Collects every image-ish URL currently on the page, for before/after diffing. */
function scanImageUrls(page) {
  return page.evaluate(() => {
    const urls = new Set();

    for (const img of document.querySelectorAll("img")) {
      if (img.src && !img.src.startsWith("data:")) {
        urls.add(JSON.stringify({ url: img.src, w: img.naturalWidth, h: img.naturalHeight }));
      }
    }
    // Flow sometimes paints results as CSS backgrounds rather than <img>.
    for (const el of document.querySelectorAll('[style*="background-image"]')) {
      const m = /url\(["']?([^"')]+)["']?\)/.exec(el.getAttribute("style") || "");
      if (m && !m[1].startsWith("data:")) urls.add(JSON.stringify({ url: m[1], w: 0, h: 0 }));
    }

    return [...urls].map((s) => JSON.parse(s));
  }).catch(() => []);
}

/**
 * Switches Flow's generation settings into image mode at the requested aspect.
 *
 * Mirrors configureFlowSettings() in the parent pipeline: the settings chip is
 * matched by its crop_* icon ligature, tabs are role="tab" with aria-selected.
 * Returns false when this account's Flow has no image mode, which is a normal
 * outcome, not an error — the caller falls back to the local card.
 */
async function switchFlowToImageMode(page, aspect) {
  const chip = await firstVisible(
    page.locator("button").filter({ hasText: /crop_(16_9|9_16|square|portrait|landscape)/ })
  );

  if (!chip) {
    warn(TAG_FLOW, "Settings chip not found — cannot confirm image mode.");
    return false;
  }

  log(TAG_FLOW, `Current settings: ${((await chip.innerText().catch(() => "")) || "").replace(/\n/g, " · ")}`);
  await chip.click();
  await sleep(2_500);

  // Find an image-mode tab. Label wording has varied across Flow releases.
  let imageTab = null;
  for (const label of ["Image", "Images", "Photo", "Picture"]) {
    const tab = await firstVisible(page.locator(`[role="tab"]:has-text("${label}")`));
    if (tab) {
      imageTab = { tab, label };
      break;
    }
  }

  if (!imageTab) {
    const tabs = await page.locator('[role="tab"]').allInnerTexts().catch(() => []);
    warn(TAG_FLOW, `No image-mode tab in this Flow build. Tabs present: ${JSON.stringify(tabs.slice(0, 10))}`);
    await page.keyboard.press("Escape").catch(() => {});
    return false;
  }

  if ((await imageTab.tab.getAttribute("aria-selected").catch(() => null)) !== "true") {
    await imageTab.tab.click();
    await sleep(1_800);
  }
  log(TAG_FLOW, `Image mode selected ("${imageTab.label}").`);

  // Aspect: 1:1 for a Facebook feed image.
  const aspectTab = await firstVisible(page.getByRole("tab", { name: aspect, exact: true }));
  if (aspectTab) {
    if ((await aspectTab.getAttribute("aria-selected").catch(() => null)) !== "true") {
      await aspectTab.click();
      await sleep(1_400);
    }
    log(TAG_FLOW, `Aspect set to ${aspect}.`);
  } else {
    warn(TAG_FLOW, `Aspect tab "${aspect}" not found — keeping whatever is selected.`);
  }

  await page.keyboard.press("Escape").catch(() => {});
  await sleep(1_200);
  return true;
}

/** Fetches a media URL through the page's session and validates the bytes. */
async function downloadImage(page, url, destBase) {
  const res = await page.request.get(url, { timeout: 120_000 });
  if (!res.ok()) throw new Error(`HTTP ${res.status()} fetching the generated image`);

  const buf = await res.body();
  const ext = imageExtensionFor(buf);
  if (!ext) {
    throw new Error(`downloaded ${buf.length} bytes but they are not PNG/JPEG/WebP`);
  }

  const dest = `${destBase}.${ext}`;
  writeFileSync(dest, buf);
  return { dest, bytes: buf.length, ext };
}

/**
 * Generates the tip image in Google Flow.
 * Resolves { ok: false, reason } for the "Flow cannot do this" cases so the
 * caller can fall back, and throws only on genuinely unexpected failures.
 */
export async function generateImageWithFlow(page, { prompt, jobId, tipId, projectUrl = null }) {
  projectUrl = projectUrl || CONFIG.flowProjectUrl;
  if (!projectUrl) {
    return { ok: false, reason: "no Flow project URL configured (FLOW_PROJECT_URL / FB_FLOW_PROJECT_URL)" };
  }

  ensureDirs();
  log(TAG_FLOW, "Opening Flow project for the tip image …");
  await page.goto(projectUrl, { waitUntil: "domcontentloaded", timeout: CONFIG.navTimeoutMs });
  await sleep(9_000);

  if (!page.url().includes("/project/")) {
    return { ok: false, reason: `did not land on a Flow project page (now at ${page.url()})` };
  }

  // Same onboarding overlay the video stage dismisses.
  for (const label of ["Got it", "Close", "Dismiss"]) {
    const b = await firstVisible(page.locator(`button:has-text("${label}")`));
    if (b) {
      await b.click().catch(() => {});
      await sleep(1_500);
      break;
    }
  }

  const composer = await firstVisible(page.locator('div[role="textbox"]'));
  if (!composer) return { ok: false, reason: "Flow composer (div[role=textbox]) not found" };

  const imageMode = await switchFlowToImageMode(page, CONFIG.flowImageAspect);
  if (!imageMode) {
    return { ok: false, reason: "this Flow build has no image mode — a video model cannot produce a still" };
  }

  const before = await scanImageUrls(page);
  const beforeUrls = new Set(before.map((i) => i.url));
  log(TAG_FLOW, `Baseline: ${beforeUrls.size} image URL(s) on the page.`);

  log(TAG_FLOW, `Prompt (${prompt.length} chars): "${prompt.slice(0, 110)}…"`);
  await composer.click();
  await composer.fill("").catch(() => {});
  await page.keyboard.insertText(prompt);
  await sleep(1_200);

  if (CONFIG.dryRun) {
    log(TAG_FLOW, "DRY RUN — prompt entered but not submitted, no Flow credits spent.");
    await composer.fill("").catch(() => {});
    return { ok: false, reason: "dry run — Flow generation skipped", dryRun: true };
  }

  const submit = await firstVisible(page.locator('button:has-text("arrow_forward")'));
  if (!submit) {
    const controls = await dumpControls(page, 20);
    return { ok: false, reason: `Flow submit button not found. Controls: ${JSON.stringify(controls.slice(0, 10))}` };
  }

  await submit.click();
  log(TAG_FLOW, "Submitted. Generating image …");

  // Poll for a genuinely new, big enough image.
  const deadline = Date.now() + CONFIG.flowImageTimeoutMs;
  let attempt = 0;

  while (Date.now() < deadline) {
    await sleep(8_000);
    attempt++;

    const now = await scanImageUrls(page);
    const fresh = now.filter(
      (i) => !beforeUrls.has(i.url) && !/\.svg($|\?)/i.test(i.url) && (i.w === 0 || i.w >= 400)
    );

    if (fresh.length > 0) {
      // Biggest new image is the generation; avatars and icons are small.
      fresh.sort((a, b) => b.w * b.h - a.w * a.h);
      log(TAG_FLOW, `New image detected (${fresh[0].w}×${fresh[0].h}).`);

      try {
        const destBase = join(PATHS.tips, `${jobId}-${tipId}`);
        const saved = await downloadImage(page, fresh[0].url, destBase);
        ok(TAG_FLOW, `Image saved to ${saved.dest} (${(saved.bytes / 1024).toFixed(0)} KB).`);
        return { ok: true, path: saved.dest, source: "google-flow", bytes: saved.bytes };
      } catch (err) {
        warn(TAG_FLOW, `Could not download the new image: ${err.message}`);
      }
    }

    if (attempt % 4 === 0) {
      const left = Math.round((deadline - Date.now()) / 1000);
      log(TAG_FLOW, `Still generating … ${left}s left`);
      await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
      await sleep(6_000);
    }
  }

  await shot(page, `${jobId}-flow-image-timeout`);
  return { ok: false, reason: `Flow produced no new image within ${Math.round(CONFIG.flowImageTimeoutMs / 1000)}s` };
}

// ─── LOCAL CARD FALLBACK ─────────────────────────────────────────────────────

const escapeHtml = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/**
 * Very light code colouring. Not a syntax highlighter — just enough contrast
 * that the snippet reads as code rather than as prose.
 */
function colourCode(code) {
  return escapeHtml(code)
    .replace(/(\/\/[^\n]*|\/\*[\s\S]*?\*\/)/g, '<span class="c">$1</span>')
    .replace(/(&#39;|&quot;)(.*?)\1/g, '<span class="s">$1$2$1</span>')
    .replace(
      /\b(const|let|var|function|return|await|new|if|else|try|catch|=&gt;)\b/g,
      '<span class="k">$1</span>'
    );
}

function cardHtml(tip) {
  const codeLines = [tip.bad, tip.good].filter(Boolean).join("\n").split("\n");
  const longest = Math.max(...codeLines.map((l) => l.length), 1);
  // Shrink to fit rather than overflow — a clipped snippet is useless.
  const codeSize = longest > 52 ? 24 : longest > 42 ? 28 : longest > 32 ? 32 : 36;
  const titleSize = tip.title.length > 34 ? 46 : 54;

  const block = (label, code, cls) => `
      <div class="block ${cls}">
        <div class="blabel">${escapeHtml(label)}</div>
        <pre>${colourCode(code)}</pre>
      </div>`;

  return `<!doctype html><html><head><meta charset="utf-8"><style>
  :root {
    --bg:#0a0d12; --card:#111721; --line:#1e2836;
    --fg:#e8eef7; --dim:#8b9bb0; --green:#4ade80; --cyan:#38bdf8; --red:#fb7185;
  }
  * { box-sizing:border-box; margin:0; padding:0; }
  body {
    width:1080px; height:1080px; background:var(--bg); color:var(--fg);
    font-family:"DejaVu Sans","Liberation Sans",system-ui,sans-serif;
    padding:76px 72px; display:flex; flex-direction:column;
    position:relative; overflow:hidden;
  }
  /* Two soft glows keep a flat dark square from reading as a screenshot. */
  body::before, body::after {
    content:""; position:absolute; border-radius:50%; filter:blur(90px);
  }
  body::before { width:620px; height:620px; top:-240px; right:-200px;
    background:radial-gradient(circle,rgba(56,189,248,.30),transparent 70%); }
  body::after  { width:540px; height:540px; bottom:-220px; left:-180px;
    background:radial-gradient(circle,rgba(74,222,128,.22),transparent 70%); }
  .top { display:flex; align-items:center; justify-content:space-between;
    position:relative; z-index:1; }
  .area { font-family:"DejaVu Sans Mono","Liberation Mono",monospace;
    font-size:24px; font-weight:700; letter-spacing:.22em; text-transform:uppercase;
    color:var(--green); }
  .label { font-family:"DejaVu Sans Mono","Liberation Mono",monospace;
    font-size:30px; font-weight:700; color:var(--cyan);
    background:rgba(56,189,248,.10); border:1px solid rgba(56,189,248,.32);
    padding:10px 22px; border-radius:14px; }
  h1 { font-size:${titleSize}px; line-height:1.18; font-weight:800;
    margin:38px 0 auto; letter-spacing:-.015em; position:relative; z-index:1;
    max-width:900px; }
  .code { display:flex; flex-direction:column; gap:22px;
    margin:auto 0; position:relative; z-index:1; }
  .block { background:var(--card); border:1px solid var(--line);
    border-radius:20px; padding:26px 30px; }
  .block.bad { border-left:5px solid var(--red); }
  .block.good { border-left:5px solid var(--green); }
  .blabel { font-family:"DejaVu Sans Mono","Liberation Mono",monospace;
    font-size:19px; letter-spacing:.16em; text-transform:uppercase;
    color:var(--dim); margin-bottom:14px; }
  pre { font-family:"DejaVu Sans Mono","Liberation Mono",monospace;
    font-size:${codeSize}px; line-height:1.5; white-space:pre-wrap;
    word-break:break-word; color:var(--fg); }
  .k { color:var(--cyan); } .s { color:var(--green); } .c { color:var(--dim); font-style:italic; }
  .foot { display:flex; align-items:center; gap:14px; margin-top:auto;
    padding-top:34px; font-size:26px; color:var(--dim); position:relative; z-index:1; }
  .dot { width:12px; height:12px; border-radius:50%; background:var(--green);
    box-shadow:0 0 18px var(--green); }
  </style></head><body>
    <div class="top">
      <div class="area">${escapeHtml(tip.area)}</div>
      <div class="label">${escapeHtml(tip.label)}</div>
    </div>
    <h1>${escapeHtml(tip.title.replace(/^[^:]*Tip:\s*/, ""))}</h1>
    <div class="code">
      ${tip.bad ? block("before", tip.bad, "bad") : ""}
      ${block(tip.bad ? "after" : "use this", tip.good, "good")}
    </div>
    <div class="foot"><span class="dot"></span> Follow for more frontend tips</div>
  </body></html>`;
}

/**
 * Renders the card and screenshots it at 1080×1080.
 *
 * Prefers a tab in the existing context (keeps everything in one browser); if
 * none is available — a standalone dry run, for instance — it launches its own
 * headless Chromium, which needs no login because nothing is fetched.
 */
export async function renderTipCard({ tip, jobId, context = null }) {
  ensureDirs();
  const dest = join(PATHS.tips, `${jobId}-${tip.id}-card.png`);
  const html = cardHtml(tip);

  let page = null;
  let ownBrowser = null;

  try {
    if (context) {
      page = await context.newPage();
    } else {
      const { chromium } = await import("playwright");
      ownBrowser = await chromium.launch({ headless: true });
      page = await ownBrowser.newPage();
    }

    await page.setViewportSize({ width: 1080, height: 1080 });
    await page.setContent(html, { waitUntil: "load" });
    // Let webfont-less layout and the blur filters settle before capture.
    await sleep(700);
    await page.screenshot({ path: dest, clip: { x: 0, y: 0, width: 1080, height: 1080 } });

    ok("TIP", `Rendered local tip card → ${dest}`);
    return { ok: true, path: dest, source: "local-card" };
  } finally {
    if (page) await page.close().catch(() => {});
    if (ownBrowser) await ownBrowser.close().catch(() => {});
  }
}

// ─── POLICY ──────────────────────────────────────────────────────────────────

/**
 * Produces an image for the tip according to FB_TIP_IMAGE_SOURCE, validating
 * whatever comes back before handing it on.
 */
export async function generateTipImage({ tip, payload, jobId, page = null, context = null, flowProjectUrl = null }) {
  const mode = CONFIG.tipImageSource;
  const attempts = [];

  const wantFlow = mode === "flow" || mode === "auto";
  const wantCard = mode === "card" || mode === "auto";

  if (wantFlow && page) {
    try {
      const result = await generateImageWithFlow(page, {
        prompt: payload.imagePrompt,
        jobId,
        tipId: tip.id,
        projectUrl: flowProjectUrl,
      });
      if (result.ok) {
        const check = validateImage(result.path);
        if (check.ok) return { ...result, format: check.format, attempts };
        attempts.push(`flow produced an invalid image: ${check.error}`);
        warn(TAG_FLOW, `Generated image failed validation: ${check.error}`);
      } else {
        attempts.push(`flow: ${result.reason}`);
        warn(TAG_FLOW, `Flow could not produce the image: ${result.reason}`);
      }
    } catch (err) {
      attempts.push(`flow threw: ${err.message}`);
      warn(TAG_FLOW, `Flow image generation failed: ${err.message}`);
    }
  } else if (wantFlow && !page) {
    attempts.push("flow: no logged-in browser page available");
  }

  if (mode === "flow") {
    return { ok: false, reason: `FB_TIP_IMAGE_SOURCE=flow and Flow failed: ${attempts.join("; ")}`, attempts };
  }

  if (wantCard) {
    log("TIP", "Falling back to the locally rendered code card.");
    await pace(CONFIG.paceMs);
    const card = await renderTipCard({ tip, jobId, context: context || page?.context() || null });
    const check = validateImage(card.path);
    if (!check.ok) {
      return { ok: false, reason: `local card failed validation: ${check.error}`, attempts };
    }
    return { ...card, format: check.format, attempts };
  }

  return { ok: false, reason: `no image source available (mode=${mode})`, attempts };
}
