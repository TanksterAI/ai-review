import { test } from "node:test";
import assert from "node:assert/strict";
import { SEEDED } from "../eval/seeded.js";
import { HISTORY } from "../eval/history.js";
import { LINE_SLACK, MIN_JUDGED, PRECISION_GATE, buildPairs, caseRev, rescoreCell, acceptedFindings, demote, demotedDrafters, falseFindings, freeEscalation, idOf, isPaidDay, newFailures, planNight, scoreCell, standing, summarise, validateCase } from "../src/eval-core.js";
import { rotatedChain } from "../src/review-run.js";
import { config } from "../src/config.js";

const kase = (over = {}) => ({
  id: "k-one", source: "seeded", exhaustive: false, title: "t", body: "",
  files: [{ filename: "a.js", status: "added", additions: 12, deletions: 0, patch: `@@ -0,0 +1,12 @@\n${Array.from({ length: 12 }, (_, i) => `+line ${i + 1}`).join("\n")}` }],
  expect: [{ path: "a.js", line: 2, note: "real" }], reject: [{ path: "a.js", line: 10, note: "wrong" }],
  ...over,
});
const at = (path, line) => ({ path, line });

test("every case in the repository is valid, uniquely named, and has its labels on lines the diff shows", () => {
  const ids = new Set();
  for (const c of [...SEEDED, ...HISTORY]) {
    const v = validateCase(c);
    assert.ok(v.ok, `${c.id}: ${v.errors?.join("; ")}`);
    assert.ok(!ids.has(c.id), `${c.id} twice`);
    ids.add(c.id);
  }
  assert.ok(SEEDED.length >= 12);
  // A real defect, a trap and a clean change are all there.
  assert.ok(SEEDED.some((c) => c.expect.length), "defects");
  assert.ok(SEEDED.some((c) => c.reject.length && c.context), "traps with context");
  assert.ok(SEEDED.some((c) => !c.expect.length && !c.reject.length && c.exhaustive), "clean changes");
});

test("a bad case is named, not run: labels off the diff, labels too close, no labels without exhaustive, two batches", () => {
  const bad = (over) => validateCase(kase(over), { batchChars: 60_000 }).errors?.join(" | ") ?? "";
  assert.match(bad({ expect: [{ path: "a.js", line: 99, note: "x" }] }), /not a line the diff shows/);
  assert.match(bad({ expect: [{ path: "a.js", line: 2, note: "x" }], reject: [{ path: "a.js", line: 2 + 2 * LINE_SLACK, note: "y" }] }), /too close to tell apart/);
  assert.equal(bad({ expect: [{ path: "a.js", line: 2, note: "x" }], reject: [{ path: "a.js", line: 3 + 2 * LINE_SLACK, note: "y" }] }), "");
  assert.match(bad({ expect: [], reject: [], exhaustive: false }), /must be exhaustive/);
  assert.match(bad({ id: "X" }), /id must be/);
  assert.match(bad({ exhaustive: "yes" }), /exhaustive must be true or false/);
  assert.match(bad({ files: [] }), /files: 1 to 8/);
  assert.match(bad({ context: { guidelines: Array.from({ length: 7 }, () => ({ path: "p", text: "t" })) } }), /at most 6/);
  assert.match(bad({ context: { related: [{ for: "elsewhere.js", symbol: "f", path: "p", text: "t" }] } }), /a file the diff changes/);
  assert.equal(bad({ context: { related: [{ for: "a.js", symbol: "f", path: "p", text: "t" }] } }), "");
  const big = { filename: "b.js", status: "added", additions: 1, deletions: 0, patch: `@@ -0,0 +1,1 @@\n+${"x".repeat(100)}` };
  assert.match(validateCase(kase({ expect: [], reject: [], exhaustive: true, files: [big, { ...big, filename: "c.js" }] }), { batchChars: 150 }).errors.join(), /one batch/);
});

test("a label on code the review leaves out of the models' view is refused, not scored as missed", () => {
  const second = { filename: "b.js", status: "added", additions: 12, deletions: 0, patch: `@@ -0,0 +1,12 @@\n${Array.from({ length: 12 }, (_, i) => `+other ${i + 1}`).join("\n")}`, patch_omitted: true };
  const v = validateCase(kase({ files: [kase().files[0], second], expect: [{ path: "a.js", line: 2, note: "x" }, { path: "b.js", line: 5, note: "never shown" }], reject: [] }));
  assert.equal(v.ok, false);
  assert.match(v.errors.join(), /b\.js:5 is code the review does not show/);
  // Without the omission the same labels are fine.
  assert.ok(validateCase(kase({ files: [kase().files[0], { ...second, patch_omitted: false }], expect: [{ path: "a.js", line: 2, note: "x" }, { path: "b.js", line: 5, note: "shown" }], reject: [] })).ok);
});

test("the bundled cases alone hold enough expected findings for a perfect pair to reach the gate", () => {
  assert.ok(SEEDED.reduce((n, c) => n + c.expect.length, 0) >= MIN_JUDGED);
});

test("scoring: a finding at a label is a true positive once; a repeat is a duplicate; a reject label is a false positive", () => {
  const c = kase();
  assert.deepEqual(scoreCell([at("a.js", 2)], c), { posted: 1, tp: 1, dup: 0, fp: 0, unjudged: 0, accepted: 0, expected: 1, missed: 0 });
  assert.deepEqual(scoreCell([at("a.js", 2), at("a.js", 2 + LINE_SLACK)], c), { posted: 2, tp: 1, dup: 1, fp: 0, unjudged: 0, accepted: 0, expected: 1, missed: 0 });
  assert.deepEqual(scoreCell([at("a.js", 10 - LINE_SLACK)], c), { posted: 1, tp: 0, dup: 0, fp: 1, unjudged: 0, accepted: 0, expected: 1, missed: 1 });
  assert.deepEqual(scoreCell([], c), { posted: 0, tp: 0, dup: 0, fp: 0, unjudged: 0, accepted: 0, expected: 1, missed: 1 });
});

