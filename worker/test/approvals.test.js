// Automatic approvals, as CodeRabbit's: the PR's object approves once the
// latest commit was reviewed in full and none of the App's own threads (or
// body-only findings) is open, and asks for changes again if one is reopened.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PrState, helpText, parseCommand } from "../src/pr-state.js";
import { MARKER } from "../src/effects.js";
import { doCtx, memoryStorage } from "./helpers.js";
import { acceptThreads, acceptedSet, keepOpenFindings, leaveOpen, leftOpenSet, listOpenFindings, reopenMark, reopenedSet } from "../src/review-run.js";

const NOW = Date.UTC(2026, 10, 19, 21, 0, 0);
const repo = { full: "TanksterAI/browser-relay", name: "browser-relay", ownerId: "259206056" };
const HEAD = "a".repeat(40);

function world({ head = HEAD, threads = [], decision = null, writers = ["rishitank"], heads = null } = {}) {
  const calls = [];
  const w = { head, threads, decision, heads };
  const fx = {
    calls,
    async canWrite(_r, login) { calls.push(["canWrite", login]); return writers.includes(login); },
    async comment(_r, _p, body) { calls.push(["comment", body]); },
    async pullRequest() { calls.push(["pullRequest"]); const h = w.heads ? w.heads.shift() ?? w.head : w.head; return { state: "open", draft: false, head: { sha: h } }; },
    async ownThreads(_r, _p, login) { calls.push(["ownThreads", login]); return w.threads; },
    async resolveThread(_r, id) { calls.push(["resolveThread", id]); const t = w.threads.find((x) => x.id === id); if (t) t.resolved = true; return true; },
    async reviewDecision(_r, _p, login) { calls.push(["reviewDecision", login]); return w.decision; },
    async approve(_r, _p, review) { calls.push(["approve", review]); w.decision = { state: "APPROVED", commitId: review.commitId }; },
    async postReview(_r, _p, review) { calls.push(["postReview", review]); if (review.event === "REQUEST_CHANGES") w.decision = { state: "CHANGES_REQUESTED", commitId: review.commitId }; return { inline: 0 }; },
  };
  return { fx, w, calls };
}

async function make(over = {}) {
  const storage = memoryStorage();
  const { fx, w, calls } = world(over);
  let t = NOW;
  const obj = new PrState(doCtx(storage), {}, { now: () => t, effects: fx });
  await storage.put("key", { repo: repo.full, pr: 39 });
  await storage.put("state", { lastReviewed: HEAD, lastCompleteReviewed: over.reviewed ?? HEAD, paused: false, closed: false });
  return { obj, storage, fx, w, calls, setNow: (x) => { t = x; } };
}

async function drain(obj) {
  for (let i = 0; i < 50 && ((await obj.ctx.storage.get("outbox")) ?? []).length; i++) {
    obj.ctx.storage.alarm = null;
    await obj.alarm();
  }
}
const decide = async (m, item = {}) => { await m.obj.outbox({ type: "decide", ...item }); await drain(m.obj); };
const approvals = (calls) => calls.filter((c) => c[0] === "approve");
// A resolved thread names who resolved it, as GitHub does: here a writer.
const thread = (id, resolved) => ({ id, resolved, findingId: id, ...(resolved ? { resolvedBy: "rishitank" } : {}) });

test("a thread resolved with no resolver read holds approval back: an unknown resolver is never a writer (#59)", async () => {
  for (const resolvedBy of [null, undefined]) {
    const m = await make({ threads: [{ id: "t1", resolved: true, findingId: "t1", resolvedBy }] });
    await decide(m);
    assert.equal(approvals(m.calls).length, 0, `resolvedBy ${resolvedBy}: not approved`);
  }
});

test("approves when the latest commit was reviewed in full and every one of its threads is resolved", async () => {
  const m = await make({ threads: [thread("t1", true)] });
  await decide(m);
  const [[, review]] = approvals(m.calls);
  assert.equal(review.commitId, HEAD);
  assert.equal(review.body, "", "no text, as CodeRabbit's approval");
  // It looked at its own threads and its own decision, by its own logins.
  assert.deepEqual(m.calls.find((c) => c[0] === "ownThreads"), ["ownThreads", "tankster-ai-review"]);
  assert.deepEqual(m.calls.find((c) => c[0] === "reviewDecision"), ["reviewDecision", "tankster-ai-review[bot]"]);
});

test("does not approve while a thread or a body-only finding is open, or the latest commit has no complete review", async () => {
  const open = await make({ threads: [thread("t1", false)] });
  await decide(open);
  assert.equal(approvals(open.calls).length, 0);

  const body = await make();
  await keepOpenFindings(body.storage, [{ id: "f1", path: "a.js", line: 3, text: "x", sha: HEAD }]);
  await decide(body);
  assert.equal(approvals(body.calls).length, 0);

  // The head moved on since the last complete review.
  const behind = await make({ reviewed: "b".repeat(40) });
  await decide(behind);
  assert.equal(approvals(behind.calls).length, 0);
  assert.equal(behind.calls.some((c) => c[0] === "ownThreads"), false, "nothing else is read");
});

test("approves each fully reviewed head once, and never a commit that is no longer the head", async () => {
  // Already approved at this head: nothing more.
  const already = await make({ decision: { state: "APPROVED", commitId: HEAD } });
  await decide(already);
  assert.equal(approvals(already.calls).length, 0);

  // Approved at an older commit, and the new head has a complete review with
  // nothing open: approved again at the head. GitHub counts an approval only
  // for the commits it covers when later ones were pushed by a bot or a branch
  // update (a ruleset's "extra approval for unattributed changes"), and the
  // organisation keeps no stale-review dismissal, so the reviewer keeps its
  // own approval current, as CodeRabbit re-approves after an incremental review.
  const older = await make({ decision: { state: "APPROVED", commitId: "c".repeat(40) } });
  await decide(older);
  const again = approvals(older.calls);
  assert.equal(again.length, 1);
  assert.equal(again[0][1].commitId, HEAD);

  // Approved at an older commit whose GitHub record names no commit: treated as
  // not this head, so the head is approved.
  const unknown = await make({ decision: { state: "APPROVED", commitId: null } });
  await decide(unknown);
  assert.equal(approvals(unknown.calls).length, 1);

  // Approved at an older commit, but an App thread is open: no approval.
  const blocked = await make({ threads: [thread("t1", false)], decision: { state: "APPROVED", commitId: "c".repeat(40) } });
  await decide(blocked);
  assert.equal(approvals(blocked.calls).length, 0);

  // Approved at an older commit, and the head has no complete review yet: no
  // approval, and the notice says pending.
  const unreviewed = await make({ decision: { state: "APPROVED", commitId: "c".repeat(40) }, reviewed: "b".repeat(40) });
  await decide(unreviewed);
  assert.equal(approvals(unreviewed.calls).length, 0);

  // Approved at an older commit and a writer's resolve or approve forces a
  // decision while the head (a bot's push, say) has no complete review: the
  // renewal still waits for that review. A forced first approval is a
  // writer's own call; renewing one over unreviewed commits never is.
  const forced = await make({ decision: { state: "APPROVED", commitId: "c".repeat(40) }, reviewed: "b".repeat(40) });
  await decide(forced, { force: true, login: "rishitank" });
  assert.equal(approvals(forced.calls).length, 0);

  // Renewed once, then the same decision asked for three more times: still one.
  const repeat = await make({ decision: { state: "APPROVED", commitId: "c".repeat(40) } });
  for (let i = 0; i < 4; i++) await decide(repeat);
  assert.equal(approvals(repeat.calls).length, 1);

  // GitHub's list was too long to read whole: the decision is unknown, so
  // nothing is approved (never once per trigger).
  const truncated = await make({ decision: { state: "APPROVED", commitId: "c".repeat(40), truncated: true } });
  await decide(truncated);
  assert.equal(approvals(truncated.calls).length, 0);

  // A change request or a dismissed approval: approved again.
  for (const state of ["CHANGES_REQUESTED", "DISMISSED"]) {
    const m = await make({ decision: { state, commitId: "c".repeat(40) } });
    await decide(m);
    assert.equal(approvals(m.calls).length, 1, state);
  }

  // A push lands while it checks: the head is read again just before approving.
  const raced = await make({ heads: [HEAD, "f".repeat(40)] });
  await decide(raced);
  assert.equal(approvals(raced.calls).length, 0);
});

test("a thread reopened after the approval asks for changes again; reopened before it, nothing", async () => {
  const m = await make({ threads: [thread("t1", false)], decision: { state: "APPROVED", commitId: HEAD } });
  await decide(m, { reopened: true });
  const [[, review]] = m.calls.filter((c) => c[0] === "postReview");
  assert.equal(review.event, "REQUEST_CHANGES");
  assert.equal(review.commitId, HEAD);
  assert.ok(review.body.startsWith(`${MARKER}\n`));
  assert.match(review.body, /reopened/);

  const before = await make({ threads: [thread("t1", false)], decision: { state: "CHANGES_REQUESTED", commitId: HEAD } });
  await decide(before, { reopened: true });
  assert.equal(before.calls.some((c) => c[0] === "postReview"), false);
});

test("a reopened thread withdraws every approval of the App's that still stands, not only the latest", async () => {
  // A renewal leaves the older approval standing too; both are dismissed.
  const m = await make({ threads: [thread("t1", false)], decision: { state: "APPROVED", commitId: HEAD, id: 77, approvedIds: [55, 77] } });
  const dismissed = [];
  // Accepted dismissals leave the list, as GitHub's does.
  m.fx.dismissReview = async (_r, _p, id) => {
    dismissed.push(id);
    const left = m.w.decision.approvedIds.filter((x) => x !== id);
    m.w.decision = { ...m.w.decision, state: left.length ? "APPROVED" : "DISMISSED", approvedIds: left };
    return true;
  };
  await decide(m, { reopened: true });
  assert.deepEqual(dismissed.sort(), [55, 77]);
  // Through its confirmation read: done, with nothing more filed.
  m.setNow(NOW + 5000);
  await drain(m.obj);
  assert.equal(((await m.storage.get("outbox")) ?? []).length, 0, "finished");
  assert.equal(m.calls.filter((c) => c[0] === "postReview").length, 0);

  // One refused: changes are requested, so nothing still reads as approved.
  const r = await make({ threads: [thread("t1", false)], decision: { state: "APPROVED", commitId: HEAD, id: 77, approvedIds: [55, 77] } });
  r.fx.dismissReview = async (_r, _p, id) => id === 77;
  await decide(r, { reopened: true });
  assert.equal(r.calls.filter((c) => c[0] === "postReview").length, 1);
});

test("a reopen keeps withdrawing while any approval of the App's still stands, even when the latest is dismissed", async () => {
  // A retry after a partial withdrawal: the latest review is dismissed, but 55
  // still approves. It is dismissed, and a refusal still requests changes.
  for (const [ok, posted] of [[true, 0], [false, 1]]) {
    const m = await make({ threads: [thread("t1", false)], decision: { state: "DISMISSED", commitId: HEAD, id: 77, approvedIds: [55] } });
    const dismissed = [];
    m.fx.dismissReview = async (_r, _p, id) => {
      dismissed.push(id);
      if (ok) m.w.decision = { ...m.w.decision, approvedIds: [] };
      return ok;
    };
    await decide(m, { reopened: true });
    // A success goes through its confirmation read; a refusal needs none.
    m.setNow(NOW + 5000);
    await drain(m.obj);
    assert.deepEqual(dismissed, [55]);
    assert.equal(((await m.storage.get("outbox")) ?? []).length, 0, `finished, ok=${ok}`);
    assert.equal(m.calls.filter((c) => c[0] === "postReview").length, posted, `ok=${ok}`);
  }
});

test("a withdrawal whose change request GitHub files only as a comment is retried, not dropped", async () => {
  // Dismissal refused, and GitHub refuses the decision so postReview falls
  // back to a comment: the approval still stands, so the decision fails and
  // the outbox tries it again (within its limit), rather than removing it.
  const m = await make({ threads: [thread("t1", false)], decision: { state: "APPROVED", commitId: HEAD, id: 77, approvedIds: [77] } });
  m.fx.dismissReview = async () => false;
  m.fx.postReview = async (_r, _p, review) => { m.calls.push(["postReview", review]); return { inline: 0, event: "COMMENT" }; };
  await m.obj.outbox({ type: "decide", reopened: true });
  // Each failed alarm throws (Cloudflare retries it) and leaves the item stored.
  let thrown = 0;
  for (let i = 0; i < 3; i++) {
    m.obj.ctx.storage.alarm = null;
    try { await m.obj.alarm(); } catch (e) { thrown++; assert.match(String(e.message), /could not be withdrawn/); }
  }
  assert.equal(thrown, 3);
  assert.equal(m.calls.filter((c) => c[0] === "postReview").length, 3, "tried again each time");
  assert.ok(((await m.storage.get("outbox")) ?? []).some((x) => x.type === "decide"), "still waiting to be retried");
});

test("a withdrawal of many approvals is spread over alarms (Workers Free's 50 subrequests), and the holds use up no attempts", async () => {
  // 120 standing approvals: at most 20 are dismissed an alarm, so six alarms,
  // more than the outbox's five attempts; each one with progress is a hold.
  const ids = Array.from({ length: 120 }, (_, i) => i + 1);
  const m = await make({ threads: [thread("t1", false)] });
  let standing = [...ids];
  m.fx.reviewDecision = async () => ({ state: standing.length ? "APPROVED" : "DISMISSED", commitId: HEAD, id: 120, approvedIds: [...standing] });
  const perAlarm = [];
  let n = 0;
  m.fx.dismissReview = async (_r, _p, id) => { n++; standing = standing.filter((x) => x !== id); return true; };
  await m.obj.outbox({ type: "decide", reopened: true });
  let t = NOW;
  for (let i = 0; i < 20 && ((await m.storage.get("outbox")) ?? []).length; i++) {
    n = 0;
    t += 60_000;
    m.setNow(t);
    m.obj.ctx.storage.alarm = null;
    await m.obj.alarm();
    if (n) perAlarm.push(n);
  }
  assert.deepEqual(standing, [], "every approval withdrawn");
  assert.ok(perAlarm.every((x) => x <= 20), `at most 20 an alarm: ${perAlarm}`);
  assert.equal(perAlarm.length, 6);
  // Its last batch is checked by one more read: nothing stands, so it ends.
  assert.equal(m.calls.filter((c) => c[0] === "postReview").length, 0, "all dismissed: no change request");
  assert.equal(((await m.storage.get("outbox")) ?? []).length, 0);

  // A refusal within a batch requests changes at once: nothing waits.
  const r = await make({ threads: [thread("t1", false)], decision: { state: "APPROVED", commitId: HEAD, id: 120, approvedIds: ids } });
  r.fx.dismissReview = async (_r, _p, id) => id !== 118;
  await decide(r, { reopened: true });
  assert.equal(r.calls.filter((c) => c[0] === "postReview" && c[1].event === "REQUEST_CHANGES").length, 1);

  // Truncated: the known approvals go first, then changes are requested.
  const tr = await make({ threads: [thread("t1", false)] });
  let left = [...ids];
  tr.fx.reviewDecision = async () => ({ state: left.length ? "APPROVED" : "DISMISSED", commitId: HEAD, id: 120, approvedIds: [...left], truncated: true });
  const order = [];
  tr.fx.dismissReview = async (_r, _p, id) => { order.push("dismiss"); left = left.filter((x) => x !== id); return true; };
  const post = tr.fx.postReview;
  tr.fx.postReview = async (...a) => { order.push("post"); return post(...a); };
  await tr.obj.outbox({ type: "decide", reopened: true });
  t = NOW;
  for (let i = 0; i < 20 && ((await tr.storage.get("outbox")) ?? []).length; i++) {
    t += 60_000;
    tr.setNow(t);
    tr.obj.ctx.storage.alarm = null;
    await tr.obj.alarm();
  }
  assert.deepEqual(left, []);
  assert.equal(order.filter((x) => x === "post").length, 1);
  assert.equal(order.at(-1), "post", "changes requested after every known dismissal");
});

test("a withdrawal dismisses the newest approvals first, and the notice says withheld before the first hold", async () => {
  const ids = Array.from({ length: 45 }, (_, i) => i + 1);
  const m = await make({ threads: [thread("t1", false)] });
  let standing = [...ids];
  m.fx.reviewDecision = async () => ({ state: "APPROVED", commitId: HEAD, id: 45, approvedIds: [...standing] });
  const order = [];
  m.fx.dismissReview = async (_r, _p, id) => { order.push(id); standing = standing.filter((x) => x !== id); return true; };
  const notices = [];
  m.obj.noticeApproval = async (_fx, _key, n) => { notices.push({ n, dismissed: order.length }); };
  await m.obj.outbox({ type: "decide", reopened: true });
  m.setNow(NOW + 60_000);
  m.obj.ctx.storage.alarm = null;
  await m.obj.alarm();
  assert.deepEqual(order, ids.slice(-20).reverse(), "the newest twenty, newest first");
  assert.equal(notices.length, 1);
  assert.equal(notices[0].n.withheld, HEAD, "withheld at once, not left saying approved");
});

