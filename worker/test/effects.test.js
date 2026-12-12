import { test } from "node:test";
import assert from "node:assert/strict";
import { READ_TIMEOUT_MS, commentIdOf, createEffects, isRefusal, MARKER, UNKNOWN_RESOLVER } from "../src/effects.js";

function fakeApp(respond = () => ({})) {
  const log = { tokens: [], calls: [] };
  return {
    log,
    async installationToken(repos, permissions, opts) { log.tokens.push({ repos, permissions, ...(opts ? { opts } : {}) }); return `tok-${repos.join(",")}`; },
    async call(method, path, opts) {
      log.calls.push({ method, path, ...opts });
      const out = respond(method, path, opts);
      if (out instanceof Error) throw out;
      return out;
    },
  };
}

test("dispatch: an actions:write token for ai-review only, the runner on main, just the job id", async () => {
  const app = fakeApp();
  await createEffects({}, { app }).dispatch("job.123");
  assert.deepEqual(app.log.tokens, [{ repos: ["ai-review"], permissions: { actions: "write" } }]);
  assert.equal(app.log.calls[0].path, "/repos/TanksterAI/ai-review/actions/workflows/runner.yml/dispatches");
  assert.deepEqual(app.log.calls[0].body, { ref: "main", inputs: { job: "job.123" } });
});

