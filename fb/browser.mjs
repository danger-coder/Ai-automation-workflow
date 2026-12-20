/**
 * fb/browser.mjs
 * ─────────────────────────────────────────────────────────────
 * Shared Playwright helpers for driving Facebook.
 *
 * Facebook's class names are build-hashed and change without notice, so every
 * selector here is either a role, an attribute that is part of the platform's
 * contract (input[type=file], contenteditable), or visible text. Same
 * discipline the CapCut stage already uses, for the same reason.
 *
 * Nothing in this file publishes anything. It finds, attaches, types and
 * reports; the publish click lives in reel.mjs / post.mjs where it can be
 * guarded properly.
 * ─────────────────────────────────────────────────────────────
 */

import { join } from "path";
import { PATHS, CONFIG, ensureDirs } from "./config.mjs";
import { log, warn, ok, block, pace, sleep } from "./log.mjs";

// ─── VISIBILITY ──────────────────────────────────────────────────────────────

/**
 * First genuinely visible match. Facebook parks duplicate controls offscreen
 * and keeps hidden copies of whole dialogs in the DOM, so .first() regularly
 * resolves to something the user cannot see and Playwright cannot click.
 */
export async function firstVisible(locator) {
  const n = await locator.count().catch(() => 0);
  for (let i = 0; i < n; i++) {
    const el = locator.nth(i);
    if (await el.isVisible().catch(() => false)) {
      const box = await el.boundingBox().catch(() => null);
      if (box && box.width > 0 && box.height > 0 && box.x > -100) return el;
    }
  }
  return null;
}

/** Every visible, labelled control on screen — the debugging workhorse. */
export async function dumpControls(page, limit = 40) {
  return page
    .evaluate((max) => {
      const nodes = document.querySelectorAll(
        'button,[role="button"],a[role="link"],input,[role="tab"],[role="menuitem"]'
      );
      const out = [];
      for (const el of nodes) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.x < -100) continue;
        const label =
          (el.getAttribute("aria-label") || el.innerText || el.value || "")
            .trim().replace(/\s+/g, " ").slice(0, 44);
        if (!label) continue;
        out.push({
          t: label,
          role: el.getAttribute("role") || el.tagName.toLowerCase(),
          x: Math.round(r.x),
          y: Math.round(r.y),
        });
        if (out.length >= max) break;
      }
      return out;
    }, limit)
    .catch(() => []);
}

/** Screenshot into output/facebook/logs, named for the job. Never fatal. */
export async function shot(page, name) {
  try {
    ensureDirs();
    const file = join(PATHS.logs, `${name}.png`);
    await page.screenshot({ path: file, fullPage: false });
    return file;
  } catch {
    return null;
  }
}

// ─── NAVIGATION ──────────────────────────────────────────────────────────────

/**
 * Tries each candidate URL until `detect(page)` reports the surface we need.
 *
 * Facebook has several composer entry points and which one a given account
 * gets depends on rollout, locale and whether the Page is in Business Suite at
 * all. Rather than betting on one, this walks the list and logs the winner, so
 * a UI change means "candidate 1 stopped matching" instead of a dead pipeline.
 */
const DETECT_TIMEOUT_MS = Number(process.env.FB_DETECT_TIMEOUT_MS || 120_000);

/** Rejects with "<what> did not finish within N s" if `promise` takes longer than `ms`. */
export function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish within ${Math.round(ms / 1000)} s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export async function gotoFirst(page, candidates, { detect, label = "surface", tag = "FACEBOOK" }) {
  const tried = [];

  for (const url of candidates.filter(Boolean)) {
    // A closed page makes every evaluate() return undefined and every
    // candidate fail in milliseconds — which reads as "no composer anywhere"
    // when the truth is that the tab died. Say the true thing.
    if (page.isClosed()) {
      throw new Error(
        "the browser tab this stage was using has closed (a hung Business Suite " +
        "navigation can kill it). Re-run the command — the browser itself is fine."
      );
    }

    log(tag, `Trying ${label}: ${url}`);
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: CONFIG.navTimeoutMs });
    } catch (err) {
      tried.push({ url, result: `navigation failed: ${err.message.split("\n")[0]}` });
      continue;
    }

    await sleep(4_000);

    // Every step below talks to the page, and a page call that never returns
    // used to stall the whole stage silently right after "Trying …" (seen
    // after a Reel publish, with nothing logged for minutes). Each step now
    // has a ceiling and a name, so a stall becomes "X did not finish" and the
    // next candidate is tried.
    const humanWaitMs = Number(process.env.FB_HUMAN_CHALLENGE_WAIT_MS || 300_000);
    let security;
    try {
      // Sit out the security interstitial BEFORE judging where we landed,
      // otherwise a perfectly good session reads as logged out.
      security = await withTimeout(
        waitForSecurityCheck(page, { tag }), 90_000 + humanWaitMs + 30_000, "the security-check probe"
      );
      await withTimeout(dismissOverlays(page), 45_000, "dismissing overlays");
    } catch (err) {
      tried.push({ url, result: err.message });
      warn(tag, `… not usable (${err.message} — the tab stopped responding)`);
      continue;
    }
    if (security.needsUser) throw new Error(security.why);

    // A redirect to login means the session is not usable at all — no point
    // walking the rest of the list.
    if (/\/login|\/checkpoint|\/recover/.test(page.url())) {
      throw new Error(
        `Facebook redirected to ${page.url()} — this browser profile is not logged in, ` +
        "or the session needs re-authenticating. Log in manually in this window and re-run."
      );
    }

    const verdict = await withTimeout(detect(page), DETECT_TIMEOUT_MS, `detecting the ${label}`)
      .catch((err) => ({ ok: false, why: err.message }));
    if (verdict?.ok) {
      log(tag, `✔ ${label} reached via ${url}${verdict.why ? ` (${verdict.why})` : ""}`);
      return { url, verdict, tried };
    }

    tried.push({ url, result: verdict?.why || "not detected" });
    log(tag, `… not usable (${verdict?.why || "not detected"})`);
  }

  const detail = tried.map((t) => `  ${t.url} → ${t.result}`).join("\n");
  throw new Error(`Could not reach the ${label}. Tried:\n${detail}`);
}

