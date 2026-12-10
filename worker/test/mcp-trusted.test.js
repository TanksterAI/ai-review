// McpEntrypoint and the App-identity mode of the MCP server (docs/adr/0002). Every refusal here has a positive
// control, so it cannot pass vacuously. GitHub is faked at the global fetch (the App client captures it), and
// every request it sees is recorded with the token it carried.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import worker, { McpEntrypoint } from "../src/index.js";
import { handleMcp, handleMcpTrusted, ownerLogin, TOOLS } from "../src/mcp.js";
import { serveTrusted, trustedGithub } from "../src/mcp-entrypoint.js";
import { SUMMARY_KEY } from "../src/eval-run.js";
import { memoryKv, OWNER_ID, GROUNDED_PATCH } from "./helpers.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } });

// ---- a fake GitHub: the App's endpoints, repositories and pull requests; records (method, path, auth) ----
const realFetch = globalThis.fetch;
let github = null; // the handler of the test in progress
globalThis.fetch = (url, init = {}) => (github ? github(url, init) : Promise.reject(new Error("no GitHub in this test")));
after(() => { globalThis.fetch = realFetch; });

let appSeq = 100;
const minted = []; // the permissions of every installation token minted
function fakeGithub({ role = "admin", installed = true } = {}) {
  const seen = [];
  const handler = async (url, init = {}) => {
    const u = new URL(url);
    const auth = String(init.headers?.authorization ?? "");
    seen.push({ method: init.method ?? "GET", path: u.pathname, auth });
    const json = (b, status = 200) => new Response(JSON.stringify(b), { status });
    if (u.pathname === "/orgs/TanksterAI/installation") return json({ id: 7 });
    if (u.pathname === "/app/installations/7/access_tokens") {
      if (!installed) return json({}, 422);
      const body = JSON.parse(init.body);
      minted.push(body.permissions);
      return json({ token: `ghs_${body.repositories.join("+")}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    if (!auth.startsWith("Bearer ghs_")) return json({}, 401); // a user token or anything else is never accepted here
    if (u.pathname === "/repos/TanksterAI/ai-review") return json({ owner: { id: Number(OWNER_ID) }, name: "ai-review" });
    let m = /^\/repos\/TanksterAI\/([\w.-]+)\/pulls\/(\d+)$/.exec(u.pathname);
    if (m && m[1] === "ghost") return json({}, 404);
    if (m) return json({ number: Number(m[2]), base: { repo: { full_name: `TanksterAI/${m[1]}` } } });
    m = /^\/repos\/TanksterAI\/([\w.-]+)\/collaborators\/([\w-]+)\/permission$/.exec(u.pathname);
    if (m) return json({ role_name: m[2].toLowerCase() === "owner-login" ? role : "none", permission: "none" });
    return json({}, 404);
  };
  return { seen, install: () => { github = handler; } };
}

const appEnv = (over = {}) => ({
  GITHUB_APP_ID: String(++appSeq), GITHUB_APP_PRIVATE_KEY: privateKey, GITHUB_WEBHOOK_SECRET: "w", GITHUB_APP_SLUG: "tankster-ai-review",
  OWNER_ID, MCP_OWNER_LOGIN: "owner-login", LEDGER: memoryKv(), DAILY_NEURON_CAP: "6000", ...over,
});
const rpc = (method, params, id = 1) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const call = (name, args) => rpc("tools/call", { name, arguments: args });
const mcp = (body, { headers = {}, url = "https://frontdoor/mcp", method = "POST" } = {}) => new Request(url, { method, headers, body: method === "POST" ? body : undefined });
const out = async (res) => { const r = (await res.json()).result; return { isError: r.isError === true, text: r.content[0].text, json: () => JSON.parse(r.content[0].text) }; };
const asker = () => { const asked = []; return { asked, ask: async (...a) => { asked.push(a); return { ok: true, state: "idle" }; } }; };
const DIFF = ["diff --git a/src/a.js b/src/a.js", "index 111..222 100644", "--- a/src/a.js", "+++ b/src/a.js", GROUNDED_PATCH].join("\n");
const benched = () => { const ran = []; return { ran, bench: async (input) => { ran.push(input); return { code: 200, body: { status: "benched", shown: [], hidden: [], verified: { calls: 1 }, usage: {} } }; } }; };
const entry = (env, deps) => { const e = new McpEntrypoint({ waitUntil() {} }, env); return (req) => serveTrusted(req, env, e.ctx, deps); };
const userTokens = (seen) => seen.filter((r) => /ghu_|user-token/.test(r.auth));

// ---- the trusted path works, for each tool, with no Bearer token ----

test("trusted: each of the five tools is served with no Bearer token, acting as the App (positive control for the refusals below)", async () => {
  const gh = fakeGithub(); gh.install();
  const env = appEnv();
  await env.LEDGER.put(SUMMARY_KEY, JSON.stringify({ at: 1, gate: 0.95, minJudged: 20, cases: 1, demoted: [], pairs: [] }));
  const s = asker(); const b = benched();
  const serve = entry(env, { ...s, ...b });
  const pr = { repository: "TanksterAI/night-ledger", pull_number: 4 };

  assert.equal((await out(await serve(mcp(call("get_review_status", pr))))).isError, false);
  assert.equal((await out(await serve(mcp(call("list_review_threads", { ...pr, include_resolved: true }))))).isError, false);
  const req = await out(await serve(mcp(call("request_review", { ...pr, full: true }))));
  assert.equal(req.isError, false);
  const diff = await out(await serve(mcp(call("review_diff", { diff: DIFF }))));
  assert.equal(diff.json().status, "reviewed");
  assert.equal(b.ran.length, 1);
  assert.equal((await out(await serve(mcp(call("get_eval_and_calibration", {}))))).json().eval.gate, 0.95);

  // The messages the PR object got: status and threads carry no login; the review request carries the owner's, from the var.
  assert.deepEqual(s.asked.map((a) => a[2].op), ["status", "threads", "request"]);
  assert.equal(s.asked[2][2].login, "owner-login");
  assert.equal(s.asked[2][2].full, true);
  assert.equal(s.asked[2][2].slug, "tankster-ai-review");
  // Every GitHub call after the token mints used an installation token; none used (or could have used) a user's.
  const apiCalls = gh.seen.filter((r) => !r.path.startsWith("/app/") && r.path !== "/orgs/TanksterAI/installation");
  assert.ok(apiCalls.length >= 5);
  assert.ok(apiCalls.every((r) => r.auth.startsWith("Bearer ghs_")), JSON.stringify(apiCalls));
  assert.ok(!gh.seen.some((r) => r.path === "/user"));
});

test("trusted: tools/list is the same closed set of five, and a Bearer header sent anyway is ignored (never forwarded to GitHub)", async () => {
  const gh = fakeGithub(); gh.install();
  const serve = entry(appEnv(), { ...asker(), ...benched() });
  const list = (await (await serve(mcp(rpc("tools/list", {})))).json()).result.tools;
  assert.deepEqual(list.map((t) => t.name).sort(), TOOLS.map((t) => t.name).sort());
  assert.deepEqual(list.map((t) => t.name).sort(), ["get_eval_and_calibration", "get_review_status", "list_review_threads", "request_review", "review_diff"]);
  const r = await out(await serve(mcp(call("get_review_status", { repository: "TanksterAI/ai-review", pull_number: 3 }), { headers: { authorization: "Bearer ghu_user-token" } })));
  assert.equal(r.isError, false);
  assert.equal(userTokens(gh.seen).length, 0);
});

test("trusted: the forbidden operations stay -32602 and reach nothing", async () => {
  const gh = fakeGithub(); gh.install();
  const s = asker();
  const serve = entry(appEnv(), { ...s, ...benched() });
  for (const name of ["approve", "merge", "set_status", "dismiss_finding", "set_budget", "add_lesson", "set_provider", "resume_reviews"]) {
    assert.equal((await (await serve(mcp(call(name, { repository: "TanksterAI/ai-review", pull_number: 3 })))).json()).error?.code, -32602, name);
  }
  assert.equal(s.asked.length, 0);
  assert.equal(gh.seen.filter((r) => !r.path.startsWith("/app/") && r.path !== "/orgs/TanksterAI/installation").length, 0);
});

// ---- the entrypoint serves only POST /mcp ----

test("entrypoint: only POST /mcp is served; every other path and method is a 404 (positive control: POST /mcp)", async () => {
  const gh = fakeGithub(); gh.install();
  const e = new McpEntrypoint({ waitUntil() {} }, appEnv());
  // McpEntrypoint.fetch builds its own deps; a 404 happens before any of them is touched.
  for (const [method, path] of [["GET", "/mcp"], ["PUT", "/mcp"], ["POST", "/"], ["POST", "/mcp/"], ["POST", "/mcp/trusted"], ["POST", "/v1/bench"], ["POST", "/healthz"], ["POST", "/v1/review"]]) {
    const res = await e.fetch(new Request(`https://x${path}`, { method, body: method === "POST" ? "{}" : undefined }));
    assert.equal(res.status, 404, `${method} ${path}`);
  }
  assert.equal(gh.seen.length, 0);
  const ok = await e.fetch(mcp(rpc("ping", {})));
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).result, {});
});