test("prLines: the RIGHT-side lines of the PR's own files, across pages", async () => {
  const page1 = Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}.js`, patch: "@@ -1,1 +1,2 @@\n a\n+b" }));
  const app = fakeApp((m, path) => (path.endsWith("&page=1") ? page1 : [{ filename: "last.js", patch: "@@ -0,0 +5,1 @@\n+x" }, { filename: "bin.png" }]));
  const lines = await createEffects({}, { app }).prLines("TanksterAI/x", 3, ["f0.js", "last.js", "f0.js"]);
  assert.equal(lines.size, 2, "only the files asked for are parsed");
  assert.deepEqual([...lines.get("f0.js")], [1, 2]);
  assert.deepEqual([...lines.get("last.js")], [5]);
  assert.equal(app.log.calls.length, 2);
  // Paging stops once every named file is found; nothing named, no calls.
  const early = fakeApp(() => page1);
  await createEffects({}, { app: early }).prLines("TanksterAI/x", 3, ["f0.js"]);
  assert.equal(early.log.calls.length, 1);
  const none = fakeApp(() => page1);
  assert.equal((await createEffects({}, { app: none }).prLines("TanksterAI/x", 3, [])).size, 0);
  assert.equal(none.log.calls.length, 0);
});

test("comment: one repo, pull_requests:write, marked as the bot's", async () => {
  const app = fakeApp();
  await createEffects({}, { app }).comment("TanksterAI/browser-relay", 39, "hello");
  assert.deepEqual(app.log.tokens[0], { repos: ["browser-relay"], permissions: { pull_requests: "write" } });
  assert.equal(app.log.calls[0].path, "/repos/TanksterAI/browser-relay/issues/39/comments");
  assert.equal(app.log.calls[0].body.body, `${MARKER}\nhello`);
});

test("only TanksterAI repositories are ever touched", async () => {
  const fx = createEffects({}, { app: fakeApp() });
  for (const bad of ["evil/repo", "TanksterAI", "TanksterAI/a/b", ""]) {
    await assert.rejects(fx.comment(bad, 1, "x"));
    await assert.rejects(fx.cloneToken(bad));
  }
});

test("writers: everyone with write access, from the collaborators list in pages of 100, marked incomplete past ten", async () => {
  const people = (n, from = 0) => Array.from({ length: n }, (_, i) => ({ login: `User-${from + i}`, permissions: { pull: true, push: (from + i) % 2 === 0 } }));
  const one = fakeApp((m, path) => (path.includes("page=1") ? [
    ...people(3),
    // Each way GitHub says write access, alone: the admin or maintain flag,
    // or the role name (a custom role built on write names its own).
    { login: "Boss", permissions: { admin: true } },
    { login: "Lead", permissions: { maintain: true } },
    { login: "Role", role_name: "write" },
    { login: "Reader", role_name: "read", permissions: { pull: true } },
    { login: "Triager", role_name: "triage", permissions: { triage: true, pull: true } },
  ] : []));
  const w = await createEffects({}, { app: one }).writers("TanksterAI/x");
  assert.equal(w.complete, true);
  // Logins compared without case (GitHub's are case-insensitive).
  assert.deepEqual([...w.logins].sort(), ["boss", "lead", "role", "user-0", "user-2"]);
  // A missing page reads as the end, never as an error.
  const none = fakeApp(() => null);
  assert.deepEqual(await createEffects({}, { app: none }).writers("TanksterAI/x"), { logins: new Set(), complete: true });
  const call = one.log.calls[0];
  assert.equal(call.method, "GET");
  assert.match(call.path, /^\/repos\/TanksterAI\/x\/collaborators\?affiliation=all&per_page=100&page=1$/);
  // Ten full pages: there may be more, so it is incomplete.
  const pageOf = (path) => Number(new URL(path, "https://x").searchParams.get("page"));
  const many = fakeApp((m, path) => people(100, (pageOf(path) - 1) * 100));
  const big = await createEffects({}, { app: many }).writers("TanksterAI/x");
  assert.equal(big.complete, false);
  assert.deepEqual(many.log.calls.map((c) => pageOf(c.path)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], "ten pages, in order");
  assert.ok(big.logins.has("user-998"), "a writer from page 10 is read");
});

test("canWrite: write, maintain and admin; not read, not unknown users, not odd logins", async () => {
  const levels = { a: "write", b: "maintain", c: "admin", d: "read", e: "triage" };
  const app = fakeApp((m, path) => {
    const login = path.split("/")[5];
    if (login === "ghost") return Object.assign(new Error("nf"), { status: 404 });
    return { permission: levels[login] };
  });
  const fx = createEffects({}, { app });
  for (const [login, ok] of [["a", true], ["b", true], ["c", true], ["d", false], ["e", false], ["ghost", false]]) {
    assert.equal(await fx.canWrite("TanksterAI/x", login), ok, login);
  }
  assert.equal(await fx.canWrite("TanksterAI/x", "../admin"), false);
  assert.deepEqual(app.log.tokens[0].permissions, { pull_requests: "write" });
});

test("canMaintain: maintain and admin only; write, read, unknown users and odd logins are refused", async () => {
  const levels = { a: "write", b: "maintain", c: "admin", d: "read" };
  const app = fakeApp((m, path) => {
    const login = path.split("/")[5];
    if (login === "ghost") return Object.assign(new Error("nf"), { status: 404 });
    // As the live API answers: the legacy field folds maintain into write.
    const legacy = { maintain: "write", triage: "read" }[levels[login]] ?? levels[login];
    return { permission: legacy, role_name: levels[login] };
  });
  const fx = createEffects({}, { app });
  for (const [login, ok] of [["a", false], ["b", true], ["c", true], ["d", false], ["ghost", false]]) {
    assert.equal(await fx.canMaintain("TanksterAI/x", login), ok, login);
  }
  assert.equal(await fx.canWrite("TanksterAI/x", "b"), true, "a maintainer is also a writer");
  assert.equal(await fx.canMaintain("TanksterAI/x", "../admin"), false);
});

test("cloneToken is read-only and fresh for every run (the runner revokes it)", async () => {
  const app = fakeApp();
  await createEffects({}, { app }).cloneToken("TanksterAI/browser-relay");
  assert.deepEqual(app.log.tokens[0], {
    repos: ["browser-relay"], permissions: { contents: "read", pull_requests: "read" }, opts: { fresh: true },
  });
});

test("postReview falls back to a body-only review on a 422", async () => {
  let first = true;
  const app = fakeApp(() => {
    if (first) { first = false; return Object.assign(new Error("unprocessable"), { status: 422 }); }
    return {};
  });
  const out = await createEffects({}, { app }).postReview("TanksterAI/x", 3, {
    commitId: "a".repeat(40), body: "B", comments: [{ path: "a.js", line: 2, body: "fix\nthis" }],
  });
  assert.equal(out.inline, 0);
  const second = app.log.calls[1].body;
  assert.equal(second.commit_id, undefined);
  // Each comment's first line only.
  assert.match(second.body, /`a\.js:2`: fix$/);
});

test("postReview's fallback keeps a hostile path inside its code span", async () => {
  let first = true;
  const app = fakeApp(() => {
    if (first) { first = false; return Object.assign(new Error("unprocessable"), { status: 422 }); }
    return {};
  });
  await createEffects({}, { app }).postReview("TanksterAI/x", 3, {
    commitId: "a".repeat(40), body: "B", comments: [{ path: "x`@octocat <img src=//e/t.png>\n# h.js", line: 2, body: "t" }],
  });
  const line = app.log.calls[1].body.body.split("\n").find((l) => l.startsWith("- `"));
  assert.equal((line.match(/`/g) || []).length, 2);
  assert.doesNotMatch(line, /@[a-z]|<[a-z]/);
});

// --- the Worker's own review (review-run.js) --------------------------------

const err = (status) => Object.assign(new Error(`GitHub ${status}`), { status });

test("the review's reads use a read-only token for the one repository, and nothing else", async () => {
  const app = fakeApp((m, path) => (path.includes("/contents/") ? { type: "file", sha: "f".repeat(40) } : path.includes("/git/blobs/") ? { content: btoa("hi\n"), size: 3 } : []));
  const fx = createEffects({}, { app });
  await fx.pullRequest("TanksterAI/x", 7);
  await fx.listFiles("TanksterAI/x", 7, 2);
  await fx.compare("TanksterAI/x", "a".repeat(40), "b".repeat(40));
  const blob = await fx.blob("TanksterAI/x", "c".repeat(40));
  assert.equal(new TextDecoder().decode(blob.bytes), "hi\n");
  assert.equal(await fx.fileSha("TanksterAI/x", "dir/a b.js", "d".repeat(40)), "f".repeat(40));
  assert.ok(app.log.tokens.every((t) => t.repos.join() === "x" && JSON.stringify(t.permissions) === JSON.stringify({ contents: "read", pull_requests: "read" })));
  assert.deepEqual(app.log.calls.map((c) => [c.method, c.path]), [
    ["GET", "/repos/TanksterAI/x/pulls/7"],
    ["GET", "/repos/TanksterAI/x/pulls/7/files?per_page=100&page=2"],
    ["GET", `/repos/TanksterAI/x/compare/${"a".repeat(40)}...${"b".repeat(40)}?per_page=100`],
    ["GET", `/repos/TanksterAI/x/git/blobs/${"c".repeat(40)}`],
    ["GET", `/repos/TanksterAI/x/contents/dir/a%20b.js?ref=${"d".repeat(40)}`],
  ]);
});

test("reads refuse anything but commit ids, and a missing file or blob is null, not an error", async () => {
  const fx = createEffects({}, { app: fakeApp(() => err(404)) });
  await assert.rejects(fx.compare("TanksterAI/x", "main", "b".repeat(40)));
  await assert.rejects(fx.blob("TanksterAI/x", "../x"));
  await assert.rejects(fx.fileSha("TanksterAI/x", "a.js", "HEAD"));
  assert.equal(await fx.blob("TanksterAI/x", "c".repeat(40)), null);
  assert.equal(await fx.fileSha("TanksterAI/x", "a.js", "d".repeat(40)), null);
  // A directory at that path is not a file.
  assert.equal(await createEffects({}, { app: fakeApp(() => [{ type: "file" }]) }).fileSha("TanksterAI/x", "src", "d".repeat(40)), null);
  await assert.rejects(createEffects({}, { app: fakeApp(() => err(500)) }).blob("TanksterAI/x", "c".repeat(40)));
});

test("the commit status: a statuses:write token, the fixed context, a bounded description; false without the permission", async () => {
  const app = fakeApp(() => ({}));
  const fx = createEffects({}, { app });
  assert.equal(await fx.setStatus("TanksterAI/x", "e".repeat(40), "success", "x".repeat(300)), true);
  assert.deepEqual(app.log.tokens.at(-1).permissions, { statuses: "write" });
  const c = app.log.calls.at(-1);
  assert.equal(c.path, `/repos/TanksterAI/x/statuses/${"e".repeat(40)}`);
  assert.equal(c.body.context, "Tankster AI Review");
  assert.equal(c.body.description.length, 140);
  // The App without statuses:write: GitHub refuses the token.
  const denied = { ...fakeApp(), async installationToken() { throw err(422); } };
  assert.equal(await createEffects({}, { app: denied }).setStatus("TanksterAI/x", "e".repeat(40), "pending", "d"), false);
  assert.equal(await fx.setStatus("TanksterAI/x", "not-a-sha", "pending", "d"), false);
  await assert.rejects(fx.setStatus("Other/x", "e".repeat(40), "pending", "d"));
});

// --- decisions, threads and the summary comment (CodeRabbit parity) ---------

const SHA = "a".repeat(40);

test("postReview files the event it is given, also in its 422 fallback; COMMENT by default", async () => {
  let first = true;
  const app = fakeApp(() => {
    if (first) { first = false; return err(422); }
    return {};
  });
  const fx = createEffects({}, { app });
  const fell = await fx.postReview("TanksterAI/x", 3, { commitId: SHA, body: "B", comments: [{ path: "a.js", line: 2, body: "t" }], event: "REQUEST_CHANGES" });
  assert.equal(app.log.calls[0].body.event, "REQUEST_CHANGES");
  assert.equal(app.log.calls[1].body.event, "REQUEST_CHANGES");
  assert.equal(fell.event, "REQUEST_CHANGES");
  const plain = fakeApp(() => ({}));
  const done = await createEffects({}, { app: plain }).postReview("TanksterAI/x", 3, { commitId: SHA, body: "B", comments: [] });
  assert.equal(done.event, "COMMENT");
  assert.equal(plain.log.calls[0].body.event, "COMMENT");
  // Only the three review events GitHub knows.
  await assert.rejects(createEffects({}, { app: plain }).postReview("TanksterAI/x", 3, { commitId: SHA, body: "B", comments: [], event: "MERGE" }));
});

test("approve: an APPROVE review pinned to the commit it checked", async () => {
  const app = fakeApp(() => ({}));
  await createEffects({}, { app }).approve("TanksterAI/x", 3, { commitId: SHA, body: "ok" });
  assert.deepEqual(app.log.tokens[0], { repos: ["x"], permissions: { pull_requests: "write" } });
  assert.equal(app.log.calls[0].method, "POST");
  assert.equal(app.log.calls[0].path, "/repos/TanksterAI/x/pulls/3/reviews");
  assert.deepEqual(app.log.calls[0].body, { commit_id: SHA, event: "APPROVE", body: `${MARKER}\nok` });
  await assert.rejects(createEffects({}, { app }).approve("TanksterAI/x", 3, { commitId: "main", body: "ok" }));
  // No text: the marker alone, which shows nothing (CodeRabbit's approval).
  const quiet = fakeApp(() => ({}));
  await createEffects({}, { app: quiet }).approve("TanksterAI/x", 3, { commitId: SHA, body: "" });
  assert.equal(quiet.log.calls[0].body.body, MARKER);
});

test("dismissReview: withdraws one of the App's reviews; a refusal is false", async () => {
  const app = fakeApp(() => ({}));
  assert.equal(await createEffects({}, { app }).dismissReview("TanksterAI/x", 3, 77, "why"), true);
  assert.equal(app.log.calls[0].method, "PUT");
  assert.equal(app.log.calls[0].path, "/repos/TanksterAI/x/pulls/3/reviews/77/dismissals");
  assert.deepEqual(app.log.calls[0].body, { message: "why", event: "DISMISS" });
  for (const status of [422, 403]) assert.equal(await createEffects({}, { app: fakeApp(() => err(status)) }).dismissReview("TanksterAI/x", 3, 77, "why"), false);
  await assert.rejects(createEffects({}, { app: fakeApp(() => err(500)) }).dismissReview("TanksterAI/x", 3, 77, "why"));
  await assert.rejects(createEffects({}, { app }).dismissReview("TanksterAI/x", 3, "77", "why"));
});

test("reviewDecision: the App's own latest approving, change-requesting or dismissed review; comments do not count", async () => {
  const bot = { login: "tankster-ai-review[bot]", type: "Bot" };
  const page1 = [
    { user: bot, state: "CHANGES_REQUESTED", commit_id: "1".repeat(40) },
    ...Array.from({ length: 99 }, () => ({ user: { login: "rishitank", type: "User" }, state: "APPROVED", commit_id: "2".repeat(40) })),
  ];
  const page2 = [
    { user: bot, state: "APPROVED", commit_id: "3".repeat(40), id: 33 },
    { user: bot, state: "COMMENTED", commit_id: "4".repeat(40) },
    { user: { login: "tankster-ai-review[bot]", type: "User" }, state: "DISMISSED", commit_id: "5".repeat(40) },
  ];
  const app = fakeApp((m, path) => (path.endsWith("&page=1") ? page1 : page2));
  const d = await createEffects({}, { app }).reviewDecision("TanksterAI/x", 3, "tankster-ai-review[bot]");
  // With its id, so a stale approval can be dismissed, and the ids of every
  // approval of the App's that still stands (here only 33).
  assert.deepEqual(d, { state: "APPROVED", commitId: "3".repeat(40), id: 33, approvedIds: [33], changes: [], truncated: false });
  assert.equal(app.log.calls.length, 2);
  const none = fakeApp(() => []);
  assert.equal(await createEffects({}, { app: none }).reviewDecision("TanksterAI/x", 3, "tankster-ai-review[bot]"), null);
});

test("reviewDecision: the App's change requests that still count, each marked by whether a findings record made it", async () => {
  const bot = { login: "tankster-ai-review[bot]", type: "Bot" };
  const record = `<!-- tankster-ai-review -->\n<!-- tankster-ai-review:findings {"v":1,"head":"x","findings":[]} -->\n### Tankster AI Review`;
  const reviews = [
    { user: bot, state: "CHANGES_REQUESTED", commit_id: "1".repeat(40), id: 11, body: record },
    // A withdrawal's change request: no findings record.
    { user: bot, state: "CHANGES_REQUESTED", commit_id: "2".repeat(40), id: 22, body: "<!-- tankster-ai-review -->\nThe latest commit was reviewed by a model that is not trusted to approve." },
    // The record quoted later in the text is not a record.
    { user: bot, state: "CHANGES_REQUESTED", commit_id: "3".repeat(40), id: 33, body: `<!-- tankster-ai-review -->\nsee\n${record}` },
    { user: bot, state: "DISMISSED", commit_id: "4".repeat(40), id: 44, body: record },
    { user: { login: "someone", type: "User" }, state: "CHANGES_REQUESTED", commit_id: "5".repeat(40), id: 55, body: record },
  ];
  const app = fakeApp(() => reviews);
  const d = await createEffects({}, { app }).reviewDecision("TanksterAI/x", 3, "tankster-ai-review[bot]");
  assert.deepEqual(d.changes, [{ id: 11, findings: true }, { id: 22, findings: false }, { id: 33, findings: false }]);
});

test("effects report the App's request count, or none when the App does not count", async () => {
  let n = 3;
  const app = { ...fakeApp(), subrequests: () => n };
  const fx = createEffects({}, { app });
  assert.equal(fx.subrequests(), 3);
  n = 7;
  assert.equal(fx.subrequests(), 7);
  assert.equal(createEffects({}, { app: fakeApp() }).subrequests(), 0);
  // An App with scopes: each set of effects counts its own requests only.
  let made = 0;
  const scoped = { ...fakeApp(), scope() { made++; let m = 0; return { ...fakeApp(), call: async () => { m++; return {}; }, subrequests: () => m }; } };
  const one = createEffects({}, { app: scoped });
  const two = createEffects({}, { app: scoped });
  await one.app.call("GET", "/x");
  assert.equal(made, 2);
  assert.equal(one.subrequests(), 1);
  assert.equal(two.subrequests(), 0);
});

test("reviewDecision: every standing approval of the App's, and a list too long to read whole is marked truncated", async () => {
  const bot = { login: "tankster-ai-review[bot]", type: "Bot" };
  const reviews = [
    { user: bot, state: "APPROVED", commit_id: "1".repeat(40), id: 11 },
    { user: bot, state: "DISMISSED", commit_id: "2".repeat(40), id: 22 },
    { user: bot, state: "APPROVED", commit_id: "3".repeat(40), id: 33 },
  ];
  const d = await createEffects({}, { app: fakeApp(() => reviews) }).reviewDecision("TanksterAI/x", 3, "tankster-ai-review[bot]");
  assert.deepEqual(d.approvedIds, [11, 33]);
  assert.equal(d.truncated, false);
  // Ten full pages: there may be more, so the answer is marked truncated.
  const full = Array.from({ length: 100 }, (_, i) => ({ user: bot, state: "APPROVED", commit_id: "4".repeat(40), id: i }));
  const t = await createEffects({}, { app: fakeApp(() => full) }).reviewDecision("TanksterAI/x", 3, "tankster-ai-review[bot]");
  assert.equal(t.truncated, true);
  // Ten full pages with no decision of the App's: not null (that would read
  // as "never decided"), but an unknown state, marked truncated.
  const others = Array.from({ length: 100 }, (_, i) => ({ user: { login: "rishitank", type: "User" }, state: "APPROVED", commit_id: "5".repeat(40), id: i }));
  const u = await createEffects({}, { app: fakeApp(() => others) }).reviewDecision("TanksterAI/x", 3, "tankster-ai-review[bot]");
  assert.deepEqual(u, { state: null, commitId: null, id: null, approvedIds: [], changes: [], truncated: true });
});

const thread = (over = {}) => ({
  id: "PRRT_1", isResolved: false, isOutdated: false, path: "a.js", line: 5, originalLine: 4,
  comments: { nodes: [{ fullDatabaseId: "4637412430", author: { login: "tankster-ai-review" }, body: "**Minor (bug): x**\n<sub>Potential issue · finding `fd6a7c0b`</sub>\n\nfix", diffHunk: "@@ -1 +1 @@\n+y", originalCommit: { oid: "1".repeat(40) } }] },
  ...over,
});

test("ownThreads: the App's own threads across pages, read through GraphQL with the finding id", async () => {
  const pages = [
    { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [thread(), thread({ id: "PRRT_2", comments: { nodes: [{ fullDatabaseId: "12", author: { login: "coderabbitai" }, body: "x", diffHunk: "", originalCommit: { oid: "1".repeat(40) } }] } })] } } } } },
    { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [thread({ id: "PRRT_3", isResolved: true, line: null, resolvedBy: { login: "rishitank" } })] } } } } },
  ];
  const app = fakeApp(() => pages.shift());
  const list = await createEffects({}, { app }).ownThreads("TanksterAI/x", 3, "tankster-ai-review");
  // Commit objects in GraphQL need contents:read too.
  assert.deepEqual(app.log.tokens[0], { repos: ["x"], permissions: { contents: "read", pull_requests: "write" } });
  assert.match(app.log.calls[0].body.query, /resolvedBy \{ login \}/);
  assert.equal(list[1].resolvedBy, "rishitank");
  assert.equal(list[0].resolvedBy, null);
  assert.equal(app.log.calls[0].path, "/graphql");
  assert.deepEqual(app.log.calls[0].body.variables, { owner: "TanksterAI", name: "x", pr: 3, after: null });
  assert.equal(app.log.calls[1].body.variables.after, "c1");
  assert.deepEqual(list.map((t) => [t.id, t.resolved, t.findingId, t.commentId, t.line, t.originalLine, t.originalCommit]), [
    ["PRRT_1", false, "fd6a7c0b", 4637412430, 5, 4, "1".repeat(40)],
    ["PRRT_3", true, "fd6a7c0b", 4637412430, null, 4, "1".repeat(40)],
  ]);
  // Ids past 2^31 come as fullDatabaseId, a string: read as a safe integer.
  assert.match(app.log.calls[0].body.query, /fullDatabaseId/);
});

