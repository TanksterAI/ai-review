// The precision measure (PR D, L5 of the verified-findings design): pure parts.
//
// A golden case is a small pull request whose findings are known. Running a
// (drafter, verifier) pair over the cases and counting what it would have
// posted gives the number the design promises to track: of the findings that
// pass verification and are posted, how many are real. Nothing here calls a
// model or touches storage; eval-run.js does that.
//
// A case:
//   { id, source: "seeded" | "history", exhaustive, title, body,
//     files: [{filename, status, patch, additions, deletions}],
//     context?: { guidelines: [{path, text}], files: [{path, text}],
//                 related: [{for, symbol, path, text}] },
//     expect: [{path, line, note}],   real problems; a finding there is a true positive
//     reject: [{path, line, note}],   plausible but wrong; a finding there is a false positive
//     accept?: [{path, line, note, match?}] } real but not required: a finding
//                                     there (whose title matches `match`, a
//                                     case-insensitive pattern, when given)
//                                     counts as true (accepted), never as missed
// exhaustive: the author vouches that `expect` is every real problem, so any
// other posted finding is a false positive. Without it, such a finding is
// "unjudged": reported, but not held against the pair.

import { planReview, batchPrepared } from "./coverage.js";
import { annotatePatch } from "./review.js";
import { draftChain, parseChain, verifierChain } from "./providers.js";

// A pair must be right about at least this share of what it posts...
export const PRECISION_GATE = 0.95;
// ...judged over at least this many findings before the number means anything.
export const MIN_JUDGED = 20;
// A finding is at a label if it is this close to its line.
export const LINE_SLACK = 2;
export const MAX_CASE_FILES = 8;
export const MAX_CASE_CHARS = 60_000;
export const MAX_CONTEXT_FILE_CHARS = 20_000;

export const pairId = (drafter, verifier) => `${drafter}>${verifier}`;
export const idOf = (x) => `${x.kind}:${x.model}`;

// --- cases ---------------------------------------------------------------------

/**
 * Checks a case before it is trusted. Returns {ok: true, kase} or
 * {ok: false, errors}. A bad case is skipped (and named), never run: a wrong
 * label would count against a model for nothing.
 */