test("entrypoint: with no GitHub App set up it answers 503 and does nothing in anyone's name", async () => {
  const res = await serveTrusted(mcp(call("get_review_status", { repository: "TanksterAI/a", pull_number: 1 })), { OWNER_ID, MCP_OWNER_LOGIN: "owner-login", SETUP: { get: async () => null } }, {}, { ...asker(), ...benched() });
  assert.equal(res.status, 503);
});

// ---- the public route is unchanged, and trusted mode is unreachable from it ----

test("public: no Bearer is still a 401 on POST /mcp, whatever else the request carries (header, query, path); the Bearer route still works (positive control)", async () => {
  const env = { SETUP: { get: async () => null }, OWNER_ID, MCP_OWNER_LOGIN: "owner-login" };
  const body = call("get_review_status", { repository: "TanksterAI/ai-review", pull_number: 3 });
  const tricks = [
    {},
    { headers: { "x-mcp-trusted": "1", "x-trusted": "true", "x-forwarded-for": "127.0.0.1", "cf-worker": "front-door", "x-service-binding": "AI_REVIEW" } },
    { headers: { authorization: "Basic dXNlcjpwYXNz" } },
    { headers: { authorization: "Bearer" } },
    { url: "https://tankster-ai-review.rishi-tank.workers.dev/mcp?trusted=1&entrypoint=McpEntrypoint&owner=owner-login" },
  ];
  for (const t of tricks) {
    const res = await worker.fetch(mcp(body, t), env);
    assert.equal(res.status, 401, JSON.stringify(t));
    assert.match(res.headers.get("www-authenticate") ?? "", /Bearer/);
  }
  // Other paths are not the MCP route at all.
  for (const p of ["/mcp/trusted", "/trusted/mcp", "/mcp/", "/entrypoint/McpEntrypoint/mcp"]) {
    assert.equal((await worker.fetch(mcp(body, { url: `https://w${p}` }), env)).status, 404, p);
  }
  // Positive control: with a Bearer token the public route answers (asked of GitHub with that token, not the App's).
  github = async (url, init) => {
    const u = new URL(url);
    if (init.headers?.authorization !== "Bearer ghu_good") return new Response("{}", { status: 401 });
    return new Response(JSON.stringify(u.pathname.endsWith("/pulls/3") ? { number: 3 } : {}), { status: 200 });
  };
  const ok = await worker.fetch(mcp(rpc("tools/list", {}), { headers: { authorization: "Bearer ghu_good" } }), env);
  assert.equal(ok.status, 200);
});

