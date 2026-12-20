/**
 * fb/hooks.mjs
 * ─────────────────────────────────────────────────────────────
 * Hook-first Reel planning: which hook, which topic, which format — and the
 * STEP 1 master prompt built from them.
 *
 * WHY HOOK-FIRST: the old pipeline picked a topic and let ChatGPT invent the
 * title afterwards. That produced accurate but flat openers ("STATE CHANGE =
 * RERENDER") and titles like "Stop rerendering for no reason ⚡". On a muted,
 * auto-playing feed the on-screen text of the FIRST SECOND is the whole fight,
 * so the hook is now chosen up front from a bank of proven short-form patterns
 * ("Stop Using X for This", "Fix This Bug in 10 Seconds", "X vs Y in 20
 * Seconds") and everything else — banner, code, voiceover, caption — is built
 * to pay that hook off.
 *
 * Each hook is paired with a CONCRETE topic, because a generic hook with a
 * vague payoff is exactly the clickbait viewers swipe away from, and with a
 * FORMAT that decides what each 10-second segment has to do.
 * ─────────────────────────────────────────────────────────────
 */

import { readFileSync, writeFileSync } from "fs";

// ─── FORMATS ─────────────────────────────────────────────────────────────────
// Each format is a proven short-form structure. `segments` are the roles of
// the three 10-second Flow clips; `comment` is the kind of question the
// caption ends on, because comments push Facebook distribution far harder
// than "Save this".
export const FORMATS = {
  "stop-doing": {
    name: "Stop doing this",
    segments: [
      "THE OLD WAY — the code most developers still write, with a red ✗ mark beside it. " +
        "Banner is the HOOK. The viewer should recognise their own code.",
      "THE BETTER WAY — the replacement code with a green ✓ mark, the key token highlighted. " +
        "Banner names the replacement in 2-4 words.",
      "THE RULE — the one-line takeaway as code or a comment, banner states the rule. " +
        "End on the old-way line reappearing faded, so the loop lands back on the hook.",
    ],
    comment: "a question asking whether they still write it the old way",
  },
  "before-after": {
    name: "Before vs after",
    segments: [
      "BEFORE — the long, clunky version (up to 6 lines), a small red 'BEFORE' tag in the " +
        "corner. Banner is the HOOK.",
      "AFTER — the same result in far fewer lines, a small green 'AFTER' tag, the key token " +
        "highlighted. The line-count drop must be obvious at a glance.",
      "THE PAYOFF — the short version alone, centred, banner states why it is better in " +
        "under 5 words. End on a beat that sets up the BEFORE code again for the loop.",
    ],
    comment: "a question asking which version they write today",
  },
  "spot-the-bug": {
    name: "Spot the bug",
    segments: [
      "THE CHALLENGE — buggy code that looks correct, no hint of where the bug is. Banner is " +
        "the HOOK, and a small countdown-style callout reads 'CAN YOU SPOT IT?'.",
      "THE REVEAL — the exact buggy token circled or highlighted in red, a one-line callout " +
        "naming what actually happens (the wrong output, the crash, the stray render).",
      "THE FIX — the corrected line highlighted in green, banner states the rule. End on the " +
        "buggy version flashing back so the replay restarts the challenge.",
    ],
    comment: "a question asking whether they spotted it before the reveal",
  },
  "x-vs-y": {
    name: "X vs Y",
    segments: [
      "X — the first option in a small labelled code block, a one-line callout of what it " +
        "does. Banner is the HOOK.",
      "Y — the second option directly below or replacing it, a one-line callout of the " +
        "difference, the differing token highlighted.",
      "THE VERDICT — 'USE X WHEN …' / 'USE Y WHEN …' as two short lines, banner states the " +
        "rule of thumb. End with both labels side by side so the loop restarts cleanly.",
    ],
    comment: "a question asking which one they reach for and why",
  },
  "hidden-gem": {
    name: "Hidden gem",
    segments: [
      "THE PAIN — the verbose or hacky way everyone does it today, shown briefly. Banner is " +
        "the HOOK.",
      "THE REVEAL — the native feature that replaces it, typed in large, the feature name " +
        "highlighted in bright cyan. Banner names the feature.",
      "THE BONUS — one extra real-world use of the same feature in 2-3 lines, banner says " +
        "why it feels like cheating. End on the feature name so the loop lands on the hook.",
    ],
    comment: "a question asking whether they knew this existed",
  },
  "three-things": {
    name: "Three things",
    segments: [
      "THING 1 — a tag reading '1/3', the first feature in 2-4 lines. Banner is the HOOK.",
      "THING 2 — tag '2/3', the second feature in 2-4 lines, the feature name highlighted.",
      "THING 3 — tag '3/3', the third feature in 2-4 lines, banner says which one is best. " +
        "End on '1/3' flashing back for the loop.",
    ],
    comment: "a question asking which of the three they will use first",
  },
};

