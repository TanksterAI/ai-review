import { test } from "node:test";
import assert from "node:assert/strict";
import { SEEDED } from "../eval/seeded.js";
import { ALERT_KEY, DEMOTED_KEY, EvalState, SUMMARY_KEY, evalConfig, evalHealth, loadCases, paidUntil, runCell, scopedKv, startEval } from "../src/eval-run.js";
import { buildPairs, caseRev } from "../src/eval-core.js";
import { countSubrequests } from "../src/review-run.js";
import { STEP_SUBREQUESTS } from "../src/review-run.js";
import { config } from "../src/config.js";
import { askedFindings, memoryKv, memoryStorage, testSleep } from "./helpers.js";

const MON = Date.UTC(2026, 10, 23, 1, 0, 0); // a Monday, 01:00 UTC
const SUN = Date.UTC(2026, 10, 22, 1, 0, 0);
const reply = (status, data) => ({ ok: status === 200, status, headers: { get: () => null }, async json() { return data; } });
const geminiDay = reply(429, { error: { details: [{ violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] }] } });
const gem = (obj) => reply(200, { candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(obj) }] } }] });
const verdicts = (asked, verdict) => ({ verdicts: asked.map((f) => ({ id: f.id, verdict, severity: f.severity, suggestion_ok: false, prompt_ok: false, reason: "r" })) });

// What the fake drafter reports: a finding at the first line that has one of
// these snippets (the seeded defects), and at the trap's line when `trap`.
const DEFECTS = ["i <= end", "WHERE name LIKE", "payments.charge(", "user.profile.displayName", "value === NaN", "expected === header", "new Date(year, month, lastDayOfMonth", "if (status === \"done\") onDone();", "tags.push(t)"];
const TRAP = "req.claims.sub";
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function lineWith(text, needle) {
  const m = new RegExp(`### (\\S+) \\([^\\n]*\\n(?:[^\\n]*\\n)*?\\s*(\\d+) [+ ] ([^\\n]*${esc(needle)}[^\\n]*)`).exec(text);
  return m ? { path: m[1], line: Number(m[2]), evidence: m[3] } : null;
}

// A fake transport: Gemini models draft (when asked for a review) or verify
// (when asked about findings); Anthropic verifies. `verify` decides the verdict.
function transport({ needles = DEFECTS, trap = false, verify = () => "confirmed", draftFail = null, titles = {} } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.includes("generativelanguage")) {
      const model = decodeURIComponent(/models\/([^:]+):/.exec(url)[1]);
      const text = body.contents[0].parts[0].text;
      const asked = askedFindings(text);
      calls.push({ kind: "gemini", model, verify: asked.length > 0, text });
      if (asked.length) return gem(verdicts(asked, verify(asked, text)));
      if (draftFail?.(model)) return draftFail(model);
      const findings = [];
      for (const n of trap ? [...needles, TRAP] : needles) {
        const at = lineWith(text, n);
        if (at) findings.push({ ...at, severity: "minor", type: "issue", category: "bug", title: titles[n] ?? `Problem near ${n.slice(0, 20)}`, claim: "It is wrong.", symbols: [], body: "Fix it." });
      }
      return gem({ summary: "s", findings });
    }
    const asked = askedFindings(body.messages[0].content);
    calls.push({ kind: "anthropic", model: body.model, verify: true, text: body.messages[0].content });
    return reply(200, { content: [{ type: "text", text: JSON.stringify(verdicts(asked, verify(asked, body.messages[0].content))) }], stop_reason: "end_turn", usage: { input_tokens: 4000, output_tokens: 100 } });
  };
  fetch.calls = calls;
  return fetch;
}

