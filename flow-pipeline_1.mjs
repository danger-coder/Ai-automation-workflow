/**
 * flow-pipeline.mjs
 * ─────────────────────────────────────────────────────────────
 * Automated pipeline: ChatGPT prompt generation → Google Flow injection
 * Uses Microsoft Playwright with a COPIED Chrome profile so your
 * real Chrome can stay open and running without conflicts.
 * ─────────────────────────────────────────────────────────────
 */

import { chromium } from "playwright";
import { cpSync, rmSync, mkdirSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

// ─── CONFIG ──────────────────────────────────────────────────────────────────

const CHROME_USER_DATA_DIR = "/home/karan/.config/google-chrome";
const CHROME_PROFILE_NAME  = "Profile 4";

const DELIMITER = "|||";

const MASTER_PROMPT =
  `You are a professional text-to-video prompt engineer specialising in Google Flow (formerly Google VideoFX / Veo). ` +
  `Generate exactly 3 highly descriptive, cinematic text-to-video prompts suitable for Google Flow. ` +
  `Each prompt should be richly detailed (60-100 words), covering subject, action, camera movement, lighting, colour palette, and mood. ` +
  `Separate each prompt with the exact delimiter string: ${DELIMITER} ` +
  `Do NOT include any preamble, numbering, labels, explanations, or trailing text. ` +
  `Output ONLY the 3 prompts separated by ${DELIMITER} and nothing else.`;

const CHATGPT_GENERATION_TIMEOUT_MS = 60_000;
const FLOW_INTER_GENERATION_WAIT_MS = 45_000;
const FLOW_LOAD_TIMEOUT_MS          = 30_000;

// ─── HELPERS ─────────────────────────────────────────────────────────────────

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    "Service Worker", "CacheStorage",
  ]);

  cpSync(src, dest, {
    recursive: true,
    filter: (srcPath) => {
      const part = srcPath.replace(src, "").split("/")[1];
      return !skip.has(part);
    },
  });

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
  log("STEP 1 ▶ Navigating to ChatGPT …");
  await page.goto("https://chatgpt.com", { waitUntil: "domcontentloaded" });

  log("STEP 1 ▶ Waiting for ChatGPT compose area (#prompt-textarea) …");
  const textarea = page.locator("#prompt-textarea");
  await textarea.waitFor({ state: "visible", timeout: 30_000 });

  log("STEP 1 ▶ Filling master prompt …");
  await textarea.click();
  await textarea.fill(MASTER_PROMPT);
  await sleep(800);

  log("STEP 1 ▶ Submitting prompt …");
  const sendButton = page
    .locator('[data-testid="send-button"], button[aria-label*="Send"]')
    .first();
  await sendButton.waitFor({ state: "visible", timeout: 10_000 });
  await sendButton.click();

  log("STEP 1 ▶ Waiting for ChatGPT to start generating …");
  const stopButton = page.locator(
    '[data-testid="stop-button"], button[aria-label*="Stop"]'
  );

  try {
    await stopButton.waitFor({ state: "visible", timeout: CHATGPT_GENERATION_TIMEOUT_MS });
    log("STEP 1 ▶ Generation started. Waiting for it to finish …");
    await stopButton.waitFor({ state: "hidden", timeout: 120_000 });
  } catch {
    log("STEP 1 ▶ Stop-button state change not detected – waiting 20 s as fallback …");
    await sleep(20_000);
  }

  log("STEP 1 ▶ ChatGPT finished. Extracting response text …");

  let rawText = "";
  const assistantMsgLocator = page
    .locator('[data-message-author-role="assistant"]')
    .last();

  try {
    await assistantMsgLocator.waitFor({ state: "attached", timeout: 10_000 });
    rawText = await assistantMsgLocator.innerText();
  } catch {
    const markdownBlocks = page.locator(".markdown");
    const count = await markdownBlocks.count();
    if (count > 0) {
      rawText = await markdownBlocks.nth(count - 1).innerText();
    }
  }

  if (!rawText) {
    throw new Error("STEP 1 ✖ Could not extract any text from ChatGPT response.");
  }

  log(`STEP 1 ▶ Raw response received (${rawText.length} chars). Splitting …`);

  const prompts = rawText
    .split(DELIMITER)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  if (prompts.length < 3) {
    throw new Error(
      `STEP 1 ✖ Parsing yielded only ${prompts.length} prompt(s) (expected 3).\n` +
      `Raw text:\n${rawText}`
    );
  }

  const final = prompts.slice(0, 3);
  final.forEach((p, i) => log(`STEP 1 ▶ Prompt ${i + 1}: "${p.substring(0, 80)}…"`));
  log("STEP 1 ✔ Successfully extracted 3 prompts.");
  return final;
}

// ─── STEP 2 – Google Flow injection ──────────────────────────────────────────