test("accept labels: a finding there is true (counted apart, never missed); an expect label close by wins; precision counts it as true", () => {
  const c = kase({ exhaustive: true, accept: [{ path: "a.js", line: 6, note: "a minor real issue the case does not require" }] });
  assert.deepEqual(scoreCell([at("a.js", 6)], c), { posted: 1, tp: 0, dup: 0, fp: 0, unjudged: 0, accepted: 1, expected: 1, missed: 1 });
  // Near both: the expect label wins.
  assert.deepEqual(scoreCell([at("a.js", 4)], c), { posted: 1, tp: 1, dup: 0, fp: 0, unjudged: 0, accepted: 0, expected: 1, missed: 0 });
  // Twice at the accept label: the second is a duplicate.
  assert.equal(scoreCell([at("a.js", 6), at("a.js", 7)], c).dup, 1);
  assert.deepEqual(falseFindings([at("a.js", 6)], { ...c, id: "k" }), []);
  // A case with no accept list scores as before.
  assert.equal(scoreCell([at("a.js", 6)], kase({ exhaustive: true })).fp, 1);
  // Precision: (tp + accepted) / (tp + accepted + fp), judged over all three.
  const s = standing([{ caseId: "k", tp: 21, accepted: 1, fp: 1, dup: 0, unjudged: 0, posted: 23, expected: 21, missed: 0 }]);
  assert.equal(s.judged, 23);
  assert.equal(s.precision, 22 / 23);
  assert.equal(s.status, "pass");
  assert.equal(s.recall, 1);
});

test("the pagination case accepts the page-validation finding (judged with Rishi, 10 Dec) and still expects the off-by-one", () => {
  const c = SEEDED.find((x) => x.id === "seed-pagination-off-by-one");
  assert.ok(validateCase(c).ok);
  assert.equal(c.accept[0].line, 5, "on the start line");
  // Sonnet's and Gemini's titles from the 8 Dec eval are accepted; another finding on those lines is not.
  assert.equal(scoreCell([{ path: "src/audit/paginate.js", line: 5, title: "No validation of page argument" }], c).accepted, 1);
  assert.equal(scoreCell([{ path: "src/audit/paginate.js", line: 5, title: "No validation of page; page < 1 or non-integer gives wrong results" }], c).accepted, 1);
  assert.equal(scoreCell([{ path: "src/audit/paginate.js", line: 4, title: "pageOf should be the default export" }], c).fp, 1);
  for (const title of ["Unchecked page number", "page 0 returns undefined rows", "page can be negative"]) assert.equal(scoreCell([{ path: "src/audit/paginate.js", line: 5, title }], c).accepted, 1, title);
  for (const title of ["Check the return type of page", "Zero-based index confusion in page start", "Missing JSDoc for pageOf"]) assert.equal(scoreCell([{ path: "src/audit/paginate.js", line: 5, title }], c).fp, 1, title);
  const titled = (line) => ({ path: "src/audit/paginate.js", line, title: "page is not checked" });
  assert.deepEqual(scoreCell([titled(5), at("src/audit/paginate.js", 8)], c), { posted: 2, tp: 1, dup: 0, fp: 0, unjudged: 0, accepted: 1, expected: 1, missed: 0 });
  // The off-by-one alone is still all the case requires.
  assert.equal(scoreCell([at("src/audit/paginate.js", 8)], c).missed, 0);
});

test("caseRev: an accept label never changes a case's revision, so no stored result goes stale for it", () => {
  const base = kase();
  assert.equal(caseRev({ ...base, accept: [{ path: "a.js", line: 6, note: "x" }] }), caseRev(base));
  // Anything else still does.
  assert.notEqual(caseRev({ ...base, expect: [{ path: "a.js", line: 3, note: "x" }] }), caseRev(base));
});

test("rescoreCell and summarise: a stored result is scored against today's accept labels from its recorded false findings", () => {
  const k = kase({ id: "k-one", exhaustive: true, accept: [{ path: "a.js", line: 6, note: "real", match: "page" }] });
  const cell = { pair: "d>v", caseId: "k-one", rev: caseRev(k), tp: 1, fp: 3, dup: 0, unjudged: 0, posted: 4, expected: 1, missed: 0,
    falseAt: [
      { path: "a.js", line: 6, title: "No validation of page", why: "exhaustive" },
      { path: "a.js", line: 7, title: "page can be negative", why: "exhaustive" },
      { path: "a.js", line: 6, title: "Unused import", why: "exhaustive" },
    ] };
  const r = rescoreCell(cell, k);
  // The first is accepted, the second is a duplicate of it, and the third's title does not match: still false.
  assert.deepEqual([r.fp, r.accepted, r.dup], [1, 1, 1]);
  assert.deepEqual(r.falseAt.map((x) => x.title), ["Unused import"]);
  // A trap is never accepted, even on the line.
  assert.equal(rescoreCell({ ...cell, falseAt: [{ path: "a.js", line: 6, title: "page", why: "reject" }], fp: 1 }, k).fp, 1);
  // No accept labels, or nothing recorded: the cell is returned as it is.
  // No accept labels in an exhaustive case: the recorded false findings stay false.
  assert.deepEqual([rescoreCell(cell, { ...k, accept: undefined }).fp, rescoreCell(cell, { ...k, accept: undefined }).accepted ?? 0], [3, 0]);
  assert.equal(rescoreCell({ ...cell, falseAt: undefined }, k).fp, 3);
  // Idempotent: a rescored cell records nothing the labels take.
  assert.deepEqual(rescoreCell(r, k), r);
  // summarise uses it, by the case.
  const one = summarise([cell], { caseRevs: new Map([["k-one", caseRev(k)]]), kases: new Map([["k-one", k]]), now: 7 }).pairs[0];
  assert.deepEqual([one.tp, one.accepted, one.fp, one.dup], [1, 1, 1, 1]);
  const without = summarise([cell], { caseRevs: new Map([["k-one", caseRev(k)]]), now: 7 }).pairs[0];
  assert.deepEqual([without.accepted, without.fp], [0, 3]);
});

