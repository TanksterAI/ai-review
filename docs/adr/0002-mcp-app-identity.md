# ADR 0002: the MCP server on the front door acts as the GitHub App, not as a forwarded token

Status: accepted by Rishi on 10 Dec 2026; implemented in the PR that adds this file. Author: Claude, for Rishi.

## Context

[ADR 0001](0001-mcp-review-tools.md) left one decision open: how the reviewer's MCP server is reached through the mcp-workers front door. The public `POST /mcp` authenticates with the caller's own GitHub token (a Bearer token) and asks GitHub, with that token, whether the caller can see the pull request, push to the repository, or see the reviewer's own repository. That suits a local agent or CI. It does not suit the front door: a token must not appear in an agent's context, and Keymaster injects credentials only into brokered HTTP calls, not into MCP proxying.

## Decision

**What was chosen.** An App-held identity. The Worker exports `McpEntrypoint extends WorkerEntrypoint`. It is reached only through a Cloudflare service binding (`{ "binding": "AI_REVIEW", "service": "tankster-ai-review", "entrypoint": "McpEntrypoint" }` in the front door's `wrangler.jsonc`), never by a URL. Its `fetch` serves `POST /mcp` and nothing else (404 otherwise) and calls `handleMcpTrusted` in `worker/src/mcp.js`.

In that mode no Bearer token is read, and every GitHub check that the public route makes with the caller's token is made with an installation token minted by the GitHub App already in `github-app.js`:

| Check | Public route (unchanged) | Entrypoint |
| --- | --- | --- |
| The pull request is visible | the caller's token | the App's installation token, for that one repository, `pull_requests: read` |
| Write access for `request_review` | the repository's `permissions.push` for the caller | the owner's role on the repository (`collaborators/{login}/permission`, write, maintain or admin), as `canWrite` already checks for slash commands |
| Write access for `review_diff` | push to `BENCH_REPO` | the owner's role on `BENCH_REPO`, the same check |
| Who `request_review` is by | `/user` of the caller's token | `MCP_OWNER_LOGIN` |
| The reviewer's own repository is visible and ours | the caller's token and `OWNER_ID` | the App's token and `OWNER_ID` |

The same code runs in both modes: `run`, `reviewDiff` and `evalTool` take an identity with `pull`, `appRepo` and `requester`, built by `bearerIdentity` or `trustedIdentity`. The public route's GitHub requests, order and messages are as they were (the existing tests pass unchanged).

**`MCP_OWNER_LOGIN`.** A plain var: the owner's GitHub login, the person a review requested through the front door is requested by. It is read from the Worker's own config, never from a request. It is set to `rishitank` (GitHub user id 3771081, the account that owns and authors this organisation's pull requests, confirmed by Rishi's own profile) in a follow-up commit of this PR; the first draft left it unset because the session that wrote it could not read the organisation's owners and did not guess. While it is unset or not a valid GitHub login, `request_review` and `review_diff` through the entrypoint are refused with a message that names the var, and nothing runs; the read-only tools (`get_review_status`, `list_review_threads`, `get_eval_and_calibration`) still answer, because they do not act as a person. To change it, edit `vars` in `worker/wrangler.jsonc` (a dashboard-only value is overwritten by the next deploy).

**Why a forwarded token was rejected.** The front door would have to store a GitHub token and send it with every call, and the token would live in the front door's configuration, in a second place beside GitHub, with the reach of a person (everything that person can do on GitHub, not only what the reviewer needs). It would also be a long-lived credential in a path that agents' tool calls travel. The App's installation tokens are minted on demand, last an hour, are scoped to one repository and to `pull_requests: read`, and never leave the Worker. The App identity needs no new secret.

**The trust boundary.** The front door has already authenticated the owner: Google sign-in and `ALLOWED_EMAIL`. A service binding is not reachable from the internet, so a request that arrives at `McpEntrypoint.fetch` came from a Worker in the same account that was configured to bind to it. This Worker does not re-authenticate it, and trusts nothing in the request for identity: not a header, a query string or a path. The public `fetch` handler never calls `handleMcpTrusted` (a test proves that a public request without a Bearer token is a 401 whatever else it carries). What the binding grants is bounded in code, not by trust alone: the closed set of five tools, `TanksterAI` repositories only (the same `ORG` check, and `BENCH_REPO` outside the organisation is refused in this mode), and writes only as the owner's own login, which must itself hold write access to the repository.

## Hard limits (unchanged from ADR 0001)

The tool list stays closed (the same five tools, no new ones). No tool approves, merges, sets a status, dismisses or waives a finding, resolves a thread, or changes budgets, lessons or providers. `review_diff` keeps its daily cap (`MCP_DIFF_DAILY`), its one-at-a-time lock, the size limits and the spend caps, and its off switch. `request_review` still goes through the pull request's Durable Object (governor, outbox, fail-closed gate) with the same message as a `review` comment. No Worker, KV namespace, Durable Object, D1 database or paid resource is added; the Worker's bindings are as they were.

## What the App's token can and cannot do here

`trustedGithub` (`worker/src/mcp-entrypoint.js`) answers only a `GET` of `/repos/TanksterAI/<name>` or `/repos/TanksterAI/<name>/pulls/<n>`, with a token for that one repository and `pull_requests: read`; any other path throws before a token is minted. The owner's role check is the existing `canWrite`. Everything the entrypoint can write goes through the pull request's Durable Object, which holds its own gates.

## Consequences

- The front door can register the connector with no stored credential. In mcp-workers: `SERVICE_ORIGINS` gains `"ai-review":"AI_REVIEW"`, `services` gains the binding above, and it is not added to `APPROVAL_SERVERS`. **Deploy this Worker (merge this change) before the front-door change**, or the front door's deploy fails or breaks on a missing entrypoint.
- A trusted call spends from the same daily caps as the public one (ADR 0001, "Cost and limits"); the open question of a sub-cap or a free-only chain for `review_diff` is unchanged, and `MCP_DIFF_DAILY=0` still switches it off.
- Reads of a private repository's pull request depend on the App being installed on it; a repository the App cannot see is refused as "not found", the same message as for a token that cannot see it.
- The owner's role check for `review_diff` and `request_review` uses `GET /repos/{repo}/collaborators/{login}/permission` with a `pull_requests: read` token. That endpoint needs the Metadata permission, which every installation token has; this has been tested against a fake GitHub, not live. If it answers 403 live, the call is refused with the generic error and nothing runs.
- Not built: moving `MCP_OWNER_LOGIN` from a var to something the front door sends. The owner's identity then would come from a request; it stays in this Worker's config on purpose.