/**
 * Waits out Meta's "Running security checks" interstitial.
 *
 * Navigating to almost any Facebook surface can land on an Arkose MatchKey
 * check that says "you will be automatically redirected in a few seconds" and
 * then does exactly that. A fixed post-navigation sleep screenshots that page
 * and concludes the session is logged out — which is wrong, and the most
 * misleading failure this stage can produce.
 *
 * A REAL two-factor prompt lives at a similar URL but asks for input, so the
 * two are told apart by what the page is asking for, not by where it is.
 */
export async function waitForSecurityCheck(page, {
  timeoutMs = 90_000,
  tag = "FACEBOOK",
  // How long to hold while a PERSON clears a challenge that needs one.
  // The check itself is never automated: reCAPTCHA and 2FA exist to establish
  // that a human is present, so the only correct response is to wait for one.
  humanWaitMs = Number(process.env.FB_HUMAN_CHALLENGE_WAIT_MS || 300_000),
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let announced = false;
  let humanDeadline = null;

  for (;;) {
    const state = await page.evaluate(() => {
      const text = (document.body.innerText || "").slice(0, 3_000);
      const hasCodeInput = [...document.querySelectorAll("input")].some((i) => {
        const meta = `${i.name} ${i.id} ${i.getAttribute("aria-label") || ""} ${i.placeholder || ""}`.toLowerCase();
        return /code|otp|approval|token/.test(meta);
      });
      const captcha =
        document.querySelector('iframe[src*="recaptcha"], iframe[title*="recaptcha" i], .g-recaptcha') !== null ||
        /i'?m not a robot|recaptcha/i.test(text);
      return {
        url: location.href,
        transient: /running security checks|please wait while we verify|verifying your|redirected in a few seconds/i.test(text),
        captcha,
        needsInput:
          hasCodeInput ||
          /enter the (\d-digit )?code|check your (phone|email|authentication app)|try another way|approve (this )?login|two-factor/i.test(text),
      };
    }).catch(() => null);

    if (!state) return { cleared: false, why: "page went away during the security check" };

    // ── a challenge that requires a person ──
    if (state.captcha || state.needsInput) {
      if (humanWaitMs <= 0) {
        return {
          cleared: false,
          needsUser: true,
          why: state.captcha
            ? "Facebook is showing a reCAPTCHA — a person has to clear it"
            : "Facebook is asking for a two-factor code — a person has to enter it",
        };
      }

      if (humanDeadline === null) {
        humanDeadline = Date.now() + humanWaitMs;
        block([
          "",
          "  ┌──────────────────────────────────────────────────────────┐",
          state.captcha
            ? "  │  ACTION NEEDED: Facebook is showing an \"I'm not a robot\"  │"
            : "  │  ACTION NEEDED: Facebook wants a two-factor code          │",
          "  │  check in the browser window. Please clear it yourself.   │",
          "  │  This is deliberately NOT automated — it exists to prove  │",
          "  │  a human is present, and scripting it risks the account.  │",
          `  │  Holding for up to ${String(Math.round(humanWaitMs / 60_000)).padEnd(2)} minutes …                        │`,
          "  └──────────────────────────────────────────────────────────┘",
          "",
        ]);
      }

      if (Date.now() > humanDeadline) {
        return {
          cleared: false,
          needsUser: true,
          why: `challenge not cleared within ${Math.round(humanWaitMs / 60_000)} minutes`,
        };
      }

      await sleep(5_000);
      continue;
    }

    // A challenge that was showing has now gone.
    if (humanDeadline !== null) {
      ok(tag, "Challenge cleared — thanks, continuing.");
      humanDeadline = null;
    }

    if (!state.transient) return { cleared: true };

    if (!announced) {
      announced = true;
      log(tag, "Meta is running a security check — waiting for it to redirect …");
    }

    if (Date.now() > deadline) {
      return { cleared: false, why: `security check did not clear within ${Math.round(timeoutMs / 1000)}s` };
    }
    await sleep(3_000);
  }
}

/**
 * Clears the interstitials Facebook throws in front of an automated session.
 * Only known-safe labels are clicked — nothing that could publish, delete or
 * change a setting.
 */
export async function dismissOverlays(page) {
  // Strictly dismiss-only. "Continue" and "OK" are deliberately absent: they
  // advance wizards as often as they close notices, and this runs before the
  // composer is in a known state.
  const SAFE_LABELS = [
    "Allow all cookies", "Only allow essential cookies", "Accept all",
    "Not now", "Not Now", "Close", "Got it",
    "Dismiss", "Skip", "Maybe later", "Maybe Later",
  ];

  for (const label of SAFE_LABELS) {
    const btn = await firstVisible(
      page.locator(`[role="button"], button`).filter({ hasText: new RegExp(`^\\s*${label}\\s*$`) })
    );
    if (!btn) continue;
    await btn.click({ timeout: 5_000 }).catch(() => {});
    await sleep(1_200);
  }
}

// ─── PAGE VOICE ──────────────────────────────────────────────────────────────

const normalize = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Confirms the composer will post AS THE PAGE, not as the personal profile.
 *
 * This is the one check that hard-fails rather than warns. Everything else in
 * this stage is recoverable — a failed upload can be re-run, a bad caption can
 * be edited. A tech tip posted to someone's personal timeline as their own
 * status is not something a script gets to undo.
 *
 * The comparison strips all non-alphanumerics, so the URL slug "codewithkaran"
 * matches a display name of "Code With Karan".
 */
export async function verifyPageVoice(page, {
  pageName = CONFIG.pageName,
  pageId = CONFIG.pageId,
  pageAssetId = CONFIG.pageAssetId,
} = {}) {
  const wanted = normalize(pageName);

  if (!wanted && !pageId) {
    return {
      ok: false,
      why:
        "cannot confirm Page voice: neither FB_PAGE_NAME nor FB_PAGE_ID is set and " +
        "FB_PAGE_URL has no usable slug. Set FB_PAGE_NAME to the Page's display name.",
    };
  }

  // ONLY composer-scoped evidence is accepted.
  //
  // An earlier version searched the whole document for the Page name and for
  // the Page id in the markup. Both are present on facebook.com even when the
  // composer is in PERSONAL voice — the Page is listed in the left sidebar
  // shortcuts and its id appears in those links. That check passed while the
  // composer was set to the personal profile, and a Reel was published to the
  // wrong identity. Never widen this back out to page-level text.
  const evidence = await page.evaluate(() => {
    // 1. The home-feed composer placeholder names the ACTIVE identity:
    //    "What's on your mind, <Page or Person>?"
    let placeholder = null;
    for (const el of document.querySelectorAll("div,span,textarea,input")) {
      const t = (el.getAttribute?.("placeholder") || el.textContent || "").trim();
      if (/what'?s on your mind/i.test(t) && t.length < 90) {
        placeholder = t;
        break;
      }
    }

    // 2. Business Suite / Page composers expose an explicit audience control.
    let postingAs = null;
    for (const el of document.querySelectorAll('[aria-label], [role="combobox"], [role="button"]')) {
      const label = (el.getAttribute("aria-label") || "").trim();
      const text = (el.textContent || "").trim();
      if (/^(post to|posting as|sharing to|publish to)\b/i.test(label) && label.length < 120) {
        postingAs = label;
        break;
      }
      if (/^(post to|posting as|sharing to)\b/i.test(text) && text.length < 120) {
        postingAs = text;
        break;
      }
    }

    // Business Suite renders the audience as a LABEL and a separate dropdown
    // ("Post to" above, "Frontend Developers" inside a combobox below), so the
    // label element's own text never contains the Page name. Read the value
    // from the label's surrounding block instead — still composer-scoped.
    if (!postingAs) {
      for (const el of document.querySelectorAll("div,span,label,h2,h3")) {
        const t = (el.textContent || "").trim();
        if (!/^(post to|posting as|sharing to|publish to)$/i.test(t)) continue;
        let node = el;
        for (let up = 0; up < 4 && node; up++) {
          node = node.parentElement;
          if (!node) break;
          const block = (node.textContent || "").trim().replace(/\s+/g, " ");
          if (block.length > t.length && block.length < 160) {
            postingAs = block;
            break;
          }
        }
        if (postingAs) break;
      }
    }

    return { url: location.href, placeholder, postingAs };
  }).catch(() => ({ url: "", placeholder: null, postingAs: null }));

  // Business Suite carries the asset id in the URL — that IS composer scope.
  // It may be the public Page id OR Business Suite's own asset id for the
  // Page; both are configured, and neither is guessable from page text.
  for (const [id, kind] of [[pageId, "Page id"], [pageAssetId, "asset id"]]) {
    if (id && /[?&]asset_id=/.test(evidence.url) && evidence.url.includes(String(id))) {
      return { ok: true, why: `asset_id=${id} (${kind}) in the composer URL` };
    }
  }

  if (evidence.postingAs) {
    const matched = wanted && normalize(evidence.postingAs).includes(wanted);
    return matched
      ? { ok: true, why: `composer audience reads "${evidence.postingAs}"` }
      : { ok: false, why: `composer audience reads "${evidence.postingAs}" — not "${pageName}"` };
  }

  if (evidence.placeholder) {
    const matched = wanted && normalize(evidence.placeholder).includes(wanted);
    return matched
      ? { ok: true, why: `composer placeholder reads "${evidence.placeholder}"` }
      : {
          ok: false,
          why:
            `the composer is in PERSONAL voice — it reads "${evidence.placeholder}", not "${pageName}". ` +
            "Switch Facebook to the Page (profile menu \u2192 See all profiles \u2192 " +
            `${pageName}) and re-run.`,
        };
  }

  return {
    ok: false,
    why:
      `could not read the composer's active identity on ${evidence.url.slice(0, 70)} — ` +
      "refusing to post blind",
  };
}

/**
 * Switches facebook.com into Page voice via the account switcher.
 *
 * Safe to attempt because verifyPageVoice() is re-run afterwards and is the
 * thing that actually authorises a publish: if the switch does not land, the
 * publish is refused rather than sent as the wrong identity.
 */
export async function switchToPageVoice(page, { pageName = CONFIG.pageName, tag = "FACEBOOK" } = {}) {
  if (!pageName) return { ok: false, why: "FB_PAGE_NAME is not set" };

  const already = await verifyPageVoice(page, { pageName });
  if (already.ok) return already;

  log(tag, `Composer is not in Page voice — switching to "${pageName}" …`);

  const settle = async () => {
    await sleep(7_000);
    await page.goto("https://www.facebook.com/", { waitUntil: "domcontentloaded", timeout: CONFIG.navTimeoutMs }).catch(() => {});
    await sleep(6_000);
    return verifyPageVoice(page, { pageName });
  };

  // ── Strategy 1: the sidebar prompt "Switch into <Page>'s Page" ──
  // Present on the Page's own view and the least ambiguous control there is.
  const sidebarSwitch = await firstVisible(
    page.locator('[role="button"], button').filter({ hasText: /^\s*Switch\s*$/i })
  );
  if (sidebarSwitch) {
    log(tag, 'Using the sidebar "Switch" button …');
    await sidebarSwitch.click({ timeout: 10_000 }).catch(() => {});
    const after = await settle();
    if (after.ok) {
      ok(tag, `Switched to Page voice — ${after.why}.`);
      return after;
    }
  }

  // ── Strategy 2: the account menu, then the row named after the Page ──
  const triggers = [
    '[aria-label="Your profile"]',
    '[aria-label="Account"]',
    '[aria-label="Account Controls and Settings"]',
    'div[role="button"][aria-haspopup="menu"]',
  ];

  let opened = false;
  for (const sel of triggers) {
    const trigger = await firstVisible(page.locator(sel));
    if (!trigger) continue;
    await trigger.click({ timeout: 10_000 }).catch(() => {});
    await sleep(4_000);
    // The switcher lists profiles; "See all profiles" is its tell.
    const isOpen = await page.evaluate(() =>
      /see all profiles|log out/i.test((document.body.innerText || ""))
    ).catch(() => false);
    if (isOpen) {
      opened = true;
      log(tag, `Opened the account menu via ${sel}`);
      break;
    }
  }

  if (!opened) return { ok: false, why: "could not open the account switcher menu" };

  // Search INSIDE THE OPEN MENU ONLY.
  //
  // Searching the whole document matched the left sidebar's shortcut link of
  // the same name, which merely navigates to the Page instead of switching
  // identity — so the publish then proceeded in personal voice. The switcher
  // row and the shortcut link are indistinguishable by text; only scope
  // separates them.
  const escaped = pageName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exact = new RegExp(`^\\s*${escaped}\\s*$`, "i");

  const menuScopes = [
    page.locator('div[role="menu"]').last(),
    page.locator('div[role="dialog"]').last(),
    page.locator('[aria-label*="rofile" i][role="navigation"]').last(),
  ];

  const rowCandidates = [];
  for (const scope of menuScopes) {
    if (!(await scope.count().catch(() => 0))) continue;
    rowCandidates.push(
      scope.getByRole("menuitem", { name: exact }),
      scope.getByRole("button", { name: exact }),
      scope.getByRole("link", { name: exact }),
      scope.locator('[role="menuitem"], [role="button"], a[role="link"], span')
        .filter({ hasText: exact })
    );
  }

  if (rowCandidates.length === 0) {
    await shot(page, "page-voice-no-menu-scope");
    return { ok: false, why: "the account menu opened but no menu/dialog container could be scoped" };
  }

  for (const locator of rowCandidates) {
    const row = await firstVisible(locator);
    if (!row) continue;
    log(tag, `Clicking the "${pageName}" profile row …`);
    await row.click({ timeout: 10_000 }).catch(() => {});
    const after = await settle();
    if (after.ok) {
      ok(tag, `Switched to Page voice — ${after.why}.`);
      return after;
    }
    break;
  }

  // Nothing matched — record what the menu actually offered, so the next fix
  // is based on evidence instead of another guess.
  const menuItems = await page.evaluate(() =>
    [...document.querySelectorAll('[role="menuitem"], [role="button"], a[role="link"]')]
      .map((el) => (el.innerText || el.getAttribute("aria-label") || "").trim().replace(/\s+/g, " "))
      .filter((t) => t && t.length < 60)
      .slice(0, 30)
  ).catch(() => []);

  await shot(page, "page-voice-switch-failed");
  await page.keyboard.press("Escape").catch(() => {});

  return {
    ok: false,
    why: `"${pageName}" not found in the switcher. Menu offered: ${JSON.stringify(menuItems)}`,
  };
}

// ─── FILE ATTACHMENT ─────────────────────────────────────────────────────────

const KIND_PATTERNS = {
  video: /video|mp4|quicktime/i,
  image: /image|png|jpe?g|webp/i,
};

/**
 * Picks the file input that accepts the media kind we are uploading. Facebook
 * renders several hidden inputs per composer (photo, video, attachment), and
 * feeding a video to the photo input fails in a way that looks like a hang.
 */
async function findFileInput(page, kind) {
  // LIVE DIALOG FIRST. The home feed keeps its own photo input in the page
  // behind the "Create post" dialog, and it comes first in document order.
  // Feeding the image to that one does nothing to the open dialog — the tip
  // went out as a text-only post while the log said "Image attached (direct)".
  const scopes = [
    page.locator('div[role="dialog"]:has([contenteditable="true"])').last().locator('input[type="file"]'),
    page.locator('input[type="file"]'),
  ];

  let fallback = null;
  for (const inputs of scopes) {
    const n = await inputs.count().catch(() => 0);
    for (let i = 0; i < n; i++) {
      const el = inputs.nth(i);
      const accept = (await el.getAttribute("accept").catch(() => "")) || "";
      if (KIND_PATTERNS[kind]?.test(accept)) return { input: el, accept };
      if (!accept && !fallback) fallback = { input: el, accept: "(no accept attribute)" };
    }
  }
  return fallback;
}

/**
 * Attaches a local file to whatever composer is open.
 *
 * Two routes, because Facebook uses both: a hidden input already in the DOM
 * (setInputFiles works on hidden inputs), or a button that opens a native file
 * chooser (intercepted via the filechooser event).
 */
export async function attachFile(page, filePath, { kind = "video", triggerLabels = [], tag = "FACEBOOK" } = {}) {
  const direct = await findFileInput(page, kind);
  if (direct) {
    log(tag, `Attaching ${kind} via file input ${direct.accept}`);
    await direct.input.setInputFiles(filePath);
    return "direct";
  }

  for (const label of triggerLabels) {
    const trigger = await firstVisible(
      page.locator(`[role="button"], button, [aria-label]`).filter({ hasText: new RegExp(label, "i") })
    );
    if (!trigger) continue;

    log(tag, `No file input yet — clicking "${label}" to summon one …`);
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 15_000 }).catch(() => null),
      trigger.click({ timeout: 10_000 }).catch(() => {}),
    ]);

    if (chooser) {
      await chooser.setFiles(filePath);
      return "filechooser";
    }

    // The click may simply have revealed a hidden input instead.
    await sleep(2_000);
    const revealed = await findFileInput(page, kind);
    if (revealed) {
      log(tag, `Attaching ${kind} via revealed input ${revealed.accept}`);
      await revealed.input.setInputFiles(filePath);
      return "direct-after-click";
    }
  }

  throw new Error(
    `No usable file input for a ${kind} upload. Tried trigger labels: ${triggerLabels.join(", ") || "(none)"}`
  );
}

