/**
 * fb/platform.mjs
 * ─────────────────────────────────────────────────────────────
 * The ONLY module that knows which operating system it is on.
 *
 * Everything else imports from here so that adding or fixing a platform is a
 * one-file change. Before this existed the pipeline had a hardcoded
 * "/home/karan/.config/google-chrome", an exact "/opt/google/chrome/chrome"
 * binary path, and X11 environment variables applied unconditionally — all of
 * which pinned it to one Ubuntu laptop.
 * ─────────────────────────────────────────────────────────────
 */

import { existsSync } from "fs";
import { execFileSync } from "child_process";
import { homedir } from "os";
import { join } from "path";

export const IS_LINUX = process.platform === "linux";
export const IS_MAC = process.platform === "darwin";
export const IS_WIN = process.platform === "win32";

export const PLATFORM_NAME = IS_LINUX ? "Linux" : IS_MAC ? "macOS" : IS_WIN ? "Windows" : process.platform;

// ─── CHROME BINARY ───────────────────────────────────────────────────────────

/**
 * Candidate Chrome locations per platform, most-preferred first.
 *
 * Google Chrome is preferred over Chromium because the pipeline drives Google
 * and Meta properties that occasionally behave differently on Chromium, but
 * Chromium is accepted rather than failing outright.
 */
function chromeCandidates() {
  if (IS_MAC) {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      join(homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
  }

  if (IS_WIN) {
    const roots = [
      process.env["PROGRAMFILES"],
      process.env["PROGRAMFILES(X86)"],
      process.env.LOCALAPPDATA,
    ].filter(Boolean);
    return roots.map((r) => join(r, "Google", "Chrome", "Application", "chrome.exe"));
  }

  // Linux and anything else unix-like.
  return [
    "/opt/google/chrome/chrome",
    "/opt/google/chrome/google-chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/snap/bin/chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
}

/** Names to look up on PATH when no candidate file exists. */
function chromeNames() {
  if (IS_WIN) return ["chrome.exe"];
  if (IS_MAC) return ["google-chrome", "chromium"];
  return ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];
}

function whichBinary(name) {
  try {
    const cmd = IS_WIN ? "where" : "which";
    const out = execFileSync(cmd, [name], { encoding: "utf8", timeout: 5_000 });
    const first = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0];
    return first && existsSync(first) ? first : null;
  } catch {
    return null;
  }
}

let cachedChrome;

/**
 * Absolute path to a Chrome/Chromium executable, or null.
 * FLOW_CHROME_PATH overrides everything, for unusual installs (Flatpak
 * wrappers, portable builds, a second channel).
 */
export function resolveChromeBinary() {
  if (cachedChrome !== undefined) return cachedChrome;

  const override = (process.env.FLOW_CHROME_PATH || "").trim();
  if (override) {
    cachedChrome = existsSync(override) ? override : null;
    return cachedChrome;
  }

  for (const candidate of chromeCandidates()) {
    if (existsSync(candidate)) {
      cachedChrome = candidate;
      return cachedChrome;
    }
  }

  for (const name of chromeNames()) {
    const found = whichBinary(name);
    if (found) {
      cachedChrome = found;
      return cachedChrome;
    }
  }

  cachedChrome = null;
  return cachedChrome;
}

/** Human-readable install advice when Chrome cannot be found. */
export function chromeInstallHint() {
  if (IS_MAC) return "Install Google Chrome from https://www.google.com/chrome/ (or `brew install --cask google-chrome`).";
  if (IS_WIN) return "Install Google Chrome from https://www.google.com/chrome/, or set FLOW_CHROME_PATH to chrome.exe.";
  return "Install Chrome with `sudo apt install google-chrome-stable` (or set FLOW_CHROME_PATH).";
}

// ─── PROFILE LOCATIONS ───────────────────────────────────────────────────────

/** Where the user's REAL Chrome keeps its profiles (legacy clone mode only). */
export function defaultChromeUserDataDir() {
  if (IS_MAC) return join(homedir(), "Library", "Application Support", "Google", "Chrome");
  if (IS_WIN) return join(process.env.LOCALAPPDATA || homedir(), "Google", "Chrome", "User Data");
  return join(homedir(), ".config", "google-chrome");
}

// ─── DOWNLOADS ───────────────────────────────────────────────────────────────

/**
 * Folders a browser download may land in, most-likely first.
 *
 * An attached Chrome saves downloads wherever IT is configured to, not where
 * Playwright expects — so these are searched when download.saveAs() fails.
 * On Linux the folder is localised (a Spanish desktop uses ~/Descargas), so
 * xdg-user-dir is consulted before falling back to the English name.
 */
export function downloadDirs() {
  const dirs = [];

  if (IS_LINUX) {
    try {
      const xdg = execFileSync("xdg-user-dir", ["DOWNLOAD"], { encoding: "utf8", timeout: 4_000 }).trim();
      if (xdg && xdg !== homedir()) dirs.push(xdg);
    } catch {
      /* xdg-user-dirs not installed — fall through to the default */
    }
  }

  const fallback = join(homedir(), "Downloads");
  if (!dirs.includes(fallback)) dirs.push(fallback);

  return dirs.filter((d) => existsSync(d));
}

// ─── BROWSER ENVIRONMENT ─────────────────────────────────────────────────────

/**
 * Extra environment a spawned Chrome needs.
 *
 * On a Wayland GNOME session Chrome tries to load a Qt platform plugin it does
 * not ship and aborts on startup, which looks exactly like "Chrome refused to
 * start for no reason". Forcing X11 avoids it. Meaningless on macOS and
 * Windows, so it is not applied there.
 */
export function browserEnv() {
  if (!IS_LINUX) return {};
  return {
    DISPLAY: process.env.DISPLAY || ":0",
    XDG_SESSION_TYPE: "x11",
    GDK_BACKEND: "x11",
    QT_QPA_PLATFORM: "xcb",
  };
}

/** True when a headful browser can actually appear. */
export function hasDisplay() {
  if (!IS_LINUX) return true; // macOS and Windows always have a window server
  return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}
