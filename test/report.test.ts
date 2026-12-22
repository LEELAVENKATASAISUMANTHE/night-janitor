import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { NightState } from "../src/night-state.ts";
import { buildReport, duration, logStats, reportStats, writeMorningReport } from "../src/report.ts";
import type { LedgerEntry } from "../src/types.ts";
import { makeItem, tempDir } from "./helpers.ts";
import { makeHarness } from "./target-fixture.ts";

const NIGHT: NightState = { nightId: "n1", startedAt: "2026-12-22T17:00:00.000Z", endAt: "2026-12-23T01:30:00.000Z", repo: "r", model: "offline:janitor", scans: 17, restarts: 1 };

const ENTRIES: LedgerEntry[] = [
  { item: makeItem({ id: "lint-1", title: "eqeqeq in src/a.js:3" }), outcome: "fixed", branch: "night-janitor/lint-1", branchUrl: "https://github.com/me/r/tree/night-janitor/lint-1", linesChanged: 2, patchSummary: "Use ===", updatedAt: "t" },
  { item: makeItem({ id: "test-1", kind: "failing-test", title: "Failing test: average", detail: "expected 4 got 6", severity: "high", file: undefined }), outcome: "needs-human", reason: "Too broad", updatedAt: "t" },
  { item: makeItem({ id: "lint-2", title: "no-console | in b.js" }), outcome: "rejected", reason: "Changes behaviour", updatedAt: "t" },
  { item: makeItem({ id: "lint-3", title: "broken" }), outcome: "failed", reason: "model down", updatedAt: "t" },
  { item: makeItem({ id: "lint-4", title: "later" }), outcome: "discovered", updatedAt: "t" }
];

const LOG = [
  "2026-12-22T22:30:00.000+05:30 | Night    | item=- | night-started | x",
  "2026-12-22T22:35:00.000+05:30 | Night    | item=- | heartbeat | up",
  "2026-12-23T01:00:00.000+05:30 | Night    | item=- | resumed | pid died",
  "2026-12-23T01:00:01.000+05:30 | Night    | item=- | retry | model call failed",
  "2026-12-23T07:00:00.000+05:30 | Night    | item=- | night-complete | done",
  ""
];

describe("log stats", () => {
  it("measures span, gaps, heartbeats and restarts across dated files", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "run-2026-12-22.log"), LOG.slice(0, 2).join("\n") + "\n");
    writeFileSync(join(dir, "run-2026-12-23.log"), LOG.slice(2).join("\n"));
    writeFileSync(join(dir, "notes.txt"), "ignored");
    const stats = logStats(dir, NIGHT.startedAt);
    expect(stats).toMatchObject({ lines: 5, heartbeats: 1, restarts: 1, retries: 1, spanMs: 8.5 * 3_600_000, longestGapMs: 6 * 3_600_000 - 1000 });
    expect(stats.files).toEqual(["logs/run-2026-12-22.log", "logs/run-2026-12-23.log"]);
    expect(logStats(join(dir, "missing")).lines).toBe(0);
  });

  it("formats durations", () => {
    expect(duration(45_000)).toBe("45s");
    expect(duration(5 * 60_000)).toBe("5m");
    expect(duration(8.5 * 3_600_000)).toBe("8h 30m");
  });
});

describe("morning report", () => {
  it("lists every item exactly once, in the right section", () => {
    const stats = logStats(tempDir());
    const report = buildReport({ entries: ENTRIES, night: NIGHT, stats: { ...stats, spanMs: 7 * 3_600_000 }, narrative: "Quiet night.\nTwo lines.", generatedAt: "2026-12-23T07:00:00+05:30", repoLabel: "r" });
    expect(report).toContain("> Quiet night.\n> Two lines.");
    expect(report).toContain("| ✅ Fixed on branches | **1** |");
    expect(report).toContain("✅ 6h+ unattended");
    expect(report).toContain("[`night-janitor/lint-1`](https://github.com/me/r/tree/night-janitor/lint-1)");
    expect(report).toContain("## 👀 Look at these first\n\n1. **Failing test: average** — expected 4 got 6");
    expect(report).toContain("no-console \\| in b.js");
    expect(report).toContain("## ⏸️ Not reached");
    for (const entry of ENTRIES) expect(report.split(`**${entry.item.title.replace("|", "\\|")}**`).length - 1).toBeLessThanOrEqual(2);
    expect(reportStats(ENTRIES)).toEqual({ found: 5, fixed: 1, needsHuman: 1, rejected: 1, failed: 1, pending: 1, high: 1 });
  });

  it("says so when nothing was fixed", () => {
    const report = buildReport({ entries: [], night: NIGHT, stats: logStats(tempDir()), narrative: "-", generatedAt: "t", repoLabel: "r" });
    expect(report).toContain("_No patches passed the Reviewer tonight._");
    expect(report).toContain("⏳ under 6h");
  });

  it("writes MORNING_REPORT.md with the Reporter crew's narrative, idempotently", async () => {
    const { ctx, config } = await makeHarness();
    for (const entry of ENTRIES) ctx.ledger.record(entry.item, entry.outcome, entry, "t");
    const first = await writeMorningReport(ctx, NIGHT);
    expect(first).toMatch(/Overnight the crew triaged 5 issue\(s\): 1 fixed on branches/);
    await writeMorningReport(ctx, NIGHT);
    const again = readFileSync(config.reportPath, "utf8");
    expect(again.split("## ✅ Fixed").length).toBe(2);
    const items = (text: string) => text.slice(text.indexOf("## At a glance"), text.indexOf("## 📜"));
    expect(items(again)).toBe(items(first));
  });
});