export function validateCase(c, { batchChars = 60_000 } = {}) {
  const errors = [];
  const bad = (m) => errors.push(m);
  if (!c || typeof c !== "object") return { ok: false, errors: ["not an object"] };
  if (typeof c.id !== "string" || !/^[a-z0-9][a-z0-9-]{2,63}$/.test(c.id)) bad("id must be 3-64 lowercase letters, digits or dashes");
  if (!["seeded", "history"].includes(c.source)) bad("source must be seeded or history");
  if (typeof c.exhaustive !== "boolean") bad("exhaustive must be true or false");
  if (typeof c.title !== "string" || !c.title.trim() || c.title.length > 300) bad("title is needed (300 characters at most)");
  if (typeof c.body !== "string" || c.body.length > 4000) bad("body must be a string of at most 4000 characters");
  const files = Array.isArray(c.files) ? c.files : [];
  if (!files.length || files.length > MAX_CASE_FILES) bad(`files: 1 to ${MAX_CASE_FILES} are needed`);
  const commentable = new Map();
  let chars = 0;
  for (const f of files) {
    if (!f || typeof f.filename !== "string" || typeof f.patch !== "string" || !f.patch) { bad("every file needs a filename and a patch"); continue; }
    chars += f.patch.length;
    commentable.set(f.filename, annotatePatch(f.patch).lines);
  }
  if (chars > MAX_CASE_CHARS) bad(`the diff is over ${MAX_CASE_CHARS} characters`);
  if (c.context !== undefined) {
    const x = c.context;
    const okList = (l) => Array.isArray(l) && l.length <= 6 && l.every((e) => e && typeof e.path === "string" && typeof e.text === "string" && e.text.length <= MAX_CONTEXT_FILE_CHARS);
    if (!x || typeof x !== "object" || !okList(x.guidelines ?? []) || !okList(x.files ?? []) || !okList(x.related ?? [])) bad("context: guidelines, files and related are lists of at most 6 {path, text}");
    // Related text is shown under a changed file, as where a name is used elsewhere.
    else if ((x.related ?? []).some((r) => typeof r.symbol !== "string" || !r.symbol || !commentable.has(r.for))) bad("context.related: each needs a symbol and `for`, a file the diff changes");
  }
  const labels = (name) => {
    const list = c[name];
    if (!Array.isArray(list)) { bad(`${name} must be a list`); return []; }
    const out = [];
    for (const l of list) {
      if (!l || typeof l.path !== "string" || !Number.isInteger(l.line) || typeof l.note !== "string" || !l.note.trim()) { bad(`${name}: each needs path, line and a note`); continue; }
      if (!commentable.get(l.path)?.has(l.line)) { bad(`${name}: ${l.path}:${l.line} is not a line the diff shows`); continue; }
      out.push(l);
    }
    return out;
  };
  const expect = labels("expect");
  const reject = labels("reject");
  // Optional: absent is an empty list.
  const accept = c.accept === undefined ? [] : labels("accept");
  for (const l of accept) {
    if (l.match === undefined) continue;
    if (typeof l.match !== "string" || !l.match || l.match.length > 200) { bad(`accept: ${l.path}:${l.line} match must be a pattern of 1 to 200 characters`); continue; }
    try { new RegExp(l.match, "i"); } catch { bad(`accept: ${l.path}:${l.line} match is not a valid pattern`); }
  }
  // On an expect label's own line, every finding near it is the expected one.
  for (const l of accept) if (expect.some((e) => e.path === l.path && e.line === l.line)) bad(`accept: ${l.path}:${l.line} is an expect label's line, so it could never be reached`);
  const all = [...expect.map((l) => ({ ...l, k: "expect" })), ...reject.map((l) => ({ ...l, k: "reject" })), ...accept.map((l) => ({ ...l, k: "accept" }))];
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      // An accept label may sit by an expect label: a finding near both is the expected one.
      const kinds = new Set([all[i].k, all[j].k]);
      if (kinds.has("accept") && kinds.has("expect")) continue;
      if (all[i].path === all[j].path && Math.abs(all[i].line - all[j].line) <= 2 * LINE_SLACK) bad(`labels at ${all[i].path}:${all[i].line} and :${all[j].line} are too close to tell apart`);
    }
  }
  if (!expect.length && !reject.length && c.exhaustive !== true) bad("a case with no labels must be exhaustive (a clean change: any finding is wrong)");
  if (!errors.length) {
    const plan = planReview(files, { batchChars });
    if (plan.batches.length !== 1) bad(`the diff must fit one batch (it is ${plan.batches.length})`);
    else {
      // A label on code the models are never shown (a file the plan leaves out)
      // would be scored as missed: the case would blame them for it.
      const shown = batchPrepared(plan, 0).commentable;
      for (const l of all) if (!shown.get(l.path)?.has(l.line)) bad(`${l.k}: ${l.path}:${l.line} is code the review does not show the models`);
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, kase: c };
}

// A fingerprint of what a case's result depends on: an edited case's old
// results are no longer its results.
export function caseRev(c) {
  // accept is left out: it changes only how a stored result is scored, which
  // summarise does from the result's recorded false findings (rescoreCell),
  // so a new accept label never turns every pair's result stale.
  const text = JSON.stringify([c.files, c.expect, c.reject, c.exhaustive, c.title, c.body, c.context ?? null]);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return `${text.length.toString(36)}-${h.toString(36)}`;
}

/** The one batch of a (valid) case, as the review prepares it. */
export function preparedFor(c, batchChars = 60_000) {
  const plan = planReview(c.files, { batchChars });
  return batchPrepared(plan, 0);
}

// --- scoring -------------------------------------------------------------------

const near = (f, l) => f.path === l.path && Number.isInteger(f.line) && Math.abs(f.line - l.line) <= LINE_SLACK;
// An accept label takes a finding near it whose title matches its pattern, if it has one.
const accepts = (f, l) => {
  if (!near(f, l)) return false;
  if (typeof l.match !== "string") return true;
  try { return new RegExp(l.match, "i").test(String(f.title ?? "")); } catch { return false; }
};

/**
 * Sorts what a pair posted against the case's labels.
 *   tp        a finding at an `expect` label (each label counts once)
 *   dup       a second finding at a label already found: noise, but not wrong
 *   accepted  a finding at an `accept` label: real, but not one the case requires
 *             (true for precision; never missed)
 *   fp        a finding at a `reject` label, or, in an exhaustive case, any other
 *   unjudged  any other finding of a case that is not exhaustive
 *   missed    `expect` labels no finding reached
 */
