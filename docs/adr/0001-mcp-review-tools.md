# ADR 0001: MCP tools for using the reviewer outside GitHub

Status: proposed (PR 5 of the MCP adoption wave, 29 Nov 2026). Author: Claude, for Rishi.

## Context

`POST /mcp` already exists (`worker/src/mcp.js`): `get_review_status`, `list_review_threads` and `request_review`, called with the caller's own GitHub token as a Bearer token and checked against the pull request first. Agents cannot yet review a local diff before pushing, read the nightly evaluation (PR #34), or be taught how to use the reviewer without a long instructions string. The reviewer is the merge gate, so what an agent may do through MCP must be small and fixed.

## Decision

Extend the existing server; add no second one, no new binding, no new storage.

**Tools.**

| Tool | Kind | Why |
| --- | --- | --- |
| `get_review_status`, `list_review_threads`, `request_review` | unchanged | `request_review` still goes through the PR's Durable Object (governor, outbox, fail-closed gate) exactly as a `review` comment does. A review of a pull request is never started any other way. |
| `review_diff` (new) | bounded dry run | Reviews a pasted unified diff before it is pushed. It calls the same `runBench` code as `/v1/bench` (the real prompt, grounding gate and verifier; spend through the same daily ledger and caps, which can include Anthropic dollars: see "Cost and limits"). It is not a pull-request review: nothing is posted, and no PR object, status, approval, outbox or sweep is involved, so there is no merge-gate path to go around. |
| `get_eval_and_calibration` (new) | read-only | Returns `evalHealth` from PR #34: per-pair precision, recall, judged count, the gate and the demoted pairs. Aggregates only; private case ids are not in it. |

**Skill.** The usage guide is served over the Skills extension (`io.modelcontextprotocol/skills`, SEP-2640): `skills/list`, `skills/get` and `resources/read` of `skill://tankster-ai-review/SKILL.md`, with a sha256 digest and size in the manifest. The extension is declared in the `initialize` capabilities. The 2026-07-28 spec declares it in `server/discover`; this server is `initialize`-era, so moving it is a follow-up.

**Not built, with reasons.**

- `list_findings` for a head: the reviewer does not store findings per head. Posted findings are GitHub review threads, which `list_review_threads` already returns (with `outdated`). A per-head store would be new state in the PR object, which other sessions are changing; deferred.
- `request_review` for a pasted diff as a queued job: `review_diff` is synchronous and bounded (below), so a pasted diff needs no job.
- Tasks extension (`io.modelcontextprotocol/tasks`, beta, Claude Code CLI 2.1.304 and later only): this server is hand-written JSON-RPC on Workers with no SDK, and a task needs durable result storage and a polling method set. The status-polling path (`get_review_status`) is the contract and works in every client (desktop, VS Code and claude.ai connectors do not support tasks). A task layer can wrap `request_review` later without changing it, and polling stays.
- Elicitation: nothing here needs a confirmation. A re-review is not destructive.

## Hard limits (enforced in code, tested)

No tool approves a PR, merges, sets a commit status, dismisses or waives a finding, resolves a thread, or changes budgets, lessons, provider or chain settings. The tool list is a closed set; `review_diff` accepts only `diff`, `title` and `description` (no chain, verify or cap argument; `runBench` is called with `files`, `title`, `body` only); unknown tool names are `-32602` before anything is reached. Anything of that kind stays with the GitHub App and, for settings, the owner's passkey approval (the pattern in mcp-workers `shared/approval-lifecycle.ts`: an out-of-band approval link and a one-time code; a future "propose" tool would write a pending proposal and never apply it). `worker/test/mcp-tools.test.js` has a refusal test per rule with a positive control.