test("public: handleMcp never uses deps.trusted, even if a caller of it passes one (a Bearer token is needed, and it is the token that is used)", async () => {
  const trusted = { get: async () => { throw new Error("trusted must not be used by the public route"); }, canWrite: async () => { throw new Error("trusted must not be used"); } };
  const s = asker();
  const noToken = await handleMcp(mcp(call("get_review_status", { repository: "TanksterAI/ai-review", pull_number: 3 })), { OWNER_ID, MCP_OWNER_LOGIN: "owner-login" }, { fetch: async () => new Response("{}", { status: 200 }), trusted, ...s });
  assert.equal(noToken.status, 401);
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push([new URL(url).pathname, init.headers.authorization]); const p = new URL(url).pathname; return new Response(JSON.stringify(p === "/user" ? { login: "someone-else" } : p.endsWith("/pulls/3") ? { number: 3 } : { permissions: { push: true } }), { status: 200 }); };
  const res = await handleMcp(mcp(call("request_review", { repository: "TanksterAI/ai-review", pull_number: 3 }), { headers: { authorization: "Bearer ghu_mine" } }), { OWNER_ID, MCP_OWNER_LOGIN: "owner-login" }, { fetch: fetchImpl, trusted, ...s });
  assert.equal((await out(res)).isError, false);
  assert.ok(seen.every(([, a]) => a === "Bearer ghu_mine"));
  assert.equal(s.asked[0][2].login, "someone-else", "the public route acts as the token's own user, never as MCP_OWNER_LOGIN");
});