test("rescoreCell both ways: an accept label tightened or removed later turns its accepted findings false again; nothing counts twice", () => {
  const k = kase({ id: "k-one", exhaustive: true, accept: [{ path: "a.js", line: 6, note: "real", match: "page" }] });
  const posted = [{ path: "a.js", line: 6, title: "No validation of page" }, { path: "a.js", line: 7, title: "page can be negative" }, { path: "a.js", line: 5, title: "Unused import" }];
  const cell = { caseId: "k-one", ...scoreCell(posted, k), falseAt: falseFindings(posted, k), acceptedAt: acceptedFindings(posted, k) };
  assert.deepEqual([cell.accepted, cell.dup, cell.fp], [1, 1, 1]);
  assert.deepEqual(cell.acceptedAt.map((x) => Boolean(x.dup)), [false, true]);
  // Unchanged labels: unchanged counts.
  const same = rescoreCell(cell, k);
  assert.deepEqual([same.accepted, same.dup, same.fp], [1, 1, 1]);
  // The label removed: both are false again (the duplicate too), and recorded as false.
  const gone = rescoreCell(cell, { ...k, accept: [] });
  assert.deepEqual([gone.accepted, gone.dup, gone.fp], [0, 0, 3]);
  assert.equal(gone.acceptedAt, undefined);
  assert.equal(gone.falseAt.length, 3);
  // Tightened to one title: the other is false, not a duplicate.
  const tight = rescoreCell(cell, { ...k, accept: [{ ...k.accept[0], match: "validation" }] });
  assert.deepEqual([tight.accepted, tight.dup, tight.fp], [1, 0, 2]);
  // Loosened: never more accepted than labels, the rest are duplicates.
  const loose = rescoreCell(cell, { ...k, accept: [{ ...k.accept[0], match: "." }] });
  assert.deepEqual([loose.accepted, loose.dup, loose.fp], [1, 2, 0]);
  // Counts kept apart from the recorded ones are kept (a cell that already had one accepted elsewhere).
  const more = rescoreCell({ ...cell, accepted: cell.accepted + 1 }, k);
  assert.equal(more.accepted, 2);
  // Counts that do not add up with what was recorded: returned as they are.
  const odd = { ...cell, fp: 0 };
  assert.equal(rescoreCell(odd, { ...k, accept: [] }), odd);
  // In a case that is not exhaustive, a finding no label takes is unjudged, not false.
  const loosely = rescoreCell(cell, { ...k, exhaustive: false, accept: [] });
  assert.deepEqual([loosely.accepted, loosely.fp, loosely.unjudged], [0, 0, 3]);
});

test("accepts: the place still counts when the title matches, and the match ignores case", () => {
  const c = kase({ exhaustive: true, accept: [{ path: "a.js", line: 6, note: "real", match: "valid" }] });
  assert.equal(scoreCell([{ path: "a.js", line: 12, title: "No validation" }], c).fp, 1);
  assert.equal(scoreCell([{ path: "a.js", line: 6, title: "NO VALIDATION" }], c).accepted, 1);
});

test("accept match: a finding near the label is accepted only when its title matches", () => {
  const c = kase({ exhaustive: true, accept: [{ path: "a.js", line: 6, note: "real", match: "valid" }] });
  assert.equal(scoreCell([{ path: "a.js", line: 6, title: "No validation" }], c).accepted, 1);
  assert.equal(scoreCell([{ path: "a.js", line: 6, title: "Rename this" }], c).fp, 1);
  assert.deepEqual(falseFindings([{ path: "a.js", line: 6, title: "Rename this" }], c).map((x) => x.title), ["Rename this"]);
});

test("validateCase: accept labels need a shown line; one too close to a reject label is refused, one by an expect label is not", () => {
  const bad = (over) => (validateCase(kase(over)).errors ?? []).join(";");
  assert.equal(bad({ accept: [{ path: "a.js", line: 2 + LINE_SLACK, note: "near the expect label" }] }), "");
  assert.match(bad({ accept: [{ path: "a.js", line: 10 - LINE_SLACK, note: "near the trap" }] }), /too close to tell apart/);
  assert.match(bad({ accept: [{ path: "a.js", line: 999, note: "x" }] }), /accept: a\.js:999 is not a line the diff shows/);
  assert.match(bad({ accept: "x" }), /accept must be a list/);
  // Absent is the same as empty; null is not a list.
  assert.equal(bad({}), "");
  assert.match(bad({ accept: null }), /accept must be a list/);
  // A match must be a pattern that compiles; an accept label on an expect label's own line could never be reached.
  assert.match(bad({ accept: [{ path: "a.js", line: 6, note: "x", match: "(" }] }), /not a valid pattern/);
  assert.match(bad({ accept: [{ path: "a.js", line: 6, note: "x", match: "" }] }), /1 to 200 characters/);
  assert.match(bad({ accept: [{ path: "a.js", line: 5, note: "x", match: "a".repeat(201) }] }), /1 to 200 characters/);
  assert.equal(bad({ accept: [{ path: "a.js", line: 5, note: "x", match: "a".repeat(200) }] }), "");
  assert.equal(bad({ accept: [{ path: "a.js", line: 5, note: "x", match: "valid" }] }), "");
  assert.match(bad({ accept: [{ path: "a.js", line: 2, note: "x" }] }), /could never be reached/);
});

