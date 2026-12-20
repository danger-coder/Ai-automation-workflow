/**
 * fb/jobs.mjs
 * ─────────────────────────────────────────────────────────────
 * Job identity, state tracking and — the important part — duplicate
 * prevention across restarts.
 *
 * Because publishing goes through the browser rather than an API, there is no
 * server-side record to query ("have I already posted this?"). Local state is
 * therefore the only line of defence against a re-run posting the same Reel
 * twice, so it is written eagerly: every state transition hits disk before the
 * action it describes, not after.
 *
 * Follows the pattern the pipeline already uses for .topic-history.json —
 * plain JSON files, atomic writes, tolerant reads.
 * ─────────────────────────────────────────────────────────────
 */

import { createHash } from "crypto";
import {
  existsSync, readFileSync, writeFileSync, renameSync, createReadStream, readdirSync, statSync,
} from "fs";
import { join } from "path";
import { PATHS, CONFIG, ensureDirs, redact } from "./config.mjs";

// ─── STATES ──────────────────────────────────────────────────────────────────

export const REEL_STATE = {
  VIDEO_GENERATED: "VIDEO_GENERATED",
  VIDEO_VALIDATED: "VIDEO_VALIDATED",
  REEL_UPLOAD_STARTED: "REEL_UPLOAD_STARTED",
  REEL_UPLOAD_COMPLETED: "REEL_UPLOAD_COMPLETED",
  REEL_PUBLISHED: "REEL_PUBLISHED",
  REEL_FAILED: "REEL_FAILED",
  // Not in the original list, but browser publishing needs it: the Publish
  // click landed and no confirmation could be read back. Treated as "maybe
  // published", which means never auto-retried.
  REEL_PUBLISH_UNCONFIRMED: "REEL_PUBLISH_UNCONFIRMED",
  REEL_SKIPPED_DUPLICATE: "REEL_SKIPPED_DUPLICATE",
};

export const POST_STATE = {
  TIP_GENERATED: "TIP_GENERATED",
  IMAGE_PROMPT_GENERATED: "IMAGE_PROMPT_GENERATED",
  IMAGE_GENERATED: "IMAGE_GENERATED",
  IMAGE_VALIDATED: "IMAGE_VALIDATED",
  FACEBOOK_IMAGE_UPLOAD_STARTED: "FACEBOOK_IMAGE_UPLOAD_STARTED",
  FACEBOOK_IMAGE_UPLOAD_COMPLETED: "FACEBOOK_IMAGE_UPLOAD_COMPLETED",
  FACEBOOK_POST_PUBLISHED: "FACEBOOK_POST_PUBLISHED",
  FACEBOOK_POST_FAILED: "FACEBOOK_POST_FAILED",
  FACEBOOK_POST_UNCONFIRMED: "FACEBOOK_POST_UNCONFIRMED",
  FACEBOOK_POST_SKIPPED_DUPLICATE: "FACEBOOK_POST_SKIPPED_DUPLICATE",
};

// ─── JSON HELPERS ────────────────────────────────────────────────────────────

function readJson(file, fallback) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * Atomic write: a half-written published.json is worse than none at all,
 * because a truncated index reads as "never published" and re-posts.
 */
function writeJson(file, value) {
  ensureDirs();
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  renameSync(tmp, file);
}

// ─── VIDEO HASH ──────────────────────────────────────────────────────────────

/**
 * SHA-256 of the file, streamed. This is the duplicate-prevention key: the
 * same bytes can only ever be published once, no matter how the job is named
 * or how many times the pipeline restarts.
 */
export function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export const shortHash = (hash) => (hash || "").slice(0, 12);

// ─── JOB ID ──────────────────────────────────────────────────────────────────

const today = () => new Date().toISOString().slice(0, 10);

/**
 * Builds the next id of the form 2026-08-31-frontend-video-001, counting
 * existing job files for today so a second run on the same day does not
 * collide with the first.
 */
export function newJobId(slug = "frontend-video") {
  ensureDirs();
  const prefix = `${today()}-${slug}-`;
  let highest = 0;

  try {
    for (const name of readdirSync(PATHS.jobs)) {
      if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
      const n = Number(name.slice(prefix.length, -5));
      if (Number.isFinite(n) && n > highest) highest = n;
    }
  } catch {
    /* first run — directory may not exist yet */
  }

  return `${prefix}${String(highest + 1).padStart(3, "0")}`;
}

// ─── JOB RECORD ──────────────────────────────────────────────────────────────

/**
 * Field names are deliberately the SCREAMING_CASE ones from the spec, so the
 * saved JSON is directly readable against the requirements.
 */
export function createJob({ jobId, videoPath = null, videoTopic = null }) {
  return {
    JOB_ID: jobId,
    TIMESTAMP: new Date().toISOString(),
    DRY_RUN: CONFIG.dryRun,

    VIDEO_PATH: videoPath,
    VIDEO_HASH: null,
    VIDEO_TOPIC: videoTopic,
    VIDEO_CAPTION: null,
    VIDEO_PROBE: null,

    REEL_ID: null,
    REEL_URL: null,
    REEL_STATE: null,

    TIP_ID: null,
    TIP_TITLE: null,
    TIP_CONTENT: null,
    TIP_IMAGE_PROMPT: null,
    IMAGE_PATH: null,
    IMAGE_SOURCE: null,

    FACEBOOK_POST_ID: null,
    FACEBOOK_POST_URL: null,
    POST_STATE: null,

    STATUS: "STARTED",
    ERROR: null,
    STATES: [],
    FINISHED_AT: null,
  };
}

