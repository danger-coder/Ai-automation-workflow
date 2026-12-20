import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

// A forced FLOW_TOPIC must reach STEP 6/7 even when STEP 1 is skipped.
test("forced FLOW_TOPIC is the topic before STEP 1 runs", () => {
  const out = execFileSync(process.execPath, [
    "--input-type=module", "-e",
    'const m = await import("./flow-pipeline.mjs"); console.log(JSON.stringify(m.VIDEO_TOPIC));',
  ], { env: { ...process.env, FLOW_TOPIC: "forced topic x" }, encoding: "utf8" });
  assert.equal(out.trim().split("\n").pop(), '"forced topic x"');
});
