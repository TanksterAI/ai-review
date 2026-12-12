import { test } from "node:test";
import assert from "node:assert/strict";
import { CAUSES } from "../src/verify.js";
import { benchTick, lastBench, parseRequest, parseSuite, scoreCase, totals, splitOf, summarise, CASES_PER_TICK, MAX_REPEATS } from "../src/bench-suite.js";
import worker from "../src/index.js";
import { memoryKv, responsesResult, GROUNDED_PATCH, OWNER_ID } from "./helpers.js";

const NOW = 1_794_500_000_000;
const finding = (line) => ({ path: "src/a.js", line, severity: "major", category: "bug", title: "Division by zero", evidence: "const ratio = total / 0;", body: "Guard it." });
const aiWith = (findings) => ({ calls: 0, async run() { this.calls += 1; return responsesResult(JSON.stringify({ summary: "s", findings })); } });
const env = (ai, over = {}) => ({ OWNER_ID, DAILY_NEURON_CAP: "60000", VERIFY: "off", LEDGER: memoryKv(), AI: ai, DRAFT_CHAIN: "workers-ai:@cf/openai/gpt-oss-120b", ...over });
const files = [{ filename: "src/a.js", status: "modified", patch: GROUNDED_PATCH }];
const suite = (n = 2, defects = [{ path: "src/a.js", from: 3, to: 3 }]) => JSON.stringify({ cases: Array.from({ length: n }, (_, i) => ({ id: `c${i}`, files, defects })) });
const repoFiles = (request, suiteText) => ({ file: async (_r, path) => (path === "bench/request.json" ? request : path === "bench/suite.json" ? suiteText : null) });
const run = (e, request, suiteText) => benchTick(e, { effects: repoFiles(request, suiteText), now: () => NOW, sleep: (ms) => (ms >= 60_000 ? new Promise(() => {}) : Promise.resolve()), fetch: async () => new Response("{}", { status: 404 }) });

test("through benchTick: a request with refute puts the refutation pass in the drafter's prompt, and its result says so; without it, neither", async () => {
  const recording = () => {
    const ai = aiWith([finding(3)]);
    const seen = [];
    const run0 = ai.run.bind(ai);
    ai.run = async (model, input) => { seen.push(JSON.stringify(input)); return run0(model, input); };
    return { ai, seen };
  };
  const on = recording();
  const eOn = env(on.ai);
  const outOn = await run(eOn, '{"id":"r8","verify":false,"refute":true}', suite(1));
  assert.ok(on.seen.length > 0, "the drafter was called");
  assert.ok(on.seen.every((p) => p.includes("try to defeat it")), "every draft prompt has the refutation pass");
  assert.equal(outOn.summary.refute, true);
  assert.equal((await lastBench(eOn)).refute, true, "and on /healthz");
  const off = recording();
  const eOff = env(off.ai);
  const outOff = await run(eOff, '{"id":"r9","verify":false}', suite(1));
  assert.ok(off.seen.length > 0);
  assert.ok(off.seen.every((p) => !p.includes("try to defeat it")));
  assert.equal(outOff.summary.refute, undefined);
  assert.equal((await lastBench(eOff)).refute, undefined);
});

test("parseRequest: refute is a boolean, kept only when true; anything else refuses the request", () => {
  assert.equal(parseRequest(JSON.stringify({ id: "r8", refute: true })).refute, true);
  assert.equal(parseRequest(JSON.stringify({ id: "r8", refute: false })).refute, undefined);
  assert.equal(parseRequest(JSON.stringify({ id: "r8" })).refute, undefined);
  assert.equal(parseRequest(JSON.stringify({ id: "r8", refute: "yes" })), null);
});

test("lastBench: /healthz shows how many findings were shown unverified, and how many of those were real", async () => {
  const kv = memoryKv();
  await kv.put("bench:last", JSON.stringify({ id: "r8", unsure: "show", tp: 3, shown: 5, unverifiedShown: 2, unverifiedTp: 1, refusedReal: [{ reason: "private" }] }));
  const b = await lastBench({ LEDGER: kv });
  assert.deepEqual([b.unverifiedShown, b.unverifiedTp, b.unsure], [2, 1, "show"]);
  assert.equal(b.refusedReal, undefined);
});