function setup({ models = transport(), env: over = {}, now = MON } = {}) {
  let t = now;
  const kv = memoryKv();
  const env = {
    LEDGER: kv, GEMINI_API_KEY: "g", ANTHROPIC_DAILY_USD_CAP: "5",
    DRAFT_CHAIN: "gemini:gemini-3.5-flash-lite", VERIFY_CHAIN: "gemini:gemma-4-31b-it", VERIFY_FALLBACK: "", ...over,
  };
  const deps = { now: () => t, sleep: testSleep, fetch: models, log: () => {} };
  const logs = [];
  const storage = memoryStorage();
  const state = new EvalState({ storage }, env, { ...deps, log: (e) => logs.push(e) });
  return { kv, env, deps, storage, state, models, logs, setNow: (x) => { t = x; }, now: () => t };
}

const start = (s, opts = {}) => s.state.fetch(new Request("https://eval/", { method: "POST", body: JSON.stringify({ op: "start", ...opts }) })).then((r) => r.json());

// Runs alarm steps until the run is over; returns the most any one step used.
async function runToEnd(s, { max = 400 } = {}) {
  let worst = 0;
  for (let i = 0; i < max; i++) {
    if (!(await s.storage.get("run"))) return { steps: i, worst };
    const ops0 = s.kv.ops;
    const calls0 = s.models.calls.length;
    await s.state.alarm();
    worst = Math.max(worst, s.kv.ops - ops0 + s.models.calls.length - calls0);
  }
  throw new Error("the evaluation never finished");
}

const summary = (s) => JSON.parse(s.kv.map.get(SUMMARY_KEY));

test("one cell: a defect the drafter finds and the verifier confirms is a true positive", async () => {
  const s = setup();
  const [pair] = buildPairs(s.env, config(s.env));
  const kase = SEEDED.find((c) => c.id === "seed-pagination-off-by-one");
  const counted = countSubrequests({ env: s.env, deps: s.deps }, { left: STEP_SUBREQUESTS });
  const r = await runCell({ env: counted.env, cfg: config(s.env), deps: counted.deps, pair, kase, budget: counted.budget });
  assert.deepEqual({ tp: r.tp, fp: r.fp, missed: r.missed, posted: r.posted }, { tp: 1, fp: 0, missed: 0, posted: 1 });
  assert.equal(s.models.calls.filter((c) => !c.verify).length, 1, "one draft");
  assert.equal(s.models.calls.filter((c) => c.verify).length, 1, "one verification");
  assert.equal(s.models.calls.find((c) => c.verify).model, "gemma-4-31b-it", "the pair's verifier, no other");
});

test("one cell: a verifier that refutes the finding leaves nothing posted, and the defect missed; a clean case posts nothing", async () => {
  const s = setup({ models: transport({ verify: () => "refuted" }) });
  const [pair] = buildPairs(s.env, config(s.env));
  const run = (id) => {
    const counted = countSubrequests({ env: s.env, deps: s.deps }, { left: STEP_SUBREQUESTS });
    return runCell({ env: counted.env, cfg: config(s.env), deps: counted.deps, pair, kase: SEEDED.find((c) => c.id === id), budget: counted.budget });
  };
  const bug = await run("seed-sql-concatenation");
  assert.deepEqual({ posted: bug.posted, tp: bug.tp, missed: bug.missed }, { posted: 0, tp: 0, missed: 1 });
  const clean = await run("seed-clean-tests-only");
  assert.deepEqual({ posted: clean.posted, fp: clean.fp, missed: clean.missed }, { posted: 0, fp: 0, missed: 0 });
});

test("one cell: an accepted finding is recorded by place and title (acceptedAt), so a later change to the label can rescore it", async () => {
  const s = setup({ models: transport({ needles: ["const start = (page - 1)", "i <= end"], titles: { "const start = (page - 1)": "No validation of page argument" } }) });
  const [pair] = buildPairs(s.env, config(s.env));
  const counted = countSubrequests({ env: s.env, deps: s.deps }, { left: STEP_SUBREQUESTS });
  const r = await runCell({ env: counted.env, cfg: config(s.env), deps: counted.deps, pair, kase: SEEDED.find((c) => c.id === "seed-pagination-off-by-one"), budget: counted.budget });
  assert.deepEqual({ tp: r.tp, accepted: r.accepted, fp: r.fp }, { tp: 1, accepted: 1, fp: 0 });
  assert.deepEqual(r.acceptedAt, [{ path: "src/audit/paginate.js", line: 5, title: "No validation of page argument" }]);
  assert.equal(r.falseAt, undefined);
});

