// Sentry coverage (issue #19): does the repository's runtime report to Sentry?
//
// Read from the commit under review, never stored, so it cannot go stale:
// the manifests say what runs (a Worker, a Docker service, a frontend, a
// Python or Rust service), and the dependencies or the vendored Tankster kit
// say whether Sentry is in it. The org custom property `sentry_status`
// (sdk, kit, exempt, unclassified; unclassified when unset) can mark a
// repository exempt. Advisory: it is shown in the review summary and never
// changes the status or the approval.

// Manifests, anywhere outside dependencies, tooling and fixtures. The ones
// read are the shallowest first, up to MAX_READS; one not read leaves the
// answer "not checked" unless Sentry was already seen.
const MANIFEST = /(?:^|\/)(wrangler\.(?:jsonc|json|toml)|Dockerfile(?:\.[\w.-]+)?|docker-compose[\w.-]*\.ya?ml|compose\.ya?ml|package\.json|pyproject\.toml|requirements[\w.-]*\.txt|requirements\/[\w.-]+\.txt|Pipfile|setup\.py|setup\.cfg|Cargo\.toml)$/;
const SKIP = /(?:^|\/)(?:node_modules|vendor|third_party|\.git|\.github|\.devcontainer|fixtures?|testdata|examples?|__fixtures__)\//;
// The Tankster observability kit, vendored byte for byte (TypeScript, Python):
// found under vendor/ too, never in docs, fixtures or examples.
const KIT = /(?:^|\/)(?:shared\/observability\.ts|tankster_observability\.py)$/;
const KIT_SKIP = /(?:^|\/)(?:node_modules|docs?|fixtures?|testdata|examples?|__fixtures__)\//;
// The manifests whose text is read (the rest are known from their names).
const READ = /(?:^|\/)(?:package\.json|pyproject\.toml|requirements[\w.-]*\.txt|requirements\/[\w.-]+\.txt|Pipfile|setup\.py|setup\.cfg|Cargo\.toml)$/;
// Sentry packages that are build tooling, not an SDK that reports anything.
const TOOLING = /^@sentry\/(?:cli|wizard|types|bundler-plugin-core|[\w-]+-plugin)$/;
export const MAX_READS = 6;
const MAX_BYTES = 200_000;

const depth = (p) => p.split("/").length - 1;

// The manifest paths in a tree listing, and the ones to read, fewest folders first.
export function manifestsIn(paths) {
  const found = paths.filter((p) => MANIFEST.test(p) && !SKIP.test(p));
  const toRead = found.filter((p) => READ.test(p)).sort((a, b) => depth(a) - depth(b) || a.localeCompare(b)).slice(0, MAX_READS);
  return { found, toRead, kit: paths.some((p) => KIT.test(p) && !KIT_SKIP.test(p)) };
}

function packageDeps(text) {
  try {
    const j = JSON.parse(text);
    return Object.keys({ ...(j?.dependencies ?? {}), ...(j?.devDependencies ?? {}), ...(j?.peerDependencies ?? {}) });
  } catch {
    return null;
  }
}

