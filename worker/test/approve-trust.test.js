// Approval only on a review drafted by a model trusted to approve
// (APPROVE_DRAFTERS). A weak model that finds nothing has not shown the code
// is sound, so its review sets the status but approves nothing, and an
// earlier approval of the App's is withdrawn.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PrState, approveDrafters, markHolds, trustAfter } from "../src/pr-state.js";
import { SUMMARY_BASE, draftersOfRun, RUN } from "../src/review-run.js";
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
    async upsert() {},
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
  const m = await make({ state: { trustedThrough: HEAD, trustedBy: [SONNET], lastDrafters: [SONNET] } });
  await decide(m);
  assert.deepEqual(approved(m.calls), [["approve", HEAD]]);
});

test("a trust mark holds only while every model it rests on is on the list", async () => {
  const list = approveDrafters(ENV);
  assert.equal(markHolds({ trustedThrough: HEAD, trustedBy: [SONNET] }, list), true);
  assert.equal(markHolds({ trustedThrough: HEAD, trustedBy: [SONNET, "anthropic:claude-haiku-5-5"] }, list), false);
  assert.equal(markHolds({ trustedThrough: HEAD }, list), false, "made with drafters unknown, or under no list");
  assert.equal(markHolds({ trustedThrough: HEAD }, null), true);
  const none = await make({ state: { trustedThrough: HEAD, lastDrafters: [LITE] } });
  await decide(none);
  assert.equal(approved(none.calls).length, 0, "made while the list was unset");
  const narrower = await make({ env: { APPROVE_DRAFTERS: "anthropic:claude-opus-5-5" }, state: { trustedThrough: HEAD, trustedBy: [SONNET], lastDrafters: [SONNET] } });
  await decide(narrower);
  assert.equal(approved(narrower.calls).length, 0, "Sonnet taken off the list");
  assert.match(narrower.w.summary, /different list of models/);
  const wider = await make({ env: { APPROVE_DRAFTERS: `${ENV.APPROVE_DRAFTERS},gemini:gemini-9` }, state: { trustedThrough: HEAD, trustedBy: [SONNET], lastDrafters: [SONNET] } });
  await decide(wider);
  assert.deepEqual(approved(wider.calls), [["approve", HEAD]], "adding a model keeps marks");
});

test("complete(): an earlier mark that no longer holds cannot carry trust forward, incrementally or through unknown drafters", async () => {
  const H1 = OLD;
  // H1 was trusted because Haiku drafted it; Haiku has since left the list.
  const inc = await make({ state: { lastReviewed: H1, lastCompleteReviewed: H1, trustedThrough: H1, trustedBy: ["anthropic:claude-haiku-5-5"] } });
  await inc.storage.put("job:j1", { id: "j1", full: false, claimedBy: "worker", claimedAt: NOW, createdAt: NOW });
  await inc.obj.complete({ jobId: "j1", runId: "worker", reviewedSha: HEAD, fullCoverage: true, drafters: [SONNET], since: H1 });
  assert.equal((await inc.storage.get("state")).trustedThrough, null, "a Sonnet increment over a mark that no longer holds");
  const dup = await make({ state: { lastReviewed: HEAD, lastCompleteReviewed: null, trustedThrough: HEAD, trustedBy: ["anthropic:claude-haiku-5-5"] } });
  await dup.storage.put("job:j1", { id: "j1", full: false, claimedBy: "worker", claimedAt: NOW, createdAt: NOW });
  await dup.obj.complete({ jobId: "j1", runId: "worker", reviewedSha: HEAD, fullCoverage: true, drafters: null, since: null });
  assert.equal((await dup.storage.get("state")).trustedThrough, null, "a duplicate run does not re-stamp it");
  // A holding mark carries forward, and its models go with it.
  const ok = await make({ state: { lastReviewed: H1, lastCompleteReviewed: H1, trustedThrough: H1, trustedBy: ["anthropic:claude-opus-5-5"] } });
  await ok.storage.put("job:j1", { id: "j1", full: false, claimedBy: "worker", claimedAt: NOW, createdAt: NOW });
  await ok.obj.complete({ jobId: "j1", runId: "worker", reviewedSha: HEAD, fullCoverage: true, drafters: [SONNET], since: H1 });
  const st = await ok.storage.get("state");
  assert.equal(st.trustedThrough, HEAD);
  assert.deepEqual(st.trustedBy.sort(), ["anthropic:claude-opus-5-5", SONNET].sort());
});

test("a writer's forced approval at a head survives the ordinary decisions that follow, but not a new head", async () => {
  const m = await make({ state: { trustedThrough: null, lastDrafters: [LITE] } });
  await decide(m, { force: true });
  assert.deepEqual(approved(m.calls), [["approve", HEAD]]);
  // The resolve's thread webhooks queue ordinary decisions at once.
  await decide(m);
  await decide(m);
  assert.equal(m.calls.filter((c) => c[0] === "dismiss" || c[0] === "postReview").length, 0, "kept");
  // A new commit reviewed by the weak model: withdrawn.
  const NEW = "c".repeat(40);
  m.fx.pullRequest = async () => ({ state: "open", draft: false, head: { sha: NEW } });
  await m.storage.put("state", { ...(await m.storage.get("state")), lastCompleteReviewed: NEW, trustedThrough: null });
  await decide(m);
  assert.deepEqual(m.calls.filter((c) => c[0] === "dismiss"), [["dismiss", 900]]);
});