test("one cell: a trap's context reaches the drafter, and a finding the verifier lets through there is a false positive", async () => {
  const s = setup({ models: transport({ needles: [], trap: true }) });
  const [pair] = buildPairs(s.env, config(s.env));
  const kase = SEEDED.find((c) => c.id === "seed-trap-verified-elsewhere");
  const counted = countSubrequests({ env: s.env, deps: s.deps }, { left: STEP_SUBREQUESTS });
  const r = await runCell({ env: counted.env, cfg: config(s.env), deps: counted.deps, pair, kase, budget: counted.budget });
  assert.equal(r.fp, 1);
  // What was false is kept, by place, title and why: the trap.
  assert.equal(r.falseAt?.length, 1);
  assert.equal(r.falseAt[0].why, "reject");
  assert.equal(r.falseAt[0].path, kase.reject[0].path);
  assert.equal(r.tp, 0);
  const draft = s.models.calls.find((c) => !c.verify).text;
  assert.match(draft, /requireVerifiedToken/);
  assert.match(draft, /must not parse or verify tokens/);
  // The verifier is shown the same context.
  assert.match(s.models.calls.find((c) => c.verify).text, /verifyJwt/);
  // With CONTEXT=off the models see the diff alone.
  const off = setup({ models: transport({ needles: [], trap: true }), env: { CONTEXT: "off" } });
  const c2 = countSubrequests({ env: off.env, deps: off.deps }, { left: STEP_SUBREQUESTS });
  await runCell({ env: c2.env, cfg: config(off.env), deps: c2.deps, pair, kase, budget: c2.budget });
  assert.doesNotMatch(off.models.calls.find((c) => !c.verify).text, /verifyJwt/);
});

test("one cell: a drafter out of quota is an error cell (it ran nothing), not a wrong answer", async () => {
  const s = setup({ models: transport({ draftFail: () => geminiDay }) });
  const [pair] = buildPairs(s.env, config(s.env));
  const counted = countSubrequests({ env: s.env, deps: s.deps }, { left: STEP_SUBREQUESTS });
  const r = await runCell({ env: counted.env, cfg: config(s.env), deps: counted.deps, pair, kase: SEEDED[0], budget: counted.budget });
  assert.equal(r.kind, "deferred");
  assert.ok(r.error);
  assert.equal(r.tp, undefined);
});

test("the evaluation keeps its own ledger: neurons and out-of-quota flags are prefixed; the Anthropic dollars are the live ledger's", () => {
  const kv = memoryKv();
  const scoped = scopedKv(kv);
  scoped.put("spent:2026-11-23", "5");
  scoped.put("ex:gemini", "9");
  scoped.put("usd:2026-11-23", "0.01");
  assert.deepEqual([...kv.map.keys()].sort(), ["eval:ex:gemini", "eval:spent:2026-11-23", "usd:2026-11-23"]);
  return scoped.get("spent:2026-11-23").then((v) => assert.equal(v, "5"));
});

