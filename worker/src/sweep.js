// The hourly sweep: a safety net under the webhooks.
//
// Webhooks can be lost (GitHub's delivery fails, the Worker is down or a
// deploy lands at the wrong moment) and then a pull request's head is never
// reviewed and its required status never set. Once an hour this walks the
// repositories the App is installed on and, for each open pull request whose
// head is neither reviewed nor on its way, replays the event GitHub should
// have sent. The pull request's own Durable Object decides what that means
// (it ignores a head it already knows, a paused or draft PR, a fork waiting
// for a writer): the sweep adds no rules of its own.
//
// It stays inside Workers Free's 50 external requests per invocation: a few
// for the token and the repository list, one per repository for its open pull
// requests, and at most REPOS_PER_TICK repositories a tick (a cursor in KV
// carries on from where the last tick stopped). Talking to the PR objects does
// not count against that limit. A summary of each tick is kept in KV for
// /healthz.

import { prKey } from "./webhook.js";
import { isKvDailyLimit } from "./kv-limit.js";

export const REPOS_PER_TICK = 30;
export const MAX_REPLAYS = 10;
export const MAX_PEEKS = 100;
const MARK_TTL_S = 24 * 3600;
const SIX_HOURS = 6 * 60 * 60_000;
const CURSOR = "sweep:cursor";
const RESUME = "sweep:resume";
const LAST = "sweep:last";
const KEEP_S = 7 * 24 * 3600;

// The event GitHub would have sent for this pull request's current head: a
// reopening for one the object holds as closed, an opening for one it has never
// seen (the opening webhook was lost, and only an opening event posts the
// "how to ask for a review" note on a fork), a push otherwise.
export function replayEvent(repo, pull, ownerId, closed, known = true) {
  return {
    kind: "review",
    action: closed ? "reopened" : known === false ? "opened" : "synchronize",
    repo: { full: repo.full, name: repo.name, ownerId: String(ownerId), private: repo.private },
    pr: pull.number,
    sender: { login: pull.author.login, bot: pull.author.bot },
    head: pull.head,
    baseSha: pull.baseSha,
    baseRef: pull.baseRef ?? null,
    fork: pull.head.repo !== repo.full,
    draft: pull.draft,
    author: pull.author,
    before: null,
  };
}

/**
 * @param env      Worker env (LEDGER KV, OWNER_ID)
 * @param deps     {effects: {installedRepos, openPulls}, ask(key, msg), now, log}
 * @returns the tick's summary (also stored for /healthz)
 */
