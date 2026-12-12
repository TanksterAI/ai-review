// The nightly shadow evaluation (PR D): the review pipeline run over the golden
// cases, a (drafter, verifier) pair at a time, and what each pair would have
// posted counted against the labels (eval-core.js).
//
// It runs in its own Durable Object, in alarm steps, as a review does: one
// cell (a pair over a case) a step, each inside Workers Free's 50 subrequests.
// A Cron Trigger starts it; nothing else does.
//
// What keeps it from hurting live reviews:
//   - its own neuron ledger and exhausted-flags (every KV key but the Anthropic
//     dollars is prefixed "eval:"), with its own cap, EVAL_NEURON_CAP;
//   - the Anthropic dollars are the live ledger's, so the eval's spend counts
//     against the same daily cap, and a run is held to EVAL_USD_CAP: a hard limit
//     (a call whose worst case does not fit in what is left is never sent:
//     providers.js, worstCaseUsd), with the old soft rule in front of it;
//   - Anthropic pairs only on Sundays (UTC);
//   - at most EVAL_MAX_PAIRS pairs and EVAL_MAX_CELLS cells a night.
// It never posts, comments or writes to GitHub.
//
// Its results: the latest result of every (pair, case) cell, in this object's
// storage; a summary and the demoted drafters in KV for the live path and
// /healthz ("eval:summary", "eval:demoted").

import { SEEDED } from "../eval/seeded.js";
import { HISTORY } from "../eval/history.js";
import { batchContext } from "./context.js";
import { draftWithChain } from "./draft.js";
import { groundFindings } from "./grounding.js";
import { createProviders } from "./providers.js";
import { countSubrequests, STEP_SUBREQUESTS } from "./review-run.js";
import { buildPrompt, classifyFindings } from "./review.js";
import { applyVerdicts, verifyFindings } from "./verify.js";
import { config } from "./config.js";
import { isKvDailyLimit } from "./kv-limit.js";
import { acceptedFindings, buildPairs, caseRev, demotedDrafters, falseFindings, freeEscalation, idOf, isPaidDay, newFailures, planNight, preparedFor, scoreCell, summarise, validateCase } from "./eval-core.js";

// The UTC hour at which the benchmark's cron (53 * * * *) also starts a run: 01:53, just after the
// free neurons reset. It shares that cron because Workers Free allows 5 Cron Triggers an account.
export const EVAL_HOUR_UTC = 1;
// EVAL_HOUR_UTC in the environment (0 to 23) moves the start for a measurement that must be spent
// before a given time (the Opus night of 12 Dec, to use credit that lapses at 00:00 UTC on 13 Dec).
// One hour only: each start gets the run's whole dollar limit. Unset or unreadable: 01.
export function evalHour(env) {
  const v = String(env?.EVAL_HOUR_UTC ?? "").trim();
  return /^\d{1,2}$/.test(v) && Number(v) <= 23 ? Number(v) : EVAL_HOUR_UTC;
}
export const SUMMARY_KEY = "eval:summary";
export const DEMOTED_KEY = "eval:demoted"; // review-run.js reads the same key
export const ALERT_KEY = "eval:alert";
export const CASES_KEY = "eval:cases";
export const caseKey = (id) => `eval:case:${id}`;
export const MAX_PRIVATE_CASES = 30;
export const MAX_RUN_LIFE_MS = 6 * 3600_000;
const MAX_TRIES = 3;

const num = (v, d) => (v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);

export function evalConfig(env) {
  return {
    on: String(env.EVAL ?? "on").trim().toLowerCase() !== "off",
    maxCells: Math.max(1, Math.floor(num(env.EVAL_MAX_CELLS, 40))),
    maxPairs: Math.max(1, Math.floor(num(env.EVAL_MAX_PAIRS, 3))),
    neuronCap: num(env.EVAL_NEURON_CAP, 1500),
    usdCap: num(env.EVAL_USD_CAP, 0.15),
    // EVAL_PAID_UNTIL (YYYY-MM-DD, UTC, inclusive): paid pairs also run on
    // other days until then, so a candidate (EVAL_CANDIDATES) can be measured
    // without waiting for Sunday. Unset or unreadable: Sundays only.
    paidUntil: paidUntil(env.EVAL_PAID_UNTIL),
  };
}

export function paidUntil(v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? "").trim())) return null;
  const day = String(v).trim();
  const t = Date.parse(`${day}T23:59:59.999Z`);
  // A date that does not exist (2026-02-31) is refused, not rolled over.
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === day ? t : null;
}

