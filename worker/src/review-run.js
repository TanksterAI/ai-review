// The Worker's own review of a pull request (PR C, TAN-278): full coverage,
// run in the PR's Durable Object alarm instead of on a runner.
//
// Why here: a review that makes many model calls takes minutes, and a runner
// holding one HTTP request open for it is cut off at about 64 s (TAN-278). A
// Durable Object alarm may run for 15 minutes with 30 s of CPU, and it can
// arm itself again at once, so a review of any size is done in steps, each
// one inside Workers Free's 50 subrequests per invocation:
//
//   pr       read the pull request (open? head commit? already reviewed?)
//   files    list its files, 10 pages a step (GitHub lists 3,000 at most)
//   content  for files GitHub sends without a patch (very large diffs), fetch
//            the old and new text and work the diff out (linediff.js)
//   plan     cut the whole diff into batches (coverage.js): nothing is left
//            out for size
//   draft    draft up to DRAFT_PARALLEL batches a step, each with the whole
//            chain of free models, rotated so batches running together use
//            different free quotas; Claude on the plan's credit is last
//   verify   ground and verify one batch a step (every finding, TAN-299)
//   post     one review for the whole pull request, only when it has
//            findings: "Changes requested", as CodeRabbit's Automatic
//            Approvals do. A clean review posts no review.
//   threads  the App's own open threads (and findings it could only list in
//            a review's body) from earlier commits: those the new commits
//            addressed are marked "Addressed in commit …" and resolved
//            (addressed.js)
//   summary  the one summary comment, edited in place, and the commit status.
//            The PR's object then decides whether to approve (pr-state.js).
//
// Nothing waits while any provider can work. A batch waits only when every
// drafter (or every verifier) is out of quota, and then only until the first
// one resets; the commit status says so meanwhile. The commit status
// (STATUS_CONTEXT) is success only when every reviewable file was covered.
//
// State lives in the Durable Object's storage under run:<job id>, so a step
// that fails (the alarm throws and is retried) repeats only itself.

import { UNKNOWN_RESOLVER } from "./effects.js";
import { checkCoverage, coverageLine } from "./sentry-coverage.js";
import { MAX_CALLER_SYMBOLS, MAX_CONTEXT_FILES, MAX_CONTEXT_FILE_CHARS, MAX_GUIDE_FILES, MAX_TESTS, GUIDE_FILE_CHARS, batchContext, callerHits, changedSymbols, contextLine, indexTests, isSecretPath, parseTree, pickGuidelines, redact, ruleScope, shieldFile, shieldPatch, shieldSecrets, testsFor } from "./context.js";
import { batchPrepared, coverageOf, onlyHidden, planReview, prLimitReason, skipReason, trimLongLines } from "./coverage.js";
import { unifiedDiff } from "./linediff.js";
import { createSerial, nextUtcMidnight, utcDay } from "./budget.js";
import { createProviders, draftChain } from "./providers.js";
import { draftWithChain } from "./draft.js";
import { groundFindings } from "./grounding.js";
import { applyVerdicts, verifyFindings } from "./verify.js";
import { SEVERITIES, buildPrompt, classifyFindings, codeSpan, placeComments, priority, renderReview, titleLine } from "./review.js";
import { ADDRESSED_MARK, addressedNote, findingIdOf, judgeAddressed, nearHunks, nitpickFinding, severeFinding } from "./addressed.js";
import { MAX_POSTED, POSTED, keyOf, postedMeta } from "./resolution.js";
import { isRefusal } from "./effects.js";
import { DEFAULT_SLUG } from "./webhook.js";
import { createMemory, searchTerms } from "./memory.js";
import { buildContext, cleanBody, renderContext } from "./conversation.js";
import { CENTRAL_FILE, CENTRAL_REPO, CONFIG_FILE, CONFIG_MAX_BYTES, configurationLine, parseConfigText, resolveSettings } from "./repo-config.js";
import { readCentral, recordSettings } from "./settings-state.js";

// KV key of the drafters the nightly evaluation demoted (eval-run.js writes it).
// Kept here so the review path does not import the evaluation.
const DEMOTED_KEY = "eval:demoted";

// A run's data (files, plan, batches) is under run:<id>:…; its small record
// under runmeta:<id>, so finding the run in progress never loads its data.
export const RUN = "run:";
export const RUN_META = "runmeta:";
export const STATUS_CONTEXT = "Tankster AI Review";
// Subrequests one step may make: Workers Free allows 50 an invocation.
export const STEP_SUBREQUESTS = 45;
const PAGES_PER_STEP = 10;
const MAX_PAGES = 30;
const CONTENTS_PER_STEP = 6;
// At most six connections may be open at once in an invocation.
export const DRAFT_PARALLEL = 4;
// A batch or a file tried this many times without an answer is given up, and
// counted as not covered.
const MAX_TRIES = 3;
export const MAX_RUN_LIFE_MS = 3 * 24 * 3600_000;
// How long the required status may pass while every drafter is out and nothing
// has been reviewed (Rishi, 7 Dec: an hour, then pending until a model is back).
export const OUTAGE_PASS_MS = 60 * 60_000;
export const MAX_FETCH_BYTES = 5 * 1024 * 1024;
// Patches are stored in pieces: a Durable Object value is bounded.
const PIECE = 512 * 1024;
const BINARY_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|icns|tiff?|psd|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar|war|class|so|dylib|dll|exe|bin|o|a|wasm|woff2?|ttf|otf|eot|mp3|mp4|m4a|mov|avi|mkv|webm|ogg|wav|flac|sqlite|db)$/i;

class Gone extends Error {}

function randomTag() {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const passes = (n) => `${n} pass${n === 1 ? "" : "es"}`;

// --- storage helpers ---------------------------------------------------------

const metaKey = (id) => `${RUN_META}${id}`;
const fileKey = (id, i) => `${RUN}${id}:file:${String(i).padStart(5, "0")}`;
const prFilesKey = (id) => `${RUN}${id}:prfiles`;
const pieceKey = (id, i, k) => `${fileKey(id, i)}:p${k}`;
const batchKey = (id, i) => `${RUN}${id}:batch:${String(i).padStart(4, "0")}`;
const planKey = (id) => `${RUN}${id}:plan`;
const conversationKey = (id) => `${RUN}${id}:conversation`;
// Kept by the PR's object across runs: the summary comment's id, and the
// findings a review could only list in its body (they have no thread).
export const SUMMARY_KEY = "summaryComment";
// The summary comment's text as the last review wrote it, and the approval
// notice the latest decision added to it (pr-state.js decide).
export const SUMMARY_BASE = "summaryBase";
export const SUMMARY_NOTICE = "summaryNotice";
// The approval notice goes just under the heading, as CodeRabbit's does.
export function withNotice(base, notice) {
  const text = String(base ?? "");
  if (!notice) return text;
  const at = text.indexOf("\n");
  return at < 0 ? `${text}\n\n${notice}` : `${text.slice(0, at)}\n\n${notice}${text.slice(at)}`;
}
// One key a finding (OPEN_FINDINGS + its id), so none is ever dropped for
// space: each stays until it is addressed or cleared.
export const OPEN_FINDINGS = "openfinding:";
// One key a thread, so no mark or acceptance is ever evicted to make room.
// A thread a person reopened by hand (pr-state.js) keeps its mark (REOPENED +
// thread id → mark number) until someone with write access resolves it or the
// PR merges: the reviewer never resolves it again; it is that person's to close.
export const REOPENED = "reopened:";
// A thread resolved by someone without write access that a later review
// found fixed, or that a writer's resolve/approve vouched for (ACCEPTED +
// thread id): it no longer holds back approval (pr-state.js decide). It is
// kept until the thread is reopened or the PR merges.
// Posted inline findings, by base id and line (resolution.js keyOf), with their drafter, verifiers and severity (resolution.js counts
// them when the PR merges). The first post keeps its drafter: a full review
// that posts the same finding again changes nothing, and never takes the
// credit. At most MAX_POSTED a PR, counting new findings only.
export async function keepPosted(storage, comments, inline) {
  const byId = new Map(inline.map((f) => [f.id, f]));
  const have = new Set((await storage.list({ prefix: POSTED })).keys());
  const entries = new Map();
  for (const c of comments) {
    const id = findingIdOf(c.body);
    const f = id && byId.get(id);
    const key = f && `${POSTED}${keyOf(id, f.line)}`;
    if (!key || have.has(key) || entries.has(key) || have.size + entries.size >= MAX_POSTED) continue;
    // Shown unverified: no checker passed it, whoever was asked.
    entries.set(key, postedMeta(f.unverified ? { ...f, verifiedBy: [] } : f));
  }
  const list = [...entries];
  for (let i = 0; i < list.length; i += 128) await storage.put(Object.fromEntries(list.slice(i, i + 128)));
  return list.length;
}

export const ACCEPTED = "accepted:";
export async function reopenMark(storage, threadId) {
  return threadId ? storage.get(`${REOPENED}${threadId}`) : undefined;
}
async function idsUnder(storage, prefix) {
  return new Set([...(await storage.list({ prefix })).keys()].map((k) => k.slice(prefix.length)));
}
export const reopenedSet = (storage) => idsUnder(storage, REOPENED);
export const acceptedSet = (storage) => idsUnder(storage, ACCEPTED);
export async function acceptThreads(storage, ids) {
  for (let i = 0; i < ids.length; i += 128) await storage.put(Object.fromEntries(ids.slice(i, i + 128).map((id) => [`${ACCEPTED}${id}`, true])));
}
// The App's threads GitHub would not let it resolve (it needs Contents:
// write) after a review found them fixed or a writer vouched for them
// (LEFT_OPEN + thread id, with ACCEPTED). Only this mark lets a thread that
// is still unresolved on GitHub stop holding back approval: an acceptance
// recorded while a thread was resolved never does, so a reopen whose webhook
// was lost still blocks. Cleared with the acceptance, on a reopen or merge.
export const LEFT_OPEN = "leftopen:";
// The head a thread was last told "still there" at: one such reply per head.
export const STILL_TOLD = "stilltold:";
export const leftOpenSet = (storage) => idsUnder(storage, LEFT_OPEN);
export async function leaveOpen(storage, ids) {
  for (let i = 0; i < ids.length; i += 64) await storage.put(Object.fromEntries(ids.slice(i, i + 64).flatMap((id) => [[`${ACCEPTED}${id}`, true], [`${LEFT_OPEN}${id}`, true]])));
}
export async function clearPrefix(storage, prefix) {
  const keys = [...(await storage.list({ prefix })).keys()];
  for (let i = 0; i < keys.length; i += 128) await storage.delete(keys.slice(i, i + 128));
}
const threadsKey = (id) => `${RUN}${id}:threads`;
const summaryKey = (id) => `${RUN}${id}:summary`;
// GitHub calls one threads step may make (each counts as a subrequest).
const COMPARES_PER_STEP = 6;
const COMMITS_SHOWN = 20;
const APPLIES_PER_STEP = 10;
const JUDGE_CHARS = 50_000;
// A moved file's new patch shown whole to the judge: past this, a person decides.
const MOVED_PATCH_CHARS = 30_000;
// Lockfiles by exact name.
const KNOWN_LOCKFILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|Gemfile\.lock|poetry\.lock|Pipfile\.lock|uv\.lock|composer\.lock|packages\.lock\.json|gradle\.lockfile|go\.sum)$/;
// A secrets file under either name: a rename from .env still carries its lines.
const secretFile = (y) => isSecretPath(y.filename) || (Boolean(y.previous_filename) && isSecretPath(y.previous_filename));
// Where a removed file's code may have gone, when GitHub listed it as
// removed. A wrong "gone" closes a still-real finding as fixed, and no line
// match can prove code gone (a formatter run, renamed variables or a JS-to-TS
// move change every line). So "gone" needs the one proof there is: nothing
// else in the comparison adds any text. Otherwise every file that adds text is
// where it may have gone, all of them sent to the judge (those holding its
// lines first, most first); the caller leaves it open for a person when they
// are too long to show whole.
// Returns the files, null when gone, undefined when it cannot be told (the
// removed file's patch not sent, a changed text file without its patch, or a
// comparison cut at 300 files).
export function movedTo(removed, files) {
  const norm = (l) => l.slice(1).replace(/\s+/g, " ").trim();
  // GitHub's per-file patch has no file headers: every - or + line is content.
  const linesOf = (patch, sign) => new Set(String(patch).split("\n").filter((l) => l.startsWith(sign)).map(norm).filter((l) => l.length >= 8));
  const gone = typeof removed.patch === "string" ? linesOf(removed.patch, "-") : new Set();
  // An existing lockfile a dependency bump or a merge from main changed is no
  // place the code went, or every removed file's finding would stay open for
  // good; but code put in one can still run (require("./yarn.lock")). So it is
  // set aside only when its patch is shown and adds none of the removed lines.
  // Only known names, and only modified: a new file named like a lockfile
  // (helpers.lock) could hold anything. Without its patch, or without the
  // removed file's, it is not known. A shared line keeps it a candidate; none
  // does not prove the code absent (short or edited lines escape the match).
  const bump = (y) => typeof removed.patch === "string" && y.status === "modified" && KNOWN_LOCKFILE.test(y.filename) && typeof y.patch === "string" && ![...linesOf(y.patch, "+")].some((l) => gone.has(l));
  const others = files.filter((y) => y !== removed && y.status !== "removed" && !bump(y));
  // A file sent without its patch hides nothing only when it is a pure rename
  // (no line changed) or a known binary type. Any other no-patch file may be
  // text git diffs as binary (UTF-16, a NUL byte, a -diff attribute), which
  // GitHub reports with additions 0, so it could hold the moved code.
  const opaque = (y) => typeof y.patch !== "string" && !(y.status === "renamed" && Number(y.changes) === 0) && !(Number(y.additions) === 0 && BINARY_EXT.test(y.filename));
  if (files.length >= 300 || others.some(opaque)) return undefined;
  const adds = others.filter((y) => typeof y.patch === "string" && y.patch.split("\n").some((l) => l.startsWith("+") && l.slice(1).trim()));
  if (!adds.length) return null;
  if (typeof removed.patch !== "string") return undefined;
  const hits = new Map(adds.map((y) => {
    const there = linesOf(y.patch, "+");
    let n = 0;
    for (const l of gone) if (there.has(l)) n++;
    return [y, n];
  }));
  return [...hits.entries()].sort((a, b) => b[1] - a[1] || a[0].patch.length - b[0].patch.length).map(([y]) => y);
}
// A commit reviewed at full coverage. Not the single-prompt paths' done: key.
// The base branch is part of the mark: a retarget leaves the head the same but
// the diff (and so what was reviewed) different.
export const doneKeyOf = (run) => `donefull:${run.repo.full}#${run.pr}@${run.headSha}${run.baseRef ? `~${run.baseRef}` : ""}`;