test("a withdrawal that GitHub accepts but whose approvals keep standing requests changes, never holds forever", async () => {
  // The list still names the dismissed ids (it lags, or GitHub accepted a
  // repeat): no progress, so changes are requested and the item ends.
  const ids = Array.from({ length: 40 }, (_, i) => i + 1);
  const m = await make({ threads: [thread("t1", false)], decision: { state: "APPROVED", commitId: HEAD, id: 40, approvedIds: ids } });
  let calls = 0;
  m.fx.dismissReview = async () => { calls++; return true; };
  await m.obj.outbox({ type: "decide", reopened: true });
  let t = NOW;
  for (let i = 0; i < 30 && ((await m.storage.get("outbox")) ?? []).length; i++) {
    t += 2000;
    m.setNow(t);
    m.obj.ctx.storage.alarm = null;
    await m.obj.alarm();
  }
  assert.equal(((await m.storage.get("outbox")) ?? []).length, 0, "ended, not held forever");
  assert.equal(calls, 40, "each approval dismissed once, never again");
  assert.equal(m.calls.filter((c) => c[0] === "postReview" && c[1].event === "REQUEST_CHANGES").length, 1);
  // GitHub still lists them: the record is kept (cleared by a complete read
  // that no longer lists them, or by an approval), so none is dismissed twice.
  assert.equal((await m.storage.get("withdrawn")).length, 40, "the accepted dismissals are kept");

  // A single batch whose ids were all dismissed already (an earlier
  // withdrawal was cut short): none is dismissed again; changes are requested.
  const again = await make({ threads: [thread("t1", false)], decision: { state: "APPROVED", commitId: HEAD, id: 7, approvedIds: [5, 7] } });
  await again.storage.put("withdrawn", [5, 7]);
  let repeat = 0;
  again.fx.dismissReview = async () => { repeat++; return true; };
  await decide(again, { reopened: true });
  assert.equal(repeat, 0);
  assert.equal(again.calls.filter((c) => c[0] === "postReview" && c[1].event === "REQUEST_CHANGES").length, 1);

  // An approval filed afterwards clears the record, so a later withdrawal
  // starts afresh.
  const fresh = await make({ threads: [thread("t1", true)] });
  await fresh.storage.put("withdrawn", [1, 2]);
  await decide(fresh);
  assert.equal(approvals(fresh.calls).length, 1);
  assert.equal(await fresh.storage.get("withdrawn"), undefined);
});

test("each dismissal is recorded as GitHub accepts it, so a call that throws mid-batch never leads to a repeat", async () => {
  const ids = Array.from({ length: 40 }, (_, i) => i + 1);
  const m = await make({ threads: [thread("t1", false)], decision: { state: "APPROVED", commitId: HEAD, id: 40, approvedIds: ids } });
  const seen = [];
  let fail = true;
  m.fx.dismissReview = async (_r, _p, id) => {
    seen.push(id);
    if (id === 39 && fail) { fail = false; throw new Error("network"); }
    return true;
  };
  await m.obj.outbox({ type: "decide", reopened: true });
  let t = NOW;
  for (let i = 0; i < 30 && ((await m.storage.get("outbox")) ?? []).length; i++) {
    t += 2000;
    m.setNow(t);
    m.obj.ctx.storage.alarm = null;
    try { await m.obj.alarm(); } catch { /* the throw is retried */ }
  }
  assert.equal(seen.filter((id) => id === 40).length, 1, "40 was dismissed once, though the list still names it");
});

test("an approval overridden by a later change request is not taken as covering the head: the head is approved again", async () => {
  // GitHub keeps an overridden approval listed as APPROVED. A change request
  // after it (a refused withdrawal) leaves the App's decision changes
  // requested, so once the threads are resolved the head is approved again,
  // forced or not, rather than the notice claiming an approval that GitHub
  // no longer counts.
  for (const force of [false, true]) {
    const m = await make({ decision: { state: "CHANGES_REQUESTED", commitId: HEAD, id: 9, approvedIds: [5] } });
    await decide(m, { force, login: "rishitank" });
    assert.equal(approvals(m.calls).length, 1, `force=${force}`);
  }
  // A later approval of another head dismissed, an older one still listed:
  // whether GitHub counts the older one again is not documented, so the head
  // is approved again (a duplicate costs nothing; a skipped one blocks).
  const back = await make({ decision: { state: "DISMISSED", commitId: "e".repeat(40), id: 9, approvedIds: [5] } });
  await decide(back);
  assert.equal(approvals(back.calls).length, 1);
});

test("approved at this head already: nothing is filed, and a withdrawal's record is cleared", async () => {
  const m = await make({ decision: { state: "APPROVED", commitId: HEAD, id: 5, approvedIds: [5] } });
  await m.storage.put("withdrawn", [1, 2]);
  await decide(m);
  assert.equal(approvals(m.calls).length, 0);
  assert.equal(await m.storage.get("withdrawn"), undefined);
});

test("a withdrawal counts the alarm's requests: it dismisses only what fits and holds for the rest", async () => {
  // The reads have already used 30 requests (thread and review pages): only
  // what fits under the alarm's budget, with room kept for the change request
  // and the notice, is dismissed, then it holds (no attempt used).
  const ids = Array.from({ length: 30 }, (_, i) => i + 1);
  const m = await make({ threads: [thread("t1", false)] });
  // The App's count is the isolate's: other work before this decision is not
  // this decision's to spend, so only the difference counts.
  let used = 100;
  m.fx.subrequests = () => used;
  let standing = [...ids];
  m.fx.reviewDecision = async () => { used += 30; return { state: standing.length ? "APPROVED" : "DISMISSED", commitId: HEAD, id: 30, approvedIds: [...standing] }; };
  const perAlarm = [];
  let n = 0;
  m.fx.dismissReview = async (_r, _p, id) => { used++; n++; standing = standing.filter((x) => x !== id); return true; };
  await m.obj.outbox({ type: "decide", reopened: true });
  let t = NOW;
  for (let i = 0; i < 20 && ((await m.storage.get("outbox")) ?? []).length; i++) {
    n = 0;
    used = 100 + i * 37;
    t += 2000;
    m.setNow(t);
    m.obj.ctx.storage.alarm = null;
    await m.obj.alarm();
    if (n) perAlarm.push(n);
  }
  assert.deepEqual(standing, []);
  assert.ok(perAlarm.every((x) => x <= 7), `within the budget each alarm: ${perAlarm}`);
  assert.equal(m.calls.filter((c) => c[0] === "postReview").length, 0);
  assert.equal(((await m.storage.get("outbox")) ?? []).length, 0);

  // Ten standing, room for seven: a first batch cut short by the budget
  // holds for the other three (it is not yet a resumed withdrawal).
  const short = await make({ threads: [thread("t1", false)] });
  let su = 0;
  short.fx.subrequests = () => su;
  let left = Array.from({ length: 10 }, (_, i) => i + 1);
  short.fx.reviewDecision = async () => { su += 30; return { state: left.length ? "APPROVED" : "DISMISSED", commitId: HEAD, id: 10, approvedIds: [...left] }; };
  short.fx.dismissReview = async (_r, _p, id) => { su++; left = left.filter((x) => x !== id); return true; };
  await short.obj.outbox({ type: "decide", reopened: true });
  short.setNow(NOW + 2000);
  short.obj.ctx.storage.alarm = null;
  await short.obj.alarm();
  assert.equal(left.length, 3);
  assert.ok(((await short.storage.get("outbox")) ?? []).some((x) => x.type === "decide"), "held for the rest");

  // The reads alone leave no room for a dismissal: changes are requested at
  // once (one call, within the room kept), never a hold that cannot progress.
  const full = await make({ threads: [thread("t1", false)] });
  let u = 0;
  full.fx.subrequests = () => u;
  full.fx.reviewDecision = async () => { u += 40; return { state: "APPROVED", commitId: HEAD, id: 3, approvedIds: [1, 2, 3] }; };
  let tried = 0;
  full.fx.dismissReview = async () => { tried++; return true; };
  await decide(full, { reopened: true });
  assert.equal(tried, 0);
  assert.equal(full.calls.filter((c) => c[0] === "postReview" && c[1].event === "REQUEST_CHANGES").length, 1);
});

// A fake that enforces Workers Free's 50 requests an alarm on every call.
function limited(m, { writers = () => false, threadPages = 1, reviewPages = 10, people = null } = {}) {
  let used = 0;
  const peak = { v: 0, beforeReviews: 0 };
  const spend = () => { used++; peak.v = Math.max(peak.v, used); if (used > 50) throw new Error("Too many subrequests"); };
  const checked = [];
  m.fx.subrequests = () => used;
  const { pullRequest, ownThreads, reviewDecision, postReview } = m.fx;
  // As GitHub costs them: a token, then the pages (threads, reviews), and a
  // token with each check (the worst case: none cached).
  m.fx.pullRequest = async (...a) => { spend(); spend(); return pullRequest(...a); };
  m.fx.ownThreads = async (...a) => { spend(); for (let i = 0; i < threadPages; i++) spend(); return ownThreads(...a); };
  m.fx.reviewDecision = async (...a) => { peak.beforeReviews = Math.max(peak.beforeReviews, used); spend(); for (let i = 0; i < reviewPages; i++) spend(); return reviewDecision(...a); };
  m.fx.postReview = async (...a) => { spend(); spend(); return postReview(...a); };
  m.fx.canWrite = async (_r, login) => { spend(); spend(); checked.push(login); return writers(login); };
  m.fx.dismissReview = async () => { spend(); spend(); return true; };
  // The collaborators list, as GitHub pages it (100 a page, ten at most).
  const listed = { calls: 0 };
  if (people) {
    m.fx.writers = async () => {
      listed.calls++;
      spend();
      const pages = Math.min(10, Math.floor(people.length / 100) + 1); // a full page is followed by one more (empty) read
      for (let i = 0; i < pages; i++) spend();
      // As the reader: ten full pages (1,000) may hide more, so incomplete.
      return { logins: new Set(people.slice(0, 1000).filter(writers).map((l) => l.toLowerCase())), complete: people.length < 1000 };
    };
  }
  return { checked, peak, listed, spend, reset: () => { used = 0; } };
}

async function run(m, lim, limit = 40, step = 2000) {
  let t = NOW;
  for (let i = 0; i < limit && ((await m.storage.get("outbox")) ?? []).length; i++) {
    lim.reset();
    t += step;
    m.setNow(t);
    m.obj.ctx.storage.alarm = null;
    await m.obj.alarm(); // a throw here (over 50) fails the test
  }
  return t;
}

const writersOf = (n, prefix = "writer") => Array.from({ length: n }, (_, i) => `${prefix}-${i + 1}`);
const resolvedBy = (logins) => logins.map((l, i) => ({ ...thread(`t${i + 1}`, true), resolvedBy: l }));
const step = async (m, lim, t) => { lim.reset(); m.setNow(t); m.obj.ctx.storage.alarm = null; await m.obj.alarm(); };

test("with the collaborators list, 1,000 writers' resolves need no per-person checks and never pass 50 requests", async () => {
  // CodeRabbit's case: twenty pages of threads, 1,000 writers, alarms 40
  // seconds apart. The worst case (twenty pages of threads, ten of
  // collaborators) needs a second alarm, which uses the list the first kept.
  const logins = writersOf(1000);
  const m = await make({ threads: resolvedBy(logins) });
  const lim = limited(m, { writers: () => true, threadPages: 20, people: logins });
  await m.obj.outbox({ type: "decide" });
  await run(m, lim, 2, 40_000);
  assert.equal(approvals(m.calls).length, 1, "approved by the second alarm");
  assert.equal(lim.checked.length, 0, "no per-person checks");
  assert.equal(lim.listed.calls, 1, "the list read once, kept for the decision");
  assert.ok(lim.peak.v <= 45, `a decision spends at most 45 of an alarm's 50: ${lim.peak.v}`);
  // Never into the room kept for the reviews (11) or the reserve (8).
  assert.ok(lim.peak.beforeReviews <= 26, `room kept for the reviews: ${lim.peak.beforeReviews}`);
  assert.equal((await m.storage.list({ prefix: "writersList:" })).size, 0, "cleared when it ended");
});

test("every decision reads the list afresh: someone no longer listed (access revoked) is an outsider at once", async () => {
  const m = await make({ threads: [{ ...thread("t1", true), resolvedBy: "Writer-1" }] });
  let people = ["writer-1"];
  // GitHub's own answer follows the same access: revoked, it says no too.
  const lim = limited(m, { writers: (l) => people.includes(String(l).toLowerCase()), people });
  await m.obj.outbox({ type: "decide" });
  await run(m, lim, 3);
  assert.equal(approvals(m.calls).length, 1, "a writer (logins compared without case)");
  // Revoked a minute later: the next decision reads the list again.
  people.length = 0;
  m.w.decision = { state: "APPROVED", commitId: "b".repeat(40), id: 1, approvedIds: [1] };
  m.setNow(NOW + 60_000);
  await m.obj.outbox({ type: "decide", force: true, login: "rishitank" });
  await run(m, lim, 3);
  assert.equal(lim.listed.calls, 2);
  assert.equal(approvals(m.calls).length, 1, "not approved again");
  // Not on the list any more: their own permission check confirms it.
  assert.deepEqual(lim.checked.filter((l) => l !== "rishitank"), ["Writer-1"], "checked on their own, once");
});

test("a kept list belongs to its own decision, lasts two hours at most, outlives a throw, and goes when the decision is given up", async () => {
  const logins = writersOf(1000);
  // Another decision's list is never used.
  const a = await make({ threads: resolvedBy(["someone"]) });
  const la = limited(a, { writers: () => false, people: ["someone-else"] });
  await a.storage.put("writersList:another", { logins: ["someone"], complete: true, at: NOW });
  await a.obj.outbox({ type: "decide" });
  await run(a, la, 3);
  assert.equal(approvals(a.calls).length, 0, "someone is not in its own list");
  assert.ok(await a.storage.get("writersList:another"), "and it leaves the other decision's list alone");

  // Its own list, older than two hours: read again.
  const b = await make({ threads: resolvedBy(["someone"]) });
  const lb = limited(b, { writers: () => true, people: ["someone"] });
  b.setNow(NOW + 3 * 3600_000);
  await b.obj.outbox({ type: "decide" });
  const [{ id }] = (await b.storage.get("outbox")).filter((x) => x.type === "decide");
  await b.storage.put(`writersList:${id}`, { logins: [], complete: true, at: NOW });
  for (let i = 1; i <= 3; i++) await step(b, lb, NOW + 3 * 3600_000 + i * 2000);
  assert.equal(lb.listed.calls, 1, "read again");
  assert.equal(approvals(b.calls).length, 1);

  // Held with its list kept, then a throw: the retry (same item) keeps it.
  const c = await make({ threads: resolvedBy(logins) });
  const lc = limited(c, { writers: () => true, threadPages: 20, people: logins });
  await c.obj.outbox({ type: "decide" });
  await step(c, lc, NOW + 1000);
  const rd = c.fx.reviewDecision;
  let fail = true;
  c.fx.reviewDecision = async (...x) => { if (fail) { fail = false; throw new Error("GitHub 502"); } return rd(...x); };
  await assert.rejects(() => step(c, lc, NOW + 3000));
  await step(c, lc, NOW + 5000);
  assert.equal(lc.listed.calls, 1, "the list survived the throw");
  assert.equal(approvals(c.calls).length, 1);

  // Given up on (five failed attempts): its list goes with it.
  const d = await make({ threads: resolvedBy(logins) });
  const ld = limited(d, { writers: () => true, threadPages: 20, people: logins });
  await d.obj.outbox({ type: "decide" });
  await step(d, ld, NOW + 1000);
  d.fx.reviewDecision = async () => { throw new Error("GitHub 502"); };
  for (let i = 0; i < 6; i++) await step(d, ld, NOW + 2000 * (i + 2)).catch(() => {});
  assert.equal(((await d.storage.get("outbox")) ?? []).filter((x) => x.type === "decide").length, 0);
  assert.equal((await d.storage.list({ prefix: "writersList:" })).size, 0);
});

test("two decisions held at once never share or wipe each other's list", async () => {
  const logins = writersOf(1000);
  const m = await make({ threads: resolvedBy(logins) });
  const lim = limited(m, { writers: () => true, threadPages: 20, people: logins });
  await m.obj.outbox({ type: "decide" });
  await m.obj.outbox({ type: "decide", force: true, login: "rishitank" });
  await run(m, lim, 8);
  assert.equal(((await m.storage.get("outbox")) ?? []).filter((x) => x.type === "decide").length, 0, "both finished");
  assert.ok(lim.listed.calls <= 2, `each read its own list once: ${lim.listed.calls}`);
});

test("a decision never uses a list another one kept: revoked meanwhile, the second reads its own", async () => {
  // A is held with its list kept (twenty pages of threads, ten of people);
  // someone then loses write access; B, queued after, reads its own list.
  const logins = [...writersOf(999), "someone"];
  const m = await make({ threads: resolvedBy(logins) });
  const people = [...logins];
  const lim = limited(m, { writers: () => true, threadPages: 20, people });
  await m.obj.outbox({ type: "decide" });
  await step(m, lim, NOW + 1000);
  assert.equal(lim.listed.calls, 1);
  people.pop();
  await m.obj.outbox({ type: "decide", force: true, login: "rishitank" });
  await step(m, lim, NOW + 1500);
  assert.equal(lim.listed.calls, 2, "the second decision read its own list");
});

test("the list is read only when it fits: no room, no list (an approval is held)", async () => {
  const m = await make({ threads: resolvedBy(["writer-1"]) });
  const lim = limited(m, { writers: () => true, people: ["writer-1"] });
  let extra = 0;
  const count = m.fx.subrequests;
  m.fx.subrequests = () => count() + extra;
  const own = m.fx.ownThreads;
  m.fx.ownThreads = async (...a) => { extra = 25; return own(...a); };
  await m.obj.outbox({ type: "decide" });
  await step(m, lim, NOW + 1000);
  assert.equal(lim.listed.calls, 0);
  assert.equal(approvals(m.calls).length, 0);
  assert.ok(((await m.storage.get("outbox")) ?? []).some((x) => x.type === "decide"), "held");
});

