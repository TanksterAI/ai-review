// Resolution at merge: of the findings this App posted on a pull request,
// how many were fixed by the time it merged (Cursor's "resolution rate",
// Graphite's acceptance rate). The live measure beside the bench: every
// merged pull request on every repository, by drafter, by how the finding was
// verified, and by severity.
//
// When a review posts its inline findings, each one's drafter, verifiers and
// severity are kept in the PR's object (POSTED + finding id). When the PR
// merges, its own threads are read once and each kept finding is counted:
//   fixed     its thread carries this App's "✅ Addressed in …" note (a later
//             commit fixed it, and a second model agreed);
//   byPerson  someone resolved the thread without such a note (a judgement
//             call: fixed by hand, or set aside as wrong);
//   open      still open at merge (ignored, or not worth fixing).
// A kept finding whose thread is gone counts as unknown. Only counts leave
// the object: no repository, title, path or model text.

import { ADDRESSED_MARK } from "./addressed.js";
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

/** fixed, byPerson or open, from the App's own thread (as effects.ownThreads gives it). */
export function outcomeOf(thread, botLogin) {
  if (!thread) return "unknown";
  if (String(thread.body ?? "").split("\n").some((l) => l.startsWith(`${ADDRESSED_MARK} Addressed in `))) return "fixed";
  if (!thread.resolved) return "open";
  const by = String(thread.resolvedBy ?? "").toLowerCase().replace(/\[bot\]$/, "");
  return by && by === String(botLogin ?? "").toLowerCase().replace(/\[bot\]$/, "") ? "fixed" : "byPerson";
}

/** Counts for one merged pull request, from the kept {d, v, s} by finding id: { bucket: { posted, fixed, byPerson, open, unknown } }. */
export function tallyMerge(posted, threads, botLogin) {
  const byId = new Map();
  for (const t of threads ?? []) if (t?.findingId && !byId.has(t.findingId)) byId.set(t.findingId, t);
  const rows = {};
  for (const [id, kept] of posted) {
    // As keepPosted stored it ({d, v, s}), checked again: it came back from storage.
    const m = postedMeta({ draftedBy: kept?.d, verifiedBy: kept?.v, severity: kept?.s });
    const row = (rows[bucketOf(m)] ??= { posted: 0, fixed: 0, byPerson: 0, open: 0, unknown: 0 });
    row.posted += 1;
    row[outcomeOf(byId.get(id), botLogin)] += 1;
  }
  return rows;
}

/** Adds one PR's counts to the running record (pure; the caller stores it). */
export function addTally(doc, rows, at) {
  const out = doc && typeof doc === "object" && doc.buckets && typeof doc.buckets === "object" ? { ...doc, buckets: { ...doc.buckets } } : { since: at, prs: 0, buckets: {} };
  let any = false;
  for (const [k, r] of Object.entries(rows ?? {})) {
    if (!/^[^|]+\|[^|]+\|[a-z]+$/.test(k) || !Number.isInteger(r?.posted) || r.posted < 1) continue;
    const b = { posted: 0, fixed: 0, byPerson: 0, open: 0, unknown: 0, ...(out.buckets[k] ?? {}) };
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
  const sum = (pick) => {
    const g = {};
    for (const [k, b] of Object.entries(doc.buckets)) {
      const key = pick(k.split("|"));
      const r = (g[key] ??= { posted: 0, fixed: 0, byPerson: 0, open: 0, unknown: 0 });
      r.posted += b.posted ?? 0;
      for (const o of OUTCOMES) r[o] += b[o] ?? 0;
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