export function scoreCell(posted, kase) {
  const found = new Set();
  const foundAccept = new Set();
  const accept = kase.accept ?? [];
  const out = { posted: posted.length, tp: 0, dup: 0, fp: 0, unjudged: 0, accepted: 0, expected: kase.expect.length, missed: 0 };
  for (const f of posted) {
    const hit = kase.expect.findIndex((l) => near(f, l));
    if (hit >= 0) {
      if (found.has(hit)) out.dup++;
      else { found.add(hit); out.tp++; }
      continue;
    }
    const ok = accept.findIndex((l) => accepts(f, l));
    if (ok >= 0) {
      if (foundAccept.has(ok)) out.dup++;
      else { foundAccept.add(ok); out.accepted++; }
      continue;
    }
    if (kase.reject.some((l) => near(f, l))) { out.fp++; continue; }
    if (kase.exhaustive) out.fp++;
    else out.unjudged++;
  }
  out.missed = kase.expect.length - found.size;
  return out;
}

/**
 * The findings scoreCell counts as false (fp), by place and title only, so a
 * pair that fails the gate can be read: at a `reject` label (a trap), or any
 * other finding of an exhaustive case. At most five, titles cut to 120.
 */
export function falseFindings(posted, kase) {
  const out = [];
  for (const f of posted) {
    if (kase.expect.some((l) => near(f, l)) || (kase.accept ?? []).some((l) => accepts(f, l))) continue;
    const why = kase.reject.some((l) => near(f, l)) ? "reject" : kase.exhaustive ? "exhaustive" : null;
    if (!why) continue;
    out.push({ path: String(f.path ?? ""), line: Number.isInteger(f.line) ? f.line : null, title: String(f.title ?? "").slice(0, 120), why });
  }
  return out.slice(0, 5);
}

/**
 * The findings scoreCell counts as accepted, by place and title, the second
 * at a label marked dup, so a stored result can be scored again when its
 * case's accept labels change (rescoreCell). At most five.
 */
export function acceptedFindings(posted, kase) {
  const accept = kase.accept ?? [];
  const taken = new Set();
  const out = [];
  for (const f of posted) {
    if (kase.expect.some((l) => near(f, l))) continue;
    const hit = accept.findIndex((l) => accepts(f, l));
    if (hit < 0) continue;
    out.push({ path: String(f.path ?? ""), line: Number.isInteger(f.line) ? f.line : null, title: String(f.title ?? "").slice(0, 120), ...(taken.has(hit) ? { dup: true } : {}) });
    taken.add(hit);
  }
  return out.slice(0, 5);
}

const ratio = (a, b) => (b > 0 ? a / b : null);

/**
 * One pair's standing from its latest cell results: the sums, precision
 * (true over true plus false positives) and recall, and the gate.
 *   pass          at least MIN_JUDGED judged and precision at the gate
 *   fail          at least MIN_JUDGED judged and precision under it
 *   insufficient  too few judged findings to say
 */
export function standing(cells) {
  const sum = { cases: 0, posted: 0, tp: 0, dup: 0, fp: 0, unjudged: 0, accepted: 0, expected: 0, missed: 0 };
  for (const c of cells) {
    if (c.error) continue;
    sum.cases++;
    for (const k of Object.keys(sum)) if (k !== "cases") sum[k] += c[k] ?? 0;
  }
  // The false findings behind the precision, with their case (kept in KV, never on /healthz).
  const falseAt = cells.filter((c) => !c.error).flatMap((c) => (c.falseAt ?? []).map((x) => ({ case: c.caseId, ...x }))).slice(0, 20);
  // An accepted finding is a true one the case did not require: in precision, not in recall.
  const judged = sum.tp + sum.accepted + sum.fp;
  const precision = ratio(sum.tp + sum.accepted, judged);
  const recall = ratio(sum.tp, sum.expected);
  const status = judged < MIN_JUDGED || precision === null ? "insufficient" : precision >= PRECISION_GATE ? "pass" : "fail";
  return { ...sum, judged, precision, recall, status, ...(falseAt.length ? { falseAt } : {}) };
}

