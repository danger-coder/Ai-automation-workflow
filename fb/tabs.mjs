/**
 * fb/tabs.mjs — `npm run tabs:clean`
 * ─────────────────────────────────────────────────────────────
 * Closes the automation's leftover tabs in the managed Chrome.
 *
 * The pipeline now tidies up after itself, but only for tabs IT opened in that
 * run — anything left behind by earlier runs is indistinguishable from a tab
 * the user opened, so it is never touched automatically. This command clears
 * that backlog on request.
 *
 * Only tabs belonging to the services this pipeline drives are closed, plus
 * blank tabs. Anything else — the user's own browsing — is left alone, and one
 * tab always survives so Chrome (and every session in it) stays alive.
 * ─────────────────────────────────────────────────────────────
 */

import { log, warn, ok, block } from "./log.mjs";
import { cdpVersion, CDP_URL } from "./session.mjs";

const TAG = "TABS";

// Hosts this pipeline opens. Nothing else is considered ours.
const OURS = [
  /(^|\.)facebook\.com$/i,
  /(^|\.)business\.facebook\.com$/i,
  /(^|\.)labs\.google$/i,
  /(^|\.)elevenlabs\.io$/i,
  /(^|\.)capcut\.com$/i,
  /(^|\.)chatgpt\.com$/i,
  /(^|\.)openai\.com$/i,
  /(^|\.)accounts\.google\.com$/i,
];

const isOurs = (url) => {
  if (!url || url === "about:blank" || url.startsWith("chrome://newtab")) return true;
  try {
    return OURS.some((re) => re.test(new URL(url).host));
  } catch {
    return false;
  }
};

async function main() {
  const version = await cdpVersion();
  if (!version) {
    warn(TAG, "No debuggable Chrome on port 9222 — nothing to clean.");
    return;
  }

  const { chromium } = await import("playwright");
  const browser = await chromium.connectOverCDP(CDP_URL);
  const ctx = browser.contexts()[0];

  const pages = ctx.pages().filter((p) => !p.isClosed());
  const mine = pages.filter((p) => isOurs(p.url()));
  const theirs = pages.filter((p) => !isOurs(p.url()));

  block([
    "",
    `  ${pages.length} tab(s) open — ${mine.length} from the automation, ${theirs.length} yours.`,
    "",
  ]);

  let closed = 0;
  for (const p of mine) {
    // Always leave one tab; closing the last quits Chrome and kills the
    // sessions the whole pipeline depends on.
    const open = ctx.pages().filter((x) => !x.isClosed());
    if (open.length <= 1) break;

    const where = (() => {
      try { return new URL(p.url()).host || p.url(); } catch { return p.url(); }
    })();

    await p.close().catch(() => {});
    if (p.isClosed()) {
      closed++;
      log(TAG, `closed ${where}`);
    }
  }

  const left = ctx.pages().filter((p) => !p.isClosed());
  if (left.length === 0) {
    const parked = await ctx.newPage().catch(() => null);
    if (parked) await parked.goto("about:blank").catch(() => {});
    log(TAG, "parked a blank tab so Chrome stays alive");
  }

  ok(TAG, `closed ${closed} tab(s); ${ctx.pages().filter((p) => !p.isClosed()).length} remain.`);
  for (const p of theirs) log(TAG, `kept your tab: ${p.url().slice(0, 70)}`);

  // Detach only — never close the user's browser.
  await browser.close().catch(() => {});
}

main().catch((err) => {
  warn(TAG, err.message);
  process.exitCode = 1;
});
