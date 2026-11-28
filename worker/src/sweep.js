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

export const REPOS_PER_TICK = 30;
export const MAX_REPLAYS = 10;
const SIX_HOURS = 6 * 60 * 60_000;
const CURSOR = "sweep:cursor";
const LAST = "sweep:last";
const KEEP_S = 7 * 24 * 3600;

// The event GitHub would have sent for this pull request's current head.
export function replayEvent(repo, pull, ownerId, closed) {
  return {
    kind: "review",
    action: closed ? "reopened" : "synchronize",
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
  repos.sort((a, b) => a.full.localeCompare(b.full));
  const cursor = Math.max(0, Number(await env.LEDGER.get(CURSOR)) || 0) % Math.max(1, repos.length);
  const take = Math.min(REPOS_PER_TICK, repos.length);
  const batch = Array.from({ length: take }, (_, i) => repos[(cursor + i) % repos.length]);
  summary.complete = take === repos.length;

  for (const repo of batch) {
    summary.repos += 1;
    let pulls;
    try {
      pulls = await effects.openPulls(repo.full);
    } catch (e) {
      summary.errors.push(`${repo.full}: ${String(e?.message ?? e).slice(0, 120)}`);
      continue;
    }
    for (const pull of pulls) {
      summary.prs += 1;
      const sha = pull.head?.sha;
      if (!/^[0-9a-f]{40}$/.test(String(sha)) || pull.draft) { summary.skipped += 1; continue; }
      if (summary.replayed.length >= MAX_REPLAYS) { summary.complete = false; continue; }
      let seen;
      try {
        seen = await ask(prKey(repo.full, pull.number), { op: "peek" });
      } catch (e) {
        summary.errors.push(`${repo.full}#${pull.number}: ${String(e?.message ?? e).slice(0, 120)}`);
        continue;
      }
      // Reviewed, attempted, paused or already on its way: nothing is lost.
      if (seen.paused || (seen.busy && !seen.closed) || sha === seen.reviewed || sha === seen.attempted) { summary.skipped += 1; continue; }
      try {
        await ask(prKey(repo.full, pull.number), {
          op: "event",
          delivery: `sweep:${repo.full}#${pull.number}:${sha}:${Math.floor(started / SIX_HOURS)}`,
          ev: replayEvent(repo, pull, env.OWNER_ID, seen.closed),
        });
        summary.replayed.push(`${repo.full}#${pull.number}@${sha.slice(0, 7)}`);
      } catch (e) {
        summary.errors.push(`${repo.full}#${pull.number}: ${String(e?.message ?? e).slice(0, 120)}`);
      }
    }
  }
  await env.LEDGER.put(CURSOR, String((cursor + take) % Math.max(1, repos.length)));
  await save(env, summary);
  log({ ev: "sweep", repos: summary.repos, prs: summary.prs, replayed: summary.replayed.length, errors: summary.errors.length, complete: summary.complete });
  return summary;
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
  } catch {
    return null;
  }
}
