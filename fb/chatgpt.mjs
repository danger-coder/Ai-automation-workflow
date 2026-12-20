/**
 * fb/chatgpt.mjs
 * ─────────────────────────────────────────────────────────────
 * The one place that knows ChatGPT's markup. STEP 1, the tip generator, the
 * login check and preflight all go through here, so the next redesign is a
 * one-file fix.
 *
 * 2026-10 redesign (measured live):
 *   - the composer lost id="prompt-textarea"; it is now a ProseMirror div
 *     with aria-label "Ask ChatGPT". Every check for the old id reported a
 *     signed-in account as "NOT logged in".
 *   - replies lost data-message-author-role. [data-conversation-role=
 *     "assistant"] now holds only the "ChatGPT said:" heading; the reply body
 *     is a separate [data-markdown-text-style="assistant-message"].
 *   - Send is button[aria-label="Send"] (no data-testid).
 * Old selectors stay in each list as fallbacks.
 * ─────────────────────────────────────────────────────────────
 */

import { sleep } from "./log.mjs";

export const COMPOSER_SELECTOR =
  '#prompt-textarea, .ProseMirror[contenteditable="true"], [contenteditable="true"][aria-label*="ChatGPT" i]';

const SEND_SELECTOR = '[data-testid="send-button"], button[aria-label="Send"], button[aria-label*="Send prompt" i]';
const STOP_SELECTOR = '[data-testid="stop-button"], button[aria-label*="Stop" i]';

// Reply bodies, most specific first. Each must match the reply TEXT only —
// a container that also holds the Copy / Retry toolbar pollutes the parse.
const REPLY_SELECTORS = [
  '[data-markdown-text-style="assistant-message"]',
  '[data-message-author-role="assistant"] .markdown',
  '[data-message-author-role="assistant"]',
  ".markdown",
];

/**
 * For page.evaluate(): true when the composer exists, i.e. signed in.
 * Self-contained on purpose — evaluate() cannot see module variables.
 */
export const composerPresent = () =>
  document.querySelector(
    '#prompt-textarea, .ProseMirror[contenteditable="true"], [contenteditable="true"][aria-label*="ChatGPT" i]'
  ) !== null;

export function composer(page) {
  return page.locator(COMPOSER_SELECTOR).first();
}

/** Reply bodies currently on the page: [count, text of the last]. */
async function replies(page) {
  return page.evaluate((sels) => {
    for (const sel of sels) {
      const els = document.querySelectorAll(sel);
      if (els.length > 0) return [els.length, els[els.length - 1].innerText || ""];
    }
    return [0, ""];
  }, REPLY_SELECTORS).catch(() => [0, ""]);
}

/**
 * Waits for the reply to finish and returns its text. Finished means: the stop
 * button (if any) is gone and the text has not changed for 3 polls.
 * Returns "" early when ChatGPT has stopped but the body stays empty for
 * `blankPolls` polls — see askChatGPT.
 */
async function waitForReply(page, { timeoutMs, pollMs, blankPolls, onLog }) {
  const finishBy = Date.now() + timeoutMs;
  let last = "";
  let stableFor = 0;
  let blankFor = 0;
  while (Date.now() < finishBy) {
    await sleep(pollMs);
    const [, text] = await replies(page);
    const streaming = await page.locator(STOP_SELECTOR).first().isVisible().catch(() => false);
    stableFor = text && text === last && !streaming ? stableFor + 1 : 0;
    blankFor = !text.trim() && !streaming ? blankFor + 1 : 0;
    last = text;
    if (stableFor >= 3) return last.trim();
    if (blankFor >= blankPolls) return "";
  }
  onLog(`Reply still changing after ${timeoutMs / 1000} s — using what is there.`);
  return last.trim();
}

/** Opens a fresh chat, sends `prompt` and waits until a reply body appears. */
async function sendPrompt(page, prompt, { composerTimeoutMs, startTimeoutMs, pollMs, onLog }) {
  await page.goto("https://chatgpt.com", { waitUntil: "domcontentloaded", timeout: 90_000 });

  const box = composer(page);
  await box.waitFor({ state: "visible", timeout: composerTimeoutMs });

  onLog("Filling the prompt …");
  await box.click();
  await box.fill(prompt);
  await sleep(800);

  const [before] = await replies(page);

  onLog("Submitting …");
  const send = page.locator(SEND_SELECTOR).first();
  if (await send.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false)) {
    await send.click();
  } else {
    // No recognisable Send button: Enter submits in ChatGPT's composer.
    await box.press("Enter");
  }

  onLog("Waiting for ChatGPT to start replying …");
  const startBy = Date.now() + startTimeoutMs;
  let count = before;
  while (count <= before && Date.now() < startBy) {
    await sleep(pollMs);
    [count] = await replies(page);
  }
  if (count <= before) throw new Error(`ChatGPT did not start a reply within ${startTimeoutMs / 1000} s`);
}

/**
 * Sends `prompt` in a fresh chat and returns ChatGPT's reply text.
 *
 * ChatGPT sometimes finishes a reply but never draws it: the toolbar shows,
 * the body stays empty (seen live 2026-12-16, same prompt rendered fine on
 * other tries). Waiting longer never helps, so a blank reply is reloaded
 * once, then asked once more in a new chat. "" means both asks stayed blank.
 */
export async function askChatGPT(page, prompt, {
  composerTimeoutMs = 30_000,
  startTimeoutMs = 60_000,
  finishTimeoutMs = 180_000,
  pollMs = 1_000,
  blankPolls = 10,
  onLog = () => {},
} = {}) {
  const wait = { timeoutMs: finishTimeoutMs, pollMs, blankPolls, onLog };

  for (let attempt = 1; attempt <= 2; attempt++) {
    await sendPrompt(page, prompt, { composerTimeoutMs, startTimeoutMs, pollMs, onLog });

    onLog("Reply started. Waiting for it to finish …");
    let text = await waitForReply(page, wait);
    if (text) return text;

    onLog("⚠ ChatGPT finished but the reply is blank — reloading the chat …");
    await page.reload({ waitUntil: "domcontentloaded", timeout: 90_000 });
    text = await waitForReply(page, wait);
    if (text) return text;

    if (attempt === 1) onLog("⚠ Still blank after the reload — asking again in a new chat …");
  }
  return "";
}