test("a whole night: the stalest pair over every case, within the step limit, with its own results and a summary", async () => {
  const s = setup();
  assert.deepEqual(await start(s), { started: true, id: String(MON), paid: false });
  assert.equal((await start(s)).started, false, "one run at a time");
  const { worst } = await runToEnd(s);
  assert.ok(worst <= STEP_SUBREQUESTS, `a step used ${worst} subrequests`);
  const sum = summary(s);
  assert.equal(sum.cases, SEEDED.length);
  assert.equal(sum.pairs.length, 1);
  const p = sum.pairs[0];
  assert.equal(p.pair, "gemini:gemini-3.5-flash-lite>gemini:gemma-4-31b-it");
  assert.equal(p.tp, 9, "every seeded defect found");
  assert.equal(p.fp, 0);
  assert.equal(p.status, "insufficient", "nine judged findings are too few to say");
  assert.equal(sum.run.cells, SEEDED.length);
  assert.equal(JSON.parse(s.kv.map.get(DEMOTED_KEY)).length, 0);
  assert.ok(!s.kv.map.has(ALERT_KEY));
  // The live spend keys are untouched: the evaluation's neurons are its own.
  assert.ok(![...s.kv.map.keys()].some((k) => /^(spent|ex):/.test(k)), "no unprefixed ledger key");
  // /healthz shows it.
  const h = await evalHealth(s.kv);
  assert.equal(h.pairs[0].judged, 9);
  assert.equal(h.pairs[0].precision, 1);
  assert.equal(h.gate, 0.95);
  assert.equal(await evalHealth(memoryKv()), null);
});

test("a second night runs only what is stale: fresh results are kept, an edited case is run again", async () => {
  const s = setup();
  await start(s);
  await runToEnd(s);
  const calls = s.models.calls.length;
  s.setNow(s.now() + 3600_000);
  await start(s);
  await runToEnd(s);
  assert.equal(s.models.calls.length, calls, "an hour later nothing is stale");
  s.setNow(s.now() + 24 * 3600_000);
  await start(s);
  await runToEnd(s);
  assert.ok(s.models.calls.length > calls, "a day later it runs again");
  // An edited case's stored result no longer counts.
  const cell = [...(await s.storage.list({ prefix: "cell:" }))][0];
  await s.storage.put(cell[0], { ...cell[1], rev: "old" });
  s.setNow(s.now() + 3600_000);
  await start(s);
  const before = s.models.calls.length;
  await runToEnd(s);
  assert.ok(s.models.calls.length > before);
});

test("the summary scores a stored result against its case's accept labels: a page-check finding recorded as false is accepted, without running the case again", async () => {
  const s = setup();
  await start(s);
  await runToEnd(s);
  const key = [...(await s.storage.list({ prefix: "cell:" })).keys()].find((k) => k.endsWith("seed-pagination-off-by-one"));
  const cell = await s.storage.get(key);
  // As a night before the label would have stored it: one more posted, scored false.
  await s.storage.put(key, { ...cell, posted: cell.posted + 1, fp: cell.fp + 1, falseAt: [{ path: "src/audit/paginate.js", line: 5, title: "No validation of page argument", why: "exhaustive" }] });
  const pairBefore = summary(s).pairs.find((p) => p.pair === cell.pair);
  s.setNow(s.now() + 3600_000);
  const calls = s.models.calls.length;
  await start(s);
  await runToEnd(s);
  assert.equal(s.models.calls.length, calls, "nothing ran again");
  const after = summary(s).pairs.find((p) => p.pair === cell.pair);
  assert.equal(after.accepted, (pairBefore.accepted ?? 0) + 1);
  assert.equal(after.fp, pairBefore.fp);
});

