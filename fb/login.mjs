/**
 * fb/login.mjs — `npm run facebook:login`
 * ─────────────────────────────────────────────────────────────
 * Brings up the browser the automation drives, and waits until Facebook is
 * actually logged in inside it.
 *
 * WHY THIS EXISTS: Facebook stores c_user/xs as SESSION cookies in this
 * profile, so the login dies the moment Chrome closes — and every publish then
 * fails with a redirect to the login page. Attaching over CDP to a Chrome that
 * STAYS OPEN sidesteps that entirely: the pipeline's FLOW_MODE=auto prefers a
 * debuggable Chrome and never closes it.
 *
 * Leaves the browser running on purpose. Publishing needs it alive.
 * ─────────────────────────────────────────────────────────────
 */

import { spawn } from "child_process";
import { homedir } from "os";
import { join } from "path";
import { existsSync, rmSync } from "fs";
import { log, warn, ok, fail, block, sleep } from "./log.mjs";
import { profileLockHolder } from "./session.mjs";
import { resolveChromeBinary, chromeInstallHint, browserEnv, PLATFORM_NAME } from "./platform.mjs";

const TAG = "LOGIN";
const PORT = Number(process.env.FLOW_CDP_PORT || 9222);
const CDP_URL = `http://127.0.0.1:${PORT}`;
const PROFILE =
  process.env.FLOW_PROFILE_DIR || join(homedir(), ".config", "chrome-flow-automation");
const WAIT_MS = Number(process.env.FB_LOGIN_TIMEOUT_MS || 900_000);

async function cdpVersion() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 2_000);
    const res = await fetch(`${CDP_URL}/json/version`, { signal: ctrl.signal });
    clearTimeout(t);
    return res.ok ? (await res.json()).Browser : null;
  } catch {
    return null;
  }
}

/** Reads Facebook cookie NAMES only — values are never touched or printed. */
async function sessionState() {
  const { chromium } = await import("playwright");
  let browser;
  try {
    browser = await chromium.connectOverCDP(CDP_URL);
    const ctx = browser.contexts()[0];
    const cookies = ctx ? await ctx.cookies() : [];
    const names = new Set(
      cookies
        .filter((c) => /facebook\.com$/.test(c.domain.replace(/^\./, "")))
        .map((c) => c.name)
    );
    return { loggedIn: names.has("c_user") && names.has("xs"), count: names.size };
  } catch (err) {
    return { loggedIn: false, error: err.message.split("\n")[0] };
  } finally {
    // Detaches this client only — the browser itself keeps running.
    await browser?.close().catch(() => {});
  }
}

async function main() {
  block([
    "══════════════════════════════════════════════",
    " Facebook login for the automation browser    ",
    "══════════════════════════════════════════════",
  ]);

  let version = await cdpVersion();

  if (!version) {
    const holder = profileLockHolder();
    if (holder.held) {
      fail(TAG, `A Chrome window is already open on the automation profile${holder.pid ? ` (pid ${holder.pid})` : ""} WITHOUT a debug port.`);
      fail(TAG, "Close that window first, then run this again.");
      process.exitCode = 1;
      return;
    }

    const binary = resolveChromeBinary();
    if (!binary) {
      fail(TAG, `No Chrome executable found on this ${PLATFORM_NAME} machine.`);
      fail(TAG, chromeInstallHint());
      process.exitCode = 1;
      return;
    }

    log(TAG, `Starting Chrome on ${PROFILE} with debug port ${PORT} …`);
    log(TAG, `Using ${binary}`);
    for (const lock of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
      const f = join(PROFILE, lock);
      if (existsSync(f)) rmSync(f, { force: true });
    }

    const child = spawn(
      binary,
      [
        `--remote-debugging-port=${PORT}`,
        `--user-data-dir=${PROFILE}`,
        "--profile-directory=Default",
        "--no-first-run",
        "--no-default-browser-check",
        "https://www.facebook.com/",
      ],
      {
        detached: true,
        stdio: "ignore",
        // Same X11 forcing the pipeline does at the top of flow-pipeline.mjs.
        // On a Wayland GNOME session Chrome tries to load a Qt platform plugin
        // it does not have and aborts on startup, which looks exactly like
        // "Chrome refused to start" for no reason.
        env: { ...process.env, ...browserEnv() },
      }
    );
    child.unref();

    for (let i = 0; i < 20 && !version; i++) {
      await sleep(1_500);
      version = await cdpVersion();
    }

    if (!version) {
      fail(TAG, "Chrome did not come up with a debug port. Start it by hand:");
      block([`  "${resolveChromeBinary() || "google-chrome"}" --remote-debugging-port=${PORT} --user-data-dir=${PROFILE}`]);
      process.exitCode = 1;
      return;
    }
  }

  ok(TAG, `Attached to ${version}.`);

  const first = await sessionState();
  if (first.loggedIn) {
    ok(TAG, "Already logged in to Facebook. Nothing to do.");
    block([
      "",
      "  Leave this Chrome window OPEN, then run:",
      "    npm run pipeline                  # everything",
      "    FB_WORKFLOWS=tip node fb/publish.mjs   # tip post only",
      "",
    ]);
    return;
  }

  block([
    "",
    "  Log in to Facebook in the Chrome window that is now open.",
    "  If a \"Running security checks\" screen appears, WAIT for it to finish.",
    "  Tick \"Remember browser\" / \"Trust this device\" if offered.",
    "  Do NOT close the window afterwards — the session lives in it.",
    "",
  ]);

  const deadline = Date.now() + WAIT_MS;
  let announced = false;

  while (Date.now() < deadline) {
    await sleep(5_000);
    const state = await sessionState();

    if (state.loggedIn) {
      ok(TAG, "Logged in — session confirmed in the automation browser.");
      block([
        "",
        "  KEEP THIS CHROME WINDOW OPEN, then run:",
        "    npm run pipeline                       # video + Reel + tip post",
        "    FB_WORKFLOWS=tip node fb/publish.mjs   # tip post only",
        "    FB_WORKFLOWS=reel node fb/publish.mjs  # Reel only",
        "",
      ]);
      return;
    }

    if (state.error && !announced) {
      warn(TAG, `Cannot read the session yet: ${state.error}`);
      announced = true;
    }
  }

  fail(TAG, `No login detected within ${Math.round(WAIT_MS / 60_000)} minutes.`);
  process.exitCode = 1;
}

main().catch((err) => {
  fail(TAG, err.message);
  process.exitCode = 1;
});
