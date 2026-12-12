// The price table is an input to the spending limits, so it is pinned here: a
// price changes only with the page it came from, and a model the Worker can
// call is never costed at a guess.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ANTHROPIC_PRICES, PRICES_SOURCE } from "../src/anthropic-prices.js";
import { anthropicUsd, parseChain } from "../src/providers.js";

// wrangler.jsonc: JSON with comments (inside strings, // is text).
function jsonc(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i];
      else if (c === '"') inString = false;
    } else if (c === '"') { inString = true; out += c; }
    else if (c === "/" && text[i + 1] === "/") { while (i < text.length && text[i] !== "\n") i++; out += "\n"; }
    else if (c === "/" && text[i + 1] === "*") { i += 2; while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++; i++; }
    else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}
const vars = jsonc(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8")).vars;

test("the prices are the ones on the pricing page checked on the date recorded", () => {
  assert.equal(PRICES_SOURCE.url, "https://platform.claude.com/docs/en/about-claude/pricing");
  assert.match(PRICES_SOURCE.checked, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(ANTHROPIC_PRICES, {
    "claude-haiku-5-5": { in: 0.10, out: 0.50, cacheRead: 0.01, cacheWrite: 0.125 },
    "claude-sonnet-5-5": { in: 2.0, out: 10.0, cacheRead: 0.10, cacheWrite: 2.5 },
    "claude-opus-5-5": { in: 4.0, out: 20.0, cacheRead: 0.20, cacheWrite: 5.0 },
    "claude-fable-5-2": { in: 8.0, out: 40.0, cacheRead: 0.20, cacheWrite: 10.0 },
  });
});

test("every Anthropic model the Worker can call has a listed price", () => {
  const named = ["DRAFT_CHAIN", "VERIFY_CHAIN", "VERIFY_FALLBACK", "ESCALATE_CHAIN", "EVAL_CANDIDATES", "EVAL_CANDIDATE_DRAFTER"]
    .flatMap((k) => parseChain(vars[k]))
    .filter((x) => x.kind === "anthropic");
  assert.ok(named.length > 0, "the configuration names no Anthropic model: this test would pass on nothing");
  for (const { model } of named) assert.ok(Object.hasOwn(ANTHROPIC_PRICES, model), `${model} is in the configuration but has no price in anthropic-prices.js`);
});

test("cost adds input, output, cache reads and cache writes at their own rates", () => {
  const usage = { input_tokens: 10_000, output_tokens: 2_000, cache_read_input_tokens: 5_000, cache_creation_input_tokens: 1_000 };
  const want = (10_000 * 8 + 2_000 * 40 + 5_000 * 0.20 + 1_000 * 10) / 1e6;
  assert.ok(Math.abs(anthropicUsd("claude-fable-5-2", usage) - want) < 1e-12);
});

test("a model with no price is costed at the dearest listed rate, never below it", () => {
  const dearest = Math.max(...Object.values(ANTHROPIC_PRICES).map((p) => p.in));
  assert.equal(anthropicUsd("claude-not-listed", { input_tokens: 1e6 }), dearest);
  assert.equal(anthropicUsd("claude-not-listed", { output_tokens: 1e6 }), Math.max(...Object.values(ANTHROPIC_PRICES).map((p) => p.out)));
});