export const jobFile = (jobId) => join(PATHS.jobs, `${jobId}.json`);

export function saveJob(job) {
  try {
    writeJson(jobFile(job.JOB_ID), redact(job));
  } catch {
    /* a failed state write must not abort a publish already in flight */
  }
  return job;
}

export function loadJob(jobId) {
  return readJson(jobFile(jobId), null);
}

/**
 * Records a state transition and flushes immediately. Which side of the
 * transition gets written first matters: mark REEL_UPLOAD_STARTED *before*
 * clicking, so an interrupted run leaves evidence it was mid-flight.
 */
export function setState(job, state, extra = {}) {
  const entry = { state, at: new Date().toISOString() };
  if (extra.detail) entry.detail = String(extra.detail).slice(0, 500);
  job.STATES.push(entry);

  if (state in REEL_STATE) job.REEL_STATE = state;
  if (state in POST_STATE) job.POST_STATE = state;

  Object.assign(job, extra.fields || {});
  saveJob(job);
  return state;
}

export function finishJob(job, { status, error = null } = {}) {
  job.STATUS = status;
  job.ERROR = error ? redact(String(error)) : null;
  job.FINISHED_AT = new Date().toISOString();
  saveJob(job);
  return job;
}

// ─── PUBLISHED INDEX (duplicate prevention) ──────────────────────────────────

const readPublished = () => readJson(PATHS.publishedIndex, {});
const readTipPosts = () => readJson(PATHS.tipPostsIndex, {});

/**
 * Has this exact video already gone out? Keyed by content hash, so it survives
 * renames, re-encodes of the job record, and a wiped jobs directory.
 *
 * UNCONFIRMED counts as published on purpose. If a Publish click succeeded but
 * verification failed, the post very likely exists; re-publishing "just in
 * case" is the one failure mode with no undo. FB_FORCE_RETRY=1 overrides.
 */
export function findPublishedVideo(videoHash) {
  const entry = readPublished()[videoHash];
  if (!entry) return null;
  if (entry.state === REEL_STATE.REEL_PUBLISH_UNCONFIRMED && CONFIG.forceRetry) return null;
  return entry;
}

export function recordPublishedVideo(videoHash, entry) {
  const index = readPublished();
  index[videoHash] = {
    ...redact(entry),
    videoHash,
    at: new Date().toISOString(),
  };
  writeJson(PATHS.publishedIndex, index);
}

export function findTipPost(tipId) {
  const entry = readTipPosts()[tipId];
  if (!entry) return null;
  if (entry.state === POST_STATE.FACEBOOK_POST_UNCONFIRMED && CONFIG.forceRetry) return null;
  return entry;
}

export function recordTipPost(tipId, entry) {
  const index = readTipPosts();
  index[tipId] = { ...redact(entry), tipId, at: new Date().toISOString() };
  writeJson(PATHS.tipPostsIndex, index);
}

/**
 * Counts everything published today across both indexes, backing the
 * FB_MAX_POSTS_PER_DAY ceiling. A runaway loop hitting Facebook repeatedly is
 * the fastest route to a Page action block, and this is the cheapest brake.
 */
export function countPublishedToday() {
  const day = today();
  const isToday = (e) => typeof e?.at === "string" && e.at.slice(0, 10) === day;
  const counts = (index) =>
    Object.values(index).filter(
      (e) => isToday(e) && !/FAILED|SKIPPED/.test(e.state || "")
    ).length;
  return counts(readPublished()) + counts(readTipPosts());
}

export function dailyLimitReached() {
  const used = countPublishedToday();
  return { reached: used >= CONFIG.maxPostsPerDay, used, limit: CONFIG.maxPostsPerDay };
}

// ─── PER-JOB ARTEFACT RECORDS ────────────────────────────────────────────────

/**
 * Writes an audit record of exactly what went out with which video, into
 * output/facebook/reels/. The job record already holds the same facts, but this
 * is the file you actually want months later when asking "what caption did that
 * Reel have, and which final.mp4 produced it" — one file per publish, no
 * scrolling through job state.
 */
export function writeReelRecord(jobId, record) {
  try {
    writeJson(join(PATHS.reels, `${jobId}.json`), redact({ jobId, at: new Date().toISOString(), ...record }));
  } catch {
    /* an audit-trail write must never affect a publish */
  }
}

// ─── STALE VIDEO GUARD ───────────────────────────────────────────────────────

/**
 * When the CapCut stage did not hand a path over this run (it was skipped, or
 * its export failed and it returned null), final.mp4 on disk may be days old.
 * Publishing that silently would be wrong, so age is checked explicitly.
 */
export function videoIsFresh(filePath, maxAgeMin = CONFIG.maxVideoAgeMin) {
  if (!existsSync(filePath)) return { fresh: false, ageMin: null };
  const ageMin = (Date.now() - statSync(filePath).mtimeMs) / 60_000;
  return { fresh: ageMin <= maxAgeMin, ageMin };
}