test("handleMcpTrusted without the App's access refuses before reading anything", async () => {
  for (const deps of [{}, { trusted: {} }, { trusted: { get: async () => null } }]) {
    const res = await handleMcpTrusted(mcp(rpc("ping", {})), appEnv(), deps);
    assert.equal(res.status, 503);
  }
  assert.equal((await handleMcpTrusted(mcp("", { method: "GET" }), appEnv(), {})).status, 405);
});

// ---- TanksterAI only ----

test("trusted: a repository outside TanksterAI is refused before GitHub is asked (positive control: a TanksterAI one is served)", async () => {
  const gh = fakeGithub(); gh.install();
  const s = asker();
  const serve = entry(appEnv(), { ...s, ...benched() });
  for (const repository of ["octocat/hello-world", "tanksterai/x/y", "TanksterAI", "TanksterAI/../x", "TanksterAI/a/b", "evil/TanksterAI/ai-review"]) {
    for (const name of ["get_review_status", "list_review_threads", "request_review"]) {
      const r = await out(await serve(mcp(call(name, { repository, pull_number: 1 }))));
      assert.equal(r.isError, true, `${name} ${repository}`);
    }
  }
  assert.equal(gh.seen.length, 0, "not even the App's token was minted");
  assert.equal(s.asked.length, 0);
  assert.equal((await out(await serve(mcp(call("get_review_status", { repository: "TanksterAI/night-ledger", pull_number: 1 }))))).isError, false);
});

test("trusted: BENCH_REPO pointed outside TanksterAI refuses review_diff and the evaluation (positive control: the default repository)", async () => {
  const gh = fakeGithub(); gh.install();
  const b = benched();
  const serveOut = entry(appEnv({ BENCH_REPO: "octocat/ai-review" }), { ...asker(), ...b });
  assert.equal((await out(await serveOut(mcp(call("review_diff", { diff: DIFF }))))).isError, true);
  assert.equal((await out(await serveOut(mcp(call("get_eval_and_calibration", {}))))).isError, true);
  assert.equal(b.ran.length, 0);
  const serveIn = entry(appEnv(), { ...asker(), ...b });
  assert.equal((await out(await serveIn(mcp(call("review_diff", { diff: DIFF }))))).json().status, "reviewed");
});

