/**
 * fb/setup.mjs — `npm run setup`
 * ─────────────────────────────────────────────────────────────
 * Makes a fresh machine self-explanatory.
 *
 * Checks everything the pipeline needs from the operating system, fixes what
 * it safely can, and prints exactly what a human still has to do. Run it once
 * after cloning; `npm run preflight` then handles the service sign-ins.
 *
 * The only things it writes are .env (copied from .env.example) and the
 * Playwright browser download.
 * ─────────────────────────────────────────────────────────────
 */

import { existsSync, copyFileSync, readFileSync } from "fs";
import { execFileSync } from "child_process";
import { join } from "path";
import { homedir } from "os";

import {
  PLATFORM_NAME, IS_LINUX, resolveChromeBinary, chromeInstallHint,
  defaultChromeUserDataDir, downloadDirs, hasDisplay,
} from "./platform.mjs";

const CHECK = "✔";
const CROSS = "✖";
const WARN = "⚠";
const FIX = "✚";

const results = [];
const line = (state, name, detail) => {
  results.push({ state, name, detail });
  const mark = state === "ok" ? CHECK : state === "fixed" ? FIX : state === "warn" ? WARN : CROSS;
  console.log(`  ${mark} ${name.padEnd(22)} ${detail}`);
};

// Values that must be filled in before publishing can work.
const REQUIRED_ENV = ["FB_PAGE_URL", "FB_PAGE_NAME"];
const RECOMMENDED_ENV = ["FB_PAGE_ID", "FB_PAGE_ASSET_ID", "FB_FLOW_PROJECT_URL", "FLOW_GOOGLE_EMAIL"];

function envValues() {
  if (!existsSync(".env")) return {};
  const out = {};
  for (const raw of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || l.startsWith("#")) continue;
    const eq = l.indexOf("=");
    if (eq === -1) continue;
    out[l.slice(0, eq).trim()] = l.slice(eq + 1).trim();
  }
  return out;
}

