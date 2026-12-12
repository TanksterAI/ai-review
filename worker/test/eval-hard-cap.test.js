// The evaluation's hard dollar limit (providers.js, worstCaseUsd; eval-run.js, runUsd) and its start hour.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SEEDED } from "../eval/seeded.js";
import { EvalState, SUMMARY_KEY, evalHour } from "../src/eval-run.js";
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
function transport({ needles = DEFECTS, trap = false, verify = () => "confirmed", draftFail = null, titles = {}, usage = () => ({ input_tokens: 4000, output_tokens: 100 }) } = {}) {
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
    return reply(200, { content: [{ type: "text", text: JSON.stringify(verdicts(asked, verify(asked, body.messages[0].content))) }], stop_reason: "end_turn", usage: usage(calls.length) });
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

test("the run's dollar limit is hard: a cell whose worst case does not fit is never sent, even the first", async () => {
  const env = { ANTHROPIC_API_KEY: "sk", VERIFY_CHAIN: "anthropic:claude-haiku-5-5", VERIFY_FALLBACK: "gemini:gemma-4-31b-it" };
  // The soft rule lets the first cell start (nothing is spent, no cell has cost anything yet); the hard one does not.
  const tiny = setup({ env: { ...env, EVAL_USD_CAP: "0.001" }, now: SUN, models: transport({}) });
  await start(tiny);
  await runToEnd(tiny);
  assert.equal(tiny.models.calls.filter((c) => c.kind === "anthropic").length, 0, "no Anthropic call was sent");
  assert.equal(summary(tiny).run.usd, 0);
  assert.equal(tiny.kv.map.get("usd:2026-11-22"), undefined, "nothing reached the live ledger");
  const paid = [...(await tiny.storage.list({ prefix: "cell:" })).values()].filter((c) => c.pair.includes(">anthropic:"));
  assert.equal(paid.length, 1, "one deferred cell, and the pair's other cells waited");
  assert.equal(paid[0].kind, "deferred");
});

test("the run's dollar limit is hard whatever each call costs: spent, in the run and in the ledger, never passes it", async () => {
  const env = { ANTHROPIC_API_KEY: "sk", VERIFY_CHAIN: "anthropic:claude-haiku-5-5", VERIFY_FALLBACK: "gemini:gemma-4-31b-it" };
  // Calls of very different cost (1k to 21k input tokens): a cell can cost more than any before it.
  const usage = (n) => ({ input_tokens: 1000 + 5000 * (n % 5), output_tokens: 100 });
  let anyStopped = false;
  for (const cap of [0.004, 0.006, 0.01, 0.015, 0.03, 0.06, 5]) {
    const s = setup({ env: { ...env, EVAL_USD_CAP: String(cap) }, now: SUN, models: transport({ usage }) });
    await start(s);
    await runToEnd(s);
    const run = summary(s).run;
    const ledger = Number(s.kv.map.get("usd:2026-11-22") ?? 0);
    assert.ok(run.usd <= cap, `cap ${cap}: the run spent ${run.usd}`);
    assert.ok(ledger <= cap + 1e-9, `cap ${cap}: the ledger holds ${ledger}`);
    assert.ok(Math.abs(ledger - run.usd) < 1e-4, `cap ${cap}: the run's count ${run.usd} is the ledger's ${ledger}`);
    if (cap < 5) anyStopped ||= (summary(s).run.cells ?? 0) < 40;
  }
  assert.ok(anyStopped, "the smaller limits did stop paid cells");
});

test("a step that fails after a paid call still counts what the call cost, and the retry has less to spend", async () => {
  const env = { ANTHROPIC_API_KEY: "sk", VERIFY_CHAIN: "anthropic:claude-haiku-5-5", VERIFY_FALLBACK: "gemini:gemma-4-31b-it", EVAL_USD_CAP: "1" };
  const s = setup({ env, now: SUN, models: transport({}) });
  await start(s);
  await s.state.alarm(); // plan
  const real = s.storage.put.bind(s.storage);
  let failOnce = true;
  s.storage.put = async (k, v) => { if (failOnce && typeof k === "string" && k.startsWith("cell:")) { failOnce = false; throw new Error("storage hiccup"); } return real(k, v); };
  await s.state.alarm(); // the first cell: the model call is paid, then the write throws
  const run = await s.storage.get("run");
  assert.ok(run.spend.usd > 0, "the failed step's call is counted");
  assert.equal(run.index, 0, "and the cell is tried again");
});

test("evalHour: the hour the evaluation starts at is 01 unless the environment names another, 0 to 23", () => {
  assert.equal(evalHour({}), 1);
  assert.equal(evalHour(undefined), 1);
  assert.equal(evalHour({ EVAL_HOUR_UTC: "14" }), 14);
  assert.equal(evalHour({ EVAL_HOUR_UTC: " 0 " }), 0);
  assert.equal(evalHour({ EVAL_HOUR_UTC: 23 }), 23);
  for (const bad of ["24", "-1", "1.5", "noon", "", "1,14", "01:53"]) assert.equal(evalHour({ EVAL_HOUR_UTC: bad }), 1, bad);
});