test("the paid pairs run on Sundays only, and stop at the run's dollar limit", async () => {
  const env = { ANTHROPIC_API_KEY: "sk", VERIFY_CHAIN: "anthropic:claude-haiku-5-5", VERIFY_FALLBACK: "gemini:gemma-4-31b-it" };
  const mon = setup({ env });
  assert.equal((await start(mon)).paid, false);
  await runToEnd(mon);
  assert.ok(mon.models.calls.every((c) => c.kind === "gemini"), "no Anthropic call on a Monday");
  const sun = setup({ env, now: SUN, models: transport({}) });
  assert.equal((await start(sun)).paid, true);
  await runToEnd(sun);
  const used = sun.models.calls.filter((c) => c.kind === "anthropic").length;
  assert.ok(used > 0, "the Anthropic verifier ran");
  assert.ok(Number(sun.kv.map.get("usd:2026-11-22")) > 0, "its dollars are in the live ledger");
  // A limit of nothing stops every paid cell.
  const none = setup({ env: { ...env, EVAL_USD_CAP: "0" }, now: SUN });
  await start(none);
  await runToEnd(none);
  assert.equal(none.models.calls.filter((c) => c.kind === "anthropic").length, 0);
  const sum = summary(none);
  assert.equal(sum.pairs.find((p) => p.verifier.startsWith("anthropic"))?.cases ?? 0, 0);
});

test("a pair that cannot run (its drafter out of quota) leaves error cells, and its other cells wait for tomorrow", async () => {
  const s = setup({ models: transport({ draftFail: () => geminiDay }) });
  await start(s);
  await runToEnd(s);
  const cells = [...(await s.storage.list({ prefix: "cell:" })).values()];
  assert.equal(cells.length, 1, "one error cell, not one for every case");
  assert.equal(cells[0].kind, "deferred");
  assert.equal(summary(s).pairs[0].status, "insufficient");
  assert.equal(summary(s).pairs[0].cases, 0);
});

test("a night that cannot run a cell does not erase that cell's last good result", async () => {
  const s = setup({ models: transport({ draftFail: () => geminiDay }) });
  const [pair] = buildPairs(s.env, config(s.env));
  const kase = SEEDED[0];
  const good = { pair: pair.id, caseId: kase.id, rev: caseRev(kase), at: s.now() - 2 * 24 * 3600_000, posted: 2, tp: 2, fp: 0, dup: 0, unjudged: 0, expected: 2, missed: 0, neurons: 0, usd: 0 };
  await s.storage.put(`cell:${pair.id}|${kase.id}`, good);
  // Every other case has a fresh result, so the stale one is the cell tonight tries.
  for (const other of SEEDED.slice(1)) await s.storage.put(`cell:${pair.id}|${other.id}`, { ...good, caseId: other.id, rev: caseRev(other), at: s.now() });
  await start(s);
  await runToEnd(s);
  const kept = await s.storage.get(`cell:${pair.id}|${kase.id}`);
  assert.equal(kept.tp, 2, "the earlier result is still there");
  assert.equal(kept.at, good.at);
  assert.equal(kept.error, undefined);
  assert.equal(kept.lastError?.kind, "deferred", "and the failed night is noted beside it");
});

test("a pair below the gate is alerted once, its drafter is demoted, and a recovery clears the demotion", async () => {
  const s = setup({ env: { ALERT_WEBHOOK_URL: "https://alerts.example/hook" } });
  const [pair] = buildPairs(s.env, config(s.env));
  // Results from earlier nights: 18 true and 3 false positives (86%), 21 judged.
  const cases = new Map(SEEDED.map((c) => [c.id, caseRev(c)]));
  const put = async (caseId, tp, fp) => s.storage.put(`cell:${pair.id}|${caseId}`, { pair: pair.id, caseId, rev: cases.get(caseId), at: s.now(), posted: tp + fp, tp, fp, dup: 0, unjudged: 0, expected: tp, missed: 0, neurons: 0, usd: 0 });
  const ids = [...cases.keys()];
  for (const [i, id] of ids.entries()) await put(id, i < 9 ? 2 : 0, i < 3 ? 1 : 0);
  const hooks = [];
  const real = s.state.fetchImpl;
  s.state.fetchImpl = async (url, init) => { if (String(url).startsWith("https://alerts.example")) { hooks.push(JSON.parse(init.body)); return reply(200, {}); } return real(url, init); };
  await start(s);
  await runToEnd(s);
  let sum = summary(s);
  assert.equal(sum.pairs[0].judged, 21);
  assert.equal(sum.pairs[0].status, "fail");
  assert.deepEqual(JSON.parse(s.kv.map.get(DEMOTED_KEY)), ["gemini:gemini-3.5-flash-lite"]);
  assert.equal(JSON.parse(s.kv.map.get(ALERT_KEY)).failures[0].pair, pair.id);
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].ev, "eval_pair_below_gate");
  assert.ok(s.logs.some((l) => l.ev === "eval_pair_below_gate"));
  // The same failure the next night: no second alert.
  s.setNow(s.now() + 3600_000);
  await start(s);
  await runToEnd(s);
  assert.equal(hooks.length, 1);
  // Recovered: every case now clean.
  for (const id of ids) await put(id, 2, 0);
  s.setNow(s.now() + 3600_000);
  await start(s);
  await runToEnd(s);
  sum = summary(s);
  assert.equal(sum.pairs[0].status, "pass");
  assert.deepEqual(JSON.parse(s.kv.map.get(DEMOTED_KEY)), []);
});

