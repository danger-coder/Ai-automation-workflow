/**
 * fb/preflight.mjs — `npm run preflight`
 * ─────────────────────────────────────────────────────────────
 * Checks every service the pipeline needs, REPAIRS what it can, and reports
 * exactly what still needs a person.
 *
 * Why it exists: the pipeline spends Google Flow credits at STEP 2 and ~15
 * minutes of rendering before it ever reaches CapCut or Facebook. Discovering
 * a signed-out service at STEP 5 wastes all of that. This runs the same checks
 * up front in about a minute.
 *
 * Repairs attempted automatically (all via the live Google session):
 *   ChatGPT  — Log in -> Continue with Google
 *   Flow     — Sign in -> Google
 *   CapCut   — Continue as <account> on its own modal
 *   Facebook — switch the composer into Page voice
 *
 * Never automated: passwords, 2FA codes, CAPTCHAs. Those stop the run with a
 * clear message, because they exist to establish that a human is present.
 * ─────────────────────────────────────────────────────────────
 */

import { resolve } from "path";
import { fileURLToPath } from "url";
import { CONFIG } from "./config.mjs";
import { log, warn, ok, fail, block, sleep } from "./log.mjs";
import { ensureDebugChrome, CDP_URL } from "./session.mjs";
import { signInWithGoogle } from "./google.mjs";
import { composerPresent } from "./chatgpt.mjs";
import { verifyPageVoice, switchToPageVoice, dismissOverlays, waitForSecurityCheck, reuseOrOpen } from "./browser.mjs";

const TAG = "PREFLIGHT";
const FLOW_URL =
  process.env.FB_FLOW_PROJECT_URL ||
  process.env.FLOW_PROJECT_URL ||
  "https://flow.google.com/project/80649bf5-4b8e-4905-b340-b07c94e04e30";

let results = [];
const record = (name, state, detail) => {
  results.push({ name, state, detail });
  const mark = state === "ok" ? "✔" : state === "repaired" ? "✚" : state === "skip" ? "–" : "✖";
  log(TAG, `${mark} ${name}: ${detail}`);
};

// ─── per-service checks ──────────────────────────────────────────────────────

const CHECKS = [
  {
    name: "ChatGPT",
    url: "https://chatgpt.com",
    // STEP 1 needs this exact element, so it is the only honest test.
    done: composerPresent,
    repair: (page) =>
      signInWithGoogle(page, {
        triggers: [/^\s*Log in\s*$/i, /continue with google/i, /^\s*Google\s*$/i, /continue with google/i],
        doneCheck: composerPresent,
        reloadUrl: "https://chatgpt.com",
        tag: TAG,
      }),
  },
  {
    name: "Google Flow",
    url: FLOW_URL,
    // Flow's redesign dropped role="textbox" from the composer, which made this
    // report a signed-IN project as "signed out". Judge it on the composer
    // being present in any form, or the project chrome being rendered.
    done: () =>
      document.querySelectorAll('[contenteditable="true"]').length > 0 ||
      document.querySelector('[aria-label="Settings trigger"]') !== null,
    repair: (page) =>
      signInWithGoogle(page, {
        triggers: [/^\s*Sign in\s*$/i, /create with google flow/i, /continue with google/i],
        doneCheck: () =>
          document.querySelectorAll('[contenteditable="true"]').length > 0 ||
          document.querySelector('[aria-label="Settings trigger"]') !== null,
        reloadUrl: FLOW_URL,
        tag: TAG,
      }),
  },
  {
    name: "ElevenLabs",
    url: "https://elevenlabs.io/app/speech-synthesis",
    done: () => !/^\s*(log ?in|sign ?up)/i.test((document.body.innerText || "").slice(0, 200)),
    repair: (page) =>
      signInWithGoogle(page, {
        triggers: [/continue with google/i, /^\s*Log in\s*$/i],
        doneCheck: () => !/^\s*(log ?in|sign ?up)/i.test((document.body.innerText || "").slice(0, 200)),
        reloadUrl: "https://elevenlabs.io/app/speech-synthesis",
        tag: TAG,
      }),
  },
  {
    name: "CapCut",
    url: "https://www.capcut.com/editor",
    done: () =>
      !/Sign in to upload items|will not be saved permanently|Welcome to CapCut/i.test(document.body.innerText || ""),
    repair: (page) =>
      signInWithGoogle(page, {
        triggers: [/^\s*Continue as @/i, /continue with google/i],
        doneCheck: () =>
          !/Sign in to upload items|will not be saved permanently|Welcome to CapCut/i.test(document.body.innerText || ""),
        reloadUrl: "https://www.capcut.com/editor",
        tag: TAG,
      }),
  },
  // Only when this account owns a channel (fb/accounts.json youtubeChannel).
  // Studio opened at the channel id either renders that channel or shows
  // "you don't have permission" — which no sign-in click can fix, because it
  // means the wrong Google account, so there is no automatic repair.
  ...(CONFIG.youtube.channelId ? [{
    name: "YouTube",
    url: `https://studio.youtube.com/channel/${CONFIG.youtube.channelId}`,
    done: () => {
      const t = document.body?.innerText || "";
      return location.host === "studio.youtube.com" &&
        !/don't have permission|do not have permission/i.test(t) &&
        /Your channel|Channel dashboard|Dashboard/i.test(t);
    },
    repair: async () => ({
      ok: false,
      needsUser: true,
      why: `this Chrome profile cannot open YouTube channel ${CONFIG.youtube.handle || CONFIG.youtube.channelId} in Studio — sign in with the Google account that manages it`,
    }),
  }] : []),
];