test("ownThreads: a resolver GitHub will not show is read as unknown (never a writer); any other refused field still fails, and says where", async () => {
  const nodes = [thread({ id: "PRRT_1", isResolved: true, resolvedBy: null }), thread({ id: "PRRT_2", isResolved: true, resolvedBy: { login: "rishitank" } })];
  const forbidden = (path) => ({ message: "Resource not accessible by integration", type: "FORBIDDEN", ...(path ? { path } : {}) });
  const app = fakeApp(() => ({
    data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } },
    errors: [forbidden(["repository", "pullRequest", "reviewThreads", "nodes", 0, "resolvedBy"])],
  }));
  const list = await createEffects({}, { app }).ownThreads("TanksterAI/x", 3, "tankster-ai-review");
  assert.deepEqual(list.map((t) => [t.id, t.resolvedBy]), [["PRRT_1", UNKNOWN_RESOLVER], ["PRRT_2", "rishitank"]]);
  // Never a writer, and no request is made to find out.
  const perm = fakeApp(() => { throw new Error("asked"); });
  assert.equal(await createEffects({}, { app: perm }).canWrite("TanksterAI/x", UNKNOWN_RESOLVER), false);

  for (const path of [["repository", "pullRequest", "reviewThreads", "nodes", 0, "comments"], ["repository", "pullRequest"], undefined]) {
    const bad = fakeApp(() => ({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes } } } }, errors: [forbidden(path)] }));
    await assert.rejects(createEffects({}, { app: bad }).ownThreads("TanksterAI/x", 3, "tankster-ai-review"),
      path ? new RegExp(`at ${path.join("\\.")}`) : /GraphQL failed: Resource not accessible by integration$/, String(path));
  }
});