test("parseRequest: unsure is \"show\" or absent; anything else refuses the request", () => {
  assert.equal(parseRequest(JSON.stringify({ id: "r8", unsure: "show" })).unsure, "show");
  assert.equal(parseRequest(JSON.stringify({ id: "r8" })).unsure, undefined);
  assert.equal(parseRequest(JSON.stringify({ id: "r8", unsure: "hide" })), null);
  assert.equal(parseRequest(JSON.stringify({ id: "r8", unsure: true })), null);
});

test("parseRequest and parseSuite refuse anything unusable", () => {
  assert.equal(parseRequest("nope"), null);
  assert.equal(parseRequest('{"id":"a b"}'), null);
  assert.equal(parseRequest('{"id":"r1","chain":"openai:gpt"}'), null);
  assert.equal(parseRequest('{"id":"r1","max_usd":50}').maxUsd, 2.6); // never above the ceiling
  assert.equal(parseRequest('{"id":"r1","max_usd":-1}').maxUsd, 1);
  assert.equal(parseSuite("{}"), null);
  assert.equal(parseSuite(JSON.stringify({ cases: [{ id: "a", files, defects: [{ path: "x", from: 5, to: 2 }] }] })), null);
  assert.equal(parseSuite(JSON.stringify({ cases: [{ id: "a", files }, { id: "a", files }] })), null); // duplicate id
  assert.equal(parseSuite(suite(2)).length, 2);
});

test("scoreCase counts a finding within two lines of a defect as a hit and the rest as false positives", () => {
  const defects = [{ path: "src/a.js", from: 10, to: 12 }, { path: "src/b.js", from: 1, to: 1 }];
  const s = scoreCase(defects, [{ path: "src/a.js", line: 14 }, { path: "src/a.js", line: 15 }, { path: "src/a.js", line: null }]);
  assert.deepEqual(s, { defects: 2, found: 1, shown: 3, tp: 1, fp: 2 });
  assert.deepEqual(scoreCase([], [{ path: "x", line: 1 }]), { defects: 0, found: 0, shown: 1, tp: 0, fp: 1 }); // a clean case expects nothing
  // Shown unverified: counted apart, so precision can be split (and summed by totals).
  const u = scoreCase(defects, [{ path: "src/a.js", line: 14, unverified: true }, { path: "src/a.js", line: 90, unverified: true }, { path: "src/a.js", line: 15 }]);
  assert.deepEqual([u.unverifiedShown, u.unverifiedTp], [2, 1]);
  const t = totals([{ ok: true, ...u }, { ok: true, ...u }, { ok: true, ...scoreCase(defects, [{ path: "src/a.js", line: 15 }]) }]);
  assert.deepEqual([t.unverifiedShown, t.unverifiedTp], [4, 2]);
  assert.equal(totals([{ ok: true, ...scoreCase(defects, []) }]).unverifiedShown, undefined);
  // The splits and /healthz carry them too.
  const sum = summarise([{ ok: true, rep: 0, split: "tune", id: "a", ...u }, { ok: true, rep: 0, split: "holdout", id: "b", ...scoreCase(defects, []) }], 2, 1);
  assert.deepEqual([sum.splits.tune.unverifiedShown, sum.splits.tune.unverifiedTp], [2, 1]);
  assert.equal(sum.splits.holdout.unverifiedShown, undefined);
});

test("no request file, an old id or a bad suite spend nothing", async () => {
  const ai = aiWith([finding(3)]);
  const e = env(ai);
  assert.equal((await run(e, null, suite())).status, "idle");
  await e.LEDGER.put("bench:done", "r1");
  assert.equal((await run(e, '{"id":"r1"}', suite())).status, "idle");
  assert.equal((await run(e, '{"id":"r2"}', "{}")).status, "invalid");
  assert.equal(ai.calls, 0);
});