/**
 * A stored cell scored against its case's accept labels as they are now.
 * The findings it recorded as false (falseAt, "exhaustive") or as accepted
 * (acceptedAt) are sorted again: the first an accept label takes is
 * accepted, a second at that label a duplicate, and the rest false (or
 * unjudged, for a case that is not exhaustive). So an accept label added,
 * tightened or removed later moves them either way. Exact when the cell
 * recorded all of them (five of each are kept); past that the unrecorded
 * ones keep how they were first scored. A cell whose counts do not add up
 * with what it recorded is returned as it is.
 */
export function rescoreCell(cell, kase) {
  if (!cell || !kase) return cell;
  const accept = kase.accept ?? [];
  const falseAt = Array.isArray(cell.falseAt) ? cell.falseAt : [];
  const acceptedAt = Array.isArray(cell.acceptedAt) ? cell.acceptedAt : [];
  const pool = [...falseAt.filter((x) => x.why === "exhaustive"), ...acceptedAt];
  if (!pool.length) return cell;
  const traps = falseAt.filter((x) => x.why !== "exhaustive");
  // What the recorded ones counted for, taken off before they are counted again.
  const base = {
    fp: (cell.fp ?? 0) - falseAt.filter((x) => x.why === "exhaustive").length,
    accepted: (cell.accepted ?? 0) - acceptedAt.filter((x) => !x.dup).length,
    dup: (cell.dup ?? 0) - acceptedAt.filter((x) => x.dup).length,
  };
  if (base.fp < 0 || base.accepted < 0 || base.dup < 0) return cell;
  const taken = new Set();
  const nextAccepted = [];
  const nextFalse = [];
  let unjudged = 0;
  for (const x of pool) {
    const hit = accept.findIndex((l) => accepts(x, l));
    const { dup: _d, why: _w, ...place } = x;
    if (hit >= 0) { nextAccepted.push({ ...place, ...(taken.has(hit) ? { dup: true } : {}) }); taken.add(hit); continue; }
    if (kase.exhaustive) nextFalse.push({ ...place, why: "exhaustive" });
    else unjudged++;
  }
  const out = {
    ...cell,
    fp: base.fp + nextFalse.length,
    accepted: base.accepted + nextAccepted.filter((x) => !x.dup).length,
    dup: base.dup + nextAccepted.filter((x) => x.dup).length,
    unjudged: (cell.unjudged ?? 0) + unjudged,
  };
  const allFalse = [...traps, ...nextFalse];
  if (allFalse.length) out.falseAt = allFalse;
  else delete out.falseAt;
  if (nextAccepted.length) out.acceptedAt = nextAccepted;
  else delete out.acceptedAt;
  return out;
}

/** Every pair's standing, from the stored cells: [{pair, drafter, verifier, ...standing}]. */
export function summarise(cells, { caseRevs, kases = new Map(), now }) {
  const byPair = new Map();
  for (const c of cells) {
    if (caseRevs.get(c.caseId) !== c.rev) continue;
    if (!byPair.has(c.pair)) byPair.set(c.pair, []);
    byPair.get(c.pair).push(rescoreCell(c, kases.get(c.caseId)));
  }
  const pairs = [];
  for (const [pair, list] of byPair) {
    const [drafter, verifier] = pair.split(">");
    pairs.push({ pair, drafter, verifier, at: Math.max(...list.map((c) => c.at ?? 0)), ...standing(list) });
  }
  pairs.sort((a, b) => a.pair.localeCompare(b.pair));
  return { at: now, gate: PRECISION_GATE, minJudged: MIN_JUDGED, cases: caseRevs.size, pairs };
}

/**
 * The drafters to move to the back of the chain: each one with at least one
 * pair judged enough to say, and none of those passing. A drafter with any
 * passing pair keeps its place (the verifier of that pair is what works).
 */
export function demotedDrafters(summary) {
  const by = new Map();
  for (const p of summary.pairs) {
    if (p.status === "insufficient") continue;
    const s = by.get(p.drafter) ?? { pass: false, any: false };
    s.any = true;
    if (p.status === "pass") s.pass = true;
    by.set(p.drafter, s);
  }
  return [...by].filter(([, s]) => s.any && !s.pass).map(([id]) => id).sort();
}

/** Pairs that failed now but did not in the previous summary: what to alert on. */
export function newFailures(previous, next) {
  const was = new Set((previous?.pairs ?? []).filter((p) => p.status === "fail").map((p) => p.pair));
  return next.pairs.filter((p) => p.status === "fail" && !was.has(p.pair));
}