// ─── THE BANK ────────────────────────────────────────────────────────────────
// hook   – shown VERBATIM as the first-second banner and the Reel title
// topic  – the concrete, real thing the video teaches (also the rotation key)
// format – a key of FORMATS
//
// Every topic is (a) a real pain a frontend dev has hit, (b) fixable in under
// six lines, and (c) legible as code on a phone screen.
export const HOOK_BANK = [
  // ─── CSS ──────────────────────────────────────────────────────────────────
  { hook: "Stop Using JavaScript for This CSS Problem", format: "stop-doing",
    topic: "the CSS :has() selector replacing a JavaScript class toggle on a checked form field" },
  { hook: "This CSS Trick Feels Like Cheating", format: "hidden-gem",
    topic: "scroll-snap building a swipeable carousel with zero JavaScript" },
  { hook: "You Don't Need JavaScript for This", format: "stop-doing",
    topic: "the native <details> and <summary> elements replacing a JavaScript accordion" },
  { hook: "One CSS Line That Changes Everything", format: "before-after",
    topic: "aspect-ratio replacing the padding-top percentage hack for responsive video" },
  { hook: "CSS Features You Should Know in 2026", format: "three-things",
    topic: ":has(), container queries and text-wrap: balance — one per segment" },
  { hook: "This CSS Selector Is Seriously Underrated", format: "hidden-gem",
    topic: ":is() collapsing a long repeated selector list into one line" },
  { hook: "The CSS Property Most Developers Ignore", format: "hidden-gem",
    topic: "text-wrap: balance fixing a heading with a one-word orphan line" },
  { hook: "Your Flexbox Layout Can Be This Simple", format: "before-after",
    topic: "flex: 1 plus gap building equal-width columns in three lines" },
  { hook: "Stop Using margin for This", format: "stop-doing",
    topic: "gap replacing margin-right plus :last-child hacks between flex items" },
  { hook: "This Fixes Your Responsive Layout", format: "spot-the-bug",
    topic: "long text overflowing a flex child until you set min-width: 0" },
  { hook: "The Modern Way to Center Anything", format: "before-after",
    topic: "display: grid; place-items: center replacing absolute position plus transform centering" },
  { hook: "CSS :has() Is More Powerful Than You Think", format: "hidden-gem",
    topic: ":has() styling a card differently when it contains an image" },
  { hook: "Make Responsive Cards Without Media Queries", format: "before-after",
    topic: "grid repeat(auto-fit, minmax(200px, 1fr)) replacing three media queries" },
  { hook: "This CSS Trick Fixes Text Overflow", format: "before-after",
    topic: "text-overflow: ellipsis and -webkit-line-clamp truncating long text cleanly" },
  { hook: "Build This UI Without JavaScript", format: "hidden-gem",
    topic: "the popover attribute building a dropdown menu with zero JavaScript" },
  { hook: "Your CSS Can Detect This Now", format: "hidden-gem",
    topic: "@container queries styling a card by its own width instead of the viewport" },
  { hook: "One Line to Make Your UI Responsive", format: "before-after",
    topic: "clamp() giving fluid font sizes with no media queries" },
  { hook: "Fix This CSS Bug in 10 Seconds", format: "spot-the-bug",
    topic: "z-index doing nothing because the element has no position set" },
  { hook: "A Frontend Bug You've Probably Seen Before", format: "spot-the-bug",
    topic: "100vh hiding content behind mobile Safari's toolbar and 100dvh fixing it" },

  // ─── JavaScript ───────────────────────────────────────────────────────────
  { hook: "This Browser API Saves You Code", format: "before-after",
    topic: "IntersectionObserver replacing a scroll event listener with getBoundingClientRect" },
  { hook: "JavaScript Developers Should Know This", format: "hidden-gem",
    topic: "structuredClone replacing JSON.parse(JSON.stringify(obj)) for deep copies" },
  { hook: "Stop Mutating Your Arrays", format: "stop-doing",
    topic: "reverse() and splice() mutating the original array, and toReversed() / toSpliced() not" },
  { hook: "toSorted() Is Better Than sort()", format: "x-vs-y",
    topic: "sort() mutating the original array versus toSorted() returning a new one" },
  { hook: "This JavaScript API Is Seriously Useful", format: "hidden-gem",
    topic: "Object.groupBy replacing a reduce-into-an-object boilerplate block" },
  { hook: "You're Probably Handling This Promise Wrong", format: "spot-the-bug",
    topic: "one rejected request killing Promise.all, fixed with Promise.allSettled" },
  { hook: "The Easy Way to Cancel a Fetch Request", format: "before-after",
    topic: "AbortController cancelling a stale fetch when the user types again" },
  { hook: "Stop Writing This JavaScript", format: "stop-doing",
    topic: "optional chaining and ?? replacing nested && checks and || defaults" },
  { hook: "This One Line Makes Your Code Cleaner", format: "before-after",
    topic: "Array.at(-1) instead of arr[arr.length - 1]" },
  { hook: "A JavaScript Trick You'll Actually Use", format: "hidden-gem",
    topic: "Intl.NumberFormat formatting currency in one line instead of string concatenation" },
  { hook: "This Browser API Is Hiding in Plain Sight", format: "hidden-gem",
    topic: "Intl.RelativeTimeFormat replacing a hand-written '2 hours ago' helper" },
  { hook: "You Don't Need a Library for This", format: "stop-doing",
    topic: "crypto.randomUUID() replacing the uuid npm package" },
  { hook: "The Native Browser Feature You Should Know", format: "hidden-gem",
    topic: "the inert attribute disabling everything behind an open modal" },
  { hook: "Fix This JavaScript Bug in 15 Seconds", format: "spot-the-bug",
    topic: "var in a for loop with setTimeout logging 3, 3, 3 — fixed by let" },

  // ─── React ────────────────────────────────────────────────────────────────
  { hook: "React Developers: Stop Doing This", format: "stop-doing",
    topic: "copying props into useState so the value goes stale when the prop changes" },
  { hook: "Why Is Your React Component Rerendering?", format: "spot-the-bug",
    topic: "an inline object prop re-rendering a React.memo child on every parent render" },
  { hook: "useRef Is Not Just for DOM Elements", format: "hidden-gem",
    topic: "useRef storing a value that should never trigger a rerender" },
  { hook: "Stop Using useEffect for This", format: "stop-doing",
    topic: "useEffect plus setState syncing a filtered list that can be computed during render" },
  { hook: "The Correct Way to Update React State", format: "spot-the-bug",
    topic: "calling setCount(count + 1) twice only adding 1, fixed by setCount(c => c + 1)" },
  { hook: "This React Mistake Causes Unexpected Bugs", format: "spot-the-bug",
    topic: "items.push() mutating state so React never re-renders, fixed with a spread copy" },
  { hook: "Your React State Update Might Be Wrong", format: "spot-the-bug",
    topic: "a stale closure inside setInterval freezing the count, fixed by the functional updater" },
  { hook: "Stop Storing Derived Data in State", format: "stop-doing",
    topic: "a fullName useState kept in sync by hand instead of computed from first and last name" },
  { hook: "React Keys Explained in 20 Seconds", format: "x-vs-y",
    topic: "key={index} scrambling inputs on reorder versus key={item.id}" },
  { hook: "This Tiny React Change Improves Your Code", format: "before-after",
    topic: "the lazy useState initializer useState(() => load()) running the expensive call once" },
  { hook: "The React Pattern Every Developer Should Know", format: "before-after",
    topic: "early returns for loading and error states replacing nested ternaries in JSX" },
  { hook: "You Probably Don't Need useMemo", format: "stop-doing",
    topic: "useMemo wrapping a cheap calculation that costs more than it saves" },
  { hook: "useRef vs useState in 20 Seconds", format: "x-vs-y",
    topic: "useState re-rendering on change versus useRef persisting silently" },
  { hook: "This React Bug Is Easier to Fix Than You Think", format: "spot-the-bug",
    topic: "an object in the useEffect dependency array causing an infinite loop" },
  { hook: "Modern React Code Looks Like This", format: "before-after",
    topic: "React 19 useActionState replacing hand-rolled loading and error state in a form" },
  { hook: "Before vs After: Cleaner React Code", format: "before-after",
    topic: "destructured props with defaults replacing props.x repeated everywhere" },
  { hook: "Fix This React Bug Before It Ships", format: "spot-the-bug",
    topic: "{count && <Badge />} rendering a stray 0, fixed with count > 0" },
];