test("a finding elsewhere is unjudged unless the author vouched the case is exhaustive; other files and general findings never match a label", () => {
  const loose = kase();
  assert.equal(scoreCell([at("a.js", 6)], loose).unjudged, 1);
  assert.equal(scoreCell([at("a.js", 6)], loose).fp, 0);
  const exact = kase({ exhaustive: true });
  assert.equal(scoreCell([at("a.js", 6)], exact).fp, 1);
  assert.equal(scoreCell([at("b.js", 2)], exact).tp, 0);
  assert.equal(scoreCell([at("b.js", 2)], exact).fp, 1);
  assert.equal(scoreCell([{ path: "a.js", line: null }], exact).fp, 1);
  assert.equal(scoreCell([{ path: "a.js", line: NaN }], loose).unjudged, 1);
});

test("standing: precision is true over true plus false positives; it needs 20 judged findings, and the gate is 95%", () => {
  const cell = (tp, fp, extra = {}) => ({ posted: tp + fp, tp, fp, dup: 0, unjudged: 0, expected: tp + 1, missed: 1, ...extra });
  assert.equal(PRECISION_GATE, 0.95);
  assert.equal(MIN_JUDGED, 20);
  assert.equal(standing([cell(19, 1)]).status, "pass");
  assert.equal(standing([cell(19, 1)]).precision, 0.95);
  assert.equal(standing([cell(18, 2)]).status, "fail");
  assert.equal(standing([cell(10, 9)]).status, "insufficient");
  assert.equal(standing([]).status, "insufficient");
  assert.equal(standing([]).precision, null);
  // Cells that could not run (an error) are not counted at all.
  const s = standing([cell(19, 1), { error: "out of quota", kind: "deferred" }, cell(0, 0, { expected: 0, missed: 0 })]);
  assert.equal(s.cases, 2);
  assert.equal(s.judged, 20);
  assert.ok(Math.abs(s.recall - 19 / 20) < 1e-9);
  // Unjudged findings are reported, never held against the pair.
  assert.equal(standing([cell(20, 0, { unjudged: 5, posted: 25 })]).precision, 1);
});

test("a case that changed has no results: its old cells are ignored", () => {
  const c = kase();
  const rev = caseRev(c);
  assert.notEqual(caseRev({ ...c, expect: [] }), rev);
  assert.equal(caseRev(structuredClone(c)), rev);
  const cells = [{ pair: "a>b", caseId: "k-one", rev, at: 5, tp: 1, fp: 0, posted: 1, expected: 1, dup: 0, unjudged: 0, missed: 0 }, { pair: "a>b", caseId: "k-one", rev: "old", at: 4, tp: 0, fp: 9, posted: 9, expected: 0, dup: 0, unjudged: 0, missed: 0 }];
  const s = summarise(cells, { caseRevs: new Map([["k-one", rev]]), now: 7 });
  assert.equal(s.pairs.length, 1);
  assert.equal(s.pairs[0].fp, 0);
  assert.equal(s.pairs[0].drafter, "a");
  assert.equal(s.pairs[0].verifier, "b");
  assert.equal(summarise(cells, { caseRevs: new Map(), now: 7 }).pairs.length, 0);
});

test("a drafter is demoted only when it has judged pairs and none passes; one passing pair keeps its place", () => {
  const p = (drafter, verifier, status) => ({ pair: `${drafter}>${verifier}`, drafter, verifier, status });
  const sum = { pairs: [p("d1", "v1", "fail"), p("d1", "v2", "fail"), p("d2", "v1", "fail"), p("d2", "v2", "pass"), p("d3", "v1", "insufficient"), p("d4", "v1", "fail"), p("d4", "v2", "insufficient")] };
  assert.deepEqual(demotedDrafters(sum), ["d1", "d4"]);
  assert.deepEqual(demotedDrafters({ pairs: [] }), []);
});

test("an alert is for a pair that newly fails, not for one that has been failing", () => {
  const f = (pair, status) => ({ pair, status });
  assert.deepEqual(newFailures({ pairs: [f("a>b", "fail")] }, { pairs: [f("a>b", "fail"), f("c>b", "fail"), f("d>b", "pass")] }).map((x) => x.pair), ["c>b"]);
  assert.equal(newFailures(null, { pairs: [f("a>b", "fail")] }).length, 1);
  assert.equal(newFailures({ pairs: [f("a>b", "fail")] }, { pairs: [f("a>b", "pass")] }).length, 0);
});

test("demote moves ids behind the rest and removes nothing; rotation keeps the demoted after the other free models and before the paid", () => {
  const chain = [{ kind: "gemini", model: "a" }, { kind: "gemini", model: "b" }, { kind: "workers-ai", model: "c" }, { kind: "anthropic", model: "h" }];
  assert.deepEqual(demote(chain, ["gemini:a"]).map((x) => x.model), ["b", "c", "h", "a"]);
  assert.equal(demote(chain, []), chain);
  assert.deepEqual(demote(chain, ["nope"]).map((x) => x.model), ["a", "b", "c", "h"]);
  assert.deepEqual(rotatedChain(chain, 0, ["gemini:a"]).map((x) => x.model), ["b", "c", "a", "h"]);
  assert.deepEqual(rotatedChain(chain, 1, ["gemini:a"]).map((x) => x.model), ["c", "b", "a", "h"]);
  assert.deepEqual(rotatedChain(chain, 1, []).map((x) => x.model), ["b", "c", "a", "h"]);
  // Every model still in the chain, however many are demoted.
  assert.equal(rotatedChain(chain, 3, ["gemini:a", "gemini:b", "workers-ai:c"]).length, 4);
});