test("ownThreads: the tolerated resolver error is pinned to its own thread, its own page, a resolved thread, and that one field", async () => {
  const forbidden = (path) => ({ message: "Resource not accessible by integration", type: "FORBIDDEN", path });
  const page = (nodes, errors, next = null) => ({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: Boolean(next), endCursor: next }, nodes } } } }, errors });
  const at = (i) => ["repository", "pullRequest", "reviewThreads", "nodes", i, "resolvedBy"];
  // The error names the second thread of the second page; only that one is unknown.
  const pages = [
    page([thread({ id: "A", isResolved: true, resolvedBy: { login: "rishitank" } }), thread({ id: "B", isResolved: true, resolvedBy: null })], [], "c1"),
    page([thread({ id: "C", isResolved: true, resolvedBy: null }), thread({ id: "D", isResolved: true, resolvedBy: null }), thread({ id: "E", isResolved: false, resolvedBy: null })], [forbidden(at(1)), forbidden(at(2))]),
  ];
  const list = await createEffects({}, { app: fakeApp(() => pages.shift()) }).ownThreads("TanksterAI/x", 3, "tankster-ai-review");
  // B and C have no error of their own, but are resolved with no resolver
  // read (a deleted account, say): unknown too, never a writer (#59). An open
  // thread (E) has no resolver to doubt.
  assert.deepEqual(list.map((t) => [t.id, t.resolvedBy]), [["A", "rishitank"], ["B", UNKNOWN_RESOLVER], ["C", UNKNOWN_RESOLVER], ["D", UNKNOWN_RESOLVER], ["E", null]]);
  // A longer or shorter path, or no data at all, is not tolerated.
  for (const [errors, data] of [[[forbidden([...at(0), "login"])], true], [[forbidden(at(0).slice(0, 5))], true], [[forbidden(at(0))], false]]) {
    const body = data ? page([thread({ isResolved: true, resolvedBy: null })], errors) : { data: null, errors };
    await assert.rejects(createEffects({}, { app: fakeApp(() => body) }).ownThreads("TanksterAI/x", 3, "tankster-ai-review"), /GraphQL failed/);
  }
  // The whole thread nulled under a resolver error: never a silent drop.
  const nulled = page([null], [forbidden(at(0))]);
  await assert.rejects(createEffects({}, { app: fakeApp(() => nulled) }).ownThreads("TanksterAI/x", 3, "tankster-ai-review"), /could not be read/);
});

