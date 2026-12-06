// Approval only on a review drafted by a model trusted to approve
// (APPROVE_DRAFTERS). A weak model that finds nothing has not shown the code
// is sound, so its review sets the status but approves nothing, and an
// earlier approval of the App's is withdrawn.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PrState, approveDrafters, trustAfter } from "../src/pr-state.js";
import { SUMMARY_BASE } from "../src/review-run.js";
import { doCtx, memoryStorage } from "./helpers.js";

const NOW = Date.UTC(2026, 11, 6, 22, 0, 0);
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const SONNET = "anthropic:claude-sonnet-5-5";
const LITE = "gemini:gemini-3.5-flash-lite";
const ENV = { APPROVE_DRAFTERS: `${SONNET}, anthropic:claude-opus-5-5` };

async function make({ env = ENV, state = {}, decision = null } = {}) {
  const storage = memoryStorage();
  const calls = [];
  const w = { decision, summary: null };
  const fx = {
    calls,
    async canWrite() { return true; },
    async comment() {},
    async pullRequest() { calls.push(["pullRequest"]); return { state: "open", draft: false, head: { sha: HEAD } }; },
    async ownThreads() { return []; },
    async resolveThread() { return true; },
    async reviewDecision() { calls.push(["reviewDecision"]); return w.decision; },
    async approve(_r, _p, review) { calls.push(["approve", review.commitId]); w.decision = { state: "APPROVED", commitId: review.commitId, id: 900, approvedIds: [900] }; },
    async postReview(_r, _p, review) { calls.push(["postReview", review.event]); return { event: review.event }; },
    async dismissReview(_r, _p, id) { calls.push(["dismiss", id]); return true; },
    async upsertSummary(_r, _p, _id, body) { w.summary = body; return 1; },
  };
  const obj = new PrState(doCtx(storage), env, { now: () => NOW, effects: fx });
  await storage.put("key", { repo: "TanksterAI/agent-os", pr: 53 });
  await storage.put(SUMMARY_BASE, "### Tankster AI Review");
  await storage.put("state", { lastReviewed: HEAD, lastCompleteReviewed: HEAD, paused: false, closed: false, ...state });
  return { obj, storage, fx, w, calls };
}

async function decide(m, item = {}) {
  await m.obj.outbox({ type: "decide", ...item });
  for (let i = 0; i < 20 && ((await m.storage.get("outbox")) ?? []).length; i++) {
    m.obj.ctx.storage.alarm = null;
    await m.obj.alarm();
  }
}
const approved = (calls) => calls.filter((c) => c[0] === "approve");

test("the trusted list is read from APPROVE_DRAFTERS; unset means every complete review may approve", () => {
  assert.equal(approveDrafters({}), null);
  assert.equal(approveDrafters({ APPROVE_DRAFTERS: "  " }), null);
  assert.deepEqual([...approveDrafters(ENV)], [SONNET, "anthropic:claude-opus-5-5"]);
});

test("trust follows the drafters and, for an incremental review, the commits before it", () => {
  const trusted = approveDrafters(ENV);
  assert.equal(trustAfter({ trusted, drafters: [SONNET], full: true }), true);
  assert.equal(trustAfter({ trusted, drafters: [SONNET, LITE], full: true }), false, "one weak batch is enough to lose it");
  assert.equal(trustAfter({ trusted, drafters: [], full: true }), true, "nothing to draft (no reviewable file)");
  assert.equal(trustAfter({ trusted, drafters: [SONNET], full: false, since: OLD, trustedThrough: OLD }), true);
  assert.equal(trustAfter({ trusted, drafters: [SONNET], full: false, since: OLD, trustedThrough: null }), false,
    "a trusted review of the last commits does not vouch for earlier ones a weak model read");
  assert.equal(trustAfter({ trusted, drafters: [SONNET], full: false, since: null }), true, "a first review covers everything");
  assert.equal(trustAfter({ trusted: null, drafters: [LITE], full: true }), true, "no list: as before");
});

test("a complete review by a weak model approves nothing, says why, and withdraws the App's standing approval", async () => {
  const m = await make({ state: { trustedThrough: null, lastDrafters: [LITE] }, decision: { state: "APPROVED", commitId: OLD, id: 41, approvedIds: [41] } });
  await decide(m);
  assert.equal(approved(m.calls).length, 0);
  assert.deepEqual(m.calls.filter((c) => c[0] === "dismiss"), [["dismiss", 41]]);
  assert.match(m.w.summary, /Automatic approval withheld/);
  assert.match(m.w.summary, /gemini-3\.5-flash-lite/);
  assert.match(m.w.summary, /not trusted to approve/);
  assert.equal(m.calls.filter((c) => c[0] === "postReview").length, 0, "a dismissal GitHub accepted needs no change request");
});

test("a refused dismissal requests changes instead, so no approval of the App's still counts", async () => {
  const m = await make({ state: { trustedThrough: null, lastDrafters: [LITE] }, decision: { state: "APPROVED", commitId: OLD, id: 41, approvedIds: [41] } });
  m.fx.dismissReview = async () => false;
  await decide(m);
  assert.deepEqual(m.calls.filter((c) => c[0] === "postReview"), [["postReview", "REQUEST_CHANGES"]]);
  assert.equal(approved(m.calls).length, 0);
});

test("a review the trusted model drafted approves as before", async () => {
  const m = await make({ state: { trustedThrough: HEAD, lastDrafters: [SONNET] } });
  await decide(m);
  assert.deepEqual(approved(m.calls), [["approve", HEAD]]);
});

test("a writer's explicit approve stays their call, whatever drafted the review", async () => {
  const m = await make({ state: { trustedThrough: null, lastDrafters: [LITE] } });
  await decide(m, { force: true });
  assert.deepEqual(approved(m.calls), [["approve", HEAD]]);
});

test("with no list set, a weak model's complete review approves (the earlier behaviour)", async () => {
  const m = await make({ env: {}, state: { trustedThrough: null, lastDrafters: [LITE] } });
  await decide(m);
  assert.deepEqual(approved(m.calls), [["approve", HEAD]]);
});

test("complete() records whether the head is trusted, from the drafters the run used", async () => {
  const cases = [
    { drafters: [SONNET], full: true, before: {}, want: HEAD },
    { drafters: [LITE], full: true, before: {}, want: null },
    { drafters: [SONNET], full: false, before: { lastCompleteReviewed: OLD, trustedThrough: OLD }, want: HEAD },
    { drafters: [SONNET], full: false, before: { lastCompleteReviewed: OLD, trustedThrough: null }, want: null },
  ];
  for (const c of cases) {
    const m = await make({ state: { lastReviewed: OLD, lastCompleteReviewed: null, ...c.before } });
    await m.storage.put("job:j1", { id: "j1", full: c.full, claimedBy: "worker", claimedAt: NOW, createdAt: NOW });
    await m.obj.complete({ jobId: "j1", runId: "worker", reviewedSha: HEAD, fullCoverage: true, drafters: c.drafters });
    const st = await m.storage.get("state");
    assert.equal(st.trustedThrough, c.want, JSON.stringify(c));
    assert.deepEqual(st.lastDrafters, c.drafters);
  }
});