test("a run takes a few cases a tick, scores them and finishes with totals only on healthz", async () => {
  const ai = aiWith([finding(3)]);
  const e = env(ai);
  const n = CASES_PER_TICK + 1;
  const first = await run(e, '{"id":"r1","verify":false}', suite(n));
  assert.equal(first.status, "running");
  assert.equal(first.done, CASES_PER_TICK);
  assert.deepEqual((await lastBench(e)).running, { id: "r1", done: CASES_PER_TICK, of: n });
  const second = await run(e, '{"id":"r1","verify":false}', suite(n));
  assert.equal(second.status, "finished");
  assert.equal(second.summary.cases, n);
  assert.equal(second.summary.recall, 1);
  assert.equal(second.summary.precision, 1);
  assert.equal(ai.calls, n);
  const h = await lastBench(e);
  assert.equal(h.id, "r1");
  assert.equal(h.running, undefined);
  assert.ok(!JSON.stringify(h).includes("src/a.js"), "no path on /healthz");
  assert.equal((await run(e, '{"id":"r1","verify":false}', suite(n))).status, "idle"); // done is done
});

test("a model that finds nothing scores recall 0, and a failed case is not scored as a miss", async () => {
  const e = env(aiWith([]));
  const out = await run(e, '{"id":"r1","verify":false}', suite(2));
  assert.equal(out.summary.recall, 0);
  assert.equal(out.summary.precision, null);
  const broken = { async run() { throw new Error("down"); } };
  const f = await run(env(broken), '{"id":"r2","verify":false}', suite(3));
  assert.equal(f.status, "running"); // providers unavailable: carry on at the next tick
  assert.equal(f.paused, "providers unavailable");
  assert.equal(totals([{ ok: false }, { ok: true, defects: 1, found: 1, shown: 1, tp: 1, fp: 0 }]).recall, 1);
});

test("the run stops at its own spend cap", async () => {
  const e = env(aiWith([finding(3)]));
  const req = '{"id":"r1","verify":false,"max_usd":1}';
  const bytes = new TextEncoder().encode([req, suite(6)].join("\u0000"));
  const fp = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
  await e.LEDGER.put("bench:run", JSON.stringify({ id: "r1", fp, attempts: 0, of: 6, next: 2, startedAt: NOW, results: [{ id: "c0", ok: true, defects: 1, found: 1, shown: 1, tp: 1, fp: 0, usd: 0.6, neurons: 0 }, { id: "c1", ok: true, defects: 1, found: 1, shown: 1, tp: 1, fp: 0, usd: 0.6, neurons: 0 }] }));
  const out = await run(e, req, suite(6));
  assert.equal(out.status, "stopped");
  assert.equal(out.summary.stopped, "spend cap");
  assert.equal(out.summary.cases, 2);
});

test("the cron strings in the code, wrangler.jsonc and the README agree", async () => {
  const { readFileSync } = await import("node:fs");
  const { BENCH_CRON } = await import("../src/bench-suite.js");
  const wrangler = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  assert.ok(wrangler.includes(`"${BENCH_CRON}"`) && wrangler.includes('"23 * * * *"'));
  assert.ok(readFileSync(new URL("../../README.md", import.meta.url), "utf8").includes(BENCH_CRON));
});

test("a case that hit an outage is tried again, and only counted failed after three attempts", async () => {
  const down = { async run() { throw new Error("down"); } };
  const e = env(down);
  const req = '{"id":"r1","verify":false}';
  const a = await run(e, req, suite(1));
  assert.equal(a.status, "running");
  assert.equal(a.done, 0); // not advanced
  assert.equal((await run(e, req, suite(1))).done, 0);
  const last = await run(e, req, suite(1));
  assert.equal(last.status, "finished");
  assert.equal(last.summary.failed, 1);
  assert.equal(last.summary.incomplete, true);
});

test("a verifier that stopped is retried, not scored as a miss", async () => {
  const e = env(aiWith([finding(3)]), { VERIFY: "on", VERIFY_CHAIN: "workers-ai:@cf/openai/gpt-oss-120b" });
  e.AI = { n: 0, async run() { this.n += 1; if (this.n === 1) return responsesResult(JSON.stringify({ summary: "s", findings: [finding(3)] })); throw new Error("quota"); } };
  const out = await run(e, '{"id":"r1"}', suite(1));
  assert.equal(out.status, "running");
  assert.equal(out.done, 0);
});

test("a changed suite under the same id starts the run again", async () => {
  const e = env(aiWith([finding(3)]));
  const req = '{"id":"r1","verify":false}';
  assert.equal((await run(e, req, suite(CASES_PER_TICK + 2))).done, CASES_PER_TICK);
  const again = await run(e, req, suite(CASES_PER_TICK + 2, [{ path: "src/a.js", from: 4, to: 4 }]));
  assert.equal(again.done, CASES_PER_TICK); // from the start, not 2 more
  assert.equal(JSON.parse(await e.LEDGER.get("bench:run")).results.length, CASES_PER_TICK);
});

