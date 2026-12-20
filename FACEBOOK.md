# Facebook publishing stage (STEP 6)

An additional final stage bolted onto the existing video pipeline. It starts
**after** `final.mp4` has been generated and downloaded, and runs two
independent workflows:

- **Workflow A** — publishes `final.mp4` to the Page as a **Reel**
- **Workflow B** — generates a frontend tip, makes a visual for it, and
  publishes it as a normal Page **image post**

Publishing is done through **browser automation in your already logged-in
Chrome session**. There is no Meta app, no page token, no app secret, and no
app review. Nothing in the existing video pipeline changed behaviour.

---

## 1. Setup

```bash
cp .env.example .env
# then edit .env and set, at minimum:
#   FB_PAGE_URL=https://www.facebook.com/YourPageName
#   FB_PAGE_NAME=Your Page's Exact Display Name
```

`FB_PAGE_NAME` is not optional in practice: before attaching anything, the
stage confirms the composer is posting **as the Page**. If it cannot confirm
that, it refuses to publish. That check is what stops a tip post landing on
your personal timeline.

Whichever Chrome profile runs the pipeline must be logged in to Facebook with a
role on the Page — the same profile that is already logged in to ChatGPT,
Google Flow and CapCut. If you use `FLOW_MODE=dedicated`, log in to Facebook
once in that window and the session persists.

## 2. Commands

| Command | What it does |
|---|---|
| `npm run facebook:test` | Read-only checks: session, Page, Page voice, composers. **Publishes nothing.** |
| `npm run facebook:probe` | Records what is actually in the composer DOM + screenshots. Diagnostics. |
| `npm run facebook:dry` | Full dry run: validate, caption, tip, image. **Publishes nothing.** |
| `npm run facebook:card` | Dry run with the local card renderer — no browser needed at all. |
| `npm run facebook:publish` | Runs the stage standalone against the current `final.mp4`. |
| `npm run pipeline` | The whole thing: video generation, then STEP 6. |

## 3. Dry run vs real publishing

```bash
DRY_RUN=true  npm run facebook:publish   # stages everything, publishes nothing
DRY_RUN=false npm run facebook:publish   # publishes for real
```

`DRY_RUN=true` by default does not contact Facebook at all. To exercise the
composer selectors without publishing — attach the file, type the caption, stop
before the Publish click — add:

```bash
DRY_RUN=true FB_DRY_RUN_OPEN_COMPOSER=1 npm run facebook:publish
```

A dry run of the *video* pipeline (`FLOW_DRY_RUN=1`) also forces a dry run here,
so a no-credit test run never posts.

## 4. Duplicate prevention

The publish transport is a browser, so there is no API to ask "did I already
post this?". State is therefore local and written before each action:

- **Reels** are keyed by `sha256(final.mp4)`. The same bytes can only publish
  once, no matter how the job is named or how often the pipeline restarts.
  Index: `output/facebook/state/published.json`.
- **Tip posts** are keyed by tip id. Index:
  `output/facebook/state/tip-posts.json`.
- A re-run finds the key, logs the existing Reel/post id, and skips.

An **unconfirmed** publish counts as published. If the Publish click landed but
the post could not be found afterwards (Reels transcode before they appear), the
post probably exists, and re-publishing "just in case" is the one mistake with
no undo. Override deliberately with `FB_FORCE_RETRY=1`.

`FB_MAX_POSTS_PER_DAY` (default 4) is a hard local ceiling, counted from those
indexes.

## 5. Retry handling

- Navigation and upload steps: retried with exponential backoff + jitter
  (`FB_RETRIES`, default 3; `FB_RETRY_BASE_MS`, default 2000), capped — never
  endless.
- **The publish click is never retried automatically.** A retried publish is a
  double post. An ambiguous outcome is recorded as `*_UNCONFIRMED` and reported.
- The two workflows never share a failure: each has its own try/catch and its
  own state. A failed Reel upload still lets the tip post run, and a Google Flow
  outage cannot stop the Reel.
