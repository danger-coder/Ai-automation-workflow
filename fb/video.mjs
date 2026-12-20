/**
 * fb/video.mjs
 * ─────────────────────────────────────────────────────────────
 * Local MP4 inspection and Reels spec validation.
 *
 * WHY A HAND-ROLLED PARSER: this machine has no ffmpeg/ffprobe, and the ffmpeg
 * binary Playwright ships is a stripped build with no mp4 demuxer (it refuses
 * the pipeline's own final.mp4). Rather than add a dependency, this walks the
 * ISO-BMFF box tree directly and reads the handful of fields that matter:
 *
 *   moov/mvhd                     → timescale + duration
 *   moov/trak/tkhd                → width, height, rotation matrix
 *   moov/trak/mdia/hdlr           → which track is video, which is audio
 *   moov/trak/mdia/mdhd + stbl/stts → frame rate
 *   moov/trak/mdia/minf/stbl/stsd → codec fourcc (avc1 / hvc1 / vp09 / av01 / mp4a)
 *
 * If ffprobe ever does appear on PATH it is preferred, since it handles the
 * exotic cases this parser does not.
 * ─────────────────────────────────────────────────────────────
 */

import { openSync, readSync, closeSync, statSync, existsSync } from "fs";
import { execFileSync } from "child_process";
import { CONFIG } from "./config.mjs";

// ─── LOW-LEVEL BOX WALKING ───────────────────────────────────────────────────

const CONTAINERS = new Set([
  "moov", "trak", "mdia", "minf", "stbl", "mvex", "edts", "udta", "moof", "traf",
]);

function read(fd, offset, length) {
  const buf = Buffer.alloc(length);
  const got = readSync(fd, buf, 0, length, offset);
  return got === length ? buf : buf.subarray(0, got);
}

/**
 * Lists the boxes between [start, end). Only headers are read here — box
 * payloads are pulled on demand, so a 7 MB mdat is skipped by arithmetic
 * rather than loaded into memory.
 */
function readBoxes(fd, start, end, depth = 0) {
  const boxes = [];
  let offset = start;

  // Depth guard: a corrupt file can otherwise send this into a deep recursion.
  if (depth > 8) return boxes;

  while (offset + 8 <= end) {
    const header = read(fd, offset, 16);
    if (header.length < 8) break;

    let size = header.readUInt32BE(0);
    const type = header.subarray(4, 8).toString("latin1");
    let headerSize = 8;

    if (size === 1) {
      if (header.length < 16) break;
      // 64-bit sizes above 2^53 cannot be represented exactly; such a file is
      // far outside anything this pipeline produces.
      const high = header.readUInt32BE(8);
      const low = header.readUInt32BE(12);
      size = high * 2 ** 32 + low;
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset; // "extends to end of file"
    }

    if (size < headerSize || offset + size > end + 1) break;
    if (!/^[\x20-\x7e]{4}$/.test(type)) break;

    const box = {
      type,
      start: offset,
      end: offset + size,
      dataStart: offset + headerSize,
      dataEnd: offset + size,
      children: null,
    };

    if (CONTAINERS.has(type)) {
      box.children = readBoxes(fd, box.dataStart, box.dataEnd, depth + 1);
    }

    boxes.push(box);
    offset += size;
  }

  return boxes;
}

const find = (boxes, type) => (boxes || []).find((b) => b.type === type) || null;
const findAll = (boxes, type) => (boxes || []).filter((b) => b.type === type);

/** Walks a slash-delimited path, e.g. path(moov, "mdia/minf/stbl/stsd"). */
function path(box, spec) {
  let current = box;
  for (const part of spec.split("/")) {
    if (!current) return null;
    current = find(current.children, part);
  }
  return current;
}

// ─── FIELD READERS ───────────────────────────────────────────────────────────

function parseMvhd(fd, box) {
  const buf = read(fd, box.dataStart, Math.min(120, box.dataEnd - box.dataStart));
  const version = buf.readUInt8(0);
  if (version === 1) {
    if (buf.length < 32) return null;
    const timescale = buf.readUInt32BE(20);
    const high = buf.readUInt32BE(24);
    const low = buf.readUInt32BE(28);
    return { timescale, duration: high * 2 ** 32 + low };
  }
  if (buf.length < 20) return null;
  return { timescale: buf.readUInt32BE(12), duration: buf.readUInt32BE(16) };
}