test("scoreCase lets one finding answer only one defect", () => {
  const defects = [{ path: "a.js", from: 91, to: 91 }, { path: "a.js", from: 93, to: 93 }];
  assert.equal(scoreCase(defects, [{ path: "a.js", line: 92 }]).found, 1);
  assert.equal(scoreCase(defects, [{ path: "a.js", line: 91 }, { path: "a.js", line: 93 }]).found, 2);
});

test("a request may name its own escalation chain (bench only); a bad one is not usable", () => {
  const ok = parseRequest(JSON.stringify({ id: "r7", escalate_chain: "anthropic:claude-opus-5-5" }));
  assert.equal(ok.escalateChain, "anthropic:claude-opus-5-5");
  assert.equal(parseRequest(JSON.stringify({ id: "r7" })).escalateChain, undefined);
  assert.equal(parseRequest(JSON.stringify({ id: "r7", escalate_chain: "openai:gpt" })), null);
});

test("repeats: the whole suite runs that many times, and the summary gives the mean and the range", async () => {
  assert.equal(parseRequest('{"id":"r1"}').repeats, 1);
  assert.equal(parseRequest('{"id":"r1","repeats":3}').repeats, 3);
  for (const bad of [0, -1, 1.5, "3", MAX_REPEATS + 1]) assert.equal(parseRequest(JSON.stringify({ id: "r1", repeats: bad })), null, String(bad));
  const e = env(aiWith([finding(3)]));
  const out = await run(e, '{"id":"r1","verify":false,"repeats":2}', suite(2));
  assert.equal(out.status, "finished");
  const s = out.summary;
  assert.equal(s.of, 4);
  assert.equal(s.cases, 4); // scored units, pooled
  assert.equal(s.repeats, 2);
  assert.equal(s.completeRepeats, 2);
  assert.deepEqual(s.spread.recall, { mean: 1, min: 1, max: 1, n: 2 });
  assert.equal(s.splits.tune.defects + s.splits.holdout.defects, 4);
  const results = JSON.parse(JSON.stringify(out.summary));
  assert.ok(results.splits);
});

test("repeats go whole suite by whole suite, so a pause leaves complete repeats first", async () => {
  const e = env(aiWith([finding(3)]));
  const req = '{"id":"r1","verify":false,"repeats":3}';
  const first = await run(e, req, suite(CASES_PER_TICK));
  assert.equal(first.status, "running");
  assert.equal(first.done, CASES_PER_TICK); // exactly repeat 0
  const state = JSON.parse(await e.LEDGER.get("bench:run"));
  assert.deepEqual([...new Set(state.results.map((r) => r.rep))], [0]);
  assert.equal(state.of, CASES_PER_TICK * 3);
});

test("the largest allowed suite times repeats (200 units) is accepted", async () => {
  const e = env(aiWith([finding(3)]));
  const big = JSON.stringify({ cases: Array.from({ length: 40 }, (_, i) => ({ id: `c${i}`, files, defects: [] })) });
  const out = await run(e, '{"id":"r1","verify":false,"repeats":5}', big); // 200 is the limit: allowed
  assert.notEqual(out.status, "invalid");
});

test("splitOf is stable, not chosen by results, and holds out about a third", () => {
  assert.equal(splitOf("abc"), splitOf("abc"));
  const ids = Array.from({ length: 300 }, (_, i) => `case-${i}`);
  const held = ids.filter((id) => splitOf(id) === "holdout").length;
  assert.ok(held > 70 && held < 130, `held out ${held} of 300`);
});

test("summarise counts only complete repeats for the spread, and reports both splits", () => {
  const ok = (id, rep, found) => ({ id, rep, split: splitOf(id), ok: true, defects: 2, found, shown: 2, tp: found, fp: 2 - found });
  const results = [ok("a", 0, 2), ok("b", 0, 0), ok("a", 1, 1), { id: "b", rep: 1, split: splitOf("b"), ok: false }];
  const s = summarise(results, 2, 2);
  assert.equal(s.completeRepeats, 1); // repeat 1 had a failed case
  assert.deepEqual(s.spread.recall, { mean: 0.5, min: 0.5, max: 0.5, n: 1 });
  assert.ok(s.splits.tune && s.splits.holdout);
});

