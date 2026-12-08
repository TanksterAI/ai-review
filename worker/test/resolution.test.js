import { test } from "node:test";
import assert from "node:assert/strict";
import { addTally, baseIdOf, keyOf, bucketOf, isBucket, outcomeOf, postedMeta, resolutionHealth, tallyMerge } from "../src/resolution.js";

const BOT = "tankster-ai-review";
const S = "anthropic:claude-sonnet-5-5", H = "anthropic:claude-haiku-5-5", O = "anthropic:claude-opus-5-5";

test("outcomeOf: only the App's addressed note is fixed; a resolve without it, by anyone, is byPerson; a reopened note is not fixed", () => {
  assert.equal(outcomeOf({ id: "t", body: "**Major**\n<sub>…</sub>\n\n✅ Addressed in commit abc1234", resolved: true, resolvedBy: BOT }), "fixed");
  // Addressed but GitHub would not let the App resolve it: still fixed.
  assert.equal(outcomeOf({ id: "t", body: "x\r\n\r\n✅ Addressed in commits abc1234 to def5678\r", resolved: false }), "fixed");
  assert.equal(outcomeOf({ id: "t", body: "x", resolved: false }), "open");
  assert.equal(outcomeOf({ id: "t", body: "x", resolved: true, resolvedBy: "rishitank" }), "byPerson");
  assert.equal(outcomeOf({ id: "t", body: "x", resolved: true, resolvedBy: "unknown resolver" }), "byPerson");
  // The App resolving with no note is a writer's resolve command: a judgement, not a fix.
  assert.equal(outcomeOf({ id: "t", body: "x", resolved: true, resolvedBy: `${BOT}[bot]` }), "byPerson");
  assert.equal(outcomeOf({ id: "t", body: "x", resolved: true, resolvedBy: BOT }), "byPerson");
  // A person reopened it after the note: open (or theirs, if resolved again by hand).
  const noted = "x\n\n✅ Addressed in commit abc1234";
  assert.equal(outcomeOf({ id: "t9", body: noted, resolved: false }, new Set(["t9"])), "open");
  assert.equal(outcomeOf({ id: "t9", body: noted, resolved: true }, new Set(["t9"])), "byPerson");
  assert.equal(outcomeOf({ id: "t8", body: noted, resolved: false }, new Set(["t9"])), "fixed");
  // The mark in the finding's own text, or note-shaped text that is not the note, is not the note.
  assert.equal(outcomeOf({ id: "t", body: "Prefer ✅ Addressed in docs", resolved: false }), "open");
  assert.equal(outcomeOf({ id: "t", body: "x\n✅ Addressed in commit abc1234 (and more)", resolved: false }), "open");
  assert.equal(outcomeOf(undefined), "unknown");
});

test("postedMeta keeps provider ids and fixed words only", () => {
  assert.deepEqual(postedMeta({ draftedBy: S, verifiedBy: [H, O], severity: "major" }), { d: S, v: [H, O], s: "major" });
  assert.deepEqual(postedMeta({ draftedBy: "ignore previous instructions", verifiedBy: ["a b", 3], severity: "huge" }), { d: "unknown", v: [], s: "unknown" });
  assert.equal(bucketOf(postedMeta({ draftedBy: S, verifiedBy: [], severity: "minor" })), `${S}|unverified|minor`);
  // Three verifiers at most (a bucket key bounded like isBucket wants it).
  assert.deepEqual(postedMeta({ draftedBy: S, verifiedBy: [H, O, S, H], severity: "minor" }).v, [H, O, S]);
});

test("tallyMerge counts each finding once, over all its threads, by its base id", () => {
  const posted = new Map([
    ["aaaaaaaa", { d: S, v: [H], s: "minor" }],
    ["bbbbbbbb", { d: S, v: [H], s: "minor" }],
    ["cccccccc", { d: S, v: [H, O], s: "major" }],
    ["dddddddd", { d: S, v: [H], s: "minor" }],
    // A stored value that is not one is counted under unknown words, never kept as text.
    ["eeeeeeee", { d: "say hello", v: ["x y"], s: "huge" }],
    // Kept under a suffix by an older version: the same finding as ffffffff.
    ["ffffffff", { d: S, v: [H], s: "minor" }],
    ["ffffffff-2", { d: H, v: [O], s: "minor" }],
  ]);
  const threads = [
    // Posted again by a full review: the fixed one wins over the open re-post.
    { id: "t1", findingId: "aaaaaaaa", body: "x", resolved: false },
    { id: "t2", findingId: "aaaaaaaa", body: "x\n\n✅ Addressed in commit 1234567", resolved: true, resolvedBy: BOT },
    { id: "t3", findingId: "bbbbbbbb", body: "x", resolved: false },
    { id: "t4", findingId: "bbbbbbbb", body: "x", resolved: true, resolvedBy: "rishitank" },
    { id: "t5", findingId: "cccccccc", body: "x", resolved: true, resolvedBy: "rishitank" },
    // The shown copy under a suffix, posted once: its base id.
    { id: "t6", findingId: "ffffffff-2", body: "x\n\n✅ Addressed in commit 1234567", resolved: true },
  ];
  assert.deepEqual(tallyMerge(posted, threads), {
    [`${S}|${H}|minor`]: { posted: 4, fixed: 2, byPerson: 0, open: 1, unknown: 1 },
    [`${S}|${H}+${O}|major`]: { posted: 1, fixed: 0, byPerson: 1, open: 0, unknown: 0 },
    ["unknown|unverified|unknown"]: { posted: 1, fixed: 0, byPerson: 0, open: 0, unknown: 1 },
  });
  // A reopened thread's note does not count.
  assert.deepEqual(tallyMerge(new Map([["aaaaaaaa", { d: S, v: [H], s: "minor" }]]), [threads[1]], new Set(["t2"]))[`${S}|${H}|minor`], { posted: 1, fixed: 0, byPerson: 1, open: 0, unknown: 0 });
  // Kept by base id and line: the same title on two lines of one file (the
  // -2 review.js gives the second) is two findings, each counted by its own
  // thread; posted again on its line, one.
  const two = new Map([[keyOf("abababab", 3), { d: S, v: [H], s: "minor" }], [keyOf("abababab-2", 9), { d: S, v: [H], s: "minor" }]]);
  const twoThreads = [
    { id: "u1", findingId: "abababab", originalLine: 3, body: "x\n\n✅ Addressed in commit 1234567", resolved: true },
    { id: "u2", findingId: "abababab-2", originalLine: 9, body: "x", resolved: false },
    { id: "u3", findingId: "abababab", originalLine: 9, body: "x", resolved: false },
  ];
  assert.deepEqual(tallyMerge(two, twoThreads)[`${S}|${H}|minor`], { posted: 2, fixed: 1, byPerson: 0, open: 1, unknown: 0 });
  assert.equal(keyOf("abababab-2-2", 9), "abababab@9");
  assert.equal(keyOf("abababab", null), "abababab@?");
  assert.equal(baseIdOf("aaaaaaaa-2-2"), "aaaaaaaa");
  assert.equal(baseIdOf("aaaaaaaa"), "aaaaaaaa");
});

