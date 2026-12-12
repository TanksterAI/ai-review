// The scheduled benchmark: the owner's measuring stick, run by the cron.
//
// POST /v1/bench (bench.js) measures one diff for a caller holding an
// administrator's token. This runs a whole suite with no token at all: the
// trigger is a commit. Two files on the App repository's default branch say
// what to do, and the default branch is protected, so only a merged change
// can start a run.
//
//   bench/request.json  {id, chain?, verify_chain?, escalate_chain?, verify?, refute?, unsure?, repeats?, max_usd?}
//   bench/suite.json    {cases: [{id, title?, body?, files: [...], defects: [{path, from, to}]}]}
//
// A run starts when `id` differs from the one last finished. Each tick (the
// hourly cron) takes at most CASES_PER_TICK cases, so a run stays inside
// Workers Free's 50 external requests per invocation and carries on at the
// next tick from a pointer kept in KV. Every case goes through the real
// drafting, grounding and verifying code (runBench), so it spends through the
// same daily ledgers and caps as a review; on top of that a run stops once its
// own spend passes `max_usd` (default and ceiling below).
//
// A shown finding counts as finding a defect when it is in the defect's file
// and within LINE_SLACK lines of its range. A finding that matches no defect
// is a false positive; a case with no defects (a clean one) expects nothing.
//
// repeats (1 to MAX_REPEATS, default 1) runs the whole suite that many times,
// whole suites first, so an early stop still leaves complete repeats. A model's
// output varies from run to run even at temperature 0, so one run is an
// anecdote: the summary gives the pooled totals and, over the complete repeats,
// the mean and the range of recall and precision. Every case also belongs to a
// fixed split, "tune" or "holdout" (a stable hash of its id, about a third are
// held out): prompts and chains are tuned against "tune" only, and "holdout"
// is read once at the end. The summary reports both.
//
// Only totals reach /healthz (lastBench): no path, title or finding text.

import { CAUSES } from "./verify.js";
import { runBench, cleanChain } from "./bench.js";
import { isKvDailyLimit } from "./kv-limit.js";

// The cron that runs it (wrangler.jsonc), apart from the sweep's own.
export const BENCH_CRON = "53 * * * *";
export const CASES_PER_TICK = 4;
export const MAX_CASES = 40;
export const DEFAULT_MAX_USD = 1;
export const CEILING_USD = 2.6;
export const LINE_SLACK = 2;
export const MAX_REPEATS = 5;
export const MAX_UNITS = 200;
const HOLDOUT_EVERY = 3;
const REQUEST_PATH = "bench/request.json";
const SUITE_PATH = "bench/suite.json";
const RUN = "bench:run";
const DONE = "bench:done";
const LAST = "bench:last";
const KEEP_S = 7 * 24 * 3600;
const ID = /^[A-Za-z0-9._-]{1,40}$/;

const MAX_ATTEMPTS = 3;
async function fingerprint(...texts) {
  const bytes = new TextEncoder().encode(texts.join("\u0000"));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const ratio = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 1000 : null);

function readJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// The request, or null when it is missing or not usable.
export function parseRequest(text) {
  const r = readJson(text);
  if (!r || typeof r !== "object" || typeof r.id !== "string" || !ID.test(r.id)) return null;
  const out = { id: r.id, verify: r.verify !== false, repeats: 1 };
  if (r.chain !== undefined) {
    out.chain = cleanChain(r.chain);
    if (!out.chain) return null;
  }
  if (r.verify_chain !== undefined) {
    out.verifyChain = cleanChain(r.verify_chain);
    if (!out.verifyChain) return null;
  }
  if (r.escalate_chain !== undefined) {
    out.escalateChain = cleanChain(r.escalate_chain);
    if (!out.escalateChain) return null;
  }
  if (r.repeats !== undefined) {
    if (!Number.isInteger(r.repeats) || r.repeats < 1 || r.repeats > MAX_REPEATS) return null;
    out.repeats = r.repeats;
  }
  // The refutation pass (issue #36), measured before it is used.
  if (r.refute !== undefined) {
    if (typeof r.refute !== "boolean") return null;
    if (r.refute) out.refute = true;
  }
  // A checker that cannot decide shows the finding unverified (verify.js showUnsure), measured before it is used.
  if (r.unsure !== undefined) {
    if (r.unsure !== "show") return null;
    out.unsure = "show";
  }
  const cap = r.max_usd === undefined ? DEFAULT_MAX_USD : Number(r.max_usd);
  out.maxUsd = Number.isFinite(cap) && cap > 0 ? Math.min(cap, CEILING_USD) : DEFAULT_MAX_USD;
  return out;
}