test("changing repeats under the same id starts the run again", async () => {
  const e = env(aiWith([finding(3)]));
  const first = await run(e, '{"id":"r1","verify":false,"repeats":2}', suite(CASES_PER_TICK + 1));
  assert.equal(first.done, CASES_PER_TICK);
  const again = await run(e, '{"id":"r1","verify":false,"repeats":3}', suite(CASES_PER_TICK + 1));
  assert.equal(again.of, (CASES_PER_TICK + 1) * 3);
  assert.equal(again.done, CASES_PER_TICK); // from the start, not 2 ticks in
});

test("every labelled defect in bench/suite.json lands on a line the bench shows the model", async () => {
  const { readFile } = await import("node:fs/promises");
  const { benchPrepare } = await import("../src/bench.js");
  const { config } = await import("../src/config.js");
  const cfg = config({});
  const suite = JSON.parse(await readFile(new URL("../../bench/suite.json", import.meta.url), "utf8"));
  const unseen = [];
  for (const c of suite.cases) {
    const p = benchPrepare(c.files, cfg);
    for (const d of c.defects ?? []) {
      const lines = p.commentable.get(d.path);
      let seen = false;
      for (let l = d.from; l <= d.to; l++) if (lines?.has(l)) seen = true;
      if (!seen) unseen.push(`${c.id} ${d.path}:${d.from}-${d.to}`);
    }
  }
  assert.deepEqual(unseen, [], "a defect the model can never see caps recall for reasons that are not the model's");
});

test("runBench prepares files through benchPrepare, so the visibility test covers what the bench sends", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../src/bench.js", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("export async function runBench"));
  assert.match(body, /const prepared = benchPrepare\(input\.files, cfg\);/);
  assert.doesNotMatch(body, /prepareFiles\(/, "no second way of preparing files inside runBench");
});

test("stageLosses: a real bug the drafter found is counted where it was lost, with the checker's reason", async () => {
  const { stageLosses, totals, summarise } = await import("../src/bench-suite.js");
  const defects = [{ path: "a.js", from: 10, to: 10 }, { path: "a.js", from: 40, to: 40 }, { path: "b.js", from: 5, to: 5 }, { path: "c.js", from: 1, to: 1 }];
  const body = {
    shown: [{ path: "a.js", line: 10 }],
    hidden: [{ path: "a.js", line: 40, status: "refuted", reason: "the null check upstream covers it" }],
    dropped: [{ path: "b.js", line: 5 }],
  };
  const l = stageLosses(defects, body);
  assert.deepEqual({ d: l.draftedFound, g: l.lostGrounding, c: l.lostChecker }, { d: 3, g: 1, c: 1 });
  assert.equal(l.refusedReal.length, 1);
  assert.match(l.refusedReal[0].reason, /null check/);
  // A refusal of a bug another shown finding already caught is not a loss.
  assert.equal(stageLosses(defects, { shown: [{ path: "a.js", line: 10 }], hidden: [{ path: "a.js", line: 11, reason: "x" }] }).refusedReal, undefined);
  const r = { id: "k1", rep: 0, split: "tune", ok: true, defects: 4, found: 1, shown: 1, tp: 1, fp: 0, ...l };
  const t = totals([r]);
  assert.deepEqual([t.draftedFound, t.lostGrounding, t.lostChecker], [3, 1, 1]);
  const s = summarise([r], 1, 1);
  assert.equal(s.splits.tune.lostChecker, 1);
  assert.equal(s.refusedReal[0].case, "k1");
});

test("the checker's refusals stay out of the public /healthz", async () => {
  const store = new Map();
  const e = { LEDGER: { async get(k) { return store.get(k) ?? null; }, async put(k, v) { store.set(k, v); }, async delete(k) { store.delete(k); } } };
  await e.LEDGER.put("bench:last", JSON.stringify({ id: "r9", at: "x", recall: 0.5, lostChecker: 2, refusedReal: [{ case: "k1", path: "src/secret.js", line: 3, reason: "the checker said so" }], splits: { tune: { lostChecker: 2 } } }));
  const h = await lastBench(e);
  assert.ok(h, "the summary is read");
  assert.equal(h.lostChecker, 2, "counts are shown");
  assert.ok(!JSON.stringify(h).includes("secret.js") && !JSON.stringify(h).includes("checker said"), "paths and reasons are not");
});