/** Fragmented MP4 fallback: mvhd duration is 0, mvex/mehd carries the total. */
function parseMehd(fd, box) {
  const buf = read(fd, box.dataStart, Math.min(16, box.dataEnd - box.dataStart));
  const version = buf.readUInt8(0);
  if (version === 1 && buf.length >= 12) {
    return buf.readUInt32BE(4) * 2 ** 32 + buf.readUInt32BE(8);
  }
  return buf.length >= 8 ? buf.readUInt32BE(4) : 0;
}

function parseTkhd(fd, box) {
  const buf = read(fd, box.dataStart, Math.min(120, box.dataEnd - box.dataStart));
  const version = buf.readUInt8(0);
  // v1 widens creation/modification/duration from 32 to 64 bits: +12 bytes.
  const shift = version === 1 ? 12 : 0;
  const matrixAt = 40 + shift;
  const widthAt = 76 + shift;

  if (buf.length < widthAt + 8) return null;

  const fixed = (at) => buf.readInt32BE(at) / 65536;
  const a = fixed(matrixAt);
  const b = fixed(matrixAt + 4);
  const c = fixed(matrixAt + 12);
  const d = fixed(matrixAt + 16);

  let width = buf.readUInt32BE(widthAt) / 65536;
  let height = buf.readUInt32BE(widthAt + 4) / 65536;

  // Derive rotation from the display matrix. Phones and some editors record
  // landscape pixels plus a 90° matrix, and Facebook honours the matrix — so a
  // "1920x1080" track can be a perfectly valid vertical Reel.
  const near = (x, target) => Math.abs(x - target) < 0.01;
  let rotation = 0;
  if (near(a, 0) && near(d, 0) && near(b, 1) && near(c, -1)) rotation = 90;
  else if (near(a, -1) && near(d, -1)) rotation = 180;
  else if (near(a, 0) && near(d, 0) && near(b, -1) && near(c, 1)) rotation = 270;

  if (rotation === 90 || rotation === 270) {
    [width, height] = [height, width];
  }

  return { width: Math.round(width), height: Math.round(height), rotation };
}

function parseHdlr(fd, box) {
  const buf = read(fd, box.dataStart, Math.min(24, box.dataEnd - box.dataStart));
  return buf.length >= 12 ? buf.subarray(8, 12).toString("latin1") : "";
}

function parseMdhd(fd, box) {
  const buf = read(fd, box.dataStart, Math.min(40, box.dataEnd - box.dataStart));
  const version = buf.readUInt8(0);
  if (version === 1) {
    if (buf.length < 28) return null;
    return {
      timescale: buf.readUInt32BE(20),
      duration: buf.readUInt32BE(24) * 2 ** 32 + buf.readUInt32BE(28 - 4),
    };
  }
  if (buf.length < 20) return null;
  return { timescale: buf.readUInt32BE(12), duration: buf.readUInt32BE(16) };
}

/** First sample-description fourcc — the codec, e.g. "avc1" or "mp4a". */
function parseStsdFormat(fd, box) {
  const buf = read(fd, box.dataStart, Math.min(24, box.dataEnd - box.dataStart));
  return buf.length >= 16 ? buf.subarray(12, 16).toString("latin1") : "";
}

/** Total sample count from the time-to-sample table — the frame count. */
function parseSttsSampleCount(fd, box) {
  const head = read(fd, box.dataStart, 8);
  if (head.length < 8) return 0;
  const entries = Math.min(head.readUInt32BE(4), 200_000);
  if (entries === 0) return 0;

  const table = read(fd, box.dataStart + 8, entries * 8);
  let total = 0;
  for (let i = 0; i + 8 <= table.length; i += 8) total += table.readUInt32BE(i);
  return total;
}

// ─── PUBLIC PROBE ────────────────────────────────────────────────────────────