test("a writer's forced decision over an approval already standing at the head is kept too", async () => {
  // An approval of the App's at this head from before the gate (or a lost record).
  const m = await make({ state: { trustedThrough: null, lastDrafters: [LITE] }, decision: { state: "APPROVED", commitId: HEAD, id: 77, approvedIds: [77] } });
  await decide(m, { force: true });
  assert.equal(approved(m.calls).length, 0, "already approved: nothing new filed");
  assert.equal(await m.storage.get("forcedApproval"), HEAD);
  await decide(m);
  assert.equal(m.calls.filter((c) => c[0] === "dismiss" || c[0] === "postReview").length, 0, "the writer's call stands");
});

test("the dismissal message gives the same reason as the notice", async () => {
  for (const [why, pattern] of [["baseline", /Earlier commits/], ["unknown", /is not known/], ["policy", /different list of models/], ["drafter", /reviewed by a model that is not trusted/]]) {
    const m = await make({ state: { trustedThrough: null, lastDrafters: [SONNET], untrustedWhy: why }, decision: { state: "APPROVED", commitId: OLD, id: 41, approvedIds: [41] } });
    const msgs = [];
    m.fx.dismissReview = async (_r, _p, id, message) => { m.calls.push(["dismiss", id]); msgs.push(message); return true; };
    await decide(m);
    assert.equal(msgs.length, 1, why);
    assert.match(msgs[0], pattern, why);
  }
});

test("a failed notice does not stop the dismissals being confirmed", async () => {
  const m = await make({ state: { trustedThrough: null, lastDrafters: [LITE] }, decision: { state: "APPROVED", commitId: OLD, id: 41, approvedIds: [41] } });
  m.fx.upsertSummary = async () => { throw new Error("GitHub 502"); };
  const res = await m.obj.withholdUntrusted(m.fx, { repo: "TanksterAI/agent-os", pr: 53 }, HEAD, "tankster-ai-review", [LITE], "drafter");
  assert.deepEqual(m.calls.filter((c) => c[0] === "dismiss"), [["dismiss", 41]]);
  assert.ok(res && typeof res.holdUntil === "number", "the confirming hold is still returned");
  assert.ok(((await m.storage.get("outbox")) ?? []).some((x) => x.type === "decide" && x.noticeOnly), "the notice is retried");
});

test("a failed notice on the last step is retried, so the summary stops saying approved", async () => {
  const m = await make({ state: { trustedThrough: null, lastDrafters: [LITE] }, decision: { state: "APPROVED", commitId: OLD, id: 41, approvedIds: [41] } });
  let fail = true;
  m.fx.upsertSummary = async (_r, _p, _id, body) => { if (fail) { fail = false; throw new Error("GitHub 502"); } m.w.summary = body; return 1; };
  m.fx.dismissReview = async () => false; // the last step: changes requested, no hold
  await decide(m);
  assert.match(m.w.summary ?? "", /Automatic approval withheld/);
});

test("a reopen clears a writer's forced approval: the next ordinary decision meets the trust gate", async () => {
  const m = await make({ state: { trustedThrough: null, lastDrafters: [LITE] } });
  await decide(m, { force: true });
  assert.equal(await m.storage.get("forcedApproval"), HEAD);
  await m.obj.onEvent({ delivery: "d1", ev: { kind: "thread", action: "unresolved", repo: "TanksterAI/agent-os", pr: 53, sender: { login: "rishitank", bot: false }, threadId: "t1" } });
  assert.equal(await m.storage.get("forcedApproval"), undefined);
  // The thread resolved again: an ordinary decision, which the gate now stops.
  const before = m.calls.length;
  await decide(m);
  assert.equal(approved(m.calls.slice(before)).length, 0);
  assert.deepEqual(m.calls.slice(before).filter((c) => c[0] === "dismiss"), [["dismiss", 900]], "the forced approval is withdrawn");
});

test("the notice says why: an untrusted drafter, untrusted earlier commits, or unknown drafters", async () => {
  for (const [why, pattern] of [["drafter", /not trusted to approve: a model that finds nothing/], ["baseline", /earlier commits were reviewed by a model/], ["unknown", /is not known/]]) {
    const m = await make({ state: { trustedThrough: null, lastDrafters: [SONNET], untrustedWhy: why } });
    await decide(m);
    assert.match(m.w.summary, pattern, why);
  }
});

