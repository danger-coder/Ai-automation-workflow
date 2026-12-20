/**
 * fb/google.mjs
 * ─────────────────────────────────────────────────────────────
 * Shared "Continue with Google" plumbing.
 *
 * Every service in this pipeline except Facebook authenticates through Google,
 * and the automation profile holds a live Google session. So a signed-out
 * service does not need credentials — it needs its OAuth button clicked and
 * the account chosen. That is a plain UI flow, not a security control, and it
 * is what makes unattended runs possible.
 *
 * NOTE: this handles ordinary account selection and consent only. If Google
 * itself demands a password, a 2FA code, or a CAPTCHA, that is a human check
 * and the helpers stop and say so.
 * ─────────────────────────────────────────────────────────────
 */

import { log, warn, ok, sleep } from "./log.mjs";

const PREFERRED_EMAIL = process.env.FLOW_GOOGLE_EMAIL || "";

/** Does this page want a human (password / 2FA / captcha)? */
async function needsHuman(page) {
  return page.evaluate(() => {
    const text = (document.body.innerText || "").slice(0, 2_000);
    const pw = document.querySelector('input[type="password"]') !== null;
    const captcha = document.querySelector('iframe[src*="recaptcha"], .g-recaptcha') !== null;
    return {
      needed: pw || captcha || /enter your password|2-step verification|verify it'?s you|couldn'?t sign you in/i.test(text),
      reason: pw ? "password required"
            : captcha ? "captcha shown"
            : /2-step|verify it'?s you/i.test(text) ? "2-step verification"
            : /couldn'?t sign you in/i.test(text) ? "Google refused the sign-in"
            : null,
    };
  }).catch(() => ({ needed: false, reason: null }));
}

/**
 * Drives Google's "Choose an account" → consent flow to completion.
 * Works on a popup or a full-page redirect.
 */
export async function completeGoogleOAuth(target, { tag = "AUTH" } = {}) {
  await target.waitForLoadState("domcontentloaded").catch(() => {});
  await sleep(3_000);

  for (let round = 1; round <= 6; round++) {
    if (target.isClosed?.()) {
      log(tag, "OAuth window closed — handshake complete.");
      return { ok: true };
    }

    const human = await needsHuman(target);
    if (human.needed) {
      return { ok: false, needsUser: true, why: `Google needs a person: ${human.reason}` };
    }

    // Account chooser row.
    const rows = PREFERRED_EMAIL
      ? target.locator(`[data-identifier="${PREFERRED_EMAIL}"], li:has-text("${PREFERRED_EMAIL}"), div:has-text("${PREFERRED_EMAIL}")`)
      : target.locator('[data-identifier], li[class*="account"], div[role="link"]:has-text("@")');

    const row = rows.first();
    if (await row.isVisible().catch(() => false)) {
      const label = ((await row.innerText().catch(() => "")) || "").split("\n")[0].slice(0, 44);
      log(tag, `Choosing Google account "${label}" …`);
      await row.click({ timeout: 10_000 }).catch(() => {});
      await sleep(4_000);
      continue;
    }

    // Consent / continue screens.
    const confirm = target
      .locator('button, [role="button"]')
      .filter({ hasText: /^\s*(Continue|Allow|Confirm|Next|Sign in)\s*$/i })
      .first();

    if (await confirm.isVisible().catch(() => false)) {
      log(tag, "Confirming the OAuth screen …");
      await confirm.click({ timeout: 10_000 }).catch(() => {});
      await sleep(4_000);
      continue;
    }

    // Nothing left to press — let it finish on its own.
    if (target.waitForEvent) {
      await target.waitForEvent("close", { timeout: 15_000 }).catch(() => {});
      if (target.isClosed?.()) return { ok: true };
    }
    return { ok: true, note: "no further OAuth controls — assuming complete" };
  }

  return { ok: false, why: "OAuth flow did not finish within 6 rounds" };
}