test("through benchTick: a real bug the evidence check drops is counted as lost there", async () => {
  // The drafter points at the defect's line, but quotes code that is not in the change.
  const bad = { ...finding(3), evidence: "this text appears nowhere in the patch" };
  const out = await run(env(aiWith([bad])), '{"id":"r1","verify":false}', suite(1));
  assert.equal(out.summary.found, 0);
  assert.equal(out.summary.draftedFound, 1, "the drafter did find it");
  assert.equal(out.summary.lostGrounding, 1, "the evidence check dropped it");
  assert.equal(out.summary.lostChecker, 0, "the checker was off");
  const kept = await run(env(aiWith([finding(3)])), '{"id":"r1","verify":false}', suite(1));
  assert.deepEqual([kept.summary.found, kept.summary.draftedFound, kept.summary.lostGrounding], [1, 1, 0]);
});

test("through benchTick with the checker on: a real bug it refutes is counted as lost to the checker, with its reason", async () => {
  const refute = async (url, init) => {
    const text = JSON.parse(init.body).messages[0].content;
    const ids = [...text.matchAll(/"id":\s*"([^"]+)"/g)].map((m) => m[1]);
    const verdicts = ids.map((id) => ({ id, verdict: "refuted", severity: "major", suggestion_ok: true, prompt_ok: true, reason: "the caller already guards the divisor" }));
    return { ok: true, status: 200, headers: { get: () => null }, async json() { return { content: [{ type: "text", text: JSON.stringify({ verdicts }) }], stop_reason: "end_turn", usage: { input_tokens: 4000, output_tokens: 100 } }; } };
  };
  const e = env(aiWith([finding(3)]), { VERIFY: undefined, ANTHROPIC_API_KEY: "sk", VERIFY_CHAIN: "anthropic:claude-haiku-5-5" });
  const out = await benchTick(e, { effects: repoFiles('{"id":"r1"}', suite(1)), now: () => NOW, sleep: (ms) => (ms >= 60_000 ? new Promise(() => {}) : Promise.resolve()), fetch: refute });
  assert.ok(out.summary, JSON.stringify(out));
  assert.equal(out.summary.found, 0);
  assert.deepEqual([out.summary.draftedFound, out.summary.lostGrounding, out.summary.lostChecker], [1, 0, 1]);
  assert.deepEqual(out.summary.lostWhy, { refuted: 1 }, "the cause travels from the checker through the bench response");
  assert.match(out.summary.refusedReal[0].reason, /guards the divisor/);
  assert.equal(out.summary.refusedReal[0].case, "c0");
});

test("through benchTick: unsure \"show\" counts a real bug the checker could not decide as found; without it, it is lost as unsure", async () => {
  const uncertain = async (url, init) => {
    const text = JSON.parse(init.body).messages[0].content;
    const ids = [...text.matchAll(/"id":\s*"([^"]+)"/g)].map((m) => m[1]);
    const verdicts = ids.map((id) => ({ id, verdict: "uncertain", severity: "major", suggestion_ok: true, prompt_ok: true, reason: "the caller is not shown" }));
    return { ok: true, status: 200, headers: { get: () => null }, async json() { return { content: [{ type: "text", text: JSON.stringify({ verdicts }) }], stop_reason: "end_turn", usage: { input_tokens: 4000, output_tokens: 100 } }; } };
  };
  const go = (request) => benchTick(env(aiWith([finding(3)]), { VERIFY: undefined, ANTHROPIC_API_KEY: "sk", VERIFY_CHAIN: "anthropic:claude-haiku-5-5" }), { effects: repoFiles(request, suite(1)), now: () => NOW, sleep: (ms) => (ms >= 60_000 ? new Promise(() => {}) : Promise.resolve()), fetch: uncertain });
  const shown = await go('{"id":"r1","unsure":"show"}');
  assert.equal(shown.summary.found, 1, JSON.stringify(shown.summary));
  assert.equal(shown.summary.unsure, "show");
  const hidden = await go('{"id":"r2"}');
  assert.equal(hidden.summary.found, 0);
  assert.deepEqual(hidden.summary.lostWhy, { unsure: 1 });
  assert.equal(hidden.summary.unsure, undefined);
});

