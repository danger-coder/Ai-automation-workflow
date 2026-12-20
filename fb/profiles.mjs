/**
 * Lists the Chrome profiles on this machine, for FLOW_CHROME_PROFILE /
 * FLOW_CLONE_PROFILE.
 *
 * Two separate places hold profiles and they behave very differently:
 *   - the AUTOMATION user-data-dir, which the pipeline drives over CDP
 *   - the REAL Chrome dir, which Chrome 136+ REFUSES to expose over remote
 *     debugging, so those profiles can only be reached by clone mode
 *
 * Display names come from "Local State" (info_cache), the same file Chrome's
 * own profile switcher reads.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { defaultChromeUserDataDir } from "./platform.mjs";

const AUTOMATION_DIR =
  process.env.FLOW_PROFILE_DIR || join(homedir(), ".config", "chrome-flow-automation");
const REAL_DIR = process.env.FLOW_CHROME_USER_DATA_DIR || defaultChromeUserDataDir();

/** Profile dir -> friendly name, from Chrome's own Local State. */
function displayNames(userDataDir) {
  try {
    const raw = readFileSync(join(userDataDir, "Local State"), "utf8");
    const cache = JSON.parse(raw)?.profile?.info_cache || {};
    return Object.fromEntries(
      Object.entries(cache).map(([dir, v]) => [dir, v?.user_name || v?.name || ""])
    );
  } catch {
    return {};
  }
}

/** A profile dir is one that actually holds a cookie jar. */
function profileDirs(userDataDir) {
  if (!existsSync(userDataDir)) return [];
  return readdirSync(userDataDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((n) => n === "Default" || n.startsWith("Profile "))
    .filter((n) => existsSync(join(userDataDir, n, "Preferences")))
    .sort();
}

function report(title, dir, note) {
  console.log(`\n  ${title}`);
  console.log(`  ${dir}`);
  if (note) console.log(`  ${note}`);
  const names = displayNames(dir);
  const dirs = profileDirs(dir);
  if (dirs.length === 0) {
    console.log("    (none yet)");
    return;
  }
  for (const d of dirs) {
    console.log(`    ${d.padEnd(12)} ${names[d] || "(no account)"}`);
  }
}

// ── configured accounts ──
let registry = {};
try {
  registry = JSON.parse(readFileSync(join(import.meta.dirname, "accounts.json"), "utf8"))?.accounts || {};
} catch { /* no registry yet */ }

console.log("\n  ── Accounts (select with --account=<name>) ──");
console.log("  (login state is NOT shown here — run: npm run preflight -- --account=<name>)");
if (Object.keys(registry).length === 0) {
  console.log("    (none configured — see fb/accounts.json)");
}
for (const [name, a] of Object.entries(registry)) {
  const dir = String(a.dir || "").replace(/^~(?=$|\/)/, homedir());
  // Only reports whether the profile EXISTS. Chrome writes a Cookies file the
  // moment it starts, so its presence says nothing about being signed in —
  // `npm run preflight -- --account=<name>` is the only real answer.
  const created = existsSync(join(dir, "Default", "Preferences"));
  console.log(
    `    ${name.padEnd(7)} ${String(a.email).padEnd(30)} port ${String(a.port).padEnd(5)} ` +
    `${created ? "profile exists" : "not created yet"}`
  );
}

const current = process.env.FLOW_CHROME_PROFILE || "Default";
console.log("\n  ── Chrome profiles ──");
report("AUTOMATION — set with FLOW_CHROME_PROFILE / --chrome-profile", AUTOMATION_DIR);
report(
  "REAL Chrome — clone mode only, set with FLOW_CLONE_PROFILE / --clone-profile",
  REAL_DIR,
  "Chrome 136+ refuses remote debugging here, so these CANNOT be driven directly."
);
console.log(`\n  Currently driving: ${current}`);
console.log("  Switch with:  node flow-pipeline.mjs --chrome-profile=\"Profile 1\"");
console.log("  A new name starts a fresh, signed-out profile — sign in once, then it persists.\n");