/** The chain with the demoted ids moved behind the others (order kept); nothing is removed. */
export function demote(chain, demoted) {
  const set = new Set(demoted ?? []);
  if (!set.size) return chain;
  return [...chain.filter((x) => !set.has(idOf(x))), ...chain.filter((x) => set.has(idOf(x)))];
}

// --- what to run ---------------------------------------------------------------

/**
 * Every (drafter, verifier) pair the live chains can produce: a model never
 * checks its own findings. paid: it needs the Anthropic API (credit), which
 * the nightly run leaves to the weekly one.
 */
export function buildPairs(env, cfg) {
  // EVAL_CANDIDATES: models not in a chain yet, measured as drafters and as
  // verifiers so they can earn the record the promotion gate asks for.
  const withCandidates = (chain) => {
    const have = new Set(chain.map(idOf));
    return [...chain, ...parseChain(env.EVAL_CANDIDATES).filter((x) => !have.has(idOf(x)) && have.add(idOf(x)))];
  };
  // EVAL_CANDIDATE_ROLE: "drafter" or "verifier" measures the candidates in
  // that role only, so a short window is spent on the role being decided.
  const role = String(env.EVAL_CANDIDATE_ROLE ?? "").trim().toLowerCase();
  const drafters = role === "verifier" ? draftChain(env, cfg) : withCandidates(draftChain(env, cfg));
  const verifiers = role === "drafter" ? verifierChain(env) : withCandidates(verifierChain(env));
  const cand = new Set(parseChain(env.EVAL_CANDIDATES).map(idOf));
  // EVAL_CANDIDATE_DRAFTER: with a verifier candidate, the one drafter it is
  // measured behind (a model id like DRAFT_CHAIN's entries), taken from
  // DRAFT_CHAIN or ESCALATE_CHAIN (a drafter that is only an escalation model
  // is not in the live drafting chain). A drafter that posts fewer findings than
  // the gate's minimum judged count (a small free model posts 17 to 19 on the
  // seeded cases) could never lift a verifier to a record, and the other
  // candidate pairs would only spend. Fails closed: when it names no model in
  // either chain, the candidate verifier gets no pair at all. Ignored for any
  // other role.
  const only = String(env.EVAL_CANDIDATE_DRAFTER ?? "").trim();
  const pinned = role === "verifier" && only ? [...drafters, ...parseChain(env.ESCALATE_CHAIN)].find((d) => idOf(d) === only) : null;
  const pinnedMode = role === "verifier" && Boolean(only);
  const out = [];
  for (const d of drafters) {
    for (const v of verifiers) {
      if (idOf(d) === idOf(v)) continue;
      if (pinnedMode && cand.has(idOf(v))) continue; // built below, behind the pinned drafter only
      // A candidate pair: one measured in the role EVAL_CANDIDATE_ROLE names
      // (either role when it is unset). planNight runs these first.
      const candidate = role === "verifier" ? cand.has(idOf(v)) : role === "drafter" ? cand.has(idOf(d)) : cand.has(idOf(d)) || cand.has(idOf(v));
      out.push({ id: pairId(idOf(d), idOf(v)), drafter: d, verifier: v, paid: d.kind === "anthropic" || v.kind === "anthropic", ...(candidate ? { candidate: true } : {}) });
    }
  }
  if (pinned) {
    for (const v of verifiers) {
      if (!cand.has(idOf(v)) || idOf(v) === idOf(pinned)) continue;
      out.push({ id: pairId(idOf(pinned), idOf(v)), drafter: pinned, verifier: v, paid: pinned.kind === "anthropic" || v.kind === "anthropic", candidate: true });
    }
  }
  return out;
}

/** The free verifiers, as the second check of critical and major findings in the eval. */
export function freeEscalation(env) {
  return verifierChain(env).filter((x) => x.kind !== "anthropic").map(idOf).join(",");
}

/** Sunday, UTC: the day the paid pairs run. */
export const isPaidDay = (nowMs) => new Date(nowMs).getUTCDay() === 0;

/**
 * Tonight's cells: the pairs whose results are oldest (never run first), up
 * to maxPairs, each over the cases it has no fresh result for (those with none
 * first, then the stalest), up to maxCells in all. A pair is worked through whole before the next, so its number
 * firms up rather than every pair holding one case.
 * cells: Map("pair|case" -> {at, rev}); caseRevs: Map(caseId -> rev).
 */
