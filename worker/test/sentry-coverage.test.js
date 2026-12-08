import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCoverage, classify, coverageLine, KIT_HOME, manifestsIn, MAX_READS } from "../src/sentry-coverage.js";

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

test("dependencies, tooling and fixtures are not the repository's own runtime; deep folders are", () => {
  assert.equal(run(["node_modules/x/wrangler.toml", "test/fixtures/Dockerfile", "examples/app/package.json", ".devcontainer/Dockerfile", ".github/actions/x/Dockerfile"]).state, "none");
  assert.equal(run(["a/b/c/d/wrangler.toml"]).state, "missing", "a Worker four folders deep is still a Worker");
});

test("a covered repository is never nagged for what was not read: a deep manifest with the SDK, unread, is not checked; read, covered", () => {
  // Seven package.json files: the six shallowest are read, the deepest is not.
  const paths = ["wrangler.toml", ...Array.from({ length: 6 }, (_, i) => `p${i}/package.json`), "apps/a/b/c/package.json"];
  const texts = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`p${i}/package.json`, pkg({ lodash: "4" })]));
  assert.equal(run(paths, texts).state, "unchecked");
  assert.equal(run(["wrangler.toml", "apps/a/b/c/package.json"], { "apps/a/b/c/package.json": pkg({ "@sentry/cloudflare": "9" }) }).state, "covered");
});

test("Sentry build tooling is not an SDK; devDependencies count (Workers bundle them); comments are not dependencies", () => {
  for (const tool of ["@sentry/cli", "@sentry/vite-plugin", "@sentry/webpack-plugin", "@sentry/types", "@sentry/wizard", "@sentry/bundler-plugin-core"]) {
    assert.equal(run(["wrangler.toml", "package.json"], { "package.json": JSON.stringify({ devDependencies: { [tool]: "1" } }) }).state, "missing", tool);
  }
  assert.equal(run(["wrangler.toml", "package.json"], { "package.json": JSON.stringify({ devDependencies: { "@sentry/cloudflare": "9" } }) }).state, "covered");
  assert.equal(run(["requirements.txt"], { "requirements.txt": "httpx\n# TODO add sentry-sdk\n" }).state, "missing");
  assert.equal(run(["requirements.txt"], { "requirements.txt": "sentry-sdk[fastapi]>=2  # errors\n" }).state, "covered");
  assert.equal(run(["requirements.txt"], { "requirements.txt": "git+https://github.com/getsentry/sentry-python@2.0#egg=sentry-sdk\n" }).state, "covered", "a VCS requirement");
});

test("every Python and Cargo form: requirements folders, Pipfile, setup files, extras, inline tables, workspace keys", () => {
  assert.equal(run(["Dockerfile", "requirements/base.txt"], { "requirements/base.txt": "sentry-sdk==2\n" }).state, "covered");
  assert.equal(run(["Dockerfile", "requirements/base.txt"]).state, "unchecked", "a Python manifest seen but not read");
  assert.equal(run(["Pipfile"], { Pipfile: '[packages]\nsentry-sdk = "*"\n' }).state, "covered");
  assert.equal(run(["setup.py"], { "setup.py": 'setup(install_requires=["sentry_sdk>=2"])' }).state, "covered");
  assert.equal(run(["pyproject.toml"], { "pyproject.toml": '[tool.poetry.dependencies]\nsentry-sdk = {version = "^2", extras = ["fastapi"]}' }).state, "covered");
  assert.equal(run(["Cargo.toml"], { "Cargo.toml": '[dependencies]\nsentry = { version = "0.34", features = ["anyhow"] }\n' }).state, "covered");
  assert.equal(run(["Cargo.toml"], { "Cargo.toml": "[dependencies]\nsentry.workspace = true\n" }).state, "covered");
});