// ─── ROTATION ────────────────────────────────────────────────────────────────
// Keyed by TOPIC, not hook, so the history file written by the old topic bank
// keeps working and two hooks about the same API cannot run back to back.
const HISTORY_FILE = process.env.FLOW_TOPIC_HISTORY || "./.topic-history.json";
export const HISTORY_SIZE = Number(process.env.FLOW_TOPIC_HISTORY_SIZE || 15);

function readHistory() {
  try {
    const parsed = JSON.parse(readFileSync(HISTORY_FILE, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function rememberTopic(topic) {
  const next = [topic, ...readHistory().filter((t) => t !== topic)].slice(0, HISTORY_SIZE);
  try {
    writeFileSync(HISTORY_FILE, JSON.stringify(next, null, 2) + "\n", "utf8");
  } catch {
    /* non-fatal — a missed history write just risks an earlier repeat */
  }
}

const randomOf = (list) => list[Math.floor(Math.random() * list.length)];

const AREAS = ["CSS", "JavaScript", "React"];

/** A random sample of bank hooks, shown to ChatGPT as the style to imitate. */
function sampleHooks(n = 10) {
  return [...HOOK_BANK].sort(() => Math.random() - 0.5).slice(0, n).map((e) => e.hook);
}

/**
 * Picks the Reel plan. Overrides, strongest first:
 *   FLOW_HOOK      – a hook text; matched against the bank, else used as-is
 *   FLOW_TOPIC     – a free topic; ChatGPT writes a hook in the bank's style
 *   FLOW_FORMAT    – force a format key for any of these
 *   FLOW_HOOK_MODE – bank | generate | mix (default mix)
 *       bank     – a random bank entry whose topic is not in recent history
 *       generate – ChatGPT invents a brand-new hook + topic in the bank's style
 *       mix      – either, at random (FLOW_HOOK_GENERATE_RATE, default 0.5)
 */
export function pickPlan() {
  const forcedFormat = FORMATS[process.env.FLOW_FORMAT] ? process.env.FLOW_FORMAT : null;
  const history = readHistory();
  const base = { examples: sampleHooks(), avoid: history, area: randomOf(AREAS) };

  if (process.env.FLOW_HOOK) {
    const hook = process.env.FLOW_HOOK.trim();
    const hit = HOOK_BANK.find((e) => e.hook.toLowerCase() === hook.toLowerCase());
    return {
      ...base,
      hook,
      topic: process.env.FLOW_TOPIC || hit?.topic || null,
      format: forcedFormat || hit?.format || randomOf(Object.keys(FORMATS)),
      source: "forced",
    };
  }

  if (process.env.FLOW_TOPIC) {
    return {
      ...base,
      hook: null,
      topic: process.env.FLOW_TOPIC,
      format: forcedFormat || randomOf(Object.keys(FORMATS)),
      source: "forced",
    };
  }

  const mode = (process.env.FLOW_HOOK_MODE || "mix").toLowerCase();
  const rate = Number(process.env.FLOW_HOOK_GENERATE_RATE ?? 0.5);
  const fresh = HOOK_BANK.filter((e) => !history.includes(e.topic));
  const generate =
    mode === "generate" || (mode !== "bank" && (fresh.length === 0 || Math.random() < rate));

  if (generate) {
    return {
      ...base,
      hook: null,
      topic: null,
      format: forcedFormat || randomOf(Object.keys(FORMATS)),
      source: "generated",
    };
  }

  // Bank exhausted (or history longer than the bank) — fall back to all of it.
  const entry = randomOf(fresh.length > 0 ? fresh : HOOK_BANK);
  return { ...base, ...entry, format: forcedFormat || entry.format, source: "bank" };
}

// ─── MASTER PROMPT ───────────────────────────────────────────────────────────
// Tuned for Facebook Reels on a frontend-developer page:
//   - Reels autoplay MUTED, so the on-screen text has to carry the whole idea.
//   - Facebook overlays the page name, caption and buttons over roughly the
//     bottom fifth of the frame, so nothing readable can live down there.
//   - Reels loop, so segment 3 landing back on segment 1's idea buys a replay.
//   - Frame ONE decides the swipe. The old prompt typed code into an empty
//     editor, so the first second of every Reel was a blank dark screen —
//     the single worst thing a Reel can open on.
export function buildMasterPrompt({ hook, topic, format, aspect, delimiter, examples: examples_, avoid, area }) {
  const f = FORMATS[format];
  const examples = (examples_ || []).map((h) => `"${h}"`).join(", ");
  const hookLine = hook
    ? `HOOK (use VERBATIM): "${hook}"\n`
    : `HOOK: invent a brand-new one in EXACTLY the style of these proven hooks: ${examples}. ` +
      `Max 8 words, title case, no emoji, no question-mark clickbait. It must suit the ` +
      `"${FORMATS[format].name}" format and promise something the video actually delivers.\n`;
  const topicLine = topic
    ? `TOPIC: ${topic}\n`
    : `TOPIC: pick one real, specific ${area || "frontend"} fix that fits the hook — a pain a ` +
      `frontend dev has actually hit, fixable in under six lines, legible as code on a phone. ` +
      `Prefer modern features developers have not heard of yet.` +
      (avoid?.length ? ` Do NOT repeat any of these recent topics: ${avoid.map((t) => `"${t}"`).join("; ")}.` : "") +
      `\n`;
  const hookRef = hook ? `"${hook.toUpperCase()}"` : "the HOOK in uppercase";

  return (
    `You are a viral short-form strategist for a Facebook page followed by frontend developers, ` +
    `and a Google Flow (Veo) text-to-video prompt engineer.\n\n` +
    hookLine +
    topicLine +
    `FORMAT: ${f.name}\n\n` +
    `Build a 30-second Facebook Reel as THREE consecutive 10-second segments (0-10s, 10-20s, 20-30s).\n\n` +
    `WHY THIS PAGE'S REELS GET LOW VIEWS, AND WHAT YOU MUST DO DIFFERENTLY:\n` +
    `- FRAME ONE IS BLANK. Never start from an empty editor. At 0.0s segment 1 already shows the ` +
    `banner reading ${hookRef} AND the first 2-3 lines of code fully typed. Only the remaining ` +
    `lines type in, and they finish by 4s.\n` +
    `- NOTHING CHANGES ON SCREEN. Something visibly new must happen every 2-3 seconds: a line ` +
    `types in, a token lights up, a red ✗ or green ✓ appears, a line gets struck through.\n` +
    `- THE PAYOFF IS VAGUE. The hook makes a promise; by 12s the viewer must SEE it kept — the ` +
    `concrete fix, the concrete output, the concrete line count drop.\n` +
    `- NOBODY COMMENTS. Comments drive Facebook distribution. Build a moment the viewer wants to ` +
    `reply to: a mistake they have made, an opinion they will defend, a bug they want to call out.\n\n` +
    `HOW FACEBOOK REELS WORK — obey all of these:\n` +
    `- Reels autoplay with NO SOUND. The on-screen text alone must land the whole idea; ` +
    `the voiceover only reinforces it.\n` +
    `- Facebook covers the bottom ~20% of the frame with the page name, caption and buttons, ` +
    `and the top ~10% with its own UI. Every banner and every line of code must sit inside ` +
    `the middle 70% of the vertical frame.\n` +
    `- Reels loop. Segment 3 must end on a beat that flows straight back into segment 1's ` +
    `opening frame, so a replay feels intentional and counts as a second view.\n\n` +
    `EACH SEGMENT is one Google Flow text-to-video prompt describing a static on-screen code ` +
    `animation with:\n` +
    `- Vertical ${aspect} format\n` +
    `- A static VS Code Dark theme editor, filling the frame. No camera movement, no zoom, ` +
    `no pan, no transitions, no hands, no cursor decoration.\n` +
    `- A black rounded banner pinned in the upper-middle area with bold neon-green uppercase ` +
    `text, on screen the entire 10 seconds. Banner text max 6 words — Veo garbles longer text.\n` +
    `- Typing animation plus the highlight / ✗ / ✓ / strike-through beats above, nothing else\n` +
    `- Exactly 10 seconds\n` +
    `- AT MOST 6 short lines of code, large and phone-legible. Veo garbles dense text, so ` +
    `keep lines under about 40 characters and drop anything that is not the point.\n` +
    `- State the exact banner text, the exact code line by line (which lines are already ` +
    `visible at 0s and which type in), any callout, and which token is highlighted in which colour\n\n` +
    `SEGMENT ROLES (${f.name}):\n` +
    f.segments.map((s, i) => `- Segment ${i + 1} — ${s}\n`).join("") +
    `\nReturn your answer in EXACTLY this shape and nothing else:\n\n` +
    // Placeholders are spelled as <…> slots and the TITLE is given literally:
    // the old wording ("first segment prompt", `exactly "…", no emoji`) was
    // copied into the reply verbatim, so Flow received "first segment prompt:"
    // and the Reel title carried the instruction text.
    `<PROMPTS>\n` +
    `<segment 1 prompt> ${delimiter} <segment 2 prompt> ${delimiter} <segment 3 prompt>\n` +
    `</PROMPTS>\n` +
    `<META>\n` +
    `TITLE: ${hook ? hook : "<the HOOK, verbatim, no emoji>"}\n` +
    `VOICEOVER: 58-64 words of plain spoken prose — HARD LIMIT 64, count them. The narration ` +
    `must finish inside the 30-second video; anything longer gets cut off. The first sentence IS the hook, spoken word for word. No greeting, no "in this video", ` +
    `no stage directions, no timestamps. Short punchy sentences. Close with ` +
    `"Follow for more frontend fixes."\n` +
    `DESCRIPTION: a Facebook caption — first line is the hook restated as a relatable one-liner ` +
    `(it shows above the fold, so it must earn the tap on "See more"), then 3 lines using the ⚡ ` +
    `bullet character, then ${f.comment} (specific to this topic, answerable in one word or one ` +
    `line — never "Thoughts?"), then 4-6 hashtags on the final line only\n` +
    `TAGS: exactly 20 comma-separated tags\n` +
    (topic ? "" : `TOPIC: the topic you picked, in one plain line (used to avoid repeats)\n`) +
    `</META>\n\n` +
    `Rules:\n` +
    `- Only real, current web APIs and syntax. If unsure an API exists, pick a different example.\n` +
    `- Inside <PROMPTS>, separate the three prompts with ${delimiter} and use that delimiter nowhere else.\n` +
    `- Replace every <…> slot with its content. Never write the slot names or labels like "Segment 1:".\n` +
    `- Write each prompt as flowing descriptive text, not a bulleted outline.\n` +
    `- The three segments must read as one continuous video, not three unrelated clips.\n` +
    `- No preamble, no numbering, no markdown headings, no commentary outside those two blocks.`
  );
}