// A file's record holds its patch's length, never the patch: the patch is in
// pieces of its own, so the plan can choose what fits the pull request's
// limit before it loads any text.
const META_FIELDS = ["filename", "status", "additions", "deletions", "sha", "previous_filename", "patch_omitted", "synthetic", "unfetched", "binary", "checked", "contentTries", "minified", "hiddenAdded", "hiddenLines", "withheld"];

async function putFile(storage, id, i, file, batchChars) {
  // Shielded before anything is stored: a secrets file's patch is never kept.
  const f = shieldFile(file);
  const rec = {};
  for (const k of META_FIELDS) if (f[k] !== undefined) rec[k] = f[k];
  // Long lines are cut before anything is stored or counted (coverage.js).
  let patch = typeof f.patch === "string" ? f.patch : null;
  if (patch !== null) {
    // What was cut is recorded, added to what an earlier cut recorded.
    const t = trimLongLines(patch, batchChars);
    patch = t.patch;
    rec.hiddenAdded = (Number(f.hiddenAdded) || 0) + t.hidden;
    rec.hiddenLines = [...(Array.isArray(f.hiddenLines) ? f.hiddenLines : []), ...t.hiddenLines];
    rec.allHidden = onlyHidden(t, rec.hiddenAdded);
  }
  rec.patchLen = patch === null ? -1 : patch.length;
  if (patch !== null) {
    let n = 1;
    for (let k = patch.indexOf("\n"); k >= 0; k = patch.indexOf("\n", k + 1)) n++;
    rec.patchLines = n;
  }
  rec.pieces = patch === null ? 0 : Math.max(1, Math.ceil(patch.length / PIECE));
  for (let k = 0; k < rec.pieces; k++) await storage.put(pieceKey(id, i, k), patch.slice(k * PIECE, (k + 1) * PIECE));
  await storage.put(fileKey(id, i), rec);
}

const getMeta = (storage, id, i) => storage.get(fileKey(id, i));

// What a patch costs of the pull request's limit once annotated: every line
// gains its number (about 8 characters), and each part a header.
export const ANNOTATION_PER_LINE = 8;
const costOf = (len, lines) => len + ANNOTATION_PER_LINE * lines + 200;
// A file whose added lines are all too long to show is minified or
// generated data (coverage.js): it never counts against the limit.

async function getFile(storage, id, i) {
  const rec = await getMeta(storage, id, i);
  if (!rec) return rec;
  const { pieces, patchLen, patchLines: _n, allHidden: _h, ...f } = rec;
  if (patchLen < 0) return f;
  const parts = [];
  for (let k = 0; k < pieces; k++) parts.push(await storage.get(pieceKey(id, i, k)));
  return { ...f, patch: parts.join("") };
}

/** Deletes everything a run stored. */
export async function dropRun(storage, id) {
  const keys = [metaKey(id), ...(await storage.list({ prefix: `${RUN}${id}:` })).keys()];
  for (let i = 0; i < keys.length; i += 128) await storage.delete(keys.slice(i, i + 128));
}

/** The run in progress, if any. One per pull request at a time. */
export async function activeRun(storage) {
  for (const v of (await storage.list({ prefix: RUN_META })).values()) if (v && v.stage !== "done") return v;
  return null;
}

/** Starts a run for a job: the alarm takes it from there. */
export async function startRun(storage, job, now) {
  const run = {
    id: job.id, repo: job.repo, pr: job.pr, since: job.since ?? null, full: Boolean(job.full),
    requestedBy: job.requestedBy ?? null, force: Boolean(job.requestedBy) || Boolean(job.force),
    stage: "pr", createdAt: now, page: 1, files: 0, tries: 0, waitUntil: 0,
    spend: { neurons: 0, usd: 0 }, drafters: {}, statusOk: null,
  };
  await storage.put(metaKey(job.id), run);
  return run;
}

// --- one step ------------------------------------------------------------------

/**
 * Runs one step of a run. ctx: {storage, env, cfg, fx, deps: {now, sleep,
 * fetch, log}, again, onDone(run, {reviewedSha, posted})}. Returns when the
 * next step is due (epoch ms; now for at once), or null once the run is over.
 */
export async function stepRun(ctx, id) {
  const { storage, deps } = ctx;
  const run = await storage.get(metaKey(id));
  if (!run || run.stage === "done") return null;
  if (run.waitUntil > deps.now()) return run.waitUntil;
  // However long it waits for providers, a run is given up after three days.
  if (deps.now() - run.createdAt > MAX_RUN_LIFE_MS) {
    return finish(ctx, run, (r) => storage.put(metaKey(id), r), { state: "error", description: "The review waited three days for a model provider and stopped. Comment \"review\" to try again.", gaveUp: true });
  }
  // Subrequests left in this invocation: the model calls and their ledgers.
  const budget = { left: STEP_SUBREQUESTS };
  const counted = countSubrequests(ctx, budget);
  // A run deleted while this step waited on a model (the PR was closed) is
  // not written back: the step stops, and what it wrote is cleaned up.
  const save = async (r) => {
    if (!(await storage.get(metaKey(id)))) throw new Gone();
    await storage.put(metaKey(id), r);
  };
  // Failures are counted in a row, and an attempt is counted before it runs:
  // a step killed outright (out of memory, out of CPU) throws nothing, but it
  // still counts. A step that succeeds starts the count again.
  const failedBefore = run.tries ?? 0;
  if (failedBefore >= MAX_TRIES * 2) {
    return finish(ctx, run, (r) => storage.put(metaKey(id), r), { state: "error", description: `The review stopped: its ${run.stage} step kept failing. Comment "review" to run it again.`, gaveUp: true });
  }
  await storage.put(metaKey(id), { ...run, tries: failedBefore + 1 });
  run.tries = 0;
  try {
    if (run.stage === "pr") return await stagePr(counted, run, save);
    if (run.stage === "files") return await stageFiles(counted, run, save);
    if (run.stage === "content") return await stageContent(counted, run, save);
    if (run.stage === "conversation") return await stageConversation(counted, run, save);
    if (run.stage === "settings") return await stageSettings(counted, run, save);
    if (run.stage === "plan") return await stagePlan(counted, run, save);
    if (run.stage === "context") return await stageContext(counted, run, save);
    if (run.stage === "draft") return await stageDraft(counted, run, save);
    if (run.stage === "verify") return await stageVerify(counted, run, save);
    if (run.stage === "post") return await stagePost(counted, run, save);
    if (run.stage === "threads") return await stageThreads(counted, run, save);
    if (run.stage === "sentry") return await stageSentry(counted, run, save);
    if (run.stage === "summary") return await stageSummary(counted, run, save);
  } catch (e) {
    if (e instanceof Gone) {
      await dropRun(storage, id);
      return null;
    }
    // A step that throws is tried again, a few times, then the run is given up.
    run.tries = failedBefore + 1;
    deps.log?.({ ev: "run_step_failed", stage: run.stage, tries: run.tries, error: String(e?.message ?? e).slice(0, 200) });
    try {
      if (run.tries >= MAX_TRIES * 2) return await finish(counted, run, save, { state: "error", description: `The review stopped: its ${run.stage} step kept failing. Comment "review" to run it again.`, gaveUp: true });
      await save(run);
    } catch (e2) {
      if (!(e2 instanceof Gone)) throw e2;
      await dropRun(storage, id);
      return null;
    }
    return deps.now() + 30_000 * run.tries;
  }
  return null;
}

// KV and model calls (deps.fetch) count against the step's subrequests.
export function countSubrequests(ctx, budget) {
  const kv = ctx.env.LEDGER;
  const LEDGER = kv && {
    async get(...a) { budget.left--; return kv.get(...a); },
    async put(...a) { budget.left--; return kv.put(...a); },
    async delete(...a) { budget.left--; return kv.delete(...a); },
  };
  const fetch = (...a) => { budget.left--; return ctx.deps.fetch(...a); };
  // Workers AI goes through its binding: a subrequest too.
  const AI = ctx.env.AI && { run: (...a) => { budget.left--; return ctx.env.AI.run(...a); } };
  return { ...ctx, budget, env: { ...ctx.env, ...(LEDGER ? { LEDGER } : {}), ...(AI ? { AI } : {}) }, deps: { ...ctx.deps, fetch, serial: createSerial() } };
}

async function status(ctx, run, state, description) {
  // lastStatusOk: whether the latest write landed, so a run that ends after
  // holding the neutral "delayed" success can put the commit back to pending.
  if (!run.headSha || run.statusOk === false) { run.lastStatusOk = false; return; }
  try {
    const ok = await ctx.fx.setStatus(run.repo.full, run.headSha, state, description);
    run.lastStatusOk = ok !== false;
    if (ok === false && run.statusOk !== false) {
      run.statusOk = false;
      ctx.deps.log?.({ ev: "status_unavailable", reason: "the App lacks statuses:write" });
    } else if (ok) run.statusOk = true;
  } catch (e) {
    run.lastStatusOk = false;
    ctx.deps.log?.({ ev: "status_failed", error: String(e?.message ?? e).slice(0, 120) });
  }
}

// Who drafted a finished run's batches, read from the batches themselves:
// run.drafters is saved apart from them, so a stop between the two writes
// could lose a model. null (unknown) when a drafted batch has no drafter
// recorded, or the run drafted nothing because the commit was already reviewed.
export async function draftersOfRun(storage, run) {
  if (run.duplicate) return null;
  if (!Number.isInteger(run.batches) || run.batches <= 0) return [];
  const ids = new Set();
  for (let i = 0; i < run.batches; i++) {
    const b = await storage.get(batchKey(run.id, i));
    if (!b || b.status === "pending" || b.status === "failed") continue;
    if (typeof b.drafter?.id !== "string") return null;
    ids.add(b.drafter.id);
  }
  return [...ids];
}

async function finish(ctx, run, save, { state, description, posted = false, gaveUp = false, reviewedSha = null }) {
  // A run given up after its post step has already marked the commit done:
  // the next review would find the mark and skip as a duplicate, so the
  // threads and summary it never finished would stay unfinished. The mark goes.
  // A KV failure here must not stop the run from ending: a run that cannot
  // finish posts no status and holds every other job on the PR. Logged; the
  // mark then lasts until its expiry, and a `full review` still runs in full.
  if (gaveUp && run.headSha && ctx.env.LEDGER) {
    try {
      await ctx.env.LEDGER.delete(doneKeyOf(run));
    } catch (e) {
      ctx.deps.log?.({ ev: "done_mark_kept", error: String(e?.message ?? e).slice(0, 160) });
    }
  }
  if (state) await status(ctx, run, state, description);
  // Before the run is marked done (a done run is not picked up again): any
  // follow-up the gate needs, such as resetting a held success, is handed over.
  if (reviewedSha) run.drafterIds = await draftersOfRun(ctx.storage, run);
  await ctx.beforeDone?.(run, { reviewedSha, state });
  run.stage = "done";
  run.outcome = { state, posted, gaveUp };
  await save(run);
  await ctx.onDone?.(run, { reviewedSha, posted, gaveUp, description });
  return null;
}

// --- stages --------------------------------------------------------------------