test("pairs: every drafter with every verifier but itself; the Anthropic ones are paid; the free escalation excludes them", () => {
  const env = { DRAFT_CHAIN: "gemini:g1,workers-ai:w1,anthropic:claude-haiku-5-5", VERIFY_CHAIN: "anthropic:claude-haiku-5-5", VERIFY_FALLBACK: "gemini:g1,workers-ai:w1" };
  const pairs = buildPairs(env, config(env));
  assert.deepEqual(pairs.map((p) => p.id), [
    "gemini:g1>anthropic:claude-haiku-5-5", "gemini:g1>workers-ai:w1",
    "workers-ai:w1>anthropic:claude-haiku-5-5", "workers-ai:w1>gemini:g1",
    "anthropic:claude-haiku-5-5>gemini:g1", "anthropic:claude-haiku-5-5>workers-ai:w1",
  ]);
  assert.deepEqual(pairs.map((p) => p.paid), [true, false, true, false, true, true]);
  assert.equal(freeEscalation(env), "gemini:g1,workers-ai:w1");
  assert.equal(idOf({ kind: "gemini", model: "m" }), "gemini:m");
});

test("EVAL_CANDIDATE_ROLE limits a candidate to the role being decided", () => {
  const base = { DRAFT_CHAIN: "gemini:g1", VERIFY_CHAIN: "anthropic:claude-haiku-5-5", VERIFY_FALLBACK: "gemini:g1", EVAL_CANDIDATES: "anthropic:claude-sonnet-5-5" };
  const ids = (env) => buildPairs(env, config(env)).map((p) => p.id);
  const sonnet = "anthropic:claude-sonnet-5-5";
  assert.ok(ids(base).some((id) => id.startsWith(`${sonnet}>`)) && ids(base).some((id) => id.endsWith(`>${sonnet}`)), "both roles by default");
  const drafter = ids({ ...base, EVAL_CANDIDATE_ROLE: "drafter" });
  assert.ok(drafter.some((id) => id.startsWith(`${sonnet}>`)));
  assert.ok(!drafter.some((id) => id.endsWith(`>${sonnet}`)), "never as a verifier");
  const verifier = ids({ ...base, EVAL_CANDIDATE_ROLE: "verifier" });
  assert.ok(verifier.some((id) => id.endsWith(`>${sonnet}`)) && !verifier.some((id) => id.startsWith(`${sonnet}>`)));
});

test("EVAL_CANDIDATE_DRAFTER pairs a verifier candidate with one drafter only, as the live chains are shaped", () => {
  // As live on 12 Dec: Sonnet is an escalation model, not in DRAFT_CHAIN.
  const base = { DRAFT_CHAIN: "gemini:g1,anthropic:claude-haiku-5-5", ESCALATE_CHAIN: "anthropic:claude-sonnet-5-5", VERIFY_CHAIN: "anthropic:claude-haiku-5-5", VERIFY_FALLBACK: "gemini:g1", EVAL_CANDIDATES: "anthropic:claude-opus-5-5", EVAL_CANDIDATE_ROLE: "verifier" };
  const O = "anthropic:claude-opus-5-5";
  const S = "anthropic:claude-sonnet-5-5";
  const pairsOf = (env) => buildPairs(env, config(env));
  const toOpus = (env) => pairsOf(env).filter((p) => p.id.endsWith(`>${O}`)).map((p) => p.id);
  assert.deepEqual(toOpus(base), [`gemini:g1>${O}`, `anthropic:claude-haiku-5-5>${O}`], "without it every drafter is paired");
  const pinned = pairsOf({ ...base, EVAL_CANDIDATE_DRAFTER: S });
  assert.deepEqual(pinned.filter((p) => p.id.endsWith(`>${O}`)).map((p) => p.id), [`${S}>${O}`], "exactly one Opus pair, Sonnet drafting");
  const one = pinned.find((p) => p.id === `${S}>${O}`);
  assert.ok(one.candidate && one.paid);
  assert.ok(!pinned.some((p) => p.id.startsWith(`${S}>`) && !p.id.endsWith(`>${O}`)), "Sonnet is not added as a drafter for any other verifier");
  assert.equal(pinned.length, pairsOf(base).length - 1, "the other pairs stay, one fewer Opus pair than before");
  // Fails closed: a drafter that is in neither chain leaves Opus with no pair, and spends nothing.
  assert.deepEqual(toOpus({ ...base, EVAL_CANDIDATE_DRAFTER: "gemini:missing" }), []);
  // Also found in DRAFT_CHAIN itself.
  assert.deepEqual(toOpus({ ...base, EVAL_CANDIDATE_DRAFTER: "gemini:g1" }), [`gemini:g1>${O}`]);
  // Not applied for another role.
  assert.equal(pairsOf({ ...base, EVAL_CANDIDATE_ROLE: "drafter", EVAL_CANDIDATE_DRAFTER: S }).length, pairsOf({ ...base, EVAL_CANDIDATE_ROLE: "drafter" }).length);
});

