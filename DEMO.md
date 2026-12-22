# Demo video script (under 3 minutes)

**Before recording:** `npm install`, `.env` with `OPENROUTER_API_KEY`, `npm run demo:setup`. Use two terminals side by side, with the left one at the repo root. Font size 18+.

| Time | Show | Say |
| --- | --- | --- |
| **0:00–0:20** | The README's crew table, then `src/crews.ts` (the `defineCrew` calls, `context: ["fix"]`) | "Night Janitor is a crew of four Omega agents (Scout, Fixer, Reviewer and Reporter) that cleans up a repo overnight. I built it with Claude Code as my coding tool." |
| **0:20–0:35** | `src/durable/queue.ts` (`DurableRunController`, `FileDurableRunStore(".omega/runs.json")`, `DurableRunWorker`) and `item-epoch.ts` (the three steps) | "Every work item is an Omega durable run, and inside it three journaled steps: fix-and-review, branch, record. A finished step is never run twice." |
| **0:35–1:05** | Left terminal: `NIGHT_DURATION_MIN=15 DEMO_STEP_DELAY_SEC=5 npm start`. Point at the lines scrolling by. | "It scans: lint, tests run three times to catch flaky ones, TODOs, outdated deps. Fixable items are queued; the rest go to a human. Here the Fixer proposes a patch, the tests pass in a throwaway worktree, the Reviewer approves…" |
| **1:05–1:15** | Wait for `working \| step branch` on the **second** item, then press **Ctrl+C** (or `kill -9`) | "Now I pull the plug, right in the middle of creating a branch." |
| **1:15–1:45** | Same terminal: `npm run resume`. Highlight: `resumed \| … died mid-run`, `recovered`, `resumed \| checkpoint found: done=[fix-and-review] interrupted=[branch]`, `replayed \| skipped finished step(s): fix-and-review` | "On restart it sees the crash, finds the item's checkpoint, skips the finished fix-and-review step and redoes only the interrupted branch step, which is idempotent, so there's no duplicate branch." |
| **1:45–1:55** | Right terminal: `git -C .night/sample-target branch` and `git -C .night/sample-target log --oneline -1 night-janitor/<id>` | "One branch per fix, main untouched." |
| **1:55–2:10** | Right terminal: `npm run test:plug` (fast-forward the recording) ending in the green ✅ list | "The same kill test is automated, and it runs in CI on every push." |
| **2:10–2:35** | Open `MORNING_REPORT.md` rendered (VS Code preview or GitHub): the summary, At a glance, Look at these first, Fixed table, Needs a human | "In the morning you get this: what it found, what it fixed with branch links, what needs a human and why, and proof that it ran all night: heartbeats, restarts survived, longest silence in the log." |
| **2:35–2:50** | SonarQube Cloud project page with the **Quality Gate: Passed** badge, then the GitHub Actions run | "CI runs the tests, the kill test and the SonarQube Cloud scan; the quality gate passes on main." |
| **2:50–3:00** | The `logs/run-*.log` of the real overnight run, scrolled from the first line to the last | "And here's the real night's log: over six hours, unattended. Thanks!" |

**Tip:** record the 6-hour night beforehand (`npm start` at ~23:00; it stops at 07:00 IST by itself), and in the video only show its log and report.
