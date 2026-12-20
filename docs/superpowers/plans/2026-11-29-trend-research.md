# Trend Research Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Before STEP 1, research which frontend Shorts are performing (YouTube search + competitor channels) and have ChatGPT build an original Reel on one of those proven topics.

**Architecture:** A new `fb/trends.mjs` fetches YouTube search and channel-Shorts HTML, parses `ytInitialData`, scores and ranks Shorts, and caches the result. `fb/hooks.mjs` gains a `trend` plan mode whose master prompt carries the ranked list. `flow-pipeline.mjs` builds the plan inside STEP 1 (async) instead of at module load.

**Tech Stack:** Node 24 ESM, global `fetch`, `node:test` + `node:assert/strict`. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-11-29-trend-research-design.md`

## Deviations from the spec, found during recon (2026-11-29)
- **Plain `fetch`, not the Chrome session.** Search and `/@handle/shorts` pages embed `var ytInitialData = {...};</script>` for anonymous requests, so no browser is needed. `npm run trends` works with Chrome closed.
- **No views/day.** Shorts lockups (`shortsLockupViewModel`) carry title + views but **no upload date**. And YouTube's date filters (`sp=EgQIBBAJ` this month, `EgQIBRAJ` this year) return mostly 1–200-view junk. So: **search** = unfiltered Shorts search, keep only Shorts ≥ `FLOW_TREND_MIN_VIEWS` (proven topics). **Channels** = the Shorts tab is newest-first, so a Short ≥ 3× the channel's median among its latest items is a *recent breakout*. Together they cover "proven" + "trending now".
- **De-dupe by source video.** Topic history holds long sentences that don't string-match titles. Instead: used source video ids go in `.trend-used.json`, and the existing topic history still goes to ChatGPT as "do not repeat".

## Global Constraints
- No API keys, no paid services, no new npm dependencies.
- Requests send `Accept-Language: en-US,en;q=0.9` and a desktop Chrome UA. 15 s timeout per request. Requests run one after another (≤ 10 per research run).
- Default queries: `css tricks`, `javascript tips`, `react tips`, `html css`, `frontend tips` (search URL `https://www.youtube.com/results?search_query=<q>&sp=EgIQCQ%253D%253D`, which is the Shorts filter).
- Default channels: `@Fireship`, `@WebDevSimplified`, `@KevinPowell`, `@coding2go`, `@Hyperplexed` (all verified as HTTP 200 on 2026-11-29).
- Env: `FLOW_TREND_QUERIES`, `FLOW_TREND_CHANNELS` (comma lists), `FLOW_TREND_MIN_VIEWS=20000`, `FLOW_TREND_MIN_RATIO=3`, `FLOW_TREND_LIMIT=10`, `FLOW_TREND_CACHE=./.trend-cache.json`, `FLOW_TREND_CACHE_HOURS=12`, `FLOW_TREND_USED=./.trend-used.json`, `FLOW_TREND_REQUIRED=1` (stop instead of falling back).
- `FLOW_HOOK_MODE` default becomes `trend`. `bank|generate|mix` keep their current behaviour. `FLOW_HOOK` / `FLOW_TOPIC` overrides still win and skip research.
- The research must never spend credits: it runs before ChatGPT, and with `FLOW_TREND_REQUIRED=1` an empty result throws before STEP 1 sends anything.
- The project is not a git repo, so there are no commit steps. Run `npm test` at the end of each task instead.

## Review Focus
1. **YouTube serves a consent/bot page or changes its markup** → `extractShorts` returns `[]`, research reports an error, and the pipeline falls back with a warning. It must not throw a JSON parse error. (Task 1 test `extractShorts returns [] without ytInitialData`)
2. **One channel 404s or times out** → the other sources are still used, and the failure shows up in `errors`. (Task 2 test `one failing source does not sink the run`)
3. **View strings in odd forms** (`"1 view"`, `"No views"`, `"1,234 views"`, `"2.5K views"`, `"1.2M views"`, `"1B views"`) parse exactly. (Task 1 test `parseViews`)
4. **ChatGPT returns a bad `FORMAT:` or omits `INSPIRED_BY:`** → format falls back to a valid key, inspiredBy is null, and the run continues. (Task 3 test `readPlanMeta tolerates bad FORMAT`)
5. **Corrupt or stale cache file** → it is ignored and fresh data is fetched. (Task 2 test `corrupt cache is ignored`)

---

### Task 1: Parsing and scoring (`fb/trends.mjs`, pure functions)

**Files:**
- Create: `fb/trends.mjs`
- Create: `test/trends.test.mjs`
- Modify: `package.json` (scripts: `"test": "node --test test/"`, `"trends": "node fb/trends.mjs"`)