async function main() {
  console.log("\n══════════════════════════════════════════════");
  console.log(` flow-pipeline setup — ${PLATFORM_NAME}`);
  console.log("══════════════════════════════════════════════\n");

  // ── 1. Node version ──
  // process.loadEnvFile (fb/config.mjs) needs 20.12+; the pipeline itself is
  // written against Node 20+ ESM.
  const [maj, min] = process.versions.node.split(".").map(Number);
  const nodeOk = maj > 20 || (maj === 20 && min >= 12);
  line(nodeOk ? "ok" : "fail", "Node.js", `v${process.versions.node}${nodeOk ? "" : " — need v20.12 or newer"}`);

  // ── 2. Chrome ──
  const chrome = resolveChromeBinary();
  if (chrome) line("ok", "Google Chrome", chrome);
  else line("fail", "Google Chrome", `not found. ${chromeInstallHint()}`);

  // ── 3. Playwright browser (headless card renderer needs it) ──
  let pwOk = false;
  try {
    const { chromium } = await import("playwright");
    const exe = chromium.executablePath();
    pwOk = Boolean(exe) && existsSync(exe);
    if (pwOk) {
      line("ok", "Playwright browser", "bundled Chromium present");
    } else {
      console.log(`  ${FIX} installing Playwright Chromium (one-off download) …`);
      execFileSync("npx", ["playwright", "install", "chromium"], { stdio: "inherit", timeout: 600_000 });
      pwOk = existsSync(chromium.executablePath());
      line(pwOk ? "fixed" : "warn", "Playwright browser",
        pwOk ? "installed" : "install did not complete — run `npx playwright install chromium`");
    }
  } catch (err) {
    line("fail", "Playwright", `not usable: ${err.message.split("\n")[0]} — run \`npm install\``);
  }

  // ── 4. .env ──
  if (!existsSync(".env")) {
    if (existsSync(".env.example")) {
      copyFileSync(".env.example", ".env");
      line("fixed", ".env", "created from .env.example — fill in the values below");
    } else {
      line("fail", ".env", "missing, and .env.example is absent too");
    }
  } else {
    line("ok", ".env", "present");
  }

  const env = envValues();
  const missing = REQUIRED_ENV.filter((k) => !env[k] || /YourPage|^$/.test(env[k]));
  const soft = RECOMMENDED_ENV.filter((k) => !env[k]);

  if (missing.length) line("fail", "Page configuration", `fill in: ${missing.join(", ")}`);
  else line("ok", "Page configuration", `${env.FB_PAGE_NAME} (${env.FB_PAGE_ID || "id not set"})`);

  if (soft.length) line("warn", "Optional config", `not set: ${soft.join(", ")}`);

  // ── 5. Display ──
  if (IS_LINUX) {
    line(hasDisplay() ? "ok" : "fail", "Display",
      hasDisplay()
        ? `DISPLAY=${process.env.DISPLAY || "(wayland)"} — a browser window can open`
        : "no DISPLAY/WAYLAND_DISPLAY — a headful browser cannot start over plain SSH");
  } else {
    line("ok", "Display", "native window server");
  }

  // ── 6. Informational ──
  line("ok", "Chrome profile", join(homedir(), ".config", "chrome-flow-automation").replace(homedir(), "~"));
  line("ok", "Download search", downloadDirs().map((d) => d.replace(homedir(), "~")).join(", ") || "(none found)");
  line("ok", "Real Chrome dir", defaultChromeUserDataDir().replace(homedir(), "~"));

  // ── 7. ready-to-paste cron lines ──
  // Printed with the paths already resolved because both are easy to get
  // wrong: node lives under nvm (invisible to cron's PATH, and the path moves
  // on every nvm upgrade) and the project path contains spaces.
  const nodeBin = process.execPath;
  const projectDir = process.cwd();
  const q = (v) => (/[\s]/.test(v) ? `"${v}"` : v);

  console.log("\n  ── Run it daily (paste into `crontab -e`) ──\n");
  console.log(`    0 13 * * * cd ${q(projectDir)} && flock -n .cron.lock ${q(nodeBin)} flow-pipeline.mjs --workflows=reel >> output/facebook/logs/cron.log 2>&1`);
  console.log(`    0 15,17,19,21 * * * cd ${q(projectDir)} && flock -n .cron.lock ${q(nodeBin)} fb/publish.mjs --workflows=tip >> output/facebook/logs/cron.log 2>&1`);
  console.log("");
  console.log("    Reel at 1 PM, tips at 3/5/7/9 PM. flock stops a slow pipeline");
  console.log("    colliding with the next slot. Watch it with:");
  console.log("      tail -f output/facebook/logs/cron.log");

  if (!existsSync("/usr/bin/flock")) {
    console.log("\n    NOTE: flock not found — install util-linux, or drop `flock -n .cron.lock`");
  }

  // ── verdict ──
  const failed = results.filter((r) => r.state === "fail");
  const warned = results.filter((r) => r.state === "warn");

  console.log("\n══════════════════════════════════════════════");
  console.log(`  ${results.length - failed.length - warned.length} ok · ${warned.length} warnings · ${failed.length} blocking`);
  console.log("══════════════════════════════════════════════\n");

  if (failed.length) {
    console.log("  Fix these first:");
    for (const f of failed) console.log(`    ${CROSS} ${f.name}: ${f.detail}`);
    console.log("");
  }

  console.log("  Next steps:");
  console.log("    1. npm run facebook:login    sign in to Facebook (once per machine)");
  console.log("    2. npm run preflight         signs in Flow / CapCut / ElevenLabs, checks all six");
  console.log("    3. node fb/publish.mjs --workflows=tip --dry-run    cheapest end-to-end test");
  console.log("    4. npm run pipeline          the full run\n");

  console.log("  Logins CANNOT be copied from another machine: Chrome encrypts its");
  console.log("  cookie store with an OS key (keyring / Keychain / DPAPI) bound to");
  console.log("  this user on this device. Sign in once here instead.\n");

  console.log("  Worth copying from an old machine so content is not repeated:");
  console.log("    .tip-history.json  .topic-history.json  output/facebook/state/\n");

  process.exitCode = failed.length === 0 ? 0 : 1;
}

await main();
