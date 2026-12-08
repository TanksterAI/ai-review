// Errors to Sentry (src/sentry.js, through the kit's strict mode). The kit's own tests, in
// TanksterAI/mcp-workers, pin what an event may hold; these pin the wiring: a failure in the real
// handler or the Durable Object's alarm reaches Sentry without its message, the runtime still sees
// the error. Whether the vendored kit is still the canonical copy is the coverage check's job
// (sentry-coverage.js), which names a copy that differs.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { PrState } from "../src/pr-state.js";
import { report } from "../src/sentry.js";

const DSN = "https://publickey123@o1.ingest.de.sentry.io/42";
const CANARY = {
  diff: "canary-diff-line-const-apiKey-7731",
  token: "canary-ghs-token-0123456789abcdef",
  repo: "canary-private-repo-name-4410",
  review: "canary-review-comment-text-2288",
};
const message = `failed on ${CANARY.diff} ${CANARY.token} in ${CANARY.repo}: ${CANARY.review}`;
const allText = (calls) => calls.map((c) => `${c.url}\n${JSON.stringify(c.init.headers)}\n${c.init.body}`).join("\n");
const noLeak = (text) => {
  for (const [k, v] of Object.entries(CANARY)) assert.ok(!text.includes(v), `leaked (${k})`);
};

// The wiring: a failure in the real handler or the Durable Object's alarm reaches report(), and the
// runtime still sees the original error.
const realFetch = globalThis.fetch;
const capture = () => {
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return new Response("{}"); };
  return calls;
};
const restore = () => { globalThis.fetch = realFetch; };
const brokenLedger = { get: async () => { throw new Error(message); }, put: async () => { throw new Error(message); } };

test("a failing request is reported and still thrown", async () => {
  const calls = capture();
  const waits = [];
  try {
    const request = new Request("https://ai-review.test/healthz");
    await assert.rejects(worker.fetch(request, { SENTRY_DSN: DSN, LEDGER: brokenLedger, AI: {} }, { waitUntil: (p) => waits.push(p) }), (e) => e.message === message);
    await Promise.all(waits);
    assert.equal(calls.length, 1);
    noLeak(allText(calls));
    assert.match(calls[0].init.body, /in fetch/);
  } finally { restore(); }
});

test("without a DSN a failing request is thrown and nothing is sent", async () => {
  const calls = capture();
  try {
    await assert.rejects(worker.fetch(new Request("https://ai-review.test/healthz"), { LEDGER: brokenLedger, AI: {} }, { waitUntil() {} }), (e) => e.message === message);
    assert.equal(calls.length, 0);
  } finally { restore(); }
});

test("a failing alarm is reported and still thrown", async () => {
  const calls = capture();
  try {
    const ctx = { storage: { get: async () => { throw new Error(message); }, put: async () => {}, getAlarm: async () => null, setAlarm: async () => {} } };
    const pr = new PrState(ctx, { SENTRY_DSN: DSN });
    await assert.rejects(pr.alarm(), (e) => e.message === message);
    assert.equal(calls.length, 1);
    noLeak(allText(calls));
    assert.match(calls[0].init.body, /in alarm/);
  } finally { restore(); }
});

test("a Durable Object reset by a deploy is not reported; any other error is", async () => {
  const calls = [];
  const fetch = async (url, init) => void calls.push({ url, init });
  await report({ SENTRY_DSN: DSN }, new Error("Durable Object reset because its code was updated."), "alarm", { fetch });
  assert.equal(calls.length, 0);
  await report({ SENTRY_DSN: DSN }, new Error("Durable Object reset because its code was updated. (not quite)"), "alarm", { fetch });
  assert.equal(calls.length, 1);
  noLeak(allText(calls));
});

test("a deploy reset in the alarm is still thrown, and nothing is sent", async () => {
  const calls = capture();
  try {
    const reset = "Durable Object reset because its code was updated.";
    const ctx = { storage: { get: async () => { throw new Error(reset); }, put: async () => {}, getAlarm: async () => null, setAlarm: async () => {} } };
    const pr = new PrState(ctx, { SENTRY_DSN: DSN });
    await assert.rejects(pr.alarm(), (e) => e.message === reset);
    assert.equal(calls.length, 0);
  } finally { restore(); }
});
