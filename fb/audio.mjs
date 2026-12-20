/**
 * fb/audio.mjs
 * ─────────────────────────────────────────────────────────────
 * Keeps the ElevenLabs voiceover inside the Reel's length.
 *
 * The Reel is exactly three 10-second Flow clips, but the voiceover length is
 * whatever ElevenLabs makes of the script — 86 words came back as 37.6 s. CapCut
 * then stretches the timeline to the longest track, so the export ran past 30 s
 * on frozen video and the narration drifted out of sync with the clips.
 *
 * Two layers, cheapest first:
 *   1. fitScript() — trim the script to a word budget BEFORE generating, so
 *      ElevenLabs characters are not spent on audio that cannot fit.
 *   2. fitAudio()  — measure the real MP3 and, if it still overruns, strip the
 *      dead air ElevenLabs pads the ends with, speed it up (pitch preserved)
 *      up to a limit, and as a last resort trim with a short fade-out.
 * ─────────────────────────────────────────────────────────────
 */

import { execFileSync, spawnSync } from "child_process";
import { copyFileSync, existsSync, renameSync, statSync } from "fs";

// Measured on this Page's voice: 86 words → 37.6 s ≈ 2.3 words/s, so 30 s
// holds about 68. The default leaves a little room for pauses.
export const VO_MAX_WORDS = Number(process.env.FLOW_VO_MAX_WORDS || 66);

// Above ~1.2× the narration starts to sound rushed; past that we trim instead.
const MAX_TEMPO = Number(process.env.FLOW_VO_MAX_TEMPO || 1.2);

const countWords = (s) => (s.match(/\S+/g) || []).length;

/**
 * Trims a voiceover script to `maxWords`, cutting whole sentences. The first
 * sentence is the hook and the last is the call to action, so both are kept;
 * sentences are dropped from just before the CTA backwards, because that is
 * where the recap lives and the fix itself comes earlier.
 */
export function fitScript(text, maxWords = VO_MAX_WORDS) {
  const before = countWords(text);
  if (before <= maxWords) return { text, dropped: [], before, after: before };

  const sentences = text.match(/[^.!?]+[.!?]+["”')]*\s*|[^.!?]+$/g)?.map((s) => s.trim()).filter(Boolean) || [text];
  const dropped = [];
  while (sentences.length > 2 && countWords(sentences.join(" ")) > maxWords) {
    dropped.unshift(sentences.splice(sentences.length - 2, 1)[0]);
  }

  let out = sentences.join(" ");
  // Two sentences that are still too long: hard-cut, ending on a full stop.
  if (countWords(out) > maxWords) {
    out = out.split(/\s+/).slice(0, maxWords).join(" ").replace(/[,;:\s]*$/, ".");
  }
  return { text: out, dropped, before, after: countWords(out) };
}

/** System ffmpeg if installed, else the bundled ffmpeg-static binary. */
async function ffmpegBin() {
  if (process.env.FFMPEG_PATH && existsSync(process.env.FFMPEG_PATH)) return process.env.FFMPEG_PATH;
  if (spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0) return "ffmpeg";
  try {
    const { default: bin } = await import("ffmpeg-static");
    if (bin && existsSync(bin)) return bin;
  } catch {
    /* not installed */
  }
  return null;
}

/**
 * Exact duration by decoding the whole file — the header estimate ffmpeg
 * prints for MP3 is bitrate-based and can be off by a second either way.
 */
function measure(bin, file) {
  const r = spawnSync(bin, ["-hide_banner", "-nostats", "-i", file, "-f", "null", "-"], { encoding: "utf8" });
  const times = [...(r.stderr || "").matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
  const t = times.at(-1);
  if (t) return Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3]);
  const d = (r.stderr || "").match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  return d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : null;
}

/** atempo only accepts 0.5–2.0 per instance; our range never needs chaining. */
function encode(bin, input, output, filters, extra = []) {
  execFileSync(
    bin,
    ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-af", filters.join(","), ...extra,
      "-c:a", "libmp3lame", "-b:a", "128k", output],
    { stdio: ["ignore", "ignore", "pipe"] }
  );
}

// ElevenLabs pads both ends with silence; cutting it is free length.
const TRIM_SILENCE =
  "silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.1," +
  "areverse,silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.15,areverse";

/**
 * Makes `file` no longer than `maxSeconds`, in place. The untouched download
 * is kept next to it as *.raw.mp3. Returns what it did, for the log.
 */
export async function fitAudio(file, maxSeconds, log = () => {}) {
  const bin = await ffmpegBin();
  if (!bin) {
    log(`⚠ ffmpeg not found (npm i ffmpeg-static) — cannot check the voiceover length.`);
    return { ok: false, why: "no ffmpeg" };
  }

  const original = measure(bin, file);
  if (original == null) return { ok: false, why: "could not measure" };
  if (original <= maxSeconds) {
    log(`Voiceover is ${original.toFixed(1)} s — fits the ${maxSeconds} s budget.`);
    return { ok: true, original, final: original, tempo: 1, trimmed: false };
  }

  const raw = file.replace(/\.mp3$/i, "") + ".raw.mp3";
  copyFileSync(file, raw);
  const tmp = file.replace(/\.mp3$/i, "") + ".fit.mp3";

  // Pass 1: drop the padded silence, then re-measure.
  encode(bin, raw, tmp, [TRIM_SILENCE]);
  const trimmed = measure(bin, tmp) ?? original;

  // Pass 2: speed up (pitch-preserving) if still over; hard trim if even the
  // maximum tempo is not enough.
  let tempo = 1;
  let cut = false;
  if (trimmed > maxSeconds) {
    tempo = Math.min(trimmed / maxSeconds, MAX_TEMPO);
    cut = trimmed / tempo > maxSeconds;
    const filters = [TRIM_SILENCE, `atempo=${tempo.toFixed(4)}`];
    if (cut) filters.push(`afade=t=out:st=${(maxSeconds - 0.6).toFixed(2)}:d=0.6`);
    encode(bin, raw, tmp, filters, cut ? ["-t", String(maxSeconds)] : []);
  }

  renameSync(tmp, file);
  const final = measure(bin, file);
  log(
    `Voiceover ${original.toFixed(1)} s → ${final?.toFixed(1)} s ` +
    `(silence trimmed${tempo > 1 ? `, ${tempo.toFixed(2)}× speed` : ""}${cut ? ", end cut with fade" : ""}). ` +
    `Original kept as ${raw} (${(statSync(raw).size / 1024).toFixed(0)} KB).`
  );
  return { ok: true, original, final, tempo, trimmed: cut };
}