// What runs, and whether Sentry is in it.
// texts: path -> text for the manifests read (missing: not read).
// status: the sentry_status property ("unclassified" when unset or unread).
// statusUnread: the property read failed, so a would-be gap is "unchecked".
export function classify({ found, kit, texts, status, statusUnread = false, truncated = false }) {
  const runtimes = new Set();
  let sdk = false;
  let unread = 0;
  for (const p of found) {
    const name = p.split("/").pop();
    if (/^wrangler\./.test(name)) runtimes.add("Cloudflare Worker");
    else if (/^Dockerfile|compose/.test(name)) runtimes.add("Docker service");
    else if (READ.test(p)) {
      const text = texts.get(p);
      if (typeof text !== "string") { unread++; continue; }
      if (name === "package.json") {
        const deps = packageDeps(text);
        if (deps === null) { unread++; continue; }
        if (deps.some((d) => d.startsWith("@sentry/") && !TOOLING.test(d))) sdk = true;
        if (deps.some((d) => ["react", "react-dom", "next", "vue", "svelte", "@sveltejs/kit", "astro"].includes(d))) runtimes.add("browser frontend");
        if (deps.some((d) => ["hono", "express", "fastify", "koa"].includes(d))) runtimes.add("Node service");
      } else if (name === "Cargo.toml") {
        if (/^\s*sentry\s*(?:=|\.)|^\s*\[(?:workspace\.)?dependencies\.sentry\]/m.test(text)) sdk = true;
        runtimes.add("Rust");
      } else {
        // Comments are not dependencies ("# TODO add sentry-sdk").
        const code = text.split("\n").map((l) => l.replace(/(^|\s)#.*$/, "$1")).join("\n");
        if (/(?:^|[\s"'(,\[=])sentry[-_]sdk\b/im.test(code)) sdk = true;
        runtimes.add("Python");
      }
    }
  }
  const list = [...runtimes];
  const s = typeof status === "string" ? status : null;
  if (s === "exempt") return { state: "exempt", runtimes: list, status: s };
  if (sdk || kit) return { state: "covered", runtimes: list, via: kit && sdk ? "the Tankster kit and a Sentry SDK" : kit ? "the Tankster kit" : "a Sentry SDK", status: s };
  // Not known to be missing: part of the tree or a manifest went unread.
  if (truncated || unread) return { state: "unchecked", runtimes: list, why: truncated ? "the repository's file list was cut short" : `${unread} manifest${unread === 1 ? "" : "s"} could not be read`, status: s };
  if (!list.length) return { state: "none", runtimes: list, status: s };
  // An unread property may be "exempt": not a gap either.
  if (statusUnread) return { state: "unchecked", runtimes: list, why: "the org property `sentry_status` could not be read", status: s };
  return { state: "missing", runtimes: list, status: s };
}

// One line for the review summary, or null when there is nothing to say.
export function coverageLine(c) {
  if (!c) return null;
  const what = (c.runtimes ?? []).join(", ");
  if (c.state === "missing") {
    return `**Sentry coverage (advisory):** this repository runs ${what}, and no Sentry SDK or Tankster observability kit was found in it. It does not block. If it should not report to Sentry, set the org property \`sentry_status\` to \`exempt\`.`;
  }
  if (c.state === "unchecked") return `Sentry coverage: not checked (${c.why}).`;
  if (c.state === "covered") return `Sentry coverage: covered by ${c.via}${what ? ` (${what})` : ""}.`;
  if (c.state === "exempt") return "Sentry coverage: exempt (org property `sentry_status`).";
  return null;
}

// Reads what classify needs at a commit: the tree, up to MAX_READS manifests,
// and the property. Any read that fails makes the answer "unchecked", never
// "missing": a blind spot is never reported as a gap or as a pass.
export async function checkCoverage(fx, repoFull, sha) {
  if (typeof fx.tree !== "function" || typeof fx.blob !== "function") return null;
  const tree = await fx.tree(repoFull, sha);
  // No file list at all is not an empty repository: not checked.
  if (!Array.isArray(tree?.tree)) return { state: "unchecked", runtimes: [], why: "the repository's file list could not be read" };
  const entries = tree.tree.filter((e) => e?.type === "blob" && typeof e.path === "string");
  const { found, toRead, kit } = manifestsIn(entries.map((e) => e.path));
  const texts = new Map();
  for (const p of toRead) {
    const e = entries.find((x) => x.path === p);
    try {
      const b = await fx.blob(repoFull, e.sha, { maxBytes: MAX_BYTES });
      if (b && !b.tooLarge) texts.set(p, new TextDecoder().decode(b.bytes));
    } catch {
      // Left unread: counted as such.
    }
  }
  // Manifests past MAX_READS are unread too.
  let status = null;
  let statusUnread = false;
  if (typeof fx.repoProperty === "function") {
    try {
      status = await fx.repoProperty(repoFull, "sentry_status");
    } catch {
      statusUnread = true;
    }
  }
  return classify({ found, kit, texts, status: status ?? "unclassified", statusUnread, truncated: Boolean(tree?.truncated) });
}