test("through benchTick: a major real bug the first checker confirms and the second refutes keeps the second checker's reason", async () => {
  const split = async (url, init) => {
    const req = JSON.parse(init.body);
    const text = req.messages[0].content;
    const ids = [...text.matchAll(/"id":\s*"([^"]+)"/g)].map((m) => m[1]);
    const second = String(req.model).includes("opus");
    const verdicts = ids.map((id) => ({ id, verdict: second ? "refuted" : "confirmed", severity: "major", suggestion_ok: true, prompt_ok: true, reason: second ? "the loop never reaches zero" : "real" }));
    return { ok: true, status: 200, headers: { get: () => null }, async json() { return { content: [{ type: "text", text: JSON.stringify({ verdicts }) }], stop_reason: "end_turn", usage: { input_tokens: 4000, output_tokens: 100 } }; } };
  };
  const e = env(aiWith([finding(3)]), { VERIFY: undefined, ANTHROPIC_API_KEY: "sk", VERIFY_CHAIN: "anthropic:claude-haiku-5-5", ESCALATE_CHAIN: "anthropic:claude-opus-5-5" });
  const out = await benchTick(e, { effects: repoFiles('{"id":"r1"}', suite(1)), now: () => NOW, sleep: (ms) => (ms >= 60_000 ? new Promise(() => {}) : Promise.resolve()), fetch: split });
  assert.ok(out.summary, JSON.stringify(out));
  assert.equal(out.summary.lostChecker, 1);
  assert.deepEqual(out.summary.lostWhy, { "second-refuted": 1 });
  assert.match(out.summary.refusedReal[0].reason, /refuted it: the loop never reaches zero/);
});

test("labels in bench/suite.json are narrow, so a nearby finding cannot stand in for a defect", async () => {
  const { readFile } = await import("node:fs/promises");
  const suite = JSON.parse(await readFile(new URL("../../bench/suite.json", import.meta.url), "utf8"));
  const MAX_WIDTH = 15;
  const wide = [];
  for (const c of suite.cases) for (const d of c.defects ?? []) if (d.to - d.from + 1 > MAX_WIDTH) wide.push(`${c.id} ${d.path}:${d.from}-${d.to}`);
  assert.deepEqual(wide, [], `a label over ${MAX_WIDTH} lines lets any finding near it count as finding the defect`);
});

test("stageLosses: each real bug the checker refused is counted by its cause", async () => {
  const { stageLosses, totals, summarise } = await import("../src/bench-suite.js");
  const defects = [{ path: "a.js", from: 10, to: 10 }, { path: "a.js", from: 40, to: 40 }, { path: "b.js", from: 5, to: 5 }, { path: "c.js", from: 9, to: 9 }];
  const body = {
    shown: [{ path: "a.js", line: 10 }],
    hidden: [
      { path: "a.js", line: 40, status: "unconfirmed", cause: "unsure", reason: "x" },
      { path: "a.js", line: 41, status: "refuted", cause: "refuted", reason: "x" },
      { path: "b.js", line: 5, status: "unconfirmed", cause: "second-refuted", reason: "x" },
      { path: "c.js", line: 9, status: "unconfirmed", reason: "x" },
      // A refusal of a bug that was also shown is no loss.
      { path: "a.js", line: 10, status: "refuted", cause: "refuted", reason: "x" },
    ],
  };
  const l = stageLosses(defects, body);
  assert.equal(l.lostChecker, 3);
  // One cause per lost bug: the first hidden finding on it; none given is "other".
  assert.deepEqual(l.lostWhy, { unsure: 1, "second-refuted": 1, other: 1 });
  const r1 = { id: "k1", rep: 0, split: "tune", ok: true, defects: 4, found: 1, shown: 1, tp: 1, fp: 0, ...l };
  const r2 = { ...r1, id: "k2", split: "holdout", lostWhy: { unsure: 2 } };
  assert.deepEqual(totals([r1, r2]).lostWhy, { unsure: 3, "second-refuted": 1, other: 1 });
  const s = summarise([r1, r2], 2, 1);
  assert.deepEqual(s.splits.holdout.lostWhy, { unsure: 2 });
  // A cause that is not one of the fixed words (model text, say) is "other", never kept.
  assert.deepEqual(stageLosses([{ path: "a.js", from: 3, to: 3 }], { shown: [], hidden: [{ path: "a.js", line: 3, cause: "the model says so" }] }).lostWhy, { other: 1 });
  assert.deepEqual(totals([{ ...r1, lostWhy: { "free text": 4, unsure: 1 } }]).lostWhy, { unsure: 1 });
  assert.deepEqual(totals([{ ...r1, lostWhy: { unsure: "3", refuted: 1 } }]).lostWhy, { refuted: 1 }, "a count that is not a number is dropped");
  // Nothing lost: no lostWhy.
  assert.equal(stageLosses(defects, { shown: [], hidden: [] }).lostWhy, undefined);
});