- The whole stage cannot fail the video pipeline: it is imported dynamically
  inside a try/catch in `flow-pipeline.mjs`, after `final.mp4` is already on disk.

## 6. State tracking

Every transition is written to `output/facebook/state/jobs/<JOB_ID>.json`
before the action it describes.

```
Workflow A: VIDEO_GENERATED → VIDEO_VALIDATED → REEL_UPLOAD_STARTED
            → REEL_UPLOAD_COMPLETED → REEL_PUBLISHED
            (REEL_FAILED | REEL_PUBLISH_UNCONFIRMED | REEL_SKIPPED_DUPLICATE)

Workflow B: TIP_GENERATED → IMAGE_PROMPT_GENERATED → IMAGE_GENERATED
            → IMAGE_VALIDATED → FACEBOOK_IMAGE_UPLOAD_STARTED
            → FACEBOOK_IMAGE_UPLOAD_COMPLETED → FACEBOOK_POST_PUBLISHED
            (FACEBOOK_POST_FAILED | FACEBOOK_POST_UNCONFIRMED
             | FACEBOOK_POST_SKIPPED_DUPLICATE)
```

Job id format: `2026-08-31-frontend-video-001`. Stored fields include
`JOB_ID, VIDEO_PATH, VIDEO_HASH, VIDEO_TOPIC, VIDEO_CAPTION, REEL_ID, REEL_URL,
TIP_ID, TIP_TITLE, TIP_CONTENT, IMAGE_PATH, FACEBOOK_POST_ID,
FACEBOOK_POST_URL, STATUS, ERROR, TIMESTAMP`.

## 7. Video validation

Before a byte reaches Facebook, `final.mp4` is checked locally against Meta's
published Reels requirements: exists, non-empty, real MP4 (`ftyp`), duration
3–90s, at least 540×960, portrait aspect, frame rate 24–60, codec, audio track,
file size.

There is no `ffprobe` on this machine (and Playwright's bundled ffmpeg is a
stripped build with no mp4 demuxer), so this is done by parsing the ISO-BMFF box
tree directly — `mvhd`, `tkhd`, `mdhd`, `stts`, `stsd`, `hdlr`. If `ffprobe` is
ever installed it is used automatically instead.

## 8. Captions

The Reel caption comes from the `DESCRIPTION` field the video stage already
writes into `flow-metadata.txt` — the same metadata the video was built from, so
the caption and the video always agree. That field arrives collapsed onto one
line (innerText), so it is reflowed into hook / ⚡ bullets / CTA / hashtags. If
`DESCRIPTION` is missing, a caption is synthesised from `TITLE` + topic + `TAGS`.

The tip caption is built from the tip itself and always contains the **real
code**, because copy-pasteable text is more useful than text in an image.

## 9. The tip image

Primary path is **Google Flow**, reusing the same composer the video stage
drives: the settings popover is switched to image mode at 1:1, the prompt is
built from the selected tip, and the result is downloaded through the page
session with magic-byte validation.

The prompt deliberately asks for **almost no text** — only a tiny label like
`?.` or `clamp()`. Image models garble anything longer, and a graphic with
mangled code is worse than one with none.

If Flow has no image mode in your account, is out of credits, or times out, the
stage renders a **local code card** instead: 1080×1080, dark developer
aesthetic, screenshotted with Playwright. It renders code perfectly, needs no
login, and costs nothing. Control with `FB_TIP_IMAGE_SOURCE=auto|flow|card`.

## 10. Tip uniqueness

46 curated tips across JavaScript, CSS, HTML, React, Next.js, performance,
accessibility, browser APIs, DOM, Git and debugging. Selection:

1. drop anything already in `.tip-history.json` (last 25)
2. drop near-duplicates (token-overlap similarity > 0.5) — "clamp() for type"
   and "fluid typography with clamp" are the same post to a reader
3. drop anything overlapping **today's video topic**, so the Reel and the tip
   post are not saying the same thing an hour apart