// ─── TEXT ENTRY ──────────────────────────────────────────────────────────────

/** Locates the caption box: a Lexical/Draft contenteditable, never a textarea. */
export async function findComposerTextbox(page) {
  const candidates = [
    page.locator('div[role="textbox"][contenteditable="true"]'),
    page.locator('[contenteditable="true"]'),
    page.locator("textarea"),
  ];
  for (const locator of candidates) {
    const el = await firstVisible(locator);
    if (el) return el;
  }
  return null;
}

/**
 * Types a multi-line caption into a contenteditable.
 *
 * fill() is unreliable on Lexical (React's controlled state does not see the
 * change), so text goes in through insertText, which dispatches the same input
 * event a real keystroke does. Whole-string insert is tried first; if the
 * editor swallows the newlines, it falls back to line-by-line with explicit
 * Shift+Enter breaks.
 */
export async function typeCaption(page, textbox, caption, { tag = "FACEBOOK" } = {}) {
  const rendered = async () => ((await textbox.innerText().catch(() => "")) || "").trim();

  // 1. fill() FIRST.
  //
  // Once media is attached, Facebook floats an overlay across the composer and
  // the caption box stops receiving pointer events — click() and even a DOM
  // focus() + insertText both produced zero characters. fill() does not
  // hit-test; it only needs the element visible and editable, so it lands
  // where clicking cannot.
  try {
    await textbox.fill(caption, { timeout: 15_000 });
    await sleep(1_200);
    const viaFill = await rendered();
    if (viaFill.length >= caption.length * 0.5) {
      log(tag, `Caption entered via fill (${viaFill.length} chars, ${viaFill.split("\n").length} lines).`);
      return viaFill;
    }
    log(tag, `fill() left ${viaFill.length}/${caption.length} chars — trying keyboard entry.`);
  } catch (err) {
    log(tag, `fill() failed (${err.message.split("\n")[0].slice(0, 60)}) — trying keyboard entry.`);
  }

  // 2. Click (forced if need be) and type.
  try {
    await textbox.click({ timeout: 8_000 });
  } catch (firstErr) {
    try {
      await textbox.click({ timeout: 6_000, force: true });
    } catch (err) {
      warn(tag, `Caption click failed (${err.message.split("\n")[0].slice(0, 60)}) — focusing it directly.`);
      await textbox.evaluate((el) => {
        el.scrollIntoView({ block: "center" });
        el.focus();
        if (typeof el.click === "function") el.click();
      }).catch(() => {});
      await sleep(800);
    }
  }

  await pace(CONFIG.paceMs / 2);

  const existing = await rendered();
  if (existing.length > 0) {
    log(tag, `Clearing ${existing.length} chars already in the caption box …`);
    await page.keyboard.press("Control+A").catch(() => {});
    await page.keyboard.press("Delete").catch(() => {});
    await sleep(600);
  }

  await page.keyboard.insertText(caption);
  await sleep(1_500);

  let final = await rendered();

  // 3. Line by line, for editors that swallow newlines in a single insert.
  if (final.length < caption.length * 0.5) {
    warn(tag, `Caption came out as ${final.length}/${caption.length} chars — retyping line by line …`);
    await page.keyboard.press("Control+A").catch(() => {});
    await page.keyboard.press("Delete").catch(() => {});
    await sleep(600);

    const lines = caption.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]) await page.keyboard.insertText(lines[i]);
      if (i < lines.length - 1) await page.keyboard.press("Shift+Enter");
      await sleep(90);
    }
    await sleep(1_200);
    final = await rendered();
  }

  if (final.length === 0) {
    throw new Error("Caption box is still empty after fill, click-and-type and line-by-line entry");
  }

  log(tag, `Caption entered (${final.length} chars, ${final.split("\n").length} lines).`);
  return final;
}