async function stagePr(ctx, run, save) {
  const pr = await ctx.fx.pullRequest(run.repo.full, run.pr);
  if (pr?.state !== "open") return finish(ctx, run, save, {});
  run.headSha = pr.head.sha;
  run.baseSha = pr.base.sha;
  run.baseRef = typeof pr.base?.ref === "string" ? pr.base.ref.slice(0, 255) : "";
  run.title = String(pr.title ?? "").slice(0, 300);
  run.body = String(pr.body ?? "").slice(0, 3000);
  run.changedFiles = Number(pr.changed_files) || 0;
  // Only a full-coverage review's own mark counts: the single-prompt paths
  // (v1, REVIEW_MODE=runner) mark commits done: too, but read at most 90,000
  // characters of them.
  if (!run.force && (await ctx.env.LEDGER?.get(doneKeyOf(run)))) {
    ctx.deps.log?.({ ev: "run_duplicate", repository: run.repo.full, pr: run.pr });
    // Nothing was drafted in this run: who drafted that earlier review is
    // not known here, so it vouches for nothing (pr-state.js, trust).
    run.duplicate = true;
    return finish(ctx, run, save, { state: "success", description: "This commit was already reviewed at 100% coverage.", reviewedSha: run.headSha });
  }
  await status(ctx, run, "pending", "Reviewing every changed file…");
  // Incremental when the last reviewed commit is still behind the head (no
  // force-push since), and the comparison lists every file it changed.
  if (run.since && run.since !== run.headSha && !run.full) {
    try {
      const cmp = await ctx.fx.compare(run.repo.full, run.since, run.headSha);
      const files = Array.isArray(cmp?.files) ? cmp.files : [];
      if (cmp?.status === "ahead" && files.length < 300) {
        for (const [i, f] of files.entries()) await putFile(ctx.storage, run.id, i, f, ctx.cfg.batchChars);
        run.files = files.length;
        run.mergeBase = run.since;
        // The commits this review covers, shown in its summary (the last 20).
        const cs = Array.isArray(cmp.commits) ? cmp.commits : [];
        run.commitCount = Number.isSafeInteger(cmp.total_commits) ? cmp.total_commits : cs.length;
        run.commits = cs.slice(-COMMITS_SHOWN).map((c) => ({ sha: String(c?.sha ?? ""), subject: String(c?.commit?.message ?? "").split("\n")[0] }));
        run.stage = "content";
        await save(run);
        return ctx.deps.now();
      }
    } catch (e) {
      if (e.status !== 404) throw e;
    }
  }
  run.since = null;
  run.stage = "files";
  await save(run);
  return ctx.deps.now();
}

async function stageFiles(ctx, run, save) {
  for (let n = 0; n < PAGES_PER_STEP; n++) {
    const page = await ctx.fx.listFiles(run.repo.full, run.pr, run.page);
    const list = Array.isArray(page) ? page : [];
    for (const f of list) await putFile(ctx.storage, run.id, run.files++, f, ctx.cfg.batchChars);
    run.page++;
    if (list.length < 100 || run.page > MAX_PAGES) {
      run.stage = "content";
      break;
    }
  }
  await save(run);
  return ctx.deps.now();
}

const NUL = (bytes) => bytes.subarray(0, 8000).includes(0);

// Files GitHub sent without a patch: their diff, worked out from both sides.
async function stageContent(ctx, run, save) {
  // The diff characters already in hand (GitHub's own patches), so files
  // without a patch are fetched only while they can still fit the limit.
  if (run.patchChars === undefined) {
    run.patchChars = 0;
    for (let i = 0; i < run.files; i++) {
      const m = await getMeta(ctx.storage, run.id, i);
      if (m && m.patchLen > 0 && !skipReason(m) && !m.allHidden) run.patchChars += costOf(m.patchLen, m.patchLines ?? 0);
    }
  }
  if (!run.mergeBase) {
    const cmp = await ctx.fx.compare(run.repo.full, run.baseSha, run.headSha);
    run.mergeBase = cmp?.merge_base_commit?.sha ?? run.baseSha;
  }
  let done = 0;
  for (let i = run.contentAt ?? 0; i < run.files; i++) {
    const f = await getFile(ctx.storage, run.id, i);
    run.contentAt = i;
    const needs = f && typeof f.patch !== "string" && f.withheld === undefined && !skipReason(f) && !BINARY_EXT.test(f.filename) && f.status !== "removed" && !f.checked;
    if (!needs) continue;
    if (done >= CONTENTS_PER_STEP) { await save(run); return ctx.deps.now(); }
    done++;
    // Both sides are always fetched and diffed: only the added lines can say
    // whether a file is minified data (not reviewable, not counted), and a
    // long unchanged line is cut by trimLongLines, never taken for the file.
    const left = ctx.cfg.maxPrChars - run.patchChars;
    try {
      // The limit goes with the read, so a blob over it is cut off as it arrives and never held whole in memory (a tooLarge result stands for it).
      const head = f.sha ? await ctx.fx.blob(run.repo.full, f.sha, { maxBytes: MAX_FETCH_BYTES }) : null;
      const oldPath = f.previous_filename ?? f.filename;
      const baseSha = f.status === "added" ? null : await ctx.fx.fileSha(run.repo.full, oldPath, run.mergeBase);
      const base = baseSha ? await ctx.fx.blob(run.repo.full, baseSha, { maxBytes: MAX_FETCH_BYTES }) : null;
      if (!head) f.unfetched = "its new text could not be fetched";
      else if (head.tooLarge || base?.tooLarge || head.bytes.length > MAX_FETCH_BYTES || (base?.bytes.length ?? 0) > MAX_FETCH_BYTES) f.unfetched = `it is over the reviewer's limit of ${MAX_FETCH_BYTES / 1024 / 1024} MB a file`;
      else if (NUL(head.bytes) || (base && NUL(base.bytes))) f.binary = true;
      else {
        const dec = new TextDecoder();
        let patch = "";
        try {
          patch = unifiedDiff(base ? dec.decode(base.bytes) : "", dec.decode(head.bytes));
        } catch {
          f.unfetched = "its diff could not be worked out";
        }
        const t = patch ? trimLongLines(patch, ctx.cfg.batchChars) : null;
        const lines = t ? t.patch.split("\n").length : 0;
        // Every added line minified or generated: named as such, never kept or counted.
        if (t && onlyHidden(t, t.hidden)) f.minified = true;
        else if (t && costOf(t.patch.length, lines) > left) f.unfetched = prLimitReason(ctx.cfg.maxPrChars);
        else if (t) { f.patch = t.patch; f.hiddenAdded = t.hidden; f.hiddenLines = t.hiddenLines; f.synthetic = true; run.patchChars += costOf(t.patch.length, lines); }
      }
      f.checked = true;
    } catch (e) {
      f.contentTries = (f.contentTries ?? 0) + 1;
      if (f.contentTries < MAX_TRIES) { await putFile(ctx.storage, run.id, i, f, ctx.cfg.batchChars); await save(run); return ctx.deps.now() + 10_000; }
      f.unfetched = "its text could not be fetched";
      f.checked = true;
    }
    await putFile(ctx.storage, run.id, i, f, ctx.cfg.batchChars);
  }
  // Reading the conversation and the checks comes first when this deployment
  // can (older fakes and the runner paths cannot, and go straight on).
  run.stage = ctx.cfg.conversationMode !== "off" && typeof ctx.fx.conversation === "function" ? "conversation" : "settings";
  await save(run);
  return ctx.deps.now();
}

// What others have said on the pull request, and what its checks report, read
// once per run and kept bounded for the drafting and verifying steps. A read
// that fails never fails the review: it goes on without, and says so.
async function stageConversation(ctx, run, save) {
  const login = `${ctx.slug ?? DEFAULT_SLUG}[bot]`;
  // What the maintainers taught it about this repository comes from its own
  // store, so it is applied even when reading GitHub fails: never fatal.
  let lessons = [];
  try {
    const paths = [];
    for (let i = 0; i < Math.min(run.files ?? 0, 40); i++) { const m = await getMeta(ctx.storage, run.id, i); if (m?.path) paths.push(m.path); }
    lessons = (await createMemory(ctx.env.MEMORY)?.relevant({ repo: run.repo.full, terms: searchTerms(run.title, paths.join(" "), run.body), limit: 8 })) ?? [];
  } catch (e) {
    ctx.deps.log?.({ ev: "lessons_failed", error: String(e?.message ?? e).slice(0, 160) });
  }
  try {
    const [conv, ci] = await Promise.all([
      ctx.fx.conversation(run.repo.full, run.pr),
      typeof ctx.fx.ciState === "function" ? ctx.fx.ciState(run.repo.full, run.headSha).catch(() => ({ checks: [], statuses: [], runs: [], missing: ["checks and workflows"] })) : null,
    ]);
    const built = buildContext({ conv, ci, lessons, ourLogin: login });
    const { stats } = renderContext(built, { tag: "x", max: ctx.cfg.conversationChars });
    await ctx.storage.put(conversationKey(run.id), built);
    run.conversation = { ...stats, partial: Boolean(conv?.moreThreads) || Boolean(conv?.moreTalk) || Boolean(ci?.truncated) || Boolean(ci?.missing?.length), missing: ci?.missing ?? [] };
  } catch (e) {
    ctx.deps.log?.({ ev: "conversation_failed", error: String(e?.message ?? e).slice(0, 160) });
    run.conversation = { failed: true };
    if (lessons.length) {
      try {
        const built = buildContext({ lessons, ourLogin: login });
        const { stats } = renderContext(built, { tag: "x", max: ctx.cfg.conversationChars });
        await ctx.storage.put(conversationKey(run.id), built);
        run.conversation = { ...stats, failed: true };
      } catch { /* the review goes on without */ }
    }
  }
  run.stage = "settings";
  await save(run);
  return ctx.deps.now();
}

// The repository's settings (repo-config.js), read once per run: its own
// .ai-review.yml at the pull request's BASE commit, and, when the repository has
// none (or its file says `inheritance: true`), the organisation's central file on
// the default branch of TanksterAI/.github. Nothing is read from the head. A read
// that fails is a warning in the review and the next layer applies: a settings file
// can change how a review is worded and placed, never whether it is made.
async function stageSettings(ctx, run, save) {
  const { fx } = ctx;
  const failed = (what, e) => {
    ctx.deps.log?.({ ev: "settings_read_failed", what, error: String(e?.message ?? e).slice(0, 160) });
    return { found: false, values: {}, warnings: [`${what} could not be read this time; the next layer applies`], kinds: ["unreadable"] };
  };
  const decode = (bytes, where) => {
    try { return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }; } catch { return { warn: `${where}: it is not UTF-8 text; none of it was read` }; }
  };
  let repo = { found: false, values: {}, warnings: [] };
  const repoWhere = `\`${CONFIG_FILE}\``;
  if (run.baseSha && typeof fx.fileSha === "function" && typeof fx.blob === "function") {
    try {
      const sha = await fx.fileSha(run.repo.full, CONFIG_FILE, run.baseSha);
      const blob = sha ? await fx.blob(run.repo.full, sha, { maxBytes: CONFIG_MAX_BYTES }) : null;
      if (blob?.tooLarge || (blob && blob.size > CONFIG_MAX_BYTES)) repo = { found: true, values: {}, warnings: [`${repoWhere}: it is over ${CONFIG_MAX_BYTES} bytes, so none of it was read`] };
      else if (blob) {
        const d = decode(blob.bytes, repoWhere);
        repo = d.warn ? { found: true, values: {}, warnings: [d.warn] } : { found: true, ...parseConfigText(d.text, repoWhere) };
      }
    } catch (e) { repo = failed(repoWhere, e); }
  }
  let central = null;
  let centralOutcome = null;
  // The central file applies to a repository with no file of its own, or one that asks to inherit it.
  if ((!repo.found || repo.values.inheritance === true) && typeof fx.file === "function") {
    const where = `${CENTRAL_REPO} \`${CENTRAL_FILE}\``;
    try {
      // A short-lived copy first (settings-state.js); a stale copy stands in when GitHub cannot be asked.
      const got = await readCentral({ kv: ctx.env.LEDGER, read: (r, p) => fx.file(r, p), repo: CENTRAL_REPO, path: CENTRAL_FILE, now: ctx.deps.now() });
      centralOutcome = got.outcome;
      central = typeof got.text === "string" ? { found: true, ...parseConfigText(got.text, where, { central: true }) } : { found: false, values: {}, warnings: [], kinds: [] };
      if (got.outcome === "stale") {
        central.warnings = [...central.warnings, `${where} could not be read this time; a copy from ${Math.max(1, Math.round(got.staleMs / 60_000))} minutes ago was used`];
        central.kinds = [...central.kinds, "central_stale"];
      }
    } catch (e) { central = failed(where, e); centralOutcome = "failed"; }
  }
  const settings = resolveSettings({ repo, central, worker: ctx.cfg.profile });
  // Counts only, no text (settings-state.js, /healthz).
  await recordSettings({ kv: ctx.env.LEDGER, now: ctx.deps.now(), settings, centralOutcome });
  ctx.deps.log?.({ ev: "settings", tone: settings.from.tone ?? "none", profile: settings.from.profile, central: centralOutcome, warnings: settings.kinds.length });
  run.settings = { tone: settings.tone, profile: settings.profile, line: configurationLine(settings) };
  run.stage = "plan";
  await save(run);
  return ctx.deps.now();
}