test("commentIdOf: fullDatabaseId strings and old Ints; nothing else", () => {
  assert.equal(commentIdOf("4637412430"), 4637412430);
  assert.equal(commentIdOf(11), 11);
  for (const bad of [null, undefined, "", "12a", "-3", 0, -1, 1.5, "99999999999999999"]) assert.equal(commentIdOf(bad), null, String(bad));
});

test("GraphQL errors are errors, not empty answers", async () => {
  const app = fakeApp(() => ({ errors: [{ message: "Resource not accessible by integration" }] }));
  const fx = createEffects({}, { app });
  await assert.rejects(fx.ownThreads("TanksterAI/x", 3, "tankster-ai-review"), /GraphQL/);
  await assert.rejects(fx.resolveThread("TanksterAI/x", "PRRT_1"), /GraphQL/);
});

test("resolveThread and editReviewComment: one thread or comment of one repository", async () => {
  const app = fakeApp((m, path) => (path === "/graphql" ? { data: { resolveReviewThread: { thread: { isResolved: true } } } } : {}));
  const fx = createEffects({}, { app });
  assert.equal(await fx.resolveThread("TanksterAI/x", "PRRT_1"), true);
  assert.match(app.log.calls[0].body.query, /resolveReviewThread/);
  assert.deepEqual(app.log.calls[0].body.variables, { id: "PRRT_1" });
  await fx.editReviewComment("TanksterAI/x", 11, "new");
  assert.deepEqual(app.log.calls[1], { method: "PATCH", path: "/repos/TanksterAI/x/pulls/comments/11", token: "tok-x", body: { body: "new" } });
  await assert.rejects(fx.resolveThread("TanksterAI/x", "x\"} mutation"), /thread id/);
  await assert.rejects(fx.editReviewComment("TanksterAI/x", "11/../..", "x"));
});

test("upsertSummary: edits the summary comment in place, and posts a new one only when it is missing", async () => {
  const app = fakeApp((m, path) => {
    if (m === "PATCH" && path.endsWith("/comments/7")) return err(404);
    if (m === "POST") return { id: 8 };
    return { id: 9 };
  });
  const fx = createEffects({}, { app });
  assert.equal(await fx.upsertSummary("TanksterAI/x", 3, null, "S"), 8);
  assert.deepEqual(app.log.calls[0], { method: "POST", path: "/repos/TanksterAI/x/issues/3/comments", token: "tok-x", body: { body: `${MARKER}\nS` } });
  assert.equal(await fx.upsertSummary("TanksterAI/x", 3, 9, "S2"), 9);
  assert.deepEqual(app.log.calls[1], { method: "PATCH", path: "/repos/TanksterAI/x/issues/comments/9", token: "tok-x", body: { body: `${MARKER}\nS2` } });
  // Deleted by someone: a new one.
  assert.equal(await fx.upsertSummary("TanksterAI/x", 3, 7, "S3"), 8);
  assert.equal(app.log.calls.at(-1).method, "POST");
});

test("a 422 for the decision itself still posts the findings, as a comment; a refused approval is false, not an error", async () => {
  let n = 0;
  const app = fakeApp((m, path, opts) => {
    n++;
    if (opts.body.event !== "COMMENT") return err(422);
    return {};
  });
  const out = await createEffects({}, { app }).postReview("TanksterAI/x", 3, { commitId: SHA, body: "B", comments: [{ path: "a.js", line: 2, body: "t" }], event: "REQUEST_CHANGES" });
  assert.deepEqual(app.log.calls.map((c) => c.body.event), ["REQUEST_CHANGES", "REQUEST_CHANGES", "COMMENT"]);
  // It says which event was filed, so a caller that needed the decision
  // (withdrawing an approval) can tell it was not.
  assert.equal(out.event, "COMMENT");
  assert.equal(await createEffects({}, { app }).approve("TanksterAI/x", 3, { commitId: SHA, body: "ok" }), false);
  const boom = fakeApp(() => err(500));
  await assert.rejects(createEffects({}, { app: boom }).approve("TanksterAI/x", 3, { commitId: SHA, body: "ok" }));
});

test("ownThreads never returns a partial list: past its page limit it fails", async () => {
  const page = { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: true, endCursor: "c" }, nodes: [] } } } } };
  const app = fakeApp(() => page);
  await assert.rejects(createEffects({}, { app }).ownThreads("TanksterAI/x", 3, "tankster-ai-review"), /too many review threads/);
  assert.equal(app.log.calls.length, 20);
});

test("repoProperty: the property's value, null when unset; the read has a deadline", async () => {
  const app = fakeApp(() => [{ property_name: "team", value: "x" }, { property_name: "sentry_status", value: "exempt" }]);
  const fx = createEffects({}, { app });
  assert.equal(await fx.repoProperty("TanksterAI/x", "sentry_status"), "exempt");
  assert.equal(await fx.repoProperty("TanksterAI/x", "missing"), null);
  assert.equal(app.log.calls[0].path, "/repos/TanksterAI/x/properties/values");
  assert.equal(app.log.calls[0].timeoutMs, READ_TIMEOUT_MS);
});

