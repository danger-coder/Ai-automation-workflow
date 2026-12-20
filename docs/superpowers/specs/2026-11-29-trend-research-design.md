# Trend research before topic selection — design

Date: 2026-11-29 · Status: awaiting approval

## Why
Topics today come from a hand-written bank or are invented by ChatGPT, with no
signal about what viewers in the niche actually watch. Reels land on topics
nobody searches for and get low views. The pipeline should only make a video on
a topic that is already proving itself on Shorts in the frontend niche.

## Goals
- Before STEP 1, research what Shorts are performing right now in the niche
  (CSS / JavaScript / React / HTML), from two sources:
  1. **YouTube search** on niche keywords, recent uploads only.
  2. **Competitor channels**' Shorts tabs.
- Rank by momentum and give ChatGPT the top winners; it picks one and makes an
  **original** version (our hook style, our format, our code) — never a copy.
- Log what it was inspired by, so you can see why a topic was chosen.

## Non-goals / anti-goals
- No copying titles or scripts verbatim. No re-uploading anyone's content.
- No paid APIs or API keys.
- Must not spend Flow credits on a run whose research silently produced junk.

## Approaches considered
| Approach | Trade-off | Verdict |
|---|---|---|
| **Scrape YouTube in the existing signed-in Chrome** (read `ytInitialData` JSON from search + channel Shorts pages) | Free, no setup, real view counts; can break if YouTube changes its page data | **Picked** |
| YouTube Data API v3 | Stable, but needs a Google Cloud key + quota, and Shorts aren't cleanly filterable | Rejected — setup cost |
| Ask ChatGPT (web search) "what's trending" | Zero code, but it guesses/hallucinates view counts | Rejected — no real signal |

Sources: **C — both search and competitors** (your choice).

## Design
**New module `fb/trends.mjs`** — `researchTrends(page)`:
- **Search:** for each query in `FLOW_TREND_QUERIES` (default: `css tricks`,
  `javascript tips`, `react tips`, `html css`, `frontend tips`), open YouTube
  results filtered to Shorts + this month, read title / views / upload age.
- **Competitors:** for each handle in `FLOW_TREND_CHANNELS`, open
  `youtube.com/@handle/shorts` (newest first), take the latest ~30, and score
  each against that channel's median views (an "outlier" = 3× median is a hit).
  Default list (my call, editable in `.env`): `@Fireship`, `@WebDevSimplified`,
  `@KevinPowell`, `@coding2go`, `@Hyperplexed`. I'll verify each handle exists
  during implementation and drop any that don't.
- **Score:** search results by views/day; competitor results by outlier ratio.
  Merge, drop off-niche titles, drop anything matching a topic in
  `.topic-history.json`, keep the top ~10.
- **Cache** to `.trend-cache.json` for 12 h so retries don't re-scrape.

**`fb/hooks.mjs`:** new mode `FLOW_HOOK_MODE=trend` (the new default). The plan
carries the trend list; the master prompt gets a block:
"PROVEN SHORTS IN THIS NICHE RIGHT NOW (title — views — age): …  Pick the one
with the strongest topic our page hasn't covered, teach the same idea in our own
hook style." ChatGPT also picks the best-fitting format from the six, and the
META block gains `FORMAT:` and `INSPIRED_BY:` lines.

**`flow-pipeline.mjs`:** plan + master prompt move from module load into STEP 1
(research needs the browser page). Research only runs when STEP 1 runs — cached
prompts and `FLOW_TOPIC` / `FLOW_HOOK` overrides skip it, as today.

**Failure behaviour (my call):** if research fails or finds nothing usable,
log a loud warning and fall back to the current bank/generate mix so the daily
post still goes out. `FLOW_TREND_REQUIRED=1` makes it stop before spending any
credits instead.

**Test command:** `npm run trends` prints the ranked list without running the
pipeline, so you can sanity-check results first.

## Left to the builder
Exact YouTube search filter param, `ytInitialData` paths, view/age string
parsing ("1.2M views", "3 days ago"), and off-niche keyword filter.