async function stagePlan(ctx, run, save) {
  // What fits the limit is chosen from the records, in the plan's order
  // (code, tests, docs), and only those patches are loaded.
  const metas = [];
  for (let i = 0; i < run.files; i++) metas.push({ i, m: await getMeta(ctx.storage, run.id, i) });
  metas.sort((x, y) => priority(x.m.filename) - priority(y.m.filename) || x.i - y.i);
  const files = [];
  let budget = ctx.cfg.maxPrChars;
  for (const { i, m } of metas) {
    const { pieces: _p, patchLen: _l, patchLines: _n, allHidden: _h, ...rec } = m;
    if (m.patchLen > 0 && m.allHidden) { files.push({ ...rec, minified: true }); continue; }
    if (m.patchLen > 0 && !skipReason(m) && m.unfetched === undefined) {
      const cost = costOf(m.patchLen, m.patchLines ?? 0);
      if (cost > budget) { files.push({ ...rec, unfetched: prLimitReason(ctx.cfg.maxPrChars) }); continue; }
      budget -= cost;
      files.push(await getFile(ctx.storage, run.id, i));
    } else {
      files.push(rec);
    }
  }
  // The diff goes to the model providers: secrets files withheld, credentials blanked.
  const plan = planReview(shieldSecrets(files), { batchChars: ctx.cfg.batchChars, maxPrChars: ctx.cfg.maxPrChars });
  // GitHub lists 3,000 files at most: any beyond that are not covered.
  if (!run.since && run.changedFiles > run.files) {
    plan.uncovered.push({ path: `(${run.changedFiles - run.files} more files)`, reason: "GitHub lists at most 3,000 files of a pull request" });
  }
  const { batches, ...rest } = plan;
  await ctx.storage.put(planKey(run.id), { ...rest, batchCount: batches.length });
  for (const [i, parts] of batches.entries()) await ctx.storage.put(batchKey(run.id, i), { parts, status: "pending", draftTries: 0, verifyTries: 0, waitUntil: 0 });
  run.batches = batches.length;
  if (!batches.length && !plan.uncovered.length) {
    // Nothing reviewable at all: a pass. Earlier threads are still checked (a
    // commit that deletes a file can address them), then the summary.
    await ctx.storage.put(summaryKey(run.id), { summary: "No reviewable changes (deleted, binary or generated files only).", about: "", shown: 0, complete: true, none: true, since: run.since ?? null, covered: 0, reviewable: 0 });
    run.result = { complete: true, shown: 0, covered: 0, reviewable: 0, none: true };
    run.posted = { inline: 0, none: true };
    await ctx.env.LEDGER?.put(doneKeyOf(run), utcDay(ctx.deps.now()), { expirationTtl: 30 * 24 * 3600 });
    run.stage = "threads";
    await save(run);
    return ctx.deps.now();
  }
  if (!batches.length) {
    // Reviewable files, none of which could be taken: the review says so.
    run.stage = "post";
    await save(run);
    return ctx.deps.now();
  }
  const files_ = plan.files.length + plan.uncovered.length;
  await status(ctx, run, "pending", `Reviewing ${plural(files_, "file")} in ${passes(batches.length)}…`);
  // The context (guidelines, whole files, tests, callers) is read first,
  // unless it is switched off (CONTEXT=off).
  run.stage = ctx.cfg.contextChars > 0 ? "context" : "draft";
  await save(run);
  return ctx.deps.now();
}

// --- context (context.js) --------------------------------------------------------
//
// Read once per run, kept under run:<id>:ctx:, and shown beside each batch's
// diff. It is best effort: whatever GitHub will not give is named in the
// review's About block, and the review goes on without it. Reads are counted
// by hand (the effects do not go through the step's subrequest counter): at
// most CONTEXT_CALLS_PER_STEP GitHub calls a step, inside Workers Free's 50.
const CONTEXT_CALLS_PER_STEP = 36;
// And at most this long: each read has a deadline of its own (effects.js), so a GitHub that answers nothing could otherwise take a step past the alarm's wall-clock limit. What is left is read in the next step.
export const CONTEXT_STEP_MS = 5 * 60_000;
const TEST_FILE_CHARS = 8_000;
const ctxKey = (id, kind, path = "") => `${RUN}${id}:ctx:${kind}${path ? `:${path}` : ""}`;

// A request that got no answer at all (a dropped connection, a timeout), as opposed to a bug of ours: only the first is skipped as optional context. A TypeError counts only when its whole message is one a runtime gives for a failed request (fetch's own, workerd's, undici's), never when it merely mentions one of those words: "fetcher is not a function" is a bug.
const NETWORK_MESSAGE = /^(fetch failed|failed to fetch|load failed|network connection lost|the network connection was lost|networkerror when attempting to fetch resource|terminated|socket hang up|the operation (timed out|was aborted)|connection (closed|reset|refused|timed out))\.?$/i;
const noAnswer = (e) => e?.name === "AbortError" || e?.name === "TimeoutError" || (e instanceof TypeError && NETWORK_MESSAGE.test(String(e.message).trim()));
// Reads that may get no answer once each before the rest are skipped without a second try: each such first failure throws, and the step's own failure handling gives a run up after six in a row.
const MAX_FIRST_FAILURES = 3;

const decode = (b) => new TextDecoder().decode(b.bytes);
const isBinary = (b) => b.bytes.subarray(0, 8000).includes(0);

async function stageContext(ctx, run, save) {
  const { storage, fx } = ctx;
  const c = (run.context ??= { step: "tree", at: 0, notes: [], counts: { guidelines: 0, files: 0, tests: 0, callers: 0 } });
  const note = (t) => { if (c.notes.length < 6 && !c.notes.includes(t)) c.notes.push(t); };
  let calls = 0;
  const began = ctx.deps.now();
  const room = () => calls < CONTEXT_CALLS_PER_STEP && ctx.deps.now() - began < CONTEXT_STEP_MS;
  // One read that may fail without failing the review.
  const soft = async (what, f) => {
    calls++;
    try {
      return await f();
    } catch (e) {
      if (typeof e?.status === "number") {
        note(`${what} could not be read (GitHub ${e.status})`);
        return null;
      }
      // Not a lost connection: a bug of ours is never skipped as if GitHub had not answered.
      if (!noAnswer(e)) throw e;
      // No answer from GitHub at all (the connection): the first such failure throws, so the step is tried again (the step's own failure handling keeps these marks). The same read failing again is skipped, and so is every read once a few have failed (MAX_FIRST_FAILURES), so context, which is optional, never stops a review.
      const at = `${c.step}:${c.at}:${what}`;
      c.failed ??= {};
      if (c.degraded || c.failed[at] || Object.keys(c.failed).length >= MAX_FIRST_FAILURES) {
        c.degraded = true;
        note(`${what} could not be read (no answer from GitHub)`);
        return null;
      }
      c.failed[at] = true;
      throw e;
    }
  };

  if (c.step === "tree") {
    const { plan } = await loadPlan(ctx, run);
    const paths = plan.files.map((f) => f.path);
    const shaOf = new Map();
    const indexOf = new Map();
    for (let i = 0; i < run.files; i++) {
      const m = await getMeta(storage, run.id, i);
      if (m && paths.includes(m.filename)) { shaOf.set(m.filename, m.sha); indexOf.set(m.filename, i); }
    }
    const baseTree = await soft("the base commit's file list", () => fx.tree(run.repo.full, run.baseSha));
    const headTree = await soft("the file list", () => fx.tree(run.repo.full, run.headSha));
    if (baseTree?.truncated || headTree?.truncated) note("the repository is too large to list whole: some guidelines and tests may be missing");
    const baseEntries = parseTree(baseTree);
    const headEntries = parseTree(headTree);
    const sizes = new Map(headEntries.map((e) => [e.path, e.size]));
    c.guides = baseEntries.length ? pickGuidelines(baseEntries.filter((e) => !isSecretPath(e.path)), paths) : [];
    const index = indexTests(headEntries);
    c.tests = [];
    for (const p of paths) {
      for (const t of testsFor(index, p)) if (c.tests.length < MAX_TESTS && !c.tests.some((x) => x.path === t.path && x.forPath === p)) c.tests.push({ forPath: p, path: t.path, sha: t.sha });
    }
    c.files = [];
    for (const p of paths) {
      if (c.files.length >= MAX_CONTEXT_FILES) { note(`only the first ${MAX_CONTEXT_FILES} files were read whole`); break; }
      if (isSecretPath(p) || !shaOf.get(p)) continue;
      if (headEntries.length && (sizes.get(p) ?? 0) > MAX_CONTEXT_FILE_CHARS * 2) continue;
      c.files.push({ path: p, sha: shaOf.get(p) });
    }
    // The names to look for elsewhere: those the first files' patches add or
    // remove, a few in all (code search is rationed).
    c.symbols = [];
    for (const p of paths.slice(0, 30)) {
      if (c.symbols.length >= MAX_CALLER_SYMBOLS) break;
      const f = await getFile(storage, run.id, indexOf.get(p));
      for (const s of changedSymbols(f?.patch, MAX_CALLER_SYMBOLS - c.symbols.length)) c.symbols.push({ symbol: s, forPath: p });
    }
    c.step = "guides";
    c.at = 0;
  }

  if (c.step === "guides") {
    for (; c.at < c.guides.length && room(); c.at++) {
      const g = c.guides[c.at];
      const b = await soft(g.path, () => fx.blob(run.repo.full, g.sha));
      if (!b || isBinary(b)) continue;
      const text = redact(decode(b));
      await storage.put(ctxKey(run.id, "g", String(c.at)), { path: g.path, dir: g.dir, scope: g.path.startsWith(".claude/rules/") ? ruleScope(text) : [], text: text.length > GUIDE_FILE_CHARS ? `${text.slice(0, GUIDE_FILE_CHARS)}\n[cut: the file is longer]` : text });
      c.counts.guidelines++;
    }
    if (c.at >= c.guides.length) { c.step = "files"; c.at = 0; }
  }

  if (c.step === "files") {
    for (; c.at < c.files.length && room(); c.at++) {
      const f = c.files[c.at];
      // The size limit goes with the read: when the file list could not be read the size of a changed file is not known, and a blob of tens of megabytes must not be held in memory to find that out.
      const b = await soft(f.path, () => fx.blob(run.repo.full, f.sha, { maxBytes: MAX_CONTEXT_FILE_CHARS * 4 }));
      if (b?.tooLarge) { note(`${f.path} is too large to read whole`); continue; }
      if (!b || isBinary(b) || b.bytes.length > MAX_CONTEXT_FILE_CHARS * 4) continue;
      const text = redact(decode(b));
      if (text.length > MAX_CONTEXT_FILE_CHARS) { note(`${f.path} is too large to read whole`); continue; }
      await storage.put(ctxKey(run.id, "f", f.path), text);
      c.counts.files++;
    }
    if (c.at >= c.files.length) { c.step = "tests"; c.at = 0; }
  }

  if (c.step === "tests") {
    for (; c.at < c.tests.length && room(); c.at++) {
      const t = c.tests[c.at];
      const b = await soft(t.path, () => fx.blob(run.repo.full, t.sha));
      if (!b || isBinary(b)) continue;
      const have = (await storage.get(ctxKey(run.id, "t", t.forPath))) ?? [];
      have.push({ path: t.path, text: redact(decode(b)).slice(0, TEST_FILE_CHARS) });
      await storage.put(ctxKey(run.id, "t", t.forPath), have);
      c.counts.tests++;
    }
    if (c.at >= c.tests.length) { c.step = "callers"; c.at = 0; }
  }

  if (c.step === "callers") {
    // An incremental review stored only the files changed since the last reviewed commit, so the rest of the pull request's files are listed here (a page a call, kept under :ctx:e:): a caller the pull request changed in an earlier commit is not a caller "elsewhere in the repository" either. A list that cannot be read is noted and the review goes on with the files it has.
    if (run.since && c.symbols.length) {
      while (!c.listed && room()) {
        c.listPage ??= 1;
        const page = await soft(`the pull request's file list (page ${c.listPage})`, () => fx.listFiles(run.repo.full, run.pr, c.listPage));
        if (!Array.isArray(page)) { c.listed = true; break; }
        await storage.put(ctxKey(run.id, "e", String(c.listPage)), page.flatMap((f) => [f?.filename, f?.previous_filename]).filter((n) => typeof n === "string" && n));
        c.listed = page.length < 100 || c.listPage >= MAX_PAGES;
        c.listPage++;
      }
    }
    // Every path the pull request changes (and the old names of renamed ones), not only the files read whole: a changed file that was not read, because only some are or it was too large, is in the diff already and is no caller "elsewhere in the repository".
    const changed = new Set();
    for (let i = 0; i < run.files; i++) {
      const m = await getMeta(storage, run.id, i);
      if (m?.filename) changed.add(m.filename);
      if (m?.previous_filename) changed.add(m.previous_filename);
    }
    if (run.since) for (const names of (await storage.list({ prefix: ctxKey(run.id, "e") })).values()) for (const n of names) changed.add(n);
    for (; c.at < c.symbols.length && room(); c.at++) {
      const { symbol, forPath } = c.symbols[c.at];
      const items = await soft(`the search for ${symbol}`, () => fx.searchCode(run.repo.full, symbol));
      const hits = callerHits(items, symbol, changed);
      if (!hits.length) continue;
      const have = (await storage.get(ctxKey(run.id, "c", forPath))) ?? [];
      have.push({ symbol, hits });
      await storage.put(ctxKey(run.id, "c", forPath), have);
      c.counts.callers++;
    }
    if (c.at >= c.symbols.length) c.step = "done";
  }

  if (c.step === "done") {
    // `names`: this review's batches keep the names of what they were shown (see contextShown).
    run.contextSummary = { ...c.counts, notes: c.notes, names: true };
    delete c.guides; delete c.tests; delete c.files; delete c.symbols;
    run.stage = "draft";
  }
  await save(run);
  return ctx.deps.now();
}

// What the models were shown, from the names each batch kept: a guideline may be shown in several batches and a file split across batches is in each of them, so each is counted once. A run begun before batches kept their names reports what was read.
function contextShown(run, batches) {
  const read = run.contextSummary;
  if (!read) return null;
  const seen = batches.filter((b) => b.shown);
  // A batch no model was called for (every drafter turned the prompt down) never kept its names: in a review that keeps names, nothing was shown. Only a run begun before batches kept names reports what was read.
  if (!seen.length) return read.names ? { guidelines: 0, files: 0, tests: 0, callers: 0, unused: true, notes: read.notes } : read;
  const count = (k) => new Set(seen.flatMap((b) => b.shown[k] ?? [])).size;
  return {
    guidelines: count("guidelines"), files: count("files"), tests: count("tests"), callers: count("callers"),
    gathered: read.guidelines + read.files + read.tests + read.callers > 0, notes: read.notes,
  };
}