/** True when the first box is ftyp/styp — cheap "is this really an MP4" test. */
export function looksLikeMp4(filePath) {
  let fd;
  try {
    fd = openSync(filePath, "r");
    const head = read(fd, 0, 32);
    if (head.length < 12) return false;
    const type = head.subarray(4, 8).toString("latin1");
    // Some muxers lead with a small free/skip box before ftyp.
    return type === "ftyp" || type === "styp" || head.includes(Buffer.from("ftyp"));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function probeWithParser(filePath) {
  const fd = openSync(filePath, "r");
  try {
    const size = statSync(filePath).size;
    const top = readBoxes(fd, 0, size);

    const ftyp = find(top, "ftyp");
    const brand = ftyp
      ? read(fd, ftyp.dataStart, 4).toString("latin1").trim()
      : "";

    const moov = find(top, "moov");
    if (!moov) {
      // Streaming-optimised or truncated file: moov may genuinely be absent.
      return { ok: false, reason: "no moov box found (file truncated or not an MP4)", brand };
    }

    const mvhd = find(moov.children, "mvhd");
    const movie = mvhd ? parseMvhd(fd, mvhd) : null;

    let durationSec = null;
    if (movie && movie.timescale > 0 && movie.duration > 0) {
      durationSec = movie.duration / movie.timescale;
    } else {
      const mehd = path(moov, "mvex/mehd");
      if (mehd && movie?.timescale > 0) {
        durationSec = parseMehd(fd, mehd) / movie.timescale;
      }
    }

    // ── tracks ──
    let video = null;
    let audioCodec = null;

    for (const trak of findAll(moov.children, "trak")) {
      const hdlrBox = path(trak, "mdia/hdlr");
      const handler = hdlrBox ? parseHdlr(fd, hdlrBox) : "";
      const stsd = path(trak, "mdia/minf/stbl/stsd");
      const format = stsd ? parseStsdFormat(fd, stsd) : "";

      if (handler === "soun") {
        audioCodec = format || audioCodec;
        continue;
      }

      if (handler !== "vide" && handler !== "") continue;

      const tkhdBox = find(trak.children, "tkhd");
      const dims = tkhdBox ? parseTkhd(fd, tkhdBox) : null;
      if (!dims || dims.width === 0 || dims.height === 0) continue;

      // Frame rate from the sample table against the media timescale.
      let fps = null;
      const mdhdBox = path(trak, "mdia/mdhd");
      const sttsBox = path(trak, "mdia/minf/stbl/stts");
      const media = mdhdBox ? parseMdhd(fd, mdhdBox) : null;
      if (media && media.timescale > 0 && media.duration > 0 && sttsBox) {
        const frames = parseSttsSampleCount(fd, sttsBox);
        const trackSec = media.duration / media.timescale;
        if (frames > 0 && trackSec > 0) fps = frames / trackSec;
      }

      const candidate = { ...dims, codec: format || null, fps };
      // Largest video track wins; multi-video-track files are vanishingly rare
      // but the biggest one is always the one Facebook would use.
      if (!video || candidate.width * candidate.height > video.width * video.height) {
        video = candidate;
      }
    }

    return {
      ok: true,
      source: "builtin-parser",
      brand,
      sizeBytes: size,
      durationSec,
      width: video?.width ?? null,
      height: video?.height ?? null,
      rotation: video?.rotation ?? 0,
      videoCodec: video?.codec ?? null,
      audioCodec,
      fps: video?.fps ?? null,
      hasAudio: Boolean(audioCodec),
    };
  } finally {
    closeSync(fd);
  }
}

/** Uses ffprobe when it happens to be installed — strictly an upgrade path. */
function probeWithFfprobe(filePath) {
  const out = execFileSync(
    "ffprobe",
    [
      "-v", "error",
      "-print_format", "json",
      "-show_format",
      "-show_streams",
      filePath,
    ],
    { encoding: "utf8", timeout: 30_000 }
  );

  const parsed = JSON.parse(out);
  const v = (parsed.streams || []).find((s) => s.codec_type === "video");
  const a = (parsed.streams || []).find((s) => s.codec_type === "audio");
  if (!v) throw new Error("ffprobe found no video stream");

  const rotation = Math.abs(Number(
    v.side_data_list?.find((s) => s.rotation !== undefined)?.rotation ?? 0
  )) % 360;
  let width = Number(v.width);
  let height = Number(v.height);
  if (rotation === 90 || rotation === 270) [width, height] = [height, width];

  const [num, den] = String(v.avg_frame_rate || "0/1").split("/").map(Number);

  return {
    ok: true,
    source: "ffprobe",
    brand: parsed.format?.format_name || "",
    sizeBytes: Number(parsed.format?.size || statSync(filePath).size),
    durationSec: Number(parsed.format?.duration || v.duration || 0) || null,
    width,
    height,
    rotation,
    videoCodec: v.codec_name || null,
    audioCodec: a?.codec_name || null,
    fps: den > 0 ? num / den : null,
    hasAudio: Boolean(a),
  };
}

let ffprobeAvailable = null;

function hasFfprobe() {
  if (ffprobeAvailable !== null) return ffprobeAvailable;
  try {
    execFileSync("ffprobe", ["-version"], { stdio: "ignore", timeout: 5_000 });
    ffprobeAvailable = true;
  } catch {
    ffprobeAvailable = false;
  }
  return ffprobeAvailable;
}

/** Probes a video file, preferring ffprobe, falling back to the box parser. */
export function probeVideo(filePath) {
  if (hasFfprobe()) {
    try {
      return probeWithFfprobe(filePath);
    } catch {
      /* fall through to the built-in parser */
    }
  }
  return probeWithParser(filePath);
}

// ─── REELS SPEC VALIDATION ───────────────────────────────────────────────────

const SPEC_NOTES = {
  duration: "Meta rejects Reels outside 3–90s (error 1363128)",
  resolution: "Meta requires at least 540×960, 1080×1920 recommended (error 1363127)",
  aspect: "Reels want a portrait frame; 9:16 (0.5625) is the target (error 1363040)",
  fps: "Meta requires 24–60 fps (error 1363129)",
};

/**
 * Runs the file through every check that can be done locally, before a single
 * byte reaches Facebook. Returns errors (hard stops) and warnings (publish
 * anyway, but say something) rather than throwing, so the caller can record
 * exactly why a job was skipped.
 */
export function validateForReel(filePath, opts = {}) {
  const limits = { ...CONFIG.reel, ...opts };
  const errors = [];
  const warnings = [];

  // 1. exists
  if (!existsSync(filePath)) {
    return { ok: false, errors: [`${filePath} does not exist`], warnings, probe: null };
  }

  // 2. not empty
  const stat = statSync(filePath);
  if (!stat.isFile()) {
    return { ok: false, errors: [`${filePath} is not a regular file`], warnings, probe: null };
  }
  if (stat.size === 0) {
    return { ok: false, errors: [`${filePath} is empty (0 bytes)`], warnings, probe: null };
  }
  if (stat.size < 100 * 1024) {
    warnings.push(`file is only ${(stat.size / 1024).toFixed(0)} KB — suspiciously small for a 30s Reel`);
  }

  // 3. valid MP4
  if (!looksLikeMp4(filePath)) {
    return {
      ok: false,
      errors: [`${filePath} has no ftyp box — not a valid MP4`],
      warnings,
      probe: null,
    };
  }

  // 4-6. duration, dimensions, size
  let probe;
  try {
    probe = probeVideo(filePath);
  } catch (err) {
    return { ok: false, errors: [`could not parse MP4: ${err.message}`], warnings, probe: null };
  }

  if (!probe.ok) {
    return { ok: false, errors: [probe.reason || "MP4 parse failed"], warnings, probe };
  }

  // 7. Reels requirements
  if (probe.durationSec == null) {
    warnings.push("duration could not be determined locally — Facebook will be the judge");
  } else if (probe.durationSec < limits.minDurationSec || probe.durationSec > limits.maxDurationSec) {
    errors.push(
      `duration ${probe.durationSec.toFixed(2)}s is outside ${limits.minDurationSec}–${limits.maxDurationSec}s — ${SPEC_NOTES.duration}`
    );
  }

  if (!probe.width || !probe.height) {
    warnings.push("dimensions could not be determined locally");
  } else {
    if (probe.width < limits.minWidth || probe.height < limits.minHeight) {
      errors.push(
        `resolution ${probe.width}×${probe.height} is below ${limits.minWidth}×${limits.minHeight} — ${SPEC_NOTES.resolution}`
      );
    }
    const aspect = probe.width / probe.height;
    if (aspect < limits.minAspect || aspect > limits.maxAspect) {
      errors.push(
        `aspect ratio ${aspect.toFixed(3)} (${probe.width}×${probe.height}) is outside ${limits.minAspect}–${limits.maxAspect} — ${SPEC_NOTES.aspect}`
      );
    } else if (Math.abs(aspect - 0.5625) > 0.02) {
      warnings.push(`aspect ratio ${aspect.toFixed(3)} is not 9:16 — it will letterbox`);
    }
    // Above Meta's floor but below its recommendation: publishes fine, just
    // softer than it could be. Worth saying once rather than never.
    if (probe.width < 1080 || probe.height < 1920) {
      warnings.push(
        `${probe.width}\u00d7${probe.height} is above the 540\u00d7960 minimum but below Meta's recommended 1080\u00d71920`
      );
    }
  }

  if (probe.sizeBytes > limits.maxBytes) {
    errors.push(
      `file is ${(probe.sizeBytes / 1024 / 1024).toFixed(1)} MB, over the ${(limits.maxBytes / 1024 / 1024).toFixed(0)} MB limit`
    );
  }

  if (probe.fps != null) {
    const fps = probe.fps;
    if (fps < 23 || fps > 61) {
      errors.push(`frame rate ${fps.toFixed(2)} fps is outside 24–60 — ${SPEC_NOTES.fps}`);
    }
  } else {
    warnings.push("frame rate could not be determined locally");
  }

  if (probe.videoCodec && !/^(avc1|h264|hvc1|hev1|h265|hevc|vp09|vp9|av01|av1)$/i.test(probe.videoCodec)) {
    warnings.push(`video codec "${probe.videoCodec}" is not one of H.264/H.265/VP9/AV1`);
  }
  if (!probe.hasAudio) {
    warnings.push("no audio track — Reels play muted by default, but silent audio is unusual");
  } else if (probe.audioCodec && !/^(mp4a|aac)/i.test(probe.audioCodec)) {
    warnings.push(`audio codec "${probe.audioCodec}" is not AAC`);
  }

  return { ok: errors.length === 0, errors, warnings, probe };
}

/** One-line human summary of a probe result, for logs and summaries. */
export function describeProbe(probe) {
  if (!probe || !probe.ok) return "unreadable";
  const parts = [
    probe.width && probe.height ? `${probe.width}×${probe.height}` : "?×?",
    probe.durationSec != null ? `${probe.durationSec.toFixed(2)}s` : "?s",
    probe.fps != null ? `${probe.fps.toFixed(1)}fps` : "?fps",
    `${(probe.sizeBytes / 1024 / 1024).toFixed(2)}MB`,
    probe.videoCodec || "?",
    probe.hasAudio ? (probe.audioCodec || "audio") : "no-audio",
  ];
  if (probe.rotation) parts.push(`rot${probe.rotation}`);
  return parts.join(" · ") + ` (via ${probe.source})`;
}

// ─── IMAGE VALIDATION ────────────────────────────────────────────────────────

/** Magic-byte sniff + minimum size, for the tip image. */
export function validateImage(filePath) {
  if (!existsSync(filePath)) return { ok: false, error: `${filePath} does not exist` };

  const stat = statSync(filePath);
  if (stat.size === 0) return { ok: false, error: `${filePath} is empty` };
  if (stat.size < 2 * 1024) {
    return { ok: false, error: `${filePath} is only ${stat.size} bytes — not a real image` };
  }

  const fd = openSync(filePath, "r");
  let head;
  try {
    head = read(fd, 0, 16);
  } finally {
    closeSync(fd);
  }

  let format = null;
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) format = "png";
  else if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) format = "jpeg";
  else if (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") format = "webp";
  else if (head.subarray(0, 6).toString("latin1").startsWith("GIF8")) format = "gif";

  if (!format) {
    return { ok: false, error: `${filePath} is not a PNG/JPEG/WebP/GIF (bad magic bytes)` };
  }
  // Facebook's composer rejects GIF in the photo slot often enough to flag it.
  if (format === "gif") {
    return { ok: true, format, sizeBytes: stat.size, warning: "GIF uploads behave inconsistently in the Page composer" };
  }

  return { ok: true, format, sizeBytes: stat.size };
}

/**
 * Width/height of a PNG, read from its IHDR chunk. The tip card is always a
 * PNG, and the composer echoes "1080 x 1080" rather than the file name — so
 * this is what proves the composer accepted the image.
 */
export function pngDimensions(filePath) {
  let fd;
  try {
    fd = openSync(filePath, "r");
    const head = read(fd, 0, 24);
    if (head.length < 24) return null;
    if (head.subarray(12, 16).toString("latin1") !== "IHDR") return null;
    return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Extension for a downloaded image, from its bytes rather than its URL. */
export function imageExtensionFor(buffer) {
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "jpg";
  if (buffer.subarray(0, 4).toString("latin1") === "RIFF" && buffer.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  return null;
}
