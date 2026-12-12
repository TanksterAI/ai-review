// What the Anthropic API charges, in dollars per million tokens, for prompts up
// to 100,000 tokens. Haiku is priced higher above that size, but the Worker
// never sends such a prompt (it refuses anything over ANTHROPIC_MAX_PROMPT_TOKENS
// in providers.js), so only the lower rates apply. No Anthropic API returns a price (the Models API lists capabilities
// and token limits only), so this table is typed from the pricing page and
// carries where it came from and when it was last checked against it.
//
// A price is a spending limit's input, so it is fixed data that a test pins,
// never fetched while a review runs. A model that is not listed here is
// estimated at the dearest listed rate, and the benchmark refuses to run it.
//
// cacheWrite is the five-minute rate, the one the Worker's requests use.
export const PRICES_SOURCE = {
  url: "https://platform.claude.com/docs/en/about-claude/pricing",
  checked: "2026-12-12",
};

export const ANTHROPIC_PRICES = {
  "claude-haiku-5-5": { in: 0.10, out: 0.50, cacheRead: 0.01, cacheWrite: 0.125 },
  "claude-sonnet-5-5": { in: 2.0, out: 10.0, cacheRead: 0.10, cacheWrite: 2.5 },
  "claude-opus-5-5": { in: 4.0, out: 20.0, cacheRead: 0.20, cacheWrite: 5.0 },
  "claude-fable-5-2": { in: 8.0, out: 40.0, cacheRead: 0.20, cacheWrite: 10.0 },
};