/**
 * The caption box of the LIVE composer.
 *
 * Attaching media makes Facebook mount a NEW composer dialog and leave the OLD
 * one in the DOM. Both contain a caption box with the same placeholder, so
 * document.querySelector() returns the STALE one — text typed there never
 * reaches the post, which is how an image published with no caption while the
 * log happily reported "Caption verified (369 chars)".
 *
 * The live dialog is the last one mounted, so that is what this targets.
 */
export function composerCaptionBox(page) {
  return page
    .locator('div[role="dialog"]:has([contenteditable="true"])')
    .last()
    .locator('div[role="textbox"][contenteditable="true"], [contenteditable="true"]')
    .first();
}

/**
 * Is there real text in the LIVE composer's caption box?
 *
 * Facebook renders aria-placeholder only while the box is empty, so the
 * placeholder is a more honest emptiness signal than innerText.
 */
export async function captionState(page) {
  const box = composerCaptionBox(page);
  if ((await box.count().catch(() => 0)) === 0) {
    return { found: false, empty: true, chars: 0 };
  }
  return box.evaluate((el) => {
    const text = (el.innerText || "").trim();
    const showsPlaceholder = el.hasAttribute("aria-placeholder") && text.length === 0;
    return { found: true, empty: text.length === 0 || showsPlaceholder, chars: text.length };
  }).catch(() => ({ found: false, empty: true, chars: 0 }));
}