test("a withdrawal waits one alarm for the list rather than guess: no needless change request when writers resolved it", async () => {
  // The reopened thread resolved again by a writer, and 30 more by writers:
  // everyone is a writer, so nothing is withdrawn.
  const logins = writersOf(31);
  const m = await make({ threads: resolvedBy(logins), decision: { state: "APPROVED", commitId: HEAD, id: 7, approvedIds: [7] } });
  const lim = limited(m, { writers: () => true, threadPages: 20, people: logins });
  let withdrawn = false;
  m.fx.dismissReview = async () => { withdrawn = true; return true; };
  const post = m.fx.postReview;
  m.fx.postReview = async (...a) => { if (a[2]?.event === "REQUEST_CHANGES") withdrawn = true; return post(...a); };
  await m.obj.outbox({ type: "decide", reopened: true });
  await run(m, lim, 4);
  assert.equal(withdrawn, false);
  assert.equal(lim.checked.length, 0);

  // CodeRabbit's sequence: 999 writers' resolves then the reopened thread
  // resolved again by an outsider, twenty pages, alarms 40 seconds apart:
  // withdrawn by the second alarm, after one per-person check (the outsider's).
  const all = [...writersOf(999), "outsider"];
  const w = await make({ threads: resolvedBy(all), decision: { state: "APPROVED", commitId: HEAD, id: 7, approvedIds: [7] } });
  // The outsider is no collaborator: 999 listed, a whole list.
  const lw = limited(w, { writers: (l) => l !== "outsider", threadPages: 20, people: writersOf(999) });
  let gone = false;
  w.fx.dismissReview = async () => { gone = true; return true; };
  const wpost = w.fx.postReview;
  w.fx.postReview = async (...a) => { if (a[2]?.event === "REQUEST_CHANGES") gone = true; return wpost(...a); };
  await w.obj.outbox({ type: "decide", reopened: true });
  await run(w, lw, 2, 40_000);
  assert.ok(gone, "withdrawn by the second alarm");
  assert.deepEqual(lw.checked, ["outsider"]);
});

test("a withdrawal reads the list once: alarms two hours apart never hold it again, it withdraws", async () => {
  // CodeRabbit's case: twenty pages of threads, ten of collaborators, the
  // reopened thread resolved again by an outsider, and every alarm at least
  // two hours after the last. The first reads the list and is held; the
  // next finds it expired and, rather than read it again (and hold again),
  // checks within the alarm or counts the unchecked as outsiders.
  const people = writersOf(999);
  const threads = resolvedBy([...people, "outsider"]);
  const m = await make({ threads, decision: { state: "APPROVED", commitId: HEAD, id: 7, approvedIds: [7] } });
  const lim = limited(m, { writers: () => true, threadPages: 20, people });
  let gone = false;
  m.fx.dismissReview = async () => { gone = true; return true; };
  const post = m.fx.postReview;
  m.fx.postReview = async (...a) => { if (a[2]?.event === "REQUEST_CHANGES") gone = true; return post(...a); };
  await m.obj.outbox({ type: "decide", reopened: true });
  for (let i = 1; i <= 3 && !gone; i++) await step(m, lim, NOW + i * (2 * 3600_000 + 60_000));
  assert.ok(gone, "withdrawn");
  assert.equal(lim.listed.calls, 1, "the list read once");
});

test("past a list too long to read whole, a withdrawal with no room to check counts the resolver as an outsider, then decides again", async () => {
  // 1,001 collaborators (the list stops at ten pages), and many resolvers it
  // does not name: the checks that fit run, the rest count as outsiders (the
  // safe side), and an ordinary decision is queued to check again.
  const people = writersOf(1001);
  const unlisted = writersOf(40, "late");
  const m = await make({ threads: resolvedBy(unlisted), decision: { state: "APPROVED", commitId: HEAD, id: 7, approvedIds: [7] } });
  const lim = limited(m, { writers: () => true, people });
  let withdrawn = false;
  m.fx.dismissReview = async () => { withdrawn = true; return true; };
  await m.obj.outbox({ type: "decide", reopened: true });
  await step(m, lim, NOW + 1000);
  assert.ok(withdrawn, "withdrawn on the unchecked resolvers");
  // The next alarm confirms the withdrawal, and queues the ordinary decision.
  await step(m, lim, NOW + 3000);
  assert.ok(((await m.storage.get("outbox")) ?? []).some((x) => x.type === "decide" && !x.reopened), "an ordinary decision checks again");
  // An approval past the list never counts an unchecked resolver as a writer:
  // out of room, it is held, and a writer's approve is the way out.
  const a = await make({ threads: resolvedBy(unlisted) });
  const la = limited(a, { writers: () => true, people });
  await a.obj.outbox({ type: "decide" });
  await step(a, la, NOW + 1000);
  assert.equal(approvals(a.calls).length, 0);
  assert.ok(((await a.storage.get("outbox")) ?? []).some((x) => x.type === "decide"), "held");
});

test("with a thread known to be open, nobody's permission is checked: 999 resolvers and twenty pages still withdraw at once", async () => {
  const threads = [...resolvedBy(writersOf(999, "outsider")), thread("t0", false)];
  const m = await make({ threads, decision: { state: "APPROVED", commitId: HEAD, id: 7, approvedIds: [7] } });
  const dismissed = [];
  const lim = limited(m, { threadPages: 20, people: [] });
  m.fx.dismissReview = async (_r, _p, id) => { dismissed.push(id); return true; };
  await m.obj.outbox({ type: "decide", reopened: true });
  await run(m, lim, 5);
  assert.equal(lim.checked.length, 0);
  assert.equal(lim.listed.calls, 0, "not even the list");
  assert.deepEqual(dismissed, [7]);
});

test("a snapshot cut short reads no reviews, and one taken again after a reopen must fit whole, or it is held", async () => {
  const logins = writersOf(1000);
  const m = await make({ threads: resolvedBy(logins) });
  const lim = limited(m, { writers: () => true, threadPages: 20, people: logins });
  let reads = 0;
  const rd = m.fx.reviewDecision;
  m.fx.reviewDecision = async (...a) => { reads++; return rd(...a); };
  await m.obj.outbox({ type: "decide" });
  await step(m, lim, NOW + 2000);
  assert.equal(reads, 0, "no reviews read by a snapshot cut short");
  assert.ok(((await m.storage.get("outbox")) ?? []).some((x) => x.type === "decide"), "held");

  // A reopen during the first snapshot, with room for less than a whole
  // second one (21 + 11) but more than its reviews: held, decided next.
  const r = await make({});
  const rl = limited(r, { reviewPages: 1 });
  let first = true;
  let extra = 0;
  const count = r.fx.subrequests;
  r.fx.subrequests = () => count() + extra;
  const own = r.fx.ownThreads;
  r.fx.ownThreads = async (...a) => {
    if (first) {
      first = false;
      await r.storage.put("reopenSeq", ((await r.storage.get("reopenSeq")) ?? 0) + 1);
      extra = 9;
    }
    return own(...a);
  };
  await r.obj.outbox({ type: "decide" });
  await step(r, rl, NOW + 2000);
  assert.equal(approvals(r.calls).length, 0, "held in the alarm whose budget a second snapshot would not fit");
  extra = 0;
  await run(r, rl);
  assert.equal(approvals(r.calls).length, 1, "decided at the next alarm");
});

test("a writer's approve vouches for every thread: no permission checks, so even 1,000 resolvers are approved at once", async () => {
  const m = await make({ threads: resolvedBy(writersOf(1000)) });
  const lim = limited(m, { writers: () => true, threadPages: 20 });
  await m.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "conversation", repo, pr: 39, sender: { login: "rishitank", bot: false }, text: "@tankster-ai-review approve" } });
  await run(m, lim, 6, 40_000);
  assert.equal(approvals(m.calls).length, 1);
  assert.deepEqual(lim.checked, ["rishitank"], "only the command's own author is checked");
});

test("past an incomplete list, an approval's per-person answers are kept for the decision, so it moves on and ends", async () => {
  // The independent review's case: more than 1,000 collaborators and forty
  // unlisted writers, one page of threads. Each alarm checks those it has
  // room for and keeps the answers; the next goes on from there; nobody is
  // checked twice, and it is approved in the end, never over 50 requests.
  const people = writersOf(1001);
  const unlisted = writersOf(40, "late");
  const m = await make({ threads: resolvedBy(unlisted) });
  const lim = limited(m, { writers: () => true, people });
  await m.obj.outbox({ type: "decide" });
  await run(m, lim, 20);
  assert.equal(approvals(m.calls).length, 1, "approved in the end");
  assert.equal(new Set(lim.checked).size, lim.checked.length, "nobody checked twice");
  assert.equal(lim.checked.length, 40);
  assert.equal((await m.storage.list({ prefix: "writersList:" })).size, 0, "the record goes with the decision");
  // Twenty pages of threads and two unlisted writers: the same.
  const t = await make({ threads: resolvedBy(writersOf(2, "late")) });
  const lt = limited(t, { writers: () => true, people, threadPages: 20 });
  await t.obj.outbox({ type: "decide" });
  await run(t, lt, 10);
  assert.equal(approvals(t.calls).length, 1);
  assert.deepEqual(lt.checked.sort(), ["late-1", "late-2"]);
});

test("an incomplete list kept across a hold stays incomplete: those it does not name are still checked after resuming", async () => {
  const people = writersOf(1001);
  const threads = resolvedBy([...writersOf(999), "late-1"]);
  const m = await make({ threads });
  const lim = limited(m, { writers: () => true, people, threadPages: 20 });
  await m.obj.outbox({ type: "decide" });
  await run(m, lim, 5);
  assert.equal(lim.listed.calls, 1, "kept across the hold");
  assert.deepEqual(lim.checked, ["late-1"], "checked after resuming, not taken for an outsider");
  assert.equal(approvals(m.calls).length, 1);
});

test("a login named like an object's own member is checked, never taken from the prototype", async () => {
  for (const login of ["constructor", "toString", "hasOwnProperty"]) {
    const m = await make({ threads: [{ ...thread("t1", true), resolvedBy: login }] });
    const lim = limited(m, { writers: () => false, people: writersOf(1001) });
    await m.obj.outbox({ type: "decide" });
    await run(m, lim, 3);
    assert.deepEqual(lim.checked, [login]);
    assert.equal(approvals(m.calls).length, 0, `${login} is not a writer`);
  }
});

test("a kept outsider's answer stays an outsider's after a hold", async () => {
  // An outsider checked past an incomplete list; a reopen lands during the
  // reviews, the snapshot taken again does not fit, so it is held; the next
  // alarm reads the kept answer (false) and approves nothing.
  const m = await make({ threads: [{ ...thread("t1", true), resolvedBy: "outsider" }] });
  const lim = limited(m, { writers: () => false, threadPages: 20, people: writersOf(1001) });
  const rd = m.fx.reviewDecision;
  let bumped = false;
  m.fx.reviewDecision = async (...a) => {
    if (!bumped && lim.checked.length) { bumped = true; await m.storage.put("reopenSeq", ((await m.storage.get("reopenSeq")) ?? 0) + 1); }
    return rd(...a);
  };
  await m.obj.outbox({ type: "decide" });
  await run(m, lim, 6);
  assert.ok(bumped);
  assert.deepEqual(lim.checked, ["outsider"], "checked once, the answer kept");
  assert.equal(approvals(m.calls).length, 0);
});

test("per-person answers last two hours at most: past that, the list is read again and everyone checked again", async () => {
  for (const later of [2 * 3600_000, 2 * 3600_000 + 60_000]) {
    const people = writersOf(1001);
    const m = await make({ threads: resolvedBy(writersOf(40, "late")) });
    const lim = limited(m, { writers: () => true, threadPages: 20, people });
    await m.obj.outbox({ type: "decide" });
    await step(m, lim, NOW + 1000);
    await step(m, lim, NOW + 2000);
    const first = [...lim.checked];
    assert.ok(first.length > 0 && first.length < 40, `some checked before the hold: ${first.length}`);
    await step(m, lim, NOW + 1000 + later);
    assert.equal(lim.listed.calls, 2, `the list read again after ${later} ms`);
    await step(m, lim, NOW + 2000 + later);
    assert.ok(lim.checked.slice(first.length).includes(first[0]), "the same people checked again");
  }
});

test("past two hours a refused decision asks for the list again and checks everyone again", async () => {
  const m = await make({ threads: resolvedBy(["late-1"]) });
  const lim = limited(m, { writers: () => true });
  let asked = 0;
  m.fx.writers = async () => { asked++; const e = new Error("403"); e.status = 403; throw e; };
  await m.obj.outbox({ type: "decide" });
  const [{ id }] = (await m.storage.get("outbox")).filter((x) => x.type === "decide");
  await m.storage.put(`writersList:${id}`, { at: NOW, refused: true, checked: { "late-1": true } });
  await step(m, lim, NOW + 2 * 3600_000 + 1000);
  assert.equal(asked, 1, "asked again");
  assert.deepEqual(lim.checked, ["late-1"], "checked again, the old answer not trusted");
});

test("a list read starts the record afresh; a refusal keeps the record's first time and answers", async () => {
  // A record with an answer but no list (as one written before a deploy):
  // a list read an hour on re-stamps it and drops the answer, so late-1 is
  // checked again, and the two hours run from the read.
  const a = await make({ threads: resolvedBy(["late-1"]) });
  const la = limited(a, { writers: () => true, people: writersOf(1001) });
  await a.obj.outbox({ type: "decide" });
  const [{ id: ida }] = (await a.storage.get("outbox")).filter((x) => x.type === "decide");
  await a.storage.put(`writersList:${ida}`, { at: NOW, checked: { "late-1": true } });
  const rd = a.fx.reviewDecision;
  let seen;
  a.fx.reviewDecision = async (...x) => { seen = await a.storage.get(`writersList:${ida}`); return rd(...x); };
  await step(a, la, NOW + 3600_000);
  assert.deepEqual(la.checked, ["late-1"], "checked again after the list was read");
  assert.equal(seen.at, NOW + 3600_000, "the record's time is the read's");

  // The same record, the list refused: the first time and the answer stay.
  const b = await make({ threads: resolvedBy(["late-1"]) });
  const lb = limited(b, { writers: () => true });
  b.fx.writers = async () => { const e = new Error("403"); e.status = 403; throw e; };
  await b.obj.outbox({ type: "decide" });
  const [{ id: idb }] = (await b.storage.get("outbox")).filter((x) => x.type === "decide");
  await b.storage.put(`writersList:${idb}`, { at: NOW, checked: { "late-1": true } });
  const rdb = b.fx.reviewDecision;
  let kept;
  b.fx.reviewDecision = async (...x) => { kept = await b.storage.get(`writersList:${idb}`); return rdb(...x); };
  await step(b, lb, NOW + 3600_000);
  assert.deepEqual(lb.checked, [], "the kept answer used");
  assert.equal(kept.at, NOW, "the first time kept");
  assert.equal(kept.refused, true);
  assert.equal(approvals(b.calls).length, 1);
});

test("the two hours are judged when the record is used, and again just before approving", async () => {
  const H2 = 2 * 3600_000;
  const seeded = async (m) => {
    await m.obj.outbox({ type: "decide" });
    const [{ id }] = (await m.storage.get("outbox")).filter((x) => x.type === "decide");
    // Refused list, answer kept: used as it stands while the record is fresh.
    await m.storage.put(`writersList:${id}`, { at: NOW, refused: true, checked: { "late-1": true } });
    return id;
  };
  // The record expires while the threads are read: judged at the lookup, so
  // late-1 is checked again rather than trusted on the old answer.
  const a = await make({ threads: resolvedBy(["late-1"]) });
  const la = limited(a, { writers: () => true });
  await seeded(a);
  const ot = a.fx.ownThreads;
  a.fx.ownThreads = async (...x) => { a.setNow(NOW + H2 + 1000); return ot(...x); };
  await step(a, la, NOW + H2 - 1000);
  assert.deepEqual(la.checked, ["late-1"], "checked again: expired at the lookup");

  // The record is fresh at the lookup but expires before the approval: held,
  // and the next alarm checks again before approving.
  const b = await make({ threads: resolvedBy(["late-1"]) });
  const lb = limited(b, { writers: () => true });
  const idb = await seeded(b);
  const rd = b.fx.reviewDecision;
  b.fx.reviewDecision = async (...x) => { b.setNow(NOW + H2); return rd(...x); };  // exactly two hours: past it
  await step(b, lb, NOW + H2 - 1000);
  assert.deepEqual(lb.checked, [], "the kept answer used at the lookup");
  assert.equal(approvals(b.calls).length, 0, "not approved on an answer past its two hours");
  assert.ok((await b.storage.get("outbox")).some((x) => x.id === idb), "the decision is held");
  b.fx.reviewDecision = rd;
  await step(b, lb, NOW + H2 + 5000);
  assert.deepEqual(lb.checked, ["late-1"], "checked again");
  assert.equal(approvals(b.calls).length, 1);
});