/**
 * Runs the checks for a chosen set of services and returns the results.
 * `only` filters by name, so a run that skips ChatGPT does not demand a
 * ChatGPT session.
 */
export async function runPreflight({ only = null, quiet = false } = {}) {
  results = [];
  const wanted = only ? new Set(only.map((s) => s.toLowerCase())) : null;
  const selected = CHECKS.filter((c) => !wanted || wanted.has(c.name.toLowerCase()));
  const doFacebook = !wanted || wanted.has("facebook");

  const chrome = await ensureDebugChrome();
  if (!chrome.ok) return { ok: false, results: [{ name: "Browser", state: "fail", detail: chrome.why }] };
  record("Browser", chrome.started ? "repaired" : "ok",
    chrome.started ? `started ${chrome.version}` : `attached to ${chrome.version}`);

  const { chromium } = await import("playwright");
  const browser = await chromium.connectOverCDP(CDP_URL);
  const ctx = browser.contexts()[0];
  // Reuse a tab already open on the service instead of stacking up a new one
  // every run; only close what this run actually opened.
  const openedHere = new Set();
  const tabFor = async (url) => {
    const { page: tab, opened } = await reuseOrOpen(ctx, url);
    if (opened) openedHere.add(tab);
    tab.removeAllListeners("dialog");
    tab.on("dialog", (d) => d.dismiss().catch(() => {}));
    return tab;
  };

  // Opens a service and reports whether it is signed in. Each page needs ~9 s
  // to settle, and probing five services one after another cost ~55 s of
  // every run, so the probes run side by side in their own tabs.
  const probe = async (check) => {
    try {
      const page = await tabFor(check.url);
      await page.goto(check.url, { waitUntil: "domcontentloaded", timeout: CONFIG.navTimeoutMs });
      await sleep(9_000);
      // Some checks are NEGATIVE (no "Sign in" text = signed in), which an
      // unrendered page would pass. Wait for real content before judging.
      for (let i = 0; i < 10; i++) {
        const len = await page.evaluate(() => (document.body?.innerText || "").length).catch(() => 0);
        if (len > 150) break;
        await sleep(1_000);
      }
      return { check, page, signedIn: await page.evaluate(check.done).catch(() => false) };
    } catch (err) {
      return { check, error: err };
    }
  };

  const facebook = async () => {
    try {
      const page = await tabFor("https://www.facebook.com/");
      await page.goto("https://www.facebook.com/", { waitUntil: "domcontentloaded", timeout: CONFIG.navTimeoutMs });
      await sleep(6_000);
      const security = await waitForSecurityCheck(page, { tag: TAG });
      if (security.needsUser) return ["fail", `NEEDS YOU: ${security.why}`];
      await dismissOverlays(page);
      let voice = await verifyPageVoice(page);
      if (!voice.ok) voice = await switchToPageVoice(page, { tag: TAG });
      return voice.ok ? ["ok", `Page voice active (${CONFIG.pageName})`] : ["fail", voice.why.slice(0, 120)];
    } catch (err) {
      return ["fail", err.message.split("\n")[0].slice(0, 100)];
    }
  };

  try {
    const [probes, fb] = await Promise.all([
      Promise.all(selected.map(probe)),
      doFacebook ? facebook() : null,
    ]);

    // Repairs stay sequential: Google sign-in opens popups and account
    // choosers that would trip over each other if run side by side.
    for (const { check, page, signedIn, error } of probes) {
      if (error) {
        record(check.name, "fail", error.message.split("\n")[0].slice(0, 100));
        continue;
      }
      if (signedIn) {
        record(check.name, "ok", "signed in");
        continue;
      }
      try {
        if (!quiet) warn(TAG, `${check.name} is signed out — attempting Google sign-in …`);
        await page.bringToFront().catch(() => {});
        const repair = await check.repair(page);
        if (repair.ok) record(check.name, "repaired", "signed in automatically");
        else record(check.name, "fail", repair.needsUser ? `NEEDS YOU: ${repair.why}` : (repair.why || "could not sign in"));
      } catch (err) {
        record(check.name, "fail", err.message.split("\n")[0].slice(0, 100));
      }
    }

    if (fb) record("Facebook", ...fb);
  } finally {
    for (const tab of openedHere) await tab.close().catch(() => {});
    await browser.close().catch(() => {});
  }

  const blocked = results.filter((r) => r.state === "fail");
  return { ok: blocked.length === 0, blocked, results: [...results] };
}

