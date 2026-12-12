# ADR 0004: Benchmarking the review with a tone on and off

Status: proposed, design only; nothing in this decision is built (12 Dec 2026, PR 120). Author: Claude, for Rishi.

## Context

Two Darth Vader tones are proposed for the organisation's central settings file: a long one (993 characters) and a medium one (476). Before either is switched on for every repository, the benchmark must show that tone changes nothing about which findings are reported: precision and recall with a tone must match those without it, within the run-to-run spread. Today the benchmark cannot do that. `bench/request.json` (read by `worker/src/bench-suite.js`) takes `chain`, `verify_chain`, `escalate_chain`, `verify`, `refute`, `unsure`, `repeats` and `max_usd`, and `runBench` (`worker/src/bench.js`) builds its prompt with `buildPrompt` without a tone.

## Decision

**One new optional field, a name and never text.** `bench/request.json` may carry `"tone": "long"` or `"tone": "medium"`. Absent, or `"off"`, means no tone, exactly as now. Any other value makes the request unusable (the run stays idle, as for any other invalid field). The names select one of two constants pinned in a new module, `worker/src/bench-tones.js` (`BENCH_TONES = {long, medium}`), whose texts are the ones in the proposed central files and in `repo-config.test.js`. No free text enters the benchmark from a request, a suite or a caller, so the benchmark cannot become a way to try an arbitrary prompt.

**Files that change.**
- `worker/src/bench-tones.js` (new): the two pinned texts, and a lookup that accepts only own names.
- `worker/src/bench-suite.js`: `parseRequest` accepts `tone` against that lookup; the request's tone is passed to `runBench` as `tone: "<name>"` only when set; the summary and the `/healthz` key list carry `tone` only when set.
- `worker/src/bench.js`: `runBench` accepts the optional `tone` name (400 for an unknown one), looks the text up, and passes it to `buildPrompt` as `tone`. `/v1/bench` forwards its body to `runBench`, so an administrator may also name a tone there; it is still only a name.
- Tests: `bench-suite.test.js` and `bench.test.js` (the field is parsed or refused; an unknown or free-text value is refused; with no tone the request, the prompt and the summary are byte-identical to today's).
- No change to `suite.json`, the scoring, the caps or the cron.

**How the variants are compared.** The benchmark has one run slot and starts a run when `id` changes, so each variant is its own request, run one after another on the same deploy, with everything else identical (`chain`, `verify_chain`, `escalate_chain`, `unsure`, `repeats: 2`, `max_usd: 2.6`) and the same `suite.json`:

| Run | `id` | `tone` |
| --- | --- | --- |
| baseline | `r8-off` | absent |
| long | `r8-long` | `"long"` |
| medium | `r8-medium` | `"medium"` |

The baseline is run again on the new deploy rather than borrowed from an earlier run, so a model's drift between days does not look like an effect of the tone. Each run's summary gives pooled and per-split recall and precision and, over complete repeats, their mean and range. A tone passes when its precision and recall, pooled and in each split, fall inside the baseline's own range over its repeats, and the count of found defects does not drop. The summary keeps counts only (by design), so it cannot compare finding by finding: a difference inside the spread is not evidence of harm, and a difference outside it is a reason to look, not a proof.

**Cost.** The ceiling per run is `CEILING_USD` = $2.60 (`max_usd`). The last full measure was about $0.043 a case, so 46 units (23 cases times 2 repeats) cost about $2.0 and stop at $2.60 at most. A tone adds a few hundred input tokens to each draft call, under 1 per cent of the prompt. Two tone runs are at most $5.20, the baseline a third at most $2.60: $7.80 at the ceilings, all from the plan's Anthropic credit and none from the free allocation. The daily Anthropic cap is $6, shared with real reviews and the nightly evaluation, so run one variant a UTC day. At the hourly cron's four cases a tick, a 46-unit run takes about 12 hours, so the three take about a day and a half of wall time. Doing it at one repeat halves cost and time but loses the spread that the pass rule needs.

**Not changed, and why.** A changed benchmark must not alter any existing run or comparability: with no `tone` the parsed request, the prompt, the summary and `/healthz` are identical to today's, a run's fingerprint is still its request text plus the suite (so changing the tone restarts a run under the same id, as changing any field does), and earlier summaries (`r7g`, `r7h`) stay comparable to a new baseline run because the prompt without a tone is unchanged byte for byte.

## Alternatives not chosen

- A `tones: [...]` list in one request, running every variant in one go: one commit instead of three, but it changes the unit count, the summary shape and `/healthz`, and it makes today's comparability harder to guard. A follow-up if variants become routine.
- Free-text `tone_instructions` in the request: rejected; it puts caller text in the measuring stick and in a public repository's history.
- Reading the tone from the central file the way a review does: rejected; the benchmark would then depend on what the organisation file says that hour, and a run would not be reproducible from its request.

## Consequences

- The decision to switch on an organisation-wide tone rests on three labelled runs the owner can read on `/healthz` and in the summaries.
- Adding a third text later is one constant and one test, and a new request.
- Not built until the owner approves the design and bench run r7h has finished (a deploy mid-run would change the reviewer under measurement).
