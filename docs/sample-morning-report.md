# 🌙 Night Janitor — Morning Report

**Repo:** `.night/sample-target` · **Night:** 2026-12-22T23:09:58.842+05:30 → 2026-12-22T23:11:58.873+05:30 · **Model:** `offline:janitor`

> Overnight the crew triaged 12 issue(s): 4 fixed on branches, 8 left for a human, 0 rejected by the Reviewer and 0 that errored. Start with the high-severity items below.

## At a glance

| | |
| --- | ---: |
| 🔎 Issues found | **12** (1 high) |
| ✅ Fixed on branches | **4** |
| 🧑‍🔧 Needs a human | **8** |
| 🚫 Rejected by the Reviewer | **0** |
| ⚠️ Errored | **0** |
| ⏱️ Ran for | **2m** ⏳ under 6h |
| ♻️ Restarts survived | **1** (resumed from the last checkpoint, no work redone) |
| 💓 Heartbeats · scans · model retries | 8 · 1 · 0 |

## 👀 Look at these first

1. **Failing test: average of three numbers** — Expected values to be strictly equal: 6 !== 4 (at test/math.test.js:5:1)

## ✅ Fixed — ready for your review

Each fix is on its own branch, verified by the test suite and approved by the Reviewer. Nothing was pushed to `main`.

| Severity | Issue | Branch | Lines | What changed |
| --- | --- | --- | ---: | --- |
| 🟠 medium | eqeqeq in src/math.js:15 | `night-janitor/lint-3284b0070f` | 2 | Apply the eqeqeq rule to one line in src/math.js. |
| 🟠 medium | eqeqeq in src/strings.js:4 | `night-janitor/lint-bf84a47223` | 2 | Apply the eqeqeq rule to one line in src/strings.js. |
| 🟠 medium | no-var in src/strings.js:8 | `night-janitor/lint-940e9607df` | 2 | Apply the no-var rule to one line in src/strings.js. |
| 🟠 medium | prefer-const in src/strings.js:13 | `night-janitor/lint-04ce58a658` | 2 | Apply the prefer-const rule to one line in src/strings.js. |

Review one: `git diff main...night-janitor/lint-3284b0070f` · merge it: `git merge --no-ff night-janitor/lint-3284b0070f`

## 🧑‍🔧 Needs a human

<details open><summary><b>Failing tests</b> (1)</summary>

- 🔴 high **Failing test: average of three numbers**  
  Expected values to be strictly equal: 6 !== 4 (at test/math.test.js:5:1)  
  _The Scout judged this failure too broad for a small, safe overnight patch._

</details>

<details><summary><b>Flaky tests</b> (1)</summary>

- 🟠 medium **Flaky test: cache warms up before the first read**  
  Failed 2 of 3 runs. cache was cold: depends on leftover state from a previous run 1 !== 0 (at test/cache.test.js:11:1)  
  _Flaky tests need investigation (timing, shared state, randomness), not a blind patch._

</details>

<details><summary><b>Outdated dependencies</b> (4)</summary>

- ⚪ low **@eslint/js 9.17.0 → 10.0.1**  
  Installed 9.17.0, wanted 9.17.0, latest 10.0.1. Major version behind: check the changelog for breaking changes.  
  _Dependency bumps change the lockfile; review the changelog and upgrade deliberately._
- ⚪ low **eslint 9.17.0 → 10.17.0**  
  Installed 9.17.0, wanted 9.17.0, latest 10.17.0. Major version behind: check the changelog for breaking changes.  
  _Dependency bumps change the lockfile; review the changelog and upgrade deliberately._
- ⚪ low **globals 15.14.0 → 17.15.1**  
  Installed 15.14.0, wanted 15.14.0, latest 17.15.1. Major version behind: check the changelog for breaking changes.  
  _Dependency bumps change the lockfile; review the changelog and upgrade deliberately._
- ⚪ low **ms 2.0.0 → 2.1.3**  
  Installed 2.0.0, wanted 2.0.0, latest 2.1.3. Safe bump: npm install ms@2.0.0  
  _Dependency bumps change the lockfile; review the changelog and upgrade deliberately._

</details>

<details><summary><b>TODO / FIXME</b> (2)</summary>

- ⚪ low **FIXME in src/math.js:10**  
  throws nothing when min > max; callers get nonsense  
  _A TODO/FIXME describes intended work; a human should decide whether to do it._
- ⚪ low **TODO in src/strings.js:14**  
  support a custom suffix argument  
  _A TODO/FIXME describes intended work; a human should decide whether to do it._

</details>

## 📜 Proof of the night

- Run log: `logs/run-2026-12-22.log` — 74 lines, first `2026-12-22T23:09:58.842+05:30`, last `2026-12-22T23:11:58.873+05:30`
- Longest silence between log lines: **15s** (heartbeat every few minutes)
- Durable state: `.omega/runs.json` (Omega durable runs), `.omega/journal.json` (per-item step journal), `.omega/ledger.json` (results)

---
<sub>Generated 2026-12-22T23:11:58.891+05:30 by the Night Janitor crew — Scout → Fixer → Reviewer → Reporter, on Omega.</sub>