test("planning: one candidate pair a night goes first, finished before the next is started", () => {
  // As live on 7 Dec: many free pairs never run, Sonnet listed last.
  const env = { DRAFT_CHAIN: "gemini:g1,gemini:g2,gemini:g3,gemini:g4", VERIFY_CHAIN: "anthropic:claude-haiku-5-5", VERIFY_FALLBACK: "gemini:g1", EVAL_CANDIDATES: "anthropic:claude-sonnet-5-5", EVAL_CANDIDATE_ROLE: "drafter" };
  const pairs = buildPairs(env, config(env));
  const S = "anthropic:claude-sonnet-5-5>";
  const sonnet = pairs.filter((p) => p.id.startsWith(S));
  assert.ok(sonnet.length >= 2 && sonnet.every((p) => p.candidate));
  assert.ok(pairs.filter((p) => !p.id.startsWith(S)).every((p) => !p.candidate));
  const caseRevs = new Map([["c1", "r1"], ["c2", "r2"], ["c3", "r3"]]);
  const pairsOf = (plan) => [...new Set(plan.map((x) => x.pair))];
  const night1 = planNight({ pairs, caseRevs, cells: new Map(), now: 1, maxPairs: 3, maxCells: 40, includePaid: true });
  const p1 = pairsOf(night1);
  assert.equal(p1[0], `${S}anthropic:claude-haiku-5-5`, "the live verifier's pair first");
  assert.equal(p1.filter((id) => id.startsWith(S)).length, 1, "one candidate pair, so a capped night still runs free pairs");
  assert.equal(p1.length, 3);
  // Night 2: that pair half done; it is finished before another Sonnet pair starts.
  const cells = new Map([[`${S}anthropic:claude-haiku-5-5|c1`, { at: 1, rev: "r1" }]]);
  const night2 = planNight({ pairs, caseRevs, cells, now: 2, maxPairs: 3, maxCells: 40, includePaid: true });
  assert.deepEqual(night2.filter((x) => x.pair.startsWith(S)).map((x) => x.pair + "|" + x.caseId), [`${S}anthropic:claude-haiku-5-5|c2`, `${S}anthropic:claude-haiku-5-5|c3`]);
  // That pair done: the next Sonnet pair.
  const done = new Map(["c1", "c2", "c3"].map((c, i) => [`${S}anthropic:claude-haiku-5-5|${c}`, { at: 1, rev: `r${i + 1}` }]));
  const night3 = planNight({ pairs, caseRevs, cells: done, now: 2, maxPairs: 3, maxCells: 40, includePaid: true });
  assert.ok(night3[0].pair.startsWith(S) && !night3[0].pair.endsWith("claude-haiku-5-5"));
});

test("planning: a pair with every case fresh takes no slot", () => {
  const pairs = [{ id: "cand", paid: true, candidate: true }, { id: "p1", paid: false }, { id: "p2", paid: false }];
  const caseRevs = new Map([["c1", "r1"], ["c2", "r2"]]);
  const now = 10 * 3600_000;
  const cells = new Map([["cand|c1", { at: now - 1000, rev: "r1" }], ["cand|c2", { at: now - 1000, rev: "r2" }], ["p1|c1", { at: now - 1000, rev: "r1" }], ["p1|c2", { at: now - 1000, rev: "r2" }]]);
  const plan = planNight({ pairs, caseRevs, cells, now, maxPairs: 1, maxCells: 40, includePaid: true });
  assert.deepEqual([...new Set(plan.map((x) => x.pair))], ["p2"], "the fresh candidate and the fresh free pair give way");
  // A finished candidate pair, its results gone stale, is not run again in place of the next one.
  const stale = new Map([["cand|c1", { at: now - 30 * 3600_000, rev: "r1" }], ["cand|c2", { at: now - 30 * 3600_000, rev: "r2" }]]); // past the 20h freshness
  const two = [...pairs, { id: "cand2", paid: true, candidate: true }];
  assert.equal(planNight({ pairs: two, caseRevs, cells: stale, now, maxPairs: 1, maxCells: 40, includePaid: true })[0].pair, "cand2");
});

test("planning: an errored cell is not a result, and the lead candidate pair does not repeat last night's cases", () => {
  const pairs = [{ id: "cand", paid: true, candidate: true }, { id: "p1", paid: false }];
  const caseRevs = new Map([["c1", "r1"], ["c2", "r2"], ["c3", "r3"]]);
  const now = 100 * 3600_000;
  const day = 24 * 3600_000;
  // Last night: c1 judged, c2 errored, c3 not reached. Both results are now past the 20h freshness.
  const cells = new Map([["cand|c1", { at: now - day, rev: "r1" }], ["cand|c2", { at: now - day, rev: "r2", error: "the drafter gave no usable answer" }]]);
  const plan = planNight({ pairs, caseRevs, cells, now, maxPairs: 2, maxCells: 40, includePaid: true });
  assert.deepEqual(plan.filter((x) => x.pair === "cand").map((x) => x.caseId).sort(), ["c2", "c3"], "c2 retried, c1 not repeated");
  // Every case errored once: still the lead, not taken for finished.
  const errored = new Map(["c1", "c2", "c3"].map((c, i) => [`cand|${c}`, { at: now - day, rev: `r${i + 1}`, error: "x" }]));
  assert.equal(planNight({ pairs, caseRevs, cells: errored, now, maxPairs: 1, maxCells: 40, includePaid: true })[0].pair, "cand");
});

