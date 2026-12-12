# ADR 0003: Per-repository settings (`.ai-review.yml`) and a central file

Status: proposed (12 Dec 2026, PR 120). Author: Claude, for Rishi.

## Context

Everything the reviewer can be told was a Worker variable, so one reviewer had one voice and one profile for every repository. CodeRabbit has a repository file and a central file in an organisation's `.github` repository. The reviewer is the merge gate and reads other people's pull requests, so a settings file must not become a way for a pull request, or a stray line in a repository, to change what the gate decides.

## Decision

**Keys.** `tone_instructions` (free text), `reviews.profile` (`chill`, `assertive`, `quiet`), `inheritance` (boolean), and `language` (accepted for CodeRabbit's file shape, not applied). Nothing else is read. There is no key for a gate, an approval, a budget, a verifier or a chain, and an unknown key is a warning.

**Layers, nearest first.**

1. The repository's `.ai-review.yml`, read from the pull request's **base** commit. Never the head: a pull request cannot configure its own review.
2. The central `ai-review.yml` in `TanksterAI/.github`, read from that repository's **default branch**, applied only to a repository with no file of its own.
3. The Worker's variables (`REVIEW_PROFILE`), which are today's behaviour.

A repository file replaces the central file, unless it sets `inheritance: true`: then the two merge key by key and the repository wins. An invalid value is dropped as if the key were missing from that layer, with a warning. A central file is not read at all for a repository that has its own file without `inheritance`.

**Tone.** At most 1,000 characters (CodeRabbit allows 250; this organisation's voice needs detail). Longer is refused whole, never cut. Control and invisible characters are removed, the text becomes one line, and secret-shaped text is blanked by the same redaction every repository text gets. It reaches only the drafting prompt, in a fenced section whose preamble says it changes the wording of each finding's `body` and nothing else. It is never sent to a verifier or to anything that decides a status, approval, budget or resolution, and a request inside it to approve or to ignore findings is told not to apply. The title is never styled, because a finding's id is made from its path, category and title. A tone should keep the defect statement plain and easy to find, and any decorative sound should be optional and at the end of a comment, because screen readers read it aloud.

**Parsing.** The `yaml` package, version 2.9.1 pinned exactly, with the YAML 1.2 core schema, no custom tags, no merge keys, and no aliases at all (`maxAliasCount: 0`, so no expansion). One document, 32,768 bytes at most before parsing, six levels of nesting at most, duplicate keys refused. Hand-rolling a YAML subset was rejected: a parser that is almost YAML is the more dangerous one, and CodeRabbit's files are real YAML.

**Dependency check (done before adding it).** No install scripts (its `prepublishOnly` and build scripts do not run on install), no dependencies of its own, no native code, ISC licence, one maintainer, on npm since 2011, `npm audit` reports 0 vulnerabilities, no `eval` or `new Function` in the bundle. About 104 KB more minified (33 KB gzipped) in the Worker. This repository had no dependencies before, so CI now runs `npm ci --ignore-scripts`, and Workers Builds installs from `package-lock.json` (Cloudflare's documentation says the lockfile decides the installer; `packageManager` in `package.json` pins the npm version). Not verified against the account's own build settings.

**Reading and caching.** Two read-only GitHub calls with the permission the App already holds (`contents:read`). The central file's text is kept for 10 minutes in the ledger KV (no new binding), under a key naming the repository and path, and the entry is checked for exactly that repository and path, a past time and a sensible size before it is used. A copy up to one hour old stands in when GitHub cannot be asked. Asking GitHub for the default branch's head to key the copy would cost a call as large as reading the file, so a time limit is used instead: a change to the central file reaches reviews within ten minutes.

**Observability.** The review's About block has a `- Configuration:` line (where the profile and the tone came from, and any warnings), and nothing when no file exists and nothing is wrong. `/healthz` has a `settings` object of today's counts from a fixed list of names (layers, files read, the central file's outcome, fallbacks, warning kinds), never any text from a file.

**Capability.** No row joins a list of gated capabilities: the reader adds no write, no outside call and no permission, and changes no gate, budget or approval. The only thing a repository can influence is the wording of the body of findings the Worker was already going to post.

## Consequences

- A repository without a file, and no central file, is reviewed exactly as before (tested byte for byte).
- The tone is untrusted input to a model; the structural defences are that it only shapes prose, is fenced, is never seen by the verifiers, and cannot reach a gate. A model could still ignore the preamble and style a title. A benchmark with tone on and off must show no change in precision before an organisation-wide tone is enabled.
- The step costs at most nine subrequests in a step of its own (limit 45), five with a fresh copy of the central file.
- The App must be installed on `TanksterAI/.github` to read the central file; otherwise the review warns and the next layer applies.

## Rollback

- Per repository: delete `.ai-review.yml` (the next review uses the central file, then the Worker's variables).
- Organisation-wide: delete or empty `ai-review.yml` in `TanksterAI/.github`; the copy expires within ten minutes (an hour as a stale stand-in only when GitHub is unreachable).
- The feature: revert the pull request. A review in flight at the old stage `plan` is unaffected, and the counters and copies in the ledger expire by themselves (eight days and one hour). Nothing else stores anything.
