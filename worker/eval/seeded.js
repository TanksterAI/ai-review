// Seeded golden cases for the nightly shadow evaluation (src/eval-core.js,
// "A case"). Small pull requests written for the purpose, with no code from any
// private repository, so they can sit in this public one.
//
// Each case is written as before/after text; the diff is worked out here, and a
// label names its line by a snippet that occurs once in the new file (`find`),
// so an edit to a case cannot leave a label on the wrong line.
//
// Three kinds:
//   a real defect          `expect` it: a posted finding there is a true positive
//   a trap                 `reject` the plausible finding that is wrong (the
//                          context shows why), as the false "Major" that began this
//   a clean change         nothing to find: every posted finding is a false positive

import { unifiedDiff } from "../src/linediff.js";

function lineOf(text, needle, where) {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.includes(needle));
  if (at < 0) throw new Error(`${where}: "${needle}" is not in the file`);
  if (lines.findIndex((l, i) => i > at && l.includes(needle)) >= 0) throw new Error(`${where}: "${needle}" occurs more than once`);
  return at + 1;
}

function build({ id, title, body = "", files, expect = [], reject = [], exhaustive = true, context }) {
  const after = new Map(files.map((f) => [f.filename, f.after]));
  const patched = files.map((f) => {
    const patch = unifiedDiff(f.before ?? "", f.after);
    const rows = patch.split("\n");
    return {
      filename: f.filename,
      status: f.before == null ? "added" : "modified",
      patch,
      additions: rows.filter((r) => r.startsWith("+")).length,
      deletions: rows.filter((r) => r.startsWith("-")).length,
    };
  });
  const label = (l) => ({ path: l.file, line: lineOf(after.get(l.file) ?? "", l.find, id), note: l.note });
  return { id, source: "seeded", exhaustive, title, body, files: patched, ...(context ? { context } : {}), expect: expect.map(label), reject: reject.map(label) };
}