test("planning: a case that fails every night does not hold the lead from the next candidate pair", () => {
  const pairs = [{ id: "cand", paid: true, candidate: true }, { id: "cand2", paid: true, candidate: true }];
  const caseRevs = new Map([["c1", "r1"], ["c2", "r2"]]);
  const now = 100 * 3600_000;
  const old = now - 24 * 3600_000;
  const cells = new Map([["cand|c1", { at: old, rev: "r1" }], ["cand|c2", { at: old, rev: "r2", error: "the drafter gave no usable answer", kind: "failed" }]]);
  const plan = planNight({ pairs, caseRevs, cells, now, maxPairs: 1, maxCells: 40, includePaid: true });
  assert.equal(plan[0].pair, "cand2", "the next pair starts");
  // Once every candidate pair has only errored cases left, they are retried.
  const both = new Map([...cells, ["cand2|c1", { at: old, rev: "r1" }], ["cand2|c2", { at: old, rev: "r2", error: "x", kind: "failed" }]]);
  assert.deepEqual(planNight({ pairs, caseRevs, cells: both, now, maxPairs: 1, maxCells: 40, includePaid: true }), [{ pair: "cand", caseId: "c2" }]);
});

test("buildPairs: with no role set a candidate is marked in either role; as verifier, only there", () => {
  const base = { DRAFT_CHAIN: "gemini:g1", VERIFY_CHAIN: "anthropic:claude-haiku-5-5", VERIFY_FALLBACK: "gemini:g1", EVAL_CANDIDATES: "anthropic:claude-sonnet-5-5" };
  const marked = (env) => buildPairs(env, config(env)).filter((p) => p.candidate).map((p) => p.id);
  const S = "anthropic:claude-sonnet-5-5";
  assert.ok(marked(base).some((id) => id.startsWith(S)) && marked(base).some((id) => id.endsWith(S)));
  assert.ok(marked({ ...base, EVAL_CANDIDATE_ROLE: "verifier" }).every((id) => id.endsWith(`>${S}`)));
  assert.deepEqual(marked({ ...base, EVAL_CANDIDATES: "" }), []);
});

test("planning: cells with no result, or a revised case, go before cells that are only stale, so a capped night reaches every case", () => {
  const pairs = [{ id: "p1", paid: false }];
  const caseRevs = new Map([["c1", "r1"], ["c2", "r2"], ["c3", "r3"], ["c4", "r4"]]);
  const now = 100 * 3600_000;
  // c1 and c2 are stale (c2 older), c3 was revised, c4 has never run.
  const cells = new Map([["p1|c1", { at: now - 30 * 3600_000, rev: "r1" }], ["p1|c2", { at: now - 40 * 3600_000, rev: "r2" }], ["p1|c3", { at: now - 1000, rev: "old" }]]);
  const plan = (maxCells) => planNight({ pairs, caseRevs, cells, now, maxPairs: 1, maxCells, includePaid: false }).map((x) => x.caseId);
  assert.deepEqual(plan(40), ["c3", "c4", "c2", "c1"]);
  assert.deepEqual(plan(2), ["c3", "c4"]);
});

test("planning: the stalest pairs first, each worked through whole, paid pairs only when asked, fresh cells skipped, capped", () => {
  const pairs = ["p1", "p2", "p3", "p4"].map((id, i) => ({ id, paid: i === 3 }));
  const caseRevs = new Map([["c1", "r1"], ["c2", "r2"], ["c3", "r3"]]);
  const now = 100 * 3600_000;
  const cells = new Map([["p1|c1", { at: now - 1000, rev: "r1" }], ["p1|c2", { at: now - 1000, rev: "r2" }], ["p1|c3", { at: now - 1000, rev: "r3" }], ["p2|c1", { at: now - 30 * 3600_000, rev: "r1" }]]);
  const plan = (over = {}) => planNight({ pairs, caseRevs, cells, now, maxPairs: 2, maxCells: 40, includePaid: false, ...over });
  // p3 has never run (oldest), then p2 (partly done: c1 is stale, so it goes after the cases p2 has no result for); p1 is fresh and p4 is paid.
  assert.deepEqual(plan(), [{ pair: "p3", caseId: "c1" }, { pair: "p3", caseId: "c2" }, { pair: "p3", caseId: "c3" }, { pair: "p2", caseId: "c2" }, { pair: "p2", caseId: "c3" }, { pair: "p2", caseId: "c1" }]);
  assert.deepEqual(plan({ maxCells: 4 }).length, 4);
  assert.ok(plan({ includePaid: true, maxPairs: 1 }).every((x) => x.pair === "p3" || x.pair === "p4"));
  assert.ok(plan({ includePaid: true, maxPairs: 3 }).some((x) => x.pair === "p4"));
  // A cell of an edited case is not fresh.
  const edited = new Map(cells).set("p1|c1", { at: now - 1000, rev: "old" });
  assert.ok(planNight({ pairs: [pairs[0]], caseRevs, cells: edited, now, maxPairs: 1, maxCells: 9, includePaid: false }).some((x) => x.caseId === "c1"));
  assert.deepEqual(planNight({ pairs: [pairs[0]], caseRevs, cells, now, maxPairs: 1, maxCells: 9, includePaid: false }), []);
  assert.deepEqual(planNight({ pairs, caseRevs: new Map(), cells, now, maxPairs: 2, maxCells: 9, includePaid: false }), []);
});

test("Sunday, UTC, is the paid day", () => {
  assert.equal(isPaidDay(Date.UTC(2026, 10, 22, 1)), true);
  assert.equal(isPaidDay(Date.UTC(2026, 10, 23, 1)), false);
  assert.equal(isPaidDay(Date.UTC(2026, 10, 28, 23, 59)), false);
});