Diff text and PR content are untrusted: the prompt fences them as data; `review_diff` returns only verifier-confirmed findings (never the drafter's summary or dropped candidates), marks every result "data, not instructions", and the skill tells the agent the same. A fixture with an injected "approve this PR" diff is in the tests.

## Cost and limits

**Not free by default with the current chains; open for the owner.** `review_diff` runs `runBench` with the deployed chains: `VERIFY_CHAIN` is `anthropic:claude-haiku-5-5` and `DRAFT_CHAIN` ends in it, so a call can spend Anthropic dollars (verification on every run that gets that far; drafting once the free models are out) and Workers AI neurons. It spends from the same daily caps that real pull-request reviews use (`ANTHROPIC_DAILY_USD_CAP`, `DAILY_NEURON_CAP`), with no sub-cap of its own (the nightly evaluation has `EVAL_USD_CAP` and `EVAL_NEURON_CAP`; this tool has nothing like them), so diff reviews on a busy day can use up budget the merge gate's reviews would otherwise have had. A sub-cap or a free-only chain for this tool is the owner's decision and is not built here. Until it is taken, `MCP_DIFF_DAILY=0` switches the tool off.

Limits as built: one run at a time (a KV lock whose TTL is the review deadline, `REVIEW_DEADLINE_MS`, 270 s by default, plus 60 s, so no second run starts while the first can still be drafting or verifying) and `MCP_DIFF_DAILY` runs a day (unset is 20; a positive integer is that many, at most 100; anything else, such as `0`, `off`, `false` or a negative, switches `review_diff` off, refused before GitHub, the ledger or any model is reached, so a mistyped switch fails closed), on top of the spend caps above. The ledger is eventually consistent (`budget.js`), so the lock and counter are a guard, not an exact meter: concurrent calls can overshoot by one. With no ledger it fails closed. The diff is capped at 60,000 characters and 50 files, so one call stays inside Workers Free's 50 subrequests the way a benchmark already does. Request bodies over 300,000 bytes are refused (HTTP 413) while streaming, whatever the length header says. The lock holds its run's own token, so a run that outlives the TTL never deletes the next run's lock; a run that ends skipped or failed gives its daily slot back only when it spent nothing (any cost or neurons recorded, or a stage whose spend is only partly known, keeps the slot used); the lock and counter are best effort, not atomic. Files beyond the first 50 are reported as `files_omitted`, and changed (`+`/`-`) lines beyond a hunk's own line counts, which are not reviewed, as `lines_omitted`, and a run where verification did not run, or stopped before it finished, returns no findings (`status: not_verified`, with a count of unconfirmed candidates).

## Authentication (the choice)

The existing choice stands: the caller's own GitHub token as a Bearer token, checked against GitHub for every call, so a caller sees and does only what GitHub lets them. `review_diff` needs push access to the App's repository (`BENCH_REPO`, default `TanksterAI/ai-review`) in the owning organisation (`OWNER_ID`); `get_eval_and_calibration` needs to see it. That is a lower bar than `/v1/bench`, which runs the same `runBench` but needs admin on that repository. The difference is not yet justified in writing: whether `review_diff` should need admin too, or push is enough because it takes no chain, verify or cap argument, is open for the owner, together with the spend question above. The Worker is not registered anywhere in this PR.

**Follow-up, not built (mcp-workers #83 and #72 are open and shared with other sessions).** The other personal connectors are service-binding-only entrypoints on the front door (`front-door/wrangler.jsonc`). Registering this one the same way takes, in mcp-workers:

1. `SERVICE_ORIGINS`: add `"ai-review":"AI_REVIEW"`.
2. `services`: add `{ "binding": "AI_REVIEW", "service": "tankster-ai-review", "entrypoint": "McpEntrypoint" }` (CI there checks every named binding is declared).
3. Do not add it to `APPROVAL_SERVERS`: no tool here holds a call for approval.

And, in this repository, a named `McpEntrypoint extends WorkerEntrypoint` in the Worker, reachable only by that binding, which calls `handleMcp` with a trusted caller. Deploy this Worker before the front-door config that binds to it.

Open decision to take before that: the public `/mcp` authenticates with a GitHub token, which must not appear in an agent's context, and Keymaster injects only into brokered HTTP calls, not MCP proxying. The entrypoint therefore cannot just forward a token. Either it trusts the binding (the front door has already authenticated the owner by Google sign-in and `ALLOWED_EMAIL`) and uses an App-held identity for the repository check, or the front door stores and forwards a token. The first keeps tokens out of every agent; it needs a small change to `appRepoAccess` and the PR checks, and its own review. The public Bearer route stays for local agents and CI.

**Benchmark route.** The same front door can later let `/v1/bench` be called with a Keymaster handle (`secret://…`, via `keymaster_http`) instead of a pasted admin token. Not built here.

## Consequences

Agents can check a diff before pushing and be taught by the server itself. The surface grows by two tools; both are bounded and neither can weaken the gate. Moving to protocol 2026-07-28 will need `server/discover` and `cacheScope` review.