// The cases, or null when the suite is not usable. A case needs an id, 1 to 200
// files and, unless it is a clean case, defects with a path and a line range.
export function parseSuite(text) {
  const s = readJson(text);
  if (!Array.isArray(s?.cases) || s.cases.length === 0 || s.cases.length > MAX_CASES) return null;
  const seen = new Set();
  for (const c of s.cases) {
    if (typeof c?.id !== "string" || !ID.test(c.id) || seen.has(c.id)) return null;
    seen.add(c.id);
    if (!Array.isArray(c.files) || c.files.length === 0 || c.files.length > 200) return null;
    const defects = c.defects ?? [];
    if (!Array.isArray(defects)) return null;
    for (const d of defects) {
      if (typeof d?.path !== "string" || !Number.isInteger(d.from) || !Number.isInteger(d.to) || d.to < d.from) return null;
    }
  }
  return s.cases;
}

// What one case found: which defects were hit, which shown findings were hits.
export function scoreCase(defects, shown) {
  const hit = (f, d) => f.path === d.path && Number.isInteger(f.line) && f.line >= d.from - LINE_SLACK && f.line <= d.to + LINE_SLACK;
  // One finding can answer only one defect, so two defects that sit a few
  // lines apart need two findings (maximum bipartite matching).
  const owner = new Array(shown.length).fill(-1);
  const place = (di, seen) => {
    for (let fi = 0; fi < shown.length; fi++) {
      if (seen[fi] || !hit(shown[fi], defects[di])) continue;
      seen[fi] = true;
      if (owner[fi] < 0 || place(owner[fi], seen)) { owner[fi] = di; return true; }
    }
    return false;
  };
  let found = 0;
  for (let di = 0; di < defects.length; di++) if (place(di, new Array(shown.length).fill(false))) found += 1;
  const tp = shown.filter((f) => defects.some((d) => hit(f, d))).length;
  // Of those, the ones shown unverified (unsure: "show"), so precision can be split.
  const unsure = shown.filter((f) => f.unverified === true);
  const extra = unsure.length ? { unverifiedTp: unsure.filter((f) => defects.some((d) => hit(f, d))).length, unverifiedShown: unsure.length } : {};
  return { defects: defects.length, found, shown: shown.length, tp, fp: shown.length - tp, ...extra };
}

/**
 * Where the labelled bugs a case's drafter did find were lost: dropped by
 * grounding (the evidence check), or refused by the checker. Counted from
 * the bench response's dropped and hidden lists, with the same matching as
 * scoreCase. The checker's reasons for refusing a real bug are kept (a few),
 * so its mistakes can be read.
 */
