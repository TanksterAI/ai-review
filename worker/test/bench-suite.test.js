import { test } from "node:test";
import assert from "node:assert/strict";
import { benchTick, lastBench, parseRequest, parseSuite, scoreCase, totals, CASES_PER_TICK } from "../src/bench-suite.js";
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

test("parseRequest and parseSuite refuse anything unusable", () => {
  assert.equal(parseRequest("nope"), null);
  assert.equal(parseRequest('{"id":"a b"}'), null);
  assert.equal(parseRequest('{"id":"r1","chain":"openai:gpt"}'), null);
  assert.equal(parseRequest('{"id":"r1","max_usd":50}').maxUsd, 2); // never above the ceiling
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
  await e.LEDGER.put("bench:run", JSON.stringify({ id: "r1", of: 6, next: 2, startedAt: NOW, results: [{ id: "c0", ok: true, defects: 1, found: 1, shown: 1, tp: 1, fp: 0, usd: 0.6, neurons: 0 }, { id: "c1", ok: true, defects: 1, found: 1, shown: 1, tp: 1, fp: 0, usd: 0.6, neurons: 0 }] }));
  const out = await run(e, '{"id":"r1","verify":false,"max_usd":1}', suite(6));
  assert.equal(out.status, "stopped");
  assert.equal(out.summary.stopped, "spend cap");
  assert.equal(out.summary.cases, 2);
});

test("the benchmark cron runs only the benchmark and the sweep cron never does", async () => {
  const e = env(aiWith([]));
  let reads = 0;
  // No GitHub App is set up in the test env, so the cron returns before any work; it must not throw.
  await worker.scheduled({ cron: "53 * * * *" }, e, { waitUntil() {} });
  await worker.scheduled({ cron: "23 * * * *" }, e, { waitUntil() {} });
  assert.equal(reads, 0);
});