test("the two hours are judged after every read: the last before approving, and a withdrawal's", async () => {
  const H2 = 2 * 3600_000;
  const seeded = async (m, over = {}) => {
    await m.obj.outbox({ type: "decide", ...over });
    const [{ id }] = (await m.storage.get("outbox")).filter((x) => x.type === "decide");
    await m.storage.put(`writersList:${id}`, { at: NOW, refused: true, checked: { "late-1": true } });
  };
  // Past two hours during the head's re-read, the last read before approving.
  const a = await make({ threads: resolvedBy(["late-1"]) });
  const la = limited(a, { writers: () => true });
  await seeded(a);
  let reviewed = false;
  const rd = a.fx.reviewDecision;
  a.fx.reviewDecision = async (...x) => { reviewed = true; return rd(...x); };
  const pr = a.fx.pullRequest;
  a.fx.pullRequest = async (...x) => { if (reviewed) a.setNow(NOW + H2); return pr(...x); };
  await step(a, la, NOW + H2 - 1000);
  assert.equal(approvals(a.calls).length, 0, "not approved after the last read");

  // A withdrawal on an answer that expires during its reads: held, then the
  // resolver is checked again (no longer a writer) and the approval goes.
  const b = await make({ threads: resolvedBy(["late-1"]), decision: { state: "APPROVED", commitId: HEAD, id: 7, approvedIds: [7] } });
  const lb = limited(b, { writers: (l) => l !== "late-1" });
  let gone = false;
  b.fx.dismissReview = async () => { gone = true; return true; };
  await seeded(b, { reopened: true });
  const rdb = b.fx.reviewDecision;
  b.fx.reviewDecision = async (...x) => { b.setNow(NOW + H2); return rdb(...x); };
  await step(b, lb, NOW + H2 - 1000);
  assert.ok(!gone && lb.checked.length === 0, "held, not decided on the expired answer");
  b.fx.reviewDecision = rdb;
  await step(b, lb, NOW + H2 + 5000);
  assert.deepEqual(lb.checked, ["late-1"], "checked again");
  assert.ok(gone, "withdrawn");
});

test("a refused dismissal stops the batch, and the change request is filed in the same alarm", async () => {
  const m = await make({ threads: [thread("t1", false)], decision: { state: "APPROVED", commitId: HEAD, id: 8, approvedIds: [7, 8] } });
  const tried = [];
  m.fx.dismissReview = async (_r, _p, id) => { tried.push(id); if (id === 8) return false; throw Object.assign(new Error("502"), { status: 502 }); };
  await m.obj.outbox({ type: "decide", reopened: true });
  m.obj.ctx.storage.alarm = null;
  await m.obj.alarm();
  assert.deepEqual(tried, [8], "nothing dismissed after the refusal");
  assert.ok(m.calls.some((c) => c[0] === "postReview" && c[1].event === "REQUEST_CHANGES"), "changes requested at once");
});

test("a withdrawal done in one batch is confirmed by reading the approvals again", async () => {
  for (const stale of [false, true]) {
    const m = await make({ threads: [thread("t1", false)], decision: { state: "APPROVED", commitId: HEAD, id: 7, approvedIds: [7] } });
    const tried = [];
    m.fx.dismissReview = async (_r, _p, id) => {
      tried.push(id);
      if (!stale) m.w.decision = { state: "DISMISSED", commitId: HEAD, id: 7, approvedIds: [] };
      return true;
    };
    const changes = () => m.calls.filter((c) => c[0] === "postReview" && c[1].event === "REQUEST_CHANGES").length;
    await m.obj.outbox({ type: "decide", reopened: true });
    m.obj.ctx.storage.alarm = null;
    await m.obj.alarm();
    assert.equal(changes(), 0);
    assert.ok((await m.storage.get("outbox")).some((x) => x.type === "decide"), "held for the read");
    m.setNow(NOW + 5000);
    await drain(m.obj);
    assert.deepEqual(tried, [7], "never dismissed twice");
    assert.equal(changes(), stale ? 1 : 0, stale ? "still listed: changes requested" : "gone: nothing more to do");
  }
});

test("a kept body finding settles a withdrawal before any permission is looked up", async () => {
  const m = await make({ threads: [{ ...thread("t1", true), resolvedBy: "someone" }], decision: { state: "APPROVED", commitId: HEAD, id: 7, approvedIds: [7] } });
  await keepOpenFindings(m.storage, [{ id: "f1", path: "a.js", line: 3, text: "x", sha: HEAD }]);
  let looked = 0;
  m.fx.writers = async () => { looked++; throw Object.assign(new Error("502"), { status: 502 }); };
  m.fx.canWrite = async () => { looked++; throw Object.assign(new Error("502"), { status: 502 }); };
  let gone = false;
  m.fx.dismissReview = async () => { gone = true; m.w.decision = { state: "DISMISSED", commitId: HEAD, id: 7, approvedIds: [] }; return true; };
  await m.obj.outbox({ type: "decide", reopened: true });
  m.obj.ctx.storage.alarm = null;
  await m.obj.alarm();
  assert.equal(looked, 0, "no permission looked up");
  assert.ok(gone, "withdrawn");
});

test("a withdrawal on unchecked resolvers still decides again after its confirmation, and re-approves when they are writers", async () => {
  // The first alarm has no room to check them all, so it withdraws (the safe
  // side) and holds to confirm; the next has room, finds every one a writer,
  // and must still leave an ordinary decision behind to approve again.
  const people = writersOf(1001);
  const m = await make({ threads: resolvedBy(writersOf(6, "late")), decision: { state: "APPROVED", commitId: HEAD, id: 7, approvedIds: [7] } });
  const lim = limited(m, { writers: () => true, people });
  let gone = false;
  m.fx.dismissReview = async () => { gone = true; m.w.decision = { state: "DISMISSED", commitId: HEAD, id: 7, approvedIds: [] }; return true; };
  await m.obj.outbox({ type: "decide", reopened: true });
  for (let i = 1; i <= 6 && approvals(m.calls).length === 0; i++) await step(m, lim, NOW + i * 2000);
  assert.ok(gone, "withdrawn first");
  assert.equal(approvals(m.calls).length, 1, "approved again once every resolver was checked");
});

test("a refused list still leaves room for the reviews: held when they do not fit", async () => {
  // Twenty pages of threads, and the list refused after its pages: the reads
  // so far leave no room for the reviews, so the decision is held, never run
  // into the change request's reserve.
  const m = await make({ threads: resolvedBy(["late-1"]) });
  const lim = limited(m, { writers: () => true, threadPages: 20 });
  m.fx.writers = async () => { for (let i = 0; i < 5; i++) lim.spend(); const e = new Error("403"); e.status = 403; throw e; };
  await m.obj.outbox({ type: "decide" });
  // An answer kept from before (no list in the record): used without a check.
  const [{ id }] = (await m.storage.get("outbox")).filter((x) => x.type === "decide");
  await m.storage.put(`writersList:${id}`, { at: NOW, checked: { "late-1": true } });
  await step(m, lim, NOW + 1000);
  assert.equal(approvals(m.calls).length, 0, "held: the reviews no longer fit");
  assert.ok((await m.storage.get("outbox")).some((x) => x.type === "decide"), "held");
  await step(m, lim, NOW + 3000);
  assert.equal(approvals(m.calls).length, 1, "the next alarm, with the refusal kept, approves");
});

test("a failed summary edit does not stop a withdrawal's batches", async () => {
  const m = await make({ threads: [thread("t1", false)], decision: { state: "APPROVED", commitId: HEAD, id: 7, approvedIds: [7] } });
  m.fx.dismissReview = async () => { m.w.decision = { state: "DISMISSED", commitId: HEAD, id: 7, approvedIds: [] }; return true; };
  let fail = true;
  const notice = m.obj.noticeApproval.bind(m.obj);
  m.obj.noticeApproval = async (...a) => { if (fail) { fail = false; throw new Error("502"); } return notice(...a); };
  await m.obj.outbox({ type: "decide", reopened: true });
  m.obj.ctx.storage.alarm = null;
  await m.obj.alarm();
  const item = (await m.storage.get("outbox")).find((x) => x.type === "decide");
  assert.ok(item && !(item.attempts > 0), "held, not charged an attempt");
});

test("a dismissal it recorded is never taken for a current approval: approved again once the gates pass", async () => {
  // Withdrawn, then a writer resolves the thread before the confirmation;
  // GitHub still lists the dismissed review as approved at the head.
  const m = await make({ threads: [thread("t1", false)], decision: { state: "APPROVED", commitId: HEAD, id: 7, approvedIds: [7] } });
  m.fx.dismissReview = async () => true; // accepted, still listed
  await m.obj.outbox({ type: "decide", reopened: true });
  m.obj.ctx.storage.alarm = null;
  await m.obj.alarm();
  assert.deepEqual(await m.storage.get("withdrawn"), [7]);
  m.w.threads = [thread("t1", true)];
  await m.storage.put("outbox", []);
  m.setNow(NOW + 5000);
  await decide(m);
  assert.equal(approvals(m.calls).length, 1, "approved again, not taken as already approved");
});

test("a refused re-approval keeps the record of its dismissal, so the stale listing never reads as approved", async () => {
  const m = await make({ threads: [thread("t1", true)], decision: { state: "APPROVED", commitId: HEAD, id: 7, approvedIds: [7] } });
  await m.storage.put("withdrawn", [7]);
  let refuse = true;
  m.fx.approve = async (_r, _p, review) => { m.calls.push(["approve", review]); if (refuse) return false; m.w.decision = { state: "APPROVED", commitId: review.commitId, id: 9, approvedIds: [9] }; return true; };
  await decide(m);
  assert.equal(approvals(m.calls).length, 1, "tried");
  assert.deepEqual(await m.storage.get("withdrawn"), [7], "the record kept");
  // The next decision still tries again rather than read 7 as current.
  refuse = false;
  await decide(m);
  assert.equal(approvals(m.calls).length, 2, "approved again");
  assert.equal(await m.storage.get("withdrawn"), undefined, "cleared once GitHub holds the approval");
});

test("the reviews' room after the list is exact: 11 left goes on, 10 left holds", async () => {
  // A kept refusal and a kept answer cost nothing, so only the thread pages
  // set the room: 37 - 2 (the pull request) - (1 + pages).
  for (const [pages, approved] of [[23, 1], [24, 0]]) {
    const m = await make({ threads: resolvedBy(["late-1"]) });
    const lim = limited(m, { writers: () => true, threadPages: pages });
    await m.obj.outbox({ type: "decide" });
    const [{ id }] = (await m.storage.get("outbox")).filter((x) => x.type === "decide");
    await m.storage.put(`writersList:${id}`, { at: NOW, refused: true, checked: { "late-1": true } });
    await step(m, lim, NOW + 1000);
    assert.equal(approvals(m.calls).length, approved, `${pages} pages`);
  }
});

test("a failed summary edit in a guessed withdrawal still queues its re-decision", async () => {
  const people = writersOf(1001);
  const m = await make({ threads: resolvedBy(writersOf(6, "late")), decision: { state: "APPROVED", commitId: HEAD, id: 7, approvedIds: [7] } });
  const lim = limited(m, { writers: () => true, people });
  m.fx.dismissReview = async () => { m.w.decision = { state: "DISMISSED", commitId: HEAD, id: 7, approvedIds: [] }; return true; };
  const notice = m.obj.noticeApproval.bind(m.obj);
  let fail = true;
  m.obj.noticeApproval = async (...a) => { if (fail) { fail = false; throw new Error("502"); } return notice(...a); };
  await m.obj.outbox({ type: "decide", reopened: true });
  for (let i = 1; i <= 6 && approvals(m.calls).length === 0; i++) await step(m, lim, NOW + i * 2000);
  assert.equal(approvals(m.calls).length, 1, "approved again");
});

test("only the latest approval's own record makes it not current", async () => {
  // 55 was dismissed (recorded); 77, the latest, was not: 77 is current.
  const m = await make({ threads: [thread("t1", true)], decision: { state: "APPROVED", commitId: HEAD, id: 77, approvedIds: [55, 77] } });
  await m.storage.put("withdrawn", [55]);
  await decide(m);
  assert.equal(approvals(m.calls).length, 0, "77 stands at the head");
});

test("a change request does not forget the dismissals GitHub accepted: a retry never dismisses them twice", async () => {
  const m = await make({ threads: [thread("t1", false)], decision: { state: "APPROVED", commitId: HEAD, id: 77, approvedIds: [55, 77] } });
  const tried = [];
  m.fx.dismissReview = async (_r, _p, id) => { tried.push(id); return id === 77; }; // 77 accepted (still listed), 55 refused
  // The change request is filed, but GitHub's list still names both.
  m.fx.postReview = async (_r, _p, review) => { m.calls.push(["postReview", review]); return { inline: 0, event: review.event }; };
  const notice = m.obj.noticeApproval.bind(m.obj);
  let fail = true;
  m.obj.noticeApproval = async (...a) => { if (fail) { fail = false; throw new Error("502"); } return notice(...a); };
  await m.obj.outbox({ type: "decide", reopened: true });
  m.obj.ctx.storage.alarm = null;
  await m.obj.alarm().catch(() => {});
  m.setNow(NOW + 60_000);
  await drain(m.obj);
  assert.equal(tried.filter((x) => x === 77).length, 1, `77 dismissed once: ${tried}`);
  assert.ok(((await m.storage.get("withdrawn")) ?? []).includes(77), "the accepted dismissal is still recorded");
});

test("a guessed withdrawal queues its re-decision before anything that can fail", async () => {
  // Refused dismissal, and GitHub files the change request only as a
  // comment (the alarm throws): the ordinary decision is already queued.
  const people = writersOf(1001);
  const m = await make({ threads: resolvedBy(writersOf(6, "late")), decision: { state: "APPROVED", commitId: HEAD, id: 7, approvedIds: [7] } });
  const lim = limited(m, { writers: () => true, people });
  m.fx.dismissReview = async () => false;
  const post = m.fx.postReview;
  m.fx.postReview = async (r, p, review) => (review.event === "REQUEST_CHANGES" ? (m.calls.push(["postReview", review]), { inline: 0, event: "COMMENT" }) : post(r, p, review));
  await m.obj.outbox({ type: "decide", reopened: true });
  await step(m, lim, NOW + 1000).catch(() => {});
  assert.ok(m.calls.some((c) => c[0] === "postReview"), "the change request was tried");
  assert.ok(((await m.storage.get("outbox")) ?? []).some((x) => x.type === "decide" && !x.reopened), "an ordinary decision is queued");
});

test("a recorded dismissal does not count as standing for the renewal gate: a writer's approve is a first approval", async () => {
  for (const [recorded, approved] of [[[7], 1], [[], 0]]) {
    const m = await make({ reviewed: "b".repeat(40), decision: { state: "APPROVED", commitId: "c".repeat(40), id: 7, approvedIds: [7] } });
    await m.storage.put("withdrawn", recorded);
    await decide(m, { force: true, login: "rishitank" });
    assert.equal(approvals(m.calls).length, approved, `recorded=${recorded}`);
  }
});

test("a complete read that no longer lists the dismissed approvals clears their record", async () => {
  const m = await make({ threads: [thread("t1", false)], decision: { state: "CHANGES_REQUESTED", commitId: HEAD, id: 9, approvedIds: [] } });
  await m.storage.put("withdrawn", [5, 7]);
  await decide(m, { reopened: true });
  assert.equal(await m.storage.get("withdrawn"), undefined, "cleared");
  // A truncated read may hide them: kept (nothing open, so no withdrawal runs).
  const t = await make({ threads: [thread("t1", true)], decision: { state: null, commitId: null, id: null, approvedIds: [], truncated: true } });
  await t.storage.put("withdrawn", [5, 7]);
  t.fx.dismissReview = async () => true;
  await decide(t, { reopened: true });
  assert.deepEqual(await t.storage.get("withdrawn"), [5, 7], "kept");
});

test("a guessed withdrawal queues its re-decision before its first dismissal: a later dismissal that throws cannot lose it", async () => {
  const people = writersOf(1001);
  const m = await make({ threads: resolvedBy(writersOf(6, "late")), decision: { state: "APPROVED", commitId: HEAD, id: 7, approvedIds: [6, 7] } });
  const lim = limited(m, { writers: () => true, people });
  m.fx.dismissReview = async (_r, _p, id) => { if (id === 7) return true; throw Object.assign(new Error("502"), { status: 502 }); };
  await m.obj.outbox({ type: "decide", reopened: true });
  await step(m, lim, NOW + 1000).catch(() => {});
  assert.deepEqual(await m.storage.get("withdrawn"), [7], "the first dismissal is recorded");
  assert.ok(((await m.storage.get("outbox")) ?? []).some((x) => x.type === "decide" && !x.reopened), "an ordinary decision is queued");
});

test("a reopened decision with nothing open keeps the record while GitHub still lists the dismissal, so the next decision approves again", async () => {
  const m = await make({ threads: [thread("t1", true)], decision: { state: "APPROVED", commitId: HEAD, id: 7, approvedIds: [7] } });
  await m.storage.put("withdrawn", [7]);
  await decide(m, { reopened: true });
  assert.deepEqual(await m.storage.get("withdrawn"), [7], "kept: 7 is still listed");
  await decide(m);
  assert.equal(approvals(m.calls).length, 1, "approved again");
});

test("a guessed withdrawal with no approval standing still queues its re-decision", async () => {
  const people = writersOf(1001);
  const m = await make({ threads: resolvedBy(writersOf(6, "late")), decision: { state: "DISMISSED", commitId: HEAD, id: 7, approvedIds: [] } });
  const lim = limited(m, { writers: () => true, people });
  await m.obj.outbox({ type: "decide", reopened: true });
  await step(m, lim, NOW + 1000);
  assert.ok(((await m.storage.get("outbox")) ?? []).some((x) => x.type === "decide" && !x.reopened), "an ordinary decision is queued");
});

test("a withdrawal whose final summary edit fails files its change request once", async () => {
  const m = await make({ threads: [thread("t1", false)], decision: { state: "APPROVED", commitId: HEAD, id: 55, approvedIds: [55] } });
  m.fx.dismissReview = async () => false; // refused: changes are requested
  m.fx.postReview = async (_r, _p, review) => { m.calls.push(["postReview", review]); return { inline: 0, event: review.event }; }; // 55 still listed
  const notice = m.obj.noticeApproval.bind(m.obj);
  let fail = true;
  let written = 0;
  m.obj.noticeApproval = async (...a) => { if (fail) { fail = false; throw new Error("502"); } written++; return notice(...a); };
  await m.obj.outbox({ type: "decide", reopened: true });
  m.obj.ctx.storage.alarm = null;
  await m.obj.alarm().catch(() => {});
  m.setNow(NOW + 60_000);
  await drain(m.obj);
  assert.equal(m.calls.filter((c) => c[0] === "postReview" && c[1].event === "REQUEST_CHANGES").length, 1, "one change request");
  assert.ok(written >= 1, "an ordinary decision writes the notice the withdrawal could not");
});

