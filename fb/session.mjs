/**
 * fb/session.mjs
 * ─────────────────────────────────────────────────────────────
 * Makes sure there is a browser to drive AND a live Facebook session in it,
 * before any publishing is attempted.
 *
 * WHY: Facebook stores c_user/xs as SESSION cookies in the automation profile,
 * so the login dies whenever Chrome closes. Without this, a run started after
 * closing the browser silently falls back to a fresh profile and fails deep
 * inside the composer with a confusing "redirected to loginpage" error — after
 * having already generated a tip and rendered an image.
 *
 * So: start Chrome with a debug port if one is not up, check the session
 * FIRST, and if it is missing, say so plainly and wait for a human to log in
 * — the same pattern the video pipeline already uses for ChatGPT.
 * ─────────────────────────────────────────────────────────────
 */

import { spawn } from "child_process";
import { homedir } from "os";
import { join } from "path";
import { existsSync, rmSync, readlinkSync } from "fs";
import { log, warn, ok, fail, block, sleep } from "./log.mjs";
import { resolveChromeBinary, chromeInstallHint, browserEnv, IS_WIN, PLATFORM_NAME } from "./platform.mjs";

const TAG = "SESSION";
const PORT = Number(process.env.FLOW_CDP_PORT || 9222);
// Exported so every module targets the SAME port. preflight.mjs and tabs.mjs
// used to hardcode 9222, which silently connected to whichever Chrome held that
// port — the wrong account entirely once --account made the port configurable.
export const CDP_URL = `http://127.0.0.1:${PORT}`;
const PROFILE =
  process.env.FLOW_PROFILE_DIR || join(homedir(), ".config", "chrome-flow-automation");

// Which profile directory INSIDE that user-data-dir to drive. Switching this
// gives a second, independent identity (its own cookies, its own logins) in the
// same automation Chrome — e.g. one per Facebook Page. A name that does not
// exist yet is created by Chrome as a fresh, signed-out profile.
const CHROME_PROFILE = process.env.FLOW_CHROME_PROFILE || "Default";

export async function cdpVersion() {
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

/**
 * Is a Chrome already holding this profile?
 *
 * The previous implementation enumerated /proc, which is Linux-only and also
 * mis-matched snap/Flatpak installs. Chrome's own lock file answers the same
 * question everywhere it can be answered:
 *
 *  - Linux/macOS: SingletonLock is a symlink named "<host>-<pid>", so the pid
 *    can be tested for liveness directly.
 *  - Windows: the lock is not introspectable this way and a stale one would
 *    wrongly block a launch, so it is reported as unknown and the launch
 *    attempt decides.
 */
export function profileLockHolder() {
  const lock = join(PROFILE, "SingletonLock");

  try {
    const target = String(readlinkSync(lock));
    const pid = Number(target.split("-").pop());

    if (Number.isFinite(pid) && pid > 0) {
      try {
        process.kill(pid, 0); // signal 0 only tests existence
        return { held: true, pid };
      } catch (err) {
        // EPERM means it exists but belongs to another user.
        if (err.code === "EPERM") return { held: true, pid };
        return { held: false, stale: true, pid };
      }
    }
    return { held: false, stale: true };
  } catch {
    /* no symlink: either absent, or Windows */
  }

  if (IS_WIN) return { held: false, unknown: true };
  return { held: false };
}

/**
 * Guarantees a debuggable Chrome on the automation profile.
 * Returns { ok, started, why } — never throws.
 */
export async function ensureDebugChrome() {
  let version = await cdpVersion();
  if (version) return { ok: true, started: false, version };

  const holder = profileLockHolder();
  if (holder.held) {
    return {
      ok: false,
      why:
        `A Chrome window is already open on ${PROFILE}` +
        (holder.pid ? ` (pid ${holder.pid})` : "") +
        " without a debug port, so it cannot be driven and its profile is locked. " +
        "Close that window and re-run.",
    };
  }

  const binary = resolveChromeBinary();
  if (!binary) {
    return {
      ok: false,
      why: `no Chrome executable found on this ${PLATFORM_NAME} machine. ${chromeInstallHint()}`,
    };
  }

  log(TAG, `No debuggable Chrome on port ${PORT} — starting one on the automation profile …`);
  log(TAG, `Using ${binary}`);

  // Stale locks (from a crash, or the check above) stop Chrome starting.
  for (const lock of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    const f = join(PROFILE, lock);
    if (existsSync(f)) rmSync(f, { force: true });
  }

  const child = spawn(
    binary,
    [
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${PROFILE}`,
      `--profile-directory=${CHROME_PROFILE}`,
      "--no-first-run",
      "--no-default-browser-check",
      // The pipeline works several tabs at once (preflight probes, the
      // voiceover alongside Flow). Without these, Chrome throttles timers
      // and rendering in whichever tab is not in front — the same flags
      // Playwright adds to every browser it launches itself.
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "https://www.facebook.com/",
    ],
    {
        detached: true,
        stdio: "ignore",
        // Same X11 forcing the pipeline does at the top of flow-pipeline.mjs.
        // On a Wayland GNOME session Chrome tries to load a Qt platform plugin
        // it does not have and aborts on startup, which looks exactly like
        // "Chrome refused to start" for no reason.
        // browserEnv() forces X11 on Linux only; a no-op elsewhere.
        env: { ...process.env, ...browserEnv() },
      }
  );
  child.unref();

  for (let i = 0; i < 20 && !version; i++) {
    await sleep(1_500);
    version = await cdpVersion();
  }

  return version
    ? { ok: true, started: true, version }
    : { ok: false, why: `Chrome did not expose a debug port on ${PORT} within 30s` };
}

/** Cookie NAMES only — values are never read into logs or state. */
export async function facebookSession(context) {
  try {
    const cookies = await context.cookies();
    const names = new Set(
      cookies
        .filter((c) => /facebook\.com$/.test(c.domain.replace(/^\./, "")))
        .map((c) => c.name)
    );
    return { loggedIn: names.has("c_user") && names.has("xs"), cookieCount: names.size };
  } catch (err) {
    return { loggedIn: false, error: err.message.split("\n")[0] };
  }
}

/**
 * Confirms a usable Facebook session, waiting for a manual login if needed.
 * Checked BEFORE any tip is generated or image rendered, so a missing login
 * costs a clear message rather than a deep, confusing composer failure.
 */
export async function ensureFacebookSession(context, { waitMs = 0 } = {}) {
  const first = await facebookSession(context);
  if (first.loggedIn) {
    ok(TAG, "Facebook session confirmed in the automation browser.");
    return { ok: true };
  }

  if (waitMs <= 0) {
    return {
      ok: false,
      why:
        "the automation browser is not logged in to Facebook. " +
        "Run `npm run facebook:login`, sign in, and leave that Chrome window OPEN.",
    };
  }

  block([
    "",
    "  ⚠ The automation browser is NOT logged in to Facebook.",
    "  A Chrome window is open — please log in there now.",
    "  If a \"Running security checks\" screen appears, wait for it to finish.",
    `  Waiting up to ${Math.round(waitMs / 60_000)} minute(s) …`,
    "",
  ]);

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(5_000);
    const state = await facebookSession(context);
    if (state.loggedIn) {
      ok(TAG, "Login detected — continuing.");
      return { ok: true };
    }
  }

  return { ok: false, why: `no Facebook login detected within ${Math.round(waitMs / 60_000)} minutes` };
}