export function stageLosses(defects, body) {
  const shown = body.shown ?? [];
  const hidden = body.hidden ?? [];
  const dropped = body.dropped ?? [];
  const drafted = scoreCase(defects, [...shown, ...hidden, ...dropped]).found;
  const grounded = scoreCase(defects, [...shown, ...hidden]).found;
  const kept = scoreCase(defects, shown).found;
  const hit = (f, d) => f.path === d.path && Number.isInteger(f.line) && f.line >= d.from - LINE_SLACK && f.line <= d.to + LINE_SLACK;
  const refusedReal = hidden.filter((f) => defects.some((d) => hit(f, d)) && !shown.some((g) => defects.some((d) => hit(f, d) && hit(g, d))))
    .slice(0, 3).map((f) => ({ path: f.path, line: f.line, status: f.status, reason: String(f.reason ?? "").slice(0, 160) }));
  // Each real bug the checker refused, by the cause of the refusal that would
  // have found it: the shown findings are matched to defects first (as
  // scoreCase does), then the hidden ones may answer the defects still open.
  // Augmenting never unmatches a defect, so the defects the hidden findings
  // end up owning number exactly lostChecker. A word not in CAUSES is "other".
  const lostWhy = {};
  const pool = [...shown, ...hidden];
  const owner = new Array(pool.length).fill(-1);
  const place = (di, seen, upTo) => {
    for (let fi = 0; fi < upTo; fi++) {
      if (seen[fi] || !hit(pool[fi], defects[di])) continue;
      seen[fi] = true;
      if (owner[fi] < 0 || place(owner[fi], seen, upTo)) { owner[fi] = di; return true; }
    }
    return false;
  };
  const placed = new Set();
  for (let di = 0; di < defects.length; di++) if (place(di, new Array(pool.length).fill(false), shown.length)) placed.add(di);
  for (let di = 0; di < defects.length; di++) if (!placed.has(di)) place(di, new Array(pool.length).fill(false), pool.length);
  for (let fi = shown.length; fi < pool.length; fi++) {
    if (owner[fi] < 0) continue;
    const c = pool[fi].cause;
    const why = CAUSES.includes(c) ? c : "other";
    lostWhy[why] = (lostWhy[why] ?? 0) + 1;
  }
  return { draftedFound: drafted, lostGrounding: drafted - grounded, lostChecker: grounded - kept, ...(Object.keys(lostWhy).length ? { lostWhy } : {}), ...(refusedReal.length ? { refusedReal } : {}) };
}

export function totals(results) {
  const t = { cases: results.length, failed: 0, defects: 0, found: 0, shown: 0, tp: 0, fp: 0, usd: 0, neurons: 0 };
  for (const r of results) {
    if (!r.ok) { t.failed += 1; continue; }
    t.defects += r.defects; t.found += r.found; t.shown += r.shown; t.tp += r.tp; t.fp += r.fp;
    if (Number.isFinite(r.unverifiedShown)) { t.unverifiedShown = (t.unverifiedShown ?? 0) + r.unverifiedShown; t.unverifiedTp = (t.unverifiedTp ?? 0) + (r.unverifiedTp ?? 0); }
    if (Number.isFinite(r.draftedFound)) { t.draftedFound = (t.draftedFound ?? 0) + r.draftedFound; t.lostGrounding = (t.lostGrounding ?? 0) + r.lostGrounding; t.lostChecker = (t.lostChecker ?? 0) + r.lostChecker; }
    for (const [k, n] of Object.entries(r.lostWhy ?? {})) if ((CAUSES.includes(k) || k === "other") && Number.isFinite(n)) { t.lostWhy ??= {}; t.lostWhy[k] = (t.lostWhy[k] ?? 0) + n; }
  }
  for (const r of results) { t.usd += num(r.usd); t.neurons += num(r.neurons); }
  t.usd = Math.round(t.usd * 10_000) / 10_000;
  t.neurons = Math.round(t.neurons);
  return { ...t, recall: ratio(t.found, t.defects), precision: ratio(t.tp, t.shown) };
}