test("one unlisted resolver on two threads is checked once", async () => {
  const m = await make({ threads: [{ ...thread("t1", true), resolvedBy: "late-1" }, { ...thread("t2", true), resolvedBy: "late-1" }] });
  const lim = limited(m, { writers: () => true, people: writersOf(1001) });
  await m.obj.outbox({ type: "decide" });
  await run(m, lim, 3);
  assert.deepEqual(lim.checked, ["late-1"]);
  assert.equal(approvals(m.calls).length, 1);
});

test("if GitHub refuses the collaborators list, each resolver is checked on their own, and it is asked once a decision", async () => {
  for (const status of [403, 404]) {
    // The worst case: twenty pages of threads, a token with every call, the
    // refusal costing two. Recorded, it is not asked for again, so the
    // checks fit and the decision ends approved.
    const m = await make({ threads: resolvedBy(writersOf(3)) });
    const lim = limited(m, { writers: () => true, threadPages: 20 });
    let asked = 0;
    m.fx.writers = async () => {
      asked++;
      lim.spend(); // its token
      lim.spend(); // the refused call
      const e = new Error(`GitHub GET /collaborators failed: ${status}`);
      e.status = status;
      throw e;
    };
    await m.obj.outbox({ type: "decide" });
    await run(m, lim, 10);
    assert.equal(asked, 1, `asked once (${status})`);
    assert.deepEqual(lim.checked.sort(), ["writer-1", "writer-2", "writer-3"]);
    assert.equal(approvals(m.calls).length, 1, `approved (${status})`);
  }

  // A failure that is not a refusal (a 502) is tried again, not taken as one.
  const f = await make({ threads: resolvedBy(["writer-1"]) });
  const lf = limited(f, { writers: () => true });
  f.fx.writers = async () => { const e = new Error("GitHub GET /collaborators failed: 502"); e.status = 502; throw e; };
  await f.obj.outbox({ type: "decide" });
  await assert.rejects(() => step(f, lf, NOW + 1000));
  assert.equal(lf.checked.length, 0);
});

test("a list too long to read whole falls back to per-person checks only for those it did not name", async () => {
  const people = writersOf(1001);
  const m = await make({ threads: [{ ...thread("t1", true), resolvedBy: "writer-5" }, { ...thread("t2", true), resolvedBy: "writer-1001" }] });
  const lim = limited(m, { writers: () => true, people });
  await m.obj.outbox({ type: "decide" });
  await run(m, lim, 3);
  assert.deepEqual(lim.checked, ["writer-1001"], "only the one past the list is checked");
  assert.equal(approvals(m.calls).length, 1);
});

test("a reopen with a review list too long to read whole also requests changes, since an approval may be unlisted", async () => {
  const m = await make({ threads: [thread("t1", false)], decision: { state: "APPROVED", commitId: HEAD, id: 77, approvedIds: [77], truncated: true } });
  m.fx.dismissReview = async () => true;
  await decide(m, { reopened: true });
  assert.equal(m.calls.filter((c) => c[0] === "postReview" && c[1].event === "REQUEST_CHANGES").length, 1);
});

test("a review list too long to read whole with no decision of the App's in it approves nothing, forced or not", async () => {
  for (const force of [false, true]) {
    const m = await make({ decision: { state: null, commitId: null, id: null, approvedIds: [], truncated: true } });
    await decide(m, { force, login: "rishitank" });
    assert.equal(approvals(m.calls).length, 0, `force=${force}`);
  }
});

test("a reopen with a truncated list withdraws even when no approval is known, since one may be unlisted", async () => {
  for (const decision of [
    { state: null, commitId: null, id: null, approvedIds: [], truncated: true },
    { state: "DISMISSED", commitId: HEAD, id: 77, approvedIds: [], truncated: true },
  ]) {
    const m = await make({ threads: [thread("t1", false)], decision });
    m.fx.dismissReview = async () => true;
    await decide(m, { reopened: true });
    assert.equal(m.calls.filter((c) => c[0] === "postReview" && c[1].event === "REQUEST_CHANGES").length, 1, String(decision.state));
  }
  // A complete list with no standing approval: nothing to withdraw.
  const none = await make({ threads: [thread("t1", false)], decision: { state: "DISMISSED", commitId: HEAD, id: 77, approvedIds: [], truncated: false } });
  await decide(none, { reopened: true });
  assert.equal(none.calls.filter((c) => c[0] === "postReview").length, 0);
});

test("a forced decision never approves an unreviewed head while any approval of the App's still stands", async () => {
  // The latest review was dismissed (a partial withdrawal) but 55 still stands:
  // this is not a first approval, so the head's complete review is required.
  const m = await make({ decision: { state: "DISMISSED", commitId: "c".repeat(40), id: 77, approvedIds: [55] }, reviewed: "b".repeat(40) });
  await decide(m, { force: true, login: "rishitank" });
  assert.equal(approvals(m.calls).length, 0);
  // With nothing standing, a forced first approval is still the writer's call.
  const first = await make({ decision: { state: "DISMISSED", commitId: "c".repeat(40), id: 77, approvedIds: [] }, reviewed: "b".repeat(40) });
  await decide(first, { force: true, login: "rishitank" });
  assert.equal(approvals(first.calls).length, 1);
  // And once the head is reviewed in full, the renewal goes ahead.
  const covered = await make({ decision: { state: "DISMISSED", commitId: "c".repeat(40), id: 77, approvedIds: [55] } });
  await decide(covered);
  assert.equal(approvals(covered.calls).length, 1);
});

test("after a reopen dismisses the approval, the head is approved again only once its threads are resolved", async () => {
  const m = await make({ threads: [thread("t1", false)], decision: { state: "APPROVED", commitId: HEAD, id: 77 } });
  m.fx.dismissReview = async () => { m.w.decision = { state: "DISMISSED", commitId: HEAD, id: 77 }; return true; };
  await decide(m, { reopened: true });
  await decide(m);
  assert.equal(approvals(m.calls).length, 0, "still open");
  m.w.threads[0].resolved = true;
  m.w.threads[0].resolvedBy = "rishitank";
  await decide(m);
  assert.equal(approvals(m.calls).length, 1);
});

test("a stale approval is withdrawn by dismissing it, as CodeRabbit's; only if GitHub refuses are changes requested", async () => {
  for (const [ok, posted] of [[true, 0], [false, 1]]) {
    const m = await make({ threads: [thread("t1", false)], decision: { state: "APPROVED", commitId: HEAD, id: 77 } });
    m.fx.dismissReview = async (_r, _p, id, message) => { m.calls.push(["dismissReview", id, message]); return ok; };
    await decide(m, { reopened: true });
    const [[, id, message]] = m.calls.filter((c) => c[0] === "dismissReview");
    assert.equal(id, 77);
    assert.match(message, /reopened/);
    assert.equal(m.calls.filter((c) => c[0] === "postReview").length, posted, `dismissed=${ok}`);
  }
});

test("a finished review, and a resolved or reopened thread, each ask for a decision", async () => {
  const m = await make();
  const out = await m.obj.onEvent({ delivery: "d1", ev: { kind: "thread", action: "resolved", repo, pr: 39, sender: { login: "rishitank", bot: false }, threadId: "t1" } });
  assert.equal(out.action, "decide");
  // A second event while one waits adds nothing.
  await m.obj.onEvent({ delivery: "d2", ev: { kind: "thread", action: "resolved", repo, pr: 39, sender: { login: "rishitank", bot: false }, threadId: "t2" } });
  const decisions = async () => ((await m.storage.get("outbox")) ?? []).filter((x) => x.type === "decide").map((x) => [x.type, Boolean(x.reopened)]);
  assert.deepEqual(await decisions(), [["decide", false]]);
  await m.obj.onEvent({ delivery: "d3", ev: { kind: "thread", action: "unresolved", repo, pr: 39, sender: { login: "rishitank", bot: false }, threadId: "t2" } });
  assert.deepEqual(await decisions(), [["decide", false], ["decide", true]]);

  // A closed pull request gets no decision.
  const closed = await make();
  await closed.storage.put("state", { closed: true });
  assert.equal((await closed.obj.onEvent({ delivery: "d1", ev: { kind: "thread", action: "resolved", repo, pr: 39, sender: { login: "rishitank", bot: false }, threadId: "t1" } })).action, "closed");

  // The Worker's own review, once it covered every file.
  const done = await make();
  await done.storage.put(`job:j1`, { id: "j1", claimedBy: "worker", claimedAt: NOW });
  await done.obj.runDone({ id: "j1" }, { reviewedSha: HEAD });
  assert.ok(((await done.storage.get("outbox")) ?? []).some((x) => x.type === "decide"));
  // One that did not cover every file asks too, so the summary's notice says
  // approval is pending (the head has no complete review, so it cannot approve).
  const partial = await make({ reviewed: "b".repeat(40) });
  await partial.obj.runDone({ id: "j1" }, { reviewedSha: null });
  assert.ok(((await partial.storage.get("outbox")) ?? []).some((x) => x.type === "decide"));
  await decide(partial);
  assert.equal(approvals(partial.calls).length, 0);
});

test("resolve and approve: top-level commands from writers that resolve every thread of the App's own and approve", async () => {
  assert.equal(parseCommand("@tankster-ai-review resolve"), "resolve");
  assert.equal(parseCommand("@tankster-ai-review approve"), "approve");
  assert.equal(parseCommand("@tankster-ai-review resume"), "resume");
  assert.match(helpText(), /`resolve`/);
  assert.match(helpText(), /`approve`/);

  for (const cmd of ["resolve", "approve"]) {
    // No complete review of the head is needed for these, as CodeRabbit's.
    const m = await make({ threads: [thread("t1", false), thread("t2", true), thread("t3", false)], reviewed: "b".repeat(40) });
    await keepOpenFindings(m.storage, [{ id: "f1", path: "a.js", line: 3, text: "x", sha: HEAD }]);
    const out = await m.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "conversation", repo, pr: 39, sender: { login: "rishitank", bot: false }, text: `@tankster-ai-review ${cmd}` } });
    assert.equal(out.cmd, cmd);
    await drain(m.obj);
    assert.deepEqual(m.calls.filter((c) => c[0] === "resolveThread").map((c) => c[1]), ["t1", "t3"]);
    assert.deepEqual(await listOpenFindings(m.storage), []);
    const [[, review]] = approvals(m.calls);
    assert.equal(review.body, "", "an approval with no text, as CodeRabbit's");
  }

  // Someone without write access: refused, nothing resolved.
  const no = await make({ threads: [thread("t1", false)], writers: [] });
  await no.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "conversation", repo, pr: 39, sender: { login: "stranger", bot: false }, text: "@tankster-ai-review approve" } });
  await drain(no.obj);
  assert.equal(no.calls.some((c) => c[0] === "resolveThread" || c[0] === "approve"), false);

  // In a review thread's replies `approve` is not a command (CodeRabbit's rule).
  const reply = await make({ threads: [thread("t1", false)] });
  const r = await reply.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "thread", repo, pr: 39, sender: { login: "rishitank", bot: false }, text: "@tankster-ai-review approve" } });
  assert.equal(r.action, "not_a_command");
});

test("resolve as a reply in one of the App's threads resolves that thread only, then decides", async () => {
  const threads = [{ ...thread("t1", false), commentId: 101 }, { ...thread("t2", false), commentId: 202 }];
  for (const [inReplyTo, id] of [[202, "t2"], [101, "t1"]]) {
    const n = await make({ threads: threads.map((t) => ({ ...t })) });
    const out = await n.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "thread", repo, pr: 39, sender: { login: "rishitank", bot: false }, commentId: 999, inReplyTo, text: "@tankster-ai-review resolve" } });
    assert.equal(out.cmd, "resolve");
    await drain(n.obj);
    assert.deepEqual(n.calls.filter((c) => c[0] === "resolveThread").map((c) => c[1]), [id]);
    assert.ok((await acceptedSet(n.storage)).has(id));
    assert.equal(approvals(n.calls).length, 0, "the other thread is still open");
  }
  // A reply in a thread that is not the App's: nothing happens.
  const other = await make({ threads });
  await other.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "thread", repo, pr: 39, sender: { login: "rishitank", bot: false }, commentId: 999, inReplyTo: 555, text: "@tankster-ai-review resolve" } });
  await drain(other.obj);
  assert.equal(other.calls.some((c) => c[0] === "resolveThread"), false);
});

test("many threads are resolved over several alarms, never more than the step allows at once", async () => {
  const threads = Array.from({ length: 95 }, (_, i) => thread(`t${i}`, false));
  const m = await make({ threads });
  await m.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "conversation", repo, pr: 39, sender: { login: "rishitank", bot: false }, text: "@tankster-ai-review resolve" } });
  let most = 0;
  for (let i = 0; i < 20 && ((await m.storage.get("outbox")) ?? []).length; i++) {
    const before = m.calls.length;
    // As the runtime: the alarm fires when it is due.
    if (m.storage.alarm > NOW) m.setNow(m.storage.alarm);
    m.storage.alarm = null;
    await m.obj.alarm();
    most = Math.max(most, m.calls.slice(before).filter((c) => c[0] === "resolveThread").length);
  }
  assert.equal(m.calls.filter((c) => c[0] === "resolveThread").length, 95);
  assert.ok(most <= 20, `at most 20 a step (was ${most})`);
  assert.equal(approvals(m.calls).length, 1);
});

test("a thread reopened after an approval asks for changes even when the head has no complete review", async () => {
  // Approved by command at a head that was never reviewed in full.
  const m = await make({ threads: [thread("t1", false)], decision: { state: "APPROVED", commitId: HEAD }, reviewed: "b".repeat(40) });
  await decide(m, { reopened: true });
  assert.equal(m.calls.filter((c) => c[0] === "postReview").length, 1);
});

test("a thread reopened by hand is remembered, and forgotten only once a writer resolves it", async () => {
  const m = await make();
  const ev = (action, login = "rishitank") => ({ kind: "thread", action, repo, pr: 39, sender: { login, bot: false }, threadId: "PRRT_9" });
  await m.obj.onEvent({ delivery: "d1", ev: ev("unresolved") });
  assert.deepEqual([...(await reopenedSet(m.storage))], ["PRRT_9"]);
  // An outsider's resolve keeps the mark.
  await m.obj.onEvent({ delivery: "d2", ev: ev("resolved", "stranger") });
  await drain(m.obj);
  assert.deepEqual([...(await reopenedSet(m.storage))], ["PRRT_9"]);
  await m.obj.onEvent({ delivery: "d3", ev: ev("resolved") });
  await drain(m.obj);
  assert.deepEqual([...(await reopenedSet(m.storage))], []);

  // A writer resolves, then it is reopened again before that resolve is
  // checked: the newer mark stays.
  await m.obj.onEvent({ delivery: "d4", ev: ev("unresolved") });
  await m.obj.onEvent({ delivery: "d5", ev: ev("resolved") });
  await m.obj.onEvent({ delivery: "d6", ev: ev("unresolved") });
  await drain(m.obj);
  assert.deepEqual([...(await reopenedSet(m.storage))], ["PRRT_9"]);
});

test("a thread resolved by someone without write access still counts as open", async () => {
  const m = await make({ threads: [{ id: "t1", resolved: true, resolvedBy: "stranger" }], writers: ["rishitank"] });
  await decide(m);
  assert.equal(approvals(m.calls).length, 0);
  const ok = await make({ threads: [{ id: "t1", resolved: true, resolvedBy: "rishitank" }, { id: "t2", resolved: true, resolvedBy: "tankster-ai-review" }] });
  await decide(ok);
  assert.equal(approvals(ok.calls).length, 1);
  // The App's own resolving needs no permission check.
  assert.equal(ok.calls.some((c) => c[0] === "canWrite" && c[1] === "tankster-ai-review"), false);
});

test("resolving that makes no progress is a failed attempt, not a loop", async () => {
  const m = await make({ threads: [thread("t1", false)] });
  m.fx.resolveThread = async (_r, id) => { m.calls.push(["resolveThread", id]); return false; };
  await m.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "conversation", repo, pr: 39, sender: { login: "rishitank", bot: false }, text: "@tankster-ai-review resolve" } });
  let threw = 0;
  for (let i = 0; i < 20 && ((await m.storage.get("outbox")) ?? []).length; i++) {
    m.storage.alarm = null;
    // As the runtime: an alarm that throws is retried.
    try { await m.obj.alarm(); } catch { threw++; }
  }
  assert.ok(threw >= 1);
  assert.equal(((await m.storage.get("outbox")) ?? []).length, 0, "given up after its attempts");
  assert.ok(m.calls.filter((c) => c[0] === "resolveThread").length <= 5);
  assert.equal(approvals(m.calls).length, 0);
});

// GitHub refuses resolveReviewThread to an App without Contents: write (ai-review#62).
const refused = () => Object.assign(new Error("GitHub GraphQL failed: Resource not accessible by integration (at resolveReviewThread)"), { refused: true });