test("the checker's loss causes are counts only, and reach /healthz", async () => {
  const store = new Map();
  const e = { LEDGER: { async get(k) { return store.get(k) ?? null; }, async put(k, v) { store.set(k, v); }, async delete(k) { store.delete(k); } } };
  await e.LEDGER.put("bench:last", JSON.stringify({ id: "r9", at: "x", recall: 0.5, lostChecker: 2, lostWhy: { unsure: 2 }, splits: { tune: { lostChecker: 2, lostWhy: { unsure: 2 } } } }));
  const h = await lastBench(e);
  assert.deepEqual(h.lostWhy, { unsure: 2 });
});

test("lostWhy always adds up to lostChecker: causes come from the same one-finding-per-defect matching", async () => {
  const { stageLosses } = await import("../src/bench-suite.js");
  const sum = (o) => Object.values(o ?? {}).reduce((a, b) => a + b, 0);
  const two = [{ path: "a.js", from: 10, to: 10 }, { path: "a.js", from: 12, to: 12 }];
  // One shown and one hidden finding between two defects: one bug lost, to the hidden one's cause.
  const a = stageLosses(two, { shown: [{ path: "a.js", line: 11 }], hidden: [{ path: "a.js", line: 11, cause: "unsure" }] });
  assert.equal(a.lostChecker, 1);
  assert.deepEqual(a.lostWhy, { unsure: 1 });
  // One hidden finding near two defects answers only one of them.
  const b = stageLosses(two, { shown: [], hidden: [{ path: "a.js", line: 11, cause: "unsure" }] });
  assert.equal(b.lostChecker, 1);
  assert.deepEqual(b.lostWhy, { unsure: 1 });
  // Random cases: the two counts never differ.
  let seed = 7;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const causes = ["refuted", "unsure", "no-answer", "second-refuted", "second-unsure", "second-no-answer", "second-missing", "no-verdict"];
  // Every cause the checker can give is one the bench counts by name.
  assert.deepEqual([...CAUSES].sort(), [...causes].sort());
  for (let i = 0; i < 3000; i++) {
    const defects = Array.from({ length: 1 + rand(4) }, () => { const f = rand(30); return { path: "a.js", from: f, to: f + rand(3) }; });
    const at = () => ({ path: "a.js", line: rand(34) });
    const body = {
      shown: Array.from({ length: rand(4) }, at),
      hidden: Array.from({ length: rand(5) }, () => ({ ...at(), cause: causes[rand(causes.length)] })),
      dropped: Array.from({ length: rand(3) }, at),
    };
    const l = stageLosses(defects, body);
    assert.equal(sum(l.lostWhy), l.lostChecker, JSON.stringify({ defects, body }));
  }
});

test("applyVerdicts: a finding with no verdict at all is hidden as no-verdict; one confirmed twice has no cause", async () => {
  const { applyVerdicts, verifyFindings } = await import("../src/verify.js");
  const classified = { inline: [{ id: "x", path: "a.js", line: 1, severity: "minor", title: "t", body: "b" }], general: [] };
  const { hidden } = applyVerdicts(classified, [], new Map());
  assert.equal(hidden[0].verdictCause, "no-verdict");
  const shownTwice = applyVerdicts(classified, [], new Map([["x", { status: "confirmed", by: ["a", "b"], why: "confirmed by a and b", severity: "major", suggestionOk: true, promptOk: true }]]));
  assert.equal(shownTwice.hidden.length, 0);
  assert.equal(shownTwice.shown.inline[0].verdictCause, undefined);
  void verifyFindings;
});
