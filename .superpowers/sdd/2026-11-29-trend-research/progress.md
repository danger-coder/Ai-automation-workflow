# SDD ledger — plan: docs/superpowers/plans/2026-11-29-trend-research.md
Ruling: not a git repo — no worktree/commits; originals backed up to .superpowers/sdd/2026-11-29-trend-research/backup/ — cost if wrong: none, backups restore
Pre-flight: T2 consumes T1 Trend shape; T3 consumes Trend; T4 consumes T2+T3 exports — names consistent
Task 1: complete (tests: npm test → 14/14 pass)
Task 1/2: Ruling: wrote Task 1 and Task 2 tests in one RED pass (same file, same module) — saves a cycle; both were watched failing (module missing) — cost if wrong: none
Task 2: complete (tests: npm test → 14/14 pass; live npm run trends → 10 trends, 0 errors)
Task 2: Ruling: test script is node --test "test/*.test.mjs" — Node 24 treats a bare dir arg as a file — cost: none
Task 3: complete (tests: npm test → 22/22 pass)
Task 4: complete (tests: npm test → 22/22; live FLOW_STEPS=chatgpt on chy → trend picked 4CYkhXIDxeQ, format before-after, metadata clean, cache has inspiredBy; FLOW_TREND_REQUIRED=1 with bogus sources → STEP 0 ✖ before ChatGPT)
Task 4: Ruling: fallback (non-required) path verified by unit tests only, not a second live ChatGPT run — avoids a redundant ChatGPT generation — cost if wrong: low, pickPlan fallback is covered by test "trend mode falls back when empty"
Task 4: Ruling: restored flow-metadata.txt, flow-prompts.json, .topic-history.json and removed .trend-used.json after the live test — test run should not burn a topic or change the next run's state — cost: none
Final review: opus reviewer — 0 critical, 2 important, 9 minor
Final: fixed META "format:" truncation (re-graded Important) — readPlanMeta strips only its own key spans, case-sensitive keys, last match wins — test "readPlanMeta strips only plan fields and never eats caption text" RED→GREEN, suite 30/30
Final: fixed malformed/future cache crash (Important) — validTrend + age>=0 — tests "malformed cache entries force a refetch", "cache from the future forces a refetch", "prompt tolerates a channel trend without ratio" RED→GREEN, suite 30/30
Final: fixed INSPIRED_BY not matched to trend ids (re-graded Minor→Important: a lost id lets the same source Short repeat) — test "readPlanMeta matches INSPIRED_BY against known trend ids" RED→GREEN
Final: fixed forced FLOW_TOPIC lost when STEP 1 skipped (re-graded Minor→Important: regression) — test "forced FLOW_TOPIC is the topic before STEP 1 runs" RED→GREEN
Final: fixed (came free with the readPlanMeta rewrite) display-name FORMAT and empty-field over-read — tests RED→GREEN
Final: Ruling: kept readPlanMeta.topic line-anchored (null on one-line META) — the pipeline reads TOPIC itself after normalising; readPlanMeta.topic is unused there — cost if wrong: none today
Final: minor (deferred): fully-used fresh cache / config change not refetched until cache expires (12 h)
Final: minor (deferred): parseViews NaN on "No views." style strings
Final: minor (deferred): non-numeric FLOW_TREND_* env values not validated
Final: minor (deferred): channel with <5 Shorts gives no error line; plan.fallback flag unused
Final: minor (deferred): worst case ~150 s research if every request hangs
Final: Ruling: kept the workspace backup/ dir instead of deleting the workspace — project is not a git repo, backups are the only undo — cost: a few KB