test("resolve and approve still vouch for and approve when GitHub refuses the App the resolve; asked once each", async () => {
  for (const cmd of ["resolve", "approve"]) {
    const m = await make({ threads: [thread("t1", false), thread("t2", false)] });
    m.fx.resolveThread = async (_r, id) => { m.calls.push(["resolveThread", id]); throw refused(); };
    await m.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "conversation", repo, pr: 39, sender: { login: "rishitank", bot: false }, text: `@tankster-ai-review ${cmd}` } });
    await drain(m.obj);
    assert.deepEqual(m.calls.filter((c) => c[0] === "resolveThread").map((c) => c[1]), ["t1", "t2"]);
    assert.deepEqual([...(await acceptedSet(m.storage))].sort(), ["t1", "t2"]);
    assert.deepEqual([...(await leftOpenSet(m.storage))].sort(), ["t1", "t2"]);
    assert.equal(approvals(m.calls).length, 1, cmd);
  }
  // As a reply in one thread: that thread is accepted.
  const one = await make({ threads: [{ ...thread("t1", false), commentId: 101 }] });
  one.fx.resolveThread = async () => { throw refused(); };
  await one.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "thread", repo, pr: 39, sender: { login: "rishitank", bot: false }, commentId: 999, inReplyTo: 101, text: "@tankster-ai-review resolve" } });
  await drain(one.obj);
  assert.ok((await acceptedSet(one.storage)).has("t1"));
  assert.ok((await leftOpenSet(one.storage)).has("t1"));
});

test("approve with more refused threads than one step resolves: each is asked once, then all are vouched for and approved", async () => {
  const threads = Array.from({ length: 45 }, (_, i) => thread(`t${i}`, false));
  const m = await make({ threads });
  m.fx.resolveThread = async (_r, id) => { m.calls.push(["resolveThread", id]); throw refused(); };
  await m.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "conversation", repo, pr: 39, sender: { login: "rishitank", bot: false }, text: "@tankster-ai-review approve" } });
  for (let i = 0; i < 20 && ((await m.storage.get("outbox")) ?? []).length; i++) {
    m.storage.alarm = null;
    m.setNow(NOW + (i + 1) * 5000);
    await m.obj.alarm();
  }
  const asked = m.calls.filter((c) => c[0] === "resolveThread").map((c) => c[1]);
  assert.equal(asked.length, 45);
  assert.equal(new Set(asked).size, 45, "no thread asked twice");
  assert.equal((await leftOpenSet(m.storage)).size, 45);
  assert.equal(approvals(m.calls).length, 1);
});

test("the approval notice says which threads were left open for a person to resolve", async () => {
  const m = await make({ threads: [thread("t1", false), thread("t2", false), thread("t3", true)] });
  const summaries = [];
  m.fx.upsertSummary = async (_r, _p, _id, body) => { summaries.push(body); return 9; };
  await m.storage.put("summaryBase", "### Tankster AI Review");
  m.fx.resolveThread = async () => { throw refused(); };
  await m.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "conversation", repo, pr: 39, sender: { login: "rishitank", bot: false }, text: "@tankster-ai-review approve" } });
  await drain(m.obj);
  assert.equal(approvals(m.calls).length, 1);
  assert.match(summaries.at(-1), /\*\*Automatic approval\*\*: approved at commit/);
  assert.match(summaries.at(-1), /2 of its review threads are addressed \(or vouched for\) but still open: GitHub does not let the reviewer resolve threads without the Contents: write permission\. Resolve them by hand/);
});

test("the notice counts a nitpick thread left open too", async () => {
  const nit = { ...thread("n1", false), body: "**Trivial (maintainability): Name it better**\n<sub>Nitpick · finding `aaaaaaaa`</sub>\n\nx" };
  const m = await make({ threads: [nit] });
  const summaries = [];
  m.fx.upsertSummary = async (_r, _p, _id, body) => { summaries.push(body); return 9; };
  await m.storage.put("summaryBase", "### Tankster AI Review");
  await leaveOpen(m.storage, ["n1"]);
  await decide(m);
  assert.match(summaries.at(-1), /1 of its review threads is addressed \(or vouched for\) but still open/);
});

test("resolve in a thread, retried after a refusal was recorded, does not ask GitHub again", async () => {
  const m = await make({ threads: [{ ...thread("t1", false), commentId: 101 }] });
  let asked = 0;
  m.fx.resolveThread = async () => { asked++; throw refused(); };
  await leaveOpen(m.storage, ["t1"]);
  await m.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "thread", repo, pr: 39, sender: { login: "rishitank", bot: false }, commentId: 999, inReplyTo: 101, text: "@tankster-ai-review resolve" } });
  await drain(m.obj);
  assert.equal(asked, 0);
  assert.ok((await acceptedSet(m.storage)).has("t1"));
});

test("an unresolved thread blocks approval unless it was left open (the App could not resolve it); an acceptance alone never does", async () => {
  const open = await make({ threads: [thread("t1", false)] });
  await decide(open);
  assert.equal(approvals(open.calls).length, 0);
  // Accepted while resolved, then reopened with the webhook lost: still open.
  const stale = await make({ threads: [thread("t1", false)] });
  await acceptThreads(stale.storage, ["t1"]);
  await decide(stale);
  assert.equal(approvals(stale.calls).length, 0);
  const left = await make({ threads: [thread("t1", false)] });
  await leaveOpen(left.storage, ["t1"]);
  await decide(left);
  assert.equal(approvals(left.calls).length, 1);
  // A reopen (once resolved by a person) clears the mark with the acceptance.
  await left.obj.onEvent({ delivery: "d9", ev: { kind: "thread", repo, pr: 39, threadId: "t1", action: "unresolved", sender: { login: "rishitank", bot: false } } });
  assert.equal((await leftOpenSet(left.storage)).size, 0);
});

test("a merged pull request forgets its open findings, reopened threads and summary comment", async () => {
  const m = await make();
  await keepOpenFindings(m.storage, [{ id: "f1" }]);
  await m.storage.put("reopened:PRRT_1", 1);
  await acceptThreads(m.storage, ["PRRT_2"]);
  await m.storage.put("summaryComment", 5);
  await m.obj.onEvent({ delivery: "d1", ev: { kind: "closed", repo, pr: 39, merged: true } });
  await m.storage.put("reopenSeq", 3);
  await m.obj.onEvent({ delivery: "d9", ev: { kind: "closed", repo, pr: 39, merged: true } });
  for (const k of ["summaryComment", "reopenSeq"]) assert.equal(await m.storage.get(k), undefined, k);
  assert.equal((await reopenedSet(m.storage)).size, 0);
  assert.equal((await acceptedSet(m.storage)).size, 0);
  assert.deepEqual(await listOpenFindings(m.storage), []);
  const kept = await make();
  await kept.storage.put("summaryComment", 5);
  await kept.obj.onEvent({ delivery: "d1", ev: { kind: "closed", repo, pr: 39, merged: false } });
  assert.equal(await kept.storage.get("summaryComment"), 5, "closed unmerged may be reopened");
});

test("the approval is re-checked against a draft too: a PR made a draft meanwhile is not approved", async () => {
  const m = await make();
  let n = 0;
  m.fx.pullRequest = async () => ({ state: "open", draft: n++ > 0, head: { sha: HEAD } });
  await decide(m);
  assert.equal(approvals(m.calls).length, 0);
});

test("a stranger-resolved thread is cleared by a writer's approve, or once a review accepted it as fixed", async () => {
  const stranger = () => [{ id: "t1", resolved: true, resolvedBy: "stranger" }];
  const cmd = await make({ threads: stranger(), writers: ["rishitank"] });
  await cmd.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "conversation", repo, pr: 39, sender: { login: "rishitank", bot: false }, text: "@tankster-ai-review approve" } });
  await drain(cmd.obj);
  assert.equal(approvals(cmd.calls).length, 1);

  const acc = await make({ threads: stranger(), writers: ["rishitank"] });
  await acceptThreads(acc.storage, ["t1"]);
  await decide(acc);
  assert.equal(approvals(acc.calls).length, 1);
});

test("a writer's approve vouches for stranger-resolved threads for later decisions too; a reopen takes that back", async () => {
  const m = await make({ threads: [{ id: "t1", resolved: true, resolvedBy: "stranger" }] });
  await m.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "conversation", repo, pr: 39, sender: { login: "rishitank", bot: false }, text: "@tankster-ai-review approve" } });
  await drain(m.obj);
  assert.deepEqual([...(await acceptedSet(m.storage))], ["t1"]);
  await m.obj.onEvent({ delivery: "d2", ev: { kind: "thread", action: "unresolved", repo, pr: 39, sender: { login: "rishitank", bot: false }, threadId: "t1" } });
  assert.deepEqual([...(await acceptedSet(m.storage))], []);
});

test("resolve: a thread GitHub refused keeps the command pending; nothing is cleared or decided until none is open", async () => {
  const m = await make({ threads: [thread("t1", false), thread("t2", false)] });
  await keepOpenFindings(m.storage, [{ id: "f1", path: "a.js", line: 3, text: "x", sha: HEAD }]);
  let refused = false;
  m.fx.resolveThread = async (_r, id) => {
    m.calls.push(["resolveThread", id]);
    if (id === "t2" && !refused) { refused = true; return false; }
    m.w.threads.find((x) => x.id === id).resolved = true;
    return true;
  };
  await m.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "conversation", repo, pr: 39, sender: { login: "rishitank", bot: false }, text: "@tankster-ai-review resolve" } });
  m.storage.alarm = null;
  await m.obj.alarm();
  assert.equal((await listOpenFindings(m.storage)).length, 1, "not cleared while a thread is open");
  assert.equal(((await m.storage.get("outbox")) ?? []).some((x) => x.type === "decide"), false);
  for (let i = 0; i < 10 && ((await m.storage.get("outbox")) ?? []).length; i++) {
    if (m.storage.alarm > NOW) m.setNow(m.storage.alarm);
    m.storage.alarm = null;
    await m.obj.alarm();
  }
  assert.deepEqual(await listOpenFindings(m.storage), []);
  assert.equal(approvals(m.calls).length, 1);
});

test("a decision due now gets the alarm to itself: the review in progress steps at the next one", async () => {
  const m = await make();
  await m.storage.put("runmeta:j1", { id: "j1", stage: "draft" });
  let stepped = 0;
  m.obj.stepActiveRun = async () => { stepped++; return null; };
  await m.obj.outbox({ type: "decide" });
  m.storage.alarm = null;
  await m.obj.alarm();
  assert.equal(stepped, 0, "no review step beside the decision");
  assert.equal(approvals(m.calls).length, 1);
  assert.ok(m.storage.alarm !== null, "the review is woken again");
  m.storage.alarm = null;
  await m.obj.alarm();
  assert.equal(stepped, 1);
});

test("every vouched thread is kept, past 500", async () => {
  const threads = Array.from({ length: 700 }, (_, i) => ({ id: `t${i}`, resolved: true, resolvedBy: "stranger" }));
  const m = await make({ threads });
  await m.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "conversation", repo, pr: 39, sender: { login: "rishitank", bot: false }, text: "@tankster-ai-review approve" } });
  await drain(m.obj);
  assert.equal((await acceptedSet(m.storage)).size, 700);
  // A later ordinary decision counts them all as resolved.
  m.w.decision = null;
  await decide(m);
  assert.equal(approvals(m.calls).length, 2);
});

test("a heavy item that arrives during a review step waits for the next alarm, its attempts untouched", async () => {
  const m = await make();
  await m.storage.put("runmeta:j1", { id: "j1", stage: "draft" });
  let stepped = 0;
  m.obj.stepActiveRun = async () => {
    stepped++;
    // A resolve command lands while the step's GitHub calls are pending.
    if (stepped === 1) await m.obj.outbox({ type: "decide" });
    return m.now?.() ?? NOW;
  };
  m.storage.alarm = null;
  await m.obj.alarm();
  assert.equal(stepped, 1);
  assert.equal(approvals(m.calls).length, 0, "not in the step's invocation");
  const [left] = (await m.storage.get("outbox")) ?? [];
  assert.equal(left.attempts, 0);
  assert.ok(m.storage.alarm !== null);
  m.storage.alarm = null;
  await m.obj.alarm();
  assert.equal(stepped, 1, "the decision has its own invocation");
  assert.equal(approvals(m.calls).length, 1);
});

test("reopen marks are never evicted: 2,001 reopens keep every mark until a writer resolves", async () => {
  const m = await make();
  for (let i = 0; i < 2001; i++) {
    await m.obj.onEvent({ delivery: `d${i}`, ev: { kind: "thread", action: "unresolved", repo, pr: 39, sender: { login: "rishitank", bot: false }, threadId: `T${i}` } });
  }
  const marks = await reopenedSet(m.storage);
  assert.equal(marks.size, 2001);
  assert.ok(marks.has("T0"), "the oldest mark is kept");
  assert.equal(await reopenMark(m.storage, "T0"), 1);
});

test("an accepted thread stays accepted however many others are accepted after it", async () => {
  const m = await make({ threads: [{ id: "T", resolved: true, resolvedBy: "stranger" }] });
  await acceptThreads(m.storage, ["T"]);
  // 1,999 stale ids (threads no longer listed), then a new acceptance.
  await acceptThreads(m.storage, Array.from({ length: 1999 }, (_, i) => `stale${i}`));
  await acceptThreads(m.storage, ["U"]);
  assert.ok((await acceptedSet(m.storage)).has("T"));
  // A later ordinary decision still counts T as resolved.
  await decide(m);
  assert.equal(approvals(m.calls).length, 1);
});

test("a thread reopened while resolve is running is not vouched for", async () => {
  const m = await make({ threads: [thread("t1", false), { id: "t2", resolved: true, resolvedBy: "stranger" }], writers: ["rishitank"] });
  const resolve = m.fx.resolveThread;
  let n = 0;
  m.fx.resolveThread = async (r, id) => {
    // A reopen lands while GitHub's call is pending.
    if (n++ === 0) await m.obj.onEvent({ delivery: "r1", ev: { kind: "thread", action: "unresolved", repo, pr: 39, sender: { login: "rishitank", bot: false }, threadId: "t2" } });
    return resolve(r, id);
  };
  await m.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "conversation", repo, pr: 39, sender: { login: "rishitank", bot: false }, text: "@tankster-ai-review resolve" } });
  m.storage.alarm = null;
  await m.obj.alarm();
  const accepted = await acceptedSet(m.storage);
  assert.ok(accepted.has("t1"));
  assert.equal(accepted.has("t2"), false, "the reopen keeps its acceptance removed");
});

test("a heavy item keeps a backing-off review's deadline: neither earlier nor later", async () => {
  const m = await make();
  await m.storage.put("runmeta:j1", { id: "j1", stage: "draft" });
  await m.storage.put({ runFailures: 3, runRetryAt: NOW + 120_000 });
  m.obj.stepActiveRun = async () => { throw new Error("must not step"); };
  // The decision arrives 119 s into the wait.
  m.setNow(NOW + 119_000);
  await m.obj.outbox({ type: "decide" });
  m.storage.alarm = null;
  await m.obj.alarm();
  assert.equal(approvals(m.calls).length, 1);
  assert.equal(m.storage.alarm, NOW + 120_000, "the original deadline");
  assert.equal(await m.storage.get("runFailures"), 3, "its failure count is kept");
});

test("a failed step stores its retry deadline; a good step clears it", async () => {
  const m = await make();
  await m.storage.put("runmeta:j1", { id: "j1", stage: "draft", createdAt: NOW });
  let fail = true;
  m.obj.stepActiveRun = async () => { if (fail) throw new Error("boom"); return null; };
  m.storage.alarm = null;
  await m.obj.alarm();
  const at = await m.storage.get("runRetryAt");
  assert.ok(at > NOW);
  assert.equal(m.storage.alarm, at);
  fail = false;
  m.setNow(at);
  m.storage.alarm = null;
  await m.obj.alarm();
  assert.equal(await m.storage.get("runRetryAt"), undefined);
});

test("a forced decision does not approve over a thread reopened during resolve and then resolved by an outsider", async () => {
  const threads = [thread("t1", false), { id: "t2", resolved: true, resolvedBy: "stranger" }];
  const m = await make({ threads, writers: ["rishitank"] });
  const resolve = m.fx.resolveThread;
  let n = 0;
  m.fx.resolveThread = async (r, id) => {
    if (n++ === 0) await m.obj.onEvent({ delivery: "r1", ev: { kind: "thread", action: "unresolved", repo, pr: 39, sender: { login: "rishitank", bot: false }, threadId: "t2" } });
    return resolve(r, id);
  };
  await m.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "conversation", repo, pr: 39, sender: { login: "rishitank", bot: false }, text: "@tankster-ai-review resolve" } });
  m.storage.alarm = null;
  await m.obj.alarm();
  // Then an outsider resolves t2, before the forced decision runs.
  await m.obj.onEvent({ delivery: "r2", ev: { kind: "thread", action: "resolved", repo, pr: 39, sender: { login: "stranger", bot: false }, threadId: "t2" } });
  await drain(m.obj);
  assert.equal(approvals(m.calls).length, 0);
});

test("resolve vouches for the threads as they stood when it was posted, across its steps", async () => {
  // Over 20 open threads, so it takes two steps; X is reopened and then
  // resolved by an outsider in between.
  const threads = Array.from({ length: 25 }, (_, i) => thread(`t${i}`, false));
  threads.push({ id: "X", resolved: true, resolvedBy: "stranger" });
  const m = await make({ threads, writers: ["rishitank"] });
  await m.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "conversation", repo, pr: 39, sender: { login: "rishitank", bot: false }, text: "@tankster-ai-review resolve" } });
  m.storage.alarm = null;
  await m.obj.alarm();
  await m.obj.onEvent({ delivery: "r1", ev: { kind: "thread", action: "unresolved", repo, pr: 39, sender: { login: "stranger", bot: false }, threadId: "X" } });
  await m.obj.onEvent({ delivery: "r2", ev: { kind: "thread", action: "resolved", repo, pr: 39, sender: { login: "stranger", bot: false }, threadId: "X" } });
  for (let i = 0; i < 10 && ((await m.storage.get("outbox")) ?? []).length; i++) {
    if (m.storage.alarm > NOW) m.setNow(m.storage.alarm);
    m.storage.alarm = null;
    await m.obj.alarm();
  }
  assert.equal((await acceptedSet(m.storage)).has("X"), false);
  assert.equal(approvals(m.calls).length, 0);
});