test("the context reads (file list, file text, code search) each have a deadline, and the other reads keep none of their own", async () => {
  const app = fakeApp((m, path) => (path.includes("/git/blobs/") ? { content: btoa("hi\n"), size: 3 } : path.includes("/search/") ? { items: [] } : { tree: [] }));
  const fx = createEffects({}, { app });
  await fx.tree("TanksterAI/x", "a".repeat(40));
  await fx.blob("TanksterAI/x", "b".repeat(40));
  await fx.searchCode("TanksterAI/x", "checkToken");
  assert.equal(app.log.calls.length, 3);
  for (const c of app.log.calls) assert.equal(c.timeoutMs, READ_TIMEOUT_MS, c.path);
  assert.ok(READ_TIMEOUT_MS > 0 && READ_TIMEOUT_MS <= 60_000);
  await fx.pullRequest("TanksterAI/x", 7);
  assert.equal(app.log.calls[3].timeoutMs, undefined);
});

test("conversation: a thread resolved with no resolver read is resolved by someone unknown; an open one by no one (#59)", async () => {
  const node = (id, isResolved, resolvedBy) => ({ id, isResolved, isOutdated: false, path: "a.js", line: 1, originalLine: 1, resolvedBy, head: { nodes: [] }, tail: { nodes: [] } });
  const app = fakeApp((m, path) => (path === "/graphql"
    ? { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node("R1", true, null), node("R2", true, { login: "rishitank" }), node("O1", false, null)] } } } } }
    : []));
  const conv = await createEffects({}, { app }).conversation("TanksterAI/x", 3);
  assert.deepEqual(conv.threads.map((x) => [x.id, x.resolvedBy]), [["R1", UNKNOWN_RESOLVER], ["R2", "rishitank"], ["O1", null]]);
});

test("conversation: comments, reviews and every thread's replies, as who wrote them; bounded pages", async () => {
  const page1 = Array.from({ length: 100 }, (_, i) => ({ id: i, user: { login: `u${i}`, type: "User" }, author_association: "NONE", body: `c${i}`, created_at: "t" }));
  const app = fakeApp((m, path) => {
    if (path === "/graphql") {
      return { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{
        id: "T1", isResolved: false, isOutdated: true, path: "a.js", line: null, originalLine: 7, resolvedBy: null,
        head: { nodes: [{ id: "c1", author: { login: "coderabbitai", __typename: "Bot" }, authorAssociation: "NONE", body: "finding", createdAt: "t1" }] },
        tail: { nodes: [
          { id: "c1", author: { login: "coderabbitai", __typename: "Bot" }, authorAssociation: "NONE", body: "finding", createdAt: "t1" },
          { id: "c2", author: { login: "rishitank", __typename: "User" }, authorAssociation: "OWNER", body: "fixed", createdAt: "t2" },
          { id: "c3", author: null, authorAssociation: null, body: null, createdAt: null },
        ] },
      }] } } } } };
    }
    if (path.includes("/issues/3/comments")) return path.endsWith("page=1") ? page1 : [{ id: 200, user: { login: "last", type: "Bot" }, author_association: "NONE", body: "x", created_at: "t" }];
    if (path.includes("/pulls/3/reviews")) return [{ id: 5, user: { login: "coderabbitai[bot]", type: "Bot" }, author_association: "NONE", state: "CHANGES_REQUESTED", body: "b", submitted_at: "t" }];
    return err(404);
  });
  const conv = await createEffects({}, { app }).conversation("TanksterAI/x", 3);
  assert.deepEqual(app.log.tokens[0], { repos: ["x"], permissions: { contents: "read", pull_requests: "read" } });
  assert.equal(conv.comments.length, 101, "a second page is read when the first is full");
  assert.deepEqual(conv.comments.at(-1), { id: 200, login: "last", type: "Bot", association: "NONE", body: "x", at: "t" });
  assert.deepEqual(conv.reviews[0], { id: 5, login: "coderabbitai[bot]", type: "Bot", association: "NONE", state: "CHANGES_REQUESTED", body: "b", at: "t" });
  const t = conv.threads[0];
  assert.deepEqual([t.id, t.resolved, t.outdated, t.path, t.line, t.originalLine], ["T1", false, true, "a.js", null, 7]);
  assert.deepEqual(t.comments.map((c) => [c.login, c.type, c.association, c.body]), [["coderabbitai", "Bot", "NONE", "finding"], ["rishitank", "User", "OWNER", "fixed"], ["", "User", null, ""]]);
  assert.equal(conv.moreThreads, false);
  assert.match(app.log.calls.find((c) => c.path === "/graphql").body.query, /__typename/);
});

test("conversation: threads past four pages are said to be more, not silently cut", async () => {
  const page = { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: true, endCursor: "c" }, nodes: [] } } } } };
  const app = fakeApp((m, path) => (path === "/graphql" ? page : []));
  const conv = await createEffects({}, { app }).conversation("TanksterAI/x", 3);
  assert.equal(conv.moreThreads, true);
  assert.equal(app.log.calls.filter((c) => c.path === "/graphql").length, 4);
});

test("ciState: checks, statuses and workflow runs of one commit; a part it cannot read is named, not fatal", async () => {
  const sha = "a".repeat(40);
  const app = fakeApp((m, path) => {
    if (path.includes("/check-runs")) return { check_runs: [{ name: "test", status: "completed", conclusion: "failure", output: { title: "T", summary: "s".repeat(900) } }] };
    if (path.includes("/status")) return err(403);
    if (path.includes("/actions/runs")) return { workflow_runs: [{ name: "CI", status: "completed", conclusion: "success", event: "pull_request" }] };
    return {};
  });
  const ci = await createEffects({}, { app }).ciState("TanksterAI/x", sha);
  assert.deepEqual(ci.checks, [{ name: "test", status: "completed", conclusion: "failure", title: "T", summary: "s".repeat(400) }]);
  assert.deepEqual(ci.statuses, []);
  assert.deepEqual(ci.runs, [{ name: "CI", status: "completed", conclusion: "success", event: "pull_request" }]);
  assert.deepEqual(ci.missing, ["statuses"]);
  assert.ok(app.log.calls.some((c) => c.path === `/repos/TanksterAI/x/actions/runs?head_sha=${sha}&per_page=30`));
  await assert.rejects(createEffects({}, { app }).ciState("TanksterAI/x", "main"), /commit id/);
  await assert.rejects(createEffects({}, { app }).ciState("Other/x", sha), /TanksterAI/);
});

test("conversation: a thread page that fails keeps what was read and says it is partial", async () => {
  const app = fakeApp((m, path) => (path === "/graphql" ? err(502) : path.includes("/issues/3/comments") ? [{ id: 1, user: { login: "a", type: "User" }, author_association: "NONE", body: "x", created_at: "t" }] : []));
  const conv = await createEffects({}, { app }).conversation("TanksterAI/x", 3);
  assert.equal(conv.comments.length, 1);
  assert.equal(conv.moreThreads, true);
});

