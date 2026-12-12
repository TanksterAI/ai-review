import { test } from "node:test";
import assert from "node:assert/strict";
import { ProviderError, anthropicUsd, createProviders, worstCaseUsd } from "../src/providers.js";
import { config } from "../src/config.js";
import { memoryKv } from "./helpers.js";

const NOW = Date.UTC(2026, 10, 14, 2, 30);
const cfg = config({});

function fakeFetch(steps) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const s = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (s instanceof Error) throw s;
    return {
      ok: s.status >= 200 && s.status < 300,
      status: s.status,
      headers: { get: (h) => (s.headers ?? {})[h.toLowerCase()] ?? null },
      async json() { return s.body; },
    };
  };
  f.calls = calls;
  return f;
}
const deps = (fetch, logs = []) => ({ now: () => NOW, sleep: async () => {}, fetch, log: (e) => logs.push(e) });
const one = (env, kind, model, fetch) => createProviders(env, cfg, [{ kind, model }], deps(fetch))[0];
const req = { system: "sys", user: "diff", maxOutput: 1000 };
const reject = async (p, kind) => {
  try { await p; } catch (e) { assert.ok(e instanceof ProviderError, String(e)); assert.equal(e.kind, kind, e.reason); return e; }
  assert.fail("expected a ProviderError");
};

test("Anthropic: a run's hard dollar limit refuses a call whose worst case does not fit, holds it while it flies, and settles at the real cost", async () => {
  const env = { ANTHROPIC_API_KEY: "sk", LEDGER: memoryKv(), ANTHROPIC_DAILY_USD_CAP: "50" };
  const body = { content: [{ type: "text", text: "{}" }], stop_reason: "end_turn", usage: { input_tokens: 1000, output_tokens: 100 } };
  const real = anthropicUsd("claude-opus-5-5", body.usage); // 0.006
  const worst = worstCaseUsd("claude-opus-5-5", 7, 1000); // "sys" + "diff", the whole output allowance
  assert.ok(worst > 0.02 && worst < 0.0201, String(worst));
  assert.ok(worst > real);
  const mk = (left, steps) => {
    const f = fakeFetch(steps);
    const runUsd = { left, used: 0 };
    return { f, runUsd, p: createProviders(env, cfg, [{ kind: "anthropic", model: "claude-opus-5-5" }], { ...deps(f), runUsd })[0] };
  };
  // Too little left: refused before a request exists, and nothing is held.
  const small = mk(0.01, [{ status: 200, body }]);
  assert.equal((await small.p.affordable(7, 1000)).ok, false);
  await reject(small.p.complete(req), "deferred");
  assert.equal(small.f.calls.length, 0);
  assert.deepEqual(small.runUsd, { left: 0.01, used: 0 });
  // Enough: sent, and settled at what it cost, not at the worst case.
  const fits = mk(0.03, [{ status: 200, body }]);
  assert.equal((await fits.p.affordable(7, 1000)).ok, true);
  const r = await fits.p.complete(req);
  assert.ok(Math.abs(r.usd - real) < 1e-12);
  assert.ok(Math.abs(fits.runUsd.used - real) < 1e-12 && Math.abs(fits.runUsd.left - (0.03 - real)) < 1e-12, JSON.stringify(fits.runUsd));
  // Two calls at once with room for one: the second never sends, and the first still settles.
  const two = mk(0.03, [{ status: 200, body }]);
  const [a, b] = await Promise.allSettled([two.p.complete(req), two.p.complete(req)]);
  assert.equal(a.status, "fulfilled");
  assert.equal(b.status, "rejected");
  assert.equal(b.reason.kind, "deferred");
  assert.equal(two.f.calls.length, 1);
  assert.ok(Math.abs(two.runUsd.used - real) < 1e-12);
  // A refusal from the API was not billed: the hold is given back. A request whose answer was lost may have been: it stays held.
  const busy = mk(0.03, [{ status: 529, body: { error: { type: "overloaded_error" } } }]);
  await reject(busy.p.complete(req), "unavailable");
  assert.deepEqual(busy.runUsd, { left: 0.03, used: 0 });
  const lost = mk(0.03, [new Error("socket closed")]);
  await reject(lost.p.complete(req), "unavailable");
  assert.ok(Math.abs(lost.runUsd.used - worst) < 1e-12 && Math.abs(lost.runUsd.left - (0.03 - worst)) < 1e-12, JSON.stringify(lost.runUsd));
  // Without a run limit nothing changes: reviews pass none.
  const free = one(env, "anthropic", "claude-opus-5-5", fakeFetch([{ status: 200, body }]));
  assert.equal((await free.affordable(7, 1000)).ok, true);
  assert.ok((await free.complete(req)).usd > 0);
  // The worst case is never below the real cost of a cache write (dearer than plain input), nor of a prompt at 2 characters a token.
  assert.ok(worstCaseUsd("claude-sonnet-5-5", 2000, 0) >= anthropicUsd("claude-sonnet-5-5", { cache_creation_input_tokens: 1000 }));
});

