# ai-review

Line-by-line AI review on every TanksterAI pull request: £0, and no secrets anywhere.

It gives each pull request what CodeRabbit's Free plan does not: inline comments on real defects. CodeRabbit still posts its summary, and the Claude review in the merge gate is unchanged. This is a second, independent opinion from a different model. Its decision follows its findings, as CodeRabbit's Automatic Approvals do: it requests changes while it has findings, resolves its threads once later commits address them, and approves once none is open and the latest commit is reviewed in full (see "Posting, threads and approval"). With 0 required approvals neither decision blocks a merge. Its commit status, **Tankster AI Review**, reports whether every reviewable file was covered, and the merge gate requires that to pass (see "Full coverage").

## How it works

```
pull request opened ─▶ caller workflow (each repo)
                        └─▶ review.yml (this repo, reusable, light lane)
                              1. reads the PR and its changed files with the job's own GITHUB_TOKEN
                              2. asks GitHub for an OIDC token (audience tankster-ai-review)
                              3. POSTs the files to the Worker ──────────────┐
                              5. posts one COMMENT review with inline comments ◀┘
                                                                              │
                        tankster-ai-review Worker (Cloudflare) ◀───────────────┘
                              - verifies the OIDC token: GitHub's signature, our organisation
                                (numeric id 259206056), job_workflow_ref = this repo's review.yml at
                                v1 or main, and a token id never seen before
                              - checks the budget, then drafts with the first provider in DRAFT_CHAIN
                                that can take the review
                              - checks every finding against the code, then has an independent model
                                try to refute it (see "Verified findings")
                              4. returns the review: only confirmed findings are shown, inline or in
                                 the review body
```