test("private cases come from KV; an invalid one is skipped and named; the evaluation can be switched off", async () => {
  const s = setup();
  const good = { ...SEEDED.find((c) => c.id === "seed-clean-tests-only"), id: "private-clean", source: "history" };
  s.kv.map.set("eval:cases", JSON.stringify(["private-clean", "private-bad", "private-gone"]));
  s.kv.map.set("eval:case:private-clean", JSON.stringify(good));
  s.kv.map.set("eval:case:private-bad", JSON.stringify({ ...good, id: "private-bad", exhaustive: "no" }));
  const { cases, skipped } = await loadCases(s.kv, config(s.env));
  assert.ok(cases.has("private-clean"));
  assert.ok(!cases.has("private-bad"));
  assert.deepEqual(skipped.map((x) => x.id).sort(), ["private-bad", "private-gone"]);
  await start(s);
  await runToEnd(s);
  assert.equal(summary(s).cases, SEEDED.length + 1);
  assert.equal(summary(s).run.skipped_cases, 2);
  assert.ok(s.logs.some((l) => l.ev === "eval_case_skipped" && l.id === "private-bad"));
  const off = setup({ env: { EVAL: "off" } });
  assert.deepEqual(await start(off), { started: false, reason: "EVAL is off" });
  assert.equal(evalConfig({}).maxCells, 40);
  assert.equal(evalConfig({ EVAL_MAX_CELLS: "7", EVAL_USD_CAP: "0" }).usdCap, 0);
  assert.equal(evalConfig({ EVAL_NEURON_CAP: "nope" }).neuronCap, 1500);
});

test("a step that keeps failing is given up, and a run that outlives its time is dropped; nothing is posted anywhere", async () => {
  const s = setup();
  s.env.LEDGER = { ...s.kv, get: async () => { throw new Error("KV is down"); }, put: async () => { throw new Error("KV is down"); } };
  s.state.env = s.env;
  await start(s);
  for (let i = 0; i < 6; i++) await s.state.alarm();
  assert.equal(await s.storage.get("run"), undefined);
  assert.ok(s.logs.some((l) => l.ev === "eval_given_up"));
  const old = setup();
  await start(old);
  old.setNow(old.now() + 7 * 3600_000);
  await old.state.alarm();
  assert.equal(await old.storage.get("run"), undefined);
});

test("the Cron Trigger starts the object by name; with no binding it does nothing", async () => {
  const sent = [];
  const env = { EVAL_STATE: { idFromName: (n) => n, get: (id) => ({ fetch: async (_u, init) => { sent.push([id, JSON.parse(init.body)]); return new Response(JSON.stringify({ started: true })); } }) } };
  assert.deepEqual(await startEval(env), { started: true });
  assert.deepEqual(sent, [["eval", { op: "start" }]]);
  assert.deepEqual(await startEval({}), { started: false, reason: "no EVAL_STATE binding" });
});