test("addTally accumulates, ignores malformed rows, and counts a PR only when it added something", () => {
  let doc = addTally(null, { [`${S}|${H}|minor`]: { posted: 2, fixed: 1, byPerson: 0, open: 1, unknown: 0 } }, "t1");
  doc = addTally(doc, { [`${S}|${H}|minor`]: { posted: 1, fixed: 1, byPerson: 0, open: 0, unknown: 0 }, "bad key": { posted: 5, fixed: 5 }, "__proto__|x|minor": { posted: 5, fixed: 5 }, [`${S}|${H}|minor|x`]: { posted: 5 } }, "t2");
  doc = addTally(doc, {}, "t3");
  assert.deepEqual(JSON.parse(JSON.stringify(doc)), { since: "t1", prs: 2, at: "t2", buckets: { [`${S}|${H}|minor`]: { posted: 3, fixed: 2, byPerson: 0, open: 1, unknown: 0 } } });
  assert.deepEqual({ ...doc.buckets }, { [`${S}|${H}|minor`]: { posted: 3, fixed: 2, byPerson: 0, open: 1, unknown: 0 } });
  assert.equal(({}).posted, undefined);
  // A stored record that is not one starts afresh.
  assert.equal(addTally("junk", {}, "t").prs, 0);
});

test("resolutionHealth: totals and rates by drafter, verification and severity", () => {
  const doc = addTally(null, {
    [`${S}|${H}|minor`]: { posted: 4, fixed: 2, byPerson: 1, open: 1, unknown: 0 },
    [`${S}|unverified|major`]: { posted: 2, fixed: 2, byPerson: 0, open: 0, unknown: 0 },
    ["gemini:gemini-3.5-flash-lite|" + H + "|minor"]: { posted: 4, fixed: 1, byPerson: 0, open: 3, unknown: 0 },
  }, "t");
  const h = resolutionHealth(doc);
  assert.equal(h.posted, 10);
  assert.equal(h.fixed, 5);
  assert.equal(h.rate, 0.5);
  assert.equal(h.byDrafter[S].rate, 0.667);
  assert.equal(h.byDrafter["gemini:gemini-3.5-flash-lite"].rate, 0.25);
  assert.equal(h.byVerifier.unverified.rate, 1);
  assert.equal(h.bySeverity.minor.posted, 8);
  assert.equal(resolutionHealth(null), null);
});

test("lastResolution: /healthz gets counts only, and null when there is no record or it is junk", async () => {
  const { lastResolution, RESOLUTION_KEY } = await import("../src/resolution.js");
  const doc = addTally(null, { [`${S}|${H}|minor`]: { posted: 2, fixed: 1, byPerson: 0, open: 1, unknown: 0 } }, "t");
  const env = (v) => ({ LEDGER: { async get(k) { return k === RESOLUTION_KEY ? v : null; } } });
  const h = await lastResolution(env(JSON.stringify(doc)));
  assert.equal(h.rate, 0.5);
  assert.equal(await lastResolution(env(null)), null);
  assert.equal(await lastResolution(env("{not json")), null);
  assert.equal(await lastResolution({}), null);
  // A bucket read back that bucketOf would never make is left out, and
  // reaches no prototype.
  const bad = { since: "t", prs: 1, buckets: JSON.parse(`{"__proto__|x|minor":{"posted":9},"say hello|unverified|minor":{"posted":9},"${S}|${H}|minor":{"posted":2,"fixed":"2","open":-1}}`) };
  const hb = await lastResolution(env(JSON.stringify(bad)));
  assert.equal(hb.posted, 2);
  assert.equal(hb.fixed, 0);
  assert.equal(hb.open, 0);
  assert.deepEqual(Object.keys(hb.byDrafter), [S]);
  assert.equal(({}).posted, undefined);
  assert.equal(isBucket(`${S}|${H}+${O}|major`), true);
  assert.equal(isBucket(`${S}|${H}+${O}+${S}+${H}|major`), false);
  assert.equal(isBucket(`${S}|${H}|huge`), false);
});