// A stable split by id, not chosen by anyone who has seen the results: FNV-1a of the id.
export function splitOf(id) {
  let h = 0x811c9dc5;
  for (const ch of String(id)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h % HOLDOUT_EVERY === 0 ? "holdout" : "tune";
}

const spreadOf = (xs) => {
  const v = xs.filter((x) => x !== null);
  if (!v.length) return null;
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  return { mean: Math.round(mean * 1000) / 1000, min: Math.min(...v), max: Math.max(...v), n: v.length };
};

// Pooled totals plus the repeats and the splits. A repeat counts for the
// spread only when every one of its cases was scored.
export function summarise(results, nCases, repeats) {
  const complete = [];
  for (let rep = 0; rep < repeats; rep += 1) {
    const rs = results.filter((r) => r.rep === rep);
    if (rs.length === nCases && rs.every((r) => r.ok)) complete.push(totals(rs));
  }
  const pick = (t) => ({ defects: t.defects, found: t.found, shown: t.shown, tp: t.tp, recall: t.recall, precision: t.precision, ...(t.draftedFound !== undefined ? { draftedFound: t.draftedFound, lostGrounding: t.lostGrounding, lostChecker: t.lostChecker } : {}), ...(t.lostWhy ? { lostWhy: t.lostWhy } : {}), ...(t.unverifiedShown !== undefined ? { unverifiedShown: t.unverifiedShown, unverifiedTp: t.unverifiedTp } : {}) });
  // A few of the checker's refusals of real bugs, to read why it refused them.
  // Kept in the stored summary only: /healthz is public and shows totals,
  // never paths or the checker's words (lastBench's keep list leaves it out).
  const refusedReal = results.flatMap((r) => (r.refusedReal ?? []).map((x) => ({ case: r.id, ...x }))).slice(0, 8);
  return {
    repeats,
    completeRepeats: complete.length,
    ...(complete.length ? { spread: { recall: spreadOf(complete.map((t) => t.recall)), precision: spreadOf(complete.map((t) => t.precision)) } } : {}),
    splits: { tune: pick(totals(results.filter((r) => r.split === "tune"))), holdout: pick(totals(results.filter((r) => r.split === "holdout"))) },
    ...(refusedReal.length ? { refusedReal } : {}),
  };
}

const usageOf = (usage = {}) => ({ usd: num(usage.drafting?.usd) + num(usage.verification?.usd), neurons: num(usage.drafting?.neurons) + num(usage.verification?.neurons) });

/**
 * One tick of the benchmark.
 * @param env   Worker env (LEDGER KV, BENCH_REPO)
 * @param deps  {effects: {file(repo, path)}, now, sleep, fetch, log}
 * @returns {status: "idle" | "invalid" | "running" | "finished" | "stopped", ...}
 */
export async function benchTick(env, { effects, now = () => Date.now(), sleep, fetch: fetchImpl, log = () => {} }) {
  const repo = typeof env.BENCH_REPO === "string" && /^[\w.-]+\/[\w.-]+$/.test(env.BENCH_REPO) ? env.BENCH_REPO : "TanksterAI/ai-review";
  const requestText = await effects.file(repo, REQUEST_PATH);
  const request = parseRequest(requestText);
  if (!request) return { status: "idle" };
  if ((await env.LEDGER.get(DONE)) === request.id) return { status: "idle" };

  const suiteText = await effects.file(repo, SUITE_PATH);
  const cases = parseSuite(suiteText);
  if (!cases) return { status: "invalid", reason: "bench/suite.json is missing or not usable" };

  let state = readJson(await env.LEDGER.get(RUN));
  // A run belongs to one request and one suite: if either file changed under the same id, start again.
  const fp = await fingerprint(requestText, suiteText);
  const units = cases.length * request.repeats;
  if (units > MAX_UNITS) return { status: "invalid", reason: `${cases.length} cases times ${request.repeats} repeats is over ${MAX_UNITS}` };
  if (!state || state.id !== request.id || state.fp !== fp) state = { id: request.id, fp, of: units, next: 0, attempts: 0, results: [], startedAt: now() };
  const ceiling = Math.min(request.maxUsd, num(env.BENCH_MAX_USD) > 0 ? num(env.BENCH_MAX_USD) : CEILING_USD);

  let stopped = null;
  for (let n = 0; n < CASES_PER_TICK && state.next < units; n += 1) {
    if (totals(state.results).usd + num(state.spare) >= ceiling) { stopped = "spend cap"; break; }
    const c = cases[state.next % cases.length];
    const rep = Math.floor(state.next / cases.length);
    let result;
    let retry = false;
    try {
      const out = await runBench(env, { title: c.title, body: c.body, files: c.files, verify: request.verify, ...(request.refute ? { refute: true } : {}), ...(request.unsure ? { unsure: request.unsure } : {}), ...(request.chain ? { chain: request.chain } : {}), ...(request.verifyChain ? { verify_chain: request.verifyChain } : {}), ...(request.escalateChain ? { escalate_chain: request.escalateChain } : {}) }, { now, sleep, fetch: fetchImpl });
      if (out.code === 200 && out.body.status === "benched" && !out.body.verified?.stopped) {
        const shown = out.body.shown ?? [];
        result = { id: c.id, rep, split: splitOf(c.id), ok: true, drafter: out.body.drafter, ...scoreCase(c.defects ?? [], shown), ...stageLosses(c.defects ?? [], out.body), ...usageOf(out.body.usage) };
      } else {
        // A stage that stopped (every model out of quota, the verifier cut off) is not a score of
        // zero: the case is tried again at the next tick, and only counted as failed after MAX_ATTEMPTS.
        retry = out.code === 502 || out.code === 503 || Boolean(out.body?.verified?.stopped);
        result = { id: c.id, rep, split: splitOf(c.id), ok: false, code: out.body?.verified?.stopped ? "verify-stopped" : out.code, ...usageOf(out.body?.usage) };
      }
    } catch (e) {
      log("bench case failed", { case: c.id, error: String(e?.message ?? e).slice(0, 120) });
      result = { id: c.id, rep, split: splitOf(c.id), ok: false, code: 0 };
      retry = true;
    }
    if (retry && state.attempts + 1 < MAX_ATTEMPTS) {
      // Not advanced: the same case goes again next tick. Its spend still counts.
      state.attempts += 1;
      state.spare = num(state.spare) + num(result.usd);
      await env.LEDGER.put(RUN, JSON.stringify(state), { expirationTtl: KEEP_S });
      stopped = "providers unavailable";
      break;
    }
    state.results.push(result);
    state.next += 1;
    state.attempts = 0;
    await env.LEDGER.put(RUN, JSON.stringify(state), { expirationTtl: KEEP_S });
  }

  const finished = state.next >= units;
  if (finished || stopped === "spend cap") {
    const t = totals(state.results);
    // A run with the refutation pass says so, so it is never read as one without it.
    const summary = { id: state.id, at: new Date(now()).toISOString(), stopped: stopped ?? null, of: state.of, ...(request.refute ? { refute: true } : {}), ...(request.unsure ? { unsure: request.unsure } : {}), ...t, ...summarise(state.results, cases.length, request.repeats), usd: Math.round((t.usd + num(state.spare)) * 10_000) / 10_000, incomplete: t.failed > 0 || state.next < state.of };
    await env.LEDGER.put(LAST, JSON.stringify(summary), { expirationTtl: 30 * 24 * 3600 });
    await env.LEDGER.put(DONE, state.id, { expirationTtl: 30 * 24 * 3600 });
    await env.LEDGER.delete(RUN);
    return { status: finished && !stopped ? "finished" : "stopped", summary };
  }
  return { status: "running", done: state.next, of: state.of, ...(stopped ? { paused: stopped } : {}) };
}

// What /healthz shows: totals of the last run and, while one is under way, how far it is.
export async function lastBench(env) {
  try {
    const last = readJson(await env.LEDGER.get(LAST));
    const run = readJson(await env.LEDGER.get(RUN));
    if (!last && !run) return null;
    const keep = (o) => Object.fromEntries(["id", "refute", "unsure", "at", "stopped", "of", "cases", "failed", "defects", "found", "shown", "tp", "fp", "usd", "neurons", "recall", "precision", "draftedFound", "lostGrounding", "lostChecker", "lostWhy", "unverifiedShown", "unverifiedTp", "incomplete", "repeats", "completeRepeats", "spread", "splits"].filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]]));
    return { ...keep(last), ...(run ? { running: { id: run.id, done: run.next, of: run.of } } : {}) };
  } catch (e) {
    // The daily KV limit is the route's to report (503), not a missing value.
    if (isKvDailyLimit(e)) throw e;
    return null;
  }
}