test("a result that cannot be stored does not move the cursor: the same cell is tried again", async () => {
  const s = setup();
  await start(s);
  await s.state.alarm(); // plan
  const put = s.storage.put.bind(s.storage);
  let fail = true;
  s.storage.put = async (k, ...a) => { if (fail && String(k).startsWith("cell:")) { fail = false; throw new Error("storage hiccup"); } return put(k, ...a); };
  await s.state.alarm(); // the first cell: its result write throws once
  assert.equal((await s.storage.get("run")).index, 0, "still on the first cell");
  assert.equal((await s.storage.get("run")).tries, 1);
  assert.equal([...(await s.storage.list({ prefix: "cell:" })).keys()].length, 0);
  await s.state.alarm();
  assert.equal((await s.storage.get("run")).index, 1, "it moved on once the result was stored");
  assert.equal([...(await s.storage.list({ prefix: "cell:" })).keys()].length, 1);
});

test("an alert that could not be stored is tried again: the failing summary is written only after it", async () => {
  const s = setup({ env: { ALERT_WEBHOOK_URL: "https://alerts.example/hook" } });
  const [pair] = buildPairs(s.env, config(s.env));
  const cases = new Map(SEEDED.map((c) => [c.id, caseRev(c)]));
  for (const [i, id] of [...cases.keys()].entries()) await s.storage.put(`cell:${pair.id}|${id}`, { pair: pair.id, caseId: id, rev: cases.get(id), at: s.now(), posted: 0, tp: i < 9 ? 2 : 0, fp: i < 3 ? 1 : 0, dup: 0, unjudged: 0, expected: 0, missed: 0, neurons: 0, usd: 0 });
  const hooks = [];
  s.state.fetchImpl = async (url, init) => { hooks.push(JSON.parse(init.body)); return reply(200, {}); };
  const put = s.kv.put.bind(s.kv);
  let fail = true;
  s.env.LEDGER = { ...s.kv, get: s.kv.get.bind(s.kv), put: async (k, ...a) => { if (fail && k === ALERT_KEY) { fail = false; throw new Error("KV hiccup"); } return put(k, ...a); } };
  s.state.env = s.env;
  await start(s);
  for (let i = 0; i < 4; i++) await s.state.alarm(); // plan, then finish fails once on the alert
  await s.state.alarm();
  while (await s.storage.get("run")) await s.state.alarm();
  assert.equal(summary(s).pairs[0].status, "fail");
  assert.equal(JSON.parse(s.kv.map.get(ALERT_KEY)).failures[0].pair, pair.id, "the alert was stored on the retry");
  assert.equal(hooks.length, 1, "and sent once");
});

test("a summary that could not be stored does not send the webhook twice", async () => {
  const s = setup({ env: { ALERT_WEBHOOK_URL: "https://alerts.example/hook" } });
  const [pair] = buildPairs(s.env, config(s.env));
  const cases = new Map(SEEDED.map((c) => [c.id, caseRev(c)]));
  for (const [i, id] of [...cases.keys()].entries()) await s.storage.put(`cell:${pair.id}|${id}`, { pair: pair.id, caseId: id, rev: cases.get(id), at: s.now(), posted: 0, tp: i < 9 ? 2 : 0, fp: i < 3 ? 1 : 0, dup: 0, unjudged: 0, expected: 0, missed: 0, neurons: 0, usd: 0 });
  const hooks = [];
  s.state.fetchImpl = async (url, init) => { hooks.push(JSON.parse(init.body)); return reply(200, {}); };
  const put = s.kv.put.bind(s.kv);
  let fail = true;
  s.env.LEDGER = { ...s.kv, get: s.kv.get.bind(s.kv), put: async (k, ...a) => { if (fail && k === SUMMARY_KEY) { fail = false; throw new Error("KV hiccup"); } return put(k, ...a); } };
  s.state.env = s.env;
  await start(s);
  while (await s.storage.get("run")) await s.state.alarm();
  assert.equal(summary(s).pairs[0].status, "fail");
  assert.ok(s.kv.map.has(ALERT_KEY));
  assert.equal(hooks.length, 1);
});