- **Free.** Workers AI gives the Cloudflare account 10,000 neurons a day at no charge. On the Workers Free plan it refuses work past that and never bills. Reviews take at most `DAILY_NEURON_CAP` (8,000) of it, so other Workers that use Workers AI keep room. A typical review costs 300-1,200 neurons, so expect roughly 5-15 reviews a day. Past the cap, or when the account's whole allocation is used, a review is deferred to the next UTC day: the job warns and stays green. If Workers AI is out of capacity the Worker tries once more after 3 seconds, then the job warns. With a Gemini or Anthropic key set, reviews also use those providers (see "Model providers" below), so one provider's quota no longer stops reviews.
- **Secretless.** The Worker holds no GitHub credential and the workflow holds no Cloudflare one. GitHub's per-job OIDC token is the only authentication, so there is nothing to create, store, rotate or leak. The Worker's address is fixed in `review.yml`, so the token goes nowhere else. Each token is good for one review, and only `review.yml` at the `v1` tag or `main` is trusted: a branch or an arbitrary commit of it is refused. The trust boundary is therefore write access to this repository: GitHub Free cannot enforce rulesets on a private repository, so anyone who can move `v1` or push to `main` decides what the Worker trusts. Keep that list to the owner and his agents.
- **What the models never see.** The pull request's own diff goes to the model providers, so it is shielded like the context beside it (`shieldFile` and `shieldPatch` in `worker/src/context.js`). A file named like a secrets file (`.env*`, `.npmrc`, keys, certificates, Terraform state, `secrets/` and the like) is withheld from every model before anything is stored: its patch is dropped, its text is never fetched, it does not count against the limit, and it is listed as not reviewable. Anything elsewhere that looks like a credential is blanked to `[redacted]` one line at a time, keeping each line's diff prefix, so line numbers and comments do not move; a private key is blanked from its BEGIN line to its END line, and a lone BEGIN header blanks only its own line. The diff hunks shown to the model that checks whether earlier findings were addressed get the same shield, and a thread on a secrets file is left to a person. A suggestion over a blanked line, or one that would write `[redacted]`, is not offered to commit. Blanking is a safety net, not a scanner: committed secrets are caught by the secret scan in CI (gitleaks in the shared security workflow).
- **Lean on CI.** The job runs on the light lane (Cloud Run, no Docker) and makes a few HTTPS calls. It uses no Actions minutes from the hosted pool and no Cloud Build minutes.
- **What a finding looks like** (CodeRabbit's format):
  - **Labels.** A severity (critical, major, minor, trivial or info), a type (potential issue, nitpick or refactor suggestion) and a category.
  - **A stable id.** Built from the file, the category and the title, so it stays the same when the code moves, as long as the title doesn't change. Ids are unique within a review, with a suffix such as `-2` for a repeat.
  - **One-click fix.** When the fix is local and certain, a committable `suggestion` block. It is kept only if all of these hold:
    - every line it replaces is on the new side of the diff the model was shown, so GitHub can commit it;
    - it spans at most 40 lines and 3,000 characters;
    - it changes something, and isn't empty (an empty suggestion would delete the lines);
    - the file doesn't use CRLF line endings.

    In an incremental review whose range has partly left the PR's diff, the comment stays on its line without the suggestion. A suggestion over several lines is a multi-line comment on that range.
  - **A "Prompt for AI agents" block.** It tells a coding agent exactly what to change and where.
  - **A machine-readable copy.** The review body's second line is an HTML comment, `<!-- tankster-ai-review:findings {...} -->`, holding every finding as JSON: id, place, labels, prompt, each suggestion with the original lines it replaces, and its verification (`status`, `verified_by`, and a `reason` the Worker writes). Findings that were not shown are there too, with their labels, status and reason only, and their path only when it names a file in the change. Agents and later commands (apply, resolve, track) read it from there, and the original lines let an apply refuse code that has moved on. The JSON escapes `<` and `>`, so nothing in it can close the comment.

  Check a suggestion before committing it, as with any change. The next review covers whatever it changed.
- **Safe with untrusted input.** The diff, title, description and the names of skipped files are fenced as data in the prompt. Model output is sanitised and can only become comments on this pull request. Its text has no @mentions, no issue references, no HTML tags or comments, no images, no links (inline, reference definitions in any container, or bare URLs) and no `suggestion` fences of its own, and its length is bounded.
  - **Code too.** This holds inside code spans and fences as well. Whether GitHub treats a backtick run as code depends on CommonMark's container blocks: a blockquote or list item ends a fence early, and a table splits a code span at `|`. Text taken for code could therefore render as prose.
  - **What that costs.** Inside real code the zero-width space added is invisible, but it is copied with the code.
  - **Where exact code goes.** Code meant to be copied goes in a suggestion block. The Worker writes that fence itself, longer than any run of backticks in the code, so it cannot be closed early. Agent prompts are fenced the same way.
  - **Comment layout.** An inline comment shows the one-line title and the finding id first, then the suggestion and the agent prompt, and the model's explanation last. A fence the explanation leaves open can therefore never take in the Worker's verbatim blocks. Character references (`&#...;`, `&name;`) are defused too, so none can spell a `suggestion` info string.
  - **Nothing can forge the findings.** The findings JSON sits on the line straight after the marker, before any model text, and only that line is read back.
  - **No tools, no content in logs.** The model has no tools. The Worker logs ids, counts and timings only, never code or model output.

## Using it in a repository

Copy [`examples/ai-review.yml`](examples/ai-review.yml) to `.github/workflows/ai-review.yml`. It calls `review.yml` at `@main` until a `v1` tag is cut (the Worker trusts both; see [Releasing v1](#releasing-v1)), and reviews a pull request when it is opened, reopened or marked ready for review. To review it again after new pushes:

- add the `ai-review` label (remove it first if it is already there), or
- run the workflow by hand: Actions → ai-review → Run workflow, with the PR number. A Claude session can do the same through the GitHub connector's workflow dispatch.

Each head commit is reviewed once. A repeat request for the same commit is skipped, unless the manual run's `force` option is set or the job is a re-run (which covers a review that failed to post). These are not reviewed:

- drafts;
- pull requests from forks, which get no OIDC token;
- pull requests opened by the logins in `skip-authors` (Renovate and Dependabot by default), to save budget for human and agent work.

This repository's own pull requests are reviewed by hand. Its `ai-review.yml` runs only from Actions → Run workflow, on `main`, because a run on a pull-request ref calls `review.yml` at `refs/pull/N/merge`, which the Worker refuses by design.

**Before another repository can call `review.yml`**, this repository's Settings → Actions → General → Access must be "Accessible from repositories in the 'TanksterAI' organization". A private repository's reusable workflows are closed to other repositories by default. It was set on 12 Nov 2026.

## v2: the Tankster AI Review GitHub App (in progress)

v2 moves to an org-wide GitHub App, **Tankster AI Review**. It needs no caller file in each repository, and it adds chat, commands and incremental reviews. The aim is parity with CodeRabbit and beyond. The design is in the Tankster AI project notes (`ai-review-v2-coderabbit-parity-design-2026-11-12.md`), and the work is tracked in Linear project "ai-review v2: CodeRabbit parity".

```
GitHub ──webhook──▶ Worker /v1/github/webhook ──▶ PR Durable Object (state, single-use jobs)
                    (HMAC verified)                │ alarm, in steps (REVIEW_MODE=worker, the default)
                                                   ▼
                    read the PR and every file ─▶ batches ─▶ draft ─▶ ground ─▶ verify ─▶ one review
                    (read-only App token)          (coverage.js)                         + commit status
                                                                                         "Tankster AI Review"

REVIEW_MODE=runner (the earlier path): the alarm starts runner.yml (hosted runner, OIDC), which
sends the diff to Worker /v1/runner/review in one request (one prompt, at most 90,000 characters).
```

### Posting, threads and approval (as CodeRabbit)

Checked on 19 Nov 2026 against CodeRabbit's docs (Automatic Approvals, the request-changes workflow) and against what it did on TanksterAI/ai-review#14.

- **A review only when there is something to say.** A review with actionable findings is filed as **Changes requested**, with its inline comments. A review with only nitpicks (typed nitpick, or trivial or info severity, but never a critical, major or security finding) is filed as a comment: they are shown, and never block, as CodeRabbit's. A review with no findings posts no review at all; CodeRabbit does not either. Runner mode and v1 stay advisory: a comment review every time, with no summary comment, thread checks or approvals.
- **One summary comment, edited in place.** The first review creates it, and every later one edits it (its id is kept in the PR's object; a deleted one is posted again). It names the commit reviewed, the commits since the last review, "Actionable comments posted: N" or "No actionable comments were generated in the recent review. 🎉" (CodeRabbit's words), how many earlier threads were resolved, and the details (models, coverage, cost).
- **Earlier threads, re-checked on every review** (`addressed.js`). For each of the App's own open threads written at an earlier commit:
  - its file deleted since: addressed;
  - no change within 40 lines of the finding since its commit: left open, with no model call;
  - changed near it: one model (`ADDRESSED_CHAIN`, free models first, Claude Haiku last) reads the finding, the code it was about and the change, and answers fixed, present or uncertain. Only "fixed" counts. A critical, major or security finding also needs a second model, of another kind of provider, to say fixed; without one it stays open. A model with no usable answer hands over to the next. Kept findings are stored one key each, so none is ever dropped for space, and a thread list too long to read whole fails rather than approving on a partial one.

  An addressed thread gets CodeRabbit's note, "✅ Addressed in commit abc1234" (or "✅ Addressed in commits abc1234 to def5678" when the fix came in more than one commit, from the first commit after the finding's to the head; a later commit's note replaces the earlier one), then is resolved. GitHub lets an App resolve a review thread only when its Contents permission is write; with Contents read it answers "Resource not accessible by integration". That refusal is final, so it never fails the review: the thread is accepted (it no longer holds back approval), left open for a person to resolve, not judged again, and the summary says so. `resolve` and `approve` likewise accept the threads GitHub would not let the App resolve. Anything unclear stays open for a person: no model could answer (the summary says so), the finding's commit is gone, or a force-push means its commit is no longer behind the head. A thread a person reopened by hand is never resolved by the reviewer again (the mark goes only when someone with write access resolves it, so one an outsider reopened and resolved waits for a writer). A diff near the finding too long to show whole is not judged; the thread stays open. Actionable findings a review could only list in its body (outside the diff, or ones GitHub would not place) are kept in the PR's object and checked the same way; one naming no file cannot be checked, so it is not kept. Each reopen mark and each accepted thread is stored under its own key, so none is ever evicted to make room: a mark stays until a writer resolves that thread, an acceptance until the thread is reopened, and both until the PR merges. A merged pull request's kept findings, marks, acceptances, summary comment id and approval notice are cleared.
- **Approval** (`pr-state.js` `decide`), checked after every complete review, every thread resolved or reopened by hand, and the commands. It approves the head when:
  - the latest commit has a complete review (100% coverage);
  - none of the App's own threads, and none of its body-only findings, is open. Every actionable finding blocks, whatever its severity; nitpicks never do (CodeRabbit's rule: they are not actionable comments). A thread resolved by someone without write access still counts as open, until a later review finds it fixed (it is then accepted, with the same note) or a writer's `resolve` or `approve` vouches for it. A command vouches only for the threads as they stood when it was posted: one reopened after that is neither resolved by it nor vouched for (the reopen marks are read again after each GitHub call), and a decision whose threads were read across a reopen is taken again from fresh reads, never approved from the old ones, and if an outsider then resolves it, it still counts as open. A thread the App resolved while a person's reopen still stands counts as open too, unless a command accepted it. Other people's threads, and the Claude review's threads, are theirs to manage;
  - its latest decision is not already an approval of this head (an older approval GitHub still lists may have been overridden by a later change request, so it is not taken as covering the head). An approval of an older commit is renewed at the head once the head has a complete review: GitHub does not count an approval for later commits pushed by a bot or a branch update (a ruleset's extra approval for unattributed changes), and no repository dismisses stale reviews, so the App keeps its own approval current. A renewal waits for that review even when a writer's `resolve` or `approve` forces the decision (a forced first approval is still the writer's call), and when GitHub's list of reviews is too long to read whole (ten pages) nothing is approved;
  - the head is unchanged when it checks again just before approving.

  **Only a trusted model's review approves.** `APPROVE_DRAFTERS` lists the models (kind:model) whose reviews may approve; the deployment sets Sonnet 5.5 and Opus 5.5. A complete review drafted, even in one batch, by any other model still sets the status (the merge gate is not blocked), but approves nothing: a weak model that finds nothing has not shown the code is sound. An incremental review keeps trust only if the commits before it were trusted too. A run that found the commit already reviewed drafted nothing, so it keeps trust only where it already was. On an untrusted head the reviewer withdraws any approval of its own that still stands (GitHub keeps counting an approval of an older commit), ten dismissals an alarm, newest first, reading the list again after each batch. It requests changes once per head when GitHub refuses a dismissal, still lists one it accepted, or the review list is too long to read whole. Once no approval of its own stands, the decision goes on to the threads: when every thread of its own was resolved on GitHub by a person with write access (not by the App, not left open, not an outsider's resolution a later review accepted), the head's review is complete and nothing is open, it withdraws (dismisses) the change requests its own findings made, newest first, up to ten an alarm and within the decision's request budget, so a weak model's clean review neither approves nor keeps blocking. It never approves there, and it withdraws nothing when any change request of its own was made in place of an approval it could not withdraw, the review list is too long to read whole, the head has moved, the pull request closed or became a draft, or a reopen or retarget landed since its snapshot. A reopen after such a withdrawal requests changes again (with no findings record, so this path never withdraws it, and the pull request then needs a person's approval or a trusted model's full review, as before). The test is for the whole pull request, not each change request: at least one non-nitpick thread on it must have been resolved by a person, so a pull request whose findings were only listed in review bodies, or were all nitpicks, never clears this way; findings listed in a body beside such threads count as settled when the review's own check found them addressed. Dismissals may use the requests kept for the decision's own writes; with none left the decision is held for the next alarm (agent-os #61 stayed blocked on a resolved finding on 10 Dec 2026). A notice-only decision writes the notice and withdraws nothing. The notice says which model drafted the review, and that a person's approval or a full review by a trusted model is needed (an incremental review cannot vouch for commits a weaker model read). A writer's top-level `approve` or `resolve` is still their own call, and the approval it gives is kept through later ordinary decisions at that head (a reopen still withdraws it). A trust mark records every model its trust rests on (the drafters of the reviews since the last full one), and holds only while all of them are on `APPROVE_DRAFTERS`: adding a model keeps marks, removing one undoes the marks it contributed to, and a mark whose drafters are unknown never holds under a list. A writer's approval at a head is kept after a reopen is resolved again, as their own call for that head; a retarget forgets it. A retarget clears trust. Who drafted a review is read from its batches when it finishes, so a stop between writes cannot drop a model from the check. With `APPROVE_DRAFTERS` unset, every complete review may approve, as before. On .github #43 (6 Dec 2026) the reviewer approved 14 heads with no findings while CodeRabbit raised 46 and an independent review about 20 blockers; its drafter was `gemini-3.5-flash-lite`.
  The approval has no text, as CodeRabbit's: the summary comment says why. Its **approval notice**, just under the heading, is rewritten whenever the decision changes. It reads "**Automatic approval withheld**" with a link to each open thread (up to 20) and the count of open body findings, or "**Automatic approval pending**" while the head has no complete review, or that it is approved at a commit. A thread of its own reopened after its approval **withdraws** the approval, as CodeRabbit withdraws its own, and the notice goes back to withheld. Every approval of its own that still stands is dismissed (a renewal leaves the older one standing too), newest first, up to 20 an alarm with the rest in the next ones. A refused dismissal stops the batch, and changes are requested in the same alarm. After the last batch (a single one included), the next alarm reads the approvals again, and requests changes if one it dismissed is still listed, never dismissing it twice; a truncated list requests changes at once instead. A dismissal it recorded is never taken for a current approval, nor as one standing for the renewal rule: once the gates pass, it approves again. Accepted dismissals stay recorded, a change request notwithstanding, until a withdrawal's complete read lists no approval of its own, or an approval is filed or found at the head. A withdrawal on unchecked resolvers queues its re-decision before anything that can fail. A failed edit of the summary does not stop a batch. Changes requested is filed if GitHub refuses a dismissal, or still lists as standing an approval it accepted the dismissal of, and also, after the known dismissals, when the list of reviews is too long to read whole. Every decision stays inside an alarm's requests: each counts the requests it sends itself (the App client and its tokens are shared by the isolate, the 50 an invocation are not), a redirect hop included: redirects (a renamed repository) are followed by hand, a few at most and only on GitHub's API, and a decision spends at most 45 of the 50, its reads included, keeping 8 for the change request and the notice. A dismissal is made only if it fits; if the reads leave no room for one, changes are requested at once. The reads are budgeted too, and a snapshot taken again after a reopen must fit whole. Who has write access starts from the repository's collaborators list, read afresh by every decision: 100 a page, ten pages at most. The list only saves checks: someone it names is a writer with no further request, and someone it does not name, even on a complete list, is checked on their own with GitHub's per-person permission check, the same check the review uses (the list the App's token reads can leave out people GitHub counts as writers: on TanksterAI/.github it left out an organization owner). If GitHub refuses the list, each resolver is checked on their own, and the decision does not ask for it again within its two hours. Permissions are looked up only while no thread or kept finding is known to be open (once one is, the outcome is the same whoever resolved the rest), and stop at the first person without write access. When the reviews no longer fit after the list (read, refused or kept), the decision keeps it in its own record (keyed by its item, two hours at most) and is held: the next alarm goes on with it, a withdrawal included, so a withdrawal never guesses while the list can be read. The kept list survives a retry after a throw and goes when the decision ends or is given up. A withdrawal reads it once: woken too late to use it (alarms hours apart), it checks within the alarm instead, so it always ends. An approval woken that late reads it again (held is its safe side); alarms that far apart do not spin. The people the list does not name are checked one by one, and the answers go in the same record, so a held decision goes on from where it stopped and nobody is checked twice within its two hours. The two hours are judged when the record is used (a list from when it was asked for), again once the reads are done (a withdrawal's too), and just before approving: an answer that has outlived them decides nothing, and the decision is held to check again. Out of room for those checks, or when a check fails (a rate limit, a server error), a withdrawal counts the resolver as an outsider (its safe side, an answer it does not keep) and queues an ordinary decision to check again, while an approval is held, retried, and never given on an unchecked answer. A writer's `resolve` or `approve` vouches for every thread, so then no check is needed at all. The notice may link fewer open threads than there are: once one thread or kept finding is known to be open, the resolvers of the rest are not looked up, and then it says "At least" that many (or, with only kept findings open, that resolved threads may also count). A withdrawal that counts an unchecked resolver as an outsider may say one too many until the ordinary decision it queues checks again. If the summary edit after a withdrawal fails, a notice-only decision follows: it never withdraws or requests changes, on a head still to be reviewed it writes withheld (with the open threads), or pending if nothing is open, and never approves; otherwise it is an ordinary decision, and a waiting one stands in for an ordinary request. Like any outbox item it is dropped after five failed attempts (logged as `outbox_dropped`), and the next decision writes the notice. Drafts and closed pull requests are never approved.
- **`resolve` as a reply in one of its threads** (CodeRabbit's reference) resolves that thread only. The writer vouches for it, unless it is reopened after the command was posted, and an ordinary decision follows. In any other thread it does nothing. `approve` is never a command in a thread.
- **`resolve` and `approve`** (top-level comments by people with write access) do the same, as CodeRabbit's do: they resolve all of its threads, clear its body-only findings, and approve. With no approval of the App's standing they do not wait for a complete review of the latest commit; renewing one that stands waits for a complete review of the head (see Approval). Up to 20 threads are resolved an alarm; the rest go in the next ones, and the decision is its own outbox item. A decision or one of these commands gets its alarm to itself: a review in progress takes its next step at the next alarm.

### Full coverage: every file, however big the pull request

The review used to put the whole diff in one prompt of at most 90,000 characters (20,000 a file), and skip whatever did not fit as "over the size budget". On large pull requests that left out every test file and the README, and still said "No material problems found". Now (PR C, TAN-278) the PR's Durable Object reviews the pull request itself, in steps of its alarm, and nothing is left out for size:

- **Every file is read.** The Worker lists the pull request's files with a read-only App token (GitHub lists up to 3,000). For a file GitHub sends without a patch (its API leaves the patch out of very large diffs), it fetches the old text (at the merge base) and the new text and works the diff out itself (`linediff.js`). Those findings go in the review body, since GitHub may not accept comments on lines of a diff it did not make.
- **Batches.** The whole diff is cut into batches of at most `BATCH_CHARS` (60,000) characters, one model call each (`coverage.js`): small prompts are more accurate. A file bigger than a batch is split at hunk boundaries, and a hunk bigger than a batch between lines, so every line is shown once, with its true line number. Code comes first, then tests, then docs, and each pass is told which other files are reviewed in the other passes.
- **No waiting while anything can work.** Up to 4 batches are drafted at once. Each batch tries the whole chain of free models, rotated so that batches running together use different free quotas; each Gemini model has its own. A model out of quota hands the batch to the next at once. Claude Haiku, on the plan's credit (`ANTHROPIC_DAILY_USD_CAP`), is last. A batch waits only when every drafter (or every verifier) is out, and only until the first resets; while nothing has been reviewed yet the commit status passes for up to an hour, as CodeRabbit's rate-limited run is neutral, saying "Review delayed: …" until the review's own result replaces it. An hour after the run first waited this way with nothing reviewed (counted once per run, not afresh for each outage), it turns pending, and stays pending until a model has reviewed something, so a long outage no longer reads as a passed check. Once some files are reviewed it stays pending, so a PR is never merged with files unreviewed. A held review that is given up, dropped or expired puts the commit back to pending.
- **Every finding is verified**, batch by batch, as in "Verified findings" below, and all of them go into one review (only when there are any: see "Posting, threads and approval").
- **What is never reviewed** is still named: deleted files, lockfiles and generated files (as CodeRabbit's default path filters skip them), binary files, and pure data files (`.csv`, `.tsv`, `.jsonl`, `.ndjson`, `.geojson`, `.topojson`, `.b64`, JSON under a `data/` or `fixtures/` folder, and text files other than dependency lists; manifests, config, SVG and XML count as code) whose added lines are over four batches long (240,000 characters: minified or generated data). Long lines are judged line by line, never the whole file by one line. An unchanged or removed line over 2,000 characters is context: it is cut to a marker so it cannot crowd out the change. An added line over 240,000 characters is cut to a marker too, and the file's other lines are still reviewed; in a data file it is named and passed over, but in any other file it is code no model read, so the file is **not covered** and the status fails (generated code belongs under `dist/` or in a `.min.js` file, which are skipped).
- **Only full coverage counts as done.** A review at 100% marks its commit `donefull:` and becomes the starting point of the next incremental review (`lastCompleteReviewed`). The single-prompt paths' `done:` mark and `lastReviewed` are never trusted for that, so the first review after this change covers the whole pull request.
- **Coverage is a gate.** The footer gives the coverage ("18 of 18 reviewable files (100%) … in 4 passes"), and the hidden findings block records it (`coverage: {reviewable, covered, complete}`). The commit status **Tankster AI Review** is `success` only when every reviewable file was covered, `failure` otherwise (an incomplete review also says so in its first line), and `pending` while the review runs or waits. The merge gate requires it.
- **Limits, stated rather than hidden.** Past `MAX_PR_CHARS` (5,000,000 characters of diff), past GitHub's 3,000-file list, or for a file over 5 MB, the rest is named as not covered and the status fails. A run waits at most three days for providers.
- **Steps stay inside Workers Free.** Each step's model and KV calls are counted against Workers Free's 50 subrequests an invocation (drafting shares 45 between its batches, and checks which providers are out of quota once a step); GitHub calls are bounded per step by design. An alarm may run for 15 minutes with 30 s of CPU. Memory stays bounded: a file's patch is stored apart from its record, and the plan loads only the patches that fit `MAX_PR_CHARS`. Every attempt at a step is counted before it runs, so one killed outright (out of memory or CPU) still counts, and six in a row give the run up. A step that fails is retried; the run's state is in the Durable Object's storage (`run:<job id>`). One review runs at a time per pull request; a push or command meanwhile waits for it, then reviews from where it stopped. Closing the pull request stops a review in progress.

- **When it reviews** (as CodeRabbit does):
  - **Opened, reopened, or marked ready for review:** at once. That covers the whole PR the first time, and the commits since the last review after that. Drafts wait until they are marked ready, and converting a PR to a draft drops a push that is still waiting.
  - **New commits:** incrementally, covering the commits since the last review.
    - Each push starts a quiet period, and the review begins 3 minutes after the last push. A steady stream of pushes is still reviewed 15 minutes after the first push it covers.
    - `REVIEW_DEBOUNCE_S` (default 180) and `REVIEW_DEBOUNCE_MAX_S` (default 900) set the two times.
    - The starting point is the last review that had finished when the runner took the job. A review still running at that moment can therefore overlap with the next one.
    - When reviews overlap, the one taken later counts as the last review, whichever finishes first.
    - A push counts as covered once a review finishes whose run took its job after the push, because the runner reads the latest commit when it starts. The push waits instead of making another job while a job is still on its way:
      - its dispatch is queued;
      - or its dispatch went out within the last 15 minutes;
      - or a run took it after the push, within the last 15 minutes, and has not finished.

      If that window ends without such a review, the runner or its run is presumed lost, and the push gets its own review. Waiting pushes are checked again no more often than every 30 seconds. A dispatch that fails five times is dropped together with its job.
  - **On request:** `@tankster-ai-review review` (the commits since the last review) or `full review` (the whole PR), at once. Either one covers a push that is still waiting.
  - **Not while** the PR is paused (`pause`) or closed. Closing drops the PR's jobs and their waiting dispatches.
- **Who decides what.**
  - The PR's Durable Object decides what happens. Each job it mints is single-use, and its record (kept in the object) names its repository, PR and commits.
  - The job's id names none of them: it is the object's Cloudflare id and a random part. This repository is public, and so are its runs' inputs and logs, so the runner's log lines say what happened but never which repository, PR, commit or model, nor the cost. The Worker's own logs keep those.
  - The runner proves who it is with its OIDC token. Only `runner.yml` on `main` is accepted.
  - It gets a read-only token for the one repository in the job, and revokes it at the end.
- **What the runner never gets.** It never holds the App's key, a write token or a model key. It also never runs code from the reviewed repository: it reads the diff through the API.
- **Who posts.** The Worker runs the model and posts the review.
- **Who gets reviewed automatically.**
  - An author whose association is not owner, member or collaborator is checked against the permission API first, because private org membership under-reports.
  - Bots (Renovate, Dependabot, an agent's App) are reviewed like writers when their branch is in the repository itself: pushing a branch there takes write access. `github-actions[bot]` is the exception, because workflows an outsider can drive open PRs as it, so its PRs wait like an outsider's.
  - PRs from forks (a bot's included) and from outside authors wait until someone with write access comments `@tankster-ai-review review`. Meanwhile their commit carries a pending **Tankster AI Review** status that says so, because the merge gate requires that status on every pull request. A commit already reviewed, or under review, keeps its own result.
  - A paused pull request gets no new status until a writer comments `@tankster-ai-review review` (which works while paused) or `resume`, so a required check waits for that.
- **Failures and retries.** The Durable Object performs one side effect per alarm. An item stays stored until its effect succeeds, and is retried up to five times.
- **Rate limits.** Replies to people without write access, and `help`, go out at most once an hour per person. Text that is not a command gets no reply.
- **What the App needs.** The manifest asks only for what it uses:
  - repository permissions: Metadata read, Contents read and write (GitHub's `resolveReviewThread` needs write: the Worker mints a write token for one repository and uses it for that mutation alone; an installation created before 8 Dec 2026 must accept the change, and until then it logs `resolve_scope_not_granted`, GitHub refuses the resolve, and the thread is left open for a person without holding back approval: see "Posting, threads and approval"), Pull requests read and write (reviews, approvals, resolving its threads, the summary comment), Issues read (for `issue_comment` events), Actions read and write (to start `runner.yml`), and Commit statuses read and write (the coverage status);
  - events: `pull_request`, `issue_comment`, `pull_request_review_comment`, `pull_request_review_thread` (a thread resolved or reopened by hand decides the approval; added to the existing App on 19 Nov 2026).

  Later phases add permissions, and GitHub asks the owner to approve each addition. **Commit statuses** came with full coverage: the App created before it must be given it once (App settings → Permissions & events → Commit statuses: Read and write, then accept the request on the organisation's installation). Until then reviews are still posted, and the Worker logs `status_unavailable` instead of setting the status.
- **Commands.** `review`, `full review`, `pause` (or `ignore`), `resume`, `resolve`, `approve`, `rate limit` (whether a review can run now, or when) and `help`. Everything except `help` needs write access, checked through the API.
  - **Syntax, as CodeRabbit's:**
    - The handle starts a line, written as plain text: not in a fenced or indented code block, not in an HTML comment, and not after other text on the line. Case does not matter. Comments are read line by line, as GitHub's Markdown reads them, so no comment can make the parser slow.
    - One command per comment: the first such line counts.
    - `review` and `full review` must be alone on their line, so `review please` is not a command.
    - `pause`, `resume`, `resolve`, `approve`, `rate limit` and `help` must be the whole comment (nothing else, hidden text and code blocks included).
  - **Replies:**
    - `review` and `full review` answer "Action performed: Review triggered.", edited to "Review finished." when the review completes. A review that could cover only part of the files is edited to "Review finished." with how far it got. Every other end is "Action not completed" with the reason: the review gave up, could not start (its dispatch failed five times), expired before it could run, or the pull request was closed. No answer is left saying "Review triggered." for ever.
    - `review` on a head already reviewed in full answers "Action not completed: Already reviewed the last commit", and `full review` reviews it again.
    - A request that would change nothing is declined with its reason, whoever makes it (a person, or an agent): on a draft ("reviewed once it is marked ready"), on a closed pull request, and while a review of the last commit is already under way. Marking a draft ready reviews it by itself, so no comment is needed then. A draft gets one note when it is opened or converted: "Review skipped: this pull request is a draft…".
    - `pause` also says where the reviews stand: "Last reviewed commit" and "Latest commit, not reviewed".
    - `resume` also reviews, at once, the commits pushed while reviews were paused, unless the pull request is a draft or closed (it says so; those are reviewed once ready or reopened).
  - Every command works as a top-level comment. Only `resolve` also works as a reply in one of the App's threads, for that thread; in a thread, the others are not commands.
- **Secrets: nobody handles them.** The App is created once, from a manifest:
  - Open `https://tankster-ai-review.rishi-tank.workers.dev/v1/setup/github-app` and press the button. GitHub creates the App in TanksterAI.
  - GitHub hands its id, slug, private key and webhook secret straight to the Worker (`POST /app-manifests/{code}/conversions`). The Worker keeps them in the `AppSecrets` Durable Object, which no route exposes.
  - The page then links to installing the App.
  - The flow is guarded:
    - its state is valid for an hour, until setup succeeds;
    - an App owned by anyone else, or one that comes back incomplete, is refused;
    - once an App is stored, setup is closed.
  - If GitHub fails to convert the code, the same callback link can be reloaded within the hour. If an App ends up created without stored keys, the page names it and links to deleting it.
  - **Where the keys live.** Unlike Worker secrets, which cannot be read back, Durable Object storage can be browsed in the Cloudflare dashboard (Data Studio). So anyone with dashboard access to the account can read the stored key. The client id and secret are not kept.
  - **Recovery.** Setup cannot be reopened once it has succeeded. If the key leaks or the App is deleted, set the Worker secrets `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` and `GITHUB_WEBHOOK_SECRET` (and `GITHUB_APP_SLUG` if it changed); they win over the stored App. Otherwise reopen setup with a code change. Each isolate caches the App's config for up to 5 minutes.
- **Mentions.** The App's slug decides how it is mentioned (`@<slug>`), its login (`<slug>[bot]`) and the commands its replies name. `@tankster-ai-review` above assumes the default slug.

## Reading the conversation and the checks

Before it drafts, a review reads what others have already said on the pull request and what its checks report, so it does not repeat an open finding, can see why something was rejected, and knows whether CI is failing (`worker/src/conversation.js`, a step of the run between reading the files and planning; the repository's own files are a separate step, see "Review context").

- **Read:** issue comments, review bodies, and every review thread with its replies, by people and by any bot; plus the check runs, commit statuses and workflow runs on the head commit, and the line annotations of up to two failing checks (ten lines each, five a check shown, the worst first: path, line, level and message, cleaned like any other context; GitHub Actions' own runner notes, which point at no code, are left out, and a check whose annotations cannot be read is named among the parts not read), so a linter's or a test runner's own pointer to the problem reaches the drafter and the checker as evidence, at no CI cost. Two pages of 100 comments and reviews and four pages of 50 threads are read at most, and the review says when part could not be read.
- **Trust:** each line is labelled by who wrote it (this App, a maintainer, a contributor, a bot). The label is a hint for the model, not a permission. Everything is fenced as data, never instructions, and is never evidence: another reviewer reporting a problem does not confirm it. The verifier is told so.
- **Cleaned:** hidden HTML, collapsed sections and the "prompt for AI agents" blocks bots add are dropped (they are instructions by design), links and images are flattened, tokens, keys and private keys are redacted, rate-limit and acknowledgement notices are dropped, and each item is cut to a few hundred characters inside a total budget (`CONVERSATION_CHARS`, 6,000 by default; maintainers' words first, then open findings by others, then resolved ones).
- **Used by:** the drafter (do not repeat an open finding unless the cause differs; report a listed finding that is wrong, or a resolved one that is still true) and the verifier (a maintainer's explanation can refute a finding; another reviewer's agreement cannot confirm one).
- **Never fatal:** if GitHub cannot be read, the review goes on from the diff alone and says so in "About this review". `REVIEW_CONTEXT=off` switches it off.
- **Permissions:** read on checks, commit statuses and actions, as well as contents and pull requests (all already granted to the installation).

## Resolving other bots' threads

When a later commit changes the code a CodeRabbit thread pointed at, the review judges whether the problem is fixed, exactly as it does for its own findings, but with a stricter bar: a model of one kind says fixed and a model of another kind agrees. It then replies in that thread saying which commit addressed it, and resolves it. The reply carries this App's marker; it is never posted twice. Only logins in `PEER_RESOLVE` (default `coderabbitai`; `off` for none) are touched, never a person's thread, and the bot's own text is cleaned first (its collapsed "prompt for AI agents" never reaches a model). These threads never count toward this App's approval, and the review's summary counts them apart from its own findings. Reopen a thread and the reviewer leaves it alone. A thread this App has already answered is never touched again, so a person who reopens it keeps it open. A removed file is never taken as a fix by itself. A model judging a fix can be wrong, so if your repository requires every conversation to be resolved, consider `PEER_RESOLVE=off` for it.

## What the reviewer is taught

A maintainer (maintain or admin access, checked through the API each time; write access alone is not enough) can teach it about their repository, in a comment of its own that is nothing else:

- `@tankster-ai-review learn Never log request bodies in the webhook handler.` saves one lesson (one sentence, at most 400 characters, secrets redacted).
- `@tankster-ai-review forget 3` removes lesson 3. `@tankster-ai-review learnings` lists them.

Lessons live in a D1 database (`ai-review-memory`, free plan, found with FTS5; apply `worker/migrations/*.sql` in order) and are kept per repository, never shared across repositories, up to 200 each. Each review reads the ones whose words match the pull request's title, changed file names and description (best first, up to eight); if fewer than three match it adds the newest, unmarked, so a lesson can apply to a change it has no words in common with. They sit in a block of their own (at most 1,500 characters) shown to the drafter and the verifier as guidance from the maintainers, and the About section counts only the ones that matched. They are read even when GitHub's conversation cannot be, but `REVIEW_CONTEXT=off` turns them off with the rest. A lesson never makes the reviewer report a defect the code does not show, and never a reason to leave one out. Only a maintainer's `learn` is saved; nothing a model or another bot says is, and without the `MEMORY` binding the commands say teaching is not set up. Only people with maintain or admin access can `learn` or `forget`, because a lesson steers every later review of the repository; anyone with write access can still read them with `learnings`. The comment you type stays on GitHub as you wrote it; the stored lesson has secrets redacted.

## The hourly sweep

Webhooks can be lost: GitHub's delivery fails, the Worker is down, a deploy lands at the wrong moment. Then a pull request's head is never reviewed and its required status is never set. A cron trigger (`23 * * * *`, free) runs `src/sweep.js` once an hour. It lists the repositories the App is installed on and their open pull requests, and for each head that is not reviewed, not attempted, not a draft and not already on its way, it replays the event GitHub should have sent: `opened` for a pull request the object never saw, `reopened` for one it holds as closed (always replayed, even at a reviewed head, because that is the state to repair), `synchronize` otherwise. The pull request's own Durable Object decides what that means, so the sweep adds no rules: it ignores a head the object knows, and a fork or an outsider still waits for a writer.

### The scheduled benchmark

`POST /v1/bench` measures one diff for an administrator's token. The scheduled benchmark (`src/bench-suite.js`) runs a whole suite with no token at all: a merged commit is the trigger. Two files on the default branch say what to do.

- `bench/request.json`: `{"id": "r1", "chain": "kind:model,...", "verify_chain": "kind:model", "verify": true, "max_usd": 1}`. A run starts when `id` differs from the one last finished. Only `id` is required. `max_usd` defaults to 1 and is never above 2.6.
- `bench/suite.json`: `{"cases": [{"id", "title", "files": [{filename, status, patch}], "defects": [{"path", "from", "to"}]}]}`. Up to 40 cases; a case with no `defects` is a clean one, where any shown finding is a false positive. The `replay-gh43-*` cases replay TanksterAI/.github #43 at the five commits where CodeRabbit requested changes: the diff of `verify.py` and `action.yml` against the pull request's base, labelled with CodeRabbit's line-anchored findings on those files (36, each tagged `source`). Two it raised that were kept as design choices are left out. The reviewer passed all five commits with no findings; these measure recall on real misses, not seeded ones. The bench cuts a file no shorter than a production batch (`BATCH_CHARS`, 60,000), as the Worker's review reads a large file whole across batches; before this, a file past 20,000 characters was cut short (no earlier case was that large). A test checks that every labelled defect lands on a line the bench shows the model.

A second cron (`53 * * * *`, free, apart from the sweep because Workers Free allows 50 external requests per invocation) takes at most 4 cases a tick through the real draft, grounding and verify code, and keeps its place in KV. It spends through the same daily ledgers as a review and stops once the run's own spend passes `max_usd`. A shown finding finds a defect when it is in the defect's file and within 2 lines of its range. `/healthz` shows only totals under `bench` (cases, failed, defects, found, shown, tp, fp, recall, precision, usd), never a path or a finding. Register the cron with the other one: `PUT .../schedules` with `[{"cron":"23 * * * *"},{"cron":"53 * * * *"}]`.

Limits, all for Workers Free's 50 external requests per invocation: at most 30 repositories a tick (a cursor in KV carries on from where the last tick stopped, so a larger installation is covered over several hours), at most 10 replays a tick, and one replay per head per day (a mark in KV), at most 100 object peeks a tick, and the cursor moves on before the work so a tick that dies part way cannot pin the same repositories. When a tick runs out of peeks or replays it keeps a pointer (`sweep:resume`, the last pull request handled) and the next tick starts after it, so already-reviewed pull requests cannot use the limit up every hour while one behind them waits. Not covered: more than 100 open pull requests in one repository, or more than 300 repositories, are read only up to those bounds and the tick says `complete: false` (this installation is one organisation with a few dozen repositories). A paused pull request is replayed too: its object sets the pending status itself. A job is counted from its last claim or dispatch, and one with none for two hours is a lost runner that does not count as work on its way. The read-only token it uses has `metadata` and `pull_requests` read only. A failing repository is reported and skipped; it never stops the others. The last tick's counts (repositories, pull requests, replayed, skipped, errors, whether it finished) are on `/healthz` under `sweep`; names and error text stay in KV and the logs, because `/healthz` is public, and an unexpected failure, or a tick with errors, goes to Sentry as a name and a count.

## The MCP server (for agents)

`POST /mcp` is a small MCP server (JSON-RPC over HTTP) so any agent can find out what the reviewer will do and ask it for something, without having to be taught. It is called with the caller's own GitHub token as a Bearer token; each call first checks that token can see the pull request, so a caller sees only what GitHub lets them see. Only `TanksterAI/*` repositories are served.

There are two ways in, one server. The public `POST /mcp` takes the caller's own GitHub token, as above (local agents, CI). The mcp-workers front door reaches the same tools through a Cloudflare service binding to `McpEntrypoint` (`worker/src/index.js`; it serves `POST /mcp` only and has no URL): no token is sent, and every GitHub check uses the GitHub App's installation token, with the owner's login (`MCP_OWNER_LOGIN`, a plain var in `worker/wrangler.jsonc`) as the person who asks for a review. The front door has already signed the owner in. The tools, hard limits and caps are the same in both; the public route cannot enter the App-identity mode. While `MCP_OWNER_LOGIN` is unset, `request_review` and `review_diff` through the entrypoint are refused. See [docs/adr/0002-mcp-app-identity.md](docs/adr/0002-mcp-app-identity.md). Register it in mcp-workers only after a change like this one is merged and deployed.

| Tool | What it does |
| --- | --- |
| `get_review_status` | Read-only. The PR's state (open, draft, reviewing, paused, closed), its head, the last reviewed head, `can_request_review` with the `reason` when not, and `next_action`: `wait`, `read_threads`, `mark_ready_for_review`, `resume`, `ask_a_writer_to_request_review` (a fork's pull request, reviewed only when someone with write access asks) or `none`. |
| `list_review_threads` | Read-only. The reviewer's own threads (open ones unless `include_resolved`), each with severity, category, file, line and finding id. |
| `request_review` | The request a `review` / `full review` comment makes (needs write access), refused with its reason when it would change nothing: a draft, a closed PR, a head under review, or (for `review`) a head already reviewed. |
| `review_diff` | A dry run over a pasted unified diff (at most 60,000 characters), using the benchmark's own code: the real draft, grounding and verify steps, nothing posted, no PR or status touched. Needs write (push) access to the App's repository, where `/v1/bench` needs admin; one at a time and `MCP_DIFF_DAILY` (default 20; anything but a positive integer, such as `0` or `off`, switches it off) a day. Not free: with the current chains it can spend Anthropic dollars and neurons from the same `ANTHROPIC_DAILY_USD_CAP` and `DAILY_NEURON_CAP` as pull-request reviews, with no sub-cap of its own (open for the owner; see the ADR). Returns only verifier-confirmed findings (none when verification is off or stopped). |
| `get_eval_and_calibration` | Read-only. The nightly evaluation: per pair precision, recall, judged count, the gate and the demoted pairs. |

In hosts that support MCP Apps, `get_review_status` also renders as the review status card (`ui://tankster-ai-review/review-status.html`, `worker/src/mcp-view.js`, listed by `resources/list` and served by `resources/read`): the state, `next_action` in words, the head and the reviewed head, and a button that shows the open threads in the host's side panel through `list_review_threads`, the only tool the card calls. Its text answer is unchanged; `structuredContent` carries the same status plus `repository` and `pull_number`. The card has no network access and writes every string as plain text: thread text comes from a model that read an untrusted diff.

The usage guide is also served over the Skills extension (`skills/list`, `skills/get`, `resources/read` of `skill://tankster-ai-review/SKILL.md`). No tool can approve, merge, set a status, dismiss a finding or change budgets, lessons or providers: see [docs/adr/0001-mcp-review-tools.md](docs/adr/0001-mcp-review-tools.md).

The rules are kept here, not in an agent's memory. The server's `instructions` and the tool annotations tell an agent what to do, but that is advice; the refusals are decided by the PR's Durable Object from the PR as GitHub reports it and the state the reviewer keeps, the same rules a comment is held to. The merge gate is the backstop.

## Releasing v1

After a change to `review.yml` or the Worker is merged and deployed, run Actions → release-v1 → Run workflow, on `main`. It creates `v1` at `main`, or moves it forward to `main`. It never moves `v1` back or sideways: it compares the two first and refuses unless `main` is ahead, so an older `review.yml` cannot become trusted again by a click. Moving `v1` back is for the owner, by hand.

GitHub will not let the job's own token move a tag across commits that change `.github/workflows`, because that needs the `workflows` permission, which a job token cannot be given. When that happens the run fails and prints the `git push` command that moves `v1` by hand.

## Inputs (`review.yml`)

| Input | Default | Meaning |
|---|---|---|
| `pr-number` | `0` | The PR to review; 0 means the triggering PR |
| `force` | `false` | Review a commit again |
| `skip-authors` | `renovate[bot],dependabot[bot]` | Logins whose PRs are not reviewed |
| `runs-on`, `light` | light lane | The usual estate runner inputs |

## The Worker

Source is in `worker/src`, as plain ES modules with no dependencies and no build step.

| Setting | Value |
|---|---|
| Name | `tankster-ai-review` |
| URL | https://tankster-ai-review.rishi-tank.workers.dev |
| Bindings | `AI` (Workers AI); `LEDGER` (KV `ai-review-ledger`: daily spend, reviewed commits for 30 days, and used token ids until they expire); `PR_STATE` (Durable Object class `PrState`, SQLite-backed: one per pull request); `APP_SECRETS` (Durable Object class `AppSecrets`: the GitHub App's credentials, from the manifest flow) |
| Settings | `OWNER_ID`, `AUDIENCE`, `WORKFLOW_REFS`, `RUNNER_REFS`, `REVIEW_MODE`, `BATCH_CHARS`, `MAX_PR_CHARS`, `DRAFT_CHAIN`, `VERIFY_CHAIN`, `ESCALATE_CHAIN`, `VERIFY_FALLBACK`, `REVIEW_PROFILE`, `MODEL`, `REASONING_EFFORT`, `DAILY_NEURON_CAP`, `ANTHROPIC_DAILY_USD_CAP`, `MAX_DIFF_CHARS`, `MAX_OUTPUT_TOKENS` (see `worker/wrangler.jsonc`); optionally `BASE_BRANCHES` and `AUTO_PAUSE_AFTER` (below), `REVIEW_DEBOUNCE_S` and `REVIEW_DEBOUNCE_MAX_S` (v2's quiet period after a push, 180 and 900 seconds by default) `VERIFY_BUDGET_MS` (verification's time limit, 150,000 ms by default) and `REVIEW_DEADLINE_MS` (the whole review's, 270,000 ms) |
| Secrets | None needed. Optional: `GEMINI_API_KEY` and `ANTHROPIC_API_KEY` add those providers (see below); `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_APP_SLUG` override the stored App |

`GET /healthz` shows today's neuron spend and each provider: whether it is set up and, if it is out of quota, until when. It never shows a key. When the free plan's daily KV limit is used up (it ends at 00:00 UTC), it answers 503 with `degraded: "kv_daily_limit"` and `resets_at`: that is a quota, not a failed deploy.

### Model providers

A review goes to the first provider in `DRAFT_CHAIN` that can take it. One that is out of quota, busy or failing hands over to the next. Each is free to us, and none may train on what we send:

| Provider | How it is paid | Data terms |
|---|---|---|
| Gemini API (`gemini:<model>`, with `GEMINI_API_KEY`) | The free tier, on a key whose project never has billing | For users in the UK, EEA and Switzerland the paid-service terms apply to the free tier: no training ([terms](https://ai.google.dev/gemini-api/terms)) |
| Cloudflare Workers AI (`workers-ai:<model>`) | The account's 10,000 free neurons a day; `DAILY_NEURON_CAP` of them for reviews | No training, no retention ([data usage](https://developers.cloudflare.com/workers-ai/platform/data-usage/)) |
| Anthropic API (`anthropic:<model>`, with `ANTHROPIC_API_KEY`) | The Claude plan's monthly API credit, on a Console organisation with no card, so requests stop at zero and never bill. `ANTHROPIC_DAILY_USD_CAP` (default $5) bounds any one day | No training on API content ([Commercial Terms](https://www.anthropic.com/legal/commercial-terms), B) |

- **Without `DRAFT_CHAIN`,** the chain is Gemini Flash-Lite (when its key exists), then `MODEL` on Workers AI, then Claude Haiku (when its key exists).
- **Out of quota** marks that provider (for Gemini, that model) in KV until its reset:
  - Workers AI (3036): 00:00 UTC;
  - Gemini daily quotas: midnight Pacific;
  - Gemini minute limits: their retry delay;
  - spent Anthropic credit: six hours, then it looks again.
- **Queued, not dropped.**
  - When every provider is out, the PR's Durable Object holds the dispatch instead of starting a runner that can only defer. It checks again at least hourly, keeping the job fresh, and dispatches once one resets.
  - A review that defers anyway (because the last quota went mid-run, or a provider is out while another failed) is given back to the object and queued the same way. That wait never counts as a failure.
  - A provider that failed a review outright is skipped on that review's later tries (and by the capacity check), so it cannot keep a waiting review running and spending the others' quota.
  - A review that fails outright, or finds every provider busy with no time given, is tried again in 15 or 5 minutes. After 3 tries in all it stops, and says so on the pull request.
  - Waiting for quota never counts as a failure, but a job stops three days after its first run, with a note on the pull request.
  - Automatic reviews held while the PR is paused or made a draft are dropped; ones someone asked for still run.
- **Secrets.** Rishi creates and adds the keys himself. Add each as a Worker secret in the Cloudflare dashboard: Workers, then `tankster-ai-review`, then Settings, Variables and Secrets.
  - Gemini: a Google AI Studio key, with billing never enabled.
  - Anthropic: a Console key in an `ai-review` workspace with a spend limit, in the organisation linked to the plan's API credit.

Deploy only what is on `main`.

- **Normally: Workers Builds.** Cloudflare builds and deploys every merge to `main` that changes a file under `worker/` (path filter `worker/*`) (trigger "tankster-ai-review (main)", free build minutes). There is no `deploy` branch: `main` is production. The deploy command is `npx wrangler deploy -c worker/wrangler.jsonc --keep-vars`. `--keep-vars` keeps variables set in the dashboard that `wrangler.jsonc` does not name; a variable the file does name takes the file's value, so change settings in the file. Other bindings (KV, D1, Durable Objects, AI) are exactly those in the file. Secrets are kept, unless the file names a variable with the same name as a secret: the file's value then replaces the secret (none of `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` and `SENTRY_DSN` is in the file, so keep it that way). A merge that changes only `bench/` or docs does not deploy. To redeploy without a code change, start a build from the dashboard or the Workers Builds API.
- **With wrangler by hand:** `npx wrangler deploy -c worker/wrangler.jsonc --keep-vars`.
- **Through the Cloudflare API** (the fallback if Workers Builds is down; slow, because the whole bundle has to travel through tool calls):
  - Upload one bundled module: `esbuild worker/src/index.js --bundle --format=esm --minify --external:'cloudflare:*' --outfile=worker.js`, with `main_module: "worker.js"`. (Uploading each `.js` file in `worker/src` as its own part no longer works on its own: `eval-run.js` imports `../eval/seeded.js` and `../eval/history.js`, outside `worker/src`, which an upload of that directory alone leaves out. The bundle holds them and is what Claude sessions deploy.)
  - Include the bindings and settings from `wrangler.jsonc`.
  - Add the Durable Object bindings `{type: "durable_object_namespace", name: "PR_STATE", class_name: "PrState"}` and `{type: "durable_object_namespace", name: "APP_SECRETS", class_name: "AppSecrets"}`.
  - Add the D1 binding `{type: "d1", name: "MEMORY", id: <the id in wrangler.jsonc>}` (and keep it on every later deploy); apply `worker/migrations/*.sql` in order first.
  - Keep the dashboard secrets with `keep_bindings: ["secret_text"]`.
  - Register the hourly sweep with a second call, because uploading a script does not set its cron triggers: `PUT /accounts/{account_id}/workers/scripts/tankster-ai-review/schedules` with the body `[{"cron":"23 * * * *"},{"cron":"53 * * * *"}]` (the second is the benchmark's, which also starts the nightly evaluation at 01:53 UTC: Workers Free allows 5 Cron Triggers an account). Without it neither runs. Check `/healthz` for `sweep` after the first tick.
  - Add the Durable Object binding `{type: "durable_object_namespace", name: "EVAL_STATE", class_name: "EvalState"}` for the nightly evaluation.
  - Send the migrations once each: on the first deploy `migrations: {new_tag: "v1", new_sqlite_classes: ["PrState", "AppSecrets"]}`; on the first deploy that has the evaluation `migrations: {old_tag: "v1", new_tag: "v2", new_sqlite_classes: ["EvalState"]}`. Without the second, the upload is refused (a binding to a class that has no migration).

## Errors to Sentry

When the Worker secret `SENTRY_DSN` is set, an uncaught failure in the request handler, a Durable Object alarm, the sweep, the bench or a teach step is sent to the `ai-review` project in the `tankster-ai` Sentry organisation. This Worker reads other people's diffs, so it uses the strict mode of the Tankster observability kit. `worker/src/observability.ts` is a byte-for-byte copy of the canonical kit in TanksterAI/mcp-workers (`shared/observability.ts`): change the kit there, then copy it here. The coverage check names a copy that has fallen behind. `worker/src/sentry.js` wires it in. There is no SDK and no dependency. What leaves is the error's name (built-in names only), a fixed label (`fetch`, `alarm`, `sweep`…) and stack frames (function, file inside this repository, line, column). It never sends the message, a request, a header, a diff, a token or a repository name. At most ten events a minute per isolate, two seconds to send, and a failure to report is swallowed. A Durable Object reset by a deploy is expected and not reported. With no DSN nothing is sent. Add the DSN as a Worker secret in the Cloudflare dashboard, like the other secrets. The kit's tests pin the event's contents with canaries, and `worker/test/sentry.test.js` pins the wiring.

## Sentry coverage of reviewed repositories

Each review says whether the repository it reviews reports to Sentry (issue #19), so a new repository is checked from its first pull request with nothing installed in it. The step runs after the threads and before the summary, at the reviewed commit:

- **What runs:** read from the manifests anywhere in the commit's tree, leaving out `node_modules`, vendored code, `.github`, `.devcontainer`, fixtures and examples. The six shallowest are read; one not read leaves the answer "not checked" unless Sentry was already seen. `wrangler.*` is a Cloudflare Worker; a `Dockerfile` or compose file is a Docker service; `package.json` with react, next, vue, svelte or astro is a browser frontend, and with hono, express, fastify or koa a Node service; `pyproject.toml`, `requirements*.txt`, `requirements/*.txt`, `Pipfile`, `setup.py` or `setup.cfg` is Python; `Cargo.toml` is Rust.
- **Covered:** a `@sentry/*` SDK dependency (devDependencies included, as Workers bundle them; build tooling such as `@sentry/cli`, the bundler plugins, `types` and `wizard` does not count), `sentry-sdk` in Python (not in a comment), `sentry` in Cargo, or the vendored Tankster kit, under `vendor/` too, never in docs or examples. The TypeScript kit is recognised by content: a file identical to the canonical copy (`shared/observability.ts` in TanksterAI/mcp-workers, read from its default branch) at any path covers the repository. A file named `observability.ts` that carries the kit's header near its top but differs from the canonical copy also covers it, and the summary names it as differing from the canonical kit, with where to copy the current kit from. The kit's own home (`shared/observability.ts` in mcp-workers) is never named. When the canonical copy cannot be read, the kit is recognised by its usual names (`shared/observability.ts`, `tankster_observability.py`). Coverage is decided for the whole repository: in a monorepo, one covered part covers the rest.
- **Exempt:** the org custom property `sentry_status` set to `exempt` (it is `unclassified` when unset).
- **Reads:** one tree, up to six manifests by blob, the repository's properties, the folder listing of the canonical kit in TanksterAI/mcp-workers (for its blob id), and up to three possible kit copies by blob. Nothing is stored, and nothing is shown to a model.

A repository that runs something with no Sentry gets an advisory line in the summary, naming what runs and how to exempt it. Covered and exempt get one short line; a repository with nothing that runs gets none. Advisory means it never changes the status or the approval. A read that fails, a tree GitHub cut short, or a manifest it could not read or parse says "not checked": a blind spot is never reported as a gap or as a pass. `SENTRY_COVERAGE=off` turns the step off.

## Verified findings

No model text reaches a review unless it has passed a deterministic grounding check and an independent model's attempt to refute it (TAN-299). That covers the comments, their suggestions and agent prompts, the body, and the findings record. Each finding passes four layers, in order:

1. **It carries evidence.** For every finding the drafter gives:
   - `evidence`: the exact line or lines (at most 5) of the new file it is about, copied from the diff;
   - `claim`: one sentence saying what is wrong;
   - `symbols`: the identifiers it depends on.

   The prompt says findings without verbatim evidence are discarded, and it never frames the change as bug-free. It asks for a line distinctive enough to find in the file and, when the cited line is generic (a lone brace, `return null;`), for a neighbouring line that is not.
2. **The grounding gate** (`worker/src/grounding.js`: no model, so free). It drops a finding when:
   - it is not about a file in the change: it has no file, or names one the model was not shown ("not about a file in the change");
   - it has no evidence ("no evidence");
   - its evidence is not where it says, or does not pick a line out. Whitespace aside:
     - **Lines with no content are ignored.** A line made only of punctuation, keywords (including word closers such as `end`, `endif`, `fi` and `done`, and Rust, Java, Kotlin and Ruby keywords), bare tags such as `</div>` or `<br/>`, and `null`, `nil`, `None`, `undefined`, `true`, `false`, such as `}`, `} else {` or `return null;`, neither counts nor needs to match. Any name or number, however short, is content: `if err != nil {` and `dx := x1 - x0` have some.
     - **Every line with content must be a line the model was shown** ("evidence not in the code"): for an inline finding, within 3 lines of the line it cites; for a finding outside the diff, anywhere in its file.
     - **At least one of them must be distinctive** ("evidence too thin"). For an inline finding, a line is distinctive if it occurs at most twice among the file's shown lines, or at most five times if it has a name of 3 or more characters that is not a keyword or a well-known name (`error` and `err` are well-known). So `const y = x / 0;` or `for (let i = 0; i <= n; i++) {` grounds a finding when it is unique in its file, and `} catch (error) {` does not when it repeats. A finding outside the diff matches anywhere in its file, so its line must occur there only once.

     Occurrences are counted once per file, as its shown lines are collected, so the check stays linear.
   - a name in its `symbols`, or in backticks in its title or claim, is not a whole word of the diff, the PR's title or its description, nor a language keyword or well-known global ("names something not in the change"). For a dotted path such as `a.b`, the last segment is checked. The body and the suggestion are not checked for names: a fix may add new ones.

   Evidence must come from the new file, so a finding about lines the change removed cannot be grounded and is dropped. A suggestion whose brackets, or open strings, differ from those of the lines it replaces is stripped, and its finding stays. In a JSON file, a suggestion for lines that balance must balance too. Every check is linear in what it reads.
3. **The verifier** (`worker/src/verify.js`). An independent model is asked to refute the findings, not to agree with them.
   - **What it sees.** Each finding's id, line, severity, title, claim, evidence, body, agent prompt and suggestion (the original lines and their replacement), with the PR's title and description and the diff of the finding's file, all fenced as data.
   - **What it answers,** for each finding:
     - `verdict`: `confirmed`, `refuted` or `uncertain`. A missing or unreadable verdict counts as uncertain;
     - `severity`: its own view. The finding is shown at the higher of the drafter's and the verifiers' severities;
     - `suggestion_ok` and `prompt_ok`: whether the suggestion and the agent prompt are right. A confirmed finding keeps its suggestion, and its prompt, only when these are `true`. Otherwise they are removed and the finding is shown without them.
   - **Few calls, at once.** The findings go in at most 4 calls (`VERIFY_MAX_CALLS`), run at the same time: one per file, with small files sharing a call when there are more than 4. Each call carries only its files' diffs.
   - **Budgets hold.** Before the calls start, each verifier's budget is checked against all of them together. If it can't cover them all, its calls go one at a time, each checked against what the ones before it spent. Each provider is one object per review, and each review has its own queue for ledger writes, which its drafting and verifying providers share: additions go in turn, so calls at the same moment cannot lose one another's spend. No review waits on another's queue.
   - **Every finding:** `VERIFY_CHAIN` (Claude Haiku 5.5) checks it.
   - **Critical and major findings,** by the drafter's severity or the verifier's, also need `ESCALATE_CHAIN` (Claude Sonnet 5.5) to confirm them. All of them go in one more call, with their files' diffs. Both verifiers must also pass the suggestion and the prompt. If the second check can't run, or the two disagree, the finding is unconfirmed; the review is not held for it.
   - **Time limits.** Both count from when the review started: verification ends by `VERIFY_BUDGET_MS` (150 seconds), and never later than `REVIEW_DEADLINE_MS` (270 seconds), the whole review's limit. Drafting starts no new provider and no retry in the last minute before that deadline, and each drafting call is given up if it has not answered by the deadline itself; either way the review is queued and tried again in 5 minutes (503).
     - A finding with no verdict by the deadline is unconfirmed.
     - If every call is late, or more than half the findings have no verdict, nothing is posted: the review is tried again in 5 minutes (503).
     - Calls still running at the deadline are not in the footer's cost, which then says "at least". Their ledgers still record what they spent.
   - **No model checks its own findings.** When no `VERIFY_CHAIN` provider can run (no key, out of quota, past the day's cap, or it wrote the findings itself), `VERIFY_FALLBACK` is used. That is never the drafter's own model, and one of a different kind comes first. The footer says which model verified instead, and why. A verifier of the drafter's own kind is a weaker check: the footer says so, and the finding's record has `weak: true`.
   - **When no verifier can run at all,** the review waits in the queue (429), as when every drafter is out. Findings are never posted unverified. The capacity check before a runner is dispatched plans the drafter (the first free one in `DRAFT_CHAIN`) and needs a verifier with a different id free too, so a review is not usually drafted only to wait. When the first free drafter is the only free verifier and another drafter is free, that other one is planned, and the review drafts with it first, by the same rule.
   - **Nothing a verifier writes in its own words is kept.** Every reason in the review is the Worker's, such as "refuted by claude-haiku-5-5".
4. **Placement**, following CodeRabbit's `chill` profile.

| Finding | Where it goes |
|---|---|
| Confirmed issue or refactor, minor or above, on a diff line | An inline comment, with its suggestion and agent prompt where the verifiers passed them |
| Confirmed nitpick, or trivial or info severity | `chill`: a collapsed "🧹 Nitpick comments" section of the review body, with its agent prompt only if the prompt passed verification, and never a suggestion. `assertive`: inline. `quiet`: collapsed in the same section, with everything below major (as CodeRabbit's quiet profile). `chill` also shows at most 20 inline comments: the least severe beyond them are collapsed in that section, never dropped, and still count as actionable |
| Confirmed, outside the diff | A collapsed "Outside diff range comments" section (`quiet` collapses its nitpicks into the Nitpick section) |
| Unconfirmed, refuted, or dropped by the grounding gate | The findings record only: never shown, never inline, and never counted as a finding |

- **How a comment reads, as CodeRabbit's.** A header line (`🟠 Major · Security & Privacy · Quick win`: severity, one of CodeRabbit's six categories, and an effort label when the model sees a quick win), then the finding id line, then the title in bold, the suggestion, the agent prompt and the body. Our own category keys (`bug`, `security`, `reliability`, `integrity`, `performance`, `tests`, `maintainability`) stay in finding ids, so ids do not change; the old `**Major (security): title**` line is still read, so earlier threads keep working. The review body adds a collapsed **Prompt to fix all issues** (every finding's prompt in one block, behind a safety preamble), and **Review info** (the commits it covered and the files selected). The summary comment lists the commits an incremental review covered (the latest 20, with the count).
- **What a hidden finding leaves behind.** The findings record keeps its id, labels, status and the Worker's reason, and its path only when that names a file in the change. None of its own text is kept: no title, body, claim, evidence, prompt or suggestion, anywhere in the review.
- **The summary is the Worker's own.** The drafter is still asked for a one-line summary, so its answer keeps the same shape, but that summary is never shown: nothing has verified it. The Worker writes the summary from the confirmed findings, for example "Reviewed 7 files. 3 findings confirmed: 1 major, 2 minor (plus 2 nitpicks)." or "No problems confirmed in the 7 files reviewed."
- **What the footer says.** A count line covers the findings shown. One verification line says how many were confirmed and by which models, and how many were not shown and why (counts only). For example: "Verified: 4 findings confirmed by `claude-haiku-5-5` (2 also by `claude-sonnet-5-5`); 3 not shown (1 refuted, 1 unconfirmed, 1 failed the evidence check)." The cost line adds what verification spent.

| Setting | Default | Meaning |
|---|---|---|
| `VERIFY_CHAIN` | `anthropic:claude-haiku-5-5` | Verifies every finding |
| `ESCALATE_CHAIN` | `anthropic:claude-sonnet-5-5` | The second verifier critical and major findings need |
| `VERIFY_FALLBACK` | `gemini:gemini-3.5-flash-lite,workers-ai:@cf/openai/gpt-oss-120b,workers-ai:@cf/zai-org/glm-4.7-flash` | Used only when no `VERIFY_CHAIN` provider can run |
| `REVIEW_PROFILE` | `chill` | `chill`, `assertive` or `quiet` (above) |
| *(merge queue)* | — | Subscribe the App to the `merge_group` event (App settings, Subscribe to events; new Apps made by the setup flow already are). Its queue commit then passes at once, as the PR was reviewed before it joined. |
| `BASE_BRANCHES` | empty (every base branch) | Comma-separated names or `*` patterns (`main, release/*`). A PR into any other branch is not reviewed automatically: its status passes, saying so; `@… review` still works. Leave it empty where the status is required |
| `AUTO_PAUSE_AFTER` | `0` (never) | CodeRabbit's auto-pause: after this many automatically reviewed commits, reviews pause with a notice until `@… resume` (CodeRabbit's default is 5). Reviews asked for by hand do not count. Leave it at 0 where the status is required, or a paused PR's new commits wait for someone to resume |
| `VERIFY_BUDGET_MS` | `150000` | Verification's time limit, in milliseconds from the review's start |
| `REVIEW_DEADLINE_MS` | `270000` | The whole review's time limit, in milliseconds; drafting stops a minute before it |
| `VERIFY` | unset | `off` confirms every finding unchecked. For tests and emergencies only: `wrangler.jsonc` never sets it, and the footer says when it is off |

These are Worker settings for now; a per-repository key (`reviews.profile` in `.ai-review.yml`) comes with TAN-286.

**Costs.**
- **Drafting:** nothing, on the free drafters at the front of `DRAFT_CHAIN`. The cheaper Workers AI models are in it now that every finding is verified.
- **Verifying:** a file's findings take about 6,000–8,000 input tokens and a few hundred output on Haiku, about $0.001. The one escalation call to Sonnet costs about $0.02.
- **A typical review:** 6–8 findings, 2 of them escalated, comes to about $0.03–0.05, paid from the plan's monthly API credit, in at most 5 verifier calls.
- **Limits:** `ANTHROPIC_DAILY_USD_CAP` ($6) bounds any one day. Past it, the free fallback verifiers take over. Workers AI verification counts against `DAILY_NEURON_CAP` like drafting.

## The refutation pass (measured first)

With `REFUTE_CHECKS=on`, the drafting prompt adds three instructions (`REFUTE_INSTRUCTIONS` in `worker/src/review.js`, issue #36). Where a change adds or alters a check that decides what is allowed (a gate, a validation, a permission check, a threshold, a hash, signature or id comparison, a test that guards safety), the drafter tries to defeat it. It names an input the check lets through but should refuse, or the reverse. It considers the other side of a comparison being broken or extreme, a flag the checked party sets for itself, a file that changes between the check and its use, and a path that can be spelled two ways. It reports an input it can build from the code shown as an issue; a suspicion it cannot build is reported as any unsure finding is, at minor severity. It is off by default, and with it off the prompt is unchanged. A bench request turns it on for one run with `"refute": true`, so it is measured before reviews use it.

With `UNSURE_FINDINGS=show`, the checker no longer hides a finding it could neither confirm nor refute. Those are the `unsure` and `second-unsure` causes: the verdict was "uncertain", most often because what decides it, such as a caller or a definition, is not in the diff. Such a finding is shown at the drafter's severity, with a line under its title: "_Unverified: the checker could neither confirm nor refute it from the code shown. Check it before acting on it._" It carries no suggestion and no agent prompt, because no model passed them. The summary counts it apart ("1 not confirmed by the checker, shown marked unverified."), and its entry in the findings block is `"status":"unconfirmed","unverified":true`. Its thread blocks the automatic approval like any other. A finding is still hidden when it is refuted, when a second model refutes it, when no verdict came in time, or when the checker gave no usable verdict on it (left it out of its answer, used a word that is not a verdict, or contradicted itself: `no-answer`, `second-no-answer`), which is not doubt. Unverified findings are marked in the body's lists too, the verification line counts them, and at merge they are counted as unverified (no checker passed them). In a bench run, `unverifiedShown` and `unverifiedTp` split the precision. The flag is off by default, and with it off nothing changes. A bench request turns it on for one run with `"unsure": "show"`. Why: in r7d (8 Dec), 6 of the 8 real bugs the checker dropped were dropped as unsure, not refuted.

## Review context

A model shown only a diff cannot tell a missing check from one that sits a few lines above the hunk, in the caller, or in the project's own rules. So each batch is shown, as read-only data beside its diff:

- **Guidelines:** `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `.github/copilot-instructions.md` and `.claude/rules/*.md`, read from the pull request's *base* commit, so a pull request cannot rewrite the rules it is judged by.
- **Changed files, after the change, with line numbers:** whole when they fit, otherwise the parts around the diff.
- **Related tests:** the test files that belong to a changed file, found by name.
- **Callers:** where a changed exported name is used elsewhere (GitHub code search of the default branch).

The verifier sees the same guidelines as the drafter and, for the file a finding is about, that file's context (the file, its tests and its callers), so a finding that the surrounding code answers is dropped rather than posted. It is not given the other files' context: each verifier call is paid for out of small free quotas. Everything is fenced as data (the model is told never to follow it). Files that are secrets by name (`.env*`, `.dev.vars`, keys and certificates, `credentials`, Terraform state and variables, service-account files, anything under a `secrets/` folder) are never read, and the common forms of a credential (private keys, cloud and API tokens, `password = "…"` style assignments with any prefix, URL passwords, bearer tokens) are blanked before it is sent. That blanking is a safety net, not a guarantee: keep secrets out of the repository.

`CONTEXT_CHARS` (default 36,000) caps what one batch carries, a quarter of it at most for the guidelines; `CONTEXT=off` sends the diff alone. A `.claude/rules` file may scope its rule with `paths:` or `globs:`; a scope with more than three runs of `*`, or with runs of `*` and brace alternatives past a small total, applies to every file, and a path over 200 characters matches no scope. The review's About block says what the models were shown, and when something was read but none of it fit the allowance. Context costs no extra model calls, only a few GitHub reads within the step's subrequest budget, and a read GitHub refuses is noted in the review's summary and skipped, and one that gets no answer at all is tried once more and then skipped the same way, so the review still runs on what was read.

## Resolution at merge (the live measure)

The bench and the nightly eval measure fixed cases. Resolution at merge measures every merged pull request on every repository. It is the same idea as Cursor Bugbot's resolution rate and Graphite's acceptance rate.

- **What is kept.** When a review posts its inline findings, each one's drafter, verifiers and severity are kept in the PR's object (`posted:` plus the finding's base id, without a collision suffix such as `-2`, and its line, so the same title on two lines is two findings; provider ids and fixed words only; at most 300 new findings a PR). A finding posted again on its line by a later or full review keeps the drafter of its first post; one posted again on a line that has moved since counts twice.
- **What is counted.** When the PR merges, its own threads are read once (through the outbox, so a failed read is retried) and each kept finding is counted once, over every thread of its id, as one of:
  - **fixed**: a thread carries the "✅ Addressed in …" note exactly as the App writes it, meaning a later commit fixed it and a second model agreed, and that thread was never reopened by a person before merge (even if it was resolved again later, and even while the PR was closed);
  - **open at merge**: otherwise, a thread is still open;
  - **resolved by a person**: otherwise, its threads were resolved without that note, by hand or by a writer's `resolve` command, so it was fixed by hand or set aside;
  - **unknown**: no thread of it is left.
- **Where it goes.** The counts are added to one KV record (`resolution:v1`), by drafter, by verification and by severity. `/healthz` shows them as `resolution`: totals, `rate` (fixed ÷ posted), and the same per drafter (`byDrafter`), verification (`byVerifier`, `unverified` when no checker confirmed) and severity. A bucket read back that the App would never write is left out.
- **Not counted.** A PR closed without merging counts nothing, but keeps what it posted, so it is counted if it is reopened and merged. Findings listed only in the review body (outside the diff, or ones GitHub would not place) are not counted.
- **What leaves the object.** Only counts: no repository, title, path or model text.
- **Limits.** Two merges close together can lose one PR's counts (KV reads can be up to a minute old where another merge wrote), which a count can bear. A finding fixed in the last commit before merge, with no review after it, counts as open: the rate is a floor.

## Measuring precision

Verification narrows errors; this section measures what is left, as a number, nightly (PR D). Of the findings a model pair would post, how many are real?

**The golden set** (`worker/eval/`). Small pull requests whose findings are known:
- `seeded.js`: cases written for the purpose, with no private code (21 expected findings in all, so a pair that finds nearly all of them reaches the 20 judged findings the gate wants on the bundled cases alone; private cases add more). Each is a real defect (`expect`: a posted finding within two lines of it is a true positive), a trap (`reject`: a plausible finding that is wrong, with the context that shows why, such as a handler that looks unverified but sits behind middleware that verifies), or a clean change (any finding is wrong). A case may also list `accept` labels: real problems it does not require, so a finding there (whose title matches the label's `match` pattern, when it has one) counts as true for precision (`accepted`) and is never missed. An accept label does not change the case's revision: each stored result is scored against the labels as they are now, from the false findings it recorded, so adding one never sends every pair's result back to be run. The pagination case accepts "page is not checked" (judged with Rishi on 10 Dec: page 0 or a negative page gives undefined rows).
- `history.js`: findings from this repository's own public pull requests: fixed ones are true positives, ones dismissed as wrong are false positives.
- **Private cases** (from private repositories) never go in this public repository. They live in the Worker's KV: `eval:cases` holds a JSON list of ids and `eval:case:<id>` the case itself (same shape; at most 30). A case that does not validate is skipped and logged, never run.

**The measure.** A pair is a drafter and a verifier (a model never checks itself). For each case the pair runs the same pipeline as a review, one batch: the draft, the grounding gate, the verifier, and for critical and major findings a free second check. (Live reviews use Sonnet for that second check, and Haiku for the first; on weekdays the evaluation uses the free fallback verifiers for both, so it is a conservative measure, and a drafter is demoted only when none of its measured pairs passes.) What would be posted is scored against the labels: precision is true positives (and accepted findings) over those plus false positives, recall is true positives over what was expected. A finding no label covers is *unjudged* (reported, not held against the pair) unless the author marked the case exhaustive.

**The gate.** Precision of at least 95% over at least 20 judged findings is `pass`; under it, `fail`; fewer than 20 judged findings, `insufficient`. Two things follow:
- **At runtime.** A drafter with at least one judged pair and none passing goes behind the other free drafters in the chain (still before the paid one, and never removed): the Worker reads the list from KV (`eval:demoted`) each drafting step. A pair that newly fails is logged (`eval_pair_below_gate`), written to KV (`eval:alert`), and posted to `ALERT_WEBHOOK_URL` when that is set.
- **At promotion.** `worker/eval/models.json` records the measured precision of each model in the chains. `test/eval-gate.test.js` fails the build when a model is in `DRAFT_CHAIN`, `VERIFY_CHAIN`, `VERIFY_FALLBACK` or `ESCALATE_CHAIN` without a record at the gate with at least 20 judged findings. The models that were there before the evaluation are marked `grandfathered`; no new one may be.

**When it runs.** The benchmark's cron (`53 * * * *`) starts, once a day at 01:53 UTC (just after the free neurons reset), a Durable Object (`EvalState`) that works one case a step, each inside Workers Free's 50 subrequests. Each night it takes the three pairs with the fewest or oldest results and runs each over the cases it has no fresh result for, at most 40 cells. Results are kept per (pair, case); a case that is edited has no results until it runs again. The latest numbers are in `/healthz` under `eval`.

**What it costs.** Nothing by default.
- **Neurons:** its own, `EVAL_NEURON_CAP` (1,500), apart from `DAILY_NEURON_CAP`; the two together stay inside the 10,000 free a day. Its out-of-quota flags are its own too, so it cannot mark a model exhausted for live reviews.
- **Anthropic:** pairs that use it run on Sundays (UTC) only, about `EVAL_USD_CAP` ($0.15) a run (a paid cell starts only if the dearest one so far would still fit, so one cell can overshoot a little), counted in the same daily ledger as live reviews so `ANTHROPIC_DAILY_USD_CAP` ($6) still bounds everything.
- `EVAL=off` stops it. It never posts or comments anywhere.

**Adding a model.** A model needs a measured record before it may sit in a chain, so it is measured first, outside the chains:
1. Set `EVAL_CANDIDATES` (a comma list like `DRAFT_CHAIN`, e.g. `gemini:gemini-4-flash`) on the Worker. Each candidate is paired, as a drafter and as a verifier, with the models already in the chains, and the nightly evaluation measures it. An Anthropic candidate runs on a Sunday.
2. When its pairs show at least 20 judged findings and precision at the gate in `/healthz` (`eval`), add it to a chain **and** to `eval/models.json` in one change, as `{"status": "measured", "precision": ..., "judged": ..., "at": "YYYY-MM-DD"}` (precision exactly as `/healthz` gives it). The promotion gate then accepts the change.
3. Remove it from `EVAL_CANDIDATES`. A model below the gate stays out.

Paid pairs (an Anthropic candidate) run on Sundays, or every night up to and including `EVAL_PAID_UNTIL` (YYYY-MM-DD, UTC; a date that does not exist is ignored) when that is set, each run held to `EVAL_USD_CAP` (a soft limit: a cell starts only if the dearest so far would still fit, so one cell can overshoot; `ANTHROPIC_DAILY_USD_CAP` still bounds the day). `EVAL_CANDIDATE_ROLE` (`drafter` or `verifier`) measures candidates in that role only, so a short window is spent on the role being decided. Clear all three once the candidate is measured.

**What it does not do.** Two models can still agree on a wrong finding that no case covers, and a set of 17 seeded cases is a floor, not a sample of your code: the number is only as good as the cases, so add one whenever a review is wrong or a bug slips past. The live dismissal-rate alert (more than 10% of a week's findings dismissed) needs the resolve and dismiss tracking of TAN-285 and is not part of this.

## Limits worth knowing

- **What it reads.** It sees the diff, not the whole repository, so it can miss problems that need wider context. The App's review (REVIEW_MODE=worker) reads every reviewable file, in batches (see "Full coverage"). The single-prompt paths (v1's `review.yml`, and REVIEW_MODE=runner) still read at most 90,000 characters of diff, 20,000 per file, and list what they did not read; they set no coverage status, so they never satisfy the merge gate.
- **This repository's own CI runs on GitHub-hosted runners.** The repository is public, so they are free here, and the org's own runners refuse public repositories. The tests run on the Node 24 that the runner ships for JavaScript actions. `review.yml`, which private repositories call, still follows the org's `CI_RUNNER` and light lane.
- **CPU.** Workers Free allows 10 ms of CPU per request, so the single-prompt paths' workflows send at most 20,000 characters per file and 120,000 in total, and the Worker cuts each patch to the room left before it does any work on it. A Durable Object alarm has 30 s, which is why the full-coverage review runs there. The grounding gate collects the diff's words once and reads only a few lines per finding.
- **Verification narrows errors; it cannot end them.**
  - Two models can agree on a wrong finding.
  - The verifier sees the diff, and the context of the file a finding is about (see "Review context"), not the rest of the batch's context, so it can miss context that lies elsewhere.
  - A verifier's verdict on a suggestion or a prompt is a judgement, not a test run: nothing executes the code.
- **A review can still wait for a verifier after it has drafted.** The check before a runner is dispatched needs a drafter and a different verifier, both able to run. But a verifier can run out while the review runs, and with no verifier set up at all the check lets the review run so the fault shows. Then the review drafts, waits in the queue until a verifier resets, and drafts again when it runs.
- **Budget accuracy.** The ledger is in KV, which is eventually consistent and not atomic. Within one review, additions go in turn on the review's own queue and the verifier's calls are checked together (see "Verified findings"). Reviews that run at the same moment can each miss the others' spend, so a burst can overshoot the cap by several reviews. The check reserves each review's whole output allowance, which absorbs some of that. Past the cap, Cloudflare's own 10,000-neuron limit stops everything, never bills, and becomes a deferral. Replay protection is also only as strong as KV: a simultaneous replay is not stopped, but the cap bounds what it can cost.
- **Model output.** Reasoning counts as output. If the budget allows, the Worker tries once more, asking for no suggestions, when:
  - an answer is cut short (with low reasoning effort);
  - or an answer tried to be JSON but doesn't parse.

  An answer that still cannot be parsed moves on to the next provider; when none answers, the job fails with a reason. Whatever was used is still counted.

## Tests

```
npm test
```

`npm test` loads `worker/test/cloudflare-stub.js` (`node --import`), a stand-in for the runtime's `cloudflare:workers` module that `worker/src/index.js` imports. To run one file by hand: `node --import ./worker/test/cloudflare-stub.js --test worker/test/<file>.test.js`.

This runs the following, against stand-ins:

- the Worker's OIDC verification, with a real RSA key pair;
- the budget, and the prompt and review building;
- the grounding gate and the verifier, with stand-in Gemini, Workers AI and Anthropic services, including a seeded random check that no unverified text (a hidden finding, the drafter's summary, an unpassed prompt or suggestion, an invented path) reaches a posted review;
- the HTTP handlers;
- v2's App authentication, again with a real PKCS#1 key;
- the one-time manifest setup, including its guards;
- webhook signatures and normalisation;
- the PR Durable Object, including outbox retries, rate limits and job claims;
- full coverage: batching and splitting (`coverage.test.js`), the line diff (`linediff.test.js`, against random edits), the review in steps (`review-run.test.js`: PR #9's shape at 100%, quota hand-over, waiting only when everything is out, files without a patch, the 50-subrequest bound, incremental reviews) and the PR object running it (`worker-mode.test.js`, including a PR closed mid-step);
- review context: what is read and what is never read, redaction, the budget and the fencing (`context.test.js`); the conversation and checks (`conversation.test.js`);
- the shadow evaluation: scoring, the gate, pair planning and standing (`eval-core.test.js`), the runner and its Durable Object, including budgets and give-up (`eval-run.test.js`), and the promotion gate on the model chains plus the wrangler wiring (`eval-gate.test.js`);
- the GitHub side effects;
- the workflows' own `github-script` steps, exactly as written in `review.yml`, `release-v1.yml` and `runner.yml`.

It also checks that `release-v1.yml` and `runner.yml` keep their guard rails.