// ─── UPLOAD PROGRESS ───// ─── UPLOAD PROGRESS ─────────────────────────────────────────────────────────

/**
 * Waits for an attached upload to finish.
 *
 * There is no reliable progress element to watch, so this uses the signals
 * that do hold: a <video>/<img> preview appearing, the visible disappearance
 * of "Uploading"/"Processing" text, and a publish control becoming enabled.
 */
export async function waitForUploadReady(page, {
  kind = "video",
  timeoutMs = CONFIG.uploadTimeoutMs,
  tag = "FACEBOOK",
  fileName = null,
  dimensions = null,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  // Facebook draws its own composer icons as data:image/svg+xml <img>s, so a
  // bare img[src^="data:"] matched before any upload had happened and the
  // "preview" check passed instantly. Real media previews are raster.
  const imageSelector = 'img[src^="blob:"], img[src^="data:image/"]:not([src^="data:image/svg"])';
  const previewSelector = kind === "video" ? "video, video source" : imageSelector;
  let sawPreview = false;
  let lastReport = 0;
  // A bare "%" that never changes is not upload progress. Scanning the
  // whole page body matched an unrelated "40%" (feed/UI behind the
  // composer) on every poll, so this loop burned the full 300s/120s
  // timeout on uploads the composer had accepted within seconds —
  // indistinguishable from a hang. Scoped to the live dialog below,
  // and a bare percentage unchanged for this long (with a preview
  // already shown) is treated as stale, not busy.
  const STALE_PCT_MS = 45_000;
  let lastBusy = null;
  let busySince = Date.now();

  while (Date.now() < deadline) {
    const state = await page.evaluate(({ sel, imageSel, kind, fileName, dimensions }) => {
      const text = (document.body.innerText || "");

      // Image previews are judged inside the LIVE composer dialog only — the
      // home feed behind it is full of images that are not our upload.
      const live = [...document.querySelectorAll('div[role="dialog"]')]
        .filter((d) => d.querySelector('[contenteditable="true"]'))
        .pop();
      const root = kind === "image" && live ? live : document;

      // Busy/all-clear text is judged inside the LIVE composer dialog
      // when there is one. The page body behind it (home feed) contains
      // its own percentages and status words that never move.
      const scopeText = live ? (live.innerText || "") : text;

      // A bare percentage is only evidence of work in progress while it is
      // BELOW 100. Treating the "100%" that the composer leaves on screen as
      // "still uploading" is how a finished upload burns the whole timeout.
      const pct = /(\d{1,3})\s*%/.exec(scopeText);
      const word = /\b(uploading|processing|preparing|please wait)\b/i.exec(scopeText);
      const busy = word ? word[0] : (pct && Number(pct[1]) < 100 ? pct[0] : null);

      // Facebook's own all-clear, which is more reliable than absence of noise.
      const done = /safe to publish|no copyright issues|upload complete|100\s*%/i.test(scopeText);

      // The Reels composer renders its preview in a way that a bare
      // document.querySelector("video") does not always see, so "did the
      // upload take" is judged on several independent signals instead of one
      // element: the composer echoing the file name, the detected dimensions,
      // Facebook's own copyright all-clear, or a thumbnail.
      const nameHit = fileName ? text.includes(fileName) : false;
      const dimHit = dimensions ? new RegExp(dimensions, "i").test(text) : false;
      const thumb = root.querySelector(imageSel) !== null;
      const media = root.querySelector(sel) !== null;

      return {
        preview: media || nameHit || dimHit || done || thumb,
        via: media ? "media element"
           : nameHit ? "file name echoed"
           : dimHit ? "dimensions shown"
           : done ? "composer all-clear"
           : thumb ? "thumbnail" : null,
        busy: busy ? busy.slice(0, 40) : null,
        busyWord: Boolean(word),
        done,
      };
    }, { sel: previewSelector, imageSel: imageSelector, kind, fileName, dimensions })
      .catch(() => ({ preview: false, via: null, busy: null, busyWord: false, done: false }));

    if (state.preview && !sawPreview) {
      sawPreview = true;
      log(tag, `Upload accepted by the composer (${state.via || "preview"}).`);
    }

    if (sawPreview && !state.busy) {
      log(tag, state.done ? "Upload complete — composer reports the video is ready." : "Upload/processing indicators cleared.");
      return { ready: true, sawPreview };
    }

    // Stale bare percentage: preview is in, no uploading/processing
    // wording, and the exact same "%" text for 45s. Real uploads move
    // (or say "uploading"); an invariant % is page furniture, and
    // waiting it out only burns the timeout. The caller's caption /
    // publish-control gating still decides when it is safe to post.
    if (state.busy && !state.busyWord) {
      if (state.busy !== lastBusy) {
        lastBusy = state.busy;
        busySince = Date.now();
      } else if (sawPreview && Date.now() - busySince > STALE_PCT_MS) {
        log(tag, `Progress text stuck at "${state.busy}" for ${Math.round(STALE_PCT_MS / 1000)}s with a preview shown — treating it as stale, not an upload in progress.`);
        return { ready: true, sawPreview };
      }
    } else {
      lastBusy = state.busy;
      busySince = Date.now();
    }

    if (Date.now() - lastReport > 20_000) {
      lastReport = Date.now();
      const left = Math.round((deadline - Date.now()) / 1000);
      log(tag, `Waiting for upload … ${state.busy ? `("${state.busy}")` : "(no progress text)"} ${left}s left`);
    }

    await sleep(3_000);
  }

  warn(tag, `Upload did not visibly finish within ${Math.round(timeoutMs / 1000)}s.`);
  return { ready: false, sawPreview };
}

/**
 * Clicks a control, falling back to a direct DOM click when Playwright judges
 * it unactionable. Facebook floats tooltips and banners over its own action
 * bar, which makes a perfectly real button time out after 30s.
 */
export async function clickControl(control, { timeout = 30_000, tag = "FACEBOOK", label = "control" } = {}) {
  try {
    await control.click({ timeout });
    return "click";
  } catch (err) {
    warn(tag, `Normal click on "${label}" failed (${err.message.split("\n")[0]}) — trying a direct DOM click.`);
    await control.evaluate((el) => el.click()).catch(() => {
      throw err; // surface the original failure, not the fallback's
    });
    return "dom-click";
  }
}

/**
 * Finds the control that actually publishes. Returned, never clicked — the
 * caller decides, because in a dry run this must not be pressed.
 */
export async function findPublishControl(page, { labels, excludeLabels = [], preferBottom = true } = {}) {
  for (const label of labels) {
    const matches = page.locator('[role="button"], button, [type="submit"]')
      .filter({ hasText: new RegExp(`^\\s*${label}\\s*$`, "i") });

    const n = await matches.count().catch(() => 0);
    const candidates = [];

    for (let i = 0; i < n; i++) {
      const el = matches.nth(i);
      if (!(await el.isVisible().catch(() => false))) continue;

      const text = ((await el.innerText().catch(() => "")) || "").trim();
      if (excludeLabels.some((x) => new RegExp(x, "i").test(text))) continue;

      // The Reels composer is a Create -> Edit -> Share wizard whose STEP
      // INDICATORS carry the same words as its action buttons. Clicking the
      // "Share" step tab looks like publishing and is not, so anything that
      // is a tab, or lives in a tablist, or exposes a selected state, is
      // never treated as an action control.
      const isStepIndicator = await el.evaluate((node) => {
        const role = node.getAttribute("role");
        if (role === "tab" || role === "radio") return true;
        if (node.hasAttribute("aria-selected")) return true;
        // The Reels composer renders its Create/Edit/Share step bar as
        // role="button" divs inside a list of listitems — not as tabs. Probing
        // the live DOM is the only way this was ever going to be known:
        //   {"text":"Share","role":"button","parentRoles":"listitem>list>div>div","y":60}
        //   {"text":"Next", "role":"button","parentRoles":"none>div>div>div",     "y":827}
        // Being inside a listitem is what separates navigation from action.
        return Boolean(node.closest('[role="tablist"], [role="radiogroup"], [role="listitem"], li'));
      }).catch(() => false);
      if (isStepIndicator) continue;

      const disabled =
        (await el.getAttribute("aria-disabled").catch(() => null)) === "true" ||
        (await el.isDisabled().catch(() => false));

      const box = await el.boundingBox().catch(() => null);
      if (!box || box.width === 0) continue;

      candidates.push({ control: el, label: text || label, disabled, y: box.y, x: box.x });
    }

    if (candidates.length === 0) continue;

    // The real action button sits in the composer's bottom bar; step chrome
    // sits at the top. Enabled beats disabled, then lowest on screen wins.
    candidates.sort((a, b) =>
      (a.disabled === b.disabled ? 0 : a.disabled ? 1 : -1) ||
      (preferBottom ? b.y - a.y : a.y - b.y)
    );
    return candidates[0];
  }
  return null;
}

/**
 * Finds an already-open tab for `url`'s host, or opens one.
 *
 * The pipeline used to call newPage() for every service, so a machine left
 * running collected a fresh set of tabs on each run even though the right
 * page was already sitting there. Matching on host (not full URL) is
 * deliberate: capcut.com/editor and capcut.com/editor?scenario=custom are the
 * same tab for our purposes.
 *
 * `opened` tells the caller whether it created the tab, so cleanup only closes
 * tabs the run is responsible for and never one of the user's own.
 */
export async function reuseOrOpen(ctx, url) {
  let host = null;
  try { host = new URL(url).hostname.replace(/^www\./, ""); } catch { /* not a URL */ }

  if (host) {
    for (const candidate of ctx.pages()) {
      if (candidate.isClosed()) continue;
      let other;
      try { other = new URL(candidate.url()).hostname.replace(/^www\./, ""); } catch { continue; }
      if (other === host || other.endsWith(`.${host}`) || host.endsWith(`.${other}`)) {
        return { page: candidate, opened: false };
      }
    }
  }

  return { page: await ctx.newPage(), opened: true };
}