test("conversation: three full pages of comments are said to be more", async () => {
  const full = Array.from({ length: 100 }, (_, i) => ({ id: i, user: { login: "u", type: "User" }, author_association: "NONE", body: "x", created_at: "t" }));
  const app = fakeApp((m, path) => (path === "/graphql" ? { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } } } : path.includes("/issues/3/comments") ? full : []));
  const conv = await createEffects({}, { app }).conversation("TanksterAI/x", 3);
  assert.equal(conv.comments.length, 300);
  assert.equal(conv.moreTalk, true);
});

test("ciState: the checks are read with a token of their own", async () => {
  const app = fakeApp(() => ({}));
  await createEffects({}, { app }).ciState("TanksterAI/x", "b".repeat(40));
  assert.deepEqual(app.log.tokens[0].permissions, { contents: "read", checks: "read", statuses: "read", actions: "read" });
});

test("installedRepos and openPulls read with a read-only installation-wide token", async () => {
  const calls = [];
  const app = {
    async installationTokenAll(perms) { calls.push(["token", perms]); return "t"; },
    async call(method, path) {
      calls.push([method, path]);
      if (path.startsWith("/installation/repositories")) return { repositories: [{ full_name: "TanksterAI/a", name: "a", private: true }, { full_name: "TanksterAI/old", name: "old", archived: true }] };
      return [{ number: 4, draft: false, head: { sha: "c".repeat(40), ref: "f", repo: { full_name: "TanksterAI/a" } }, base: { sha: "d".repeat(40), ref: "main" }, user: { login: "u", type: "User" }, author_association: "MEMBER" }];
    },
  };
  const fx = createEffects({}, { app });
  assert.deepEqual([...(await fx.installedRepos())], [{ full: "TanksterAI/a", name: "a", private: true }], "archived repositories are left out");
  const pulls = await fx.openPulls("TanksterAI/a");
  assert.equal(pulls[0].number, 4);
  assert.equal(pulls[0].head.repo, "TanksterAI/a");
  assert.deepEqual(pulls[0].author, { login: "u", association: "MEMBER", bot: false });
  assert.deepEqual(calls.filter((c) => c[0] === "token").map((c) => c[1]), [{ metadata: "read", pull_requests: "read" }, { metadata: "read", pull_requests: "read" }]);
  assert.ok(calls.every((c) => c[0] === "token" || c[0] === "GET"), "read only");
});

test("installationTokenAll refuses anything but read permissions", async () => {
  const { createGithubApp } = await import("../src/github-app.js");
  const app = createGithubApp({ appId: 1, privateKeyPem: "x", fetcher: async () => { throw new Error("no network"); } });
  await assert.rejects(app.installationTokenAll({ contents: "write" }), /read-only/);
});

test("a GraphQL permission refusal is marked refused (final); other GraphQL errors are not", async () => {
  const answer = { current: null };
  const fx = createEffects({}, { app: fakeApp(() => answer.current) });
  answer.current = { data: { resolveReviewThread: null }, errors: [{ type: "FORBIDDEN", path: ["resolveReviewThread"], message: "Resource not accessible by integration" }] };
  const refused = await fx.resolveThread("TanksterAI/x", "PRRT_1").catch((e) => e);
  assert.equal(isRefusal(refused), true);
  assert.match(refused.message, /Resource not accessible by integration \(at resolveReviewThread\)/);
  // The same words without a type are still a refusal.
  answer.current = { errors: [{ message: "Resource not accessible by integration" }] };
  assert.equal(isRefusal(await fx.resolveThread("TanksterAI/x", "PRRT_1").catch((e) => e)), true);
  answer.current = { errors: [{ type: "INTERNAL", message: "Something went wrong" }] };
  const other = await fx.resolveThread("TanksterAI/x", "PRRT_1").catch((e) => e);
  assert.match(other.message, /GraphQL failed: Something went wrong/);
  assert.equal(isRefusal(other), false);
  assert.equal(isRefusal(new Error("x")), false);
  // A refused read is not marked final: only the resolve mutation's refusal is.
  answer.current = { errors: [{ type: "FORBIDDEN", path: ["repository"], message: "Resource not accessible by integration" }] };
  assert.equal(isRefusal(await fx.ownThreads("TanksterAI/x", 3, "tankster-ai-review").catch((e) => e)), false);
  assert.equal(isRefusal(undefined), false);
});

test("resolveThread mints a contents:write token for that one repository (GitHub needs it to resolve); if the installation lacks it, it falls back and says why", async () => {
  const app = fakeApp((m, p) => (p === "/graphql" ? { data: { resolveReviewThread: { thread: { isResolved: true } } } } : {}));
  const logs = [];
  const fx = createEffects({}, { app, log: (e) => logs.push(e) });
  assert.equal(await fx.resolveThread("TanksterAI/x", "PRRT_abc"), true);
  assert.deepEqual(app.log.tokens.at(-1), { repos: ["x"], permissions: { contents: "write", pull_requests: "write" } });
  // An installation without contents:write: the mint is refused, the read scope is used, and the reason is logged.
  const lacking = fakeApp((m, p) => (p === "/graphql" ? { errors: [{ message: "Resource not accessible by integration" }] } : {}));
  lacking.installationToken = async (repos, permissions) => {
    lacking.log.tokens.push({ repos, permissions });
    if (permissions.contents === "write") { const e = new Error("GitHub POST /app/installations/1/access_tokens failed: 422"); e.status = 422; throw e; }
    return "tok";
  };
  const fx2 = createEffects({}, { app: lacking, log: (e) => logs.push(e) });
  await assert.rejects(fx2.resolveThread("TanksterAI/x", "PRRT_abc"), /Resource not accessible/);
  assert.deepEqual(lacking.log.tokens.map((t) => t.permissions.contents), ["write", "read"]);
  assert.ok(logs.some((e) => e.ev === "resolve_scope_not_granted"), "the missing permission is logged");
  // An outage minting the token is not a refusal: it is thrown for the caller to retry.
  const down = fakeApp(() => ({}));
  down.installationToken = async (repos, permissions) => { down.log.tokens.push({ repos, permissions }); const e = new Error("GitHub POST /app/installations/1/access_tokens failed: 503"); e.status = 503; throw e; };
  const logs3 = [];
  await assert.rejects(createEffects({}, { app: down, log: (e) => logs3.push(e) }).resolveThread("TanksterAI/x", "PRRT_abc"), /503/);
  assert.deepEqual(down.log.tokens.map((t) => t.permissions.contents), ["write"], "no fallback on an outage");
  assert.equal(logs3.length, 0, "and nothing logged as not granted");
  // GitHub answering that the thread is still open is false, not true.
  const notDone = fakeApp((m, p) => (p === "/graphql" ? { data: { resolveReviewThread: { thread: { isResolved: false } } } } : {}));
  assert.equal(await createEffects({}, { app: notDone, log: () => {} }).resolveThread("TanksterAI/x", "PRRT_abc"), false);
});