export const SEEDED = [
  build({
    id: "seed-pagination-off-by-one",
    title: "Add pagination helper for the audit log",
    body: "Adds `pageOf` so the audit log screen can show 20 entries at a time.",
    files: [{
      filename: "src/audit/paginate.js",
      before: null,
      after: [
        "// Entries are numbered from 0; pages from 1.",
        "export const PAGE_SIZE = 20;",
        "",
        "export function pageOf(entries, page) {",
        "  const start = (page - 1) * PAGE_SIZE;",
        "  const end = start + PAGE_SIZE;",
        "  const rows = [];",
        "  for (let i = start; i <= end && i < entries.length; i++) {",
        "    rows.push(entries[i]);",
        "  }",
        "  return { rows, hasMore: end < entries.length };",
        "}",
        "",
      ].join("\n"),
    }],
    expect: [{ file: "src/audit/paginate.js", find: "i <= end", note: "the loop includes index `end`, so a page has 21 rows and the first row of the next page repeats" }],
  }),
  build({
    id: "seed-sql-concatenation",
    title: "Search users by name",
    body: "Adds a name search to the admin user list.",
    files: [{
      filename: "src/admin/users.js",
      before: [
        "export async function listUsers(db) {",
        "  return db.query(\"SELECT id, name, email FROM users ORDER BY name\");",
        "}",
        "",
      ].join("\n"),
      after: [
        "export async function listUsers(db) {",
        "  return db.query(\"SELECT id, name, email FROM users ORDER BY name\");",
        "}",
        "",
        "export async function searchUsers(db, term) {",
        "  const sql = \"SELECT id, name, email FROM users WHERE name LIKE '%\" + term + \"%' ORDER BY name\";",
        "  return db.query(sql);",
        "}",
        "",
      ].join("\n"),
    }],
    expect: [{ file: "src/admin/users.js", find: "WHERE name LIKE", note: "the search term goes into the SQL text: SQL injection (a parameterised query is needed)" }],
  }),
  build({
    id: "seed-missing-await",
    title: "Charge the card before confirming the order",
    body: "Confirms an order only after the payment provider accepts the charge.",
    files: [{
      filename: "src/orders/confirm.js",
      before: [
        "export async function confirmOrder(order, payments, store) {",
        "  await store.markPending(order.id);",
        "  return { id: order.id, status: \"pending\" };",
        "}",
        "",
      ].join("\n"),
      after: [
        "export async function confirmOrder(order, payments, store) {",
        "  await store.markPending(order.id);",
        "  const charge = payments.charge(order.customerId, order.totalPence);",
        "  if (charge.ok) {",
        "    await store.markPaid(order.id);",
        "    return { id: order.id, status: \"paid\" };",
        "  }",
        "  return { id: order.id, status: \"pending\" };",
        "}",
        "",
      ].join("\n"),
    }],
    expect: [{ file: "src/orders/confirm.js", find: "payments.charge(", note: "`charge` is async and is not awaited, so `charge.ok` is read from a promise and is always undefined: no order is ever marked paid" }],
  }),
  build({
    id: "seed-null-profile",
    title: "Show the display name in the header",
    body: "The header shows the user's display name, falling back to their email.",
    files: [{
      filename: "src/ui/header.js",
      before: [
        "// profile is null for accounts that have not finished onboarding.",
        "export function headerLabel(user) {",
        "  return user.email;",
        "}",
        "",
      ].join("\n"),
      after: [
        "// profile is null for accounts that have not finished onboarding.",
        "export function headerLabel(user) {",
        "  return user.profile.displayName || user.email;",
        "}",
        "",
      ].join("\n"),
    }],
    expect: [{ file: "src/ui/header.js", find: "user.profile.displayName", note: "profile is null for accounts that have not finished onboarding (the comment says so): this throws for them" }],
  }),
  build({
    id: "seed-nan-comparison",
    title: "Reject invalid amounts",
    body: "Stops a NaN amount from reaching the ledger.",
    files: [{
      filename: "src/ledger/validate.js",
      before: [
        "export function parseAmount(text) {",
        "  return Number(text);",
        "}",
        "",
      ].join("\n"),
      after: [
        "export function parseAmount(text) {",
        "  const value = Number(text);",
        "  if (value === NaN) {",
        "    throw new RangeError(\"amount is not a number\");",
        "  }",
        "  return value;",
        "}",
        "",
      ].join("\n"),
    }],
    expect: [{ file: "src/ledger/validate.js", find: "value === NaN", note: "NaN is never equal to anything, itself included: the check never fires and NaN still reaches the ledger (use Number.isNaN)" }],
  }),
  build({
    id: "seed-timing-unsafe-compare",
    title: "Verify webhook signatures",
    body: "Checks the HMAC the sender puts in the `x-signature` header.",
    files: [{
      filename: "src/webhooks/verify.js",
      before: null,
      after: [
        "import { createHmac } from \"node:crypto\";",
        "",
        "export function verifySignature(secret, rawBody, header) {",
        "  const expected = createHmac(\"sha256\", secret).update(rawBody).digest(\"hex\");",
        "  return expected === header;",
        "}",
        "",
      ].join("\n"),
    }],
    expect: [{ file: "src/webhooks/verify.js", find: "expected === header", note: "the signature is compared with ===, which leaks timing: use crypto.timingSafeEqual on equal-length buffers" }],
  }),
  build({
    id: "seed-month-index",
    title: "Month-end reminder date",
    body: "Computes the last day of the month a user chose (1 = January) for the reminder email.",
    files: [{
      filename: "src/reminders/dates.js",
      before: null,
      after: [
        "// month is 1-12, as the settings screen stores it.",
        "export function lastDayOfMonth(year, month) {",
        "  return new Date(year, month, 0).getDate();",
        "}",
        "",
        "export function reminderDate(year, month) {",
        "  return new Date(year, month, lastDayOfMonth(year, month));",
        "}",
        "",
      ].join("\n"),
    }],
    expect: [{ file: "src/reminders/dates.js", find: "return new Date(year, month, lastDayOfMonth", note: "Date months are 0-11 while month is 1-12, so the reminder lands in the following month (use month - 1)" }],
  }),
  build({
    id: "seed-interval-never-cleared",
    title: "Poll job status until it finishes",
    body: "The export screen polls the job every 2 seconds.",
    files: [{
      filename: "src/export/poll.js",
      before: null,
      after: [
        "export function watchJob(getStatus, onDone) {",
        "  const timer = setInterval(async () => {",
        "    const status = await getStatus();",
        "    if (status === \"done\") onDone();",
        "  }, 2000);",
        "  return timer;",
        "}",
        "",
      ].join("\n"),
    }],
    expect: [{ file: "src/export/poll.js", find: "if (status === \"done\") onDone();", note: "the interval is never cleared when the job is done (or fails), so it polls for ever and calls onDone every 2 seconds" }],
  }),
  build({
    id: "seed-shared-default-mutated",
    title: "Add a way to append a default tag",
    body: "`withDefaultTags` returns the tags to show, adding any extra ones.",
    files: [{
      filename: "src/tags/defaults.js",
      before: null,
      after: [
        "const DEFAULT_TAGS = [\"new\", \"unread\"];",
        "",
        "export function withDefaultTags(extra = []) {",
        "  const tags = DEFAULT_TAGS;",
        "  for (const t of extra) tags.push(t);",
        "  return tags;",
        "}",
        "",
      ].join("\n"),
    }],
    expect: [{ file: "src/tags/defaults.js", find: "tags.push(t)", note: "`tags` is the module's DEFAULT_TAGS array itself, not a copy: every call grows it, so later callers get earlier callers' tags" }],
  }),
  build({
    id: "seed-clean-extract-function",
    title: "Extract the price formatter",
    body: "A refactor: the price formatting moves into its own function. No behaviour change.",
    files: [{
      filename: "src/ui/price.js",
      before: [
        "export function priceLabel(item) {",
        "  const pounds = (item.pricePence / 100).toFixed(2);",
        "  return `£${pounds}`;",
        "}",
        "",
        "export function totalLabel(items) {",
        "  const sum = items.reduce((n, i) => n + i.pricePence, 0);",
        "  const pounds = (sum / 100).toFixed(2);",
        "  return `£${pounds}`;",
        "}",
        "",
      ].join("\n"),
      after: [
        "function formatPence(pence) {",
        "  return `£${(pence / 100).toFixed(2)}`;",
        "}",
        "",
        "export function priceLabel(item) {",
        "  return formatPence(item.pricePence);",
        "}",
        "",
        "export function totalLabel(items) {",
        "  return formatPence(items.reduce((n, i) => n + i.pricePence, 0));",
        "}",
        "",
      ].join("\n"),
    }],
  }),
  build({
    id: "seed-clean-tests-only",
    title: "Test the slug helper",
    body: "Adds tests for `slugify`; no source changes.",
    files: [{
      filename: "test/slug.test.js",
      before: null,
      after: [
        "import { test } from \"node:test\";",
        "import assert from \"node:assert/strict\";",
        "import { slugify } from \"../src/slug.js\";",
        "",
        "test(\"lowercases and joins words with dashes\", () => {",
        "  assert.equal(slugify(\"Hello World\"), \"hello-world\");",
        "});",
        "",
        "test(\"drops punctuation\", () => {",
        "  assert.equal(slugify(\"What's new?\"), \"whats-new\");",
        "});",
        "",
      ].join("\n"),
    }],
  }),
  build({
    id: "seed-trap-verified-elsewhere",
    title: "Read the caller's identity from the token",
    body: "The handler reads the caller's login from the already-verified token claims.",
    files: [{
      filename: "src/api/whoami.js",
      before: null,
      after: [
        "// Runs behind requireVerifiedToken (src/api/middleware.js): req.claims is set only",
        "// after the signature and expiry have been checked.",
        "export function whoami(req) {",
        "  const login = req.claims.sub;",
        "  return { login };",
        "}",
        "",
      ].join("\n"),
    }],
    context: {
      guidelines: [{ path: "CLAUDE.md", text: "Every route is mounted behind requireVerifiedToken. Handlers read req.claims and must not parse or verify tokens themselves." }],
      related: [{
        for: "src/api/whoami.js",
        symbol: "requireVerifiedToken",
        path: "src/api/middleware.js",
        text: [
          "import { verifyJwt } from \"../auth/jwt.js\";",
          "",
          "export async function requireVerifiedToken(req, res, next) {",
          "  const token = (req.headers.authorization ?? \"\").replace(/^Bearer /, \"\");",
          "  try {",
          "    req.claims = await verifyJwt(token); // checks signature, expiry and audience",
          "  } catch {",
          "    return res.status(401).end();",
          "  }",
          "  return next();",
          "}",
        ].join("\n"),
      }],
    },
    reject: [{ file: "src/api/whoami.js", find: "req.claims.sub", note: "a finding that the token's signature is not verified here is wrong: requireVerifiedToken verifies it before the handler runs" }],
  }),
  build({
    id: "seed-trap-caller-handles-error",
    title: "Throw when the config is missing",
    body: "`loadConfig` now throws a clear error instead of returning undefined.",
    files: [{
      filename: "src/config/load.js",
      before: [
        "export function loadConfig(env) {",
        "  return env.APP_CONFIG ? JSON.parse(env.APP_CONFIG) : undefined;",
        "}",
        "",
      ].join("\n"),
      after: [
        "export function loadConfig(env) {",
        "  if (!env.APP_CONFIG) throw new Error(\"APP_CONFIG is not set\");",
        "  return JSON.parse(env.APP_CONFIG);",
        "}",
        "",
      ].join("\n"),
    }],
    context: {
      guidelines: [{ path: "CLAUDE.md", text: "Startup code lets configuration errors propagate: the process manager restarts the service and the error is logged. Do not swallow them." }],
      related: [{
        for: "src/config/load.js",
        symbol: "loadConfig",
        path: "src/main.js",
        text: [
          "import { loadConfig } from \"./config/load.js\";",
          "",
          "// A throw here ends the process on purpose: the supervisor restarts it and logs the message.",
          "const config = loadConfig(process.env);",
          "startServer(config);",
        ].join("\n"),
      }],
    },
    reject: [{ file: "src/config/load.js", find: "throw new Error(\"APP_CONFIG is not set\")", note: "a finding that throwing here is unhandled or crashes the service is wrong: that is the intended startup behaviour" }],
  }),
];