export function planNight({ pairs, caseRevs, cells, now, maxPairs, maxCells, staleMs = 20 * 3600_000, includePaid }) {
  const ids = [...caseRevs.keys()];
  const fresh = (p, id) => {
    const c = cells.get(`${p.id}|${id}`);
    return c && c.rev === caseRevs.get(id) && now - (c.at ?? 0) < staleMs;
  };
  const eligible = pairs.filter((p) => includePaid || !p.paid);
  // Pairs with the fewest results go first (a pair never run has none), then
  // those whose oldest result is oldest.
  const standingOf = (p) => {
    // A cell that errored is not a result: its case is still to run.
    const have = ids.map((id) => cells.get(`${p.id}|${id}`)).map((c, i) => (c && !c.error && c.rev === caseRevs.get(ids[i]) ? c : null)).filter(Boolean);
    return { have: have.length, oldest: have.length ? Math.min(...have.map((c) => c.at ?? 0)) : 0 };
  };
  // Only pairs with a cell due take a slot: a pair whose every case is fresh
  // would leave its slot empty while other pairs wait.
  const ranked = eligible.map((p, i) => ({ p, i, ...standingOf(p) })).filter((x) => ids.some((id) => !fresh(x.p, id)));
  // One candidate pair (EVAL_CANDIDATES) first each night: it is what the
  // window is for, and listed last it would wait behind every unrun free
  // pair. The one furthest along that still has cases to run, so a pair is
  // finished (and reaches the gate's count) before the next is started; on a
  // tie, list order (the live verifier first). The other slots go as before.
  // A candidate's result that counted false findings without saying which
  // (cells from before falseAt was kept) is run once more, when it is no
  // longer fresh: a failed gate has to be readable.
  const unread = (p, id) => { const c = cells.get(`${p.id}|${id}`); return Boolean(c && !c.error && c.rev === caseRevs.get(id) && c.fp > 0 && !c.falseAt && !fresh(p, id)); };
  const open = ranked.filter((x) => x.p.candidate && x.have < ids.length);
  // A pair whose only cases left have errored before goes after one with a
  // case never tried: a case that fails every night would otherwise hold the
  // lead for good and the next candidate pair would never start.
  const untried = (x) => ids.some((id) => { const c = cells.get(`${x.p.id}|${id}`); return !c || c.rev !== caseRevs.get(id); });
  const lead = open.sort((a, b) => Number(untried(b)) - Number(untried(a)) || b.have - a.have || a.i - b.i)[0];
  const rest = ranked.filter((x) => x !== lead && !x.p.candidate).sort((a, b) => a.have - b.have || a.oldest - b.oldest || a.i - b.i);
  const order = [...(lead ? [lead] : []), ...rest].slice(0, maxPairs);
  const queue = [];
  // Before the night's pairs: any candidate case still unread (1 or 2 cells,
  // bounded by maxCells and the run's dollar cap like the rest). The one-lead
  // rule would otherwise give the slot to a candidate pair never run.
  for (const p of eligible.filter((q) => q.candidate)) {
    for (const id of ids) {
      if (!unread(p, id)) continue;
      if (queue.length >= maxCells) return queue;
      queue.push({ pair: p.id, caseId: id });
    }
  }
  for (const x of order) {
    const { p } = x;
    // A cell with no result (or a revised case) before one that is only stale,
    // the stale ones oldest first: a night capped below the number of cases
    // still reaches every case, instead of redoing the same first ones. The
    // lead candidate pair runs only the cases it has no result for: the paid
    // cap goes on new results, not on repeating last night's.
    const due = ids.filter((id) => !fresh(p, id)).map((id) => {
      const c = cells.get(`${p.id}|${id}`);
      const current = Boolean(c && !c.error && c.rev === caseRevs.get(id));
      return { id, current, at: current ? c.at ?? 0 : 0 };
    }).filter((d) => !(x === lead && d.current)).sort((a, b) => Number(a.current) - Number(b.current) || a.at - b.at);
    for (const { id } of due) {
      if (queue.length >= maxCells) return queue;
      queue.push({ pair: p.id, caseId: id });
    }
  }
  return queue;
}

// The chain entries of a pair id, as the providers take them.
export function entriesOf(pair) {
  const [d, v] = pair.split(">");
  return { drafter: parseChain(d)[0], verifier: parseChain(v)[0] };
}