/**
 * A KV namespace whose keys are prefixed, except those under `shared`. The
 * evaluation keeps its own neuron spend and its own out-of-quota flags this
 * way; the Anthropic dollars stay the live ledger's ("usd:").
 */
export function scopedKv(kv, prefix = "eval:", shared = ["usd:"]) {
  const key = (k) => (shared.some((s) => String(k).startsWith(s)) ? k : `${prefix}${k}`);
  return {
    get: (k, ...a) => kv.get(key(k), ...a),
    put: (k, v, ...a) => kv.put(key(k), v, ...a),
    delete: (k, ...a) => kv.delete(key(k), ...a),
  };
}

function randomTag() {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

// --- cases ---------------------------------------------------------------------

const BUNDLED = [...SEEDED, ...HISTORY];

/**
 * The cases to run: the ones in the repository, and any private ones in KV
 * (CASES_KEY lists their ids; caseKey(id) holds each). Invalid ones are
 * skipped and named, never run. kv: a KV that counts its reads, or null.
 */
export async function loadCases(kv, cfg) {
  const cases = new Map();
  const skipped = [];
  const take = (c, from) => {
    const v = validateCase(c, { batchChars: cfg.batchChars });
    if (!v.ok) { skipped.push({ id: c?.id ?? "?", from, errors: v.errors }); return; }
    if (cases.has(c.id)) { skipped.push({ id: c.id, from, errors: ["the id is used twice"] }); return; }
    cases.set(c.id, c);
  };
  for (const c of BUNDLED) take(c, "repository");
  if (kv) {
    let ids = [];
    try { ids = JSON.parse((await kv.get(CASES_KEY)) ?? "[]"); } catch { ids = []; }
    for (const id of (Array.isArray(ids) ? ids : []).filter((x) => typeof x === "string").slice(0, MAX_PRIVATE_CASES)) {
      let c = null;
      try { c = JSON.parse(await kv.get(caseKey(id))); } catch { c = null; }
      if (c) take(c, "private"); else skipped.push({ id, from: "private", errors: ["missing or not JSON"] });
    }
  }
  return { cases, skipped };
}

// --- one cell ------------------------------------------------------------------

/**
 * The pipeline over one case with one pair: draft with the drafter alone, the
 * grounding gate, then the verifier (with a free second check for critical
 * and major findings), and what would be posted, scored. env and deps are
 * already counting subrequests and scoped (see EvalState); budget is the
 * step's {left}.
 * Returns the score and what it spent, or {error, kind} when the pair could
 * not run (not configured, out of quota, busy): that is not a wrong answer.
 */
export async function runCell({ env, cfg, deps, pair, kase, budget }) {
  const started = deps.now();
  const prepared = preparedFor(kase, cfg.batchChars);
  let context = null;
  if (kase.context && cfg.contextChars > 0) {
    const data = {
      guidelines: (kase.context.guidelines ?? []).map((g) => ({ path: g.path, dir: "", scope: null, text: g.text })),
      files: new Map((kase.context.files ?? []).map((f) => [f.path, f.text])),
      tests: new Map(),
      // Where a changed file's names are used elsewhere, as the live context finds them.
      callers: new Map(),
    };
    for (const r of kase.context.related ?? []) {
      if (!data.callers.has(r.for)) data.callers.set(r.for, []);
      data.callers.get(r.for).push({ symbol: r.symbol, hits: [{ path: r.path, fragment: r.text }] });
    }
    const c = batchContext(data, prepared, cfg.contextChars);
    context = c.text ? c : null;
  }
  prepared.context = context;
  const { instructions, input } = buildPrompt({ repository: "eval/case", title: kase.title, body: kase.body, prepared, tag: randomTag(), pass: null, context });
  const providers = createProviders(env, cfg, [pair.drafter], deps);
  const d = await draftWithChain({ providers, instructions, modelInput: input, chars: instructions.length + input.length, cfg, deps, started, repository: "eval/case", pr: 0, budget });
  const spend = () => ({ neurons: d.neurons, usd: d.usd });
  if (!d.answer) {
    const last = d.outcomes.at(-1);
    const kind = d.outOfStep || d.late || d.timedOut ? "unavailable" : last?.kind ?? "failed";
    return { error: last?.reason ?? (providers[0]?.configured ? "the drafter gave no usable answer" : "the drafter is not set up"), kind, ...spend() };
  }
  const classified = classifyFindings({ findings: Array.isArray(d.answer.findings) ? d.answer.findings.slice(0, 40) : [] }, prepared.commentable, prepared.lineText);
  const grounded = groundFindings(classified, prepared, { title: kase.title, body: kase.body });
  const empty = !grounded.classified.inline.length && !grounded.classified.general.length;
  let posted = [];
  let neurons = d.neurons;
  let usd = d.usd;
  if (!empty) {
    // Only this pair's verifier, and the free ones as the second check.
    const venv = { ...env, VERIFY: "", VERIFY_CHAIN: idOf(pair.verifier), VERIFY_FALLBACK: "", ESCALATE_CHAIN: freeEscalation(env) };
    const v = await verifyFindings({ classified: grounded.classified, prepared, title: kase.title, body: kase.body, drafter: d.used, env: venv, cfg, deps, started: deps.now() });
    neurons += v.neurons ?? 0;
    usd += v.usd ?? 0;
    if (v.outcome.kind !== "ok") return { error: v.outcome.reason ?? "the verifier could not run", kind: v.outcome.kind, neurons, usd };
    const { shown } = applyVerdicts(grounded.classified, grounded.dropped, v.verdicts);
    posted = [...shown.inline, ...shown.general];
  }
  const falseAt = falseFindings(posted, kase);
  // Both kept so a change to the case's accept labels can rescore the result (rescoreCell).
  const acceptedAt = acceptedFindings(posted, kase);
  return { ...scoreCell(posted, kase), ...(falseAt.length ? { falseAt } : {}), ...(acceptedAt.length ? { acceptedAt } : {}), neurons, usd };
}

// --- the Durable Object --------------------------------------------------------

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const cellKey = (pair, id) => `cell:${pair}|${id}`;

export class EvalState {
  constructor(ctx, env, deps = {}) {
    this.ctx = ctx;
    this.env = env;
    this.now = deps.now ?? (() => Date.now());
    this.fetchImpl = deps.fetch ?? ((...a) => fetch(...a));
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = deps.log ?? ((e) => console.log(JSON.stringify({ svc: "ai-review", ...e })));
  }

  async fetch(request) {
    const msg = await request.json().catch(() => ({}));
    if (msg.op === "start") return json(await this.start(msg));
    if (msg.op === "status") return json({ run: (await this.ctx.storage.get("run")) ?? null });
    return json({ error: "unknown op" }, 400);
  }

  async start({ force = false } = {}) {
    const ev = evalConfig(this.env);
    if (!ev.on) return { started: false, reason: "EVAL is off" };
    const now = this.now();
    const run = await this.ctx.storage.get("run");
    if (run && now - run.startedAt < MAX_RUN_LIFE_MS && !force) return { started: false, reason: "a run is in progress" };
    const paid = isPaidDay(now) || (ev.paidUntil !== null && now <= ev.paidUntil);
    const fresh = { id: `${now}`, stage: "plan", startedAt: now, paid, queue: [], index: 0, spend: { neurons: 0, usd: 0 }, tries: 0, ran: 0 };
    await this.ctx.storage.put("run", fresh);
    await this.ctx.storage.setAlarm(now);
    return { started: true, id: fresh.id, paid: fresh.paid };
  }

  // One step: plan, one cell, or finish. A step that throws is tried again
  // shortly, and given up after MAX_TRIES in a row.
  async alarm() {
    const run = await this.ctx.storage.get("run");
    if (!run) return;
    const now = this.now();
    if (now - run.startedAt > MAX_RUN_LIFE_MS) return this.give(run, "the run took too long");
    const counted = this.counted(run);
    try {
      if (run.stage === "plan") await this.plan(counted, run);
      else if (run.stage === "cells") await this.cell(counted, run);
      else await this.finish(counted, run);
      run.tries = 0;
    } catch (e) {
      run.tries = (run.tries ?? 0) + 1;
      this.log({ ev: "eval_step_failed", stage: run.stage, tries: run.tries, error: String(e?.message ?? e).slice(0, 160) });
      if (run.tries >= MAX_TRIES) return this.give(run, `the ${run.stage} step kept failing`);
      await this.ctx.storage.put("run", run);
      await this.ctx.storage.setAlarm(this.now() + 30_000 * run.tries);
      return;
    }
    if (await this.ctx.storage.get("run")) {
      await this.ctx.storage.put("run", run);
      await this.ctx.storage.setAlarm(this.now());
    }
  }

  // The env and deps for one step: the eval's own KV namespace, every KV
  // call, fetch and AI call counted against the step's subrequests.
  counted(run = null) {
    // The run's dollars still free: what every call in this step may spend, held and settled by the Anthropic provider.
    const runUsd = { left: Math.max(0, evalConfig(this.env).usdCap - (run?.spend?.usd ?? 0)), used: 0 };
    const base = { env: { ...this.env, LEDGER: this.env.LEDGER && scopedKv(this.env.LEDGER) }, deps: { now: this.now, sleep: this.sleep, fetch: this.fetchImpl, log: this.log, runUsd } };
    const c = countSubrequests(base, { left: STEP_SUBREQUESTS });
    // Private cases and the summary are the live namespace's: counted too, unscoped.
    const raw = this.env.LEDGER && {
      get: (...a) => { c.budget.left--; return this.env.LEDGER.get(...a); },
      put: (...a) => { c.budget.left--; return this.env.LEDGER.put(...a); },
    };
    return { ...c, raw, cfg: this.cfg() };
  }

  cfg() {
    const cfg = config(this.env);
    return { ...cfg, cap: evalConfig(this.env).neuronCap };
  }

  async plan(c, run) {
    const ev = evalConfig(this.env);
    const { cases, skipped } = await loadCases(c.raw, c.cfg);
    for (const s of skipped) this.log({ ev: "eval_case_skipped", id: s.id, from: s.from, errors: s.errors.slice(0, 3) });
    const caseRevs = new Map([...cases].map(([id, k]) => [id, caseRev(k)]));
    // The cases are kept for the run's later steps: reading private ones
    // again each step would spend the step's subrequests.
    for (const k of (await this.ctx.storage.list({ prefix: "kase:" })).keys()) if (!cases.has(k.slice("kase:".length))) await this.ctx.storage.delete(k);
    for (const [id, k] of cases) await this.ctx.storage.put(`kase:${id}`, k);
    const cells = new Map();
    for (const [k, v] of await this.ctx.storage.list({ prefix: "cell:" })) cells.set(k.slice("cell:".length), v);
    // Only pairs whose two models are set up: one that is not would only fill
    // the night with errors.
    const set = (entry) => createProviders(c.env, c.cfg, [entry], c.deps)[0].configured;
    const pairs = buildPairs(this.env, c.cfg).filter((p) => set(p.drafter) && set(p.verifier));
    run.queue = planNight({ pairs, caseRevs, cells, now: this.now(), maxPairs: ev.maxPairs, maxCells: ev.maxCells, includePaid: run.paid });
    run.skipped = skipped.length;
    run.stage = run.queue.length ? "cells" : "finish";
  }

  async cell(c, run) {
    const ev = evalConfig(this.env);
    const item = run.queue[run.index];
    if (!item) { run.stage = "finish"; return; }
    const pair = buildPairs(this.env, c.cfg).find((p) => p.id === item.pair);
    const kase = await this.ctx.storage.get(`kase:${item.caseId}`);
    // The index moves only once the cell is done: a step that throws is
    // tried again on the same cell.
    const done = run.index + 1;
    if (!pair || !kase) { run.index = done; return; }
    // The paid pairs stop when the run's dollars are spent: a cell starts only
    // if the dearest cell so far would still fit under the cap, so the cap is
    // kept to within what one cell can overshoot by (the daily ledger stops
    // every Anthropic call at ANTHROPIC_DAILY_USD_CAP regardless).
    if (pair.paid && run.spend.usd + (run.maxCellUsd ?? 0) >= ev.usdCap) { run.skippedPaid = (run.skippedPaid ?? 0) + 1; run.index = done; if (run.index >= run.queue.length) run.stage = "finish"; return; }
    let result;
    try {
      result = await runCell({ env: c.env, cfg: c.cfg, deps: c.deps, pair, kase, budget: c.budget });
    } finally {
      // What the cell spent is spent whether or not it finished or its result is stored. The provider's own
      // count (every call settled at its cost, any still in flight at its worst case) is the one the hard limit keeps.
      const cellUsd = c.deps.runUsd.used;
      run.spend.usd += cellUsd;
      run.maxCellUsd = Math.max(run.maxCellUsd ?? 0, cellUsd);
    }
    run.spend.neurons += result.neurons ?? 0;
    const stored = { pair: pair.id, caseId: kase.id, rev: caseRev(kase), at: this.now(), ...result };
    // A night that could not run a cell (out of quota, busy) must not erase the last good result.
    const kept = result.error ? await this.ctx.storage.get(cellKey(pair.id, kase.id)) : null;
    if (kept && !kept.error && kept.rev === stored.rev) await this.ctx.storage.put(cellKey(pair.id, kase.id), { ...kept, lastError: { at: stored.at, error: result.error, kind: result.kind } });
    else await this.ctx.storage.put(cellKey(pair.id, kase.id), stored);
    // The cursor moves only after the result is stored: if the write throws,
    // the step is tried again on this same cell (alarm() saves the run).
    run.index = done;
    run.ran++;
    // The pair could not run (out of quota, busy): its other cells tonight
    // would say the same, so they wait for tomorrow.
    if (result.error && (result.kind === "deferred" || result.kind === "unavailable")) {
      while (run.queue[run.index]?.pair === pair.id) run.index++;
    }
    if (run.index >= run.queue.length) run.stage = "finish";
  }

  async finish(c, run) {
    const kases = new Map([...(await this.ctx.storage.list({ prefix: "kase:" }))].map(([k, v]) => [k.slice("kase:".length), v]));
    const caseRevs = new Map([...kases].map(([id, v]) => [id, caseRev(v)]));
    const cells = [...(await this.ctx.storage.list({ prefix: "cell:" })).values()];
    // Each result is scored against its case's accept labels as they are now (rescoreCell).
    const next = summarise(cells, { caseRevs, kases, now: this.now() });
    next.run = { id: run.id, cells: run.ran, paid: run.paid, neurons: Math.round(run.spend.neurons), usd: Number(run.spend.usd.toFixed(5)), skipped_cases: run.skipped ?? 0 };
    let previous = null;
    try { previous = JSON.parse((await c.raw.get(SUMMARY_KEY)) ?? "null"); } catch { previous = null; }
    const demoted = demotedDrafters(next);
    next.demoted = demoted;
    await c.raw.put(DEMOTED_KEY, JSON.stringify(demoted));
    const failures = newFailures(previous, next);
    let alert = null;
    if (failures.length) {
      alert = { at: this.now(), failures: failures.map((p) => ({ pair: p.pair, precision: p.precision, judged: p.judged })), demoted };
      for (const f of alert.failures) this.log({ ev: "eval_pair_below_gate", ...f, gate: next.gate });
      await c.raw.put(ALERT_KEY, JSON.stringify(alert));
    }
    // The summary goes after the stored alert: it is what "newly failing" is
    // compared with, so a step that throws before here finds the failure still
    // new and stores the alert again. The webhook goes last and is best effort
    // (the alert key keeps what it would have said), so a retry never sends it twice.
    await c.raw.put(SUMMARY_KEY, JSON.stringify(next));
    if (alert) await this.notify(alert);
    this.log({ ev: "eval_done", cells: run.ran, pairs: next.pairs.length, failing: next.pairs.filter((p) => p.status === "fail").length, demoted: demoted.length });
    await this.ctx.storage.delete("run");
  }

  // An optional webhook (ALERT_WEBHOOK_URL, https only): the same JSON the
  // alert key holds. Not set up, nothing is sent; a failed send is only logged.
  async notify(alert) {
    const url = String(this.env.ALERT_WEBHOOK_URL ?? "");
    if (!/^https:\/\//.test(url)) return;
    try {
      await this.fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ svc: "ai-review", ev: "eval_pair_below_gate", ...alert }) });
    } catch (e) {
      this.log({ ev: "eval_alert_failed", error: String(e?.message ?? e).slice(0, 120) });
    }
  }

  async give(run, why) {
    this.log({ ev: "eval_given_up", stage: run.stage, why });
    await this.ctx.storage.delete("run");
  }
}