export async function sweep(env, { effects, ask, now = () => Date.now(), log = () => {} }) {
  const started = now();
  const summary = { at: new Date(started).toISOString(), repos: 0, prs: 0, replayed: [], skipped: 0, errors: [], complete: true };
  let repos;
  try {
    repos = await effects.installedRepos();
  } catch (e) {
    summary.errors.push(`repositories: ${String(e?.message ?? e).slice(0, 120)}`);
    summary.complete = false;
    await save(env, summary);
    log({ ev: "sweep", ...summary });
    return summary;
  }
  if (repos.complete === false) summary.complete = false;
  repos.sort((a, b) => a.full.localeCompare(b.full));
  const cursor = Math.max(0, Number(await env.LEDGER.get(CURSOR)) || 0) % Math.max(1, repos.length);
  const take = Math.min(REPOS_PER_TICK, repos.length);
  const batch = Array.from({ length: take }, (_, i) => repos[(cursor + i) % repos.length]);
  if (take < repos.length) summary.complete = false;
  // Moved on before the work, so a tick that dies part way (a CPU limit, a crash)
  // does not pin the same first repositories every hour.
  await env.LEDGER.put(CURSOR, String((cursor + take) % Math.max(1, repos.length)));
  // Where the last tick stopped for want of peeks or replays: this tick starts
  // there, so the same already-reviewed pull requests cannot use the limit up
  // every hour while one behind them waits.
  let resume = null;
  try { resume = parseResume(await env.LEDGER.get(RESUME)); } catch { /* none */ }
  let peeks = 0;
  let stop = null;

  outer: for (let i = 0; i < batch.length; i++) {
    const repo = batch[i];
    summary.repos += 1;
    let pulls;
    try {
      pulls = await effects.openPulls(repo.full);
    } catch (e) {
      summary.errors.push(`${repo.full}: ${String(e?.message ?? e).slice(0, 120)}`);
      summary.complete = false;
      continue;
    }
    if (pulls.complete === false) summary.complete = false;
    pulls = [...pulls].sort((a, b) => a.number - b.number);
    const after = resume && resume.repo === repo.full ? resume.after : 0;
    let done = after;
    let failed = null; // lowest pull request number whose peek or replay failed
    for (const pull of pulls) {
      if (pull.number <= after) continue;
      summary.prs += 1;
      const sha = pull.head?.sha;
      if (!/^[0-9a-f]{40}$/.test(String(sha)) || pull.draft) { summary.skipped += 1; done = pull.number; continue; }
      // Replayed in the last day already: the pull request's object decided then
      // (a fork waiting for a writer, a base branch not reviewed, a review that
      // gave up), and asking again every few hours would only repeat it.
      const mark = `sweep:seen:${repo.full}#${pull.number}:${sha}`;
      if (await env.LEDGER.get(mark)) { summary.skipped += 1; done = pull.number; continue; }
      if (summary.replayed.length >= MAX_REPLAYS || peeks >= MAX_PEEKS) {
        summary.prs -= 1;
        // A pull request that failed is tried again next tick, not skipped past.
        stop = { i, after: failed != null ? Math.min(done, failed - 1) : done };
        break outer;
      }
      let seen;
      peeks += 1;
      try {
        seen = await ask(prKey(repo.full, pull.number), { op: "peek" });
      } catch (e) {
        summary.errors.push(`${repo.full}#${pull.number}: ${String(e?.message ?? e).slice(0, 120)}`);
        summary.complete = false;
        failed ??= pull.number;
        done = pull.number;
        continue;
      }
      done = pull.number;
      // Reviewed, attempted or already on its way: nothing is lost. A paused pull
      // request is replayed: the object itself sets its pending status. One held
      // as closed while GitHub says it is open (a lost reopening) is always
      // replayed, whatever it last reviewed: that is the state to repair.
      if (!seen.closed && (seen.busy || sha === seen.reviewed || sha === seen.attempted)) { summary.skipped += 1; continue; }
      try {
        await ask(prKey(repo.full, pull.number), {
          op: "event",
          delivery: `sweep:${repo.full}#${pull.number}:${sha}:${Math.floor(started / SIX_HOURS)}`,
          ev: replayEvent(repo, pull, env.OWNER_ID, seen.closed, seen.known),
        });
      } catch (e) {
        summary.errors.push(`${repo.full}#${pull.number}: ${String(e?.message ?? e).slice(0, 120)}`);
        summary.complete = false;
        failed ??= pull.number;
        continue;
      }
      // Counted once the object has taken it, before the mark is written: a failing
      // mark must not let one tick deliver more than MAX_REPLAYS events.
      summary.replayed.push(`${repo.full}#${pull.number}@${sha.slice(0, 7)}`);
      try {
        await env.LEDGER.put(mark, "1", { expirationTtl: MARK_TTL_S });
      } catch (e) {
        summary.errors.push(`${repo.full}#${pull.number}: mark: ${String(e?.message ?? e).slice(0, 100)}`);
        summary.complete = false;
      }
    }
  }
  try {
    if (stop) {
      summary.complete = false;
      await env.LEDGER.put(CURSOR, String((cursor + stop.i) % Math.max(1, repos.length)));
      await env.LEDGER.put(RESUME, `${batch[stop.i].full}#${stop.after}`, { expirationTtl: KEEP_S });
    } else if (resume) {
      await env.LEDGER.delete(RESUME);
    }
  } catch (e) {
    // The summary must still be saved, or /healthz shows a stale tick.
    summary.errors.push(`resume: ${String(e?.message ?? e).slice(0, 100)}`);
    summary.complete = false;
  }
  await save(env, summary);
  log({ ev: "sweep", repos: summary.repos, prs: summary.prs, replayed: summary.replayed.length, errors: summary.errors.length, complete: summary.complete });
  return summary;
}

function parseResume(raw) {
  const m = /^(.+)#(\d+)$/.exec(String(raw ?? ""));
  return m ? { repo: m[1], after: Number(m[2]) } : null;
}

async function save(env, summary) {
  await env.LEDGER.put(LAST, JSON.stringify(summary), { expirationTtl: KEEP_S });
}

// What /healthz shows: the last tick as counts only, or null before the first.
// /healthz is public and the repositories are private, so no repository name,
// pull request number or error text is shown (those stay in KV and the logs).
export async function lastSweep(env) {
  try {
    const raw = await env.LEDGER.get(LAST);
    if (!raw) return null;
    const s = JSON.parse(raw);
    return { at: s.at, repos: s.repos, prs: s.prs, replayed: s.replayed?.length ?? 0, skipped: s.skipped, errors: s.errors?.length ?? 0, complete: Boolean(s.complete) };
  } catch (e) {
    // The daily KV limit is the route's to report (503), not a missing value.
    if (isKvDailyLimit(e)) throw e;
    return null;
  }
}
