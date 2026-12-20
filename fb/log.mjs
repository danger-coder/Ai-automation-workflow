/**
 * fb/log.mjs
 * ─────────────────────────────────────────────────────────────
 * Logging for the Facebook stage. Same visual format as the parent pipeline
 * ("[timestamp] message") so a full run reads as one continuous log, with two
 * additions: every line is redacted before it goes anywhere, and lines are
 * mirrored into output/facebook/logs/<job-id>.log.
 * ─────────────────────────────────────────────────────────────
 */

import { appendFileSync } from "fs";
import { join } from "path";
import { redact, PATHS, ensureDirs } from "./config.mjs";

let logFile = null;

/** Starts mirroring output to output/facebook/logs/<jobId>.log. */
export function openLogFile(jobId) {
  try {
    ensureDirs();
    logFile = join(PATHS.logs, `${jobId}.log`);
    appendFileSync(logFile, `\n===== ${jobId} — ${new Date().toISOString()} =====\n`, "utf8");
  } catch {
    logFile = null; // Never let a logging problem stop a publish.
  }
  return logFile;
}

export function closeLogFile() {
  logFile = null;
}

function emit(line) {
  const safe = redact(line);
  console.log(safe);
  if (logFile) {
    try {
      appendFileSync(logFile, safe + "\n", "utf8");
    } catch {
      /* non-fatal */
    }
  }
}

/**
 * log("FACEBOOK", "Reel upload started")  →  [2026-08-31T…] [FACEBOOK] Reel upload started
 * The tag set matches the log style asked for: VIDEO / FACEBOOK / TIP / FLOW / JOB.
 */
export function log(tag, msg) {
  emit(`[${new Date().toISOString()}] [${tag}] ${msg}`);
}

export const warn = (tag, msg) => log(tag, `⚠ ${msg}`);
export const ok   = (tag, msg) => log(tag, `✔ ${msg}`);
export const fail = (tag, msg) => log(tag, `✖ ${msg}`);

/** Bound logger so modules do not repeat their own tag on every call. */
export function tagged(tag) {
  return {
    log: (m) => log(tag, m),
    warn: (m) => warn(tag, m),
    ok: (m) => ok(tag, m),
    fail: (m) => fail(tag, m),
  };
}

/** Prints a block of plain lines (summaries, dry-run previews) verbatim. */
export function block(lines) {
  for (const line of Array.isArray(lines) ? lines : String(lines).split("\n")) {
    emit(redact(line));
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Randomised pause. Facebook's composer is a React app that reacts to input
 * events; hammering it at machine speed both breaks the UI's own state
 * transitions and looks exactly like what it is. Jitter costs nothing here.
 */
export function pace(baseMs) {
  const base = baseMs ?? 1_400;
  return sleep(Math.round(base * (0.75 + Math.random() * 0.7)));
}

/**
 * Exponential backoff with jitter and a hard attempt cap.
 *
 * `retryable(err)` decides whether a failure is worth another go — the caller
 * always owns that decision, because some operations here (a Publish click)
 * must never be retried automatically.
 */
export async function withRetry(fn, opts = {}) {
  const {
    attempts = 3,
    baseMs = 2_000,
    maxMs = 30_000,
    label = "operation",
    tag = "FACEBOOK",
    retryable = () => true,
  } = opts;

  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      const canRetry = attempt < attempts && retryable(err);
      const detail = redact(err?.message || String(err));

      if (!canRetry) {
        fail(tag, `${label} failed after ${attempt} attempt(s): ${detail}`);
        throw err;
      }

      const delay = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
      const jittered = Math.round(delay * (0.8 + Math.random() * 0.4));
      warn(tag, `${label} attempt ${attempt}/${attempts} failed: ${detail}`);
      log(tag, `Retrying ${label} in ${(jittered / 1000).toFixed(1)}s …`);
      await sleep(jittered);
    }
  }
  throw lastErr;
}
