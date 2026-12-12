// Everything the Worker does to GitHub, as the Tankster AI Review App.
// Each call mints (or reuses) a token for exactly one repository and only the
// permissions that call needs. The runner receives only cloneToken's read-only
// token, minted fresh for each run and never reused (it revokes it at the end).

import { createGithubApp } from "./github-app.js";
import { annotatePatch, codeSpan, parseFindingsBlock } from "./review.js";
import { findingIdOf } from "./addressed.js";

// A REST comment id from GraphQL's fullDatabaseId (a string) or an old Int.
export function commentIdOf(v) {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export const ORG = "TanksterAI";
export const RUNNER_REPO = "ai-review";
const WRITE_LEVELS = new Set(["admin", "maintain", "write"]);
// Who may teach or erase lessons: they steer every later review of a repository.
const SWEEP_PERMS = { metadata: "read", pull_requests: "read" };
const MAINTAIN_LEVELS = new Set(["admin", "maintain"]);
// One scope for everything the Worker does on a reviewed repository, so one
// cached token serves comments, permission checks and reviews. Every
// installation token can read metadata (the permission check needs it).
const PR_SCOPE = { pull_requests: "write" };
// The Worker's own review reads the pull request and its files with this.
const READ_SCOPE = { contents: "read", pull_requests: "read" };
const STATUS_SCOPE = { statuses: "write" };
// Reading threads through GraphQL names each comment's commit: Commit
// objects need contents:read as well.
const THREAD_SCOPE = { contents: "read", pull_requests: "write" };
// GitHub's resolveReviewThread needs contents:write. A token with it is minted
// for the one repository, used for that mutation alone and never handed to a
// model (Rishi, 14 Nov: the installation holds contents:write for the
// Worker's own deterministic actions; 8 Dec: resolve with it).
const RESOLVE_SCOPE = { contents: "write", pull_requests: "write" };
// The review's context reads (the file list, a file's text, a code search) are optional, so each has a deadline: one that gets no answer is skipped (review-run.js), and never holds the review's step open.
export const READ_TIMEOUT_MS = 30_000;
// Reading the pull request's conversation and the checks on its head: the
// installation already holds these (accepted 14 Nov).
const CONTEXT_SCOPE = { contents: "read", pull_requests: "read" };
// The checks are read with a token of their own: an installation without one of
// these permissions loses the checks, never the conversation.
const CI_SCOPE = { contents: "read", checks: "read", statuses: "read", actions: "read" };
export const STATUS_CONTEXT = "Tankster AI Review";
export const MARKER = "<!-- tankster-ai-review -->";

export function base64Bytes(b64) {
  const bin = atob(String(b64).replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const apps = new Map(); // appId -> App client, one per isolate

function nameOf(repoFull) {
  const [owner, name, extra] = String(repoFull).split("/");
  if (owner !== ORG || !name || extra !== undefined) throw new Error("not a TanksterAI repository");
  return name;
}

// deps.config: {appId, pem} from appConfig() (setup.js). Without it there is
// no App to act as, and this throws.
export function createEffects(env, deps = {}) {
  let app = deps.app;
  if (!app) {
    const cfg = deps.config;
    if (!cfg?.appId || !cfg?.pem) throw new Error("the GitHub App is not set up yet");
    if (!apps.has(cfg.appId)) apps.set(cfg.appId, createGithubApp({ appId: cfg.appId, privateKeyPem: cfg.pem, org: ORG }));
    app = apps.get(cfg.appId);
  }
  // Its own count of requests: the client (and its tokens) are shared by the
  // isolate, the 50 an invocation are not.
  if (typeof app.scope === "function") app = app.scope();
  const log = deps.log ?? ((e) => console.log(JSON.stringify({ svc: "ai-review", ...e })));

  async function hasLevel(repoFull, login, levels) {
    if (!/^[A-Za-z0-9-]{1,39}$/.test(String(login))) return false;
    const name = nameOf(repoFull);
    const token = await app.installationToken([name], PR_SCOPE);
    try {
      const out = await app.call("GET", `/repos/${ORG}/${name}/collaborators/${login}/permission`, { token });
      // GitHub's legacy `permission` folds maintain into write; `role_name` has the real role.
      return levels.has(out?.role_name) || levels.has(out?.permission);
    } catch (e) {
      if (e.status === 404) return false;
      throw e;
    }
  }

  return {
    app,

    // The requests the App has sent (0 if it does not count them): a caller
    // takes the difference to stay inside one invocation's 50.
    subrequests() {
      return typeof app.subrequests === "function" ? app.subrequests() : 0;
    },

    // workflow_dispatch needs only actions:write on ai-review, not contents.
    async dispatch(jobId) {
      const token = await app.installationToken([RUNNER_REPO], { actions: "write" });
      await app.call("POST", `/repos/${ORG}/${RUNNER_REPO}/actions/workflows/runner.yml/dispatches`, {
        token,
        body: { ref: "main", inputs: { job: jobId } },
      });
    },

    async comment(repoFull, pr, body) {
      const name = nameOf(repoFull);
      const token = await app.installationToken([name], PR_SCOPE);
      const made = await app.call("POST", `/repos/${ORG}/${name}/issues/${Number(pr)}/comments`, {
        token,
        body: { body: `${MARKER}\n${body}` },
      });
      // Its id, so a reply can be edited later (a command's acknowledgement).
      return Number.isSafeInteger(made?.id) ? made.id : null;
    },

    // Edits one of the App's own conversation comments. False if it is gone.
    async editComment(repoFull, commentId, body) {
      const name = nameOf(repoFull);
      if (!Number.isSafeInteger(commentId)) throw new Error("not a comment id");
      const token = await app.installationToken([name], PR_SCOPE);
      try {
        await app.call("PATCH", `/repos/${ORG}/${name}/issues/comments/${commentId}`, { token, body: { body: `${MARKER}\n${body}` } });
        return true;
      } catch (e) {
        if (e.status === 404) return false;
        throw e;
      }
    },

    // People with write access to the repository, from the collaborators
    // list the App's token can read: 100 a page, ten pages at most. It can
    // leave out people GitHub counts as writers (seen: an organization owner),
    // so it only saves per-person checks for those it names. complete is false when ten full pages were
    // read (there may be more). Logins in lower case (GitHub's ignore case).
    async writers(repoFull) {
      const name = nameOf(repoFull);
      const token = await app.installationToken([name], PR_SCOPE);
      const logins = new Set();
      for (let page = 1; page <= 10; page++) {
        const list = await app.call("GET", `/repos/${ORG}/${name}/collaborators?affiliation=all&per_page=100&page=${page}`, { token });
        for (const c of list ?? []) {
          const p = c?.permissions ?? {};
          if (typeof c?.login === "string" && (p.push === true || p.maintain === true || p.admin === true || WRITE_LEVELS.has(c.role_name))) logins.add(c.login.toLowerCase());
        }
        if (!list || list.length < 100) return { logins, complete: true };
      }
      return { logins, complete: false };
    },

    async canWrite(repoFull, login) {
      return hasLevel(repoFull, login, WRITE_LEVELS);
    },

    // maintain or admin: the right to teach the reviewer (`learn`, `forget`).
    async canMaintain(repoFull, login) {
      return hasLevel(repoFull, login, MAINTAIN_LEVELS);
    },

    // The repositories the App is installed on, and a repository's open pull
    // requests, for the hourly sweep (src/sweep.js). Read-only.
    async installedRepos() {
      const token = await app.installationTokenAll(SWEEP_PERMS);
      const out = [];
      out.complete = true;
      for (let page = 1; page <= 3; page++) {
        const r = await app.call("GET", `/installation/repositories?per_page=100&page=${page}`, { token });
        const list = Array.isArray(r?.repositories) ? r.repositories : [];
        for (const x of list) if (!x.archived && !x.disabled && typeof x.full_name === "string") out.push({ full: x.full_name, name: x.name, private: Boolean(x.private) });
        if (list.length < 100) break;
        if (page === 3) out.complete = false;
      }
      return out;
    },

    async openPulls(repoFull) {
      const token = await app.installationTokenAll(SWEEP_PERMS);
      const list = await app.call("GET", `/repos/${repoFull}/pulls?state=open&per_page=100`, { token });
      const rows = Array.isArray(list) ? list : [];
      const mapped = rows.map((x) => ({
        number: x.number, draft: Boolean(x.draft),
        head: { sha: x.head?.sha, ref: x.head?.ref, repo: x.head?.repo?.full_name ?? null },
        baseSha: x.base?.sha, baseRef: x.base?.ref,
        author: { login: String(x.user?.login ?? ""), association: String(x.author_association ?? "NONE"), bot: x.user?.type === "Bot" },
      }));
      mapped.complete = rows.length < 100;
      return mapped;
    },

    // Read-only, for the runner's clone: contents and pull requests of one repo.
    // Fresh for every run: the runner revokes it when it ends, so a cached,
    // shared token would fail with 401 for every other run on that repository.
    async cloneToken(repoFull) {
      return app.installationToken([nameOf(repoFull)], { contents: "read", pull_requests: "read" }, { fresh: true });
    },

    // The lines a review comment may sit on: the RIGHT side of the PR's own
    // diff, for the files named (only those are parsed). An incremental
    // review's findings outside them would make GitHub refuse the whole review.
    async prLines(repoFull, pr, paths) {
      const want = new Set(paths);
      const lines = new Map();
      if (!want.size) return lines;
      const name = nameOf(repoFull);
      const token = await app.installationToken([name], PR_SCOPE);
      for (let page = 1; page <= 10 && lines.size < want.size; page++) {
        const files = await app.call("GET", `/repos/${ORG}/${name}/pulls/${Number(pr)}/files?per_page=100&page=${page}`, { token });
        for (const f of files ?? []) {
          if (want.has(f.filename) && typeof f.patch === "string") lines.set(f.filename, annotatePatch(f.patch).lines);
        }
        if (!files || files.length < 100) break;
      }
      return lines;
    },

    // --- the Worker's own review (review-run.js): reads, with a read-only
    // token for one repository, and the commit status.

    async pullRequest(repoFull, pr) {
      const name = nameOf(repoFull);
      return app.call("GET", `/repos/${ORG}/${name}/pulls/${Number(pr)}`, { token: await app.installationToken([name], READ_SCOPE) });
    },

    // One page of the pull request's files (100 a page; GitHub lists 3,000 at most).
    async listFiles(repoFull, pr, page) {
      const name = nameOf(repoFull);
      return app.call("GET", `/repos/${ORG}/${name}/pulls/${Number(pr)}/files?per_page=100&page=${Number(page)}`, { token: await app.installationToken([name], READ_SCOPE) });
    },

    // A comparison of two commits: its status, merge base and (first page) files.
    async compare(repoFull, base, head) {
      const name = nameOf(repoFull);
      if (![base, head].every((x) => /^[0-9a-f]{40}$/.test(String(x)))) throw new Error("compare takes two commit ids");
      return app.call("GET", `/repos/${ORG}/${name}/compare/${base}...${head}?per_page=100`, { token: await app.installationToken([name], READ_SCOPE) });
    },

    // A blob's bytes (GitHub sends them base64-encoded), or null if it is gone. With maxBytes, a blob that cannot fit is never read whole: the answer is cut off at the size that many bytes make in GitHub's JSON (base64, a line break every 60 characters, a little else), and the result is {tooLarge: true, bytes: empty, size: Infinity}.
    async blob(repoFull, sha, { maxBytes } = {}) {
      const name = nameOf(repoFull);
      if (!/^[0-9a-f]{40}$/.test(String(sha))) throw new Error("not a blob id");
      try {
        const out = await app.call("GET", `/repos/${ORG}/${name}/git/blobs/${sha}`, { token: await app.installationToken([name], READ_SCOPE), timeoutMs: READ_TIMEOUT_MS, ...(maxBytes > 0 ? { maxBytes: Math.ceil(maxBytes * 1.4) + 4096 } : {}) });
        return { bytes: base64Bytes(out?.content ?? ""), size: Number(out?.size) || 0 };
      } catch (e) {
        if (e.status === 404) return null;
        if (e.tooLarge) return { bytes: new Uint8Array(0), size: Number.POSITIVE_INFINITY, tooLarge: true };
        throw e;
      }
    },

    // A file's blob id at a commit, or null when the file is not there.
    async fileSha(repoFull, path, ref) {
      const name = nameOf(repoFull);
      if (!/^[0-9a-f]{40}$/.test(String(ref))) throw new Error("not a commit id");
      const enc = String(path).split("/").map(encodeURIComponent).join("/");
      try {
        const out = await app.call("GET", `/repos/${ORG}/${name}/contents/${enc}?ref=${ref}`, { token: await app.installationToken([name], READ_SCOPE) });
        return Array.isArray(out) || out?.type !== "file" ? null : out.sha ?? null;
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
    },

    // A file's blob id on the repository's default branch, or null when it
    // is not there. Used for the canonical Tankster kit, which other
    // repositories vendor byte for byte.
    async defaultBranchFileSha(repoFull, path) {
      const name = nameOf(repoFull);
      const parts = String(path).split("/");
      const file = parts.pop();
      // The folder's listing carries each file's blob id without its content.
      const dir = parts.map(encodeURIComponent).join("/");
      try {
        const out = await app.call("GET", `/repos/${ORG}/${name}/contents/${dir}`, { token: await app.installationToken([name], READ_SCOPE), timeoutMs: READ_TIMEOUT_MS });
        const hit = Array.isArray(out) ? out.find((x) => x?.name === file && x?.type === "file") : null;
        return typeof hit?.sha === "string" ? hit.sha : null;
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
    },

    // Every file of a commit (a tree, recursive), for the review's context.
    // GitHub cuts a very large tree and says so (truncated).
    async tree(repoFull, sha) {
      const name = nameOf(repoFull);
      if (!/^[0-9a-f]{40}$/.test(String(sha))) throw new Error("not a commit id");
      return app.call("GET", `/repos/${ORG}/${name}/git/trees/${sha}?recursive=1`, { token: await app.installationToken([name], READ_SCOPE), timeoutMs: READ_TIMEOUT_MS });
    },

    // Where a name is used in the repository (code search of its default
    // branch), with the matching fragments. Needs no more than contents:read.
    async searchCode(repoFull, symbol) {
      const name = nameOf(repoFull);
      if (!/^[A-Za-z_$][\w$]{2,79}$/.test(String(symbol))) throw new Error("not a name to search for");
      const q = encodeURIComponent(`"${symbol}" repo:${ORG}/${name}`);
      const out = await app.call("GET", `/search/code?q=${q}&per_page=10`, { token: await app.installationToken([name], READ_SCOPE), accept: "application/vnd.github.text-match+json", timeoutMs: READ_TIMEOUT_MS });
      return Array.isArray(out?.items) ? out.items : [];
    },

    // A repository custom property's value (an org property such as
    // sentry_status), or null when it is unset. Needs only metadata:read.
    async repoProperty(repoFull, property) {
      const name = nameOf(repoFull);
      const out = await app.call("GET", `/repos/${ORG}/${name}/properties/values`, { token: await app.installationToken([name], READ_SCOPE), timeoutMs: READ_TIMEOUT_MS });
      const hit = Array.isArray(out) ? out.find((p) => p?.property_name === property) : null;
      return typeof hit?.value === "string" ? hit.value : null;
    },

    // A text file on the repository's default branch (at most 1 MB, as the
    // contents API sends it), or null when it is not there or not a file.
    async file(repoFull, path) {
      const name = nameOf(repoFull);
      const enc = String(path).split("/").map(encodeURIComponent).join("/");
      try {
        const out = await app.call("GET", `/repos/${ORG}/${name}/contents/${enc}`, { token: await app.installationToken([name], READ_SCOPE) });
        if (Array.isArray(out) || out?.type !== "file" || typeof out.content !== "string") return null;
        return new TextDecoder().decode(base64Bytes(out.content));
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
    },

    // The commit status the merge gate reads (needs the App's statuses:write).
    // state: pending, success, failure or error. Returns false when the App
    // does not have that permission yet, rather than failing the review.
    async setStatus(repoFull, sha, state, description) {
      const name = nameOf(repoFull);
      if (!/^[0-9a-f]{40}$/.test(String(sha))) return false;
      let token;
      try {
        token = await app.installationToken([name], STATUS_SCOPE);
      } catch (e) {
        if (e.status === 403 || e.status === 422) return false;
        throw e;
      }
      await app.call("POST", `/repos/${ORG}/${name}/statuses/${sha}`, {
        token,
        body: { state, context: STATUS_CONTEXT, description: String(description).slice(0, 140) },
      });
      return true;
    },

    // event: COMMENT, or REQUEST_CHANGES while the review has findings (as
    // CodeRabbit's Automatic Approvals do). Returns {inline, event}: event is
    // what GitHub filed, COMMENT when it refused the decision itself.
    async postReview(repoFull, pr, { commitId, body, comments, event = "COMMENT" }) {
      const name = nameOf(repoFull);
      if (!REVIEW_EVENTS.has(event)) throw new Error("not a review event");
      const token = await app.installationToken([name], PR_SCOPE);
      const path = `/repos/${ORG}/${name}/pulls/${Number(pr)}/reviews`;
      try {
        await app.call("POST", path, { token, body: { commit_id: commitId, event, body, comments } });
        return { inline: comments.length, event };
      } catch (e) {
        if (e.status !== 422) throw e;
        // A comment position GitHub refuses, or the commit left the PR: keep
        // every finding, in the body.
        // Each comment's first line only (labels and title), so the list stays
        // readable and well inside GitHub's size limit.
        const listed = comments.map((c) => `- \`${codeSpan(c.path)}:${c.line}\`: ${String(c.body).split("\n")[0].slice(0, 300)}`).join("\n");
        const text = [body, `Reviewed commit ${String(commitId).slice(0, 7)}.`, listed && `#### Findings (GitHub would not place them inline)\n\n${listed}`]
          .filter(Boolean)
          .join("\n\n");
        let filed = event;
        try {
          await app.call("POST", path, { token, body: { event, body: text } });
        } catch (e2) {
          // Refused for the event itself (GitHub allows no decision on some
          // pull requests): the findings are still posted, as a comment.
          if (e2.status !== 422 || event === "COMMENT") throw e2;
          await app.call("POST", path, { token, body: { event: "COMMENT", body: text } });
          filed = "COMMENT";
        }
        return { inline: 0, event: filed };
      }
    },

    // --- approvals, threads and the summary comment (CodeRabbit parity) ---

    // An approval of exactly the commit that was checked: GitHub refuses it if
    // that commit is no longer the PR's (the caller checks the head first).
    // false when GitHub refuses it (422: the commit left the PR, or the App
    // may not approve this pull request), rather than an error retried for ever.
    async approve(repoFull, pr, { commitId, body }) {
      const name = nameOf(repoFull);
      if (!SHA.test(String(commitId))) throw new Error("approve takes a commit id");
      const token = await app.installationToken([name], PR_SCOPE);
      try {
        await app.call("POST", `/repos/${ORG}/${name}/pulls/${Number(pr)}/reviews`, {
          token,
          // The marker only, when there is no text: it shows nothing.
          body: { commit_id: commitId, event: "APPROVE", body: body ? `${MARKER}\n${body}` : MARKER },
        });
        return true;
      } catch (e) {
        if (e.status === 422) return false;
        throw e;
      }
    },

    // The App's own review decision as GitHub counts it: its latest review
    // that approved, requested changes or was dismissed (comments change
    // nothing), with the ids of every approval of its own never dismissed (a
    // renewed approval leaves the older one listed too, and GitHub keeps one a
    // later change request overrode listed as approved, so a withdrawal
    // dismisses them all). {state, commitId, id, approvedIds, truncated}, or
    // null. truncated: ten full pages were read and there may be more, so the
    // answer may be out of date; then state is null if none of the App's
    // decisions was among them.
    async reviewDecision(repoFull, pr, botLogin) {
      const name = nameOf(repoFull);
      const token = await app.installationToken([name], PR_SCOPE);
      let last = null;
      const approvedIds = [];
      // Change requests of the App's that still count (a dismissed one reads
      // as DISMISSED), each marked by whether a review's findings made it
      // (its body carries the findings record) or a withdrawal did.
      const changes = [];
      let truncated = false;
      for (let page = 1; page <= 10; page++) {
        const list = await app.call("GET", `/repos/${ORG}/${name}/pulls/${Number(pr)}/reviews?per_page=100&page=${page}`, { token });
        for (const r of list ?? []) {
          if (r?.user?.type !== "Bot" || r.user.login !== botLogin || !DECISIONS.has(r.state)) continue;
          last = { state: r.state, commitId: r.commit_id ?? null, id: r.id ?? null };
          if (r.state === "APPROVED" && Number.isSafeInteger(r.id)) approvedIds.push(r.id);
          if (r.state === "CHANGES_REQUESTED" && Number.isSafeInteger(r.id)) changes.push({ id: r.id, findings: parseFindingsBlock(r.body) !== null });
        }
        if (!list || list.length < 100) break;
        if (page === 10) truncated = true;
      }
      // Nothing of the App's in ten full pages is not "never decided": the
      // answer is unknown (state null), so a caller approves nothing.
      if (!last) return truncated ? { state: null, commitId: null, id: null, approvedIds, changes, truncated } : null;
      return { ...last, approvedIds, changes, truncated };
    },

    // Withdraws one of the App's own reviews (an approval no longer true), as
    // CodeRabbit withdraws its approval. False when GitHub refuses.
    async dismissReview(repoFull, pr, reviewId, message) {
      const name = nameOf(repoFull);
      if (!Number.isSafeInteger(reviewId)) throw new Error("not a review id");
      const token = await app.installationToken([name], PR_SCOPE);
      try {
        await app.call("PUT", `/repos/${ORG}/${name}/pulls/${Number(pr)}/reviews/${reviewId}/dismissals`, { token, body: { message, event: "DISMISS" } });
        return true;
      } catch (e) {
        if (e.status === 422 || e.status === 403) return false;
        throw e;
      }
    },

    // The App's own review threads (the first comment is the App's), with the
    // finding each is about. botLogin as GraphQL names it: the slug, no [bot].
    async ownThreads(repoFull, pr, botLogin) {
      const name = nameOf(repoFull);
      const token = await app.installationToken([name], THREAD_SCOPE);
      const out = [];
      let after = null;
      for (let page = 0; page < 20; page++) {
        // Who resolved a thread can be unreadable to the App (GitHub answers
        // "Resource not accessible by integration" for that field). That one
        // field is then read as an unknown resolver, which never counts as a
        // writer, rather than failing the whole read and so the review.
        const skipped = [];
        const data = await graphql(token, THREADS_QUERY, { owner: ORG, name, pr: Number(pr), after }, { tolerate: RESOLVER_FIELD, skipped });
        const unreadable = new Set(skipped.map((p) => p[4]));
        const conn = data?.repository?.pullRequest?.reviewThreads;
        // A tolerated error must leave the thread itself: if GitHub nulled the
        // whole node, a thread would be missing, and an approval could follow.
        if ([...unreadable].some((i) => !conn?.nodes?.[i])) throw new Error("GitHub GraphQL failed: a review thread could not be read");
        for (const [i, t] of (conn?.nodes ?? []).entries()) {
          const c = t?.comments?.nodes?.[0];
          if (!c || String(c.author?.login ?? "").toLowerCase() !== String(botLogin).toLowerCase()) continue;
          out.push({
            id: t.id, resolved: Boolean(t.isResolved), outdated: Boolean(t.isOutdated), path: t.path ?? null,
            line: Number.isInteger(t.line) ? t.line : null, originalLine: Number.isInteger(t.originalLine) ? t.originalLine : null,
            // fullDatabaseId (a BigInt, sent as a string): review comment ids
            // are past 2^31 now, where the old Int databaseId fails.
            commentId: commentIdOf(c.fullDatabaseId ?? c.databaseId), body: String(c.body ?? ""), diffHunk: String(c.diffHunk ?? ""),
            originalCommit: c.originalCommit?.oid ?? null, findingId: findingIdOf(c.body),
            // Resolved with no resolver to read (a deleted account, one GitHub
            // won't show, or the field refused): unknown, never taken as a writer.
            resolvedBy: t.resolvedBy?.login ?? (t.isResolved ? UNKNOWN_RESOLVER : null),
            // Has this App already answered in the thread (so a person may have reopened it)?
            repliedByUs: (t.tail?.nodes ?? []).some((n) => String(n?.body ?? "").includes(MARKER)),
          });
        }
        if (!conn?.pageInfo?.hasNextPage) return out;
        after = conn.pageInfo.endCursor;
      }
      // Never a partial list: open threads past it would go unseen, and an
      // approval follow. The caller fails and tries again later.
      throw new Error("too many review threads to list");
    },

    // The pull request's conversation: comments, review bodies and review
    // threads with their replies (the first comment and the latest four).
    // Bounded: three pages of 100 comments and of reviews, four pages of 50
    // threads. GitHub lists oldest first, so a pull request past a bound loses
    // its newest, and `more` says so. A thread page that fails ends the list
    // there (the comments and reviews already read are kept), and says so too.
    async conversation(repoFull, pr) {
      const name = nameOf(repoFull);
      const token = await app.installationToken([name], CONTEXT_SCOPE);
      let moreTalk = false;
      const pages = async (path) => {
        const out = [];
        for (let page = 1; page <= 3; page++) {
          const got = await app.call("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`, { token });
          if (!Array.isArray(got)) break;
          out.push(...got);
          if (got.length < 100) break;
          if (page === 3) moreTalk = true;
        }
        return out;
      };
      const person = (u, assoc) => ({ login: String(u?.login ?? ""), type: u?.type ?? null, association: assoc ?? null });
      const comments = (await pages(`/repos/${ORG}/${name}/issues/${Number(pr)}/comments`)).map((c) => ({ id: c.id, ...person(c.user, c.author_association), body: String(c.body ?? ""), at: c.created_at ?? null }));
      const reviews = (await pages(`/repos/${ORG}/${name}/pulls/${Number(pr)}/reviews`)).map((r) => ({ id: r.id, ...person(r.user, r.author_association), state: r.state ?? "", body: String(r.body ?? ""), at: r.submitted_at ?? null }));
      const threads = [];
      let after = null;
      let more = false;
      try {
        for (let page = 0; page < 4; page++) {
          const data = await graphql(token, CONVERSATION_QUERY, { owner: ORG, name, pr: Number(pr), after }, { tolerate: RESOLVER_FIELD });
          const conn = data?.repository?.pullRequest?.reviewThreads;
          for (const t of conn?.nodes ?? []) {
            const seen = new Set();
            const said = [...(t.head?.nodes ?? []), ...(t.tail?.nodes ?? [])].filter((c) => c && !seen.has(c.id) && seen.add(c.id));
            threads.push({
              id: t.id, resolved: Boolean(t.isResolved), outdated: Boolean(t.isOutdated), path: t.path ?? null,
              line: Number.isInteger(t.line) ? t.line : null, originalLine: Number.isInteger(t.originalLine) ? t.originalLine : null,
              resolvedBy: t.resolvedBy?.login ?? (t.isResolved ? UNKNOWN_RESOLVER : null),
              comments: said.map((c) => ({ login: String(c?.author?.login ?? ""), type: c?.author?.__typename === "Bot" ? "Bot" : "User", association: c?.authorAssociation ?? null, body: String(c?.body ?? ""), at: c?.createdAt ?? null })),
            });
          }
          more = Boolean(conn?.pageInfo?.hasNextPage);
          if (!more) break;
          after = conn.pageInfo.endCursor;
        }
      } catch {
        more = true;
      }
      return { comments, reviews, threads, moreThreads: more, moreTalk };
    },

    // What the checks, statuses and workflow runs say about one commit. Each
    // part that cannot be read (a permission the App lacks, say) is left out
    // and named in `missing`; the others are still returned.
    async ciState(repoFull, sha) {
      const name = nameOf(repoFull);
      if (!SHA.test(String(sha))) throw new Error("not a commit id");
      const token = await app.installationToken([name], CI_SCOPE);
      const missing = [];
      let truncated = false;
      const read = async (what, path, pick) => {
        try {
          return pick(await app.call("GET", path, { token }));
        } catch (e) {
          missing.push(what);
          return [];
        }
      };
      const base = `/repos/${ORG}/${name}`;
      const failingIds = [];
      const checks = await read("checks", `${base}/commits/${sha}/check-runs?per_page=100`, (r) => {
        if ((r?.total_count ?? 0) > 100) truncated = true;
        return (r?.check_runs ?? []).map((c, at) => {
          // Not this App's own check: summariseCi never shows it, so it must
          // not use one of the two annotation reads.
          if (FAILED_CHECK.has(c.conclusion) && Number.isSafeInteger(c.id) && !OWN_CHECK.test(String(c.name ?? ""))) failingIds.push([c.id, c.name, at]);
          return { name: c.name, status: c.status, conclusion: c.conclusion, title: c.output?.title ?? "", summary: String(c.output?.summary ?? "").slice(0, 400) };
        });
      });
      // Where the failing checks say the problem is (a linter's or a test
      // runner's line annotations): two checks, ten lines each, at most.
      // Best effort: a check whose annotations cannot be read just has none,
      // and "annotations" is named once among the parts not read. Each one
      // keeps the place of its check in `checks` (at), since two checks can
      // share a name. GitHub Actions' own runner notes (path ".github", such
      // as "Process completed with exit code 1") point at no code: left out.
      const annotations = [];
      for (const [id, check, at] of failingIds.slice(0, MAX_ANNOTATED_CHECKS)) {
        try {
          const list = await app.call("GET", `${base}/check-runs/${id}/annotations?per_page=${MAX_ANNOTATIONS}`, { token });
          // Not a list throws here too (no slice), and is named like a refusal.
          for (const a of list.slice(0, MAX_ANNOTATIONS)) {
            if (typeof a?.path !== "string" || !a.path || a.path === ".github") continue;
            const message = [a.title, a.message].filter((x) => typeof x === "string" && x.trim()).join(": ").slice(0, 400);
            if (!message) continue;
            annotations.push({ check: String(check ?? ""), at, path: a.path, line: Number.isInteger(a.start_line) && a.start_line > 0 ? a.start_line : null, level: ANNOTATION_LEVELS.has(a.annotation_level) ? a.annotation_level : "notice", message });
          }
        } catch {
          if (!missing.includes("annotations")) missing.push("annotations");
        }
      }
      const statuses = await read("statuses", `${base}/commits/${sha}/status?per_page=100`, (r) => (r?.statuses ?? []).map((x) => ({ context: x.context, state: x.state, description: x.description ?? "" })));
      const runs = await read("workflow runs", `${base}/actions/runs?head_sha=${sha}&per_page=30`, (r) => (r?.workflow_runs ?? []).map((x) => ({ name: x.name, status: x.status, conclusion: x.conclusion, event: x.event })));
      return { checks, statuses, runs, missing, truncated, annotations };
    },

    // Throws with refused set when GitHub will not let the App resolve the
    // thread: resolveReviewThread needs the App's Contents permission to be
    // write, and Pull requests: write alone is refused ("Resource not
    // accessible by integration"). Callers treat that as final, never as a
    // failure to retry.
    async resolveThread(repoFull, threadId) {
      const name = nameOf(repoFull);
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(String(threadId))) throw new Error("not a thread id");
      let token;
      try {
        token = await app.installationToken([name], RESOLVE_SCOPE);
      } catch (e) {
        // Only GitHub refusing the permission (422, or 403) means the
        // installation lacks contents:write: say so, and try with the thread
        // scope (GitHub then refuses, which the caller handles as final). An
        // outage or a timeout is thrown as it is, so the caller retries it.
        if (e?.status !== 422 && e?.status !== 403) throw e;
        log({ ev: "resolve_scope_not_granted", repo: repoFull, status: e.status });
        token = await app.installationToken([name], THREAD_SCOPE);
      }
      let data;
      try {
        data = await graphql(token, RESOLVE_MUTATION, { id: threadId });
      } catch (e) {
        // Only this mutation's refusal is marked final (isRefusal): a refused
        // read elsewhere is never taken for a resolved thread.
        if (e?.forbidden) e.refused = true;
        throw e;
      }
      return data?.resolveReviewThread?.thread?.isResolved === true;
    },

    // A reply in a review thread (any thread of this pull request), marked as ours.
    async replyToThread(repoFull, pr, commentId, body) {
      const name = nameOf(repoFull);
      if (!Number.isSafeInteger(commentId)) throw new Error("not a comment id");
      const token = await app.installationToken([name], PR_SCOPE);
      await app.call("POST", `/repos/${ORG}/${name}/pulls/${Number(pr)}/comments/${commentId}/replies`, { token, body: { body: `${MARKER}\n${body}` } });
    },

    async editReviewComment(repoFull, commentId, body) {
      const name = nameOf(repoFull);
      if (!Number.isSafeInteger(commentId)) throw new Error("not a comment id");
      const token = await app.installationToken([name], PR_SCOPE);
      await app.call("PATCH", `/repos/${ORG}/${name}/pulls/comments/${commentId}`, { token, body: { body } });
    },

    // The one summary comment, edited in place on every review (CodeRabbit's
    // walkthrough comment does the same). A new one only when it is missing.
    // Returns its id.
    async upsertSummary(repoFull, pr, commentId, body) {
      const name = nameOf(repoFull);
      const token = await app.installationToken([name], PR_SCOPE);
      const text = { body: `${MARKER}\n${body}` };
      if (Number.isSafeInteger(commentId)) {
        try {
          await app.call("PATCH", `/repos/${ORG}/${name}/issues/comments/${commentId}`, { token, body: text });
          return commentId;
        } catch (e) {
          if (e.status !== 404) throw e;
        }
      }
      const made = await app.call("POST", `/repos/${ORG}/${name}/issues/${Number(pr)}/comments`, { token, body: text });
      return made?.id ?? null;
    },
  };

  // GraphQL answers 200 with errors: those are failures too.
  // tolerate(path): errors at such paths leave that field null and are
  // returned in `skipped`, so one unreadable field does not fail the read.
  // Any other error fails it, naming the field.
  async function graphql(token, query, variables, { tolerate = null, skipped = null } = {}) {
    const out = await app.call("POST", "/graphql", { token, body: { query, variables } });
    if (Array.isArray(out?.errors) && out.errors.length) {
      const fatal = out.errors.filter((e) => !(tolerate && Array.isArray(e?.path) && tolerate(e.path)));
      if (fatal.length || !out?.data) {
        const e0 = fatal[0] ?? out.errors[0];
        const where = Array.isArray(e0?.path) ? ` (at ${e0.path.join(".").slice(0, 120)})` : "";
        const err = new Error(`GitHub GraphQL failed: ${String(e0?.message ?? "error").slice(0, 120)}${where}`);
        // GitHub refused the App this field or mutation for want of a
        // permission: asking again cannot change the answer.
        if (e0?.type === "FORBIDDEN" || /not accessible by integration/i.test(String(e0?.message ?? ""))) err.forbidden = true;
        throw err;
      }
      if (skipped) for (const e of out.errors) skipped.push(e.path);
    }
    return out?.data ?? null;
  }
}

const SHA = /^[0-9a-f]{40}$/;
const REVIEW_EVENTS = new Set(["COMMENT", "REQUEST_CHANGES", "APPROVE"]);
const DECISIONS = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);
// The resolver of a thread GitHub would not show: never a writer (hasLevel
// refuses a login of this shape without asking GitHub).
export const UNKNOWN_RESOLVER = "(unreadable)";
// Whether resolveThread's error is GitHub refusing the App the permission:
// final, so not retried.
export const isRefusal = (e) => e?.refused === true;
// repository.pullRequest.reviewThreads.nodes.<i>.resolvedBy, and nothing else.
const RESOLVER_FIELD = (p) => p.length === 6 && p[0] === "repository" && p[1] === "pullRequest" && p[2] === "reviewThreads"
  && p[3] === "nodes" && Number.isInteger(p[4]) && p[5] === "resolvedBy";
// Check conclusions that count as failing, and how much of their annotations is read.
const FAILED_CHECK = new Set(["failure", "timed_out", "startup_failure"]);
const MAX_ANNOTATED_CHECKS = 2;
const MAX_ANNOTATIONS = 10;
// This App's own check run, by name (as conversation.js summariseCi tells it).
const OWN_CHECK = /tankster ai review/i;
const ANNOTATION_LEVELS = new Set(["failure", "warning", "notice"]);

const THREADS_QUERY = `query($owner: String!, $name: String!, $pr: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      reviewThreads(first: 50, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved isOutdated path line originalLine resolvedBy { login }
          comments(first: 1) { nodes { fullDatabaseId author { login } body diffHunk originalCommit { oid } } }
          tail: comments(last: 3) { nodes { body } }
        }
      }
    }
  }
}`;
// Every comment of every review thread (the replies too), with who wrote it.
const CONVERSATION_QUERY = `query($owner: String!, $name: String!, $pr: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      reviewThreads(first: 50, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved isOutdated path line originalLine resolvedBy { login }
          head: comments(first: 1) { nodes { id author { login __typename } authorAssociation body createdAt } }
          tail: comments(last: 4) { nodes { id author { login __typename } authorAssociation body createdAt } }
        }
      }
    }
  }
}`;
const RESOLVE_MUTATION = `mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }`;