test("no outbox item steps a review before its retry deadline", async () => {
  const m = await make();
  await m.storage.put("runmeta:j1", { id: "j1", stage: "draft", createdAt: NOW });
  await m.storage.put({ runFailures: 2, runRetryAt: NOW + 60_000 });
  let stepped = 0;
  m.obj.stepActiveRun = async () => { stepped++; return null; };
  await m.obj.outbox({ type: "comment", template: "gave_up", reason: "x", tries: 1 });
  m.storage.alarm = null;
  await m.obj.alarm();
  assert.equal(stepped, 0);
  assert.equal(await m.storage.get("runRetryAt"), NOW + 60_000, "the deadline stands");
  m.setNow(NOW + 60_000);
  m.storage.alarm = null;
  await m.obj.alarm();
  assert.equal(stepped, 1);
  assert.equal(await m.storage.get("runRetryAt"), undefined);
});

test("an open nitpick thread does not hold back approval; an open issue thread does", async () => {
  const nit = { id: "n1", resolved: false, body: "**Trivial (maintainability): Name it better**\n<sub>Nitpick · finding `aaaaaaaa`</sub>\n\nx" };
  const typed = { id: "n2", resolved: false, body: "**Minor (maintainability): Tidy**\n<sub>Nitpick · finding `bbbbbbbb`</sub>\n\nx" };
  const ok = await make({ threads: [nit, typed] });
  await decide(ok);
  assert.equal(approvals(ok.calls).length, 1);
  const issue = { id: "i1", resolved: false, body: "**Minor (bug): Off by one**\n<sub>Potential issue · finding `cccccccc`</sub>\n\nx" };
  const blocked = await make({ threads: [nit, issue] });
  await decide(blocked);
  assert.equal(approvals(blocked.calls).length, 0);
});

test("closing a pull request clears a backing-off run's retry state", async () => {
  const m = await make();
  await m.storage.put({ runFailures: 4, runRetryAt: NOW + 60_000 });
  await m.obj.onEvent({ delivery: "c1", ev: { kind: "closed", repo, pr: 39, merged: false } });
  assert.equal(await m.storage.get("runFailures"), undefined);
  assert.equal(await m.storage.get("runRetryAt"), undefined);
});

test("a kept finding that is a nitpick does not hold back approval; an actionable one does", async () => {
  const nit = await make();
  await keepOpenFindings(nit.storage, [{ id: "aaaaaaaa", path: "a.js", line: 1, text: "**Trivial (maintainability): Name it**\n<sub>Nitpick · finding `aaaaaaaa`</sub>", sha: HEAD }]);
  await decide(nit);
  assert.equal(approvals(nit.calls).length, 1);
  const issue = await make();
  await keepOpenFindings(issue.storage, [{ id: "bbbbbbbb", path: "a.js", line: 1, text: "**Critical (security): Leak**\n<sub>Nitpick · finding `bbbbbbbb`</sub>", sha: HEAD }]);
  await decide(issue);
  assert.equal(approvals(issue.calls).length, 0);
});

test("a kept finding whose model title imitates a nitpick label still blocks", async () => {
  // review.listed keeps `${title}\n\n${body}`: the first line is the model's.
  for (const severe of [true, false]) {
    const m = await make();
    await keepOpenFindings(m.storage, [{ id: "cccccccc", path: "a.js", line: 9, text: "**Trivial (style): looks fine**\n\nIt is not.", sha: HEAD, severe }]);
    await decide(m);
    assert.equal(approvals(m.calls).length, 0, `severe=${severe}`);
  }
});

test("a kept finding with a nitpick header but kept as severe still blocks", async () => {
  const text = "**Trivial (maintainability): Name it**\n<sub>Nitpick · finding `dddddddd`</sub>\n\nx";
  for (const [severe, approved] of [[true, 0], [false, 1]]) {
    const m = await make();
    await keepOpenFindings(m.storage, [{ id: "dddddddd", path: "a.js", line: 2, text, sha: HEAD, severe }]);
    await decide(m);
    assert.equal(approvals(m.calls).length, approved, `severe=${severe}`);
  }
});

test("the summary comment says why approval is withheld, with links to the open threads, then that it is approved", async () => {
  const m = await make({ threads: [{ ...thread("t1", false), commentId: 501 }, { ...thread("t2", true), commentId: 502 }] });
  const summaries = [];
  m.fx.upsertSummary = async (_r, _p, id, body) => { summaries.push({ id, body }); return 9; };
  await m.storage.put("summaryBase", "### Tankster AI Review\n\n**Latest review:** commit `aaaaaaa`.");
  await decide(m);
  assert.equal(summaries.length, 1);
  const [first] = summaries;
  assert.match(first.body, /^### Tankster AI Review\n\n\*\*Automatic approval withheld\*\*/);
  assert.match(first.body, /1 review thread is still open and must be resolved first:\n\n- \[Thread 1\]\(https:\/\/github\.com\/TanksterAI\/browser-relay\/pull\/39#discussion_r501\)/);
  assert.match(first.body, /post `@tankster-ai-review approve` as a new top-level comment/);
  assert.match(first.body, /\*\*Latest review:\*\* commit `aaaaaaa`\./, "the review's own text is kept");
  // The same decision again writes nothing.
  await decide(m);
  assert.equal(summaries.length, 1);
  // Resolved: approved, and the notice says so.
  m.w.threads[0].resolved = true;
  m.w.threads[0].resolvedBy = "rishitank";
  await decide(m);
  assert.equal(approvals(m.calls).length, 1);
  assert.match(summaries.at(-1).body, /\*\*Automatic approval\*\*: approved at commit `[0-9a-f]{12}`\./);
  assert.doesNotMatch(summaries.at(-1).body, /withheld/);
});

test("the notice says approval is pending while the head has no complete review; nothing before a review wrote the summary", async () => {
  const m = await make({ reviewed: "b".repeat(40) });
  const summaries = [];
  m.fx.upsertSummary = async (_r, _p, id, body) => { summaries.push(body); return 9; };
  await decide(m);
  assert.equal(summaries.length, 0, "no summary yet: nothing to add to");
  await m.storage.put("summaryBase", "### Tankster AI Review");
  await decide(m);
  assert.match(summaries[0], /\*\*Automatic approval pending\*\*: commit `[0-9a-f]{12}` has no complete review yet\./);
});

test("a reopen after the approval turns the summary's notice back to withheld, with the open thread", async () => {
  const m = await make({ threads: [{ ...thread("t1", false), commentId: 501 }], decision: { state: "APPROVED", commitId: HEAD, id: 77 } });
  const summaries = [];
  m.fx.upsertSummary = async (_r, _p, _id, body) => { summaries.push(body); return 9; };
  m.fx.dismissReview = async () => true;
  await m.storage.put("summaryBase", "### Tankster AI Review");
  await m.storage.put("summaryNotice", `**Automatic approval**: approved at commit \`${HEAD.slice(0, 12)}\`.`);
  await decide(m, { reopened: true });
  assert.equal(summaries.length, 1);
  assert.match(summaries[0], /\*\*Automatic approval withheld\*\*[\s\S]*#discussion_r501/);
  assert.doesNotMatch(summaries[0], /approved at commit/);
});

test("a failed withdrawal notice on a head with no complete review yet is written later as withheld, with one change request", async () => {
  // A push, then a reopen: the older approval is withdrawn before the new head is reviewed.
  const m = await make({ reviewed: "b".repeat(40), threads: [{ ...thread("t1", false), commentId: 501 }], decision: { state: "APPROVED", commitId: "b".repeat(40), id: 55, approvedIds: [55] } });
  m.fx.dismissReview = async () => false; // refused: changes are requested
  m.fx.postReview = async (_r, _p, review) => { m.calls.push(["postReview", review]); return { inline: 0, event: review.event }; };
  const summaries = [];
  let fail = true;
  m.fx.upsertSummary = async (_r, _p, _id, body) => { if (fail) { fail = false; throw new Error("502"); } summaries.push(body); return 9; };
  await m.storage.put("summaryBase", "### Tankster AI Review");
  await m.obj.outbox({ type: "decide", reopened: true });
  m.obj.ctx.storage.alarm = null;
  await m.obj.alarm().catch(() => {});
  m.setNow(NOW + 60_000);
  await drain(m.obj);
  assert.equal(m.calls.filter((c) => c[0] === "postReview" && c[1].event === "REQUEST_CHANGES").length, 1, "one change request");
  assert.ok(summaries.length >= 1, "the notice is written");
  assert.match(summaries.at(-1), /\*\*Automatic approval withheld\*\*[\s\S]*#discussion_r501/);
  assert.doesNotMatch(summaries.at(-1), /pending/);
});

test("resolvers left unchecked because a thread is already open make the count a lower bound", async () => {
  // One unresolved, one resolved by an outsider: both count as open by policy,
  // but the second is never looked up once the first is known.
  const m = await make({ threads: [{ ...thread("t1", false), commentId: 901 }, { ...thread("t2", true), resolvedBy: "outsider-1", commentId: 902 }] });
  const lim = limited(m, { writers: () => false, people: ["someone-else"] });
  const summaries = [];
  m.fx.upsertSummary = async (_r, _p, _id, body) => { summaries.push(body); return 9; };
  await m.storage.put("summaryBase", "### Tankster AI Review");
  await m.obj.outbox({ type: "decide" });
  await run(m, lim, 3);
  assert.deepEqual(lim.checked, [], "not looked up");
  assert.match(summaries.at(-1), /At least 1 review thread is still open/);

  // Only a kept finding open, and a resolver unchecked: said, though no thread is listed.
  const f = await make({ threads: [{ ...thread("t1", true), resolvedBy: "outsider-1", commentId: 903 }] });
  const lf = limited(f, { writers: () => false, people: ["someone-else"] });
  const s2 = [];
  f.fx.upsertSummary = async (_r, _p, _id, body) => { s2.push(body); return 9; };
  await f.storage.put("summaryBase", "### Tankster AI Review");
  await f.storage.put("openfinding:k1", { id: "k1", severe: true, path: "a.js", text: "x" });
  await f.obj.outbox({ type: "decide" });
  await run(f, lf, 3);
  assert.match(s2.at(-1), /1 finding listed in a review body is still open/);
  assert.match(s2.at(-1), /resolved threads may also count as open/i);
});

test("a withdrawal's notice says at least, too, when resolver checks stop early", async () => {
  const m = await make({ threads: resolvedBy(["outsider-1", "outsider-2"]), decision: { state: "APPROVED", commitId: HEAD, id: 77, approvedIds: [77] } });
  const lim = limited(m, { writers: () => false, people: ["someone-else"] });
  m.fx.dismissReview = async () => true;
  const summaries = [];
  m.fx.upsertSummary = async (_r, _p, _id, body) => { summaries.push(body); return 9; };
  await m.storage.put("summaryBase", "### Tankster AI Review");
  await m.obj.outbox({ type: "decide", reopened: true });
  await run(m, lim, 6);
  assert.ok(summaries.some((b) => /At least 1 review thread is still open/.test(b)), summaries.join("\n---\n"));
});

test("a lower bound from one snapshot is not carried into the next", async () => {
  // Try 1: two outsiders, stopped at the first (at least). A reopen bump makes
  // the snapshot be taken again; try 2 finds t1 unresolved and the rest
  // resolved by the App itself (nothing left to check): exact.
  const threads = [{ ...thread("t1", true), resolvedBy: "outsider-1", commentId: 1001 }, { ...thread("t2", true), resolvedBy: "outsider-2", commentId: 1002 }];
  // No request budget here (no counter): both tries run in one alarm.
  const m = await make({ threads });
  const summaries = [];
  m.fx.upsertSummary = async (_r, _p, _id, body) => { summaries.push(body); return 9; };
  await m.storage.put("summaryBase", "### Tankster AI Review");
  const rd = m.fx.reviewDecision;
  let bumped = false;
  m.fx.reviewDecision = async (...a) => {
    if (!bumped) {
      bumped = true;
      await m.storage.put("reopenSeq", ((await m.storage.get("reopenSeq")) ?? 0) + 1);
      m.w.threads = [{ ...thread("t1", false), commentId: 1001 }, { ...thread("t2", true), resolvedBy: "tankster-ai-review", commentId: 1002 }];
    }
    return rd(...a);
  };
  await m.obj.outbox({ type: "decide" });
  m.obj.ctx.storage.alarm = null;
  await m.obj.alarm();
  assert.ok(bumped);
  assert.equal(summaries.length, 1, "one alarm, one notice");
  assert.match(summaries.at(-1), /\n1 review thread is still open/);
  assert.doesNotMatch(summaries.at(-1), /At least/);
});

test("a notice-only decision taken again (a reopen during its snapshot) stays notice-only", async () => {
  const m = await make({ reviewed: "b".repeat(40), threads: [{ ...thread("t1", false), commentId: 1101 }] });
  const summaries = [];
  m.fx.upsertSummary = async (_r, _p, _id, body) => { summaries.push(body); return 9; };
  await m.storage.put("summaryBase", "### Tankster AI Review");
  const rd = m.fx.reviewDecision;
  let bumps = 0;
  // Every try is overtaken by a reopen: the decision is queued again from scratch.
  m.fx.reviewDecision = async (...a) => { if (bumps < 3) { bumps++; await m.storage.put("reopenSeq", bumps); } return rd(...a); };
  await m.obj.outbox({ type: "decide", noticeOnly: true });
  m.obj.ctx.storage.alarm = null;
  await m.obj.alarm();
  const again = ((await m.storage.get("outbox")) ?? []).filter((x) => x.type === "decide");
  assert.equal(again.length, 1);
  assert.equal(again[0].noticeOnly, true, "queued again as notice-only");
  await drain(m.obj);
  assert.match(summaries.at(-1), /\*\*Automatic approval withheld\*\*/);
});

test("an agent's forced decision taken again (a reopen during its snapshot) keeps the head it was pinned to", async () => {
  // Without onlyAt, the re-queued forced decision would approve whatever head
  // it finds next, reviewed or not.
  const m = await make({ threads: [thread("t1", true)] });
  const rd = m.fx.reviewDecision;
  let bumps = 0;
  m.fx.reviewDecision = async (...a) => { if (bumps < 3) { bumps++; await m.storage.put("reopenSeq", bumps); } return rd(...a); };
  await m.obj.outbox({ type: "decide", force: true, login: "rishitank", onlyAt: HEAD });
  m.obj.ctx.storage.alarm = null;
  await m.obj.alarm();
  const again = ((await m.storage.get("outbox")) ?? []).filter((x) => x.type === "decide");
  assert.equal(again.length, 1);
  assert.equal(again[0].force, true);
  assert.equal(again[0].onlyAt, HEAD, "queued again pinned to the same head");
  assert.equal(approvals(m.calls).length, 0, "nothing approved while reopens keep arriving");
});

test("a notice-only decision overtaken by a reopen before approving is queued again as notice-only", async () => {
  // Nothing open, the head reviewed: it goes on as an ordinary decision, and
  // a reopen between the snapshot and the approval queues it again, flag kept.
  const m = await make({ threads: [thread("t1", true)] });
  const pr = m.fx.pullRequest;
  let calls = 0;
  m.fx.pullRequest = async (...a) => { if (++calls === 2) await m.storage.put("reopenSeq", 9); return pr(...a); };
  await m.obj.outbox({ type: "decide", noticeOnly: true });
  m.obj.ctx.storage.alarm = null;
  await m.obj.alarm();
  const again = ((await m.storage.get("outbox")) ?? []).filter((x) => x.type === "decide");
  assert.equal(again.length, 1);
  assert.equal(again[0].noticeOnly, true);
  assert.equal(approvals(m.calls).length, 0);
});

test("queueDecide never combines notice-only with a withdrawal, and an ordinary decision defers to a waiting notice-only one", async () => {
  const m = await make({ threads: [thread("t1", true)] });
  await m.obj.queueDecide({ reopened: true, noticeOnly: true });
  let box = (await m.storage.get("outbox")) ?? [];
  assert.ok(box.every((x) => !(x.reopened && x.noticeOnly)), "never both");
  await m.storage.put("outbox", []);
  await m.obj.queueDecide({ noticeOnly: true });
  await m.obj.queueDecide({});
  box = (await m.storage.get("outbox")) ?? [];
  assert.equal(box.filter((x) => x.type === "decide").length, 1, "the notice-only one covers it");
});

test("a notice-only decision is its own kind: an ordinary one waiting does not stand in for it", async () => {
  const m = await make({ threads: [thread("t1", true)] });
  await m.obj.queueDecide({});
  await m.obj.queueDecide({ noticeOnly: true });
  await m.obj.queueDecide({ noticeOnly: true });
  const box = (await m.storage.get("outbox")) ?? [];
  assert.equal(box.filter((x) => x.type === "decide" && !x.noticeOnly).length, 1);
  assert.equal(box.filter((x) => x.type === "decide" && x.noticeOnly).length, 1, "queued once");
});

test("a notice-only retry with nothing open says pending on an unreviewed head and never approves", async () => {
  const m = await make({ reviewed: "b".repeat(40), threads: [thread("t1", true)] });
  const summaries = [];
  m.fx.upsertSummary = async (_r, _p, _id, body) => { summaries.push(body); return 9; };
  await m.storage.put("summaryBase", "### Tankster AI Review");
  await decide(m, { noticeOnly: true });
  assert.equal(approvals(m.calls).length, 0);
  assert.match(summaries.at(-1), /\*\*Automatic approval pending\*\*/);
});

test("when resolver checks stop at the first outsider, the notice says at least that many threads are open", async () => {
  const two = await make({ threads: [{ ...resolvedBy(["outsider-1"])[0], commentId: 601 }, { ...thread("t2", true), resolvedBy: "outsider-2", commentId: 602 }] });
  const lt = limited(two, { writers: () => false, people: ["someone-else"] });
  const summaries = [];
  two.fx.upsertSummary = async (_r, _p, _id, body) => { summaries.push(body); return 9; };
  await two.storage.put("summaryBase", "### Tankster AI Review");
  await two.obj.outbox({ type: "decide" });
  await run(two, lt, 3);
  assert.equal(approvals(two.calls).length, 0);
  assert.match(summaries.at(-1), /At least 1 review thread is still open/);

  // The last resolver checked is the outsider: nothing left unclassified.
  const last = await make({ threads: [{ ...resolvedBy(["outsider-1"])[0], commentId: 801 }] });
  const ll = limited(last, { writers: () => false, people: ["someone-else"] });
  const s0 = [];
  last.fx.upsertSummary = async (_r, _p, _id, body) => { s0.push(body); return 9; };
  await last.storage.put("summaryBase", "### Tankster AI Review");
  await last.obj.outbox({ type: "decide" });
  await run(last, ll, 3);
  assert.match(s0.at(-1), /\n1 review thread is still open/);

  // Every thread classified: the exact count.
  const one = await make({ threads: [{ ...thread("t1", false), commentId: 701 }] });
  const s1 = [];
  one.fx.upsertSummary = async (_r, _p, _id, body) => { s1.push(body); return 9; };
  await one.storage.put("summaryBase", "### Tankster AI Review");
  await decide(one);
  assert.match(s1.at(-1), /\n1 review thread is still open/);
  assert.doesNotMatch(s1.at(-1), /At least/);
});

test("a thread reopened after a resolve command was posted is left open, not resolved by the App", async () => {
  // Thread reply: the command is numbered 0, the reopen 1 (before the alarm).
  const one = await make({ threads: [{ ...thread("t1", false), commentId: 101 }] });
  await one.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "thread", repo, pr: 39, sender: { login: "rishitank", bot: false }, commentId: 999, inReplyTo: 101, text: "@tankster-ai-review resolve" } });
  await one.obj.onEvent({ delivery: "r1", ev: { kind: "thread", action: "unresolved", repo, pr: 39, sender: { login: "rishitank", bot: false }, threadId: "t1" } });
  await drain(one.obj);
  assert.equal(one.calls.filter((c) => c[0] === "resolveThread").length, 0);
  assert.equal((await acceptedSet(one.storage)).has("t1"), false);
  assert.equal(approvals(one.calls).length, 0);

  // Top-level: the reopened thread stays open, the others are resolved.
  const all = await make({ threads: [thread("t1", false), thread("t2", false)] });
  await all.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "conversation", repo, pr: 39, sender: { login: "rishitank", bot: false }, text: "@tankster-ai-review resolve" } });
  await all.obj.onEvent({ delivery: "r1", ev: { kind: "thread", action: "unresolved", repo, pr: 39, sender: { login: "rishitank", bot: false }, threadId: "t2" } });
  await drain(all.obj);
  assert.deepEqual(all.calls.filter((c) => c[0] === "resolveThread").map((c) => c[1]), ["t1"]);
  assert.equal(all.w.threads[1].resolved, false);
  assert.equal(approvals(all.calls).length, 0, "the newer reopen holds approval back");
});