**Interfaces:**
- Produces (all exported from `fb/trends.mjs`):
  - `parseViews(text: string): number`
  - `extractShorts(html: string): Array<{ id: string, title: string, views: number }>`
  - `isOnNiche(title: string): boolean`
  - `scoreSearch(items, { query: string, minViews: number }): Trend[]`
  - `scoreChannel(items, { channel: string, minRatio: number }): Trend[]`
  - `rankTrends(trends: Trend[], { used: string[], limit: number }): Trend[]`
  - `Trend = { id, title, views, source: "search"|"channel", query?: string, channel?: string, ratio?: number, score: number, url: string }` where `url = https://www.youtube.com/shorts/<id>`

- [ ] **Step 1: Write the failing tests** in `test/trends.test.mjs`. Build fixtures with a helper `page(lockups)` that returns `` `<script>var ytInitialData = ${JSON.stringify({ contents: { a: lockups.map(l => ({ shortsLockupViewModel: l })) } })};</script>` ``, where each lockup has the real shape `{ entityId: "shorts-shelf-item-<id>", onTap: { innertubeCommand: { reelWatchEndpoint: { videoId: "<id>" } } }, overlayMetadata: { primaryText: { content: "<title>" }, secondaryText: { content: "<views>" } } }`.
  - `parseViews`: `"1 view"→1`, `"No views"→0`, `"1,234 views"→1234`, `"36K views"→36000`, `"2.5K views"→2500`, `"1.2M views"→1200000`, `"1B views"→1e9`, `""→0`.
  - `extractShorts returns [] without ytInitialData`: `extractShorts("<html>consent</html>")` deep-equals `[]`; so does `"var ytInitialData = {broken;</script>"`.
  - `extractShorts reads nested lockups`: two lockups nested at different depths → `[{id,title,views}, …]` in document order. A lockup missing `reelWatchEndpoint` takes its id from `entityId` with the `shorts-shelf-item-` prefix removed.
  - `isOnNiche`: true for `"Positioning in CSS is too easy now"`, `"React useRef vs useState"`, `"JavaScript array trick"`, `"Tailwind tip"`; false for `"Front-end fast money with Adam Argyle"` and `"My morning routine"`.
  - `scoreSearch` drops items under `minViews` and items failing `isOnNiche`. Each kept item gets `source:"search"`, `query`, and `score === Math.log10(views)`.
  - `scoreChannel` with views `[10k,10k,10k,10k,50k]`, `minRatio:3` → only the 50k item survives, with `ratio === 5`, `score === Math.log10(50000) + Math.log2(5)`, `source:"channel"`. Fewer than 5 items → `[]` (a median that small means nothing).
  - `rankTrends`: removes duplicate ids (keeps the higher score), removes ids in `used`, sorts by score descending, and cuts to `limit`.

- [ ] **Step 2: Run** `npm test`. Expected: FAIL, because `fb/trends.mjs` does not exist yet.

- [ ] **Step 3: Implement the functions above in `fb/trends.mjs`.**
  - `extractShorts`: regex `/var ytInitialData = (\{.*?\});<\/script>/s` → `JSON.parse` in try/catch → recursive walk collecting every `shortsLockupViewModel`.
  - `parseViews`: strip commas, match `([\d.]+)\s*([KMB])?`, multiply by 1e3/1e6/1e9, `Math.round`.
  - `isOnNiche`: case-insensitive word regex over `css|html|javascript|js|typescript|react|next\.?js|vue|svelte|tailwind|frontend|front-end dev|web dev|flexbox|grid|dom|browser|usestate|useeffect|useref|hook|array|promise|async|api|selector|animation`. "Front-end fast money" fails because the pattern needs `front-end dev`, not bare `front-end`.

- [ ] **Step 4: Run** `npm test`. Expected: all Task 1 tests PASS.

---

### Task 2: Fetching, caching, used-ids and CLI (`fb/trends.mjs`)

**Files:**
- Modify: `fb/trends.mjs`
- Modify: `test/trends.test.mjs`
- Modify: `.env.example` (document every `FLOW_TREND_*` var from Global Constraints, with defaults)
- Modify: `.gitignore` if present (add `.trend-cache.json`, `.trend-used.json`)

**Interfaces:**
- Consumes: Task 1 exports.
- Produces:
  - `researchTrends(opts?): Promise<{ trends: Trend[], errors: string[], fromCache: boolean }>`, where `opts = { queries?, channels?, minViews?, minRatio?, limit?, cacheFile?, cacheHours?, usedFile?, fetchHtml?: (url) => Promise<string>, now?: () => number }`. Every default comes from env per Global Constraints.
  - `rememberTrend(id: string, usedFile?): void`, which keeps the last 50 ids, newest first.
  - `trendConfig(): { queries, channels, minViews, minRatio, limit }` (read by the CLI and the pipeline log).