test("the canonical kit's blob id comes from its folder's listing on the default branch, with one read-only token for that repository", async () => {
  const app = fakeApp(() => [{ name: "other.ts", type: "file", sha: "e".repeat(40) }, { name: "observability.ts", type: "file", sha: "f".repeat(40) }]);
  const fx = createEffects({}, { app });
  assert.equal(await fx.defaultBranchFileSha("TanksterAI/mcp-workers", "shared/observability.ts"), "f".repeat(40));
  assert.deepEqual(app.log.calls.map((c) => [c.method, c.path]), [["GET", "/repos/TanksterAI/mcp-workers/contents/shared"]]);
  assert.deepEqual(app.log.tokens.map((t) => [t.repos.join(), JSON.stringify(t.permissions)]), [["mcp-workers", JSON.stringify({ contents: "read", pull_requests: "read" })]]);
  assert.equal(await createEffects({}, { app: fakeApp(() => err(404)) }).defaultBranchFileSha("TanksterAI/mcp-workers", "shared/a.ts"), null);
  // Not in the folder, or a folder of that name: null.
  assert.equal(await createEffects({}, { app: fakeApp(() => [{ name: "observability.ts", type: "dir", sha: "f".repeat(40) }]) }).defaultBranchFileSha("TanksterAI/mcp-workers", "shared/observability.ts"), null);
  assert.equal(await createEffects({}, { app: fakeApp(() => ({ type: "file", sha: "f".repeat(40) })) }).defaultBranchFileSha("TanksterAI/mcp-workers", "shared/observability.ts"), null);
  await assert.rejects(createEffects({}, { app: fakeApp(() => err(500)) }).defaultBranchFileSha("TanksterAI/mcp-workers", "shared/a.ts"));
});

test("ciState: the line annotations of up to two failing checks are read, ten each; a failed read leaves them out", async () => {
  const sha = "a".repeat(40);
  const runs = [
    { id: 10, name: "docs", status: "completed", conclusion: "success", output: { title: "", summary: "" } },
    { id: 11, name: "lint", status: "completed", conclusion: "failure", output: { title: "2 errors", summary: "" } },
    { id: 12, name: "test", status: "completed", conclusion: "failure", output: { title: "T", summary: "" } },
    { id: 13, name: "types", status: "completed", conclusion: "timed_out", output: { title: "", summary: "" } },
    { id: 14, name: "build", status: "completed", conclusion: "success", output: { title: "", summary: "" } },
  ];
  const app = fakeApp((m, path) => {
    if (path.endsWith("/check-runs/11/annotations?per_page=10")) return [
      { path: ".github", start_line: 1, end_line: 1, annotation_level: "failure", title: "", message: "Process completed with exit code 1." },
      { start_line: 2, annotation_level: "failure", message: "no path" },
      { path: 5, start_line: 2, annotation_level: "failure", message: "not a path" },
      { path: "src/z.js", start_line: 4, annotation_level: "warning", title: " ", message: "" },
      { path: ".github/workflows/ci.yml", start_line: 3, annotation_level: "failure", message: "bad workflow key" },
      { path: "src/a.js", start_line: 7, end_line: 9, annotation_level: "failure", title: "no-undef", message: "'x' is not defined" },
      { path: "src/b.js", start_line: null, annotation_level: "weird", message: "whole file" },
      ...Array.from({ length: 10 }, (_, i) => ({ path: `src/n${i}.js`, start_line: 1, annotation_level: "notice", message: `n${i}` })),
    ];
    if (path.endsWith("/check-runs/12/annotations?per_page=10")) return err(500);
    if (path.includes("/check-runs")) return { check_runs: runs };
    if (path.includes("/status")) return { statuses: [] };
    if (path.includes("/actions/runs")) return { workflow_runs: [] };
    return {};
  });
  const ci = await createEffects({}, { app }).ciState("TanksterAI/x", sha);
  // The runner's own ".github" note, one with no path and one with no text
  // are left out; the line is where it starts; an unknown level is a notice;
  // ten are read at most (so n3 and later never arrive).
  // A workflow file's own annotation is about code in the repository: kept.
  assert.deepEqual(ci.annotations[0], { check: "lint", at: 1, path: ".github/workflows/ci.yml", line: 3, level: "failure", message: "bad workflow key" });
  assert.deepEqual(ci.annotations.slice(1, 3), [
    { check: "lint", at: 1, path: "src/a.js", line: 7, level: "failure", message: "no-undef: 'x' is not defined" },
    { check: "lint", at: 1, path: "src/b.js", line: null, level: "notice", message: "whole file" },
  ]);
  assert.deepEqual(ci.annotations.slice(3).map((a) => a.path), ["src/n0.js", "src/n1.js", "src/n2.js"]);
  // Two failing checks at most, and never a passing one.
  const asked = app.log.calls.filter((c) => c.path.includes("/annotations")).map((c) => c.path);
  assert.deepEqual(asked, ["/repos/TanksterAI/x/check-runs/11/annotations?per_page=10", "/repos/TanksterAI/x/check-runs/12/annotations?per_page=10"]);
  // The checks themselves keep their shape (no id, no annotations).
  assert.deepEqual(Object.keys(ci.checks[0]), ["name", "status", "conclusion", "title", "summary"]);
  // The 500 is named, once, among the parts not read.
  assert.deepEqual(ci.missing, ["annotations"]);
});

test("ciState: a timed-out or never-started check is failing too; a refused or odd answer is named once and fails nothing", async () => {
  const sha = "a".repeat(40);
  const runs = [
    // This App's own failing check is never read: it is not shown.
    { id: 20, name: "Tankster AI Review", status: "completed", conclusion: "failure", output: {} },
    { id: 21, name: "slow", status: "completed", conclusion: "timed_out", output: {} },
    { id: 22, name: "broken", status: "completed", conclusion: "startup_failure", output: {} },
  ];
  for (const answer of [() => err(404), () => err(403), () => ({ message: "not a list" })]) {
    const app = fakeApp((m, path) => {
      if (path.includes("/annotations")) return answer();
      if (path.includes("/check-runs")) return { check_runs: runs };
      if (path.includes("/status")) return { statuses: [] };
      if (path.includes("/actions/runs")) return { workflow_runs: [] };
      return {};
    });
    const ci = await createEffects({}, { app }).ciState("TanksterAI/x", sha);
    assert.deepEqual(app.log.calls.filter((c) => c.path.includes("/annotations")).map((c) => c.path), ["/repos/TanksterAI/x/check-runs/21/annotations?per_page=10", "/repos/TanksterAI/x/check-runs/22/annotations?per_page=10"]);
    assert.deepEqual(ci.annotations, []);
    assert.deepEqual(ci.missing, ["annotations"]);
    assert.equal(ci.checks.length, 3);
  }
});