async function main() {
  block([
    "══════════════════════════════════════════════",
    " Pipeline preflight — checks and self-repairs  ",
    "══════════════════════════════════════════════",
  ]);

  const chrome = await ensureDebugChrome();
  if (!chrome.ok) {
    fail(TAG, chrome.why);
    process.exitCode = 1;
    return;
  }
  record("Browser", chrome.started ? "repaired" : "ok",
    chrome.started ? `started ${chrome.version} on the automation profile` : `attached to ${chrome.version}`);

  const { chromium } = await import("playwright");
  const browser = await chromium.connectOverCDP(CDP_URL);
  const ctx = browser.contexts()[0];
  // Reuse a tab already open on the service instead of stacking up a new one
  // every run; only close what this run actually opened.
  const openedHere = new Set();
  const tabFor = async (url) => {
    const { page: tab, opened } = await reuseOrOpen(ctx, url);
    if (opened) openedHere.add(tab);
    tab.removeAllListeners("dialog");
    tab.on("dialog", (d) => d.dismiss().catch(() => {}));
    return tab;
  };

  try {
    for (const check of CHECKS) {
      try {
        const page = await tabFor(check.url);
        await page.goto(check.url, { waitUntil: "domcontentloaded", timeout: CONFIG.navTimeoutMs });
        await sleep(9_000);

        if (await page.evaluate(check.done).catch(() => false)) {
          record(check.name, "ok", "signed in");
          continue;
        }

        warn(TAG, `${check.name} is signed out — attempting Google sign-in …`);
        const repair = await check.repair(page);

        if (repair.ok) record(check.name, "repaired", "signed in automatically");
        else if (repair.needsUser) record(check.name, "fail", `NEEDS YOU: ${repair.why}`);
        else record(check.name, "fail", repair.why || "could not sign in");
      } catch (err) {
        record(check.name, "fail", err.message.split("\n")[0].slice(0, 100));
      }
    }

    // ── Facebook: session + Page voice ──
    try {
      const page = await tabFor("https://www.facebook.com/");
      await page.goto("https://www.facebook.com/", { waitUntil: "domcontentloaded", timeout: CONFIG.navTimeoutMs });
      await sleep(6_000);
      const security = await waitForSecurityCheck(page, { tag: TAG });
      if (security.needsUser) {
        record("Facebook", "fail", `NEEDS YOU: ${security.why}`);
      } else {
        await dismissOverlays(page);
        let voice = await verifyPageVoice(page);
        if (!voice.ok) {
          warn(TAG, "Facebook is not in Page voice — switching …");
          voice = await switchToPageVoice(page, { tag: TAG });
          record("Facebook", voice.ok ? "repaired" : "fail",
            voice.ok ? `switched to Page voice (${CONFIG.pageName})` : voice.why.slice(0, 120));
        } else {
          record("Facebook", "ok", `Page voice active (${CONFIG.pageName})`);
        }
      }
    } catch (err) {
      record("Facebook", "fail", err.message.split("\n")[0].slice(0, 100));
    }
  } finally {
    for (const tab of openedHere) await tab.close().catch(() => {});
    await browser.close().catch(() => {});
  }

  const bad = results.filter((r) => r.state === "fail");
  const fixed = results.filter((r) => r.state === "repaired");

  block([
    "",
    "══════════════════════════════════════════════",
    `  ${results.length - bad.length - fixed.length} ready · ${fixed.length} repaired · ${bad.length} blocked`,
    "══════════════════════════════════════════════",
    ...bad.map((r) => `  ✖ ${r.name}: ${r.detail}`),
    "",
    bad.length === 0
      ? "  All stages ready. `npm run pipeline` should run unattended."
      : "  Sign in to the ✖ items above in the open Chrome window, then re-run this.",
    "  Keep that Chrome window OPEN — the sessions live in it.",
    "",
  ]);

  process.exitCode = bad.length === 0 ? 0 : 1;
}

// Only run the CLI when this file IS the program. Importing it (the pipeline
// does, for runPreflight) must not execute the whole report.
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    fail(TAG, err.message);
    process.exitCode = 1;
  });
}
