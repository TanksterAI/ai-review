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