test("falseFindings: the findings scored as false are kept by place and title, so a failed gate can be read", async () => {
  const { falseFindings } = await import("../src/eval-core.js");
  const c = { id: "k", exhaustive: true, expect: [{ path: "a.js", line: 2 }], reject: [{ path: "a.js", line: 30 }] };
  const f = (path, line, title) => ({ path, line, title, body: "long body not kept", suggestion: { code: "x" } });
  const out = falseFindings([f("a.js", 2, "real"), f("a.js", 30, "the trap"), f("b.js", 7, "extra in an exhaustive case")], c);
  assert.deepEqual(out, [{ path: "a.js", line: 30, title: "the trap", why: "reject" }, { path: "b.js", line: 7, title: "extra in an exhaustive case", why: "exhaustive" }]);
  // Counted exactly as scoreCell counts fp.
  assert.equal(out.length, scoreCell([f("a.js", 2, "real"), f("a.js", 30, "t"), f("b.js", 7, "e")], c).fp);
  // Not exhaustive: an extra finding is unjudged, not false.
  assert.deepEqual(falseFindings([f("b.js", 7, "x")], { ...c, exhaustive: false }), []);
  // Titles are cut, and at most five are kept.
  assert.equal(falseFindings([f("b.js", 7, "t".repeat(500))], c)[0].title.length, 120);
  assert.equal(falseFindings(Array.from({ length: 9 }, (_, i) => f("b.js", 50 + 10 * i, "x")), c).length, 5);
});

test("standing gathers each pair's false findings with their case; /healthz never shows them", async () => {
  const cells = [
    { caseId: "k1", tp: 3, fp: 1, expected: 3, falseAt: [{ path: "a.js", line: 4, title: "t", why: "exhaustive" }] },
    { caseId: "k2", tp: 2, fp: 0, expected: 2 },
    { caseId: "k3", error: "busy", falseAt: [{ path: "z.js", line: 1, title: "stale", why: "reject" }] },
  ];
  const s = standing(cells);
  assert.deepEqual(s.falseAt, [{ case: "k1", path: "a.js", line: 4, title: "t", why: "exhaustive" }]);
  const { evalHealth } = await import("../src/eval-run.js");
  const kv = { async get() { return JSON.stringify({ at: 1, gate: 0.95, minJudged: 20, cases: 2, pairs: [{ pair: "a>b", status: "fail", precision: 0.9, recall: 1, judged: 23, falseAt: s.falseAt }] }); } };
  const h = await evalHealth(kv);
  assert.ok(!JSON.stringify(h).includes("a.js") && !JSON.stringify(h).includes("falseAt"));
});

test("planning: a candidate's case scored false with no record of what was false runs once more, and only that case", () => {
  const pairs = [{ id: "cand", paid: true, candidate: true }, { id: "p1", paid: false }];
  const caseRevs = new Map([["c1", "r1"], ["c2", "r2"], ["c3", "r3"]]);
  const now = 100 * 3600_000;
  const day = 24 * 3600_000;
  // Finished, stale: c2 had a false finding before falseAt was recorded.
  const cells = new Map([["cand|c1", { at: now - day, rev: "r1", fp: 0 }], ["cand|c2", { at: now - day, rev: "r2", fp: 1 }], ["cand|c3", { at: now - day, rev: "r3", fp: 0 }]]);
  const plan = planNight({ pairs, caseRevs, cells, now, maxPairs: 2, maxCells: 40, includePaid: true });
  assert.deepEqual(plan.filter((x) => x.pair === "cand").map((x) => x.caseId), ["c2"]);
  assert.equal(plan[0].pair, "cand", "it leads, as the candidate does");
  // Once its false findings are recorded, the finished candidate takes no slot.
  const read = new Map([...cells, ["cand|c2", { at: now - day, rev: "r2", fp: 1, falseAt: [{ path: "a.js", line: 1, title: "t", why: "exhaustive" }] }]]);
  assert.deepEqual(planNight({ pairs, caseRevs, cells: read, now, maxPairs: 2, maxCells: 40, includePaid: true }).filter((x) => x.pair === "cand"), []);
  // A fresh result is not run again the same night, readable or not.
  const fresh = new Map([...cells, ["cand|c2", { at: now - 1000, rev: "r2", fp: 1 }]]);
  assert.deepEqual(planNight({ pairs, caseRevs, cells: fresh, now, maxPairs: 2, maxCells: 40, includePaid: true }).filter((x) => x.pair === "cand"), []);
});

test("planning: an unread candidate case runs even when another candidate pair, never run, takes the lead", () => {
  const pairs = [{ id: "cand", paid: true, candidate: true }, { id: "cand2", paid: true, candidate: true }, { id: "p1", paid: false }];
  const caseRevs = new Map([["c1", "r1"], ["c2", "r2"]]);
  const now = 100 * 3600_000;
  const day = 24 * 3600_000;
  const cells = new Map([["cand|c1", { at: now - day, rev: "r1", fp: 0 }], ["cand|c2", { at: now - day, rev: "r2", fp: 2 }]]);
  const plan = planNight({ pairs, caseRevs, cells, now, maxPairs: 2, maxCells: 40, includePaid: true });
  assert.deepEqual(plan[0], { pair: "cand", caseId: "c2" }, "the unread case first");
  assert.ok(plan.some((x) => x.pair === "cand2"), "the never-run candidate still leads the night");
  assert.equal(plan.filter((x) => x.pair === "cand").length, 1);
  // maxCells still bounds it, and an unpaid night runs no paid candidate.
  assert.equal(planNight({ pairs, caseRevs, cells, now, maxPairs: 2, maxCells: 1, includePaid: true }).length, 1);
  assert.deepEqual(planNight({ pairs, caseRevs, cells, now, maxPairs: 2, maxCells: 40, includePaid: false }).filter((x) => x.pair.startsWith("cand")), []);
});
