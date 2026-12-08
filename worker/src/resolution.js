// Resolution at merge: of the findings this App posted on a pull request,
// how many were fixed by the time it merged (Cursor's "resolution rate",
// Graphite's acceptance rate). The live measure beside the bench: every
// merged pull request on every repository, by drafter, by how the finding was
// verified, and by severity.
//
// When a review posts its inline findings, each one's drafter, verifiers and
// severity are kept in the PR's object (POSTED + the finding's base id and
// line, keyOf; the first post's drafter keeping it). When the PR merges, its own threads are
// read once and each kept finding is counted, over every thread of its id
// (a re-review can post it again on its line; a collision suffix, -2, on the
// same line is the same one, and the same title on another line is another):
//   fixed     a thread carries this App's "✅ Addressed in …" note (a later
//             commit fixed it, and a second model agreed), and no person
//             reopened that thread after;
//   open      otherwise, a thread is still open at merge (ignored, or not
//             worth fixing);
//   byPerson  otherwise, its threads were resolved without such a note:
//             by hand, or by a writer's resolve command (a judgement call:
//             fixed by hand, or set aside as wrong).
// A kept finding with no thread left counts as unknown. Only counts leave
// the object: no repository, title, path or model text.

import { isAddressedNote } from "./addressed.js";
import { SEVERITIES } from "./review.js";
import { isKvDailyLimit } from "./kv-limit.js";

export const POSTED = "posted:";
export const MAX_POSTED = 300;
export const RESOLUTION_KEY = "resolution:v1";
const OUTCOMES = ["fixed", "byPerson", "open", "unknown"];
// A provider id as the Worker names one: "kind:model", plain characters.
const ID = /^[a-z0-9_-]{1,32}:[\w.@/-]{1,80}$/;
const KNOWN_SEVERITY = new Set(SEVERITIES);

/** What to keep about a posted finding: fixed words and provider ids only. */
export function postedMeta(f) {
  const d = typeof f?.draftedBy === "string" && ID.test(f.draftedBy) ? f.draftedBy : "unknown";
  const v = (Array.isArray(f?.verifiedBy) ? f.verifiedBy : []).filter((x) => typeof x === "string" && ID.test(x)).slice(0, 3);
  const s = KNOWN_SEVERITY.has(f?.severity) ? f.severity : "unknown";
  return { d, v, s };
}

/** The bucket a finding is counted in: drafter | verifiers (or "unverified") | severity. */
export const bucketOf = (m) => `${m.d}|${m.v.length ? m.v.join("+") : "unverified"}|${m.s}`;

const SEVERITY_WORD = (s) => s === "unknown" || KNOWN_SEVERITY.has(s);
const PROVIDER_WORD = (d) => d === "unknown" || ID.test(d);
/** A bucket key as bucketOf makes one, and nothing else (it is read back from storage). */
export function isBucket(k) {
  const parts = String(k ?? "").split("|");
  if (parts.length !== 3) return false;
  const [d, v, s] = parts;
  return PROVIDER_WORD(d) && (v === "unverified" || (v.split("+").length <= 3 && v.split("+").every((x) => ID.test(x)))) && SEVERITY_WORD(s);
}

/** A finding id without its collision suffixes (aaaaaaaa-2-2 is aaaaaaaa). */
export const baseIdOf = (id) => String(id ?? "").replace(/(?:-\d+)+$/, "");

/** One thread: fixed, byPerson or open (reopened: thread ids a person reopened). */
export function outcomeOf(thread, reopened = new Set()) {
  if (!thread) return "unknown";
  const noted = String(thread.body ?? "").split("\n").some(isAddressedNote);
  if (noted && !reopened.has(thread.id)) return "fixed";
  return thread.resolved ? "byPerson" : "open";
}

// Over all of a finding's threads: fixed beats open beats byPerson.
const RANK = { fixed: 0, open: 1, byPerson: 2, unknown: 3 };

/** Where a finding was posted: its base id and line (keyOf). */
export const keyOf = (id, line) => `${baseIdOf(id)}@${Number.isInteger(line) && line > 0 ? line : "?"}`;

/**
 * Counts for one merged pull request, from the kept {d, v, s} by key
 * (base id @ line: the same title on two lines is two findings, posted
 * again on its line is one): { bucket: { posted, fixed, byPerson, open, unknown } }.
 * A key kept without a line (an older version) matches any thread of its id.
 */
