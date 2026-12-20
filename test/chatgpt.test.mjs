import { test } from "node:test";
import assert from "node:assert/strict";
import { askChatGPT } from "../fb/chatgpt.mjs";

// Minimal page: `bodyAfter` decides the reply text from how many chats were
// opened, prompts sent and reloads done so far.
function fakePage(bodyAfter, { streamingPolls = 0 } = {}) {
  const s = { gotos: 0, sends: 0, reloads: 0, polls: 0, open: false };
  const el = (sel) => ({
    first() { return this; },
    waitFor: async () => {},
    click: async () => { if (/send/i.test(sel)) { s.sends++; s.open = true; } },
    fill: async () => {},
    press: async () => {},
    isVisible: async () => /stop/i.test(sel) && s.polls <= streamingPolls,
  });
  return {
    s,
    goto: async () => { s.gotos++; s.open = false; },
    reload: async () => { s.reloads++; },
    locator: el,
    evaluate: async () => { if (!s.open) return [0, ""]; s.polls++; return [1, bodyAfter(s)]; },
  };
}
const fast = { pollMs: 1, blankPolls: 5, finishTimeoutMs: 2_000 };

test("a normal reply is returned without reloading or re-asking", async () => {
  const page = fakePage(() => "hello");
  assert.equal(await askChatGPT(page, "q", fast), "hello");
  assert.deepEqual([page.s.sends, page.s.reloads], [1, 0]);
});

test("a finished but blank reply is recovered by reloading the chat", async () => {
  const page = fakePage((s) => (s.reloads ? "hello" : ""));
  assert.equal(await askChatGPT(page, "q", fast), "hello");
  assert.deepEqual([page.s.sends, page.s.reloads], [1, 1]);
});

test("a reply still blank after the reload is asked once more in a new chat", async () => {
  const page = fakePage((s) => (s.sends > 1 ? "hello" : ""));
  assert.equal(await askChatGPT(page, "q", fast), "hello");
  assert.deepEqual([page.s.gotos, page.s.sends], [2, 2]);
});

test("a reply that is always blank gives up after two asks", async () => {
  const page = fakePage(() => "");
  assert.equal(await askChatGPT(page, "q", fast), "");
  assert.equal(page.s.sends, 2);
});

test("an empty body while ChatGPT is still working is not treated as blank", async () => {
  const page = fakePage((s) => (s.polls > 30 ? "hello" : ""), { streamingPolls: 30 });
  assert.equal(await askChatGPT(page, "q", fast), "hello");
  assert.deepEqual([page.s.sends, page.s.reloads], [1, 0]);
});