/** The Cron Trigger's job: wake the evaluation object. */
export async function startEval(env, opts = {}) {
  if (!env.EVAL_STATE) return { started: false, reason: "no EVAL_STATE binding" };
  const stub = env.EVAL_STATE.get(env.EVAL_STATE.idFromName("eval"));
  const res = await stub.fetch("https://eval/", { method: "POST", body: JSON.stringify({ op: "start", ...opts }) });
  return res.json();
}

/** What /healthz shows: the latest summary, if any. */
export async function evalHealth(kv) {
  try {
    const s = JSON.parse((await kv.get(SUMMARY_KEY)) ?? "null");
    if (!s) return null;
    // Precision is exact, not rounded: it is copied into models.json, and the CI gate must not see 0.9496 as 0.95.
    return {
      at: new Date(s.at).toISOString(), gate: s.gate, min_judged: s.minJudged, cases: s.cases, demoted: s.demoted ?? [],
      pairs: s.pairs.map((p) => ({ pair: p.pair, status: p.status, precision: p.precision, recall: p.recall === null ? null : Number(p.recall.toFixed(3)), judged: p.judged })),
    };
  } catch (e) {
    // The daily KV limit is the route's to report (503), not a missing value.
    if (isKvDailyLimit(e)) throw e;
    return null;
  }
}