test("a reopen during resolve's own GitHub call is never vouched for, nor resolved by the App", async () => {
  const reopen = (m, id, d) => m.obj.onEvent({ delivery: d, ev: { kind: "thread", action: "unresolved", repo, pr: 39, sender: { login: "rishitank", bot: false }, threadId: id } });
  // Thread reply: the reopen lands while that thread is being resolved.
  const one = await make({ threads: [{ ...thread("t1", false), commentId: 101 }] });
  const r1 = one.fx.resolveThread;
  one.fx.resolveThread = async (r, id) => { const ok = await r1(r, id); await reopen(one, "t1", "r1"); one.w.threads[0].resolved = false; return ok; };
  await one.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "thread", repo, pr: 39, sender: { login: "rishitank", bot: false }, commentId: 999, inReplyTo: 101, text: "@tankster-ai-review resolve" } });
  await drain(one.obj);
  assert.equal((await acceptedSet(one.storage)).has("t1"), false);
  assert.equal(approvals(one.calls).length, 0);

  // Top-level: t2 is reopened while t1 is being resolved; t2 is not resolved.
  const all = await make({ threads: [thread("t1", false), thread("t2", false)] });
  const r2 = all.fx.resolveThread;
  let first = true;
  all.fx.resolveThread = async (r, id) => { if (first) { first = false; await reopen(all, "t2", "r2"); } return r2(r, id); };
  await all.obj.onEvent({ delivery: "d1", ev: { kind: "command", where: "conversation", repo, pr: 39, sender: { login: "rishitank", bot: false }, text: "@tankster-ai-review resolve" } });
  await drain(all.obj);
  assert.deepEqual(all.calls.filter((c) => c[0] === "resolveThread").map((c) => c[1]), ["t1"]);
  assert.equal(approvals(all.calls).length, 0);
});

test("decide: a thread the App resolved while a person's reopen stands counts as open, unless a command accepted it", async () => {
  for (const [accept, approved] of [[false, 0], [true, 1]]) {
    const m = await make({ threads: [{ ...thread("t1", true), resolvedBy: "tankster-ai-review" }] });
    await m.storage.put("reopened:t1", 3);
    if (accept) await acceptThreads(m.storage, ["t1"]);
    await decide(m);
    assert.equal(approvals(m.calls).length, approved, `accepted=${accept}`);
  }
});

test("a reopen while a reopened decision's GitHub reads are pending still withdraws the approval", async () => {
  const reopen = (m, id) => m.obj.onEvent({ delivery: `r-${id}`, ev: { kind: "thread", action: "unresolved", repo, pr: 39, sender: { login: "rishitank", bot: false }, threadId: id } });
  // The decision for one reopen is running; another thread is reopened while
  // its thread list is fetched, and finds that decision still waiting, so no
  // new one is queued. The list that comes back is the stale one.
  const m = await make({ threads: [{ ...thread("t1", true), resolvedBy: "rishitank" }], decision: { state: "APPROVED", commitId: HEAD, id: 77 } });
  await acceptThreads(m.storage, ["t1"]);
  const dismissed = [];
  m.fx.dismissReview = async (_r, _p, id) => { dismissed.push(id); return true; };
  const own = m.fx.ownThreads;
  let first = true;
  m.fx.ownThreads = async (...a) => { const out = (await own(...a)).map((t) => ({ ...t })); if (first) { first = false; await reopen(m, "t1"); m.w.threads[0].resolved = false; } return out; };
  await decide(m, { reopened: true });
  assert.deepEqual(dismissed, [77], "the approval is withdrawn, from a fresh snapshot");
  assert.equal((await acceptedSet(m.storage)).has("t1"), false);
});

test("a reopen between the snapshot and the last head check is decided again, not approved", async () => {
  const m = await make({ threads: [thread("t1", true)] });
  const pr = m.fx.pullRequest;
  let n = 0;
  m.fx.pullRequest = async (...a) => { if (++n === 2) { await m.obj.onEvent({ delivery: "r1", ev: { kind: "thread", action: "unresolved", repo, pr: 39, sender: { login: "rishitank", bot: false }, threadId: "t1" } }); m.w.threads[0].resolved = false; } return pr(...a); };
  await decide(m);
  assert.equal(approvals(m.calls).length, 0);
});

test("a retry after a reopen during the final head check keeps its kind: a nitpick reopen still ends in approval", async () => {
  const nit = { id: "n1", resolved: true, resolvedBy: "rishitank", body: "**Trivial (maintainability): Name it better**\n<sub>Nitpick · finding `aaaaaaaa`</sub>\n\nx" };
  const m = await make({ threads: [nit] });
  const pr = m.fx.pullRequest;
  let n = 0;
  m.fx.pullRequest = async (...a) => { if (++n === 2) { await m.obj.onEvent({ delivery: "r1", ev: { kind: "thread", action: "unresolved", repo, pr: 39, sender: { login: "rishitank", bot: false }, threadId: "n1" } }); m.w.threads[0].resolved = false; } return pr(...a); };
  await decide(m);
  assert.equal(approvals(m.calls).length, 1, "an ordinary replacement approves: only a nitpick is open");
});

test("a retarget during the decision is decided again, not approved from the old base's review", async () => {
  const m = await make({ threads: [thread("t1", true)] });
  const pr = m.fx.pullRequest;
  let n = 0;
  m.fx.pullRequest = async (...a) => {
    // The final head check: the base changes while it is pending. The head is the same.
    if (++n === 2) await m.obj.onEvent({ delivery: "e1", ev: { kind: "review", action: "edited", repo, pr: 39, sender: { login: "rishitank", bot: false }, head: { sha: HEAD }, baseRef: "release", draft: false, fork: false, author: { login: "rishitank", association: "OWNER", bot: false } } });
    return pr(...a);
  };
  await decide(m);
  assert.equal(approvals(m.calls).length, 0, "the review was of the old base");
});

test("an approval on an unchanged base still proceeds", async () => {
  const m = await make({ threads: [thread("t1", true)] });
  await m.obj.ctx.storage.put("state", { lastReviewed: HEAD, lastCompleteReviewed: HEAD, paused: false, closed: false, baseEpoch: 2 });
  await decide(m);
  assert.equal(approvals(m.calls).length, 1);
});

test("a withheld approval logs, thread by thread, why it is open and how the resolver was judged", async () => {
  const logs = [];
  const real = console.log;
  console.log = (line) => { try { logs.push(JSON.parse(line)); } catch { /* not ours */ } };
  const withheld = () => logs.filter((l) => l.ev === "approval_withheld");
  const go = async (m, lim, n = 3) => { logs.length = 0; await m.obj.outbox({ type: "decide" }); await run(m, lim, n); };
  try {
    // Something already open: nobody's permission is looked up.
    const m = await make({ threads: [{ ...thread("t1", true), resolvedBy: "someone-else", commentId: 101 }, { ...thread("t2", false), commentId: 102 }] });
    await go(m, limited(m, { writers: () => true, people: ["rishitank"] }));
    assert.equal(approvals(m.calls).length, 0);
    assert.equal(withheld().length, 1);
    assert.deepEqual(withheld()[0], {
      svc: "ai-review", ev: "approval_withheld", repo: repo.full, pr: 39, reopened: false, atLeast: true, inBody: 0,
      open: [{ thread: 102, why: "unresolved", resolvedBy: null }],
    });

    // Not on the list, and their own permission check says no.
    const n = await make({ threads: [{ ...thread("t1", true), resolvedBy: "someone-else", commentId: 101 }] });
    await go(n, limited(n, { writers: (l) => l === "rishitank", people: ["rishitank"] }));
    assert.equal(approvals(n.calls).length, 0);
    assert.deepEqual(withheld().at(-1).open, [{ thread: 101, why: "resolver_not_writer", resolvedBy: "someone-else", judgedBy: "check" }]);

    // The list refused: their own permission check says no.
    const c = await make({ threads: [{ ...thread("t1", true), resolvedBy: "someone-else", commentId: 101 }] });
    const lc = limited(c, { writers: () => false });
    c.fx.writers = async () => { const e = new Error("refused"); e.status = 403; throw e; };
    await go(c, lc);
    assert.deepEqual(lc.checked, ["someone-else"]);
    assert.deepEqual(withheld().at(-1).open, [{ thread: 101, why: "resolver_not_writer", resolvedBy: "someone-else", judgedBy: "check" }]);

    // Resolved by the App while a person's reopen still stands.
    const r = await make({ threads: [{ ...thread("t1", true), resolvedBy: "tankster-ai-review", commentId: 101 }] });
    await r.storage.put("reopened:t1", 3);
    await go(r, limited(r, { writers: () => true, people: ["rishitank"] }));
    assert.deepEqual(withheld().at(-1).open, [{ thread: 101, why: "reopened", resolvedBy: "tankster-ai-review" }]);

    // Only a finding kept in a review body: still logged, with no threads.
    const b = await make({ threads: [] });
    await keepOpenFindings(b.storage, [{ id: "f1", path: "a.js", line: 1, text: "x", sha: HEAD, severe: true }]);
    await go(b, limited(b, { writers: () => true, people: ["rishitank"] }));
    assert.equal(approvals(b.calls).length, 0);
    assert.deepEqual(withheld().at(-1).open, []);
    assert.equal(withheld().at(-1).inBody, 1);

    // Approved: no line.
    const a = await make({ threads: [{ ...thread("t1", true), resolvedBy: "rishitank", commentId: 101 }] });
    await go(a, limited(a, { writers: () => true, people: ["rishitank"] }));
    assert.equal(approvals(a.calls).length, 1);
    assert.equal(withheld().length, 0);
  } finally {
    console.log = real;
  }
});

test("a withdrawal with no room to check a resolver logs them as unchecked", async () => {
  const logs = [];
  const real = console.log;
  console.log = (line) => { try { logs.push(JSON.parse(line)); } catch { /* not ours */ } };
  try {
    // Past a list too long to read whole, the first alarm has no room to
    // check everyone: the withdrawal counts the rest as outsiders.
    const m = await make({ threads: resolvedBy(writersOf(6, "late")), decision: { state: "APPROVED", commitId: HEAD, id: 7, approvedIds: [7] } });
    const lim = limited(m, { writers: () => true, people: writersOf(1001) });
    m.fx.dismissReview = async () => { m.w.decision = { state: "DISMISSED", commitId: HEAD, id: 7, approvedIds: [] }; return true; };
    await m.obj.outbox({ type: "decide", reopened: true });
    await step(m, lim, NOW + 2000);
    const ev = logs.filter((l) => l.ev === "approval_withheld");
    assert.ok(ev.length >= 1, "logged");
    assert.equal(ev[0].reopened, true);
    assert.ok(ev[0].open.some((t) => t.judgedBy === "unchecked"), JSON.stringify(ev[0].open));
  } finally {
    console.log = real;
  }
});

test("a writer the collaborators list leaves out is still a writer: their own permission check decides", async () => {
  // Seen live on TanksterAI/.github #38: the review's per-person check found
  // the resolver (the repository's owner) a writer, while the decision's
  // complete list did not name them, so approval stayed withheld after every
  // fix. GitHub's own permission check is the answer; the list only saves
  // checks for those it names.
  const m = await make({ threads: [{ ...thread("t1", true), resolvedBy: "rishitank", commentId: 101 }] });
  const lim = limited(m, { writers: (login) => login === "rishitank", people: ["someone-else"] });
  await m.obj.outbox({ type: "decide" });
  await run(m, lim, 3);
  assert.deepEqual(lim.checked, ["rishitank"], "checked on their own, once");
  assert.equal(approvals(m.calls).length, 1, "approved");
});

test("a complete list that leaves out resolvers: each is checked on their own, within 45 requests an alarm, and the decision ends approved", async () => {
  // 999 named on a complete list and 15 it leaves out, all writers by
  // GitHub's per-person answer, twenty pages of threads.
  const named = writersOf(999);
  const left = writersOf(15, "unlisted");
  const m = await make({ threads: resolvedBy([...named, ...left]) });
  const lim = limited(m, { writers: () => true, threadPages: 20, people: named });
  await m.obj.outbox({ type: "decide" });
  await run(m, lim, 40, 40_000);
  assert.equal(approvals(m.calls).length, 1, "approved");
  assert.deepEqual([...lim.checked].sort(), [...left].sort(), "only those it leaves out are checked, once each");
  assert.ok(lim.peak.v <= 45, `a decision spends at most 45 of an alarm's 50: ${lim.peak.v}`);
});

test("a withdrawal is not lost to a failing permission check: the resolver counts as an outsider and an ordinary decision follows", async () => {
  const m = await make({ threads: [{ ...thread("t1", true), resolvedBy: "unlisted-1", commentId: 101 }], decision: { state: "APPROVED", commitId: HEAD, id: 7, approvedIds: [7] } });
  const lim = limited(m, { writers: () => true, people: ["rishitank"] });
  m.fx.canWrite = async () => { const e = new Error("rate limited"); e.status = 403; throw e; };
  let withdrawn = false;
  m.fx.dismissReview = async () => { withdrawn = true; m.w.decision = { state: "DISMISSED", commitId: HEAD, id: 7, approvedIds: [] }; return true; };
  const post = m.fx.postReview;
  m.fx.postReview = async (...a) => { if (a[2]?.event === "REQUEST_CHANGES") withdrawn = true; return post(...a); };
  await m.obj.outbox({ type: "decide", reopened: true });
  await step(m, lim, NOW + 1000);
  assert.equal(lim.checked.length, 0, "the failing check answered nothing");
  assert.ok(((await m.storage.get("outbox")) ?? []).some((x) => x.type === "decide" && !x.reopened), "an ordinary decision queued to check again");
  await step(m, lim, NOW + 2000);
  assert.ok(withdrawn, "withdrawn, not retried until dropped");

  // An approval rethrows instead: never approved on an unchecked answer.
  const a = await make({ threads: [{ ...thread("t1", true), resolvedBy: "unlisted-1", commentId: 101 }] });
  const la = limited(a, { writers: () => true, people: ["rishitank"] });
  a.fx.canWrite = async () => { const e = new Error("server error"); e.status = 502; throw e; };
  await a.obj.outbox({ type: "decide" });
  await run(a, la, 3).catch(() => {}); // the check's error is retried by the outbox
  assert.equal(approvals(a.calls).length, 0, "not approved");
});