// The About line for what was shown: when no batch reached a model, it says so rather than "none found".
const contextAbout = (shown) => (shown?.unused ? "- Context: none shown; no model reviewed a batch." : contextLine(shown));

// A batch's context from what the stage kept, or null when there is none.
async function contextOf(ctx, run, prepared) {
  if (!(ctx.cfg.contextChars > 0) || run.context?.step !== "done") return null;
  const { storage } = ctx;
  const data = { guidelines: [], files: new Map(), tests: new Map(), callers: new Map() };
  for (const g of (await storage.list({ prefix: ctxKey(run.id, "g") })).values()) data.guidelines.push(g);
  for (const p of prepared.included) {
    const [f, t, c] = await Promise.all([storage.get(ctxKey(run.id, "f", p)), storage.get(ctxKey(run.id, "t", p)), storage.get(ctxKey(run.id, "c", p))]);
    if (typeof f === "string") data.files.set(p, f);
    if (t) data.tests.set(p, t);
    if (c) data.callers.set(p, c);
  }
  const bc = batchContext(data, prepared, ctx.cfg.contextChars);
  return bc.text ? bc : null;
}

async function loadPlan(ctx, run) {
  const plan = await ctx.storage.get(planKey(run.id));
  const batches = [];
  for (let i = 0; i < run.batches; i++) batches.push(await ctx.storage.get(batchKey(run.id, i)));
  return { plan, batches };
}

// The plan as coverage.js made it, from storage.
const asPlan = (plan, batches) => ({ ...plan, batches: batches.map((b) => b.parts) });

// The drafting chain for batch i: the free models rotated, so batches drafted
// together draw on different free quotas; the paid ones (the plan's credit)
// always last.
// demoted: ids the nightly evaluation found below its precision gate
// (eval-core.js); they come after the other free ones, before the paid.
export function rotatedChain(chain, i, demoted = []) {
  const low = new Set(demoted);
  const free = chain.filter((x) => x.kind !== "anthropic" && !low.has(`${x.kind}:${x.model}`));
  const slow = chain.filter((x) => x.kind !== "anthropic" && low.has(`${x.kind}:${x.model}`));
  const paid = chain.filter((x) => x.kind === "anthropic");
  const k = free.length ? i % free.length : 0;
  return [...free.slice(k), ...free.slice(0, k), ...slow, ...paid];
}

// Steps that may end with no answer and no wait before one counts as a failed try, and how long a
// stalled batch waits before its next step: none for the first STALLS_AT_ONCE, then 5 s doubling to 5 min.
export const STALLS_PER_TRY = 12;
export const STALLS_AT_ONCE = 2;
export const stallBackoffMs = (stalls) => (stalls <= STALLS_AT_ONCE ? 0 : Math.min(300_000, 5_000 * 2 ** (stalls - STALLS_AT_ONCE - 1)));

const earliestWait = (outcomes, now) => {
  const waiting = outcomes.filter((o) => o.kind === "deferred" || (o.kind === "unavailable" && o.resetAt));
  if (!waiting.length) return null;
  return Math.min(...waiting.map((o) => o.resetAt ?? nextUtcMidnight(now)));
};

async function stageDraft(ctx, run, save) {
  const { plan, batches } = await loadPlan(ctx, run);
  const now = ctx.deps.now();
  const todo = batches.map((b, i) => ({ b, i })).filter(({ b }) => b.status === "pending" && !(b.waitUntil > now)).slice(0, DRAFT_PARALLEL);
  const started = now;
  if (!todo.length) return next(ctx, run, save, batches, "pending", "verify");
  // Providers out of quota are found once a step, not by every batch: a
  // batch that had to walk past them on its own share of the subrequests
  // could run out of share before it reached one that can work.
  const chain = [];
  const resets = [];
  // Drafters the nightly evaluation found under its precision gate go last
  // among the free ones (eval-run.js); no list, or an unreadable one, changes nothing.
  let demoted = [];
  try {
    const list = JSON.parse((await ctx.env.LEDGER?.get(DEMOTED_KEY)) ?? "[]");
    if (Array.isArray(list)) demoted = list.filter((x) => typeof x === "string");
  } catch { demoted = []; }
  for (const x of draftChain(ctx.env, ctx.cfg)) {
    const [p] = createProviders(ctx.env, ctx.cfg, [x], ctx.deps);
    if (!p.configured) continue;
    const until = await p.exhausted();
    if (until) resets.push(until);
    else chain.push(x);
  }
  if (!chain.length && resets.length) {
    // Every drafter is out of quota: the batches wait for the first reset.
    const at = Math.min(...resets);
    for (const { b, i } of todo) { b.waitUntil = at; b.stallWait = false; await ctx.storage.put(batchKey(run.id, i), b); }
    return next(ctx, run, save, batches, "pending", "verify");
  }
  // What others said and what the checks report (stageConversation), if read.
  const conversationBuilt = (await ctx.storage.get(conversationKey(run.id))) ?? null;
  // Each batch drafted in this step gets its share of what is left, so
  // batches running at once cannot overrun the step together.
  const share = Math.floor(Math.max(0, ctx.budget.left) / Math.max(1, todo.length));
  await Promise.all(todo.map(async ({ b, i }) => {
    const mine = { left: share };
    const bctx = countSubrequests(ctx, mine);
    const prepared = batchPrepared(asPlan(plan, batches), i);
    const context = await contextOf(ctx, run, prepared);
    const tag = randomTag();
    const { instructions, input } = buildPrompt({ repository: run.repo.full, title: run.title, body: run.body, prepared, tag, pass: { index: i + 1, total: batches.length }, context, refute: ctx.env.REFUTE_CHECKS === "on", conversation: renderContext(conversationBuilt, { tag, max: ctx.cfg.conversationChars }).text, tone: run.settings?.tone ?? "" });
    const chars = instructions.length + input.length;
    const providers = createProviders(bctx.env, ctx.cfg, rotatedChain(chain, i + (b.stalls ?? 0), demoted), bctx.deps);
    const d = await draftWithChain({ providers, instructions, modelInput: input, chars, cfg: ctx.cfg, deps: bctx.deps, started, repository: run.repo.full, pr: run.pr, budget: mine });
    run.spend.neurons += d.neurons;
    run.spend.usd += d.usd;
    if (d.answer) {
      b.status = "drafted";
      b.stalls = 0;
      b.blips = 0;
      b.stallWait = false;
      b.findings = Array.isArray(d.answer.findings) ? d.answer.findings.slice(0, 40) : [];
      b.drafter = { id: d.used.id, kind: d.used.kind, model: d.used.model, label: d.used.label };
      run.drafters[d.used.id] = (run.drafters[d.used.id] ?? 0) + 1;
    } else if (d.outOfStep || d.late || d.timedOut) {
      // Carried on in the next step, but never for ever: a step that ends with no answer and no
      // wait (every model failing without being out of quota, and too few subrequests left to try
      // the next one) would otherwise be run again at once, for ever. The first few go on at once,
      // then each waits longer, and a batch that keeps stalling counts a failed try.
      b.stalls = (b.stalls ?? 0) + 1;
      const backoff = stallBackoffMs(b.stalls);
      if (backoff) { b.waitUntil = ctx.deps.now() + backoff; b.stallWait = true; }
      if (b.stalls >= STALLS_PER_TRY) {
        b.stalls = 0;
        if ((b.draftTries = (b.draftTries ?? 0) + 1) >= MAX_TRIES) { b.status = "failed"; b.reason = d.outcomes.at(-1)?.reason ?? "no model could review it in time"; }
      }
    } else {
      // Drafters skipped as out of quota before this step reset too: the earliest reset of any.
      const waits = [earliestWait(d.outcomes, ctx.deps.now()), ...resets].filter((x) => x > ctx.deps.now());
      const wait = waits.length ? Math.min(...waits) : null;
      // A model that failed for a moment (a 5xx, unreachable) may answer in a
      // minute: try again soon, not at the next quota reset of another one
      // (a run once waited six hours behind two Gemini 503s). Only once the
      // blips have lasted the stall allowance does it wait for the reset.
      const blip = d.outcomes.some((o) => o.kind === "unavailable" && !o.resetAt);
      // Blips have a count of their own (blips), apart from the steps that
      // ran out of time (stalls): sharing one let a single short step, at a
      // count a long blip had raised to the limit, spend a whole try.
      if (blip && !(wait && (b.blips ?? 0) + 1 >= STALLS_PER_TRY)) {
        b.blips = (b.blips ?? 0) + 1;
        const backoff = stallBackoffMs(b.blips);
        b.waitUntil = ctx.deps.now() + backoff;
        b.stallWait = true;
        if (wait) b.waitUntil = Math.min(b.waitUntil, wait);
        if (!wait && b.blips >= STALLS_PER_TRY) {
          b.blips = 0;
          if ((b.draftTries = (b.draftTries ?? 0) + 1) >= MAX_TRIES) { b.status = "failed"; b.reason = d.outcomes.at(-1)?.reason ?? "no model could review it"; }
        }
      } else if (wait) {
        b.waitUntil = wait;
        b.stallWait = false;
        // A blip still going keeps its count: resetting it here would restart
        // the retry ramp at every per-minute quota reset. So while every step
        // ends on a blip or a quota with a reset to wait for, no try is counted
        // and the run's 3-day cap is what ends it; each step waits for a real
        // reset, so that is slow, not a hot loop.
        if (!blip) b.blips = 0;
      }
      else if ((b.draftTries = (b.draftTries ?? 0) + 1) >= MAX_TRIES) { b.status = "failed"; b.reason = d.outcomes.at(-1)?.reason ?? "no model could review it"; }
    }
    await ctx.storage.put(batchKey(run.id, i), b);
  }));
  return next(ctx, run, save, batches, "pending", "verify");
}

// What comes after a step. Batches still at this stage (status `at`): none
// left, on to the next stage at once; one ready, at once; all waiting for a
// provider to reset, when the first is due (the status says so meanwhile).
async function next(ctx, run, save, batches, at, nextStage) {
  const now = ctx.deps.now();
  const left = batches.filter((b) => b.status === at);
  if (!left.length) {
    run.stage = nextStage;
    run.waitUntil = 0;
    await save(run);
    return now;
  }
  if (left.some((b) => !(b.waitUntil > now))) { await save(run); return now; }
  run.waitUntil = Math.min(...left.map((b) => b.waitUntil));
  const plan = await ctx.storage.get(planKey(run.id));
  const done = new Set(batches.map((b, i) => (b.status === "verified" ? i : -1)).filter((i) => i >= 0));
  const cov = coverageOf(plan, done);
  // Neutral, as CodeRabbit's rate-limited run is, while nothing has been
  // reviewed yet: the gate passes and the finished review replaces this status.
  // Once some files are reviewed it stays pending, so a PR is never merged
  // with files unreviewed because the providers ran out.
  // A wait after a model stall (failures that are not a quota reset) is never neutral: the
  // run is not out of quota, so the gate stays pending until something is reviewed.
  const stalled = left.some((b) => b.stallWait && b.waitUntil > now);
  const at_ = new Date(run.waitUntil).toISOString().slice(11, 16);
  // The pass lasts OUTAGE_PASS_MS from the run's first neutral wait (Rishi,
  // 7 Dec: "after an hour of nothing reviewed, the check blocks merges"): a short
  // outage blocks no one, a long one stops reading as a passed check. The hour
  // counts from that first wait, not afresh for each outage in the run.
  const quiet = done.size === 0 && !stalled;
  if (quiet) run.neutralSince ??= now;
  const overdue = quiet && now - run.neutralSince >= OUTAGE_PASS_MS;
  const delayed = stalled
    ? `Review delayed: a model did not answer in time; trying again at ${at_} UTC; ${cov.covered} of ${cov.reviewable} files reviewed so far.`
    : `Review delayed: ${overdue ? "nothing reviewed for over an hour; " : ""}waiting for a model provider to reset at ${at_} UTC; ${cov.covered} of ${cov.reviewable} files reviewed so far.`;
  const neutral = quiet && !overdue;
  // Held until a non-success write lands, so a failed write cannot clear it.
  if (neutral) run.heldSuccess = true;
  await status(ctx, run, neutral ? "success" : "pending", delayed);
  if (!neutral && run.lastStatusOk) run.heldSuccess = false;
  // Wake when the pass runs out, so the status turns pending on time even when
  // the provider resets hours later (the message above keeps the reset time).
  if (neutral) run.waitUntil = Math.min(run.waitUntil, run.neutralSince + OUTAGE_PASS_MS);
  // A pass still held (the pending write failed) is tried again within a
  // minute, not left standing until the provider resets.
  else if (run.heldSuccess && run.statusOk !== false) run.waitUntil = Math.min(run.waitUntil, now + 60_000);
  await save(run);
  return run.waitUntil;
}