- [ ] **Step 1: Write failing tests** (inject `fetchHtml` and temp files under `os.tmpdir()`, no network):
  - `aggregates search and channel sources`: the fake fetch returns fixture HTML per URL. The result has both sources, is ranked, and `fromCache === false`.
  - `one failing source does not sink the run`: the fetch throws for the `@KevinPowell` URL. Trends from the others are still present, and `errors` has one entry containing `KevinPowell`.
  - `fresh cache is reused`: a second call within `cacheHours` (same `now`) makes zero fetch calls and returns `fromCache === true`.
  - `stale cache refetches`: with `now` advanced past `cacheHours`, fetch is called again.
  - `corrupt cache is ignored`: the cache file holds `"{not json"`, fetch is called, and the result is fine.
  - `used ids are excluded`: after `rememberTrend("abc")`, a trend with id `abc` is absent, even when it is served from cache (filter at read time, not only at write time).
  - `empty everywhere`: all fetches return `"<html></html>"` → `trends: []`, and `errors` says no Shorts were parsed.

- [ ] **Step 2: Run** `npm test`. Expected: the new tests FAIL.

- [ ] **Step 3: Implement `researchTrends`, `rememberTrend`, `trendConfig`, and the default `fetchHtml`** (`fetch` with an `AbortSignal.timeout(15000)`, the headers from Global Constraints, and a throw on non-2xx). The cache stores `{ at, trends }` *before* filtering by used ids. Channel URL: `https://www.youtube.com/<handle>/shorts`. A source that parses to zero Shorts adds a `"<source>: no Shorts parsed (page changed or blocked?)"` error.

- [ ] **Step 4: Add the CLI.** When `process.argv[1]` resolves to this file: load `.env` the way `fb/config.mjs` does (import it for side effects), run `researchTrends()`, and print one line per trend: `score  views  source(query|channel ratio×)  title  url`. Then print errors, and exit with code 1 when `trends` is empty.

- [ ] **Step 5: Run** `npm test` (expect all PASS), then run `npm run trends` live. Expected: at least 5 ranked frontend Shorts, each ≥ 20K views or ≥ 3× its channel median, and no errors. Paste the output into the task report.

---

### Task 3: Trend plan mode and master prompt (`fb/hooks.mjs`)

**Files:**
- Modify: `fb/hooks.mjs` (`pickPlan` ~L250, `buildMasterPrompt` ~L322)
- Create: `test/hooks.test.mjs`

**Interfaces:**
- Consumes: the `Trend` shape from Task 1.
- Produces:
  - `pickPlan({ trends = [] } = {})`. In trend mode with trends present it returns `{ ...base, hook: null, topic: null, format: forcedFormat || null, source: "trend", trends }`. In trend mode with no trends it returns the `mix` result with `fallback: true`. Forced overrides are unchanged and checked first.
  - `buildMasterPrompt(plan)`. With `plan.trends?.length` the prompt contains the trend block. With `plan.format === null` it lists all six formats (name + segment roles) and asks for one. Otherwise it behaves exactly as today.
  - `readPlanMeta(meta: string): { topic: string|null, format: string, inspiredBy: string|null }`. `format` is always a valid `FORMATS` key: the `FORMAT:` value if valid, else the plan's format, else `"stop-doing"`. Signature: `readPlanMeta(meta, fallbackFormat)`.

- [ ] **Step 1: Write failing tests:**
  - `trend mode picks trends`: `FLOW_HOOK_MODE` unset, `pickPlan({ trends:[t] })` → `source === "trend"`, `format === null`.
  - `trend mode falls back when empty`: `pickPlan({ trends:[] })` → `source` is `"bank"` or `"generated"`, and `fallback === true`.
  - `FLOW_TOPIC still wins`: with env `FLOW_TOPIC=x` → `source === "forced"`, even with trends supplied. Restore env after.
  - `prompt carries trends`: `buildMasterPrompt({ ...plan, aspect:"9:16", delimiter:"|||" })` includes each trend's title, its views formatted like `45K`, and its id. It also includes the line `FORMAT: <one of: stop-doing, before-after, spot-the-bug, x-vs-y, hidden-gem, three-things>`, the line `INSPIRED_BY: <the video id of the Short you built on>`, and the line `TOPIC:`.
  - `prompt without trends is unchanged`: a bank plan's prompt contains neither `PROVEN SHORTS` nor `INSPIRED_BY`.
  - `readPlanMeta tolerates bad FORMAT`: `"TOPIC: a\nFORMAT: banana\n"` with fallback `null` → `{ topic:"a", format:"stop-doing", inspiredBy:null }`; `"FORMAT: x-vs-y\nINSPIRED_BY: abc123"` → `format:"x-vs-y"`, `inspiredBy:"abc123"`.