4. if that leaves nothing, reuse the least recently used tip

Pin one with `FB_TIP_ID=css-clamp-fluid-type`.

## 11. Secrets and logging

There are no Meta credentials to leak — that is the main advantage of the
browser route. What could still leak is session material, so every log line,
error message and persisted record passes through a redaction filter covering
`access_token`, `app_secret`, `fb_dtsg`, `lsd`, `Authorization` headers and the
`c_user`/`xs`/`sb`/`datr`/`fr` cookies. `.env` is gitignored.

## 12. Known limitations

- **Selector fragility.** Facebook's composer DOM is undocumented and shifts
  between rollouts. Layered fallbacks, screenshots at every step and
  `npm run facebook:probe` exist for exactly this. This is the same risk class
  as the CapCut stage.
- **Automation exposure.** Scripted posting can trigger a temporary Page action
  block. Mitigations: your real logged-in profile, jittered pacing,
  `FB_MAX_POSTS_PER_DAY`, and no rapid retry on a rejected publish. At one post
  a day the risk is low, but it is not zero.
- **No API receipt.** Success is confirmed by finding a new permalink on the
  Page. Reels transcode first, so confirmation can time out on a post that did
  in fact publish — hence the `UNCONFIRMED` state.
- **Frame rate/audio checks** are parsed from the container, not decoded. A file
  that lies about itself would slip through to Meta's own checks.