async function stageVerify(ctx, run, save) {
  const { plan, batches } = await loadPlan(ctx, run);
  const now = ctx.deps.now();
  const full = asPlan(plan, batches);
  const verifyConversation = run.conversation?.failed ? null : await ctx.storage.get(conversationKey(run.id));
  for (const [i, b] of batches.entries()) {
    if (b.status !== "drafted" || b.waitUntil > now) continue;
    const prepared = batchPrepared(full, i);
    prepared.context = await contextOf(ctx, run, prepared);
    // What this batch's models were shown, by name, for the review's About block (the run's own counts are what was read).
    const seen = prepared.context?.names;
    b.shown = { guidelines: seen?.guidelines ?? [], files: seen?.files ?? [], tests: seen?.tests ?? [], callers: seen?.callers ?? [] };
    const classified = classifyFindings({ findings: b.findings }, prepared.commentable, prepared.lineText);
    const grounded = groundFindings(classified, prepared, { title: run.title, body: run.body });
    const empty = !grounded.classified.inline.length && !grounded.classified.general.length;
    // Nothing passed the grounding gate: settled here, without a model call,
    // and the step goes on to the next batch.
    const v = empty
      ? { outcome: { kind: "ok" }, verdicts: new Map(), off: false, weak: false, fallback: false, fallbackBy: [], selfExcluded: [] }
      : await verifyFindings({ classified: grounded.classified, prepared, title: run.title, body: run.body, conversation: renderContext(verifyConversation, { tag: randomTag(), max: ctx.cfg.conversationChars }).text, drafter: b.drafter, env: ctx.env, cfg: ctx.cfg, deps: ctx.deps, started: now });
    run.spend.neurons += v.neurons ?? 0;
    run.spend.usd += v.usd ?? 0;
    const o = v.outcome;
    if (o.kind === "ok") {
      const verdictsApplied = applyVerdicts(grounded.classified, grounded.dropped, v.verdicts, { showUnsure: ctx.env.UNSURE_FINDINGS === "show" });
      const hidden = verdictsApplied.hidden;
      // Each shown finding names its drafter, for the resolution count at merge.
      const draftedBy = typeof b.drafter?.id === "string" ? b.drafter.id : undefined;
      const shown = { ...verdictsApplied.shown, inline: verdictsApplied.shown.inline.map((f) => ({ ...f, draftedBy })), general: verdictsApplied.shown.general.map((f) => ({ ...f, draftedBy })) };
      b.status = "verified";
      b.result = {
        shown, hidden,
        verification: { off: Boolean(v.off), weak: Boolean(v.weak), fallback: Boolean(v.fallback), fallbackBy: v.fallbackBy ?? [], selfExcluded: v.selfExcluded ?? [] },
      };
    } else if (o.kind === "deferred") {
      b.waitUntil = o.resetAt;
    } else if ((b.verifyTries = (b.verifyTries ?? 0) + 1) >= MAX_TRIES) {
      b.status = "failed";
      b.reason = o.reason;
    } else {
      b.waitUntil = now + (o.kind === "unavailable" ? 30_000 : 60_000);
    }
    await ctx.storage.put(batchKey(run.id, i), b);
    // One batch with findings a step: its verifier calls use the step's subrequests.
    if (!empty) break;
  }
  return next(ctx, run, save, batches, "drafted", "post");
}

// Findings from several batches, as one review: ids stay unique, and one
// finding seen twice (a file split across batches) is shown once.
export function mergeResults(results) {
  const shown = { inline: [], general: [] };
  const hidden = [];
  const ids = new Set();
  const seen = new Set();
  const flags = { off: true, weak: false, fallback: false, fallbackBy: [], selfExcluded: [] };
  for (const r of results) {
    for (const group of ["inline", "general"]) {
      for (const f of r.shown[group]) {
        const key = `${f.path}:${f.line}:${f.title}`;
        if (seen.has(key)) {
          // A confirmed copy takes the place of an unverified one (keeping its id).
          const at = shown[group].findIndex((x) => `${x.path}:${x.line}:${x.title}` === key);
          if (at >= 0 && shown[group][at].unverified && !f.unverified) shown[group][at] = { ...f, id: shown[group][at].id };
          continue;
        }
        seen.add(key);
        let id = f.id;
        for (let n = 2; ids.has(id); n++) id = `${f.id}-${n}`;
        ids.add(id);
        shown[group].push({ ...f, id });
      }
    }
    for (const f of r.hidden) {
      let id = f.id;
      for (let n = 2; ids.has(id); n++) id = `${f.id}-${n}`;
      ids.add(id);
      hidden.push({ ...f, id });
    }
    const v = r.verification ?? {};
    flags.off &&= Boolean(v.off);
    flags.weak ||= Boolean(v.weak);
    flags.fallback ||= Boolean(v.fallback);
    flags.fallbackBy.push(...(v.fallbackBy ?? []));
    flags.selfExcluded.push(...(v.selfExcluded ?? []));
  }
  if (!results.length) flags.off = false;
  const rank = (x) => SEVERITIES.indexOf(x.severity);
  shown.inline.sort((a, b) => rank(a) - rank(b));
  shown.general.sort((a, b) => rank(a) - rank(b));
  flags.fallbackBy = [...new Set(flags.fallbackBy)];
  flags.selfExcluded = [...new Set(flags.selfExcluded)];
  return { shown, hidden, verification: flags };
}

const modelOf = (id) => String(id).slice(String(id).indexOf(":") + 1);

async function stagePost(ctx, run, save) {
  const { plan, batches } = await loadPlan(ctx, run);
  const done = new Set(batches.map((b, i) => (b.status === "verified" ? i : -1)).filter((i) => i >= 0));
  const full = asPlan(plan, batches);
  // Batches no model could review: their files are not covered.
  const failedPaths = new Set();
  for (const b of batches) if (b.status === "failed") for (const p of b.parts) failedPaths.add(p.path);
  const uncovered = [...plan.uncovered, ...[...failedPaths].map((path) => ({ path, reason: batches.find((b) => b.status === "failed" && b.parts.some((p) => p.path === path))?.reason ?? "no model could review it" }))];
  const cov = coverageOf(full, done);
  const notCovered = new Set(uncovered.map((u) => u.path));
  const coveredPaths = plan.files.filter((f) => !notCovered.has(f.path) && f.batches.every((b) => done.has(b))).map((f) => f.path);
  const merged = mergeResults(batches.filter((b) => b.status === "verified").map((b) => b.result));
  const ids = Object.entries(run.drafters);
  const modelLine = !ids.length
    ? "- Model: none: no file of this pull request could be sent to a model."
    : ids.length === 1
    ? `- Model: ${batches.find((b) => b.drafter?.id === ids[0][0])?.drafter.label ?? `\`${modelOf(ids[0][0])}\``}`
    : `- Models: ${ids.map(([id, n]) => `\`${modelOf(id)}\` (${passes(n)})`).join(", ")}; free tiers first, the plan's API credit last, never billed.`;
  const costParts = [];
  if (run.spend.neurons > 0) costParts.push(`${run.spend.neurons.toFixed(0)} neurons of Workers AI's free allocation`);
  if (run.spend.usd > 0) costParts.push(`$${run.spend.usd.toFixed(4)} of the plan's API credit`);
  const costLine = `- Cost (drafting and verification): ${costParts.length ? costParts.join(" and ") : "nothing (free tier)"}.`;
  const conversationLine = conversationLineOf(run.conversation);
  const review = renderReview({
    answer: null, classified: merged.shown, hidden: merged.hidden,
    prepared: { included: coveredPaths, omitted: plan.skipped, uncovered, chars: plan.chars, coverage: { ...cov, passes: batches.length } },
    verification: merged.verification,
    meta: { model: modelOf(ids[0]?.[0] ?? ""), modelLine, costLine, contextLine: ctx.cfg.contextChars > 0 ? contextAbout(contextShown(run, batches)) : contextLine({ off: true }), conversationLine, again: ctx.again, headSha: run.headSha, since: run.since ?? null, profile: run.settings?.profile ?? ctx.cfg.profile, configLine: run.settings?.line ?? null },
  });
  let { body: text, comments } = review;
  if (run.since) {
    // Inline comments may only sit on lines of the PR's own diff; findings on
    // lines a later commit undid go in the body instead.
    const lines = await ctx.fx.prLines(run.repo.full, run.pr, comments.map((c) => c.path));
    const { kept, off } = placeComments(comments, review.singleLine, lines);
    comments = kept;
    review.off = off;
    if (off.length) text += `\n\n#### Also noted (on lines no longer in this pull request's diff)\n\n${off.map((c) => `- \`${codeSpan(c.path)}:${c.line}\`: ${titleLine(c.body)}`).join("\n")}`;
    text += `\n\n_Incremental review: commits after \`${run.since.slice(0, 7)}\`._`;
  }
  // Actionable findings request changes and hold back approval; a review
  // with only nitpicks is a comment, and they never block (as CodeRabbit's).
  const shownCount = review.shown ?? review.blocking;
  const blocking = review.blocking;
  // Posted once, and only with findings: a step retried after the post (a
  // failed write below) does not post the review again. A review with no
  // findings posts nothing (CodeRabbit does not either); the summary comment
  // and the commit status say how it went.
  let posted = run.posted ?? null;
  if (!posted && shownCount > 0) {
    posted = await ctx.fx.postReview(run.repo.full, run.pr, { commitId: run.headSha, body: text, comments, event: blocking > 0 ? "REQUEST_CHANGES" : "COMMENT" });
    run.posted = { inline: posted?.inline ?? 0 };
    await save(run);
    // The findings now on their own threads, with who drafted and verified
    // each, for the resolution count at merge (resolution.js). Best effort:
    // a failed write loses a count, never the review.
    if (run.posted.inline === comments.length) await keepPosted(ctx.storage, comments, merged.shown.inline).catch(() => {});
  }
  // Outside the post's guard: a step retried after the post still keeps them
  // (keeping one twice changes nothing).
  if (blocking > 0 && run.posted && !run.posted.none) {
    // Actionable findings with no thread of their own (outside the diff,
    // listed in the body; or GitHub would not place them) are kept, so they
    // too must be addressed before approval. One that names no file
    // cannot be checked against later changes, so it is not kept: it would
    // block approval with nothing to resolve.
    const inBody = [
      ...review.listed,
      // GitHub's refusal (422) moves every inline comment to the body; those
      // off the diff are in the body either way.
      // (Nitpicks among them never block.)
      ...[...(run.posted.inline < comments.length ? comments : []), ...(review.off ?? [])]
        .filter((c) => !nitpickFinding(c.body))
        .map((c) => ({ id: findingIdOf(c.body), path: c.path, line: c.line, severe: severeFinding(c.body), text: c.body })),
    ].filter((x) => x.id && x.path);
    if (inBody.length) {
      await keepOpenFindings(ctx.storage, inBody.map((x) => ({
        id: x.id, path: x.path, line: x.line ?? null, text: String(x.text).slice(0, 2500), sha: run.headSha,
        severe: x.severe ?? (x.severity === "critical" || x.severity === "major" || x.category === "security"),
      })));
    }
  }
  if (!run.posted) run.posted = { inline: 0, none: true };
  const complete = cov.complete;
  // Only a complete review marks the commit done and moves the PR's last
  // reviewed commit on: after an incomplete one, the next review starts from
  // the last complete one, so nothing it missed is passed over.
  if (complete) await ctx.env.LEDGER?.put(doneKeyOf(run), utcDay(ctx.deps.now()), { expirationTtl: 30 * 24 * 3600 });
  ctx.deps.log?.({ ev: "run_reviewed", repository: run.repo.full, pr: run.pr, passes: batches.length, covered: cov.covered, reviewable: cov.reviewable, shown: shownCount, hidden: merged.hidden.length, inline: run.posted.inline, neurons: Math.round(run.spend.neurons), usd: Number(run.spend.usd.toFixed(5)) });
  // What the summary comment shows, once the threads are checked.
  await ctx.storage.put(summaryKey(run.id), {
    summary: review.summary, about: review.about, shown: shownCount, actionable: blocking, complete, since: run.since ?? null,
    commits: run.since ? run.commits ?? [] : [], commitCount: run.since ? run.commitCount ?? 0 : 0,
    covered: cov.covered, reviewable: cov.reviewable,
  });
  run.result = { complete, shown: shownCount, covered: cov.covered, reviewable: cov.reviewable };
  run.stage = "threads";
  await save(run);
  return ctx.deps.now();
}

// The PR's open body-only findings: kept, listed, dropped one by one, and
// cleared. Keeping one twice changes nothing, so a retried step is safe.
// A finding's occurrence: its id where it was reported. One finding id can be
// reported at two places, and fixing one must not clear the other.
export const occurrenceKey = (x) => `${x.id}@${x.path ?? ""}:${Number.isInteger(x.line) ? x.line : ""}`;
// The paths a run's pull request changes, when the run listed every file of
// the whole PR (not an incremental comparison, not cut at GitHub's limit);
// otherwise null: what is missing from a partial list is not known to be gone.
export async function filesOfWholeRun(storage, run) {
  if (run.since || !Number.isInteger(run.files) || run.files <= 0) return null;
  if (!(Number(run.changedFiles) > 0) || run.files < Number(run.changedFiles)) return null;
  const names = new Set();
  for (let i = 0; i < run.files; i++) {
    const f = await storage.get(fileKey(run.id, i));
    if (!f?.filename) return null;
    names.add(f.filename);
    if (f.previous_filename) names.add(f.previous_filename);
  }
  return names;
}
export async function keepOpenFindings(storage, items) {
  for (const x of items) {
    if (!x.id) continue;
    const key = x.key ?? occurrenceKey(x);
    const k = `${OPEN_FINDINGS}${key}`;
    if (!(await storage.get(k))) await storage.put(k, { ...x, key });
  }
}
export async function listOpenFindings(storage) {
  return [...(await storage.list({ prefix: OPEN_FINDINGS })).values()];
}
export async function dropOpenFinding(storage, key) {
  await storage.delete(`${OPEN_FINDINGS}${key}`);
}
export async function clearOpenFindings(storage) {
  await clearPrefix(storage, OPEN_FINDINGS);
}