test("/healthz carries the precision exactly, so a record copied from it cannot round up to the gate", async () => {
  const kv = memoryKv();
  const pairs = [{ pair: "a>b", status: "fail", precision: 132 / 139, recall: 0.5, judged: 139 }];
  kv.map.set(SUMMARY_KEY, JSON.stringify({ at: 0, gate: 0.95, minJudged: 20, cases: 3, demoted: [], pairs }));
  const h = await evalHealth(kv);
  assert.equal(h.pairs[0].precision, 132 / 139);
  assert.ok(h.pairs[0].precision < 0.95);
});

test("EVAL_PAID_UNTIL runs the paid pairs on other days too, up to and including that date, so a candidate is measured without waiting for Sunday", async () => {
  const env = { ANTHROPIC_API_KEY: "sk", VERIFY_CHAIN: "anthropic:claude-haiku-5-5", VERIFY_FALLBACK: "gemini:gemma-4-31b-it" };
  const day = new Date(MON).toISOString().slice(0, 10);
  const open = setup({ env: { ...env, EVAL_PAID_UNTIL: day } });
  assert.equal((await start(open)).paid, true, "the last day counts");
  // The day before: the same Monday that ran paid above is free again.
  const past = setup({ env: { ...env, EVAL_PAID_UNTIL: new Date(MON - 86_400_000).toISOString().slice(0, 10) } });
  assert.equal((await start(past)).paid, false, "after the date, Sundays only again");
  for (const bad of ["", "tomorrow", "2026-13-40", "2026-02-31", "2026-12-09T00:00", undefined]) {
    assert.equal(paidUntil(bad), null, String(bad));
  }
  assert.equal(paidUntil("2026-12-09"), Date.UTC(2026, 11, 9, 23, 59, 59, 999));
});

test("a paid cell starts only if the dearest one so far would still fit under the run's dollar limit", async () => {
  const env = { ANTHROPIC_API_KEY: "sk", VERIFY_CHAIN: "anthropic:claude-haiku-5-5", VERIFY_FALLBACK: "gemini:gemma-4-31b-it" };
  const open = setup({ env, now: SUN, models: transport({}) });
  await start(open);
  await runToEnd(open);
  const total = summary(open).run.usd;
  const perCell = Math.max(...[...(await open.storage.list({ prefix: "cell:" })).values()].map((c) => c.usd ?? 0));
  assert.ok(total > 2 * perCell && perCell > 0, "several paid cells, each with a cost");
  // A limit of two cells and a bit: with the headroom rule the run stops at two.
  const capped = setup({ env: { ...env, EVAL_USD_CAP: String(2.5 * perCell) }, now: SUN, models: transport({}) });
  await start(capped);
  await runToEnd(capped);
  assert.ok(summary(capped).run.usd <= 2.5 * perCell, `spent ${summary(capped).run.usd} of ${2.5 * perCell}`);
});

test("candidates: a model not in a chain yet is measured as a drafter and as a verifier, once", () => {
  const env = { DRAFT_CHAIN: "gemini:g1", VERIFY_CHAIN: "gemini:g2", VERIFY_FALLBACK: "", EVAL_CANDIDATES: "gemini:new1, gemini:g1, bogus:x" };
  const ids = buildPairs(env, config(env)).map((p) => p.id);
  assert.deepEqual(ids, ["gemini:g1>gemini:g2", "gemini:g1>gemini:new1", "gemini:new1>gemini:g2", "gemini:new1>gemini:g1"]);
  assert.deepEqual(buildPairs({ ...env, EVAL_CANDIDATES: "" }, config(env)).map((p) => p.id), ["gemini:g1>gemini:g2"]);
});