test("trustedGithub: only GETs of /repos/TanksterAI/<name> and its pull requests, for one repository, read-only", async () => {
  const gh = fakeGithub(); gh.install();
  const env = appEnv();
  const { createEffects } = await import("../src/effects.js");
  const { appConfig } = await import("../src/setup.js");
  const t = trustedGithub(createEffects(env, { config: await appConfig(env) }));
  for (const bad of ["/user", "/repos/octocat/x", "/repos/TanksterAI/x/issues", "/repos/TanksterAI/x/pulls/1/comments", "/repos/TanksterAI/../x", "/repos/TanksterAI/x?per_page=1", "/orgs/TanksterAI", "repos/TanksterAI/x", "/repos/TanksterAI/x/pulls/0", "/repos/TanksterAI/x/git/refs"]) {
    await assert.rejects(() => t.get(bad), /not an allowed path/, bad);
  }
  assert.equal(gh.seen.filter((r) => r.path.startsWith("/repos/")).length, 0);
  // The role check mints a read-only token too, and refuses a repository outside the organisation or a malformed login unasked.
  assert.equal(await t.canWrite("TanksterAI/ai-review", "owner-login"), true);
  assert.equal(await t.canWrite("octocat/ai-review", "owner-login"), false);
  assert.equal(await t.canWrite("TanksterAI/ai-review", "a/b"), false);
  assert.ok(minted.length > 0 && minted.every((p) => JSON.stringify(p) === JSON.stringify({ pull_requests: "read" })), JSON.stringify(minted));
  assert.equal((await t.get("/repos/TanksterAI/ai-review")).name, "ai-review");
  assert.equal((await t.get("/repos/TanksterAI/ai-review/pulls/9")).number, 9);
  assert.equal(await t.get("/repos/TanksterAI/ghost/pulls/5"), null, "a 404 is null, as for a user's token");
});

// ---- MCP_OWNER_LOGIN ----

test("trusted: with MCP_OWNER_LOGIN unset or malformed, request_review and review_diff fail closed and nothing runs; read-only tools still answer (positive control: set)", async () => {
  const gh = fakeGithub(); gh.install();
  for (const MCP_OWNER_LOGIN of [undefined, "", "   ", "owner login", "-bad", "a/b", "x".repeat(40), "owner-login\n", "trailing-"]) {
    const s = asker(); const b = benched();
    const serve = entry(appEnv({ MCP_OWNER_LOGIN }), { ...s, ...b });
    const req = await out(await serve(mcp(call("request_review", { repository: "TanksterAI/night-ledger", pull_number: 4 }))));
    assert.equal(req.isError, true, JSON.stringify(MCP_OWNER_LOGIN));
    assert.match(req.text, /MCP_OWNER_LOGIN/);
    assert.equal((await out(await serve(mcp(call("review_diff", { diff: DIFF }))))).isError, true);
    assert.equal(s.asked.length, 0, "no review was requested");
    assert.equal(b.ran.length, 0, "no model ran");
    // The reads do not act as a person, so they do not need it.
    assert.equal((await out(await serve(mcp(call("get_review_status", { repository: "TanksterAI/night-ledger", pull_number: 4 }))))).isError, false);
  }
  const s = asker();
  const ok = await out(await entry(appEnv(), { ...s, ...benched() })(mcp(call("request_review", { repository: "TanksterAI/night-ledger", pull_number: 4 }))));
  assert.equal(ok.isError, false);
  assert.equal(s.asked[0][2].login, "owner-login");
  assert.equal(ownerLogin({}), null);
  assert.equal(ownerLogin({ MCP_OWNER_LOGIN: "owner-login" }), "owner-login");
});

test("trusted: an owner login without write access to the repository is refused (positive control: admin)", async () => {
  for (const [role, refused] of [["read", true], ["triage", true], ["write", false], ["maintain", false], ["admin", false]]) {
    const gh = fakeGithub({ role }); gh.install();
    const s = asker(); const b = benched();
    const serve = entry(appEnv(), { ...s, ...b });
    assert.equal((await out(await serve(mcp(call("request_review", { repository: "TanksterAI/night-ledger", pull_number: 4 }))))).isError, refused, role);
    assert.equal((await out(await serve(mcp(call("review_diff", { diff: DIFF }))))).isError, refused, role);
    assert.equal(s.asked.length, refused ? 0 : 1, role);
    assert.equal(b.ran.length, refused ? 0 : 1, role);
  }
});

test("trusted: a pull request the App cannot see (not installed) is refused, not guessed at", async () => {
  const gh = fakeGithub({ installed: false }); gh.install();
  const s = asker();
  const r = await out(await entry(appEnv(), { ...s, ...benched() })(mcp(call("get_review_status", { repository: "TanksterAI/night-ledger", pull_number: 4 }))));
  assert.equal(r.isError, true);
  assert.equal(s.asked.length, 0);
});