async function injectPromptsIntoFlow(page, prompts) {
  log("STEP 2 ▶ Navigating to Google Flow (labs.google) …");
  await page.goto("https://labs.google", { waitUntil: "domcontentloaded" });

  log("STEP 2 ▶ Waiting for Flow prompt textarea to appear …");

  const textareaSelectors = [
    'textarea[placeholder*="prompt" i]',
    'textarea[aria-label*="prompt" i]',
    'textarea[placeholder*="Describe" i]',
    'div[contenteditable="true"][aria-label*="prompt" i]',
    'div[contenteditable="true"][data-placeholder*="prompt" i]',
    "textarea",
  ];

  let promptInput = null;
  const deadline = Date.now() + FLOW_LOAD_TIMEOUT_MS;

  while (Date.now() < deadline) {
    for (const sel of textareaSelectors) {
      const el = page.locator(sel).first();
      const visible = await el.isVisible().catch(() => false);
      if (visible) {
        promptInput = el;
        log(`STEP 2 ▶ Found prompt input with selector: ${sel}`);
        break;
      }
    }
    if (promptInput) break;
    await sleep(1_500);
  }

  if (!promptInput) {
    throw new Error(
      "STEP 2 ✖ Could not locate Flow's prompt textarea after " +
      `${FLOW_LOAD_TIMEOUT_MS / 1000} s. UI may have changed.`
    );
  }

  for (let i = 0; i < prompts.length; i++) {
    const prompt = prompts[i];
    log(`\nSTEP 2 ▶ ── Iteration ${i + 1} / ${prompts.length} ──`);
    log(`STEP 2 ▶ Injecting prompt: "${prompt.substring(0, 80)}…"`);

    await promptInput.waitFor({ state: "visible", timeout: 15_000 });
    await promptInput.click();
    await promptInput.fill(prompt);
    log("STEP 2 ▶ Prompt text filled.");

    // 16:9 aspect ratio button
    const widescreenSelectors = [
      'button[aria-label*="16:9" i]',
      'button[title*="16:9" i]',
      '[data-ratio="16:9"]',
      'button:has-text("16:9")',
    ];

    let clickedWidescreen = false;
    for (const sel of widescreenSelectors) {
      const btn = page.locator(sel).first();
      const visible = await btn.isVisible().catch(() => false);
      if (visible) {
        await btn.click();
        log(`STEP 2 ▶ Clicked 16:9 aspect ratio button (${sel}).`);
        clickedWidescreen = true;
        break;
      }
    }
    if (!clickedWidescreen) {
      log("STEP 2 ▶ 16:9 button not visible — skipping.");
    }

    await sleep(400);

    // Generate button
    const generateSelectors = [
      'button[aria-label*="Generate" i]',
      'button[data-action*="generate" i]',
      'button:has-text("Generate")',
      'button[type="submit"]',
    ];

    let generated = false;
    for (const sel of generateSelectors) {
      const btn = page.locator(sel).first();
      const visible = await btn.isVisible().catch(() => false);
      if (visible) {
        await btn.click();
        log(`STEP 2 ▶ Clicked Generate button (${sel}).`);
        generated = true;
        break;
      }
    }

    if (!generated) {
      log(`STEP 2 ⚠ Could not find Generate button for prompt ${i + 1}. Skipping.`);
    }

    if (i < prompts.length - 1) {
      log(`STEP 2 ▶ Waiting ${FLOW_INTER_GENERATION_WAIT_MS / 1000} s before next prompt …`);
      await sleep(FLOW_INTER_GENERATION_WAIT_MS);
    }
  }

  log("\nSTEP 2 ✔ All prompts injected into Google Flow.");
}

// ─── MAIN ────────────────────────────────────────────────────────────────────

async function main() {
  log("══════════════════════════════════════════════");
  log(" ChatGPT → Google Flow Automation Pipeline    ");
  log("══════════════════════════════════════════════");
  log(`Chrome profile : ${CHROME_USER_DATA_DIR}/${CHROME_PROFILE_NAME}`);
  log(`Mode           : isolated temp copy (real Chrome can stay open)\n`);

  let context;
  let tmpDir;

  try {
    // Clone the profile so real Chrome stays unblocked
    tmpDir = cloneProfile();

    log("Launching isolated Chrome context from temp profile …");
    context = await chromium.launchPersistentContext(tmpDir, {
      channel: "chrome",
      headless: false,
      args: [
        `--profile-directory=${CHROME_PROFILE_NAME}`,
        "--disable-blink-features=AutomationControlled",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-infobars",
      ],
      ignoreDefaultArgs: ["--enable-automation"],
      viewport: null,
      locale: "en-US",
    });

    log("Browser launched successfully.\n");

    const pages = context.pages();
    const page  = pages.length > 0 ? pages[0] : await context.newPage();

    // STEP 1
    const prompts = await extractPromptsFromChatGPT(page);

    // STEP 2
    await injectPromptsIntoFlow(page, prompts);

    log("\n══════════════════════════════════════════════");
    log(" ✔ Pipeline complete! Check Google Flow.      ");
    log("══════════════════════════════════════════════");
    log("Browser left open. Close it manually when done.");
    log("Temp profile folder will be cleaned up on exit.\n");

    // Wait for the user to close the browser manually
    await context.waitForEvent("close").catch(() => {});
    cleanupTemp(tmpDir);

  } catch (err) {
    console.error(`\n[FATAL ERROR] ${err.message}`);
    console.error(err.stack);
    if (context) {
      log("Closing browser context due to error …");
      await context.close().catch(() => {});
    }
    if (tmpDir) cleanupTemp(tmpDir);
    process.exit(1);
  }
}

main();