- [ ] **Step 2: Run** `npm test`. Expected: the new tests FAIL.

- [ ] **Step 3: Implement.** The trend block goes right after the TOPIC line, with this wording (exact copy):

```
PROVEN SHORTS IN THIS NICHE RIGHT NOW (id — title — views — why it counts):
<one line per trend: `<id> — "<title>" — <45K> views — <search: "<query>" | breakout: <ratio>× @channel's median>`>
Pick the ONE whose underlying topic is strongest for frontend developers and that our page has not covered. Teach that same idea as an ORIGINAL Reel: your own hook in the style below, your own code example, your own format. Never reuse their title, wording or code.
```

  When trends are present, the hook line reuses the existing "invent a brand-new one" branch and the topic line says "the topic of the Short you picked, made specific and fixable in under six lines". The `avoid` history list still goes in.

- [ ] **Step 4: Run** `npm test`. Expected: all PASS.

---

### Task 4: Wire into the pipeline (`flow-pipeline.mjs`)

**Files:**
- Modify: `flow-pipeline.mjs` L166-174 (plan at module load), L395-540 (`extractPromptsFromChatGPT`)

**Interfaces:**
- Consumes: `researchTrends`, `rememberTrend`, `trendConfig` (Task 2); `pickPlan`, `buildMasterPrompt`, `readPlanMeta` (Task 3).

- [ ] **Step 1: Replace the module-load plan** with `let PLAN = null; let VIDEO_HOOK = null; let VIDEO_TOPIC = null;` plus `async function planReel()`. It works like this:
  - Unless `FLOW_HOOK`/`FLOW_TOPIC` is set or `FLOW_HOOK_MODE` is not `trend`, it calls `researchTrends()` and logs `STEP 0 ▶ Researching trending Shorts (N queries, M channels) …`, then the top 5 as `STEP 0 ▶ <views> <title>`, then any errors as `STEP 0 ⚠`.
  - When trends are empty and `FLOW_TREND_REQUIRED === "1"`, it throws `STEP 0 ✖ No trending Shorts found and FLOW_TREND_REQUIRED=1 — stopping before any credits are spent.`
  - When trends are empty otherwise, it logs `STEP 0 ⚠ No trend data — falling back to the hook bank / generated topics.`
  - Finally it sets `PLAN = pickPlan({ trends })`, `VIDEO_HOOK`, `VIDEO_TOPIC`.
  - Check every other reference to `PLAN`, `MASTER_PROMPT`, `VIDEO_HOOK`, `VIDEO_TOPIC` in the file (grep). None may run before `planReel()` resolves, or each must tolerate null.

- [ ] **Step 2: In `extractPromptsFromChatGPT`:**
  - `await planReel()` first, and build the master prompt there.
  - Log the format as `FORMATS[PLAN.format]?.name ?? "ChatGPT picks"`.
  - After parsing META, call `readPlanMeta(meta, PLAN.format)` and assign `PLAN.format`. When `inspiredBy` is set, log `STEP 1 ▶ Inspired by: https://www.youtube.com/shorts/<id>` and call `rememberTrend(inspiredBy)`, next to the existing `rememberTopic` call (only after a successful parse).
  - Add `inspiredBy` to the prompts-cache JSON.
  - Strip `FORMAT:` and `INSPIRED_BY:` lines before they reach `flow-metadata.txt` consumers. Simplest: add them to the key-normalising regex at L427 so they parse, then remove those two lines from the saved metadata.

- [ ] **Step 3: Verify without spending credits.** Run `FLOW_STEPS=chatgpt npm run pipeline -- --account=chy`. Expected log:
  - STEP 0 lists real trends.
  - STEP 1 logs `Inspired by: …` and a format name.
  - `flow-metadata.txt` has TITLE/VOICEOVER/DESCRIPTION/TAGS/TOPIC and no FORMAT/INSPIRED_BY lines.
  - `flow-prompts.json` has `inspiredBy`.
  - `.trend-used.json` holds that id.

- [ ] **Step 4: Verify fallback.** Run with `FLOW_TREND_QUERIES=zzqqxx FLOW_TREND_CHANNELS=@nonexistent-handle-zz FLOW_TREND_CACHE=/tmp/x.json FLOW_STEPS=chatgpt`. Expected: the warning, then a bank/generated plan. Then add `FLOW_TREND_REQUIRED=1`. Expected: the STEP 0 ✖ error, and ChatGPT is never opened. Finally run `npm test`: all PASS.