test("the kit counts under vendor/, never in docs or examples", () => {
  assert.equal(run(["wrangler.toml", "vendor/tankster/shared/observability.ts"]).state, "covered");
  assert.equal(run(["wrangler.toml", "docs/shared/observability.ts"]).state, "missing");
  assert.equal(run(["wrangler.toml", "examples/x/shared/observability.ts"]).state, "missing");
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

test("checkCoverage reads the tree, at most MAX_READS manifests by blob, and the property", async () => {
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

test("a failed sentry_status read is never reported as a gap: it may be exempt, so not checked; a covered repository stays covered", async () => {
  const fx = (pkgDeps, prop) => ({
    async tree() { return { tree: [{ path: "wrangler.toml", type: "blob", sha: "w" }, { path: "package.json", type: "blob", sha: "p" }] }; },
    async blob() { const t = pkg(pkgDeps); return { bytes: new TextEncoder().encode(t), size: t.length }; },
    async repoProperty() { return prop(); },
  });
  const failed = await checkCoverage(fx({ hono: "4" }, () => { throw new Error("502"); }), "TanksterAI/x", "a".repeat(40));
  assert.equal(failed.state, "unchecked", "the property may say exempt: not a gap");
  assert.equal(coverageLine(failed), "Sentry coverage: not checked (the org property `sentry_status` could not be read).");
  const unset = await checkCoverage(fx({ hono: "4" }, () => null), "TanksterAI/x", "a".repeat(40));
  assert.equal(unset.state, "missing", "an unset property is a real gap");
  const covered = await checkCoverage(fx({ hono: "4", "@sentry/cloudflare": "9" }, () => { throw new Error("502"); }), "TanksterAI/x", "a".repeat(40));
  assert.equal(covered.state, "covered", "the property only matters to a gap");
});

test("checkCoverage: a tree with no file list, a cut tree, a manifest too large or failing to read: all not checked", async () => {
  const sha = "a".repeat(40);
  const base = (over) => ({ async tree() { return { tree: [{ path: "wrangler.toml", type: "blob", sha: "w" }, { path: "package.json", type: "blob", sha: "p" }] }; }, async blob() { return { bytes: new TextEncoder().encode(pkg({ hono: "4" })), size: 10 }; }, async repoProperty() { return null; }, ...over });
  assert.equal((await checkCoverage(base({ async tree() { return {}; } }), "TanksterAI/x", sha)).state, "unchecked");
  assert.equal((await checkCoverage(base({ async tree() { return null; } }), "TanksterAI/x", sha)).state, "unchecked");
  assert.equal((await checkCoverage(base({ async tree() { return { truncated: true, tree: [{ path: "wrangler.toml", type: "blob", sha: "w" }] }; } }), "TanksterAI/x", sha)).state, "unchecked", "truncated reaches classify");
  assert.equal((await checkCoverage(base({ async blob() { return { bytes: new Uint8Array(0), size: Infinity, tooLarge: true }; } }), "TanksterAI/x", sha)).state, "unchecked", "too large is not read");
  // Read as empty text, a requirements file would say "no Sentry": too large is unread, never empty.
  const req = base({ async tree() { return { tree: [{ path: "Dockerfile", type: "blob", sha: "d" }, { path: "requirements.txt", type: "blob", sha: "r" }] }; }, async blob() { return { bytes: new Uint8Array(0), size: Infinity, tooLarge: true }; } });
  assert.equal((await checkCoverage(req, "TanksterAI/x", sha)).state, "unchecked");
  assert.equal((await checkCoverage(base({ async blob() { throw new Error("502"); } }), "TanksterAI/x", sha)).state, "unchecked", "a failed read is unread");
  assert.equal((await checkCoverage(base({}), "TanksterAI/x", sha)).state, "missing", "control: read and found nothing");
});

test("the kit is known by its fingerprint at any path; a changed copy still covers but is named as differing", async () => {
  const kitText = "// Tankster observability kit for Cloudflare Workers: scrubbing and Sentry options.\n// Canonical copy: TanksterAI/mcp-workers shared/observability.ts. Vendored copies stay identical\nexport const KIT_VERSION = '1.0.0';\n";
  const C = "c".repeat(40), O = "0".repeat(40), X = "e".repeat(40);
  const fx = (entries, { canonical = C, blobs = {}, failBlob = false } = {}) => ({
    asked: [],
    async defaultBranchFileSha(repo, path) { this.asked.push([repo, path]); if (canonical instanceof Error) throw canonical; return canonical; },
    async tree() { return { tree: [{ path: "wrangler.toml", type: "blob", sha: "f".repeat(40) }, ...entries.map(([path, sha]) => ({ path, type: "blob", sha }))] }; },
    async blob(_r, sha) { if (failBlob) throw new Error("502"); const t = blobs[sha] ?? ""; return { bytes: new TextEncoder().encode(t), size: t.length }; },
    async repoProperty() { return null; },
  });
  // An exact copy at a path the old name rule never looked at.
  const exact = fx([["worker/src/observability.ts", C]]);
  const c1 = await checkCoverage(exact, "TanksterAI/x", "a".repeat(40));
  assert.deepEqual(exact.asked, [[KIT_HOME.repo, KIT_HOME.path]]);
  assert.equal(c1.state, "covered");
  assert.equal(coverageLine(c1), "Sentry coverage: covered by the Tankster kit (Cloudflare Worker).");
  // A copy that has fallen behind: covered, and the line says which file to update.
  const c2 = await checkCoverage(fx([["src/observability.ts", O]], { blobs: { [O]: kitText } }), "TanksterAI/x", "a".repeat(40));
  assert.equal(c2.state, "covered");
  assert.deepEqual(c2.kitStale, ["src/observability.ts"]);
  assert.match(coverageLine(c2), /`src\/observability\.ts` differs from the canonical kit: copy `shared\/observability\.ts` from TanksterAI\/mcp-workers\./);
  // A file of that name that is not the kit covers nothing.
  const c3 = await checkCoverage(fx([["src/observability.ts", X]], { blobs: { [X]: "export const metrics = 1;\n" } }), "TanksterAI/x", "a".repeat(40));
  assert.equal(c3.state, "missing");
  // A possible copy that cannot be read is never reported as a gap.
  const c4 = await checkCoverage(fx([["src/observability.ts", X]], { failBlob: true }), "TanksterAI/x", "a".repeat(40));
  assert.equal(c4.state, "unchecked");
  // A copy under docs or examples does not count, exact or not.
  const c5 = await checkCoverage(fx([["docs/observability.ts", C]]), "TanksterAI/x", "a".repeat(40));
  assert.equal(c5.state, "missing");
  // The canonical copy unreadable: the old rule (the name) still applies, and nothing is called out of date.
  const c6 = await checkCoverage(fx([["worker/src/shared/observability.ts", O]], { canonical: new Error("404") }), "TanksterAI/x", "a".repeat(40));
  assert.equal(c6.state, "covered");
  assert.deepEqual(c6.kitStale ?? [], []);
});

test("the kit's content rule never turns a blind spot into a gap, and its own home is never out of step", async () => {
  const C = "c".repeat(40), K = "1".repeat(40), N = "2".repeat(40);
  const header = "// Tankster observability kit for Cloudflare Workers: scrubbing and Sentry options.\n// Canonical copy: TanksterAI/mcp-workers shared/observability.ts. Vendored copies stay identical\n";
  const fx = (entries, blobs = {}, { tooLarge = [] } = {}) => ({
    async defaultBranchFileSha() { return C; },
    async tree() { return { tree: [{ path: "wrangler.toml", type: "blob", sha: "f".repeat(40) }, ...entries.map(([path, sha]) => ({ path, type: "blob", sha }))] }; },
    async blob(_r, sha) { if (tooLarge.includes(sha)) return { bytes: new Uint8Array(0), size: Infinity, tooLarge: true }; const t = blobs[sha] ?? ""; return { bytes: new TextEncoder().encode(t), size: t.length }; },
    async repoProperty() { return null; },
  });
  const at = (f) => checkCoverage(f, "TanksterAI/x", "a".repeat(40));
  // A path with characters not shown is still read; the summary counts it without naming it.
  const odd = await at(fx([["packages/@tankster/observability.ts", K]], { [K]: header }));
  assert.equal(odd.state, "covered");
  assert.match(coverageLine(odd), /1 other file differs from the canonical kit/);
  // A leading line before the header still counts.
  assert.equal((await at(fx([["src/observability.ts", K]], { [K]: `// @ts-nocheck\n${header}` }))).state, "covered");
  // Three shallower lookalikes use up the reads: the deeper copy is unread, so unchecked, not missing.
  const crowd = [["a/observability.ts", N], ["b/observability.ts", N], ["c/observability.ts", N], ["d/e/observability.ts", K]];
  assert.equal((await at(fx(crowd, { [N]: "export {};\n", [K]: header }))).state, "unchecked");
  // Too large to read is unread.
  assert.equal((await at(fx([["src/observability.ts", K]], {}, { tooLarge: [K] }))).state, "unchecked");
  // The Python kit still counts by name when the canonical copy is readable.
  assert.equal((await at(fx([["svc/tankster_observability.py", N]]))).state, "covered");
  // mcp-workers editing its own kit: covered, nothing named as out of step.
  const own = await checkCoverage(fx([["shared/observability.ts", N]], { [N]: header }), "TanksterAI/mcp-workers", "a".repeat(40));
  assert.equal(own.state, "covered");
  assert.equal(own.kitStale, undefined);
});

test("a canonical copy that cannot be read is logged, and the name rule applies", async () => {
  const logs = [];
  const f = {
    async defaultBranchFileSha() { throw Object.assign(new Error("installation not found"), { status: 422 }); },
    async tree() { return { tree: [{ path: "wrangler.toml", type: "blob", sha: "f".repeat(40) }, { path: "src/observability.ts", type: "blob", sha: "1".repeat(40) }] }; },
    async blob() { throw new Error("not read under the name rule"); },
    async repoProperty() { return null; },
  };
  const c = await checkCoverage(f, "TanksterAI/x", "a".repeat(40), { log: (x) => logs.push(x) });
  assert.equal(c.state, "missing");
  assert.deepEqual(logs.map((l) => [l.ev, l.status]), [["kit_canonical_unread", 422]]);
});

test("possible copies are read shallowest first; the header needs both lines; the canonical id must be a blob id; plural wording", async () => {
  const K = "1".repeat(40), N = "2".repeat(40), M = "3".repeat(40);
  const header = "// Tankster observability kit for Cloudflare Workers: scrubbing and Sentry options.\n// Canonical copy: TanksterAI/mcp-workers shared/observability.ts. Vendored copies stay identical\n";
  const fx = (entries, blobs = {}, canonical = "c".repeat(40)) => ({
    async defaultBranchFileSha() { return canonical; },
    async tree() { return { tree: [{ path: "wrangler.toml", type: "blob", sha: "f".repeat(40) }, ...entries.map(([path, sha]) => ({ path, type: "blob", sha }))] }; },
    async blob(_r, sha) { const t = blobs[sha] ?? ""; return { bytes: new TextEncoder().encode(t), size: t.length }; },
    async repoProperty() { return null; },
  });
  const at = (f) => checkCoverage(f, "TanksterAI/x", "a".repeat(40));
  // The shallow copy is read before three deeper lookalikes that sort first by name.
  const deep = [["a/b/observability.ts", N], ["a/c/observability.ts", N], ["a/d/observability.ts", N], ["z/observability.ts", K]];
  assert.equal((await at(fx(deep, { [N]: "export {};\n", [K]: header }))).state, "covered");
  // The first header line alone is not the kit.
  assert.equal((await at(fx([["src/observability.ts", K]], { [K]: header.split("\n")[0] + "\nexport {};\n" }))).state, "missing");
  // A canonical id that is not a blob id is no fingerprint: the name rule applies.
  assert.equal((await at(fx([["src/observability.ts", "nope"]], {}, "nope"))).state, "missing");
  // Two copies out of step: "differ".
  const two = await at(fx([["a/observability.ts", K], ["b/observability.ts", M]], { [K]: header, [M]: header }));
  assert.match(coverageLine(two), /`a\/observability\.ts`, `b\/observability\.ts` differ from the canonical kit/);
});
