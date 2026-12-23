# 🌙 Night Janitor

**An overnight crew of AI agents that does a repo's housekeeping while you sleep.** It scans a target repository for failing and flaky tests, lint errors, TODO/FIXME comments and outdated dependencies, triages them, writes small, safe fixes on separate branches (verified by the test suite and checked by a reviewer), and leaves you a `MORNING_REPORT.md`.

It runs unattended for 6+ hours, never asks a question mid-run, never touches `main`, and survives being killed: restart it and it carries on from its last saved step without redoing finished work.

Built for the WeMakeDevs **Night Shift** hackathon on [Omega](https://github.com/future-agi/omega) (`@future-agi/omega-core` 1.9.0).

---

## The crew

| Agent | Job | Omega pieces |
| --- | --- | --- |
| **Scout** | Runs the scanners (git-tracked TODO/FIXME, ESLint, the test suite 3× to separate *failing* from *flaky*, `npm outdated`), then triages every finding: severity and whether a small safe fix is plausible. One work item per finding, with a stable fingerprint id. | `defineCrew` task with an `outputSchema` |
| **Fixer** | Takes one item, proposes a minimal find/replace patch. A **guardrail** applies it in a throwaway git worktree, checks the safety policy and runs the tests; failures go back to the Fixer as feedback (up to 3 tries). | crew task + `guardrail` |
| **Reviewer** | Receives the verified patch through task **`context`** and approves or rejects it. A hard policy (≤20 lines, ≤3 files, no lockfiles/CI/env/secrets) is checked again in code, so no model can talk past it. | crew task with `context: ["fix"]` |
| **Reporter** | Digests the run log, then writes the opening of the morning report from that digest (again via `context`). | two-task crew |

Model output can only make things *safer*: the Scout may downgrade an item from fixable, never upgrade a flaky test, dependency bump or TODO to auto-fix.

## How it survives a kill (the durability design)

Modelled on Omega's cookbook recipe **42-payment-saga** and `docs/public-docs/concepts/durability.md`. There are two layers:

1. **Queue: Omega durable runs.** Every fixable work item is one durable run in a `DurableRunController` backed by `FileDurableRunStore` at **`.omega/runs.json`**. Items are enqueued with `submitIfAbsent` keyed by the item's fingerprint, so a re-scan never queues an item twice. A `DurableRunWorker` claims queued runs one at a time.
2. **Steps: a journaled epoch per item.** Each run processes its item as `runOmegaDurableTaskEpoch` with three checkpointed `activity` steps in `FileOmegaDurableTaskJournalStore` (`.omega/journal.json`):
   `fix-and-review` → `branch` → `record`.
   A step that succeeded is **replayed from the journal, not re-run**. The item is marked done only by the final `record` step, after its result is saved to `.omega/ledger.json`.

After a kill, on `npm run resume`:

- The lock file shows the previous process died, so runs it left `running` are recovered (`recoverStaleAfterMs`).
- Omega's runtime tool journal fails such an interrupted call closed ("its external effect is indeterminate"). As Omega's durability docs prescribe, the crew **continues the item under a new run id**.
- `planOmegaDurableTaskRecovery` reads the item's journal: finished steps are replayed, and the interrupted step is taken over (`takeOverStepIds`) and re-run.

That is safe because **every step is idempotent**:

| Step | Why re-running it is harmless |
| --- | --- |
| `fix-and-review` | runs in a fresh, disposable git worktree; nothing outside it changes |
| `branch` | branch name is deterministic (`night-janitor/<item-id>`); the tip commit carries a `Patch-Hash:` trailer, and an existing branch with the same hash is left alone |
| `record` | an upsert keyed by item id, written atomically (temp file + rename) |
| morning report | rebuilt from the ledger every time, so an item can never appear twice |

The night's own state (start time, **fixed end time**, scan count, restarts) is in `.omega/night.json`; a resume never extends the night.

## The long run

`npm start` loops until the end time (default **07:00 IST**):

- **re-scan** every 30 min (new findings only; known ones are skipped by fingerprint)
- **drain** the queue one item at a time, highest severity first
- **back off** when idle: 1 → 2 → 4 … up to 15 min between checks
- **heartbeat** every 5 min, so the whole night is visible in the log
- **retries with backoff** on model errors and rate limits (respects `Retry-After`); a failed item is retried once on the next scan and then recorded as an error. **One bad item never stops the night.**
- a **preflight** model call at startup: a missing or wrong API key fails right away, in front of you, not at 2 AM.

Every step goes to `logs/run-YYYY-MM-DD.log` (a night spans two files):

```
2026-12-22T22:54:21.622+05:30 | Reviewer | item=lint-bf84a47223 | approved | risk=low; One-line mechanical lint fix; tests pass. (fixer attempts: 1)
2026-12-22T22:54:33.476+05:30 | Night    | item=- | resumed | night-2026-12-22T2253: previous process (pid 50952) died mid-run; continuing from checkpoints
2026-12-22T22:58:41.419+05:30 | Worker   | item=lint-bf84a47223 | resumed | checkpoint found: done=[fix-and-review] interrupted=[branch]
2026-12-22T22:58:43.546+05:30 | Worker   | item=lint-bf84a47223 | replayed | skipped finished step(s): fix-and-review
```

## Setup

Requires **Node.js 22.18+** (TypeScript runs natively, no build step) and git.

```bash
npm install
cp .env.example .env        # then put your key in .env (git-ignored)
npm run demo:setup          # optional: a sample repo with planted issues
```

**Model:** set `OMEGA_MODEL` as `vendor:model`; the key comes from that vendor's env var. This project uses **NVIDIA Nemotron 3.5 Super VL via OpenRouter**:

```ini
OMEGA_MODEL=openrouter:nvidia/nemotron-3.5-super-vl     # or ...:free for the free tier
OPENROUTER_API_KEY=sk-or-...
```

Any Omega vendor works the same way (`anthropic:…` + `ANTHROPIC_API_KEY`, `openai:…`, `groq:…`). `OMEGA_MODEL=offline:janitor` is a keyless, deterministic stand-in used by CI and the pull-the-plug test; it only fixes mechanical lint rules and hands everything else to a human.

**Target repo:** `TARGET_REPO` is a local path or a git URL (cloned into `.night/target`). Leave it empty to use the demo repo. Set `TARGET_TEST_CMD` / `TARGET_LINT_CMD` if they differ from `npm test` / `npx eslint . -f json`. Setting `PUSH_BRANCHES=true` pushes fix branches (never `main`) to origin and links them in the report.

## Run it

| Command | What it does |
| --- | --- |
| `npm start` | Begin the night run (continues an unfinished night if there is one; `npm start -- --fresh` forces a new one) |
| `npm run resume` | Restart after a kill: recovers in-flight work and continues from the last checkpoint |
| `npm run report` | Write `MORNING_REPORT.md` now, from whatever is done so far |
| `npm run scan -- <repo>` | Security scan of a local path or git URL; writes `SECURITY_REPORT.md` |
| `npm run scan:account -- <user>` | Security scan of every public repo of a GitHub account |
| `npm test` | Unit tests (durable steps, idempotency, crash recovery, scanners, report) |
| `npm run test:plug` | The pull-the-plug test, automated end to end |

Short demo knobs: `NIGHT_DURATION_MIN=10` (end after N minutes instead of at `END_AT`), `DEMO_STEP_DELAY_SEC=5` (pause before each step so you can kill it mid-step), `HEARTBEAT_MIN`, `SCAN_INTERVAL_MIN`.

## Security scan

Point the crew at any repository, a local path or a git URL:

```bash
npm run scan -- https://github.com/owner/repo
npm run scan -- ../my-project --static      # no model calls
```

It writes `SECURITY_REPORT.md`, findings ordered by severity, from four checks:

| Check | Finds |
| --- | --- |
| Secrets | committed API keys, tokens, private keys, `.env` files (always redacted in logs, reports and prompts) |
| Code patterns | eval, shell and SQL injection, HTML injection, unsafe deserialization, disabled TLS checks, weak hashes, workflow injection |
| Dependencies | known advisories for every `package-lock.json`, via `npm audit` |
| **Auditor** agent | flaws that need reading the code, such as missing authorisation; a finding is dropped unless the line it quotes exists in the file |

- **The scanned repo's code is never run**: no install, no tests, no scripts. URLs are cloned fresh into `.night/scans/`.
- **What leaves your machine:** the Auditor sends source files (up to `MAX_AUDIT_FILES`, default 60) to the model in `OMEGA_MODEL`, and `npm audit` sends dependency names and versions to the npm registry. `--static` turns off the first. With an `offline:` model the Auditor is skipped too.
- The report ends with a **Not checked** section: skipped files, failed checks, other package ecosystems, git history. No findings does not mean no vulnerabilities.

### A whole GitHub account

```bash
npm run scan:account -- <GitHub username>          # until END_AT, or NIGHT_DURATION_MIN minutes
npm run scan:account -- <GitHub username> --once   # one pass, then stop
```

Scans every public repo the account owns, one at a time, then checks for new commits every `SCAN_INTERVAL_MIN` and rescans only what changed. It writes `ACCOUNT_SECURITY_REPORT.md` (worst repo first) and a full report per repo in `security-reports/`.

- Forks, archived and empty repos are skipped and listed as such (`--include-forks` adds forks). No GitHub token is sent to list repos, so private ones are never included.
- State is saved after each repo: after a kill, run the same command again and it continues, with the original end time. `--fresh` starts over.
- `MAX_AUDIT_CALLS_PER_NIGHT` (default 100) limits model review calls across all repos; `--static` makes none.

The night run also does the first three checks on every scan. Its security findings always go to a human, never to the Fixer.

## The pull-the-plug test

**Automated:** `npm run test:plug` starts a night on the sample repo, `SIGKILL`s it while an item is inside its `branch` step, resumes, and checks: the crash was noticed, the item resumed from its checkpoint, its finished step was replayed rather than redone, no Fixer ran twice, every fix has exactly one branch, and the ledger has no duplicates.

**By hand** (what the judges will do):

```bash
npm run demo:setup
NIGHT_DURATION_MIN=15 DEMO_STEP_DELAY_SEC=5 npm start
#   ...wait for a line like  "Worker | item=lint-… | working | step branch"
#   then kill it hard: Ctrl+C, `kill -9 <pid>`, or close the terminal
NIGHT_DURATION_MIN=15 DEMO_STEP_DELAY_SEC=5 npm run resume
```

On resume, look for `resumed | … died mid-run`, then `resumed | checkpoint found: done=[…] interrupted=[…]` and `replayed | skipped finished step(s)` for the interrupted item. The Fixer's `started` line for that item appears only once in the whole log. Then run `git -C .night/sample-target branch` to see one branch per fix.

## Overnight run log

[`runs/account-scan-2026-12-23.log`](runs/account-scan-2026-12-23.log) is the unedited log of one unattended 8-hour account scan (`npm run scan:account`), 00:59 to 08:59 IST on 23 December 2026. It used all 100 of its model calls, hit the free model's daily limit at 02:07, kept going without the model, and picked the reviews up again after the limit reset. Earlier attempts that night, stopped to change models, are not included.

## Sample morning report

From a short demo night on the sample repo with one restart: [`docs/sample-morning-report.md`](docs/sample-morning-report.md). It opens with a summary written by the Reporter agent, then:

- **At a glance:** found, fixed, needs a human, rejected, errored, hours run, restarts survived, heartbeats
- **Look at these first:** up to 3 high-severity items, each with its evidence (e.g. `Expected values to be strictly equal: 6 !== 4 (at test/math.test.js:5:1)`)
- **Fixed:** branch, size, summary, and the `git diff` / `git merge` commands for review
- **Needs a human:** grouped by kind, each with its evidence and why it wasn't auto-fixed
- **Rejected patches and errors**
- **Proof of the night:** log files, first and last timestamps, longest silence between log lines

## Quality: tests, CI and SonarQube Cloud

- 50+ unit tests (Vitest), including a **real child-process kill** mid-step, plus `npm run test:plug` end to end. Coverage is above 90%.
- `.github/workflows/ci.yml` runs on push to `main` and on PRs: typecheck → tests with coverage → pull-the-plug test → SonarQube Cloud scan.
- `sonar-project.properties`: set `sonar.organization` and `sonar.projectKey`.
- **Connecting SonarQube Cloud:** import the GitHub repo at sonarcloud.io, turn **off** *Automatic Analysis* (the CI workflow does the analysis), add the `SONAR_TOKEN` repository secret, and push to `main`.
- No secrets in the repo: keys live in `.env`, which is git-ignored; `.env.example` holds only placeholders. The patch policy also refuses any patch that adds something that looks like a key.

## Project layout

```
src/
  cli.ts            start | resume | report | setup-demo | scan
  agents.ts         the agents, model provider from OMEGA_MODEL, startup preflight
  crews.ts          Scout, Fixer→Reviewer and Reporter crews (defineCrew, context, guardrail, outputSchema)
  offline.ts        keyless deterministic model for CI / demos
  night.ts          the long loop: scan cycles, draining, backoff, heartbeats, re-drive
  report.ts         MORNING_REPORT.md
  account.ts        security scan of every public repo of a GitHub account
  security.ts       one-shot security scan and SECURITY_REPORT.md
  auditor.ts        batches source for the Auditor agent and checks its findings against the files
  durable/queue.ts       DurableRunController + FileDurableRunStore + DurableRunWorker
  durable/item-epoch.ts  per-item journaled steps and crash recovery
  scan/             todos, lint, tests (failing vs flaky), deps, secrets, vulns, advisories
  work/             ledger, patch, policy, git (worktrees, idempotent branches), sources
test/               unit tests + the kill-mid-step test
scripts/pull-the-plug.ts
examples/sample-target/   demo repo with planted issues
docs/omega-scaffold/      the specs `omega init` generated, kept for reference
```

## AI tools used

- **Claude Code** (Anthropic's coding agent, running Claude Opus 5.5) was the main coding tool. It designed and wrote the code, tests, CI and docs with me, from scaffolding with `omega init` to the crash-recovery tests.
- **Omega** (`@future-agi/omega-core`, `@future-agi/omega` CLI) is the agent runtime: agents, `defineCrew`, durable runs, the durable-task journal.
- **NVIDIA Nemotron 3.5 Super VL** via **OpenRouter** is the model the agents run on.