export function tallyMerge(posted, threads, reopened = new Set()) {
  const byKey = new Map();
  const byBase = new Map();
  const better = (map, k, o) => { if (!map.has(k) || RANK[o] < RANK[map.get(k)]) map.set(k, o); };
  for (const t of threads ?? []) {
    if (!t?.findingId) continue;
    const o = outcomeOf(t, reopened);
    better(byKey, keyOf(t.findingId, t.originalLine ?? t.line), o);
    better(byBase, baseIdOf(t.findingId), o);
  }
  const rows = {};
  const seen = new Set();
  for (const [rawKey, kept] of posted) {
    const [id, line] = String(rawKey).split("@");
    const key = line === undefined ? baseIdOf(id) : `${baseIdOf(id)}@${line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // As keepPosted stored it ({d, v, s}), checked again: it came back from storage.
    const m = postedMeta({ draftedBy: kept?.d, verifiedBy: kept?.v, severity: kept?.s });
    const row = (rows[bucketOf(m)] ??= { posted: 0, fixed: 0, byPerson: 0, open: 0, unknown: 0 });
    row.posted += 1;
    row[(line === undefined ? byBase.get(key) : byKey.get(key)) ?? "unknown"] += 1;
  }
  return rows;
}

/** Adds one PR's counts to the running record (pure; the caller stores it). */
export function addTally(doc, rows, at) {
  const out = doc && typeof doc === "object" && doc.buckets && typeof doc.buckets === "object" ? { ...doc, buckets: Object.assign(Object.create(null), doc.buckets) } : { since: at, prs: 0, buckets: Object.create(null) };
  let any = false;
  for (const [k, r] of Object.entries(rows ?? {})) {
    if (!isBucket(k) || !Number.isInteger(r?.posted) || r.posted < 1) continue;
    const b = { posted: 0, fixed: 0, byPerson: 0, open: 0, unknown: 0 };
    for (const o of ["posted", ...OUTCOMES]) if (Number.isInteger(out.buckets[k]?.[o])) b[o] = out.buckets[k][o];
    b.posted += r.posted;
    for (const o of OUTCOMES) b[o] += Number.isInteger(r[o]) ? r[o] : 0;
    out.buckets[k] = b;
    any = true;
  }
  if (any) { out.prs = (Number.isInteger(out.prs) ? out.prs : 0) + 1; out.at = at; }
  return out;
}

/**
 * For /healthz: totals, and per drafter and per verification (counts and the
 * resolution rate, fixed / posted, with the open and person-resolved shares).
 */
export function resolutionHealth(doc) {
  if (!doc?.buckets) return null;
  const n = (x) => (Number.isInteger(x) && x >= 0 ? x : 0);
  const sum = (pick) => {
    // No prototype: a key read back from storage can never reach Object's.
    const g = Object.create(null);
    for (const [k, b] of Object.entries(doc.buckets)) {
      if (!isBucket(k)) continue;
      const key = pick(k.split("|"));
      const r = (g[key] ??= { posted: 0, fixed: 0, byPerson: 0, open: 0, unknown: 0 });
      r.posted += n(b?.posted);
      for (const o of OUTCOMES) r[o] += n(b?.[o]);
    }
    for (const r of Object.values(g)) r.rate = r.posted ? Math.round((r.fixed / r.posted) * 1000) / 1000 : null;
    return g;
  };
  const all = sum(() => "all").all ?? { posted: 0, fixed: 0, byPerson: 0, open: 0, unknown: 0, rate: null };
  return { since: doc.since ?? null, at: doc.at ?? null, prs: doc.prs ?? 0, ...all, byDrafter: sum(([d]) => d), byVerifier: sum(([, v]) => v), bySeverity: sum(([, , s]) => s) };
}

/** The record for /healthz, or null when there is none or it cannot be read. */
export async function lastResolution(env) {
  try {
    const raw = await env?.LEDGER?.get(RESOLUTION_KEY);
    return raw ? resolutionHealth(JSON.parse(raw)) : null;
  } catch (e) {
    // The daily KV limit is the route's to report (503), not a missing value.
    if (isKvDailyLimit(e)) throw e;
    return null;
  }
}
