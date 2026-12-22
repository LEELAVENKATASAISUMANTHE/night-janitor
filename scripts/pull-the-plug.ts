// The pull-the-plug test, automated: start a night, SIGKILL it mid-step, resume it, and check that
// nothing finished was redone. Keyless (offline model) and self-contained (uses the sample repo).
//
//   npm run test:plug
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { execOk } from "../src/exec.ts";
import { readJson } from "../src/json-file.ts";
import type { LedgerEntry } from "../src/types.ts";

const ROOT = process.cwd();
const ENV = { ...process.env, OMEGA_MODEL: "offline:janitor", TARGET_REPO: "", NIGHT_DURATION_MIN: "2", SCAN_INTERVAL_MIN: "5", HEARTBEAT_MIN: "0.25", DEMO_STEP_DELAY_SEC: "3" };
const LOGS = join(ROOT, "logs");

const say = (text: string) => console.log(`\n\u001b[1m▶ ${text}\u001b[0m`);
const logText = () => (existsSync(LOGS) ? readdirSync(LOGS).map((file) => readFileSync(join(LOGS, file), "utf8")).join("") : "");

function night(command: "start" | "resume") {
  const child = spawn(process.execPath, ["src/cli.ts", command], { cwd: ROOT, env: ENV, stdio: ["ignore", "inherit", "inherit"] });
  return { child, done: new Promise<number | null>((resolveDone) => child.once("exit", (code) => resolveDone(code))) };
}

async function waitForLog(pattern: RegExp, timeoutMs = 120_000): Promise<string> {
  for (const started = Date.now(); Date.now() - started < timeoutMs; await new Promise((wait) => setTimeout(wait, 100))) {
    const match = pattern.exec(logText());
    if (match) return match[0];
  }
  throw new Error(`timed out waiting for ${pattern}`);
}

say("Fresh state and a fresh sample repo");
for (const path of [".omega", "logs", "MORNING_REPORT.md"]) rmSync(join(ROOT, path), { recursive: true, force: true });
await execOk("node src/cli.ts setup-demo", ROOT, 15 * 60_000);

say("Starting the night");
const first = night("start");
// Kill during the second item's branch step: its fix-and-review step is already checkpointed.
const killedAt = await waitForLog(/item=(lint-\w+) \| working \| step branch[\s\S]*?item=(lint-\w+) \| working \| step branch/);
const victim = /item=(lint-\w+) \| working \| step branch[^\n]*$/.exec(killedAt)?.[1] ?? "";
first.child.kill("SIGKILL");
await first.done;
say(`PULLED THE PLUG (SIGKILL) while ${victim} was in its branch step`);

say("Resuming");
const code = await night("resume").done;

say("Checking");
const log = logText();
const ledger = Object.values(readJson<{ entries: Record<string, LedgerEntry> }>(join(ROOT, ".omega", "ledger.json"), { entries: {} }).entries);
const fixed = ledger.filter((entry) => entry.outcome === "fixed");
const branches = (await execOk('git branch --list "night-janitor/*"', join(ROOT, ".night", "sample-target"))).split("\n").filter(Boolean);
const fixerStarts = (id: string) => log.split(`| Fixer    | item=${id} | started |`).length - 1;
const checks: [string, boolean][] = [
  ["resume exited cleanly", code === 0],
  ["the resume noticed the crash", log.includes("| Night    | item=- | resumed | ") && log.includes("died mid-run")],
  [`${victim} resumed from its checkpoint`, log.includes(`item=${victim} | resumed | checkpoint found: done=[fix-and-review] interrupted=[branch]`)],
  [`${victim}'s finished step was replayed, not redone`, log.includes(`item=${victim} | replayed | skipped finished step(s): fix-and-review`)],
  ["no item's Fixer ran twice", ledger.every((entry) => fixerStarts(entry.item.id) <= 1)],
  ["every fixed item has exactly one branch", fixed.every((entry) => branches.filter((branch) => branch.trim() === entry.branch).length === 1) && branches.length === fixed.length],
  ["each item appears once in the ledger", new Set(ledger.map((entry) => entry.item.id)).size === ledger.length],
  ["the morning report was written", existsSync(join(ROOT, "MORNING_REPORT.md"))]
];
for (const [label, ok] of checks) console.log(`${ok ? "✅" : "❌"} ${label}`);
const passed = checks.every(([, ok]) => ok);
console.log(passed ? "\nPULL-THE-PLUG TEST PASSED" : "\nPULL-THE-PLUG TEST FAILED");
process.exit(passed ? 0 : 1);