test("complete() records why a head is not trusted", async () => {
  const cases = [[[LITE], undefined, "drafter"], [[SONNET], OLD, "baseline"], [null, null, "unknown"]];
  for (const [drafters, since, want] of cases) {
    const m = await make({ state: { lastReviewed: OLD, lastCompleteReviewed: OLD, trustedThrough: null } });
    await m.storage.put("job:j1", { id: "j1", full: false, claimedBy: "worker", claimedAt: NOW, createdAt: NOW });
    await m.obj.complete({ jobId: "j1", runId: "worker", reviewedSha: HEAD, fullCoverage: true, drafters, since: since === undefined ? null : since });
    assert.equal((await m.storage.get("state")).untrustedWhy, want, want);
  }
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
    { drafters: [SONNET], full: false, before: { lastCompleteReviewed: OLD, trustedThrough: OLD, trustedBy: [SONNET] }, want: HEAD },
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

test("a refused dismissal, a truncated list or a dismissal GitHub keeps listing requests changes once per head, not on every decision", async () => {
  const refused = await make({ state: { trustedThrough: null, lastDrafters: [LITE] }, decision: { state: "APPROVED", commitId: OLD, id: 41, approvedIds: [41] } });
  refused.fx.dismissReview = async () => false;
  await decide(refused);
  await decide(refused);
  assert.deepEqual(refused.calls.filter((c) => c[0] === "postReview"), [["postReview", "REQUEST_CHANGES"]]);

  const truncated = await make({ state: { trustedThrough: null, lastDrafters: [LITE] }, decision: { state: null, commitId: null, id: null, approvedIds: [], truncated: true } });
  await decide(truncated);
  assert.deepEqual(truncated.calls.filter((c) => c[0] === "postReview"), [["postReview", "REQUEST_CHANGES"]], "an unlisted approval may stand");

  // Accepted earlier (recorded), but GitHub still lists it.
  const listed = await make({ state: { trustedThrough: null, lastDrafters: [LITE] }, decision: { state: "APPROVED", commitId: OLD, id: 41, approvedIds: [41] } });
  await listed.storage.put("withdrawn", [41]);
  await decide(listed);
  assert.equal(listed.calls.filter((c) => c[0] === "dismiss").length, 0, "never dismissed twice");
  assert.deepEqual(listed.calls.filter((c) => c[0] === "postReview"), [["postReview", "REQUEST_CHANGES"]]);
});

test("many standing approvals are dismissed a few an alarm, newest first, and confirmed by reading the list again", async () => {
  const ids = Array.from({ length: 25 }, (_, i) => 100 + i);
  const m = await make({ state: { trustedThrough: null, lastDrafters: [LITE] }, decision: { state: "APPROVED", commitId: OLD, id: 124, approvedIds: ids } });
  const order = [];
  m.fx.dismissReview = async (_r, _p, id) => {
    order.push(id);
    const left = m.w.decision.approvedIds.filter((x) => x !== id);
    // As GitHub: once none stands, the App's latest review reads dismissed.
    m.w.decision = { ...m.w.decision, approvedIds: left, state: left.length ? "APPROVED" : "DISMISSED" };
    return true;
  };
  await m.obj.outbox({ type: "decide" });
  m.obj.ctx.storage.alarm = null;
  await m.obj.alarm();
  assert.equal(order.length, 10, "ten in the first alarm");
  assert.equal(order[0], 124, "newest first");
  let t = NOW;
  m.obj.now = () => (t += 2000);
  for (let i = 0; i < 10; i++) { m.obj.ctx.storage.alarm = null; await m.obj.alarm(); }
  assert.equal(order.length, 25);
  assert.equal(m.calls.filter((c) => c[0] === "postReview").length, 0);
});

test("a notice-only decision on an untrusted head writes the notice and withdraws nothing", async () => {
  const m = await make({ state: { trustedThrough: null, lastDrafters: [LITE] }, decision: { state: "APPROVED", commitId: OLD, id: 41, approvedIds: [41] } });
  await decide(m, { noticeOnly: true });
  assert.equal(m.calls.filter((c) => c[0] === "dismiss" || c[0] === "postReview" || c[0] === "approve").length, 0);
  assert.match(m.w.summary, /not trusted to approve/);
});

test("the notice says a full review by a trusted model, not an incremental one, restores trust", async () => {
  const m = await make({ state: { trustedThrough: null, lastDrafters: [LITE] } });
  await decide(m);
  assert.match(m.w.summary, /full review/);
});

test("a finished Worker run hands complete() its drafters and where it really started", async () => {
  const m = await make({ state: { lastReviewed: OLD, lastCompleteReviewed: OLD, trustedThrough: null } });
  const seen = [];
  m.obj.complete = async (args) => { seen.push(args); return {}; };
  m.obj.queueDecide = async () => {};
  // An incremental review that fell back to full after a force-push: since is null.
  await m.obj.runDone({ id: "r1", drafters: { [SONNET]: 2 }, since: null }, { reviewedSha: HEAD });
  assert.deepEqual(seen[0].drafters, [SONNET]);
  assert.equal(seen[0].since, null);
  // A run that found the commit already reviewed drafted nothing: unknown.
  await m.obj.runDone({ id: "r2", drafters: {}, since: null, duplicate: true }, { reviewedSha: HEAD });
  assert.equal(seen[1].drafters, null);
});

test("complete(): unknown drafters never make an untrusted head trusted; a full read by a trusted model after a fallback does", async () => {
  // A retarget and back: the commit is found already reviewed, nothing drafted.
  const dup = await make({ state: { lastReviewed: null, lastCompleteReviewed: null, trustedThrough: null } });
  await dup.storage.put("job:j1", { id: "j1", full: false, claimedBy: "worker", claimedAt: NOW, createdAt: NOW });
  await dup.obj.complete({ jobId: "j1", runId: "worker", reviewedSha: HEAD, fullCoverage: true, drafters: null, since: null });
  assert.equal((await dup.storage.get("state")).trustedThrough, null);
  // Already trusted at this commit: an unknown re-run keeps it.
  const kept = await make({ state: { lastReviewed: HEAD, lastCompleteReviewed: null, trustedThrough: HEAD, trustedBy: [SONNET] } });
  await kept.storage.put("job:j1", { id: "j1", full: false, claimedBy: "worker", claimedAt: NOW, createdAt: NOW });
  await kept.obj.complete({ jobId: "j1", runId: "worker", reviewedSha: HEAD, fullCoverage: true, drafters: null, since: null });
  assert.equal((await kept.storage.get("state")).trustedThrough, HEAD);
  // An incremental job that fell back to full: the run says since null.
  const fell = await make({ state: { lastReviewed: OLD, lastCompleteReviewed: OLD, trustedThrough: null } });
  await fell.storage.put("job:j1", { id: "j1", full: false, claimedBy: "worker", claimedAt: NOW, createdAt: NOW });
  await fell.obj.complete({ jobId: "j1", runId: "worker", reviewedSha: HEAD, fullCoverage: true, drafters: [SONNET], since: null });
  assert.equal((await fell.storage.get("state")).trustedThrough, HEAD);
});

test("every APPROVE_DRAFTERS entry in the deployment names a model as kind:model", async () => {
  const { readFile } = await import("node:fs/promises");
  const text = await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const m = text.match(/"APPROVE_DRAFTERS":\s*"([^"]*)"/);
  assert.ok(m, "set in wrangler.jsonc");
  const list = [...approveDrafters({ APPROVE_DRAFTERS: m[1] })];
  assert.ok(list.length > 0);
  for (const id of list) assert.match(id, /^(anthropic|gemini|workers-ai):[\w@/.-]+$/, id);
});

test("draftersOfRun reads each batch's own drafter; a drafted batch without one makes the list unknown", async () => {
  const storage = memoryStorage();
  const key = (i) => `${RUN}r1:batch:${String(i).padStart(4, "0")}`;
  await storage.put(key(0), { status: "verified", drafter: { id: SONNET } });
  await storage.put(key(1), { status: "drafted", drafter: { id: LITE } });
  await storage.put(key(2), { status: "pending" });
  // run.drafters lost the second model (a stop between the writes): the batches still have it.
  assert.deepEqual((await draftersOfRun(storage, { id: "r1", batches: 3, drafters: { [SONNET]: 1 } })).sort(), [LITE, SONNET].sort());
  await storage.put(key(1), { status: "drafted" });
  assert.equal(await draftersOfRun(storage, { id: "r1", batches: 3 }), null);
  assert.deepEqual(await draftersOfRun(storage, { id: "r2", batches: 0 }), [], "nothing reviewable");
  assert.equal(await draftersOfRun(storage, { id: "r3", batches: 2, duplicate: true }), null);
});

test("a mark that would rest on more models than it can record is not made, rather than cut short", async () => {
  const many = Array.from({ length: 50 }, (_, i) => `anthropic:m${i}`);
  const env = { APPROVE_DRAFTERS: [...many, SONNET].join(",") };
  const m = await make({ env, state: { lastReviewed: OLD, lastCompleteReviewed: OLD, trustedThrough: OLD, trustedBy: many } });
  await m.storage.put("job:j1", { id: "j1", full: false, claimedBy: "worker", claimedAt: NOW, createdAt: NOW });
  await m.obj.complete({ jobId: "j1", runId: "worker", reviewedSha: HEAD, fullCoverage: true, drafters: [SONNET], since: OLD });
  const st = await m.storage.get("state");
  assert.equal(st.trustedThrough, null);
  assert.equal(st.trustedBy, null);
});

test("with no list set, a mark rebuilt over unknown models records them as unknown, so it does not hold once a list is set", async () => {
  // No list: the earlier mark has no recorded models (a duplicate run, say).
  const m = await make({ env: {}, state: { lastReviewed: OLD, lastCompleteReviewed: OLD, trustedThrough: OLD } });
  await m.storage.put("job:j1", { id: "j1", full: false, claimedBy: "worker", claimedAt: NOW, createdAt: NOW });
  await m.obj.complete({ jobId: "j1", runId: "worker", reviewedSha: HEAD, fullCoverage: true, drafters: [SONNET], since: OLD });
  const st = await m.storage.get("state");
  assert.equal(st.trustedThrough, HEAD, "trusted while there is no list");
  assert.equal(st.trustedBy, null, "resting on unknown models");
  assert.equal(markHolds(st, approveDrafters(ENV)), false, "so not once a list is set");
  // A re-run with drafters unknown keeps recorded models only for the same commit.
  const other = await make({ env: {}, state: { lastReviewed: OLD, lastCompleteReviewed: null, trustedThrough: OLD, trustedBy: [SONNET] } });
  await other.storage.put("job:j1", { id: "j1", full: false, claimedBy: "worker", claimedAt: NOW, createdAt: NOW });
  await other.obj.complete({ jobId: "j1", runId: "worker", reviewedSha: HEAD, fullCoverage: true, drafters: null, since: null });
  assert.equal((await other.storage.get("state")).trustedBy, null);
});

const FOOTER = "\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_";
const say = (m, text) => m.obj.onEvent({ delivery: `d${Math.random()}`, ev: { kind: "command", slug: "tankster-ai-review", repo: { full: "TanksterAI/agent-os", name: "agent-os" }, pr: 53, sender: { login: "rishitank", bot: false }, where: "conversation", commentId: 1, text, association: "OWNER" } });
const run = async (m) => { for (let i = 0; i < 20 && ((await m.storage.get("outbox")) ?? []).length; i++) { m.obj.ctx.storage.alarm = null; await m.obj.alarm(); } };
const green = { checks: [{ name: "test", status: "completed", conclusion: "success" }], statuses: [], runs: [] };

test("an agent's approve (Claude Code's footer) approves finished work, past the trusted-drafter gate", async () => {
  const m = await make({ state: { trustedThrough: null, lastDrafters: [LITE] } });
  const said = [];
  m.fx.comment = async (_r, _p, body) => { said.push(body); };
  m.fx.ciState = async () => green;
  await say(m, `@tankster-ai-review approve${FOOTER}`);
  await run(m);
  assert.deepEqual(approved(m.calls), [["approve", HEAD]], said.join("\n"));
});

test("an agent's approve refuses, and says why, when the work is not finished; it never resolves a finding", async () => {
  const cases = [
    ["no complete review", { state: { lastCompleteReviewed: OLD } }, green, /no complete review/],
    ["an open thread", { threads: [{ id: "PRRT_x", resolved: false }] }, green, /1 finding is still open/],
    ["a failing check", {}, { checks: [{ name: "lint", status: "completed", conclusion: "success" }, { name: "test", status: "completed", conclusion: "failure" }], statuses: [], runs: [] }, /1 failing/],
    ["a running check", {}, { checks: [{ name: "lint", status: "completed", conclusion: "success" }, { name: "test", status: "in_progress" }], statuses: [], runs: [] }, /1 still running/],
  ];
  for (const [name, over, ci, why] of cases) {
    const m = await make({ state: { trustedThrough: null, lastDrafters: [LITE], ...(over.state ?? {}) } });
    const said = [];
    m.fx.comment = async (_r, _p, body) => { said.push(body); };
    m.fx.ciState = async () => ci;
    if (over.threads) m.fx.ownThreads = async () => over.threads;
    let resolved = 0;
    m.fx.resolveThread = async () => { resolved++; return true; };
    await say(m, `@tankster-ai-review approve${FOOTER}`);
    await run(m);
    assert.equal(approved(m.calls).length, 0, name);
    assert.equal(resolved, 0, `${name}: nothing resolved`);
    assert.match(said.join("\n"), why, name);
  }
});

test("an agent's approve treats a thread left open (GitHub refused the App) as decide does, and an acceptance alone as open", async () => {
  const { leaveOpen, acceptThreads } = await import("../src/review-run.js");
  for (const [mark, approves] of [[leaveOpen, true], [acceptThreads, false]]) {
    const m = await make({ state: { trustedThrough: null, lastDrafters: [LITE] } });
    const said = [];
    m.fx.comment = async (_r, _p, body) => { said.push(body); };
    m.fx.ciState = async () => green;
    m.fx.ownThreads = async () => [{ id: "PRRT_x", resolved: false }];
    await mark(m.storage, ["PRRT_x"]);
    await say(m, `@tankster-ai-review approve${FOOTER}`);
    await run(m);
    assert.equal(approved(m.calls).length, approves ? 1 : 0, said.join("\n"));
    if (!approves) assert.match(said.join("\n"), /1 finding is still open/);
  }
});

test("an agent's approve is not held back by an open nitpick thread", async () => {
  const m = await make({ state: { trustedThrough: null, lastDrafters: [LITE] } });
  const said = [];
  m.fx.comment = async (_r, _p, body) => { said.push(body); };
  m.fx.ciState = async () => green;
  m.fx.ownThreads = async () => [{ id: "PRRT_n", resolved: false, body: "**Trivial (maintainability): Name it better**\n<sub>Nitpick · finding `aaaaaaaa`</sub>\n\nx" }];
  await say(m, `@tankster-ai-review approve${FOOTER}`);
  await run(m);
  assert.equal(approved(m.calls).length, 1, said.join("\n"));
});

test("an agent's resolve is not taken; a person's approve without the footer works as before", async () => {
  const m = await make({ state: { trustedThrough: null, lastDrafters: [LITE] } });
  const said = [];
  m.fx.comment = async (_r, _p, body) => { said.push(body); };
  m.fx.ownThreads = async () => [{ id: "PRRT_x", resolved: false }];
  let resolved = 0;
  m.fx.resolveThread = async () => { resolved++; return true; };
  await say(m, `@tankster-ai-review resolve${FOOTER}`);
  await run(m);
  assert.equal(resolved, 0);
  assert.match(said.join("\n"), /not taken from an agent/);
  // Any other text after the command is still not a command.
  await say(m, "@tankster-ai-review approve\n\nthanks");
  await run(m);
  assert.equal(approved(m.calls).length, 0);
  await say(m, "@tankster-ai-review approve");
  await run(m);
  assert.equal(resolved, 1, "a person's approve vouches for the thread, as before");
});

test("an agent's approve: unreadable, absent, cancelled or queued checks are never a pass; skipped ones are", async () => {
  const cases = [
    ["checks unreadable", { checks: [], statuses: [], runs: [], missing: ["checks"] }, /could not be read in full/],
    ["no checks at all", { checks: [], statuses: [], runs: [] }, /no passing check yet/],
    ["a cancelled check", { checks: [{ name: "test", status: "completed", conclusion: "success" }, { name: "lint", status: "completed", conclusion: "cancelled" }], statuses: [], runs: [] }, /1 neither passed nor failed/],
    ["a queued workflow run", { ...green, runs: [{ name: "CI", status: "queued", conclusion: null }] }, /1 still running/],
    ["a failing status", { ...green, statuses: [{ context: "deploy", state: "failure" }] }, /1 failing/],
  ];
  for (const [name, ci, why] of cases) {
    const m = await make({ state: { trustedThrough: null, lastDrafters: [LITE] } });
    const said = [];
    m.fx.comment = async (_r, _p, body) => { said.push(body); };
    m.fx.ciState = async () => ci;
    await say(m, `@tankster-ai-review approve${FOOTER}`);
    await run(m);
    assert.equal(approved(m.calls).length, 0, name);
    assert.match(said.join("\n"), why, name);
  }
  const ok = await make({ state: { trustedThrough: null, lastDrafters: [LITE] } });
  ok.fx.comment = async () => {};
  ok.fx.ciState = async () => ({ checks: [{ name: "test", status: "completed", conclusion: "success" }, { name: "deploy", status: "completed", conclusion: "skipped" }], statuses: [], runs: [] });
  await say(ok, `@tankster-ai-review approve${FOOTER}`);
  await run(ok);
  assert.deepEqual(approved(ok.calls), [["approve", HEAD]], "skipped is done");
});

test("an agent's approve holds only for the head it checked: a push before the decision is not approved", async () => {
  const m = await make({ state: { trustedThrough: null, lastDrafters: [LITE] } });
  m.fx.comment = async () => {};
  m.fx.ciState = async () => green;
  await say(m, `@tankster-ai-review approve${FOOTER}`);
  // Run the command alone, then push before the decision it queued runs.
  m.obj.ctx.storage.alarm = null;
  await m.obj.alarm();
  const NEW = "c".repeat(40);
  m.fx.pullRequest = async () => ({ state: "open", draft: false, head: { sha: NEW } });
  await run(m);
  assert.equal(approved(m.calls).length, 0);
});

// A weak model's complete review of the head, with every thread resolved by a
// writer and no approval of the App's standing, withdraws the change requests
// its findings made: it never approves, and never keeps blocking for nothing.
const thread = (id, resolved, resolvedBy = "rishitank") => ({ id, resolved, findingId: id, ...(resolved ? { resolvedBy } : {}) });
const untrusted = { trustedThrough: null, lastDrafters: [LITE] };
const changesOnly = (changes) => ({ state: "CHANGES_REQUESTED", commitId: OLD, id: changes.at(-1).id, approvedIds: [], changes });
const dismissed = (calls) => calls.filter((c) => c[0] === "dismiss").map((c) => c[1]);

test("weak model, every thread resolved by a writer: the findings' change request is withdrawn, nothing approved", async () => {
  const m = await make({ state: untrusted, decision: changesOnly([{ id: 61, findings: true }]) });
  m.fx.ownThreads = async () => [thread("t1", true)];
  await decide(m);
  assert.deepEqual(dismissed(m.calls), [61]);
  assert.equal(approved(m.calls).length, 0);
  assert.equal(m.calls.filter((c) => c[0] === "postReview").length, 0);
  assert.match(m.w.summary, /Automatic approval withheld/);
});

test("weak model: a thread still open keeps the change request", async () => {
  const m = await make({ state: untrusted, decision: changesOnly([{ id: 61, findings: true }]) });
  m.fx.ownThreads = async () => [thread("t1", true), thread("t2", false)];
  await decide(m);
  assert.deepEqual(dismissed(m.calls), []);
  assert.equal(approved(m.calls).length, 0);
});

test("weak model: a thread resolved by someone without write access keeps the change request", async () => {
  const m = await make({ state: untrusted, decision: changesOnly([{ id: 61, findings: true }]) });
  m.fx.ownThreads = async () => [thread("t1", true, "outsider")];
  m.fx.canWrite = async (_r, login) => login !== "outsider";
  m.fx.writers = async () => ({ logins: new Set(["rishitank"]), complete: true });
  await decide(m);
  assert.deepEqual(dismissed(m.calls), []);
});

test("weak model: a change request standing in for a withdrawn approval is never withdrawn, nor any beside it", async () => {
  const m = await make({ state: untrusted, decision: changesOnly([{ id: 61, findings: true }, { id: 62, findings: false }]) });
  m.fx.ownThreads = async () => [thread("t1", true)];
  await decide(m);
  assert.deepEqual(dismissed(m.calls), []);
});

test("weak model: an approval of the App's still standing is withdrawn first, and the change request stays", async () => {
  const m = await make({ state: untrusted, decision: { state: "CHANGES_REQUESTED", commitId: OLD, id: 61, approvedIds: [41], changes: [{ id: 61, findings: true }] } });
  m.fx.ownThreads = async () => [thread("t1", true)];
  // GitHub refuses to withdraw the approval: a change request stands in for it.
  m.fx.dismissReview = async (_r, _p, id) => { m.calls.push(["dismiss", id]); return false; };
  await decide(m);
  assert.deepEqual(dismissed(m.calls), [41], "only the approval was tried");
  assert.deepEqual(m.calls.filter((c) => c[0] === "postReview"), [["postReview", "REQUEST_CHANGES"]]);
});

test("weak model: a review list too long to read whole withdraws nothing", async () => {
  const m = await make({ state: untrusted, decision: { ...changesOnly([{ id: 61, findings: true }]), truncated: true } });
  m.fx.ownThreads = async () => [thread("t1", true)];
  await decide(m);
  assert.deepEqual(dismissed(m.calls), []);
});

test("weak model: a head that moved since the review withdraws nothing", async () => {
  const m = await make({ state: { ...untrusted, lastCompleteReviewed: HEAD }, decision: changesOnly([{ id: 61, findings: true }]) });
  m.fx.ownThreads = async () => [thread("t1", true)];
  let reads = 0;
  m.fx.pullRequest = async () => { reads++; return { state: "open", draft: false, head: { sha: reads > 1 ? OLD : HEAD } }; };
  await decide(m);
  assert.deepEqual(dismissed(m.calls), []);
});

test("a trusted model's review still approves, and withdraws nothing", async () => {
  const m = await make({ state: { trustedThrough: HEAD, trustedBy: [SONNET], lastDrafters: [SONNET] }, decision: changesOnly([{ id: 61, findings: true }]) });
  m.fx.ownThreads = async () => [thread("t1", true)];
  await decide(m);
  assert.deepEqual(approved(m.calls), [["approve", HEAD]]);
  assert.deepEqual(dismissed(m.calls), []);
});

// Only people's word clears it: the review that cleared too eagerly let the
// App's own "addressed" check (a weak model), a thread left open, or an
// outsider's resolution a later review accepted stand in for a writer.
test("weak model: a thread the App resolved itself keeps the change request", async () => {
  const m = await make({ state: untrusted, decision: changesOnly([{ id: 61, findings: true }]) });
  m.fx.ownThreads = async () => [thread("t1", true, "tankster-ai-review")];
  await decide(m);
  assert.deepEqual(dismissed(m.calls), []);
});

test("weak model: a thread left open (unresolved on GitHub) keeps the change request", async () => {
  const m = await make({ state: untrusted, decision: changesOnly([{ id: 61, findings: true }]) });
  m.fx.ownThreads = async () => [thread("t1", false)];
  await m.storage.put({ "accepted:t1": true, "leftopen:t1": true });
  await decide(m);
  assert.deepEqual(dismissed(m.calls), []);
});

test("weak model: an outsider's resolution a later review accepted keeps the change request", async () => {
  const m = await make({ state: untrusted, decision: changesOnly([{ id: 61, findings: true }]) });
  m.fx.ownThreads = async () => [thread("t1", true, "outsider")];
  m.fx.canWrite = async (_r, login) => login !== "outsider";
  await m.storage.put("accepted:t1", true);
  await decide(m);
  assert.deepEqual(dismissed(m.calls), []);
});

test("weak model: a reopen landing while the change request is being cleared withdraws nothing", async () => {
  const m = await make({ state: untrusted, decision: changesOnly([{ id: 61, findings: true }]) });
  m.fx.ownThreads = async () => [thread("t1", true)];
  // The reopen's bump lands during the last read before the dismissal.
  const real = m.fx.pullRequest;
  let reads = 0;
  // A real reopen: its webhook bumps the count, and the thread is unresolved.
  m.fx.pullRequest = async (...a) => {
    if (++reads === 2) { await m.storage.put("reopenSeq", 5); m.fx.ownThreads = async () => [thread("t1", false)]; }
    return real(...a);
  };
  await decide(m);
  assert.ok(reads >= 2, "the head was read again before dismissing");
  assert.deepEqual(dismissed(m.calls), []);
});

test("weak model: a reopen after the change request was cleared puts the block back", async () => {
  const m = await make({ state: untrusted, decision: changesOnly([{ id: 61, findings: true }]) });
  m.fx.ownThreads = async () => [thread("t1", true)];
  await decide(m);
  assert.deepEqual(dismissed(m.calls), [61]);
  m.w.decision = { state: "DISMISSED", commitId: OLD, id: 61, approvedIds: [], changes: [] };
  m.fx.ownThreads = async () => [thread("t1", false)];
  await decide(m, { reopened: true });
  assert.deepEqual(m.calls.filter((c) => c[0] === "postReview"), [["postReview", "REQUEST_CHANGES"]]);
  assert.equal(await m.storage.get("clearedChanges"), undefined, "restored once");
});

test("weak model: more change requests than one step dismisses go on next alarm, newest first", async () => {
  const changes = Array.from({ length: 12 }, (_, i) => ({ id: 100 + i, findings: true }));
  const m = await make({ state: untrusted, decision: changesOnly(changes) });
  m.fx.ownThreads = async () => [thread("t1", true)];
  m.fx.dismissReview = async (_r, _p, id) => {
    m.calls.push(["dismiss", id]);
    m.w.decision = { ...m.w.decision, changes: m.w.decision.changes.filter((c) => c.id !== id) };
    return true;
  };
  await decide(m);
  assert.deepEqual(dismissed(m.calls), [111, 110, 109, 108, 107, 106, 105, 104, 103, 102], "one step's worth, newest first");
  const held = ((await m.storage.get("outbox")) ?? []).find((x) => x.type === "decide");
  assert.ok(held && held.notBefore > NOW, "the rest are held for the next alarm");
});

test("weak model: an approval of the App's listed in the snapshot withdraws no change request", async () => {
  const m = await make({ state: untrusted, decision: changesOnly([{ id: 61, findings: true }]) });
  m.fx.ownThreads = async () => [thread("t1", true)];
  // withholdUntrusted saw none; the snapshot's own read lists one.
  let n = 0;
  m.fx.reviewDecision = async () => (++n === 1 ? m.w.decision : { ...m.w.decision, approvedIds: [41] });
  await decide(m);
  assert.deepEqual(dismissed(m.calls), []);
});

test("weak model: a pull request closed before the dismissal withdraws nothing", async () => {
  const m = await make({ state: untrusted, decision: changesOnly([{ id: 61, findings: true }]) });
  m.fx.ownThreads = async () => [thread("t1", true)];
  let reads = 0;
  m.fx.pullRequest = async () => ({ state: ++reads > 1 ? "closed" : "open", draft: false, head: { sha: HEAD } });
  await decide(m);
  assert.deepEqual(dismissed(m.calls), []);
});

const nit = (id, resolved, resolvedBy) => ({ id, resolved, findingId: id, body: "**Trivial (maintainability): Name it better**\n<sub>Nitpick · finding `aaaaaaaa`</sub>\n\nx", ...(resolved ? { resolvedBy } : {}) });

test("weak model: nitpick threads alone are no person's word, so the change request stays", async () => {
  for (const threads of [[nit("n1", false)], [nit("n1", true, "tankster-ai-review")], [nit("n1", true, "rishitank")], []]) {
    const m = await make({ state: untrusted, decision: changesOnly([{ id: 61, findings: true }]) });
    m.fx.ownThreads = async () => threads;
    await decide(m);
    assert.deepEqual(dismissed(m.calls), [], JSON.stringify(threads));
  }
});

test("weak model: a nitpick beside a thread a writer resolved does not stop the clearing", async () => {
  const m = await make({ state: untrusted, decision: changesOnly([{ id: 61, findings: true }]) });
  m.fx.ownThreads = async () => [thread("t1", true), nit("n1", false)];
  await decide(m);
  assert.deepEqual(dismissed(m.calls), [61]);
});

test("weak model: a retarget landing while the change request is being cleared withdraws nothing", async () => {
  const m = await make({ state: untrusted, decision: changesOnly([{ id: 61, findings: true }]) });
  m.fx.ownThreads = async () => [thread("t1", true)];
  const real = m.fx.pullRequest;
  let reads = 0;
  // The retarget bumps the base epoch; its own decision finds no complete review of the new base.
  m.fx.pullRequest = async (...a) => {
    if (++reads === 2) { const st = await m.storage.get("state"); await m.storage.put("state", { ...st, baseEpoch: 1, lastCompleteReviewed: null }); }
    return real(...a);
  };
  await decide(m);
  assert.deepEqual(dismissed(m.calls), []);
});

test("weak model: a draft before the dismissal withdraws nothing", async () => {
  const m = await make({ state: untrusted, decision: changesOnly([{ id: 61, findings: true }]) });
  m.fx.ownThreads = async () => [thread("t1", true)];
  let reads = 0;
  m.fx.pullRequest = async () => ({ state: "open", draft: ++reads > 1, head: { sha: HEAD } });
  await decide(m);
  assert.deepEqual(dismissed(m.calls), []);
});

test("an approval forgets a cleared block: a later reopen withdraws the approval, it does not also request changes", async () => {
  const m = await make({ state: { trustedThrough: HEAD, trustedBy: [SONNET], lastDrafters: [SONNET] } });
  await m.storage.put("clearedChanges", OLD);
  await decide(m);
  assert.deepEqual(approved(m.calls), [["approve", HEAD]]);
  assert.equal(await m.storage.get("clearedChanges"), undefined);
});

// The budget guards of the clearing, called directly: the Worker's 50
// subrequests per invocation are shared with the rest of the decision, and
// the dismissals may use only the room kept for the decision's own writes.
// `room` is what is left before that reserve (negative once the reserve is
// being drawn on); the first dismissal needs one write to spare.
const clearArgs = ({ room, usedRec = null } = {}) => ({ item: {}, seqAtSnapshot: 0, epoch0: 0, usedRec, room });
const clearing = (m, changes, opts) => m.obj.clearResolvedChanges(m.fx, { repo: "TanksterAI/agent-os", pr: 53 }, HEAD, changesOnly(changes), clearArgs(opts));

test("clearing, positive control: with room to spare every change request is dismissed, newest first", async () => {
  const m = await make({ state: untrusted });
  const out = await clearing(m, [{ id: 61, findings: true }, { id: 62, findings: true }], { room: () => 20 });
  assert.deepEqual(dismissed(m.calls), [62, 61]);
  assert.equal(out, undefined);
  assert.equal(await m.storage.get("clearedChanges"), HEAD);
});

test("clearing: with not even the decision's own reserve left, nothing is dismissed or recorded, and it is held", async () => {
  const m = await make({ state: untrusted });
  const out = await clearing(m, [{ id: 61, findings: true }], { room: () => -8 });
  assert.deepEqual(dismissed(m.calls), []);
  assert.equal(await m.storage.get("clearedChanges"), undefined, "recorded only when a dismissal can be made");
  assert.ok(out && out.holdUntil > NOW, "held for the next alarm");
});

test("clearing: the room is re-read before each dismissal, so the reserve is never overdrawn", async () => {
  const m = await make({ state: untrusted });
  let used = 0;
  m.fx.dismissReview = async (_r, _p, id) => { m.calls.push(["dismiss", id]); used++; return true; };
  // One write to spare at the start, none after the first dismissal.
  const out = await clearing(m, [{ id: 61, findings: true }, { id: 62, findings: true }, { id: 63, findings: true }], { room: () => -7 - used });
  assert.deepEqual(dismissed(m.calls), [63], "one dismissal, newest first, then it stops");
  assert.ok(out && out.holdUntil > NOW, "the rest are held for the next alarm");
});

test("clearing: a writer's answer older than two hours is not relied on; one inside it is", async () => {
  const old = await make({ state: untrusted });
  const out = await clearing(old, [{ id: 61, findings: true }], { room: () => 20, usedRec: { at: NOW - 2 * 3600_000 } });
  assert.deepEqual(dismissed(old.calls), []);
  assert.equal(await old.storage.get("clearedChanges"), undefined);
  assert.ok(out && out.holdUntil > NOW);
  const fresh = await make({ state: untrusted });
  await clearing(fresh, [{ id: 61, findings: true }], { room: () => 20, usedRec: { at: NOW - 2 * 3600_000 + 1 } });
  assert.deepEqual(dismissed(fresh.calls), [61]);
});

test("clearing: at most one step's worth (10) is dismissed however much room there is, and the rest are held", async () => {
  const m = await make({ state: untrusted });
  const changes = Array.from({ length: 11 }, (_, i) => ({ id: 200 + i, findings: true }));
  const out = await clearing(m, changes, { room: () => 1000 });
  assert.deepEqual(dismissed(m.calls), [210, 209, 208, 207, 206, 205, 204, 203, 202, 201], "newest first; the oldest waits");
  assert.ok(out && out.holdUntil > NOW, "held for the next alarm");
  const exact = await make({ state: untrusted });
  const done = await clearing(exact, changes.slice(0, 10), { room: () => 1000 });
  assert.equal(dismissed(exact.calls).length, 10);
  assert.equal(done, undefined, "exactly one step's worth needs no hold");
});