/**
 * Signs a service in through Google.
 *
 * `triggers` are the labels to click, in order — some services need two hops
 * ("Log in", then "Continue with Google"). `doneCheck` runs in the page and
 * decides whether the service is actually usable afterwards.
 */
export async function signInWithGoogle(page, {
  triggers = [/continue with google/i, /sign in with google/i],
  doneCheck,
  tag = "AUTH",
  settleMs = 8_000,
  reloadUrl = null,
} = {}) {
  const attempted = [];

  for (const label of triggers) {
    // Take the first VISIBLE match, not simply the first match. These pages
    // keep hidden duplicates of their auth buttons (ChatGPT renders "Log in"
    // five times), and .first() resolving to a hidden copy made the whole
    // sign-in attempt give up with "no control found".
    const matches = page
      // CapCut renders its OAuth buttons as plain <div class="lv_google_sign_in_btn…">
      // with no role, so a role-based selector alone silently found nothing and
      // reported "no Google sign-in control found" on an account that was in
      // fact remembered and one click from signed in.
      .locator(
        'button, [role="button"], a, div[role="link"], ' +
        '[class*="sign_in" i], [class*="signin" i], [class*="login" i]'
      )
      .filter({ hasText: label });

    let control = null;
    const n = await matches.count().catch(() => 0);
    for (let i = 0; i < n; i++) {
      const candidate = matches.nth(i);
      if (!(await candidate.isVisible().catch(() => false))) continue;
      const box = await candidate.boundingBox().catch(() => null);
      if (box && box.width > 0 && box.height > 0) {
        control = candidate;
        break;
      }
    }

    if (!control) continue;

    const text = ((await control.innerText().catch(() => "")) || "").trim().slice(0, 40);
    log(tag, `Clicking "${text || label}" …`);

    const [popup] = await Promise.all([
      page.context().waitForEvent("page", { timeout: 12_000 }).catch(() => null),
      control.click({ timeout: 15_000 }).catch(() => {}),
    ]);

    if (popup) {
      const res = await completeGoogleOAuth(popup, { tag });
      if (res.needsUser) return res;
    } else {
      // Same-tab redirect into accounts.google.com.
      await sleep(5_000);
      if (/accounts\.google\.com/.test(page.url())) {
        const res = await completeGoogleOAuth(page, { tag });
        if (res.needsUser) return res;
      }
    }

    await sleep(settleMs);

    // Do NOT reload while sitting on an auth page. The next hop's control
    // ("Continue with Google") lives on that page; navigating back to the
    // service first throws the login flow away mid-handshake.
    const onAuthPage = /accounts\.google\.com|auth\.openai\.com|\/login|\/signin|oauth/i.test(page.url());
    if (reloadUrl && !onAuthPage) {
      await page.goto(reloadUrl, { waitUntil: "domcontentloaded", timeout: 90_000 }).catch(() => {});
      await sleep(settleMs);
    } else if (onAuthPage) {
      log(tag, `On an auth page (${page.url().split("?")[0].slice(0, 60)}) — continuing the flow there.`);
    }

    attempted.push(text || String(label));

    if (doneCheck) {
      for (let i = 0; i < 8; i++) {
        if (await page.evaluate(doneCheck).catch(() => false)) {
          ok(tag, "Signed in.");
          return { ok: true };
        }
        await sleep(3_000);
      }
      // Multi-hop login: ChatGPT needs "Log in" and THEN "Continue with
      // Google" on the auth page that follows. Returning after the first
      // click reported failure while the flow was only half done.
      log(tag, `Still signed out after "${text || label}" — looking for the next control …`);
      continue;
    }

    return { ok: true };
  }

  return {
    ok: false,
    why: attempted.length
      ? `clicked ${JSON.stringify(attempted)} but the service still reads as signed out`
      : `no Google sign-in control found (tried ${triggers.length} label(s))`,
  };
}
