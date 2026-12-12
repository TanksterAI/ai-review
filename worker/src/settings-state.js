// What the per-repository settings step keeps between reviews (repo-config.js):
// a short-lived copy of the organisation's central file, and counters.
// Both live in the ledger KV the Worker already uses, under their own prefixes;
// no new binding. Neither is ever trusted blindly and neither can stop a review:
// a cache that is missing, malformed, stale or for another file is ignored, a
// counter that cannot be written is skipped.

import { utcDay } from "./budget.js";
import { isKvDailyLimit } from "./kv-limit.js";
import { CONFIG_MAX_BYTES, WARNING_KINDS } from "./repo-config.js";

// A copy is used as it is for this long. A change to the central file reaches
// every review within it. (Why a time and not the default branch's head: asking
// GitHub for the head is a call as big as reading the file, so it would save nothing.)
export const CENTRAL_FRESH_MS = 10 * 60_000;
// And kept this long, to be used only when GitHub cannot be asked (a stale copy of
// a file this repository's own default branch held is a better answer than none).
export const CENTRAL_KEEP_MS = 60 * 60_000;
export const centralKey = (repo, path) => `settings:central:${repo}:${path}`;

// A cache entry, or null when it is anything but a well-formed copy of exactly this file, from the past, not too old.
function validEntry(raw, repo, path, now) {
  try {
    const e = JSON.parse(raw);
    if (!e || e.v !== 1 || e.repo !== repo || e.path !== path) return null;
    if (!Number.isFinite(e.at) || e.at > now + 60_000 || now - e.at > CENTRAL_KEEP_MS) return null;
    if (e.text !== null && (typeof e.text !== "string" || e.text.length > CONFIG_MAX_BYTES * 2)) return null;
    return e;
  } catch {
    return null;
  }
}

/**
 * The central file's text (null when there is none) and how it was got:
 * {text, outcome: "hit" | "miss" | "stale"}. Throws only when GitHub cannot be asked and no usable copy exists.
 * `read(repo, path)` reads the default branch of that repository, nothing else.
 */
export async function readCentral({ kv, read, repo, path, now }) {
  let entry = null;
  if (kv) {
    try { entry = validEntry(await kv.get(centralKey(repo, path)), repo, path, now); } catch (e) { if (isKvDailyLimit(e)) entry = null; }
  }
  if (entry && now - entry.at >= 0 && now - entry.at < CENTRAL_FRESH_MS) return { text: entry.text, outcome: "hit" };
  try {
    const got = await read(repo, path);
    const text = typeof got === "string" ? got : null;
    if (kv && (text === null || text.length <= CONFIG_MAX_BYTES * 2)) {
      try { await kv.put(centralKey(repo, path), JSON.stringify({ v: 1, repo, path, at: now, text }), { expirationTtl: CENTRAL_KEEP_MS / 1000 }); } catch { /* the copy is an optimisation */ }
    }
    return { text, outcome: "miss" };
  } catch (e) {
    if (entry) return { text: entry.text, outcome: "stale", staleMs: Math.max(0, now - entry.at) };
    throw e;
  }
}

// --- counters, for /healthz --------------------------------------------------------

const STATS_KEEP_S = 8 * 24 * 3600;
const statsKey = (day) => `settings:stats:${day}`;
const FROM_TONE = ["repository", "central", "none"];
const FROM_PROFILE = ["repository", "central", "worker"];
const CENTRAL_OUTCOMES = ["hit", "miss", "stale", "failed"];
const count = (n) => (Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 1e9) : 0);
const tally = (src, keys) => Object.fromEntries(keys.map((k) => [k, count(src?.[k])]));

// Only the counters this module knows, as numbers: nothing from the file, and nothing a stored value could add.
function shape(raw) {
  return {
    reviews: count(raw?.reviews),
    layer: { tone: tally(raw?.layer?.tone, FROM_TONE), profile: tally(raw?.layer?.profile, FROM_PROFILE) },
    files: tally(raw?.files, ["repository", "central", "inherited"]),
    central: tally(raw?.central, CENTRAL_OUTCOMES),
    fallbacks: count(raw?.fallbacks),
    warnings: tally(raw?.warnings, WARNING_KINDS),
  };
}

/**
 * Counts one review's settings: which layer each value came from, the files read,
 * how the central file was got, whether any layer fell back, and the kinds of warning.
 * `centralOutcome`: "hit", "miss", "stale", "failed" or null (not read).
 * Best effort: the counts are approximate (a read and a write, not atomic) and never stop a review.
 */
export async function recordSettings({ kv, now, settings, centralOutcome }) {
  if (!kv) return null;
  const day = utcDay(now);
  try {
    const s = shape(JSON.parse((await kv.get(statsKey(day))) ?? "null"));
    s.reviews++;
    s.layer.tone[settings.from.tone ?? "none"]++;
    s.layer.profile[settings.from.profile]++;
    if (settings.read.repo) s.files.repository++;
    if (settings.read.central) s.files.central++;
    if (settings.read.inheritance) s.files.inherited++;
    if (centralOutcome) s.central[centralOutcome]++;
    for (const k of settings.kinds) if (k in s.warnings) s.warnings[k]++;
    if (settings.kinds.length || centralOutcome === "stale" || centralOutcome === "failed") s.fallbacks++;
    await kv.put(statsKey(day), JSON.stringify(s), { expirationTtl: STATS_KEEP_S });
    return s;
  } catch {
    return null;
  }
}

/** What /healthz shows: today's counters (counts only, fixed names) or null before the first review that day. */
export async function lastSettings(env, now = Date.now()) {
  try {
    const raw = await env?.LEDGER?.get(statsKey(utcDay(now)));
    return raw ? { day: utcDay(now), ...shape(JSON.parse(raw)) } : null;
  } catch (e) {
    if (isKvDailyLimit(e)) throw e;
    return null;
  }
}