- **Current export is 720×1280.** Valid (Meta's floor is 540×960) but below the
  recommended 1080×1920. Raising the CapCut export resolution would sharpen it.
- **Flow image mode is unverified** against your account — the code probes for
  it and falls back cleanly if it is absent.

---

# Testing the full automation flow

Run these in order. Steps 0–4 publish **nothing**. Step 5 is the first one that
puts something on the Page.

## Step 0 — make sure the RIGHT browser is logged in

This is the most likely thing to trip you up. The pipeline does not use your
everyday Chrome window. `FLOW_MODE=auto` (the default) either attaches to a
Chrome started with a debug port, or launches its own profile at
`~/.config/chrome-flow-automation`. Facebook must be logged in **in whichever
one runs**, same as ChatGPT/Flow/CapCut already are.

```bash
npm run facebook:test
```

It reports `Facebook session — logged in` or `NOT logged in`. If it says not
logged in, log in manually in the window it opened; with the dedicated profile
that session then persists.

To attach to a Chrome you control instead:

```bash
google-chrome --remote-debugging-port=9222 \
  --user-data-dir=$HOME/.config/chrome-flow-automation
```

(Chrome 136+ refuses remote debugging on the default profile directory, which is
why `--user-data-dir` is required.)

## Step 1 — selector probe (publishes nothing)

```bash
npm run facebook:probe
```

Walks all six candidate surfaces and writes `output/facebook/probe/probe-*.json`
plus screenshots. Read the "Surfaces that look usable" summary at the end. If no
surface shows a file input, the drivers will not work and the report is what's
needed to fix them.

## Step 2 — connection test (publishes nothing)

```bash
npm run facebook:test
```

Wants: session ✔, Page reachable ✔, Page voice ✔, both composers ✔.
`Page voice ✖` means `FB_PAGE_NAME` does not match the Page's display name —
fix that before going further, it is the gate that stops a post landing on your
personal timeline.

## Step 3 — full dry run (publishes nothing)

```bash
npm run facebook:dry
```

Validates `final.mp4`, builds the Reel caption, picks a tip, generates the
image, and prints both previews. Facebook is not contacted at all.

## Step 4 — dry run that drives the composer (publishes nothing)

```bash
DRY_RUN=true FB_DRY_RUN_OPEN_COMPOSER=1 npm run facebook:publish
```

The real selector test: opens the composers, attaches the video and image, types
the captions, and stops before the Publish click. This is the last safe step —
if it gets this far, the only untested thing left is the click itself.

## Step 5 — first real post: the tip only

Start with the tip post, not the Reel. It is one image, and it takes two seconds
to delete if something looks wrong.

```bash
DRY_RUN=false FB_WORKFLOWS=tip npm run facebook:publish
```

Check the Page. Expect `Post ID` and `URL` in the summary.

## Step 6 — first real Reel, with a short test clip

Use an existing 10s segment rather than the full video, so a bad result is
cheap. It already passes Reels validation (720×1280, 10s, 24fps).

```bash
DRY_RUN=false FB_WORKFLOWS=reel FB_FINAL_VIDEO=./clips/segment-1.mp4 \
  FB_MAX_VIDEO_AGE_MIN=100000 npm run facebook:publish
```

Delete the test Reel from the Page afterwards, then clear its hash so the real
video is not blocked later:

```bash
rm output/facebook/state/published.json
```

## Step 7 — duplicate prevention

Re-run any command from step 5 or 6 unchanged. Expect
`SKIPPING duplicate publish` and the previous id echoed back — nothing posted
twice. This is the restart-safety check.

## Step 8 — the complete pipeline

```bash
npm run pipeline
```

Video generation exactly as before, then STEP 6 publishes both. To re-run only
the Facebook stage against a video the pipeline already made:

```bash
node fb/publish.mjs
```

(If `final.mp4` is more than `FB_MAX_VIDEO_AGE_MIN` minutes old it is treated as
stale and skipped — raise that value to publish it anyway.)

## Isolating pieces

| Goal | Command |
|---|---|
| Tip pipeline, no browser | `npm run facebook:card` |
| A specific tip | `FB_TIP_ID=css-clamp-fluid-type npm run facebook:dry` |
| Force the Flow image path | `FB_TIP_IMAGE_SOURCE=flow npm run facebook:dry` |
| One workflow only | `FB_WORKFLOWS=reel` or `FB_WORKFLOWS=tip` |
| Skip Facebook in a pipeline run | `FLOW_STEPS=chatgpt,generate,download,voiceover,capcut` |
| Facebook stage only, no video work | `FLOW_STEPS=facebook npm run pipeline` |

## When something fails

Look at `output/facebook/logs/<JOB_ID>.log` and the screenshots beside it —
one is written at every wizard step, named for where it stopped.

| Symptom | Cause / fix |
|---|---|
| `redirected to /login` | wrong profile, or session expired — see Step 0 |
| `Refusing to publish — could not find "…"` | `FB_PAGE_NAME` ≠ the Page's display name |
| `Could not reach the Reel composer` | run the probe; the entry points moved |
| `no reel upload affordance` | probe report needed to re-pin selectors |
| `Stuck at step N: no Next and no enabled Publish` | see `…-reel-stepN.png`; the button was renamed |
| `UNCONFIRMED` | click landed, permalink not found yet. Check the Page. If nothing posted, re-run with `FB_FORCE_RETRY=1` |
| `daily publish limit reached` | raise `FB_MAX_POSTS_PER_DAY` |

## Resetting state

```bash
rm output/facebook/state/published.json   # allow the same video again
rm output/facebook/state/tip-posts.json   # allow the same tip again
rm .tip-history.json                      # reset tip rotation
```

Deleting a post on Facebook does **not** clear these — the local index is what
prevents duplicates, so clear it by hand when you delete something and want it
republished.


---

# Running unattended (persistent sessions)

## The one command that matters

```bash
npm run preflight
```

Checks every service the pipeline needs, **repairs what it can**, and reports
what still needs a person. It takes about 90 seconds and it runs automatically
at the start of `npm run pipeline` too (set `FLOW_PREFLIGHT=0` to skip).

Only the services the selected stages need are checked, so
`FLOW_STEPS=capcut,facebook` does not demand a ChatGPT session.

## Why sessions used to vanish every run

Playwright's `launchPersistentContext` **resets the profile**. Measured on
2026-09-02: the cookie store went from 89 cookies to 10 the moment a
Playwright-owned launch touched it — ElevenLabs (38), CapCut (7) and
labs.google (5) erased, Facebook's `c_user` gone. That is why every run asked
for logins again, and why Facebook kept demanding reCAPTCHA: each login looked
like a brand-new device.

The pipeline now **starts a real Chrome with a debug port and attaches over
CDP**, leaving the cookie jar under Chrome's own management. `FLOW_MODE=managed`
forces this; `auto` (the default) prefers it and only falls back to the
Playwright profile if Chrome cannot be started.

**Keep that Chrome window open.** The sessions live in it.

## What repairs itself

| Service | Automatic |
|---|---|
| Browser | started with a debug port if not running |
| Google Flow | "Create with Google Flow" → Google OAuth |
| CapCut | "Continue as @account" → Google account chooser → reload |
| ElevenLabs | Google OAuth if signed out |
| Facebook | switches the composer into **Page voice** via the account switcher |

## What always needs a person

- **ChatGPT sign-in.** OpenAI's auth is bot-protected; the "Log in" button does
  not respond to a scripted click. Sign in once by hand — it then persists.
- **Meta's "I'm not a robot" reCAPTCHA and 2FA.** These exist to establish that
  a human is present. The automation detects them, prints an ACTION NEEDED
  block, and waits up to 5 minutes (`FB_HUMAN_CHALLENGE_WAIT_MS`) for you to
  clear it, then carries on. It is deliberately not automated.
- **Google password prompts.** Same reason.

## Page voice — the safety gate

`verifyPageVoice()` accepts **only composer-scoped evidence**:

- the composer placeholder naming the active identity
  (`What's on your mind, Frontend Developers?`)
- an explicit "Post to" / "Posting as" control naming the Page
- `asset_id=<page id>` in a Business Suite composer URL

It does **not** accept the Page name or id appearing anywhere else on the page.
An earlier version did, and passed while the composer was in PERSONAL voice —
publishing a Reel to the wrong identity. Never widen that check again.

If the composer is in personal voice, `switchToPageVoice()` opens the account
switcher and clicks the Page's row, searching **inside the open menu only** —
the left sidebar carries a shortcut link with the same name that merely
navigates to the Page instead of switching identity.

## Recovering a failed run cheaply

STEP 1's prompts are cached to `flow-prompts.json`, so a later failure can be
retried without paying ChatGPT again:

```bash
FLOW_STEPS=generate,download,voiceover,capcut,facebook npm run pipeline
```

Existing clips and voiceover on disk are reused by their stages, so
`FLOW_STEPS=capcut,facebook` rebuilds and publishes with no Flow credits spent.


---

# Setup on a new machine (Linux / macOS / Windows)

```bash
git clone <repo> && cd flow-pipline
npm install
npm run setup            # checks the OS side, creates .env, installs the browser
# fill in FB_PAGE_URL and FB_PAGE_NAME in .env
npm run facebook:login   # sign in to Facebook (once per machine)
npm run preflight        # signs in Flow / CapCut / ElevenLabs, verifies all six
npm run pipeline
```

## Logins cannot be copied between machines

Chrome encrypts its cookie store with a key held by the operating system —
**gnome-keyring** on Linux, **Keychain** on macOS, **DPAPI** on Windows — all bound to
that user on that device. Copying `~/.config/chrome-flow-automation` to another machine
gives you a profile that reads as logged out, every time.

So one manual sign-in per machine is unavoidable. It is mostly automated:

| Service | Sign-in |
|---|---|
| Google Flow, CapCut, ElevenLabs | automatic, through the Google session (`npm run preflight`) |
| Google | manual, once — everything above rides on it |
| ChatGPT | manual — its auth is bot-protected |
| Facebook | manual — reCAPTCHA / 2FA are human checks by design |

**Worth copying** from the old machine so the page does not repeat itself:
`.tip-history.json`, `.topic-history.json`, and `output/facebook/state/` (the
duplicate-prevention indexes). `.env` too — it holds your Page and Flow project ids.

## Windows and macOS notes

Every setting has a **CLI flag** as well as an environment variable, because
`DRY_RUN=true node …` is not valid syntax in cmd or PowerShell:

```bash
node fb/publish.mjs --dry-run --workflows=tip --tip-id=css-clamp-fluid-type
```

Precedence is **shell environment → CLI flag → `.env`**. The npm scripts all use flags,
so they work in any shell.

| Concern | Handling |
|---|---|
| Chrome location | auto-detected per OS; override with `FLOW_CHROME_PATH` |
| Profile in use by another window | detected via Chrome's own `SingletonLock`, no `/proc` |
| X11 / Wayland | forced to X11 on **Linux only**; ignored elsewhere |
| Localised Downloads folder | `xdg-user-dir` is consulted on Linux (`~/Descargas` etc.) |
| Headless server / SSH | `npm run setup` fails the Display check — the browser needs a session |

Windows is the least-tested platform: the code no longer assumes Linux, but Chrome's
lock-file semantics differ there, so expect one round of fixes on first run.


---

# Run it daily (cron)

Two lines. `npm run setup` prints them with the paths already filled in — paste into
`crontab -e`:

```cron
# Reel at 1 PM — full pipeline, Reel only
0 13 * * * cd "/var/www/html/projects/project ideas/flow-pipline" && flock -n .cron.lock /home/karan/.nvm/versions/node/v24.16.0/bin/node flow-pipeline.mjs --workflows=reel >> output/facebook/logs/cron.log 2>&1

# Tip posts at 3, 5, 7 and 9 PM
0 15,17,19,21 * * * cd "/var/www/html/projects/project ideas/flow-pipline" && flock -n .cron.lock /home/karan/.nvm/versions/node/v24.16.0/bin/node fb/publish.mjs --workflows=tip >> output/facebook/logs/cron.log 2>&1
```

Five posts a day: one Reel, four tips. Cron takes `15,17,19,21` in a single entry, so the
four tip slots are one line, not four.

## Why each part is there

| Part | Why it is not optional |
|---|---|
| absolute node path | node is under nvm, invisible to cron's PATH — otherwise `node: command not found`. **Revisit after an nvm upgrade**, the version is in the path. |
| quoted project path | it contains spaces |
| `flock -n .cron.lock` | the 1 PM run can take 45 minutes; if it overran to 3 PM the tip run would start a second Chrome on the same profile and both would fail. `-n` makes the later run exit instead. |
| `>> …/cron.log 2>&1` | without it cron mails output nowhere and there is no record |

No `DISPLAY` plumbing is needed: the pipeline sets `DISPLAY=:0` itself when the variable
is absent (`flow-pipeline.mjs:34`), and starts its own Chrome if none is running.

## Day to day

```bash
crontab -l                                   # what is scheduled
tail -f output/facebook/logs/cron.log        # watch it work
crontab -e                                   # comment a line out to pause
```

## For an always-on machine

- **Keep it logged in.** The pipeline drives a visible Chrome, so a locked screen is fine
  but a logged-out session is not.
- **Enable GNOME automatic login.** Without it a power cut reboots to the login screen and
  nothing runs until someone logs in physically — the single most likely way this stops.
- **Stop the lid suspending it**: `HandleLidSwitch=ignore` in `/etc/systemd/logind.conf`,
  or just leave the lid open.
- Idle suspend should be off (`gsettings get org.gnome.settings-daemon.plugins.power
  sleep-inactive-ac-type` → `'nothing'`).
- Cron does **not** catch up a missed slot. That only matters if the machine sleeps; if it
  becomes a problem, systemd user timers with `Persistent=true` do catch up.

## Housekeeping

Recovered downloads are deleted from `~/Downloads` after being copied into the project,
so the folder no longer grows by ~8 MB per run. `FLOW_KEEP_DOWNLOADS=1` keeps them.

Logs and screenshots under `output/facebook/logs/` are **not** pruned. Worth a glance
every few months; delete old ones freely, nothing reads them back.
