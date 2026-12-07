import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCoverage, classify, coverageLine, manifestsIn, MAX_READS } from "../src/sentry-coverage.js";

const pkg = (deps) => JSON.stringify({ dependencies: deps });
const run = (paths, texts = {}, status = "unclassified", truncated = false) => {
  const m = manifestsIn(paths);
  return classify({ ...m, texts: new Map(Object.entries(texts)), status, truncated });
};

test("a Worker with no Sentry is missing; with the vendored kit or a Sentry SDK it is covered", () => {
  assert.equal(run(["wrangler.jsonc", "src/index.js"]).state, "missing");
  assert.deepEqual(run(["wrangler.jsonc"]).runtimes, ["Cloudflare Worker"]);
  const kit = run(["worker/wrangler.jsonc", "worker/src/shared/observability.ts"]);
  assert.deepEqual([kit.state, kit.via], ["covered", "the Tankster kit"]);
  const sdk = run(["wrangler.toml", "package.json"], { "package.json": pkg({ "@sentry/cloudflare": "^9" }) });
  assert.deepEqual([sdk.state, sdk.via], ["covered", "a Sentry SDK"]);
});

test("each runtime is told from its manifests, and each language's SDK is found", () => {
  assert.deepEqual(run(["package.json"], { "package.json": pkg({ next: "15", react: "19" }) }).runtimes, ["browser frontend"]);
  assert.deepEqual(run(["package.json"], { "package.json": pkg({ hono: "4" }) }).runtimes, ["Node service"]);
  assert.equal(run(["Dockerfile"]).state, "missing");
  assert.equal(run(["docker-compose.prod.yml"]).runtimes[0], "Docker service");
  assert.equal(run(["pyproject.toml"], { "pyproject.toml": '[project]\ndependencies = ["httpx"]' }).state, "missing");
  assert.equal(run(["pyproject.toml"], { "pyproject.toml": '[project]\ndependencies = ["sentry-sdk>=2"]' }).state, "covered");
  assert.equal(run(["requirements.txt"], { "requirements.txt": "sentry_sdk==2.1\n" }).state, "covered");
  assert.equal(run(["src/tankster_observability.py", "pyproject.toml"], { "pyproject.toml": "[project]" }).state, "covered");
  assert.equal(run(["Cargo.toml"], { "Cargo.toml": '[dependencies]\nsentry = "0.34"\n' }).state, "covered");
  assert.equal(run(["Cargo.toml"], { "Cargo.toml": '[dependencies]\nserde = "1"\n' }).state, "missing");
});

test("nothing that runs is nothing to cover; exempt is exempt; a library's package.json is not a runtime", () => {
  assert.equal(run(["README.md", "docs/a.md"]).state, "none");
  assert.equal(run(["package.json"], { "package.json": pkg({ lodash: "4" }) }).state, "none");
  assert.equal(run(["wrangler.jsonc"], {}, "exempt").state, "exempt");
});

test("dependencies, fixtures and deep folders are not the repository's own runtime", () => {
  assert.equal(run(["node_modules/x/wrangler.toml", "test/fixtures/Dockerfile", "examples/app/package.json", "a/b/c/d/wrangler.toml"]).state, "none");
});

test("never a gap or a pass it did not see: unread manifests, an unparsable one, or a cut tree say not checked", () => {
  assert.equal(run(["wrangler.jsonc", "package.json"]).state, "unchecked", "a manifest not read");
  assert.equal(run(["package.json"], { "package.json": "{not json" }).state, "unchecked");
  assert.equal(run(["wrangler.jsonc"], {}, "unclassified", true).state, "unchecked");
  // Covered is still covered when something else went unread: the SDK was seen.
  assert.equal(run(["wrangler.jsonc", "a/package.json", "b/package.json"], { "a/package.json": pkg({ "@sentry/node": "9" }) }).state, "covered");
});

test("coverageLine: a gap is advisory and says how to exempt; the rest are one short line; nothing to cover says nothing", () => {
  assert.match(coverageLine({ state: "missing", runtimes: ["Cloudflare Worker"] }), /^\*\*Sentry coverage \(advisory\):\*\* this repository runs Cloudflare Worker, .*does not block.*`sentry_status` to `exempt`/);
  assert.equal(coverageLine({ state: "covered", runtimes: ["Python"], via: "a Sentry SDK" }), "Sentry coverage: covered by a Sentry SDK (Python).");
  assert.equal(coverageLine({ state: "unchecked", runtimes: [], why: "x" }), "Sentry coverage: not checked (x).");
  assert.equal(coverageLine({ state: "none", runtimes: [] }), null);
  assert.equal(coverageLine(null), null);
});

test("checkCoverage reads the tree, at most MAX_READS manifests by blob, and the property; a failed property read is unclassified", async () => {
  const calls = [];
  const blobs = new Map([["b1", pkg({ hono: "4" })], ["b2", "[project]"]]);
  const fx = {
    async tree() { calls.push("tree"); return { tree: [
      { path: "wrangler.jsonc", type: "blob", sha: "w1" }, { path: "package.json", type: "blob", sha: "b1" },
      ...Array.from({ length: 9 }, (_, i) => ({ path: `p${i}/requirements.txt`, type: "blob", sha: "b2" })),
    ] }; },
    async blob(_r, sha) { calls.push(`blob:${sha}`); const t = blobs.get(sha); return t ? { bytes: new TextEncoder().encode(t), size: t.length } : null; },
    async repoProperty() { calls.push("prop"); throw new Error("403"); },
  };
  const c = await checkCoverage(fx, "TanksterAI/x", "a".repeat(40));
  assert.equal(calls.filter((x) => x.startsWith("blob:")).length, MAX_READS, "never more than MAX_READS reads");
  assert.ok(calls.includes("prop"));
  assert.equal(c.state, "unchecked", "manifests past the limit went unread: not checked, never missing");
  const exempt = await checkCoverage({ ...fx, async repoProperty() { return "exempt"; } }, "TanksterAI/x", "a".repeat(40));
  assert.equal(exempt.state, "exempt");
});