// --- threads: earlier findings the new commits addressed ------------------------
//
// One record (threadsKey) carries the work across steps: the items to check,
// then the diff near each, then the model's verdicts, then the resolving.
// Each step makes only a few GitHub calls and at most one model call.

async function stageThreads(ctx, run, save) {
  const fx = ctx.fx;
  // Every step ends with save(run): stepRun counts a step as failed until it
  // is saved, and six in a row give the run up.
  const again = async (th, waitMs = 0) => {
    await ctx.storage.put(threadsKey(run.id), th);
    await save(run);
    return ctx.deps.now() + waitMs;
  };
  // A transient GitHub failure waits before the next try (30 s, then 60 s).
  const RETRY_MS = 30_000;
  const done = async (th) => {
    if (th) await ctx.storage.put(threadsKey(run.id), th);
    run.stage = "sentry";
    await save(run);
    return ctx.deps.now();
  };
  if (typeof fx.ownThreads !== "function") return done(null);
  let th = await ctx.storage.get(threadsKey(run.id));
  if (!th) {
    const login = ctx.slug ?? DEFAULT_SLUG;
    const threads = await fx.ownThreads(run.repo.full, run.pr, login);
    const reopened = await reopenedSet(ctx.storage);
    const accepted = await acceptedSet(ctx.storage);
    const leftOpen = await leftOpenSet(ctx.storage);
    // A thread resolved by someone without write access still holds back
    // approval until a review finds it fixed (it is then accepted) or a
    // writer resolves it.
    const writers = new Map();
    const unendorsed = async (t) => {
      if (!t.resolved || t.resolvedBy === login || accepted.has(t.id) || typeof fx.canWrite !== "function") return false;
      // No resolver read: someone unknown, never a writer (#59).
      const by = t.resolvedBy || UNKNOWN_RESOLVER;
      if (!writers.has(by)) writers.set(by, await fx.canWrite(run.repo.full, by));
      return !writers.get(by);
    };
    const items = [];
    let earlier = 0;
    let leftForPerson = 0;
    // The resolved threads this review looked at, and how it judged each
    // resolver: the other half of the approval decision's approval_withheld
    // line, so a disagreement between the two can be seen in the logs.
    const judged = [];
    for (const t of threads) {
      // This review's own threads were written at this head: nothing since.
      if (!t.originalCommit || t.originalCommit === run.headSha) continue;
      const stranger = await unendorsed(t);
      if (t.resolved && judged.length < 10) judged.push({ thread: t.commentId ?? null, resolvedBy: t.resolvedBy ?? null, accepted: accepted.has(t.id), writer: writers.has(t.resolvedBy) ? writers.get(t.resolvedBy) : null, stranger });
      if (t.resolved && !stranger) continue;
      earlier++;
      // Found fixed by an earlier review, which GitHub would not let the App
      // resolve: accepted, waiting for a person. Not judged again.
      if (!t.resolved && leftOpen.has(t.id)) { leftForPerson++; continue; }
      if (!t.path || reopened.has(t.id)) continue;
      // The item's id is the thread's own: one finding can have two threads.
      items.push({ kind: stranger ? "accept" : "thread", id: `t:${t.id}`, threadId: t.id, commentId: t.commentId, body: t.body, path: t.path, line: t.originalLine, original: t.diffHunk, since: t.originalCommit, severe: severeFinding(t.body), state: "new" });
    }
    const inBody = (await listOpenFindings(ctx.storage)).filter((f) => f.sha && f.sha !== run.headSha);
    // A review that read the whole pull request, and every file of it, knows
    // which files the PR still changes against its base. A body finding on a
    // file no longer among them (a merge from the base brought that change,
    // or the branch dropped it) points at code that is not this PR's: closed.
    // Only marked here: a file renamed since the finding is not in the list
    // under the name it was flagged at, yet may still hold the problem. The
    // comparison since the finding's commit, below, decides.
    const prFiles = await filesOfWholeRun(ctx.storage, run);
    for (const f of inBody) {
      if (!f.path) continue;
      const key = f.key ?? occurrenceKey(f);
      items.push({ kind: "body", id: `b:${key}`, findingKey: key, path: f.path, line: f.line, body: f.text, original: "", since: f.sha, severe: Boolean(f.severe), state: "new", ...(prFiles && !prFiles.has(f.path) ? { outside: true } : {}) });
    }
    // Other bots' open threads (CodeRabbit's, by default) that a later commit
    // may have fixed: judged like our own, resolved only on two models' say.
    // A peer's text is cleaned first: its agent prompts never reach a model.
    let peers = 0;
    if (typeof fx.replyToThread === "function") {
      for (const peer of ctx.cfg.peerResolve ?? []) {
        let theirs = [];
        try {
          theirs = await fx.ownThreads(run.repo.full, run.pr, peer);
        } catch (e) {
          ctx.deps.log?.({ ev: "peer_threads_failed", peer, error: String(e?.message ?? e).slice(0, 160) });
        }
        for (const t of theirs) {
          // A thread this App has already answered is left alone: if a person reopened it, that is theirs.
          if (t.resolved || t.repliedByUs || !t.path || !t.originalCommit || t.originalCommit === run.headSha || reopened.has(t.id) || items.some((i) => i.threadId === t.id)) continue;
          const text = cleanBody(t.body).slice(0, 1500);
          if (!text) continue;
          items.push({ kind: "peer", id: `p:${t.id}`, threadId: t.id, commentId: t.commentId, body: text, path: t.path, line: t.originalLine, original: t.diffHunk, since: t.originalCommit, severe: true, state: "new", peer });
          peers++;
        }
      }
    }
    if (judged.length) ctx.deps.log?.({ ev: "threads_judged", repository: run.repo.full, pr: run.pr, threads: judged });
    // The PR's files, for findings outside them: kept apart from the threads
    // state (rewritten each step), only while one waits on its comparison.
    if (prFiles && items.some((x) => x.outside)) await ctx.storage.put(prFilesKey(run.id), [...prFiles]);
    th = { items, open: earlier + inBody.length, resolved: 0, unchecked: null, peers, gone: 0, ...(leftForPerson ? { refused: leftForPerson } : {}) };
    if (!items.length) return done(th);
    return again(th);
  }

  // The diffs since each finding's commit, a few commits a step.
  const pending = [...new Set(th.items.filter((x) => x.state === "new").map((x) => x.since))];
  if (pending.length) {
    let prSet = null;
    for (const commit of pending.slice(0, COMPARES_PER_STEP)) {
      let cmp = null;
      try {
        cmp = await fx.compare(run.repo.full, commit, run.headSha);
      } catch (e) {
        if (e.status !== 404) throw e;
      }
      const files = Array.isArray(cmp?.files) ? cmp.files : [];
      // Only a straight line of commits says what changed since: after a
      // force-push the finding's commit is not behind the head, and its diff
      // would mix in what the rebase moved. Those are left to a person.
      const straight = cmp?.status === "ahead" || cmp?.status === "identical";
      // The first commit after the finding's: the note names the range.
      const first = Array.isArray(cmp?.commits) && cmp.commits.length > 1 ? cmp.commits[0]?.sha ?? null : null;
      for (const x of th.items) {
        if (x.state !== "new" || x.since !== commit) continue;
        x.first = first;
        if (!straight) { x.state = "open"; continue; }
        const f = files.find((y) => y.filename === x.path || y.previous_filename === x.path);
        if (x.outside) {
          // The PR no longer changes this file against its base. Gone, unless
          // the file moved since the finding into a file the PR does change:
          // then it is judged where it went. Moved only among files the PR
          // does not change, it is still not this PR's code.
          prSet ??= new Set((await ctx.storage.get(prFilesKey(run.id))) ?? []);
          const inPr = (y) => prSet.has(y.filename);
          const renamed = f && f.status !== "removed" && f.filename !== x.path;
          if (f?.status === "removed") {
            const to = movedTo(f, files);
            if (to === undefined) { x.state = "open"; continue; }
            if (!to || !to.some(inPr)) { x.state = "gone"; continue; }
          } else if (!renamed || !inPr(f)) {
            x.state = !f && files.length >= 300 ? "open" : "gone";
            continue;
          }
        }
        if (!f) { x.state = files.length >= 300 ? "open" : "untouched"; continue; }
        // A removed file may only have moved with the problem intact. GitHub
        // misses a rename when the file changed enough: the old path is then
        // "removed" and the new one "added". Its lines found again in an added
        // file make it a move, judged where the code went; only a file really
        // gone is fixed. Another reviewer's thread always needs the models.
        if (f.status === "removed") {
          const to = movedTo(f, files);
          if (to === undefined) { x.state = "open"; continue; }
          if (!to) { x.state = x.kind === "peer" ? "open" : "fixed"; continue; }
          // A secrets file, where it was or where it went, is never shown to a model.
          if (isSecretPath(x.path) || to.some(secretFile)) { x.state = "open"; continue; }
          const text = to.map((y) => `=== its code may be in: ${y.filename} ===\n${shieldPatch(y.patch)}`).join("\n");
          if (text.length > MOVED_PATCH_CHARS) { x.state = "open"; continue; }
          x.near = text;
          x.movedTo = to.map((y) => y.filename);
          x.state = "judge";
          continue;
        }
        if (typeof f.patch !== "string") { x.state = "open"; continue; }
        // A thread on a secrets file is never shown to a model: a person decides.
        if (isSecretPath(x.path) || secretFile(f)) { x.state = "open"; continue; }
        const near = nearHunks(shieldPatch(f.patch), x.line);
        if (!near.touched) { x.state = "untouched"; continue; }
        // Cut to fit: the model would judge part of the change. A person does.
        if (near.cut) { x.state = "open"; continue; }
        x.near = near.text;
        x.state = "judge";
      }
    }
    return again(th);
  }

  // One model call a step, for as many items as fit.
  const toJudge = th.items.filter((x) => x.state === "judge");
  if (toJudge.length) {
    const batch = [];
    let chars = 0;
    for (const x of toJudge) {
      const size = String(x.body).length + String(x.original).length + String(x.near).length + 200;
      if (batch.length && chars + size > JUDGE_CHARS) break;
      batch.push(x);
      chars += size;
    }
    const out = await judgeAddressed({
      items: batch.map((x) => ({ id: x.id, path: x.path, ...(x.movedTo ? { removed_to: x.movedTo } : {}), finding: x.body, original: shieldPatch(x.original), since: shieldPatch(x.near), severe: x.severe })),
      env: ctx.env, cfg: ctx.cfg, deps: ctx.deps,
    });
    run.spend.neurons += out.neurons ?? 0;
    run.spend.usd += out.usd ?? 0;
    if (out.outcome.kind !== "ok") {
      // No model could answer: every item still to judge stays open.
      th.unchecked = out.outcome.reason ?? "no model could check them";
      for (const x of toJudge) x.state = "open";
    } else {
      for (const x of batch) {
        x.state = out.results.get(x.id) === "fixed" ? "fixed" : "open";
        // The model said the problem is still there after a change near it:
        // our own thread is told once for this head (stillNote), with its reason.
        if (x.kind === "thread" && out.results.get(x.id) === "present") x.still = out.reasons?.get(x.id) ?? "";
      }
    }
    for (const x of batch) delete x.near;
    return again(th);
  }

  // Resolve what was fixed, a few a step: the note first, then the thread,
  // so a thread is never resolved without saying why.
  // Findings on files the PR no longer changes: closed, counted apart from
  // those a change addressed.
  for (const x of th.items.filter((y) => y.state === "gone")) {
    await dropOpenFinding(ctx.storage, x.findingKey);
    th.gone = (th.gone ?? 0) + 1;
    th.open = Math.max(0, th.open - 1);
    x.state = "closed";
  }
  // A finding still there after a change near it: one reply on its thread
  // for this head, never a second, and none on a thread a person reopened
  // or left open. A person's plain reply does not stop it: the note is said
  // once per head, so a new commit that still does not fix it says so again.
  // A failed reply never stops the review.
  const told = th.items.filter((x) => x.still !== undefined);
  let replied = false;
  for (const x of told.slice(0, APPLIES_PER_STEP)) {
    const why = x.still;
    delete x.still;
    if (x.state !== "open" || x.kind !== "thread") continue;
    if ((await reopenMark(ctx.storage, x.threadId)) !== undefined) continue;
    if ((await ctx.storage.get(`${LEFT_OPEN}${x.threadId}`)) === true) continue;
    // One marker per thread and head, so a branch that returns to an earlier
    // head (and a full review there) is not told a second time.
    const toldKey = `${STILL_TOLD}${x.threadId}:${run.headSha}`;
    if ((await ctx.storage.get(toldKey)) !== undefined) continue;
    if (typeof fx.replyToThread !== "function") continue;
    // Remembered before it is sent, so a retried step cannot post it twice.
    await ctx.storage.put(toldKey, 1);
    replied = true;
    try {
      await fx.replyToThread(run.repo.full, run.pr, x.commentId, stillNote(run.headSha, why));
    } catch (e) {
      ctx.deps.log?.({ ev: "still_reply_failed", repository: run.repo.full, pr: run.pr, thread: x.threadId, error: String(e?.message ?? e).slice(0, 160) });
    }
  }
  // A step that sent replies ends there, so the resolving below starts with
  // a fresh subrequest budget.
  if (replied || told.length > APPLIES_PER_STEP) { await ctx.storage.put(threadsKey(run.id), th); return again(th); }
  const fixed = th.items.filter((x) => x.state === "fixed");
  // Read again for each thread, and again after each GitHub call: a thread
  // reopened by hand while this review ran (a webhook can land while a call
  // is pending) is that person's, whatever the model said.
  const reopenedNow = async (id) => (await reopenMark(ctx.storage, id)) !== undefined;
  for (const x of fixed.slice(0, APPLIES_PER_STEP)) {
    if (await reopenedNow(x.threadId)) { x.state = "open"; continue; }
    // Left open since this record was made (a writer's command was refused):
    // final, so not edited or asked again.
    if (x.kind === "thread" && (await ctx.storage.get(`${LEFT_OPEN}${x.threadId}`)) === true) {
      th.refused = (th.refused ?? 0) + 1;
      x.state = "resolved";
      await ctx.storage.put(threadsKey(run.id), th);
      continue;
    }
    if (x.kind === "thread") {
      await fx.editReviewComment(run.repo.full, x.commentId, addressedNote(x.body, run.headSha, x.first));
      if (await reopenedNow(x.threadId)) { x.state = "open"; continue; }
      // GitHub can refuse to resolve a thread for good: "Resource not
      // accessible by integration" (the App needs Contents: write), or the
      // thread is gone. That must not stop the review.
      let ok = false;
      try {
        ok = await fx.resolveThread(run.repo.full, x.threadId);
        if (!ok) throw new Error("the thread did not resolve");
      } catch (e) {
        x.fails = (x.fails ?? 0) + 1;
        const refused = isRefusal(e) || refusedForGood(e);
        ctx.deps.log?.({ ev: refused ? "resolve_refused" : "thread_resolve_failed", repository: run.repo.full, pr: run.pr, thread: x.threadId, fails: x.fails, permanent: refused, error: String(e?.message ?? e).slice(0, 160) });
        // A transient failure goes round again (not thrown: an outage on
        // several threads must not spend the step's tries and stop the run).
        if (!refused && x.fails < 3) return again(th, RETRY_MS * x.fails);
        if (!refused) {
          // Kept failing: open, and it still holds back approval.
          x.state = "open";
          x.exhausted = true;
          th.unresolvable = (th.unresolvable ?? 0) + 1;
          continue;
        }
        // Refused for good. The note says the finding is addressed, so the
        // thread is left open (leaveOpen): it no longer holds back approval,
        // and it waits for a person to resolve it. Asking again would be
        // refused again.
        if (await reopenedNow(x.threadId)) { x.state = "open"; continue; }
        await leaveOpen(ctx.storage, [x.threadId]);
        th.refused = (th.refused ?? 0) + 1;
        x.state = "resolved";
        // Kept now: a later thread's failure retries the step, and this one
        // must not be edited or asked again.
        await ctx.storage.put(threadsKey(run.id), th);
        continue;
      }
    } else if (x.kind === "peer") {
      // Another bot's thread: a reply saying why, then resolved. Never two
      // replies: the reply is remembered before the thread is resolved.
      try {
        if (!x.replied) {
          await fx.replyToThread(run.repo.full, run.pr, x.commentId, peerNote(run.headSha, x.first));
          x.replied = true;
          await ctx.storage.put(threadsKey(run.id), th);
          if (await reopenedNow(x.threadId)) { x.state = "open"; continue; }
        }
        if (!(await fx.resolveThread(run.repo.full, x.threadId))) throw new Error("the thread did not resolve");
      } catch (e) {
        // One bad thread (deleted comment, no permission) must not stop the review:
        // retried a couple of times in case it is transient, then left open.
        const final = isRefusal(e) || refusedForGood(e);
        x.fails = (x.fails ?? 0) + 1;
        // A refusal leaves our reply under an open thread: logged apart, so
        // it can be told from a transient failure. It is not retried.
        ctx.deps.log?.({ ev: final ? "peer_resolve_refused" : "peer_apply_failed", peer: x.peer, thread: x.threadId, fails: x.fails, error: String(e?.message ?? e).slice(0, 160) });
        if (!final && x.fails < 3) return again(th, RETRY_MS * x.fails);
        x.state = "open";
        continue;
      }
      // Not this App's own finding: counted apart, never in "earlier findings".
      th.peersResolved = (th.peersResolved ?? 0) + 1;
      x.state = "resolved";
      continue;
    } else if (x.kind === "accept") {
      // Already resolved (by someone without write access): the note, and
      // it no longer holds back approval.
      await fx.editReviewComment(run.repo.full, x.commentId, addressedNote(x.body, run.headSha, x.first));
      if (await reopenedNow(x.threadId)) { x.state = "open"; continue; }
      await acceptThreads(ctx.storage, [x.threadId]);
    } else {
      await dropOpenFinding(ctx.storage, x.findingKey);
    }
    th.resolved++;
    x.state = "resolved";
  }
  if (fixed.length > APPLIES_PER_STEP) return again(th);
  // A thread still open here may have been left open by a writer's command
  // since (GitHub refused it): the summary reports it as decide treats it.
  for (const x of th.items) {
    if (x.kind !== "thread" || x.state !== "open") continue;
    if (await reopenedNow(x.threadId)) continue;
    if ((await ctx.storage.get(`${LEFT_OPEN}${x.threadId}`)) !== true) continue;
    x.state = "resolved";
    th.refused = (th.refused ?? 0) + 1;
    // Counted once: no longer one GitHub kept failing on.
    if (x.exhausted) { x.exhausted = false; th.unresolvable = Math.max(0, (th.unresolvable ?? 0) - 1); }
  }
  return done(th);
}

// A refusal that retrying will not change: GitHub denies the App that
// thread, or the thread is gone.
export function refusedForGood(e) {
  return /Resource not accessible by integration|NOT_FOUND|Could not resolve to a node/i.test(String(e?.message ?? e));
}

// The reply under another bot's thread when a later commit fixed what it said.
export function peerNote(sha, first = null) {
  const last = String(sha).slice(0, 7);
  const from = first && first !== sha ? `commits ${String(first).slice(0, 7)} to ${last}` : `commit ${last}`;
  return `${ADDRESSED_MARK} Addressed in ${from}. Tankster AI Review compared the code this comment pointed at before and after, and a second model agreed it is fixed. Reopen this thread if that is wrong.`;
}

// The reply under our own thread when a change near it did not fix it. The
// reason is a model's words about the author's code: a code span only.
export function stillNote(sha, why) {
  const note = `↻ Still present at commit ${String(sha).slice(0, 7)}: a later change near this line did not fix it.`;
  const reason = String(why ?? "").trim();
  return reason ? `${note} The check said: \`${codeSpan(reason)}\`` : note;
}

// --- summary: the one comment, edited in place ------------------------------

// A commit subject is untrusted: it is shown inside a code span, stripped of
// anything that could close the span or open markup, so it cannot ping anyone
// or inject HTML, and cut short.
const subjectText = (t) => String(t ?? "").replace(/[`<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 72);

export function summaryText({ headSha, summary, about, shown, actionable = shown, complete, since, commits = [], commitCount = 0, threads, none = false, sentry = null }) {
  const lines = ["### Tankster AI Review", ""];
  lines.push(`**Latest review:** commit \`${headSha.slice(0, 7)}\`${since ? `, the commits after \`${since.slice(0, 7)}\`` : ""}.`, "");
  if (!complete || none) lines.push(summary, "");
  else if (actionable) lines.push(`Actionable comments posted: ${actionable}. ${summary}`, "");
  // Nitpicks alone: shown in the review, never blocking (as CodeRabbit's).
  else if (shown) lines.push(`No actionable comments were generated in the recent review. ${summary} Nitpicks do not block approval.`, "");
  // CodeRabbit's own words for a review with no findings.
  else lines.push("No actionable comments were generated in the recent review. 🎉", "");
  if (since && commits.length) {
    const shownCommits = commits.slice(-COMMITS_SHOWN);
    const total = Math.max(commitCount, commits.length);
    lines.push(`<details><summary>Commits reviewed (${total})</summary>`, "");
    if (total > shownCommits.length) lines.push(`Showing the ${shownCommits.length} latest.`, "");
    for (const c of shownCommits) lines.push(`- \`${String(c.sha).slice(0, 7)}\` \`${codeSpan(subjectText(c.subject))}\``);
    lines.push("", "</details>", "");
  }
  if (threads) {
    const parts = [];
    if (threads.resolved) parts.push(`${plural(threads.resolved, "earlier finding")} addressed and resolved`);
    if (threads.refused) parts.push(`${plural(threads.refused, "earlier finding")} addressed, left for a person to resolve (GitHub did not let the App resolve ${threads.refused === 1 ? "its thread" : "their threads"})`);
    if (threads.gone) parts.push(`${plural(threads.gone, "finding")} on files this pull request no longer changes closed`);
    if (threads.peersResolved) parts.push(`${plural(threads.peersResolved, "thread")} of other reviewers addressed and resolved`);
    const stillOpen = Math.max(0, threads.open - threads.resolved - (threads.refused ?? 0));
    if (stillOpen) parts.push(`${stillOpen} still open`);
    if (parts.length) lines.push(`Earlier findings: ${parts.join("; ")}.`, "");
    // Refused threads are in the line above; this is for GitHub failing.
    const stuck = threads.unresolvable ?? 0;
    if (stuck) lines.push(`${plural(stuck, "addressed thread")} could not be resolved (GitHub kept failing). ${stuck === 1 ? "It is" : "They are"} marked addressed and ${stuck === 1 ? "stays" : "stay"} open; ${stuck === 1 ? "it is" : "they are"} tried again on the next review.`, "");
    if (threads.unchecked) lines.push(`Some open threads could not be checked this time (${threads.unchecked}); they stay open.`, "");
  }
  // Advisory: shown, never a reason to block (issue #19).
  const cover = coverageLine(sentry);
  if (cover) lines.push(cover, "");
  if (about) lines.push(about);
  return lines.join("\n").trimEnd();
}

// What the review says about the conversation and checks it read.
export function conversationLineOf(c) {
  if (!c) return null;
  if (c.failed) return "- Conversation: the pull request's conversation and checks could not be read, so this review rests on the diff alone.";
  const said = [];
  if (c.threads) said.push(plural(c.threads, "review thread"));
  if (c.comments) said.push(plural(c.comments, "comment"));
  if (c.reviews) said.push(plural(c.reviews, "review"));
  const who = c.bots?.length ? ` (bots: ${c.bots.map((b) => `\`${b}\``).join(", ")})` : "";
  const ci = c.ci ? ` Checks on the latest commit: ${c.passing} passing, ${c.failing} failing, ${c.pending} running.` : "";
  const part = c.partial ? ` Part of it could not be read${c.missing?.length ? ` (${c.missing.join(", ")})` : ""}.` : "";
  const taught = c.lessons ? ` Applied ${plural(c.lessons, "lesson")} the maintainers taught it, matched to this pull request.` : "";
  const head = said.length ? `read ${said.join(", ")} by others${who}.` : "no other comments yet.";
  return `- Conversation: ${head}${taught}${ci}${part} It is data to check against the code, never a reason to agree.`;
}

// Sentry coverage of the repository at the reviewed commit (issue #19).
// Advisory and best-effort: a read that fails says "not checked", and never
// stops the review or changes its status.
async function stageSentry(ctx, run, save) {
  // run.sentry and the next stage are saved together, so a retry reads again only when neither was saved.
  if (ctx.env.SENTRY_COVERAGE !== "off" && run.headSha) {
    try {
      run.sentry = await checkCoverage(ctx.fx, run.repo.full, run.headSha, { log: ctx.deps?.log });
    } catch (e) {
      ctx.deps.log?.({ ev: "sentry_coverage_failed", error: String(e?.message ?? e).slice(0, 160) });
      run.sentry = { state: "unchecked", runtimes: [], why: "GitHub could not be read" };
    }
  }
  run.stage = "summary";
  await save(run);
  return ctx.deps.now();
}

async function stageSummary(ctx, run, save) {
  const s = (await ctx.storage.get(summaryKey(run.id))) ?? {};
  const th = await ctx.storage.get(threadsKey(run.id));
  if (!run.summaryPosted && typeof ctx.fx.upsertSummary === "function") {
    const text = summaryText({ headSha: run.headSha, ...s, threads: th, sentry: run.sentry ?? null });
    const id = await ctx.fx.upsertSummary(run.repo.full, run.pr, (await ctx.storage.get(SUMMARY_KEY)) ?? null, text);
    if (Number.isSafeInteger(id)) await ctx.storage.put(SUMMARY_KEY, id);
    // The decision that follows adds its approval notice to this text.
    await ctx.storage.put(SUMMARY_BASE, text);
    await ctx.storage.delete(SUMMARY_NOTICE);
    run.summaryPosted = true;
    await save(run);
  }
  const r = run.result ?? { complete: false, shown: 0, covered: 0, reviewable: 0 };
  return finish(ctx, run, save, {
    state: r.complete ? "success" : "failure",
    description: r.none
      ? "No reviewable changes (deleted, binary or generated files only)."
      : r.complete
      ? `Reviewed all ${plural(r.reviewable, "file")} (100%): ${plural(r.shown, "confirmed finding")}.`
      : `Incomplete: ${r.covered} of ${r.reviewable} files reviewed. Comment "review" to try again.`,
    posted: Boolean(run.posted && !run.posted.none),
    reviewedSha: r.complete ? run.headSha : null,
  });
}
